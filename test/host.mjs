/**
 * Host 冒烟：用桩 ctx 跑 /dsh-session-graph/api 的 boot / create / page / fork，
 * 并验证「会话被删后靠缓存补孤儿」。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const mod = await import(pathToFileURL(join(import.meta.dirname, '../index.js')).href)

const ws = await mkdtemp(join(tmpdir(), 'vlg-ws-'))
const ev = (seq, type, data) => ({ seq, type, time: 0, data })
const user = (seq, text) => ev(seq, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const asst = (seq, text) => ev(seq, 'assistant/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text }] } })
const turn = (base, n, q, a) => [
  ev(base, 'turn/start', { turn: n }),
  user(base + 1, q),
  asst(base + 2, a),
  ev(base + 3, 'turn/end', { turn: n, reason: 'ok' }),
]

const logs = new Map([
  ['sess-root', [...turn(1, 1, 'Q1', 'A1'), ...turn(5, 2, 'Q2', 'A2')]],
  ['sess-fork', [...turn(1, 1, 'Q1', 'A1'), ...turn(5, 2, 'Q2', 'A2'), ...turn(9, 3, 'Q3', 'A3')]],
])

let handler = null
// 真实部署里 rename 会改标题，这里也照做：readTitle 才能读到分叉后的名字。
const titles = new Map()
let inFlight = 0
let maxInFlight = 0

const ctx = {
  effect(fn) {
    fn()
  },
  connection: { requestRejection: () => undefined },
  webServer: {
    register({ handler: value }) {
      handler = value
      return () => {}
    },
  },
  workspaceRegistry: { list: () => [{ id: 'ws', path: ws, title: 'T' }], archivedSessionIds: [] },
  sessionQuery: {
    async readSession(sessionId) {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setImmediate(resolve))
      inFlight -= 1
      const events = logs.get(sessionId)
      if (events === undefined) throw new Error('session not found')
      return { events }
    },
    async readTitle(sessionId) {
      return { title: titles.get(sessionId) ?? '根会话' }
    },
  },
  sessionController: {
    async create() {
      return { sessionId: 'sess-root' }
    },
    async fork(request) {
      return { sessionId: 'sess-fork', atSeq: request.atSeq }
    },
    renamed: [],
    async rename(request) {
      titles.set(request.sessionId, request.title)
      this.renamed.push(request)
      return { title: request.title }
    },
  },
}

mod.apply(ctx)

async function path_exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function call(method, payload = {}) {
  const body = Buffer.from(JSON.stringify(payload))
  const req = {
    method: 'POST',
    url: `/dsh-session-graph/api/${method}`,
    async *[Symbol.asyncIterator]() {
      yield body
    },
  }
  let status = 0
  let text = ''
  const res = {
    writeHead(value) {
      status = value
    },
    end(value) {
      text = value
    },
  }
  await handler(req, res)
  return { status, body: JSON.parse(text) }
}

const boot = await call('boot')
if (!boot.body.ok || boot.body.value.pages.length !== 0) throw new Error(`boot 不对：${JSON.stringify(boot)}`)

// 节点 id 现在是 `t<seq>-<指纹>`，断言只看 seq 前缀。
const seqOf = (id) => String(id).replace(/^(t\d+)-.*$/, '$1')

const created = await call('create', { workspacePath: ws, title: '自测页' })
if (!created.body.ok) throw new Error(`create 失败：${JSON.stringify(created)}`)
const pageId = created.body.value.page.id

const page = await call('page', { workspacePath: ws, pageId })
const ids = page.body.value.graph.nodes.map((node) => `${seqOf(node.id)}:${node.sessionIds.join('+')}`)
if (!page.body.ok || ids.join(',') !== 't1:sess-root,t5:sess-root') throw new Error(`page 不对：${JSON.stringify(ids)}`)
const labels = page.body.value.graph.sessions.map((entry) => entry.label)
if (labels.join(',') !== '主会话') throw new Error(`会话标签不对：${JSON.stringify(labels)}`)

const forked = await call('fork', { workspacePath: ws, pageId, sessionId: 'sess-root', atSeq: 5 })
if (!forked.body.ok || forked.body.value.sessionId !== 'sess-fork') throw new Error(`fork 失败：${JSON.stringify(forked)}`)
if (forked.body.value.title !== '根会话 · 分支 1') throw new Error(`分支标题不对：${forked.body.value.title}`)
if (ctx.sessionController.renamed[0]?.title !== '根会话 · 分支 1') throw new Error(`没有真正改名：${JSON.stringify(ctx.sessionController.renamed)}`)

const merged = await call('page', { workspacePath: ws, pageId })
if (maxInFlight < 2) throw new Error(`两个会话应并行读取，实际最大并发 ${maxInFlight}`)
const mergedIds = merged.body.value.graph.nodes.map((node) => `${seqOf(node.id)}:${node.lane}:${node.sessionIds.join('+')}`)
// 分叉会话固定占父会话右边第一列，它的整段对话都在这一列。
if (mergedIds.join(',') !== 't1:0:sess-root+sess-fork,t5:0:sess-root+sess-fork,t9:1:sess-fork') {
  throw new Error(`合并后的图不对：${JSON.stringify(mergedIds)}`)
}
// 卡片/顶栏 chip 的编号和分叉标题同源：分叉标题「… · 分支 1」↔ session.label「分支 1」。
const mergedLabels = merged.body.value.graph.sessions.map((entry) => `${entry.label}:${entry.title}:${entry.fromSessionId ?? '-'}`)
if (mergedLabels.join(',') !== '主会话:根会话:-,分支 1:根会话 · 分支 1:sess-root') {
  throw new Error(`分叉标签不对：${JSON.stringify(mergedLabels)}`)
}

const colors = new Map(merged.body.value.graph.nodes.map((node) => [seqOf(node.id), node.color]))
if (colors.get('t1') !== '#5b7fbf') throw new Error(`根会话颜色不对：${colors.get('t1')}`)
if (colors.get('t5') !== '#5b7fbf') throw new Error(`共享前缀应保持根会话颜色：${colors.get('t5')}`)
if (colors.get('t9') !== '#c2703c') throw new Error(`分叉颜色不对：${colors.get('t9')}`)
const edgeColors = merged.body.value.graph.edges.map((edge) => edge.color)
if (edgeColors.some((color) => typeof color !== 'string')) throw new Error(`边颜色缺失：${JSON.stringify(edgeColors)}`)

// 删掉根会话：只能靠缓存把 t1/t5 留成孤儿
logs.delete('sess-root')
const orphaned = await call('page', { workspacePath: ws, pageId })
const orphanView = orphaned.body.value.graph.nodes.map((node) => `${seqOf(node.id)}:${node.orphan ? 'orphan' : 'live'}`)
if (orphanView.join(',') !== 't1:live,t5:live,t9:live') {
  // 根会话删了但 fork 里也有一模一样的 t1/t5 —— 这些节点仍然活着（fork 会话还读得到），符合预期
  throw new Error(`删根会话后的图不对：${JSON.stringify(orphanView)}`)
}

// 再把 fork 也删掉，这时候一个会话都读不到，全靠缓存
logs.delete('sess-fork')
const cached = await call('page', { workspacePath: ws, pageId })
const cachedView = cached.body.value.graph.nodes.map((node) => `${seqOf(node.id)}:${node.orphan ? 'orphan' : 'live'}`)
if (cachedView.join(',') !== 't1:orphan,t5:orphan,t9:orphan') {
  throw new Error(`全删后的孤儿图不对：${JSON.stringify(cachedView)}`)
}
if (cached.body.value.graph.edges.some((edge) => edge.orphan !== true)) {
  throw new Error('孤儿边没有标 orphan')
}

// 清理失效会话：两条日志都没了，pages.json 里应该被摘掉，图谱归零
const pruned = await call('prune', { workspacePath: ws, pageId })
if (!pruned.body.ok) throw new Error(`prune 失败：${JSON.stringify(pruned)}`)
if (pruned.body.value.removed.join(',') !== 'sess-root,sess-fork') {
  throw new Error(`prune 移除的不对：${JSON.stringify(pruned.body.value.removed)}`)
}
const reprojected = await call('page', { workspacePath: ws, pageId })
if (reprojected.body.value.graph.nodes.length !== 0) throw new Error('prune 后缓存卡片没清掉')

// 删除学习页：从列表里消失，图谱缓存文件也一起删掉
const removed = await call('delete', { workspacePath: ws, pageId })
if (!removed.body.ok) throw new Error(`delete 失败：${JSON.stringify(removed)}`)
const after = await call('boot')
if (after.body.value.pages.some((page) => page.id === pageId)) throw new Error('删除后学习页还在列表里')
if (await path_exists(join(ws, '.dsh-session-graph', 'graphs', `${pageId}.json`))) throw new Error('删除后图谱缓存没清掉')

await rm(ws, { recursive: true, force: true })
console.log('HOST_OK', JSON.stringify({ pageId, cachedView }))

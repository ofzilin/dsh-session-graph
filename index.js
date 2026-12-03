/**
 * DSH Session Graph — Host half.
 *
 * 职责：
 *   - `/dsh-session-graph/api/*`：图谱列表、单页图谱、新建页、从节点分叉；
 *   - 图谱档案落在 `<workspace>/.dsh-session-graph/pages.json`；
 *   - 图谱由 sessionQuery 只读解析事件日志得到（不打开会话、不改日志）。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readCache, readPages, removeCache, withPages, writeCache, writePages } from './lib/store.js'
import { buildPageGraph, mergeOrphans } from './lib/graph.js'

export const name = 'dsh-session-graph'
export const inject = ['webServer', 'connection', 'workspaceRegistry', 'sessionController', 'sessionQuery']

const VERSION = '0.1.0'
const ROUTE_PREFIX = '/dsh-session-graph/api'

class ApiError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function ok(res, value) {
  sendJson(res, 200, { ok: true, value })
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } })
}

/** 把 AggregateError 的内层原因一并摊开，否则客户端只能看到一头雾水的第一层文案。 */
function describeError(error) {
  const parts = [String(error?.message ?? error)]
  if (error?.code !== undefined) parts.push(`code=${String(error.code)}`)
  const nested = Array.isArray(error?.errors) ? error.errors : []
  for (const inner of nested.slice(0, 6)) {
    const code = inner?.code === undefined ? '' : ` [${String(inner.code)}]`
    parts.push(`${String(inner?.name ?? 'Error')}${code}: ${String(inner?.message ?? inner)}`)
  }
  return `${String(error?.name ?? 'Error')}: ${parts.join(' | ')}`
}

/** 把原始错误（含 AggregateError 的内层与堆栈）落到磁盘，便于排查宿主侧问题。 */
async function dumpError(error) {
  try {
    const nested = Array.isArray(error?.errors)
      ? error.errors.map((inner) => ({
          name: inner?.name,
          code: inner?.code,
          message: inner?.message,
          stack: inner?.stack,
        }))
      : []
    const payload = {
      time: new Date().toISOString(),
      name: error?.name,
      code: error?.code,
      message: error?.message,
      stack: error?.stack,
      cause: error?.cause === undefined ? undefined : String(error.cause?.stack ?? error.cause),
      nested,
      json: (() => {
        try {
          return JSON.stringify(error)
        } catch {
          return null
        }
      })(),
    }
    const dir = join(homedir(), '.dsh')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'dsh-session-graph-last-error.json'), JSON.stringify(payload, null, 2), 'utf8')
  } catch {
    // 排查用的落盘失败不影响主流程
  }
}

async function readJsonBody(req, limit = 1 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('body too large'), { code: 'payload-too-large' })
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function summarize(page) {
  return {
    id: page.id,
    title: page.title,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt ?? page.createdAt,
    sessionCount: Array.isArray(page.sessions) ? page.sessions.length : 0,
  }
}

function resolveWorkspace(ctx, workspacePath) {
  const path = String(workspacePath ?? '')
  const workspace = ctx.workspaceRegistry.list().find((candidate) => candidate.path === path)
  if (workspace === undefined) throw new ApiError('workspace-not-found', `工作区不存在：${path}`)
  return workspace
}

function findPage(doc, pageId) {
  const page = doc.pages.find((candidate) => candidate.id === pageId)
  if (page === undefined) throw new ApiError('page-not-found', `图谱不存在：${pageId}`)
  return page
}

/**
 * 给分叉出来的会话起一个能区分的名字：「原标题 · 分支 2」。
 * 同一父会话第 n 次分叉 = 分支 n+1，所以不会和已有的署名撞车。
 */
async function forkTitle(ctx, page, parentSessionId) {
  const index = (page.sessions ?? []).filter((entry) => entry.fromSessionId === parentSessionId).length
  let base = ''
  try {
    const snapshot = await ctx.sessionQuery.readTitle(parentSessionId)
    if (typeof snapshot?.title === 'string') base = snapshot.title.trim()
  } catch {
    base = ''
  }
  const fallback = typeof page?.title === 'string' && page.title.trim() !== '' ? page.title.trim() : '未命名会话'
  return `${base === '' ? fallback : base} · 分支 ${Math.max(index, 1)}`
}

export function apply(ctx) {
  const fence = (req) => ctx.connection.requestRejection(req) === undefined

  const methods = {
    /** 启动数据：所有工作区 + 所有图谱。 */
    async boot() {
      const workspaces = []
      const pages = []
      for (const workspace of ctx.workspaceRegistry.list()) {
        workspaces.push({ id: workspace.id, path: workspace.path, title: workspace.title })
        const doc = await readPages(workspace.path)
        for (const page of doc.pages) {
          pages.push({ ...summarize(page), workspacePath: workspace.path, workspaceTitle: workspace.title })
        }
      }
      return { version: VERSION, workspaces, pages }
    },

    /** 单页图谱。 */
    async page(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      const doc = await readPages(workspace.path)
      const page = findPage(doc, payload?.pageId)
      const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
      const missing = new Set()
      const snapshots = []
      for (const entry of page.sessions ?? []) {
        if (archived.has(entry.sessionId)) missing.add(entry.sessionId)
        try {
          const snapshot = await ctx.sessionQuery.readSession(entry.sessionId)
          snapshots.push({ sessionId: entry.sessionId, events: snapshot.events })
        } catch (error) {
          missing.add(entry.sessionId)
          snapshots.push({ sessionId: entry.sessionId, error: String(error?.message ?? error) })
        }
      }
      const fresh = buildPageGraph(page, snapshots, archived)
      const cached = await readCache(workspace.path, page.id)
      const graph = mergeOrphans(fresh, cached, missing)
      await writeCache(workspace.path, page.id, graph)
      return {
        page: { ...summarize(page), workspacePath: workspace.path },
        graph,
      }
    },

    /** 新建图谱：同时开一个根会话。 */
    async create(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      return withPages(workspace.path, async () => {
        const doc = await readPages(workspace.path)
        const title = String(payload?.title ?? '').trim().slice(0, 80) || '未命名图谱'
        const created = await ctx.sessionController.create({ workspaceId: workspace.id })
        const now = new Date().toISOString()
        const page = {
          id: `pg_${randomBytes(5).toString('hex')}`,
          title,
          createdAt: now,
          updatedAt: now,
          sessions: [{ sessionId: created.sessionId, kind: 'root', createdAt: now }],
        }
        doc.pages.unshift(page)
        await writePages(workspace.path, doc)
        return {
          page: { ...summarize(page), workspacePath: workspace.path },
          sessionId: created.sessionId,
        }
      })
    },

    /** 从某个节点的 turn/end 分叉，并把子会话登记进图谱。 */
    async fork(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      return withPages(workspace.path, async () => {
        const doc = await readPages(workspace.path)
        const page = findPage(doc, payload?.pageId)
        const sessionId = String(payload?.sessionId ?? '')
        if (!(page.sessions ?? []).some((entry) => entry.sessionId === sessionId)) {
          throw new ApiError('session-not-in-page', `会话不在这个图谱里：${sessionId}`)
        }
        const atSeq = payload?.atSeq === null || payload?.atSeq === undefined ? undefined : Number(payload.atSeq)
        const forked = await ctx.sessionController.fork({ sessionId, atSeq })
        const now = new Date().toISOString()
        page.sessions.push({
          sessionId: forked.sessionId,
          kind: 'fork',
          fromSessionId: sessionId,
          atSeq: atSeq ?? null,
          createdAt: now,
        })
        page.updatedAt = now
        // 标题改不好不该挡住分叉本身，失败就保留 DSH 的默认标题。
        const title = await forkTitle(ctx, page, sessionId)
        try {
          await ctx.sessionController.rename({ sessionId: forked.sessionId, title })
        } catch {
          // 部署没有挂 session-title 服务时 rename 会抛错，忽略即可。
        }
        await writePages(workspace.path, doc)
        return {
          sessionId: forked.sessionId,
          title,
          page: { ...summarize(page), workspacePath: workspace.path },
        }
      })
    },

    /** 删除图谱：只从图谱里移除这一页，绑定的会话本身不删。 */
    async delete(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      return withPages(workspace.path, async () => {
        const doc = await readPages(workspace.path)
        const page = findPage(doc, payload?.pageId)
        doc.pages = doc.pages.filter((candidate) => candidate.id !== page.id)
        await writePages(workspace.path, doc)
        await removeCache(workspace.path, page.id)
        return { pageId: page.id, workspacePath: workspace.path }
      })
    },

    /**
     * 清理图谱里「会话日志已经不在了」的条目，顺便丢掉对应的缓存卡片。
     * 只删 pages.json 里的登记，不动任何会话数据。
     */
    async prune(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      return withPages(workspace.path, async () => {
        const doc = await readPages(workspace.path)
        const page = findPage(doc, payload?.pageId)
        const kept = []
        const removed = []
        for (const entry of page.sessions ?? []) {
          try {
            await ctx.sessionQuery.readSession(entry.sessionId)
            kept.push(entry)
          } catch {
            removed.push(entry.sessionId)
          }
        }
        if (removed.length > 0) {
          page.sessions = kept
          doc.updatedAt = new Date().toISOString()
          await writePages(workspace.path, doc)
          // 缓存里还留着这些会话的孤儿卡片，直接丢掉，下次打开重新构建。
          await removeCache(workspace.path, page.id)
        }
        return { pageId: page.id, workspacePath: workspace.path, removed, remaining: kept.length }
      })
    },

    /** 重命名图谱。 */
    async rename(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      return withPages(workspace.path, async () => {
        const doc = await readPages(workspace.path)
        const page = findPage(doc, payload?.pageId)
        page.title = String(payload?.title ?? '').trim().slice(0, 80) || page.title
        page.updatedAt = new Date().toISOString()
        await writePages(workspace.path, doc)
        return { page: { ...summarize(page), workspacePath: workspace.path } }
      })
    },
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          try {
            if (!fence(req)) {
              fail(res, 403, 'forbidden', 'forbidden')
              return
            }
            if (req.method !== 'POST') {
              fail(res, 405, 'method-error', 'method not allowed')
              return
            }
            const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
            const method = pathname.startsWith(`${ROUTE_PREFIX}/`)
              ? pathname.slice(ROUTE_PREFIX.length + 1)
              : ''
            const handler = method !== '' && !method.includes('/') && Object.hasOwn(methods, method)
              ? methods[method]
              : undefined
            if (typeof handler !== 'function') {
              fail(res, 404, 'not-found', `unknown dsh-session-graph API method "${method}"`)
              return
            }
            const payload = await readJsonBody(req)
            ok(res, await handler(payload))
          } catch (error) {
            const message = describeError(error)
            await dumpError(error)
            if (error?.code === 'payload-too-large') {
              fail(res, 413, 'payload-too-large', message)
              return
            }
            if (error instanceof ApiError) {
              fail(res, error.code === 'not-found' ? 404 : 400, error.code, message)
              return
            }
            if (error instanceof SyntaxError) {
              fail(res, 400, 'bad-json', message)
              return
            }
            fail(res, 500, 'internal', message)
          }
        },
      }),
    'dsh-session-graph: host api route',
  )
}

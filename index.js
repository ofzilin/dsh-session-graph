/**
 * DSH Session Graph — Host half.
 *
 * - `/dsh-session-graph/api/*`：图谱列表、单页图谱、建页、分叉、删除、清理、改名；
 * - 图谱档案落在 `<workspace>/.dsh-session-graph/pages.json`；
 * - 图谱由 sessionQuery 只读解析事件日志得到（不打开会话、不改日志）。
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
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

const ok = (res, value) => send(res, 200, { ok: true, value })
const fail = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } })

/** AggregateError 的内层原因一并摊开，否则客户端只能看到一头雾水的第一层文案。 */
function describeError(error) {
  const parts = [String(error?.message ?? error)]
  if (error?.code !== undefined) parts.push(`code=${String(error.code)}`)
  for (const inner of (Array.isArray(error?.errors) ? error.errors : []).slice(0, 6)) {
    const code = inner?.code === undefined ? '' : ` [${String(inner.code)}]`
    parts.push(`${String(inner?.name ?? 'Error')}${code}: ${String(inner?.message ?? inner)}`)
  }
  return `${String(error?.name ?? 'Error')}: ${parts.join(' | ')}`
}

/** 原始错误（含 AggregateError 的内层与堆栈）落到 ~/.dsh，便于排查宿主侧问题。 */
async function dumpError(error) {
  try {
    const nested = (Array.isArray(error?.errors) ? error.errors : []).map((inner) => ({
      name: inner?.name,
      code: inner?.code,
      message: inner?.message,
      stack: inner?.stack,
    }))
    let json = null
    try {
      json = JSON.stringify(error)
    } catch {
      json = null
    }
    const payload = {
      time: new Date().toISOString(),
      name: error?.name,
      code: error?.code,
      message: error?.message,
      stack: error?.stack,
      cause: error?.cause === undefined ? undefined : String(error.cause?.stack ?? error.cause),
      nested,
      json,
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

const withWorkspace = (page, workspace) => ({ ...summarize(page), workspacePath: workspace.path })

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

/** 会话标题；读不到就是空串——标题只用来展示，不该让整页失败。 */
async function sessionTitle(ctx, sessionId) {
  try {
    const snapshot = await ctx.sessionQuery.readTitle(sessionId)
    return typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
  } catch {
    return ''
  }
}

/** 给分叉出来的会话起名「原标题 · 分支 N」；N 是整页第几个分叉，和卡片、顶栏 chip 的编号同源。 */
async function forkTitle(ctx, page, parentSessionId) {
  const index = (page.sessions ?? []).filter((entry) => entry.kind === 'fork').length
  const fallback = typeof page?.title === 'string' && page.title.trim() !== '' ? page.title.trim() : '未命名会话'
  return `${(await sessionTitle(ctx, parentSessionId)) || fallback} · 分支 ${Math.max(index, 1)}`
}

/**
 * 读-改-写一个图谱：串行化同一工作区的写入，改完统一落盘。
 * change 拿到 {workspace, doc, page}，返回要合并进响应的字段。
 */
async function mutatePage(ctx, payload, change) {
  const workspace = resolveWorkspace(ctx, payload?.workspacePath)
  return withPages(workspace.path, async () => {
    const doc = await readPages(workspace.path)
    const page = findPage(doc, payload?.pageId)
    const result = (await change({ workspace, doc, page })) ?? {}
    await writePages(workspace.path, doc)
    return { ...result, page: withWorkspace(page, workspace) }
  })
}

export function apply(ctx) {
  const fence = (req) => ctx.connection.requestRejection(req) === undefined

  const methods = {
    /** 启动数据：所有工作区 + 所有图谱。 */
    async boot() {
      const workspaces = []
      const pages = []
      // 各工作区的 pages.json 互不依赖，并行读；Promise.all 保持原有顺序。
      const scanned = await Promise.all(ctx.workspaceRegistry.list().map(async (workspace) => ({
        workspace,
        doc: await readPages(workspace.path),
      })))
      for (const { workspace, doc } of scanned) {
        workspaces.push({ id: workspace.id, path: workspace.path, title: workspace.title })
        for (const page of doc.pages) {
          pages.push({ ...summarize(page), workspacePath: workspace.path, workspaceTitle: workspace.title })
        }
      }
      return { version: VERSION, workspaces, pages }
    },

    /** 单页图谱：读会话、构图、补孤儿、写缓存。 */
    async page(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      const doc = await readPages(workspace.path)
      const page = findPage(doc, payload?.pageId)
      const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
      const missing = new Set()
      const titled = (page.sessions ?? []).length > 1 // 单会话页不用读标题
      // 会话之间彼此独立：并行读，别让 N 个会话串成 N 倍等待。
      const snapshots = await Promise.all((page.sessions ?? []).map(async (entry) => {
        if (archived.has(entry.sessionId)) missing.add(entry.sessionId)
        try {
          const [snapshot, title] = await Promise.all([
            ctx.sessionQuery.readSession(entry.sessionId),
            titled ? sessionTitle(ctx, entry.sessionId) : Promise.resolve(''),
          ])
          return { sessionId: entry.sessionId, events: snapshot.events, title }
        } catch (error) {
          missing.add(entry.sessionId)
          return { sessionId: entry.sessionId, error: String(error?.message ?? error) }
        }
      }))
      const graph = mergeOrphans(buildPageGraph(page, snapshots, archived), await readCache(workspace.path, page.id), missing)
      await writeCache(workspace.path, page.id, graph)
      return { page: withWorkspace(page, workspace), graph }
    },

    /** 新建图谱：同时开一个根会话。 */
    async create(payload) {
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      return withPages(workspace.path, async () => {
        const doc = await readPages(workspace.path)
        const created = await ctx.sessionController.create({ workspaceId: workspace.id })
        const now = new Date().toISOString()
        const page = {
          id: `pg_${randomBytes(5).toString('hex')}`,
          title: String(payload?.title ?? '').trim().slice(0, 80) || '未命名图谱',
          createdAt: now,
          updatedAt: now,
          sessions: [{ sessionId: created.sessionId, kind: 'root', createdAt: now }],
        }
        doc.pages.unshift(page)
        await writePages(workspace.path, doc)
        return { page: withWorkspace(page, workspace), sessionId: created.sessionId }
      })
    },

    /** 从某个节点的 turn/end 分叉，并把子会话登记进图谱。 */
    fork: (payload) =>
      mutatePage(ctx, payload, async ({ page }) => {
        const sessionId = String(payload?.sessionId ?? '')
        if (!(page.sessions ?? []).some((entry) => entry.sessionId === sessionId)) {
          throw new ApiError('session-not-in-page', `会话不在这个图谱里：${sessionId}`)
        }
        const atSeq = payload?.atSeq === null || payload?.atSeq === undefined ? undefined : Number(payload.atSeq)
        const forked = await ctx.sessionController.fork({ sessionId, atSeq })
        const now = new Date().toISOString()
        page.sessions.push({ sessionId: forked.sessionId, kind: 'fork', fromSessionId: sessionId, atSeq: atSeq ?? null, createdAt: now })
        page.updatedAt = now
        // 标题改不好不该挡住分叉本身，失败就保留 DSH 的默认标题。
        const title = await forkTitle(ctx, page, sessionId)
        try {
          await ctx.sessionController.rename({ sessionId: forked.sessionId, title })
        } catch {
          // 部署没有挂 session-title 服务时 rename 会抛错，忽略即可。
        }
        return { sessionId: forked.sessionId, title }
      }),

    /** 删除图谱：只从图谱里移除这一页，绑定的会话本身不删。 */
    async delete(payload) {
      const result = await mutatePage(ctx, payload, ({ doc, page }) => {
        doc.pages = doc.pages.filter((candidate) => candidate.id !== page.id)
        return { pageId: page.id }
      })
      const workspace = resolveWorkspace(ctx, payload?.workspacePath)
      await removeCache(workspace.path, result.pageId)
      return { pageId: result.pageId, workspacePath: workspace.path }
    },

    /** 清理图谱里「会话日志已经不在了」的条目；只删登记，不动会话数据。 */
    async prune(payload) {
      const result = await mutatePage(ctx, payload, async ({ workspace, page }) => {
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
          page.updatedAt = new Date().toISOString()
        }
        return { pageId: page.id, workspacePath: workspace.path, removed, remaining: kept.length }
      })
      // 缓存里还留着这些会话的孤儿卡片，直接丢掉，下次打开重新构建。
      if (result.removed.length > 0) await removeCache(result.workspacePath, result.pageId)
      return result
    },

    /** 重命名图谱。 */
    rename: (payload) =>
      mutatePage(ctx, payload, ({ page }) => {
        page.title = String(payload?.title ?? '').trim().slice(0, 80) || page.title
        page.updatedAt = new Date().toISOString()
      }),
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          try {
            if (!fence(req)) return fail(res, 403, 'forbidden', 'forbidden')
            if (req.method !== 'POST') return fail(res, 405, 'method-error', 'method not allowed')
            const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
            const method = pathname.slice(ROUTE_PREFIX.length + 1)
            const handler = Object.hasOwn(methods, method) ? methods[method] : undefined
            if (typeof handler !== 'function') {
              return fail(res, 404, 'not-found', `unknown dsh-session-graph API method "${method}"`)
            }
            ok(res, await handler(await readJsonBody(req)))
          } catch (error) {
            const message = describeError(error)
            await dumpError(error)
            if (error?.code === 'payload-too-large') return fail(res, 413, 'payload-too-large', message)
            if (error instanceof ApiError) return fail(res, error.code === 'not-found' ? 404 : 400, error.code, message)
            if (error instanceof SyntaxError) return fail(res, 400, 'bad-json', message)
            return fail(res, 500, 'internal', message)
          }
        },
      }),
    'dsh-session-graph: host api route',
  )
}

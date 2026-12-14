/**
 * DSH Session Graph — Client half.
 *
 * workspace 级中央面板（slot `main`, key `dsh-session-graph`）：选图 / React Flow 画
 * Q/A 图谱 / 搜索 / 详情 / 分叉。数据通道：Host `/dsh-session-graph/api/*`，信封 {ok,value}。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { Background, Controls, Handle, MarkerType, Position, ReactFlow } from '@xyflow/react'
import flowCss from '@xyflow/react/dist/style.css'
import panelCss from './panel.css'

const h = React.createElement
const PANEL_ID = 'dsh-session-graph'
const LABEL = '会话图谱'
const reason = (cause) => String(cause?.message ?? cause)

/* ------------------------------- 图谱缓存 ------------------------------- */

/**
 * 图谱按「工作区 + 页」缓存在 sessionStorage：再进面板时先画上一次的图，
 * 后台再拉新数据。cache 只是提速，读不到/写不进都静默退化成原来的加载。
 */
const CACHE_PREFIX = 'dsh-session-graph:page:'
const LAST_KEY = 'dsh-session-graph:last'
const cacheKey = (target) => `${CACHE_PREFIX}${target.workspacePath}::${target.pageId}`

function readPageCache(target) {
  try {
    const raw = sessionStorage.getItem(cacheKey(target))
    if (raw === null) return null
    const value = JSON.parse(raw)
    return Array.isArray(value?.graph?.nodes) && Array.isArray(value.graph.edges) ? value.graph : null
  } catch {
    return null
  }
}

function writePageCache(target, graph) {
  try {
    sessionStorage.setItem(cacheKey(target), JSON.stringify({ savedAt: Date.now(), graph }))
  } catch {
    // 配额满或禁用了 sessionStorage：放弃缓存，不影响主流程。
  }
}

function clearPageCache(target) {
  try {
    sessionStorage.removeItem(cacheKey(target))
  } catch {
    // 同上。
  }
}

/** 记住上次看的页；重开面板时先按它取缓存，不必等 boot 返回。 */
function readLastTarget() {
  try {
    const value = JSON.parse(sessionStorage.getItem(LAST_KEY))
    return typeof value?.workspacePath === 'string' && typeof value?.pageId === 'string' ? value : null
  } catch {
    return null
  }
}

function writeLastTarget(target) {
  try {
    sessionStorage.setItem(LAST_KEY, JSON.stringify(target))
  } catch {
    // 同缓存：写不进就退化成普通加载。
  }
}

function clearLastTarget(target) {
  try {
    const last = readLastTarget()
    if (last?.workspacePath === target.workspacePath && last?.pageId === target.pageId) sessionStorage.removeItem(LAST_KEY)
  } catch {
    // 同上。
  }
}

/** 首帧预载：上次的页 + 它的图谱缓存。没有缓存就返回空，不阻塞正常启动。 */
function preload() {
  const target = readLastTarget()
  return { target, graph: target === null ? null : readPageCache(target) }
}

/* ------------------------------- 数据通道 ------------------------------- */

/** POST 到宿主 API，拆 {ok,value} 信封；失败抛 message。 */
async function call(method, payload = {}) {
  const url = new URL(`dsh-session-graph/api/${method}`, document.baseURI)
  const res = await fetch(url.href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
  const body = await res.json().catch(() => null)
  if (body?.ok !== true) throw new Error(body?.error?.message ?? `HTTP ${res.status}`)
  return body.value
}

/** 取宿主服务；插件可能跑在没有该服务的部署里。 */
function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** 打开原生会话：成功返回 null，失败返回给用户看的原因。openSession 自己会切回对话面板。 */
function openSession(ctx, sessionId) {
  const nav = service(ctx, 'uiWorkspace')
  if (typeof nav?.openSession !== 'function') return '找不到 uiWorkspace 服务，无法打开会话'
  try {
    nav.openSession(sessionId)
    return null
  } catch (cause) {
    return reason(cause)
  }
}

/** 打开会话后尽力滚到某一轮；原生聊天行带 data-chat-turn，DOM 变了就静默放弃。 */
function scrollToTurn(turn) {
  if (!Number.isFinite(turn)) return
  const attempt = (left) => {
    const row = document.querySelector(`[data-chat-turn="${turn}"]`)
    if (row !== null) return row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    if (left > 0) setTimeout(() => attempt(left - 1), 150)
  }
  setTimeout(() => attempt(6), 120)
}

/** markdown → 安全 HTML；失败返回 null，调用方退回纯文本。 */
function renderMarkdown(value) {
  try {
    return DOMPurify.sanitize(marked.parse(String(value ?? ''), { async: false }))
  } catch {
    return null
  }
}

/* ------------------------------ 文件链接 ------------------------------ */

const FILE_SCHEME = 'dsh-resource://file/'

/** encodeURIComponent 会编码冒号；文件地址要保留 `C:` 这样的盘符。 */
const encodeSegment = (segment) => encodeURIComponent(segment).replace(/%3A/gi, ':')
const encodePath = (path) => path.split('/').map(encodeSegment).join('/')

/** 生成 `dsh-resource://file/session/<id>/<path>`；path 相对会话工作区或为绝对路径。 */
function sessionFileAddress(sessionId, path) {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `${FILE_SCHEME}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`
}

/** 生成 `dsh-resource://file/absolute/<path>`；不依赖会话，用于绝对路径。 */
function absoluteFileAddress(path) {
  const normalized = path.replace(/\\/g, '/')
  const unc = normalized.startsWith('//')
  const absolute = normalized.replace(/^\/+/, '')
  return `${FILE_SCHEME}absolute/${unc ? '/' : ''}${encodePath(absolute)}`
}

const isDrivePath = (value) => /^[A-Za-z]:[\\/]/.test(value)
const isAbsolutePath = (value) => value.startsWith('/') || value.startsWith('\\') || isDrivePath(value)
const decodePath = (value) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 从 `#L12` / `#L12-L20` 取行号，打开预览时交给右侧栏定位。 */
function lineFromHref(href) {
  const match = /#L(\d+)(?:-L?\d+)?$/i.exec(href)
  return match === null ? undefined : Number(match[1])
}

/**
 * 判断一个 href 是否该交给文件预览。外链（http/https/mailto/...）返回 false，
 * 让浏览器按原行为打开；`#锚点` 也放过去。
 */
function isFileHref(href) {
  const raw = String(href ?? '').trim()
  if (raw === '' || raw.startsWith('#')) return false
  const lower = raw.toLowerCase()
  if (lower.startsWith(FILE_SCHEME) || lower.startsWith('file://')) return true
  // Windows 盘符（C:\...）看起来像 scheme，这里先排除。
  if (isDrivePath(raw)) return true
  return !/^[a-z][a-z0-9+.-]*:/i.test(raw)
}

/**
 * 把 markdown 链接解析成 dsh-resource 地址。相对路径要挂在节点所属会话上，
 * 绝对路径不依赖会话；解析不了时返回给用户看的原因。
 */
function fileAddressFor(node, href) {
  const raw = String(href ?? '').trim()
  const line = lineFromHref(raw)
  if (raw.toLowerCase().startsWith(FILE_SCHEME)) return { address: raw, line }
  if (raw.toLowerCase().startsWith('file://')) {
    try {
      const url = new URL(raw)
      let path = decodePath(url.pathname)
      if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
      if (url.hostname !== '') path = `//${url.hostname}${path}`
      return { address: absoluteFileAddress(path), line }
    } catch {
      return { error: `解析不了文件链接：${raw}` }
    }
  }
  const path = decodePath(raw.replace(/[?#].*$/, ''))
  if (path === '') return { error: '文件链接是空的' }
  if (isAbsolutePath(path)) return { address: absoluteFileAddress(path), line }
  const sessionId = node.liveSessionIds?.[0] ?? node.sessionIds?.[0]
  if (sessionId === undefined) return { error: '这个节点没有可用会话，无法定位相对路径' }
  return { address: sessionFileAddress(sessionId, path), line }
}

/** 打开文件预览；成功返回 null，失败返回原因。外链不会被传进来。 */
function openFilePath(ctx, node, href) {
  const target = fileAddressFor(node, href)
  if (target.error !== undefined) return target.error
  const right = service(ctx, 'sidebarRight')
  if (typeof right?.openResource !== 'function') return '找不到 sidebarRight 服务，无法打开文件'
  try {
    right.openResource(target.address, target.line === undefined ? undefined : { params: { line: target.line } })
    return null
  } catch (cause) {
    return reason(cause)
  }
}

/** 卡片/详情里的链接点击：外链放行，文件链接拦截后交给右侧栏。 */
function followLink(event, node, onOpenFile) {
  const anchor = event.target.closest?.('a[href]')
  if (anchor === null || anchor === undefined) return
  const href = anchor.getAttribute('href')
  // 先阻止冒泡：卡片根节点的点击会打开详情。
  event.stopPropagation()
  if (!isFileHref(href)) return
  event.preventDefault()
  onOpenFile?.(node, href)
}

/** 在已消毒的 HTML 里给命中词包 <mark>：只动文本节点，不碰标签。 */
function highlightHtml(html, query) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (html === null || html === '' || needle === '') return html
  const doc = document.implementation.createHTMLDocument('')
  const root = doc.createElement('div')
  root.innerHTML = html
  const hits = (element) =>
    [...element.childNodes].flatMap((child) =>
      child.nodeType === 1 ? hits(child) : child.nodeType === 3 && child.nodeValue.toLowerCase().includes(needle) ? [child] : [],
    )
  for (const node of hits(root)) {
    const text = node.nodeValue
    const lower = text.toLowerCase()
    const frag = doc.createDocumentFragment()
    let end = 0
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, end)) {
      if (at > end) frag.append(text.slice(end, at))
      const mark = doc.createElement('mark')
      mark.className = 'vlg-mark'
      mark.textContent = text.slice(at, at + needle.length)
      frag.append(mark)
      end = at + needle.length
    }
    if (end < text.length) frag.append(text.slice(end))
    node.parentNode.replaceChild(frag, node)
  }
  return root.innerHTML
}

function injectCss() {
  if (typeof document === 'undefined') return
  document.getElementById('dsh-session-graph-css')?.remove()
  const style = document.createElement('style')
  style.id = 'dsh-session-graph-css'
  style.textContent = `${flowCss}${panelCss}`
  document.head.appendChild(style)
  return () => document.getElementById('dsh-session-graph-css')?.remove()
}

/* -------------------------------- 组件 -------------------------------- */

const ICON = {
  jump: <g><path d="M7 17 17 7" /><path d="M9 7h8v8" /></g>,
  fork: <g><circle cx={6} cy={5} r={2} /><circle cx={6} cy={19} r={2} /><circle cx={18} cy={7} r={2} /><path d="M6 7v10" /><path d="M18 9v1a4 4 0 0 1-4 4H9" /></g>,
  close: <g><path d="M6 6l12 12" /><path d="M18 6 6 18" /></g>,
}

/** 普通按钮；primary / danger 只换配色。 */
const Btn = ({ primary = false, danger = false, ...rest }) => (
  <button type="button" className={`vlg-btn${primary ? ' vlg-btn--primary' : ''}${danger ? ' vlg-btn--danger' : ''}`} {...rest} />
)

/** 图标按钮：title + aria-label 提供提示；className 让卡片首行的小号图标复用同一套交互。 */
const IconButton = ({ label, icon, onClick, disabled = false, primary = false, className = '', title = label, ...rest }) => (
  <button type="button" className={`vlg-iconbtn${primary ? ' vlg-iconbtn--primary' : ''}${className === '' ? '' : ` ${className}`}`} title={title} aria-label={label} disabled={disabled} onClick={onClick} {...rest}>
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">{icon}</svg>
  </button>
)

/** 把命中词包成 <mark>，其余原样返回。 */
function Marked({ text, query }) {
  const needle = String(query ?? '').toLowerCase()
  if (needle === '' || text === '') return text
  const lower = text.toLowerCase()
  const parts = []
  let end = 0
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, end)) {
    parts.push(text.slice(end, at), <mark key={parts.length} className="vlg-mark">{text.slice(at, at + needle.length)}</mark>)
    end = at + needle.length
  }
  parts.push(text.slice(end))
  return parts
}

/** 一张 Q/A 卡片：首行轮次 + 右侧图标操作，正文上下用分隔线分开，回答按 markdown 渲染。 */
function TurnNode({ data }) {
  const { node, query = '', dim, hit, hitIndex, hitTotal, open, onOpen, onFork, onOpenDetail, onCloseDetail, onOpenFile } = data
  const owner = node.liveSessionIds[0]
  const cls = `vlg-node${node.orphan ? ' vlg-node--orphan' : ''}${dim ? ' vlg-node--dim' : ''}${hit ? ' vlg-node--hit' : ''}`
  // 卡片里的控件不该冒泡到卡片（点卡片 = 开详情），也不该触发画布拖拽。
  const press = (run) => (event) => {
    event.stopPropagation()
    run()
  }
  const stopDrag = (event) => event.stopPropagation()
  const answerHtml = node.a === '' ? null : highlightHtml(renderMarkdown(node.a), query)
  return (
    <div className={cls} style={node.bg === undefined ? undefined : { background: node.bg }} onClick={(event) => onOpenDetail(node, event)}>
      <Handle id="t" type="target" position={Position.Top} className="vlg-handle" />
      <Handle id="b" type="source" position={Position.Bottom} className="vlg-handle" />
      <div className="vlg-node__head">
        <span className="vlg-node__turn">第 {node.turn} 轮</span>
        {node.orphan ? <span className="vlg-chip vlg-chip--warn">孤儿</span> : null}
        {hit && hitTotal > 1 ? <span className="vlg-node__hit">{`${hitIndex}/${hitTotal}`}</span> : null}
        <span className="vlg-spacer" />
        <IconButton
          label="跳转"
          title={owner === undefined ? '这个会话已不存在（孤儿节点）' : '在会话里跳到这一轮'}
          icon={ICON.jump}
          className="vlg-node__act nodrag nopan"
          disabled={owner === undefined}
          onPointerDown={stopDrag}
          onClick={press(() => onOpen(node))}
        />
        <IconButton
          label="分叉"
          title={node.endSeq === null ? '这一轮还没结束，不能分叉' : '从这一轮的回答处分叉'}
          icon={ICON.fork}
          className="vlg-node__act nodrag nopan"
          disabled={node.endSeq === null || owner === undefined}
          onPointerDown={stopDrag}
          onClick={press(() => onFork(node))}
        />
        {open ? <IconButton label="关闭（Esc）" icon={ICON.close} className="vlg-node__act nodrag nopan" onPointerDown={stopDrag} onClick={press(onCloseDetail)} /> : null}
      </div>
      {/* 提问与回答各占一块：提问按内容定高（最多两行），回答只拿剩余空间，互不挤压。 */}
      <div className="vlg-node__body">
        <div className="vlg-node__q">{node.q !== '' ? <Marked text={node.q} query={query} /> : '（没有提问文本）'}</div>
        <hr className="vlg-node__sep" />
        {node.a !== '' ? (
          <div className="vlg-node__a" onClick={(event) => followLink(event, node, onOpenFile)}>
            {answerHtml !== null
              ? <div className="vlg-md vlg-md--card" dangerouslySetInnerHTML={{ __html: answerHtml }} />
              : <Marked text={node.a} query={query} />}
          </div>
        ) : <div className="vlg-node__a vlg-node__a--pending">（还没有回答）</div>}
      </div>
    </div>
  )
}

const NODE_TYPES = { turn: TurnNode }

const SidebarIcon = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
    <circle cx={12} cy={4.5} r={2.2} /><circle cx={12} cy={12} r={2.2} />
    <circle cx={5.5} cy={19.5} r={2.2} /><circle cx={18.5} cy={19.5} r={2.2} />
    <path d="M12 6.7v3.1" /><path d="M10.2 14 6.8 17.6" /><path d="M13.8 14 17.2 17.6" />
  </svg>
)

/** 点卡片打开的详情：居中模态，头部左边轮次信息、右边图标操作，主体按 markdown 渲染。 */
function DetailModal({ node, query, onOpen, onFork, onClose, onOpenFile }) {
  const body = (value, fallback, style) => {
    const html = highlightHtml(renderMarkdown(value), query)
    return value !== '' && html !== null
      ? <div className="vlg-md" dangerouslySetInnerHTML={{ __html: html }} />
      : <div className="vlg-md" style={style}><Marked text={value !== '' ? value : fallback} query={query} /></div>
  }
  return (
    <div className="vlg-modal" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="vlg-detail">
        <div className="vlg-detail__head">
          <span className="vlg-detail__meta">{`第 ${node.turn} 轮 · ${node.sessionIds.length} 个会话${node.orphan ? ' · 孤儿' : ''}`}</span>
          <IconButton label="跳转" icon={ICON.jump} primary onClick={() => onOpen(node)} />
          <IconButton label="分叉" icon={ICON.fork} disabled={node.endSeq === null || node.liveSessionIds.length === 0} onClick={() => onFork(node)} />
          <IconButton label="关闭（Esc）" icon={ICON.close} onClick={onClose} />
        </div>
        <div className="vlg-detail__body" onClick={(event) => followLink(event, node, onOpenFile)}>
          {body(node.q, '（没有提问文本）', { whiteSpace: 'pre-wrap' })}
          <hr className="vlg-detail__sep" />
          {body(node.a, '（还没有回答）', { whiteSpace: 'pre-wrap', color: '#333333' })}
        </div>
      </div>
    </div>
  )
}

/* --------------------------------- App --------------------------------- */

export function App({ ctx }) {
  // 上次的页与缓存只在首次渲染读一次：先出图，boot/page 在后台补。
  const [initial] = useState(() => preload())
  const [pages, setPages] = useState([])
  const [workspaces, setWorkspaces] = useState([])
  const [selection, setSelection] = useState(initial.target)
  const [graph, setGraph] = useState(initial.graph)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState('') // '' | 'delete' | 'prune'：两步确认的第一步
  const [notice, setNotice] = useState(null)
  const [error, setError] = useState(null)
  const [showCreate, setShowCreate] = useState(false)
  // 搜索与过滤：query 是匹配条件，sessionFilter 是范围，两者取交集。
  const [query, setQuery] = useState('')
  const [sessionFilter, setSessionFilter] = useState(null)
  const [detail, setDetail] = useState(null)
  const [hitIndex, setHitIndex] = useState(0)
  const [draft, setDraft] = useState({ workspacePath: '', title: '' })
  const searchRef = useRef(null)
  const flowRef = useRef(null)
  const lock = useRef(false) // 连点保护：setBusy 要等下一次渲染才生效，双击会开两个会话。

  /** 所有写操作共用：加锁、置忙、清错、兜底报错。 */
  const run = useCallback(async (work) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (cause) {
      setError(reason(cause))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }, [])

  const loadBoot = useCallback(async () => {
    const data = await call('boot')
    setWorkspaces(data.workspaces ?? [])
    setPages(data.pages ?? [])
    return data.pages ?? []
  }, [])

  const loadPage = useCallback(async (target) => {
    const data = await call('page', { workspacePath: target.workspacePath, pageId: target.pageId })
    if (data.graph !== undefined && data.graph !== null) writePageCache(target, data.graph)
    writeLastTarget(target)
    setGraph(data.graph)
    setSelection(target)
    // 换页时详情和命中序号都属于旧图；过滤条件只有在新图里还读得到时才保留。
    setDetail(null)
    setHitIndex(0)
    const live = new Set(
      (data.graph?.sessions ?? [])
        .filter((session) => !session.missing && !session.archived)
        .map((session) => session.sessionId),
    )
    setSessionFilter((current) => (current === null || live.has(current) ? current : null))
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const all = await loadBoot()
      const keep = all.find((page) => page.id === selection?.pageId && page.workspacePath === selection?.workspacePath)
      const next = keep ?? all[0]
      if (next === undefined) {
        setSelection(null)
        setGraph(null)
        return
      }
      const target = { workspacePath: next.workspacePath, pageId: next.id }
      // 先用上一次的缓存把画布画出来，再等 Host 的新数据；换页且没缓存时清空旧图。
      const cached = readPageCache(target)
      const samePage = selection?.pageId === target.pageId && selection?.workspacePath === target.workspacePath
      if (cached !== null) {
        setGraph(cached)
        setSelection(target)
      } else if (!samePage) {
        setGraph(null)
      }
      await loadPage(target)
    } catch (cause) {
      setError(reason(cause))
    } finally {
      setLoading(false)
    }
  }, [loadBoot, loadPage, selection])

  // 样式由 register 注入；挂载时只加载一次数据，之后用「刷新」。
  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onSelect = useCallback(
    async (value) => {
      setArmed('')
      setNotice(null)
      if (value === '') {
        setSelection(null)
        setGraph(null)
        return
      }
      const [workspacePath, pageId] = value.split('::')
      const target = { workspacePath, pageId }
      setLoading(true)
      setError(null)
      setGraph(readPageCache(target))
      setSelection(target)
      try {
        await loadPage(target)
      } catch (cause) {
        setError(reason(cause))
      } finally {
        setLoading(false)
      }
    },
    [loadPage],
  )

  const onCreate = useCallback(async () => {
    const workspacePath = draft.workspacePath !== '' ? draft.workspacePath : (workspaces[0]?.path ?? '')
    if (workspacePath === '') return
    await run(async () => {
      const created = await call('create', { workspacePath, title: draft.title })
      setShowCreate(false)
      setDraft({ workspacePath, title: '' })
      await loadBoot()
      await loadPage({ workspacePath: created.page.workspacePath, pageId: created.page.id })
      openSession(ctx, created.sessionId)
    })
  }, [ctx, draft, loadBoot, loadPage, run, workspaces])

  /** 第一次点只是进入待确认状态，再点一次才真的删。 */
  const onDelete = useCallback(async () => {
    if (selection === null) return
    if (armed !== 'delete') return setArmed('delete')
    await run(async () => {
      setArmed('')
      await call('delete', { workspacePath: selection.workspacePath, pageId: selection.pageId })
      clearPageCache(selection)
      clearLastTarget(selection)
      setSelection(null)
      setGraph(null)
      await refresh()
    })
  }, [armed, refresh, run, selection])

  /** 清掉 pages.json 里「会话日志已经不在了」的条目，让图谱少几条空洞。 */
  const onPrune = useCallback(async () => {
    if (selection === null) return
    if (armed !== 'prune') return setArmed('prune')
    await run(async () => {
      setArmed('')
      setNotice(null)
      const result = await call('prune', { workspacePath: selection.workspacePath, pageId: selection.pageId })
      setNotice(result.removed.length > 0 ? `已清理 ${result.removed.length} 个失效会话` : '没有失效会话')
      await refresh()
    })
  }, [armed, refresh, run, selection])

  /** 打开归属会话（共享前缀归最早的会话），并尽力滚到这一轮。 */
  const openNode = useCallback(
    (node, sessionId = node.liveSessionIds[0]) => {
      setDetail(null)
      if (sessionId === undefined) return setError('这一轮没有可打开的会话')
      setError(openSession(ctx, sessionId))
      scrollToTurn(node.turn)
    },
    [ctx],
  )

  /** 文件链接 → 右侧栏预览；失败只提示，不打断卡片。 */
  const onOpenFile = useCallback(
    (node, href) => {
      const problem = openFilePath(ctx, node, href)
      if (problem !== null) setError(problem)
    },
    [ctx],
  )

  const onFork = useCallback(
    async (node) => {
      const sessionId = node.liveSessionIds[0]
      if (selection === null || sessionId === undefined) return
      await run(async () => {
        const created = await call('fork', { workspacePath: selection.workspacePath, pageId: selection.pageId, sessionId, atSeq: node.endSeq })
        await loadPage({ workspacePath: selection.workspacePath, pageId: selection.pageId })
        setError(openSession(ctx, created.sessionId))
      })
    },
    [ctx, loadPage, run, selection],
  )

  // 命中集合：只搜「范围内的会话」，范围之外不参与匹配。
  const hitIds = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return []
    const nodes = graph?.nodes ?? []
    const scoped = sessionFilter === null ? nodes : nodes.filter((node) => node.sessionIds.includes(sessionFilter))
    return scoped.filter((node) => `${node.q} ${node.a}`.toLowerCase().includes(needle)).map((node) => node.id)
  }, [graph, query, sessionFilter])

  const hitOrder = useMemo(() => new Map(hitIds.map((id, index) => [id, index])), [hitIds])

  // 淡出集合：会话过滤之外，或搜索未命中的节点。
  const dimIds = useMemo(() => {
    const set = new Set()
    for (const node of graph?.nodes ?? []) {
      if (sessionFilter !== null && !node.sessionIds.includes(sessionFilter)) set.add(node.id)
      else if (query.trim() !== '' && !hitOrder.has(node.id)) set.add(node.id)
    }
    return set
  }, [graph, query, sessionFilter, hitOrder])

  const liveSessions = useMemo(() => (graph?.sessions ?? []).filter((entry) => entry.missing !== true), [graph])

  // 会话标签：编号和 host 的分叉命名同源（整页第 N 个 fork = 分支 N），读得到真标题就优先显示。
  const sessionLabels = useMemo(() => {
    const labels = new Map()
    let forks = 0
    for (const entry of graph?.sessions ?? []) {
      if (entry.kind === 'fork') forks += 1
      // 分叉会话的标题自带「· 分支 N」，编号优先跟标题走（清理过失效会话也不会错位）。
      const suffix = typeof entry.title === 'string' ? /· 分支 (\d+)$/.exec(entry.title) : null
      const short = entry.kind !== 'fork' ? '主' : `分支 ${suffix === null ? forks : suffix[1]}`
      const full = typeof entry.title === 'string' && entry.title !== '' ? entry.title : entry.kind === 'fork' ? short : '主会话'
      labels.set(entry.sessionId, { short, full })
    }
    return labels
  }, [graph])

  useEffect(() => setHitIndex(0), [query, sessionFilter]) // 换条件时回到第一个命中

  // 当前命中居中（不改变缩放，避免整图缩得太小）。
  useEffect(() => {
    const node = (graph?.nodes ?? []).find((entry) => entry.id === hitIds[hitIndex])
    if (node !== undefined) flowRef.current?.setCenter(node.x + 130, node.y + 70, { zoom: 1, duration: 350 })
  }, [hitIndex, hitIds, graph])

  // Ctrl/Cmd+K 聚焦搜索，Esc 先关详情再清空，↑/↓ 在命中之间跳。
  useEffect(() => {
    const onKey = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        return searchRef.current?.focus()
      }
      if (event.key === 'Escape') return detail !== null ? setDetail(null) : setQuery('')
      if (hitIds.length === 0 || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setHitIndex((index) => (index + step + hitIds.length) % hitIds.length)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detail, hitIds])

  const flowNodes = useMemo(
    () =>
      (graph?.nodes ?? []).map((node) => ({
        id: node.id,
        type: 'turn',
        position: { x: node.x, y: node.y },
        draggable: false,
        selectable: false,
        style: { pointerEvents: 'all' }, // 不可选不可拖时 React Flow 会写死 pointer-events:none，改回来
        data: {
          node,
          onOpen: openNode,
          onFork,
          onOpenDetail: (target) => setDetail({ node: target }),
          onCloseDetail: () => setDetail(null),
          onOpenFile,
          open: detail?.node.id === node.id,
          query: query.trim(),
          hit: hitOrder.has(node.id),
          hitIndex: (hitOrder.get(node.id) ?? 0) + 1,
          hitTotal: hitIds.length,
          dim: dimIds.has(node.id),
        },
      })),
    [detail, graph, hitIds, hitOrder, dimIds, onFork, onOpenFile, openNode, query],
  )

  const flowEdges = useMemo(
    () =>
      (graph?.edges ?? []).map((edge) => {
        const stroke = edge.orphan ? '#7a5c5c' : (edge.color ?? '#b3b3b3')
        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          // 卡片只有上/下两个连接点：父卡片底部 → 子卡片顶部，直线。
          sourceHandle: 'b',
          targetHandle: 't',
          type: 'straight',
          markerEnd: { type: MarkerType.ArrowClosed, width: 10, height: 10, color: stroke },
          // 两头任意一头被淡出，连线也跟着淡出。
          style: {
            stroke,
            strokeWidth: 1.4,
            opacity: dimIds.has(edge.source) || dimIds.has(edge.target) ? 0.12 : 1,
            ...(edge.orphan ? { strokeDasharray: '6 5' } : {}),
          },
        }
      }),
    [graph, dimIds],
  )

  const groups = useMemo(() => {
    const byWorkspace = new Map()
    for (const page of pages) {
      const key = page.workspacePath ?? ''
      if (!byWorkspace.has(key)) byWorkspace.set(key, { title: page.workspaceTitle ?? key, pages: [] })
      byWorkspace.get(key).pages.push(page)
    }
    return [...byWorkspace.entries()]
  }, [pages])

  const selectedValue = selection === null ? '' : `${selection.workspacePath}::${selection.pageId}`
  const createDraft = () => {
    setShowCreate((value) => !value)
    if (draft.workspacePath === '') setDraft((value) => ({ ...value, workspacePath: workspaces[0]?.path ?? '' }))
  }

  return (
    <div className="vlg-root">
      <div className="vlg-head">
        <span className="vlg-title">{LABEL}</span>
        <select className="vlg-select" value={selectedValue} disabled={pages.length === 0} onChange={(event) => void onSelect(event.target.value)}>
          {pages.length === 0 ? <option value="">（还没有图谱）</option> : null}
          {groups.map(([workspacePath, group]) => (
            <optgroup key={workspacePath} label={group.title}>
              {group.pages.map((page) => <option key={`${workspacePath}::${page.id}`} value={`${workspacePath}::${page.id}`}>{page.title}</option>)}
            </optgroup>
          ))}
        </select>
        <input ref={searchRef} className="vlg-search" type="search" placeholder="搜索提问或回答（Ctrl+K）" value={query} disabled={graph === null} onChange={(event) => setQuery(event.target.value)} />
        {loading ? <span className="vlg-chip">加载中…</span> : null}
        <Btn onClick={createDraft}>新建图谱</Btn>
        <Btn danger={armed === 'delete'} disabled={selection === null || busy} title="只从图谱里移除这一页，会话本身不删" onClick={() => void onDelete()}>
          {armed === 'delete' ? '确认删除？' : '删除图谱'}
        </Btn>
        <Btn disabled={busy} onClick={() => void refresh()}>刷新</Btn>
        <Btn danger={armed === 'prune'} disabled={selection === null || busy} title="把日志已经不在的会话从 pages.json 里去掉，不动会话数据" onClick={() => void onPrune()}>
          {armed === 'prune' ? '确认清理？' : '清理失效'}
        </Btn>
        {/* 会话筛选：点一下只看这一支，再点取消。和搜索取交集。 */}
        {liveSessions.length > 1 ? (
          <div className="vlg-sessions" style={{ width: '100%' }}>
            <span className="vlg-sessions__label">会话筛选</span>
            {liveSessions.map((session) => {
              const label = sessionLabels.get(session.sessionId)
              return (
                <button
                  key={session.sessionId}
                  type="button"
                  className="vlg-chip vlg-chip--session"
                  data-on={sessionFilter === session.sessionId ? 'true' : 'false'}
                  title={`${label?.full ?? session.sessionId}（${session.sessionId}）`}
                  onClick={() => setSessionFilter(sessionFilter === session.sessionId ? null : session.sessionId)}
                >
                  {label?.full ?? '分支'}
                </button>
              )
            })}
            {sessionFilter !== null ? <Btn onClick={() => setSessionFilter(null)}>看全部</Btn> : null}
          </div>
        ) : null}
      </div>

      {error !== null ? <div className="vlg-error">{error}</div> : null}
      {notice !== null ? <div className="vlg-notice">{notice}</div> : null}

      {showCreate ? (
        <div className="vlg-pop">
          <label htmlFor="vlg-ws">工作区</label>
          <select id="vlg-ws" className="vlg-select" value={draft.workspacePath} onChange={(event) => setDraft((value) => ({ ...value, workspacePath: event.target.value }))}>
            {workspaces.map((workspace) => <option key={workspace.path} value={workspace.path}>{workspace.title ?? workspace.path}</option>)}
          </select>
          <label htmlFor="vlg-title">图谱名称</label>
          <input
            id="vlg-title"
            className="vlg-input"
            value={draft.title}
            placeholder="例如：线性代数"
            onChange={(event) => setDraft((value) => ({ ...value, title: event.target.value }))}
            onKeyDown={(event) => { if (event.key === 'Enter') void onCreate() }}
          />
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <Btn onClick={() => setShowCreate(false)}>取消</Btn>
            <Btn primary disabled={busy} onClick={() => void onCreate()}>{busy ? '创建中…' : '创建并开始'}</Btn>
          </div>
        </div>
      ) : null}

      {detail !== null ? (
        <DetailModal
          node={detail.node}
          query={query.trim()}
          onOpen={openNode}
          onFork={(node) => { setDetail(null); void onFork(node) }}
          onClose={() => setDetail(null)}
          onOpenFile={onOpenFile}
        />
      ) : null}

      <div className="vlg-canvas">
        {graph !== null && graph.nodes.length > 0 ? (
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={NODE_TYPES}
            onInit={(instance) => { flowRef.current = instance }}
            fitView
            fitViewOptions={{ padding: 0.25 }}
            minZoom={0.15} maxZoom={1.6}
            proOptions={{ hideAttribution: true }}
            nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
            panOnScroll zoomOnScroll
          >
            <Background gap={20} size={1} color="#e2e2e2" />
            <Controls showInteractive={false} />
          </ReactFlow>
        ) : (
          <div className="vlg-empty">
            <h2>{graph === null ? '选一个图谱' : '这个图谱还没有对话'}</h2>
            <p>
              {graph === null
                ? '上方下拉框里挑一个，或者新建一个图谱。'
                : '在这里开始第一轮对话：点「新建图谱」会直接进入原生会话。回这里刷新就能看到第一轮 Q/A。'}
            </p>
            {graph !== null && graph.nodes.length === 0 ? (
              <Btn primary onClick={() => { const session = liveSessions[0]; if (session !== undefined) openSession(ctx, session.sessionId) }}>
                打开这个图谱的会话
              </Btn>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}

/* -------------------------------- 注册 -------------------------------- */

export function register() {
  return {
    inject: ['slots', 'sidebarRight'],
    apply(ctx) {
      ctx.effect(() => injectCss(), 'dsh-session-graph: styles')
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 41, label: () => LABEL }, SidebarIcon),
      )
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(App, { ctx })))
    },
  }
}

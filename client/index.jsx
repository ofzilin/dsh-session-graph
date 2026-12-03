/**
 * DSH Session Graph — Client half.
 *
 * 一个 workspace 级中央面板（slots `main`, key `dsh-session-graph`）：
 *   - 左/上：图谱选择器（按工作区分组）+ 新建 + 刷新；
 *   - 主体：React Flow 画的 Q/A 图谱，节点 = 一轮提问/回答；
 *   - 点节点「打开」→ 原生会话；「分叉」→ 在该轮回答处分叉并登记进本页。
 *
 * 数据通道：Host `/dsh-session-graph/api/*`，信封 {ok,value} / {ok:false,error}。
 * 构建：build.mjs 用 esbuild 把本文件（含 @xyflow/react）打成单文件 client.js。
 */
import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
} from '@xyflow/react'
import flowCss from '@xyflow/react/dist/style.css'

const h = React.createElement

const PANEL_ID = 'dsh-session-graph'
const LABEL = '会话图谱'

/* ------------------------------- 数据通道 ------------------------------- */

async function call(method, payload = {}) {
  const url = new URL(`dsh-session-graph/api/${method}`, document.baseURI)
  const res = await fetch(url.href, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await res.json().catch(() => null)
  if (body === null || body.ok !== true) {
    throw new Error(body?.error?.message ?? `HTTP ${res.status}`)
  }
  return body.value
}

function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/**
 * 打开原生会话。返回 null 表示成功，否则返回给用户看的原因。
 * 注意：openSession 自己会切回对话面板，所以不要再调 layout.selectPanel。
 */
function openSession(ctx, sessionId) {
  const nav = service(ctx, 'uiWorkspace')
  if (nav === undefined || typeof nav.openSession !== 'function') {
    return '找不到 uiWorkspace 服务，无法打开会话'
  }
  try {
    nav.openSession(sessionId)
    return null
  } catch (cause) {
    return String(cause?.message ?? cause)
  }
}

/**
 * 打开会话后尽力滚到某一轮。原生聊天行带 data-chat-turn，DOM 结构变了就静默放弃。
 */
function scrollToTurn(turn) {
  if (typeof document === 'undefined' || !Number.isFinite(turn)) return
  const attempt = (left) => {
    const row = document.querySelector(`[data-chat-turn="${turn}"]`)
    if (row !== null) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return
    }
    if (left > 0) setTimeout(() => attempt(left - 1), 150)
  }
  setTimeout(() => attempt(6), 120)
}

/** 把 markdown 渲染成安全 HTML；失败时返回 null，调用方退回纯文本。 */
function renderMarkdown(text) {
  try {
    return DOMPurify.sanitize(marked.parse(String(text ?? ''), { async: false }))
  } catch {
    return null
  }
}

/** 在已消毒的 HTML 里给命中词包 <mark>（只动文本节点，不碰标签）。 */
function highlightHtml(html, query) {
  if (html === null || html === '') return html
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return html
  const doc = document.implementation.createHTMLDocument('')
  const root = doc.createElement('div')
  root.innerHTML = html
  // 收集文本节点（自己走一遍，不依赖 DOMParser / NodeFilter 全局）。
  const targets = []
  const collect = (element) => {
    for (const child of Array.from(element.childNodes)) {
      if (child.nodeType === 3) targets.push(child)
      else if (child.nodeType === 1) collect(child)
    }
  }
  collect(root)
  const matched = targets.filter((node) => node.nodeValue.toLowerCase().includes(needle))
  for (const node of matched) {
    const text = node.nodeValue
    const lower = text.toLowerCase()
    const frag = doc.createDocumentFragment()
    let at = lower.indexOf(needle)
    let index = 0
    while (at !== -1) {
      if (at > index) frag.appendChild(doc.createTextNode(text.slice(index, at)))
      const mark = doc.createElement('mark')
      mark.className = 'vlg-mark'
      mark.textContent = text.slice(at, at + needle.length)
      frag.appendChild(mark)
      index = at + needle.length
      at = lower.indexOf(needle, index)
    }
    if (index < text.length) frag.appendChild(doc.createTextNode(text.slice(index)))
    node.parentNode.replaceChild(frag, node)
  }
  return root.innerHTML
}

/* --------------------------------- 样式 --------------------------------- */

const OUR_CSS = `
.vlg-root { display: flex; flex-direction: column; flex: 1; min-height: 0; background: #ffffff; color: #111111; }
.vlg-head { position: relative; z-index: 10; display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: #ffffff; border-bottom: 1px solid #e4e4e4; box-shadow: 0 2px 6px rgba(0, 0, 0, .06); flex-wrap: wrap; }
.vlg-title { font-size: 13px; font-weight: 600; letter-spacing: .02em; color: #111111; }
.vlg-spacer { flex: 1; }
.vlg-select, .vlg-input { background: #ffffff; color: #111111; border: 1px solid #d6d6d6; border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 12px; }
.vlg-search { flex: 1 1 220px; min-width: 160px; max-width: 520px; background: #ffffff; color: #111111; border: 1px solid #d6d6d6; border-radius: 6px; padding: 5px 10px; font: inherit; font-size: 12px; outline: none; }
.vlg-search:focus { border-color: #111111; box-shadow: 0 0 0 2px rgba(17, 17, 17, .08); }
.vlg-sessions { display: flex; align-items: center; gap: 6px; }
.vlg-sessions__label { font-size: 10px; color: #8a8a8a; letter-spacing: .04em; }
.vlg-btn { background: #ffffff; color: #111111; border: 1px solid #d6d6d6; border-radius: 6px; padding: 4px 9px; font: inherit; font-size: 11px; cursor: pointer; }
.vlg-btn:hover { border-color: #9a9a9a; background: #f6f6f6; }
.vlg-btn[disabled] { opacity: .4; cursor: default; }
.vlg-btn--primary { background: #111111; border-color: #111111; color: #ffffff; }
.vlg-btn--danger { background: #ffffff; border-color: #c0392b; color: #b3261e; }
.vlg-iconbtn { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border-radius: 6px; border: 1px solid #d6d6d6; background: #ffffff; color: #333333; cursor: pointer; }
.vlg-iconbtn:hover { background: #f2f2f2; border-color: #9a9a9a; }
.vlg-iconbtn[disabled] { opacity: .35; cursor: default; }
.vlg-iconbtn--primary { background: #111111; border-color: #111111; color: #ffffff; }
.vlg-iconbtn--primary:hover { background: #2a2a2a; border-color: #2a2a2a; }
.vlg-error { margin: 8px 14px 0; padding: 8px 10px; border-radius: 6px; background: #fdecec; border: 1px solid #f0b4b4; color: #a21818; font-size: 12px; }
.vlg-notice { margin: 8px 14px 0; padding: 8px 10px; border-radius: 6px; background: #eef7ee; border: 1px solid #bfe0bf; color: #23612a; font-size: 12px; }
.vlg-canvas { flex: 1; min-height: 0; position: relative; background: #ffffff; }
.vlg-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: #666666; font-size: 13px; text-align: center; padding: 24px; }
.vlg-empty h2 { font-size: 15px; color: #111111; margin: 0; }
.vlg-node { position: relative; box-sizing: border-box; width: 260px; height: 210px; display: flex; flex-direction: column; overflow: hidden; border-radius: 10px; border: 1px solid #d6d6d6; background: #ffffff; padding: 10px 12px 8px; box-shadow: 0 2px 8px rgba(0, 0, 0, .06); font-size: 12px; color: #111111; transition: opacity .15s ease, box-shadow .15s ease; }
.vlg-node--dim { opacity: .2; }
.vlg-node--hit { border-color: #111111; box-shadow: 0 0 0 2px rgba(17, 17, 17, .14), 0 2px 8px rgba(0, 0, 0, .06); }
.vlg-node--orphan { border-style: dashed; opacity: .72; }
.vlg-handle { width: 6px; height: 6px; background: #c4c4c4; border: none; }
.vlg-node__turn { font-size: 10px; letter-spacing: .06em; color: #8a8a8a; margin-bottom: 3px; }
.vlg-node__hit { position: absolute; top: 6px; right: 8px; font-size: 10px; color: #8a8a8a; }
.vlg-node__q { font-weight: 600; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.vlg-node__a { margin-top: 5px; line-height: 1.35; color: #444444; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.vlg-node__a--pending { font-style: italic; color: #9a9a9a; }
.vlg-node__foot { display: flex; align-items: center; gap: 6px; margin-top: auto; padding-top: 8px; }
.vlg-node__sessions { display: flex; align-items: center; gap: 4px; margin-top: 6px; }
.vlg-mark { background: #fff2a8; color: #111111; padding: 0 1px; border-radius: 2px; }
.vlg-chip { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: #f0f0f0; color: #555555; }
.vlg-chip--warn { background: #fdecec; color: #a21818; }
.vlg-chip--session { cursor: pointer; background: #ffffff; border: 1px solid #d6d6d6; }
.vlg-chip--session[data-on="true"] { border-color: #111111; color: #111111; font-weight: 600; }
.vlg-modal { position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, .16); }
.vlg-detail { width: min(1100px, 78vw); height: min(820px, 78vh); max-width: calc(100vw - 24px); max-height: calc(100vh - 24px); display: flex; flex-direction: column; overflow: hidden; border-radius: 12px; border: 1px solid #e0e0e0; background: #ffffff; box-shadow: 0 18px 48px rgba(0, 0, 0, .24); color: #111111; }
.vlg-detail__head { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; padding: 9px 12px; border-bottom: 1px solid #ececec; background: #ffffff; }
.vlg-detail__meta { font-size: 10px; color: #8a8a8a; letter-spacing: .04em; margin-right: auto; }
.vlg-detail__body { flex: 1 1 auto; overflow: auto; padding: 12px 14px; }
.vlg-detail__sep { border: none; border-top: 1px solid #ececec; margin: 12px 0; }
.vlg-node__close { position: absolute; top: 4px; right: 6px; padding: 1px 6px; font-size: 10px; }
.vlg-md { font-size: 12.5px; line-height: 1.6; color: #222222; word-break: break-word; }
.vlg-md > :first-child { margin-top: 0; }
.vlg-md h1, .vlg-md h2, .vlg-md h3, .vlg-md h4 { margin: 10px 0 6px; font-size: 13px; line-height: 1.4; color: #111111; }
.vlg-md p { margin: 0 0 8px; }
.vlg-md ul, .vlg-md ol { margin: 0 0 8px; padding-left: 20px; }
.vlg-md li { margin: 2px 0; }
.vlg-md code { background: #f3f3f3; padding: 1px 4px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; }
.vlg-md pre { background: #f6f6f6; border: 1px solid #ececec; border-radius: 8px; padding: 10px; overflow: auto; }
.vlg-md pre code { background: none; padding: 0; }
.vlg-md blockquote { margin: 0 0 8px; padding: 2px 10px; border-left: 3px solid #d6d6d6; color: #555555; }
.vlg-md table { border-collapse: collapse; margin: 0 0 8px; }
.vlg-md th, .vlg-md td { border: 1px solid #e4e4e4; padding: 3px 8px; font-size: 11.5px; }
.vlg-md a { color: #1a56c4; }
.vlg-pop { position: absolute; top: 52px; right: 14px; z-index: 20; width: 280px; display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 10px; border: 1px solid #e0e0e0; background: #ffffff; box-shadow: 0 10px 30px rgba(0, 0, 0, .12); color: #111111; }
.vlg-pop label { font-size: 11px; color: #777777; }
.vlg-flow .react-flow__attribution { display: none; }
`

function injectCss() {
  if (typeof document === 'undefined') return
  const existing = document.getElementById('dsh-session-graph-css')
  if (existing !== null) existing.remove()
  const style = document.createElement('style')
  style.id = 'dsh-session-graph-css'
  style.textContent = `${flowCss}${OUR_CSS}`
  document.head.appendChild(style)
  return () => {
    const node = document.getElementById('dsh-session-graph-css')
    if (node !== null) node.remove()
  }
}

/* -------------------------------- 节点 -------------------------------- */

const ICON = {
  jump: h('g', null, h('path', { d: 'M7 17 17 7' }), h('path', { d: 'M9 7h8v8' })),
  fork: h(
    'g',
    null,
    h('circle', { cx: 6, cy: 5, r: 2 }),
    h('circle', { cx: 6, cy: 19, r: 2 }),
    h('circle', { cx: 18, cy: 7, r: 2 }),
    h('path', { d: 'M6 7v10' }),
    h('path', { d: 'M18 9v1a4 4 0 0 1-4 4H9' }),
  ),
  close: h('g', null, h('path', { d: 'M6 6l12 12' }), h('path', { d: 'M18 6 6 18' })),
}

/** 图标按钮：靠 title 和 aria-label 提供提示。 */
function IconButton({ label, icon, onClick, disabled = false, primary = false }) {
  return h(
    'button',
    {
      type: 'button',
      className: `vlg-iconbtn${primary ? ' vlg-iconbtn--primary' : ''}`,
      title: label,
      'aria-label': label,
      disabled,
      onClick,
    },
    h(
      'svg',
      {
        width: 14,
        height: 14,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
      icon,
    ),
  )
}

/** 把命中词包成 <mark>，其余原样返回。 */
function Marked({ text, query }) {
  if (query === '' || text === '') return text
  const lower = text.toLowerCase()
  const needle = query.toLowerCase()
  let at = lower.indexOf(needle)
  if (at === -1) return text
  const parts = []
  let index = 0
  while (at !== -1) {
    if (at > index) parts.push(text.slice(index, at))
    parts.push(h('mark', { key: `m${parts.length}`, className: 'vlg-mark' }, text.slice(at, at + needle.length)))
    index = at + needle.length
    at = lower.indexOf(needle, index)
  }
  if (index < text.length) parts.push(text.slice(index))
  return parts
}

function TurnNode({ data }) {
  const node = data.node
  const dim = data.dim === true
  const hit = data.hit === true
  const query = data.query ?? ''
  const owner = node.liveSessionIds[0]
  const className = `vlg-node${node.orphan ? ' vlg-node--orphan' : ''}${dim ? ' vlg-node--dim' : ''}${hit ? ' vlg-node--hit' : ''}`
  return h(
    'div',
    {
      className,
      // 卡片底色跟着所属会话走，分叉后换色。
      style: node.bg === undefined ? undefined : { background: node.bg },
      onClick: (event) => data.onOpenDetail(node, event),
    },
    h(Handle, { id: 't', type: 'target', position: Position.Top, className: 'vlg-handle' }),
    h(Handle, { id: 'b', type: 'source', position: Position.Bottom, className: 'vlg-handle' }),
    // 详情打开时，右上角让位给「关闭」。
    data.open === true
      ? h(
          'button',
          {
            type: 'button',
            className: 'vlg-btn vlg-node__close nodrag nopan',
            title: '关闭详情',
            onPointerDown: (event) => { event.stopPropagation() },
            onClick: (event) => {
              event.stopPropagation()
              data.onCloseDetail()
            },
          },
          '关闭',
        )
      : hit && data.hitTotal > 1
        ? h('span', { className: 'vlg-node__hit' }, `${data.hitIndex}/${data.hitTotal}`)
        : null,
    h('div', { className: 'vlg-node__turn' }, `第 ${node.turn} 轮`),
    h('div', { className: 'vlg-node__q' }, node.q !== '' ? h(Marked, { text: node.q, query }) : '（没有提问文本）'),
    node.a !== ''
      ? h('div', { className: 'vlg-node__a' }, h(Marked, { text: node.a, query }))
      : h('div', { className: 'vlg-node__a vlg-node__a--pending' }, '（还没有回答）'),
    h(
      'div',
      { className: 'vlg-node__foot' },
      node.sessionIds.length > 1
        ? h('span', { className: 'vlg-chip' }, `${node.sessionIds.length} 个会话`)
        : null,
      node.orphan ? h('span', { className: 'vlg-chip vlg-chip--warn' }, '孤儿') : null,
      h('span', { className: 'vlg-spacer' }),
      h(
        'button',
        {
          type: 'button',
          className: 'vlg-btn nodrag nopan',
          disabled: owner === undefined,
          title: owner === undefined ? '这个会话已不存在（孤儿节点）' : '在会话里跳到这一轮',
          onPointerDown: (event) => { event.stopPropagation() },
          onClick: (event) => {
            event.stopPropagation()
            data.onOpen(node)
          },
        },
        '跳转',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'vlg-btn nodrag nopan',
          disabled: node.endSeq === null || owner === undefined,
          onPointerDown: (event) => { event.stopPropagation() },
          title: node.endSeq === null ? '这一轮还没结束，不能分叉' : '从这一轮的回答处分叉',
          onClick: (event) => {
            event.stopPropagation()
            data.onFork(node)
          },
        },
        '分叉',
      ),
    ),
    // 一个节点被多个会话共享时，给出「主 / 分支」快捷入口。
    node.liveSessionIds.length > 1
      ? h(
          'div',
          { className: 'vlg-node__sessions' },
          node.liveSessionIds.map((sessionId, index) =>
            h(
              'button',
              {
                key: sessionId,
                type: 'button',
                className: 'vlg-chip vlg-chip--session nodrag nopan',
                title: sessionId,
                onPointerDown: (event) => { event.stopPropagation() },
                onClick: (event) => {
                  event.stopPropagation()
                  data.onOpenSession(node, sessionId)
                },
              },
              index === 0 ? '主' : `分支${index - 1}`,
            ),
          ),
        )
      : null,
  )
}

const NODE_TYPES = { turn: TurnNode }

function SidebarIcon({ size = 18 }) {
  return h(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 },
    h('circle', { cx: 12, cy: 4.5, r: 2.2 }),
    h('circle', { cx: 12, cy: 12, r: 2.2 }),
    h('circle', { cx: 5.5, cy: 19.5, r: 2.2 }),
    h('circle', { cx: 18.5, cy: 19.5, r: 2.2 }),
    h('path', { d: 'M12 6.7v3.1' }),
    h('path', { d: 'M10.2 14 6.8 17.6' }),
    h('path', { d: 'M13.8 14 17.2 17.6' }),
  )
}

/* --------------------------------- App --------------------------------- */

export function App({ ctx }) {
  const [boot, setBoot] = useState(null)
  const [pages, setPages] = useState([])
  const [workspaces, setWorkspaces] = useState([])
  const [selection, setSelection] = useState(null)
  const [graph, setGraph] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [deleteArm, setDeleteArm] = useState(false)
  const [pruneArm, setPruneArm] = useState(false)
  const [notice, setNotice] = useState(null)
  const [error, setError] = useState(null)
  const [showCreate, setShowCreate] = useState(false)
  // 搜索与过滤：query 是匹配条件，sessionFilter 是范围，两者取交集。
  const [query, setQuery] = useState('')
  const [sessionFilter, setSessionFilter] = useState(null)
  const [detail, setDetail] = useState(null)
  const [hitIndex, setHitIndex] = useState(0)
  const searchRef = useRef(null)
  const flowRef = useRef(null)
  // 连点保护：setBusy 要等下一次渲染才生效，双击会开两个会话。
  const actionLock = useRef(false)
  const [draft, setDraft] = useState({ workspacePath: '', title: '' })

  const loadBoot = useCallback(async () => {
    const data = await call('boot')
    setBoot(data)
    setWorkspaces(data.workspaces ?? [])
    setPages(data.pages ?? [])
    return data
  }, [])

  const loadPage = useCallback(async (target) => {
    const data = await call('page', { workspacePath: target.workspacePath, pageId: target.pageId })
    setGraph(data.graph)
    setSelection(target)
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const data = await loadBoot()
      const all = data.pages ?? []
      const current = all.find(
        (page) => selection !== null && page.id === selection.pageId && page.workspacePath === selection.workspacePath,
      )
      const next = current ?? all[0] ?? null
      if (next !== null) {
        await loadPage({ workspacePath: next.workspacePath, pageId: next.id })
      } else {
        setSelection(null)
        setGraph(null)
      }
    } catch (cause) {
      setError(String(cause?.message ?? cause))
    } finally {
      setLoading(false)
    }
  }, [loadBoot, loadPage, selection])

  useEffect(() => {
    injectCss()
    void refresh()
    // 只在挂载时加载一次；后续用刷新按钮。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onSelect = useCallback(
    async (value) => {
      setDeleteArm(false)
      setPruneArm(false)
      setNotice(null)
      if (value === '') {
        setSelection(null)
        setGraph(null)
        return
      }
      const [workspacePath, pageId] = value.split('::')
      setLoading(true)
      setError(null)
      try {
        await loadPage({ workspacePath, pageId })
      } catch (cause) {
        setError(String(cause?.message ?? cause))
      } finally {
        setLoading(false)
      }
    },
    [loadPage],
  )

  const onCreate = useCallback(async () => {
    if (actionLock.current) return
    actionLock.current = true
    const workspacePath = draft.workspacePath !== '' ? draft.workspacePath : (workspaces[0]?.path ?? '')
    if (workspacePath === '') return
    setBusy(true)
    setError(null)
    try {
      const created = await call('create', { workspacePath, title: draft.title })
      setShowCreate(false)
      setDraft({ workspacePath, title: '' })
      await loadBoot()
      await loadPage({ workspacePath: created.page.workspacePath, pageId: created.page.id })
      openSession(ctx, created.sessionId)
    } catch (cause) {
      setError(String(cause?.message ?? cause))
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }, [ctx, draft, loadBoot, loadPage, workspaces])

  const onDelete = useCallback(async () => {
    if (selection === null || actionLock.current) return
    // 第一次点只是进入待确认状态，再点一次才真的删。
    if (!deleteArm) {
      setDeleteArm(true)
      return
    }
    actionLock.current = true
    setDeleteArm(false)
    setBusy(true)
    setError(null)
    try {
      await call('delete', { workspacePath: selection.workspacePath, pageId: selection.pageId })
      setSelection(null)
      setGraph(null)
      await refresh()
    } catch (cause) {
      setError(String(cause?.message ?? cause))
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }, [deleteArm, refresh, selection])

  /** 清掉 pages.json 里「会话日志已经不在了」的条目，让图谱少几条空洞。 */
  const onPrune = useCallback(async () => {
    if (selection === null || actionLock.current) return
    if (!pruneArm) {
      setPruneArm(true)
      return
    }
    actionLock.current = true
    setPruneArm(false)
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await call('prune', { workspacePath: selection.workspacePath, pageId: selection.pageId })
      setNotice(
        result.removed.length > 0 ? `已清理 ${result.removed.length} 个失效会话` : '没有失效会话',
      )
      await refresh()
    } catch (cause) {
      setError(String(cause?.message ?? cause))
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }, [pruneArm, refresh, selection])


  /** 打开归属会话（共享前缀归最早的会话），并尽力滚到这一轮。 */
  const onOpen = useCallback(
    (node) => {
      const sessionId = node.liveSessionIds[0]
      if (sessionId === undefined) {
        setError('这一轮没有可打开的会话')
        return
      }
      setDetail(null)
      setError(openSession(ctx, sessionId))
      scrollToTurn(node.turn)
    },
    [ctx],
  )

  const onOpenSession = useCallback(
    (node, sessionId) => {
      setDetail(null)
      setError(openSession(ctx, sessionId))
      scrollToTurn(node.turn)
    },
    [ctx],
  )

  // 点击卡片打开详情（不再悬停触发）；点另一张卡会换过去。
  const onOpenDetail = useCallback((node) => {
    setDetail({ node })
  }, [])

  const onCloseDetail = useCallback(() => setDetail(null), [])

  const onFork = useCallback(
    async (node) => {
      if (selection === null) return
      const sessionId = node.liveSessionIds[0]
      if (sessionId === undefined) return
      if (actionLock.current) return
      actionLock.current = true
      setBusy(true)
      setError(null)
      try {
        const created = await call('fork', {
          workspacePath: selection.workspacePath,
          pageId: selection.pageId,
          sessionId,
          atSeq: node.endSeq,
        })
        await loadPage({ workspacePath: selection.workspacePath, pageId: selection.pageId })
        setError(openSession(ctx, created.sessionId))
      } catch (cause) {
        setError(String(cause?.message ?? cause))
      } finally {
        actionLock.current = false
        setBusy(false)
      }
    },
    [ctx, loadPage, selection],
  )

  // 命中集合：只搜「范围内的会话」，范围之外不参与匹配。
  const hitIds = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return []
    const nodes = graph?.nodes ?? []
    const scoped = sessionFilter === null ? nodes : nodes.filter((node) => node.sessionIds.includes(sessionFilter))
    return scoped
      .filter((node) => (node.q + ' ' + node.a).toLowerCase().includes(needle))
      .map((node) => node.id)
  }, [graph, query, sessionFilter])

  const hitOrder = useMemo(() => new Map(hitIds.map((id, index) => [id, index])), [hitIds])

  // 淡出集合：会话过滤之外，或搜索未命中的节点。
  const dimIds = useMemo(() => {
    const needle = query.trim()
    const set = new Set()
    for (const node of graph?.nodes ?? []) {
      if (sessionFilter !== null && !node.sessionIds.includes(sessionFilter)) set.add(node.id)
      else if (needle !== '' && !hitOrder.has(node.id)) set.add(node.id)
    }
    return set
  }, [graph, query, sessionFilter, hitOrder])

  // 换条件时回到第一个命中。
  useEffect(() => {
    setHitIndex(0)
  }, [query, sessionFilter])

  // 当前命中居中（不改变缩放，避免整图缩得太小）。
  useEffect(() => {
    const id = hitIds[hitIndex]
    if (id === undefined) return
    const node = (graph?.nodes ?? []).find((entry) => entry.id === id)
    if (node === undefined) return
    flowRef.current?.setCenter(node.x + 130, node.y + 70, { zoom: 1, duration: 350 })
  }, [hitIndex, hitIds, graph])

  // Ctrl/Cmd+K 聚焦搜索，Esc 清空，↑/↓ 在命中之间跳。
  useEffect(() => {
    const onKey = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchRef.current?.focus()
        return
      }
      if (event.key === 'Escape') {
        // 详情打开时先关详情，再按一次才清搜索。
        if (detail !== null) {
          setDetail(null)
          return
        }
        setQuery('')
        return
      }
      if (hitIds.length === 0) return
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      setHitIndex((index) => {
        const step = event.key === 'ArrowDown' ? 1 : -1
        return (index + step + hitIds.length) % hitIds.length
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detail, hitIds])

  const flowNodes = useMemo(() => {
    const nodes = graph?.nodes ?? []
    return nodes.map((node) => ({
      id: node.id,
      type: 'turn',
      position: { x: node.x, y: node.y },
      data: {
        node,
        onOpen,
        onOpenSession,
        onFork,
        onOpenDetail,
        onCloseDetail,
        // 详情打开时，这张卡右上角显示「关闭」。
        open: detail?.node.id === node.id,
        query: query.trim(),
        hit: hitOrder.has(node.id),
        hitIndex: (hitOrder.get(node.id) ?? 0) + 1,
        hitTotal: hitIds.length,
        dim: dimIds.has(node.id),
      },
      draggable: false,
      selectable: false,
      // React Flow 在「不可选且不可拖」的节点上会写内联 pointer-events:none，
      // 让整张卡片点不中（点击会漏到画布层）。显式改回来。
      style: { pointerEvents: 'all' },
    }))
  }, [detail, graph, hitIds, hitOrder, dimIds, onCloseDetail, onFork, onOpen, onOpenDetail, onOpenSession, query])

  const flowEdges = useMemo(() => {
    const edges = graph?.edges ?? []
    return edges.map((edge) => {
      // 两头任意一头被淡出，连线也跟着淡出。
      const dim = dimIds.has(edge.source) || dimIds.has(edge.target)
      const stroke = edge.orphan ? '#7a5c5c' : (edge.color ?? '#b3b3b3')
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        // 卡片只有上/下两个连接点：父卡片底部 → 子卡片顶部，直线。
        sourceHandle: 'b',
        targetHandle: 't',
        type: 'straight',
        style: {
          stroke,
          strokeWidth: 1.4,
          opacity: dim ? 0.12 : 1,
          ...(edge.orphan ? { strokeDasharray: '6 5' } : {}),
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 10,
          height: 10,
          color: stroke,
        },
      }
    })
  }, [graph, dimIds])

  const selectedValue = selection === null ? '' : `${selection.workspacePath}::${selection.pageId}`

  const groups = useMemo(() => {
    const byWorkspace = new Map()
    for (const page of pages) {
      const key = page.workspacePath ?? ''
      if (!byWorkspace.has(key)) byWorkspace.set(key, { title: page.workspaceTitle ?? key, pages: [] })
      byWorkspace.get(key).pages.push(page)
    }
    return [...byWorkspace.entries()]
  }, [pages])

  return h(
    'div',
    { className: 'vlg-root' },
    h(
      'div',
      { className: 'vlg-head' },
      h('span', { className: 'vlg-title' }, LABEL),
      h(
        'select',
        {
          className: 'vlg-select',
          value: selectedValue,
          onChange: (event) => void onSelect(event.target.value),
          disabled: pages.length === 0,
        },
        pages.length === 0 ? h('option', { value: '' }, '（还没有图谱）') : null,
        groups.map(([workspacePath, group]) =>
          h(
            'optgroup',
            { key: workspacePath, label: group.title },
            group.pages.map((page) =>
              h('option', { key: `${workspacePath}::${page.id}`, value: `${workspacePath}::${page.id}` }, page.title),
            ),
          ),
        ),
      ),
      h('input', {
        ref: searchRef,
        className: 'vlg-search',
        type: 'search',
        placeholder: '搜索提问或回答（Ctrl+K）',
        value: query,
        onChange: (event) => setQuery(event.target.value),
        disabled: graph === null,
      }),
      loading ? h('span', { className: 'vlg-chip' }, '加载中…') : null,
      h(
        'button',
        {
          type: 'button',
          className: 'vlg-btn',
          onClick: () => {
            setShowCreate((value) => !value)
            if (draft.workspacePath === '') setDraft((value) => ({ ...value, workspacePath: workspaces[0]?.path ?? '' }))
          },
        },
        '新建图谱',
      ),
      h(
        'button',
        {
          type: 'button',
          className: deleteArm ? 'vlg-btn vlg-btn--danger' : 'vlg-btn',
          disabled: selection === null || busy,
          onClick: () => void onDelete(),
          title: '只从图谱里移除这一页，会话本身不删',
        },
        deleteArm ? '确认删除？' : '删除图谱',
      ),
      h('button', { type: 'button', className: 'vlg-btn', onClick: () => void refresh(), disabled: busy }, '刷新'),
      h(
        'button',
        {
          type: 'button',
          className: pruneArm ? 'vlg-btn vlg-btn--danger' : 'vlg-btn',
          disabled: selection === null || busy,
          onClick: () => void onPrune(),
          title: '把日志已经不在的会话从 pages.json 里去掉，不动会话数据',
        },
        pruneArm ? '确认清理？' : '清理失效',
      ),
      // 会话筛选：点一下只看这一支，再点取消。和搜索取交集。
      graph !== null && (graph.sessions ?? []).filter((entry) => entry.missing !== true).length > 1
        ? h(
            'div',
            { className: 'vlg-sessions', style: { width: '100%' } },
            h('span', { className: 'vlg-sessions__label' }, '会话筛选'),
            (graph.sessions ?? [])
              .filter((entry) => entry.missing !== true)
              .map((session, index) => {
                const on = sessionFilter === session.sessionId
                return h(
                  'button',
                  {
                    key: session.sessionId,
                    type: 'button',
                    className: 'vlg-chip vlg-chip--session',
                    'data-on': on ? 'true' : 'false',
                    title: session.sessionId,
                    onClick: () => setSessionFilter(on ? null : session.sessionId),
                  },
                  index === 0 ? '主会话' : `分支 ${index}`,
                )
              }),
            sessionFilter !== null
              ? h(
                  'button',
                  { type: 'button', className: 'vlg-btn', onClick: () => setSessionFilter(null) },
                  '看全部',
                )
              : null,
          )
        : null,
    ),
    error !== null ? h('div', { className: 'vlg-error' }, error) : null,
    notice !== null ? h('div', { className: 'vlg-notice' }, notice) : null,
    showCreate
      ? h(
          'div',
          { className: 'vlg-pop' },
          h('label', { htmlFor: 'vlg-ws' }, '工作区'),
          h(
            'select',
            {
              id: 'vlg-ws',
              className: 'vlg-select',
              value: draft.workspacePath,
              onChange: (event) => setDraft((value) => ({ ...value, workspacePath: event.target.value })),
            },
            workspaces.map((workspace) =>
              h('option', { key: workspace.path, value: workspace.path }, workspace.title ?? workspace.path),
            ),
          ),
          h('label', { htmlFor: 'vlg-title' }, '图谱名称'),
          h('input', {
            id: 'vlg-title',
            className: 'vlg-input',
            value: draft.title,
            placeholder: '例如：线性代数',
            onChange: (event) => setDraft((value) => ({ ...value, title: event.target.value })),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void onCreate()
            },
          }),
          h(
            'div',
            { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'vlg-btn', onClick: () => setShowCreate(false) }, '取消'),
            h(
              'button',
              { type: 'button', className: 'vlg-btn vlg-btn--primary', disabled: busy, onClick: () => void onCreate() },
              busy ? '创建中…' : '创建并开始',
            ),
          ),
        )
      : null,
    // 点卡片打开的详情：居中模态，头部左边轮次信息、右边图标操作。
    detail !== null
      ? (() => {
          const node = detail.node
          const needle = query.trim()
          const qHtml = highlightHtml(renderMarkdown(node.q), needle)
          const aHtml = highlightHtml(renderMarkdown(node.a), needle)
          return h(
            'div',
            {
              className: 'vlg-modal',
              // 点遮罩空白处关闭；点面板内部不关。
              onClick: (event) => {
                if (event.target === event.currentTarget) onCloseDetail()
              },
            },
            h(
              'div',
              { className: 'vlg-detail' },
              h(
                'div',
                { className: 'vlg-detail__head' },
                h(
                  'span',
                  { className: 'vlg-detail__meta' },
                  `第 ${node.turn} 轮 · ${node.sessionIds.length} 个会话${node.orphan ? ' · 孤儿' : ''}`,
                ),
                h(IconButton, {
                  label: '跳转',
                  icon: ICON.jump,
                  primary: true,
                  onClick: () => onOpen(node),
                }),
                h(IconButton, {
                  label: '分叉',
                  icon: ICON.fork,
                  disabled: node.endSeq === null || node.liveSessionIds.length === 0,
                  onClick: () => {
                    const target = node
                    setDetail(null)
                    void onFork(target)
                  },
                }),
                h(IconButton, { label: '关闭（Esc）', icon: ICON.close, onClick: onCloseDetail }),
              ),
              h(
                'div',
                { className: 'vlg-detail__body' },
                node.q !== '' && qHtml !== null
                  ? h('div', { className: 'vlg-md', dangerouslySetInnerHTML: { __html: qHtml } })
                  : h(
                      'div',
                      { className: 'vlg-md', style: { whiteSpace: 'pre-wrap' } },
                      h(Marked, { text: node.q !== '' ? node.q : '（没有提问文本）', query: needle }),
                    ),
                h('hr', { className: 'vlg-detail__sep' }),
                node.a !== '' && aHtml !== null
                  ? h('div', { className: 'vlg-md', dangerouslySetInnerHTML: { __html: aHtml } })
                  : h(
                      'div',
                      { className: 'vlg-md', style: { whiteSpace: 'pre-wrap', color: '#333333' } },
                      h(Marked, { text: node.a !== '' ? node.a : '（还没有回答）', query: needle }),
                    ),
              ),
            ),
          )
        })()
      : null,
    h(
      'div',
      { className: 'vlg-canvas' },
      graph !== null && (graph.nodes ?? []).length > 0
        ? h(
            ReactFlow,
            {
              nodes: flowNodes,
              edges: flowEdges,
              nodeTypes: NODE_TYPES,
              onInit: (instance) => {
                flowRef.current = instance
              },
              fitView: true,
              fitViewOptions: { padding: 0.25 },
              minZoom: 0.15,
              maxZoom: 1.6,
              proOptions: { hideAttribution: true },
              nodesDraggable: false,
              nodesConnectable: false,
              elementsSelectable: false,
              panOnScroll: true,
              zoomOnScroll: true,
            },
            h(Background, { gap: 20, size: 1, color: '#e2e2e2' }),
            h(Controls, { showInteractive: false }),
          )
        : h(
            'div',
            { className: 'vlg-empty' },
            h('h2', null, graph === null ? '选一个图谱' : '这个图谱还没有对话'),
            h(
              'p',
              null,
              graph === null
                ? '上方下拉框里挑一个，或者新建一个图谱。'
                : '在这里开始第一轮对话：点「新建图谱」会直接进入原生会话。回这里刷新就能看到第一轮 Q/A。',
            ),
            graph !== null && graph.nodes.length === 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'vlg-btn vlg-btn--primary',
                    onClick: () => {
                      const session = (graph.sessions ?? []).find((entry) => entry.missing !== true)
                      if (session !== undefined) openSession(ctx, session.sessionId)
                    },
                  },
                  '打开这个图谱的会话',
                )
              : null,
          ),
    ),
  )
}

/* -------------------------------- 注册 -------------------------------- */

export function register() {
  return {
    inject: ['slots'],
    apply(ctx) {
      ctx.effect(() => injectCss(), 'dsh-session-graph: styles')
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 41, label: () => LABEL }, SidebarIcon),
      )
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(App, { ctx })))
    },
  }
}

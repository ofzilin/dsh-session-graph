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

/* --------------------------------- 样式 --------------------------------- */

const OUR_CSS = `
.vlg-root { display: flex; flex-direction: column; flex: 1; min-height: 0; background: #ffffff; color: #111111; }
.vlg-head { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid #e4e4e4; flex-wrap: wrap; }
.vlg-title { font-size: 13px; font-weight: 600; letter-spacing: .02em; color: #111111; }
.vlg-spacer { flex: 1; }
.vlg-select, .vlg-input { background: #ffffff; color: #111111; border: 1px solid #d6d6d6; border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 12px; }
.vlg-btn { background: #ffffff; color: #111111; border: 1px solid #d6d6d6; border-radius: 6px; padding: 4px 9px; font: inherit; font-size: 11px; cursor: pointer; }
.vlg-btn:hover { border-color: #9a9a9a; background: #f6f6f6; }
.vlg-btn[disabled] { opacity: .4; cursor: default; }
.vlg-btn--primary { background: #111111; border-color: #111111; color: #ffffff; }
.vlg-btn--danger { background: #ffffff; border-color: #c0392b; color: #b3261e; }
.vlg-error { margin: 8px 14px 0; padding: 8px 10px; border-radius: 6px; background: #fdecec; border: 1px solid #f0b4b4; color: #a21818; font-size: 12px; }
.vlg-canvas { flex: 1; min-height: 0; position: relative; background: #ffffff; }
.vlg-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: #666666; font-size: 13px; text-align: center; padding: 24px; }
.vlg-empty h2 { font-size: 15px; color: #111111; margin: 0; }
.vlg-node { width: 260px; border-radius: 10px; border: 1px solid #d6d6d6; background: #ffffff; padding: 10px 12px 8px; box-shadow: 0 2px 8px rgba(0, 0, 0, .06); font-size: 12px; color: #111111; }
.vlg-node--orphan { border-style: dashed; opacity: .72; }
.vlg-handle { width: 6px; height: 6px; background: #c4c4c4; border: none; }
.vlg-node__turn { font-size: 10px; letter-spacing: .06em; color: #8a8a8a; margin-bottom: 3px; }
.vlg-node__q { font-weight: 600; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.vlg-node__a { margin-top: 5px; line-height: 1.35; color: #444444; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.vlg-node__a--pending { font-style: italic; color: #9a9a9a; }
.vlg-node__foot { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
.vlg-chip { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: #f0f0f0; color: #555555; }
.vlg-chip--warn { background: #fdecec; color: #a21818; }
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
  style.textContent = `${flowCss}\n${OUR_CSS}`
  document.head.appendChild(style)
  return () => {
    const node = document.getElementById('dsh-session-graph-css')
    if (node !== null) node.remove()
  }
}

/* -------------------------------- 节点 -------------------------------- */

function TurnNode({ data }) {
  const node = data.node
  return h(
    'div',
    {
      className: `vlg-node${node.orphan ? ' vlg-node--orphan' : ''}`,
      // 卡片底色跟着所属会话走，分叉后换色。
      style: node.bg === undefined ? undefined : { background: node.bg },
    },
    h(Handle, { id: 't', type: 'target', position: Position.Top, className: 'vlg-handle' }),
    h(Handle, { id: 'b', type: 'source', position: Position.Bottom, className: 'vlg-handle' }),
    h('div', { className: 'vlg-node__turn' }, `第 ${node.turn} 轮`),
    h('div', { className: 'vlg-node__q' }, node.q !== '' ? node.q : '（没有提问文本）'),
    node.a !== ''
      ? h('div', { className: 'vlg-node__a' }, node.a)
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
          disabled: node.liveSessionIds.length === 0,
          title: node.liveSessionIds.length === 0 ? '这个会话已不存在（孤儿节点）' : '在原生会话页打开',
          onPointerDown: (event) => { event.stopPropagation() },
          onClick: (event) => {
            event.stopPropagation()
            data.onOpen(node)
          },
        },
        '打开',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'vlg-btn nodrag nopan',
          disabled: node.endSeq === null || node.liveSessionIds.length === 0,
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
    h(Handle, { type: 'source', position: Position.Bottom }),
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
  const [error, setError] = useState(null)
  const [showCreate, setShowCreate] = useState(false)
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


  const onOpen = useCallback(
    (node) => {
      const sessionId = node.liveSessionIds[node.liveSessionIds.length - 1]
      if (sessionId === undefined) {
        setError('这一轮没有可打开的会话')
        return
      }
      setError(openSession(ctx, sessionId))
    },
    [ctx],
  )

  const onFork = useCallback(
    async (node) => {
      if (selection === null) return
      const sessionId = node.liveSessionIds[node.liveSessionIds.length - 1]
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

  const flowNodes = useMemo(() => {
    const nodes = graph?.nodes ?? []
    return nodes.map((node) => ({
      id: node.id,
      type: 'turn',
      position: { x: node.x, y: node.y },
      data: { node, onOpen, onFork },
      draggable: false,
      selectable: false,
      // React Flow 在「不可选且不可拖」的节点上会写内联 pointer-events:none，
      // 让整张卡片点不中（点击会漏到画布层）。显式改回来。
      style: { pointerEvents: 'all' },
    }))
  }, [graph, onOpen, onFork])

  const flowEdges = useMemo(() => {
    const edges = graph?.edges ?? []
    return edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      // 卡片只有上/下两个连接点：父卡片底部 → 子卡片顶部，直线。
      sourceHandle: 'b',
      targetHandle: 't',
      type: 'straight',
      style: edge.orphan
        ? { stroke: '#7a5c5c', strokeWidth: 1.2, strokeDasharray: '6 5' }
        : { stroke: edge.color ?? '#b3b3b3', strokeWidth: 1.4 },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 10,
        height: 10,
        color: edge.orphan ? '#7a5c5c' : (edge.color ?? '#b3b3b3'),
      },
    }))
  }, [graph])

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
      h('span', { className: 'vlg-spacer' }),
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
    ),
    error !== null ? h('div', { className: 'vlg-error' }, error) : null,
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

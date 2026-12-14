/**
 * 把图谱里的若干会话整理成一张 Q/A 图谱。
 *
 * 节点身份 = 父节点 id + 本轮 turn/start 的 seq + 本轮问答文本指纹：
 * fork 复制的前缀三项全同 → 合并成一张卡；兄弟分叉各自新写的问答指纹不同 → 分开。
 * 布局：y = 轮次（turn 号），x = 泳道（root 在 0，分叉从父泳道右侧找空位）。
 */

/** 单个节点保留的文本上限（详情浮层要看完整回答）。 */
const TEXT_LIMIT = 4000
const COLUMN_WIDTH = 300
const ROW_HEIGHT = 260

/** 每个会话一种颜色：卡片底色 + 连线颜色成对出现，顺序 = 图谱里的会话顺序。 */
const SESSION_COLORS = [
  { bg: '#eef4ff', line: '#5b7fbf' },
  { bg: '#fff2e8', line: '#c2703c' },
  { bg: '#eaf7ef', line: '#3f9464' },
  { bg: '#f5edff', line: '#7c5cbf' },
  { bg: '#fdeef2', line: '#bf5b78' },
  { bg: '#eefafb', line: '#2f8f96' },
  { bg: '#fbf6e3', line: '#a5812b' },
  { bg: '#f1f1f4', line: '#6b6b78' },
]

/** content blocks → 纯文本；工具调用块直接跳过。 */
function blocksText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[图片]')
  }
  return parts.join('\n')
}

/** 从事件日志切出一轮一轮的 Q/A。 */
function parseTurns(events) {
  const turns = []
  let current = null
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'turn/start') {
      current = { turn: event.data?.turn ?? turns.length + 1, seq: event.seq, endSeq: null, user: [], assistant: [] }
      turns.push(current)
    } else if (current === null) {
      continue
    } else if (event.type === 'turn/end') {
      current.endSeq = event.seq
    } else if (event.type === 'user/message') {
      const message = event.data?.message ?? event.data
      if (message?.source?.kind !== 'user') continue
      const text = blocksText(message.content).trim()
      if (text !== '') current.user.push(text)
    } else if (event.type === 'assistant/message') {
      const text = blocksText(event.data?.message?.content).trim()
      if (text !== '') current.assistant.push(text)
    }
  }
  return turns
}

function truncate(text) {
  const value = String(text ?? '').trim()
  return value.length > TEXT_LIMIT ? `${value.slice(0, TEXT_LIMIT)}…` : value
}

/** 卡片坐标：列 = 泳道，行 = 第几问。缓存里的旧坐标一律重算。 */
function place(node) {
  const lane = Number.isFinite(node.lane) ? node.lane : 0
  const turn = Number.isFinite(node.turn) ? node.turn : 1
  return { x: 40 + lane * COLUMN_WIDTH, y: 40 + (turn - 1) * ROW_HEIGHT }
}

/** 32 位 FNV-1a 指纹：把「同一轮的不同内容」区分开。 */
function fingerprint(value) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** 一轮问答的节点 id：父节点 + seq + 本轮文本。 */
const turnId = (parentId, seq, q, a) => `t${seq}-${fingerprint(`${parentId ?? ''}|${seq}|${q}|${a}`)}`

export function buildPageGraph(page, snapshots, archived) {
  const entries = page.sessions ?? []
  const colorOrder = new Map(entries.map((entry, index) => [entry.sessionId, index]))
  const nodes = new Map()
  const edges = []
  const edgeKeys = new Set()
  const sessions = []
  const createdRows = new Map()
  let count = 0

  let forks = 0
  for (const [index, snapshot] of snapshots.entries()) {
    const entry = entries[index] ?? { sessionId: snapshot.sessionId, kind: 'root' }
    const kind = entry.kind ?? 'root'
    if (kind === 'fork') forks += 1
    const meta = {
      sessionId: snapshot.sessionId,
      kind,
      label: kind === 'fork' ? `分支 ${forks}` : '主会话',
      title: snapshot.title ?? '',
      missing: snapshot.error !== undefined,
      archived: archived.has(snapshot.sessionId),
      fromSessionId: entry.fromSessionId ?? null,
      atSeq: entry.atSeq ?? null,
    }
    if (meta.missing) {
      sessions.push({ ...meta, turnCount: 0, error: snapshot.error })
      continue
    }
    const turns = parseTurns(snapshot.events ?? [])
    sessions.push({ ...meta, turnCount: turns.length })
    let previousId = null
    for (const turn of turns) {
      const id = turnId(previousId, turn.seq, turn.user.join('\n'), turn.assistant.join('\n'))
      let node = nodes.get(id)
      if (node === undefined) {
        node = {
          id,
          turn: turn.turn,
          seq: turn.seq,
          endSeq: turn.endSeq,
          q: '',
          a: '',
          parent: previousId,
          order: count,
          sessionIds: [],
        }
        count += 1
        nodes.set(id, node)
        // 记下这个会话在哪些轮创建了新卡片 —— 分配列时只看这些格子。
        if (!createdRows.has(snapshot.sessionId)) createdRows.set(snapshot.sessionId, [])
        createdRows.get(snapshot.sessionId).push(turn.turn)
      }
      if (!node.sessionIds.includes(snapshot.sessionId)) node.sessionIds.push(snapshot.sessionId)
      if (node.q === '' && turn.user.length > 0) node.q = turn.user.join('\n')
      if (node.a === '' && turn.assistant.length > 0) node.a = turn.assistant.join('\n')
      const key = `${previousId}>${id}`
      if (previousId !== null && !edgeKeys.has(key)) {
        edgeKeys.add(key)
        edges.push({ id: key, source: previousId, target: id })
      }
      previousId = id
    }
  }

  // 布局：一个会话固定占一列，各轮从上到下对齐；子列 = 父列右侧第一条未占用的列。
  // 兄弟先按「第一次出现的轮次」降序（分叉越晚越贴近父列），再按创建顺序。
  const childrenOf = new Map()
  const roots = []
  for (const session of sessions) {
    if (session.fromSessionId === null) roots.push(session.sessionId)
    else childrenOf.set(session.fromSessionId, [...(childrenOf.get(session.fromSessionId) ?? []), session.sessionId])
  }
  const laneOf = new Map()
  const used = new Set()
  const dead = new Set(sessions.filter((session) => session.missing).map((session) => session.sessionId))
  const firstRow = (sessionId) => {
    const rows = createdRows.get(sessionId)
    return rows === undefined || rows.length === 0 ? Number.MAX_SAFE_INTEGER : Math.min(...rows)
  }
  const assignLane = (sessionId, minimum) => {
    if (laneOf.has(sessionId) || dead.has(sessionId)) return
    let lane = minimum
    while (used.has(lane)) lane += 1
    laneOf.set(sessionId, lane)
    used.add(lane)
    const children = (childrenOf.get(sessionId) ?? []).sort(
      (left, right) => firstRow(right) - firstRow(left) || (colorOrder.get(left) ?? 0) - (colorOrder.get(right) ?? 0),
    )
    for (const child of children) assignLane(child, lane + 1)
  }
  for (const root of roots) assignLane(root, 0)
  // 父会话已被删掉的孤儿分支：从最左边找一列空的。
  for (const session of sessions) assignLane(session.sessionId, 0)

  const gone = new Set(sessions.filter((session) => session.missing || session.archived).map((session) => session.sessionId))
  const list = [...nodes.values()].map((node) => {
    node.lane = laneOf.get(node.sessionIds[0]) ?? 0
    const liveSessionIds = node.sessionIds.filter((sessionId) => !gone.has(sessionId))
    // 共享前缀归最早出现的会话：根会话的卡片保持根颜色，分叉后的新轮次才换色。
    const owner = node.sessionIds.reduce(
      (minimum, sessionId) => Math.min(minimum, colorOrder.get(sessionId) ?? Number.MAX_SAFE_INTEGER),
      Number.MAX_SAFE_INTEGER,
    )
    const palette = SESSION_COLORS[(Number.isFinite(owner) ? owner : 0) % SESSION_COLORS.length]
    return {
      id: node.id,
      turn: node.turn,
      seq: node.seq,
      endSeq: node.endSeq,
      q: truncate(node.q),
      a: truncate(node.a),
      sessionIds: node.sessionIds,
      liveSessionIds,
      orphan: liveSessionIds.length === 0,
      lane: node.lane,
      color: palette.line,
      bg: palette.bg,
      ...place(node),
    }
  })
  list.sort((left, right) => left.turn - right.turn || left.lane - right.lane)

  const byId = new Map(list.map((node) => [node.id, node]))
  const keptEdges = edges
    .filter((edge) => byId.has(edge.source) && byId.has(edge.target))
    .map((edge) => ({
      ...edge,
      // 连线跟着目标卡片的颜色走，一眼能看出这一段属于哪个会话。
      color: byId.get(edge.target).color ?? '#b3b3b3',
      orphan: byId.get(edge.source).orphan || byId.get(edge.target).orphan,
    }))

  return { nodes: list, edges: keptEdges, sessions }
}

/** 把缓存里「已经读不到会话」的节点补回来，标成孤儿（会话删了只剩上次的形状）。 */
export function mergeOrphans(graph, cached, missingIds) {
  if (cached === null || !Array.isArray(cached.nodes)) return graph
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const added = []
  // 孤儿分支整段排到最右边：按「原会话」各占一列，同一会话的卡片仍然上下对齐。
  let nextLane = Math.max(0, ...[...nodes.values()].map((node) => (node.lane ?? 0) + 1))
  const orphanLanes = new Map()
  for (const node of cached.nodes) {
    if (typeof node?.id !== 'string') continue
    const existing = nodes.get(node.id)
    if (existing !== undefined) {
      for (const sessionId of node.sessionIds ?? []) {
        if (!existing.sessionIds.includes(sessionId)) existing.sessionIds.push(sessionId)
      }
      continue
    }
    if (!(node.sessionIds ?? []).some((sessionId) => missingIds.has(sessionId))) continue
    const owner = node.sessionIds?.[0] ?? node.id
    if (!orphanLanes.has(owner)) orphanLanes.set(owner, nextLane++)
    const lane = orphanLanes.get(owner)
    const orphan = { ...node, lane, ...place({ ...node, lane }), orphan: true, liveSessionIds: (node.liveSessionIds ?? []).filter((sessionId) => !missingIds.has(sessionId)) }
    nodes.set(orphan.id, orphan)
    added.push(orphan)
  }

  const edges = [...graph.edges]
  const edgeIds = new Set(edges.map((edge) => edge.id))
  for (const edge of cached.edges ?? []) {
    if (typeof edge?.id !== 'string' || edgeIds.has(edge.id)) continue
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue
    edgeIds.add(edge.id)
    edges.push({ ...edge, orphan: nodes.get(edge.source).orphan || nodes.get(edge.target).orphan })
  }

  const list = [...graph.nodes, ...added].sort((left, right) => left.turn - right.turn || left.lane - right.lane)
  return { nodes: list, edges, sessions: graph.sessions }
}

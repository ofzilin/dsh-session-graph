/**
 * 把图谱里的若干会话整理成一张 Q/A 图谱。
 *
 * 节点身份 = 父节点 id + 本轮 `turn/start` 的 seq + 本轮问答文本的指纹。
 * 只用 seq 不够：fork 复制的前缀 seq 一致，所以共享前缀能合并；但两个兄弟
 * fork 各自问的第一句也落在同一个 seq 上，只按 seq 会把它们并成一个节点。
 * 带上父节点与文本指纹后，共享前缀仍然合并，分叉出来的不同提问各自成节点。
 *
 * 布局：y = 轮次（turn 号），x = 泳道（root 是 0，每个分叉从父泳道右侧找空位）。
 */

/** 单个节点保留的文本上限。预览浮层要给完整回答，太短会看不全。 */
const TEXT_LIMIT = 4000

/**
 * 把 content blocks 拼成纯文本；工具调用块直接跳过。
 * @param {unknown} content
 * @returns {string}
 */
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

/**
 * 从事件日志切出一轮一轮的 Q/A。
 * @param {any[]} events
 */
function parseTurns(events) {
  const turns = []
  let current = null
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'turn/start') {
      current = {
        turn: event.data?.turn ?? turns.length + 1,
        seq: event.seq,
        endSeq: null,
        user: [],
        assistant: [],
      }
      turns.push(current)
    } else if (event.type === 'turn/end' && current !== null) {
      current.endSeq = event.seq
    } else if (event.type === 'user/message' && current !== null) {
      const message = event.data?.message ?? event.data
      if (message?.source?.kind === 'user') {
        const text = blocksText(message.content).trim()
        if (text !== '') current.user.push(text)
      }
    } else if (event.type === 'assistant/message' && current !== null) {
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

const COLUMN_WIDTH = 300
const ROW_HEIGHT = 260

/**
 * 卡片坐标：列 = 泳道，行 = 第几问。
 * 缓存里的旧坐标一律重算，避免改了间距之后孤儿卡片还按老坐标摆放。
 */
function place(node) {
  const lane = Number.isFinite(node.lane) ? node.lane : 0
  const turn = Number.isFinite(node.turn) ? node.turn : 1
  return { x: 40 + lane * COLUMN_WIDTH, y: 40 + (turn - 1) * ROW_HEIGHT }
}

/**
 * 每个会话一种颜色：卡片底色 + 连线颜色成对出现。
 * 顺序按图谱里会话的创建顺序（根会话永远是第一个）。
 */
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

/**
 * 32 位 FNV-1a 指纹，用来把「同一轮的不同内容」区分开。
 * @param {string} value
 * @returns {string}
 */
function fingerprint(value) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/**
 * 一轮问答的节点 id：父节点 + seq + 本轮文本。
 * 共享前缀（fork 复制来的事件）三者完全一致，所以仍然合并成同一个节点。
 * @param {string | null} parentId
 * @param {number} seq
 * @param {string} q
 * @param {string} a
 * @returns {string}
 */
function turnId(parentId, seq, q, a) {
  return `t${seq}-${fingerprint(`${parentId ?? ''}|${seq}|${q}|${a}`)}`
}

/**
 * @param {any} page 图谱元数据
 * @param {Array<{sessionId: string, events?: any[], error?: string}>} snapshots
 * @param {Set<string>} archived 归档会话 id
 */
export function buildPageGraph(page, snapshots, archived) {
  const nodes = new Map()
  const edges = []
  const edgeKeys = new Set()
  const sessions = []
  const colorOrder = new Map()
  ;(page.sessions ?? []).forEach((entry, index) => colorOrder.set(entry.sessionId, index))

  // 泳道分配 = 对「分叉树」做一次前序铺开：
  // 每个会话占一列，它的整棵子树占一段连续的列（band），子节点插在 band 末尾，
  // 而不是插在父节点右边一格 —— 否则新分支会插进已有分支的子树里，把兄弟打散。
  // 同一分叉点（父会话 + atSeq）的兄弟共享一个 band，新成员接在上一个兄弟的
  // 子树末尾，保证同 turn 的兄弟永远相邻。
  const laneOf = new Map()
  const endOf = new Map()
  const parentOf = new Map()
  const groupLast = new Map()
  ;(page.sessions ?? []).forEach((entry) => {
    if (entry.fromSessionId === undefined || entry.fromSessionId === null) {
      laneOf.set(entry.sessionId, 0)
      endOf.set(entry.sessionId, 0)
      return
    }
    const parent = entry.fromSessionId
    const group = `${parent}|${entry.atSeq ?? ''}`
    const lastId = groupLast.get(group)
    const target = (lastId === undefined ? (endOf.get(parent) ?? 0) : (endOf.get(lastId) ?? 0)) + 1
    for (const [id, lane] of laneOf) if (lane >= target) laneOf.set(id, lane + 1)
    for (const [id, end] of endOf) if (end >= target) endOf.set(id, end + 1)
    laneOf.set(entry.sessionId, target)
    endOf.set(entry.sessionId, target)
    parentOf.set(entry.sessionId, parent)
    groupLast.set(group, entry.sessionId)
    let cursor = parent
    while (cursor !== undefined) {
      if ((endOf.get(cursor) ?? 0) < target) endOf.set(cursor, target)
      cursor = parentOf.get(cursor)
    }
  })

  snapshots.forEach((snapshot, index) => {
    const entry = page.sessions[index] ?? { sessionId: snapshot.sessionId, kind: 'root' }
    const archivedFlag = archived.has(snapshot.sessionId)
    if (snapshot.error !== undefined) {
      sessions.push({
        sessionId: snapshot.sessionId,
        kind: entry.kind ?? 'root',
        missing: true,
        archived: archivedFlag,
        turnCount: 0,
        error: snapshot.error,
      })
      return
    }

    const turns = parseTurns(snapshot.events ?? [])
    const lane = laneOf.get(entry.sessionId) ?? 0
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
          lane,
          sessionIds: [],
        }
        nodes.set(id, node)
      }
      if (!node.sessionIds.includes(snapshot.sessionId)) node.sessionIds.push(snapshot.sessionId)
      if (node.q === '' && turn.user.length > 0) node.q = turn.user.join('\n')
      if (node.a === '' && turn.assistant.length > 0) node.a = turn.assistant.join('\n')
      if (previousId !== null) {
        const key = `${previousId}>${id}`
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key)
          edges.push({ id: key, source: previousId, target: id })
        }
      }
      previousId = id
    }
    sessions.push({
      sessionId: snapshot.sessionId,
      kind: entry.kind ?? 'root',
      missing: false,
      archived: archivedFlag,
      turnCount: turns.length,
      fromSessionId: entry.fromSessionId ?? null,
      atSeq: entry.atSeq ?? null,
    })
  })

  const missingSessions = new Set(sessions.filter((s) => s.missing || s.archived).map((s) => s.sessionId))
  const list = [...nodes.values()].map((node) => {
    const alive = node.sessionIds.filter((id) => !missingSessions.has(id))
    // 共享前缀归「最早出现的那个会话」所有：根会话的卡片保持根会话颜色，
    // 只有 fork 之后新增的那几轮才换成新颜色。
    const owner = node.sessionIds.reduce(
      (minimum, id) => Math.min(minimum, colorOrder.get(id) ?? Number.MAX_SAFE_INTEGER),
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
      liveSessionIds: alive,
      orphan: alive.length === 0,
      lane: node.lane,
      color: palette.line,
      bg: palette.bg,
      ...place(node),
    }
  })
  list.sort((left, right) => (left.turn - right.turn) || (left.lane - right.lane))

  const byId = new Map(list.map((node) => [node.id, node]))
  const keptEdges = edges.filter((edge) => byId.has(edge.source) && byId.has(edge.target)).map((edge) => ({
    ...edge,
    // 连线跟着「目标卡片」的颜色走，一眼能看出这一段属于哪个会话。
    color: byId.get(edge.target).color ?? '#b3b3b3',
    orphan: byId.get(edge.source).orphan || byId.get(edge.target).orphan,
  }))

  return { nodes: list, edges: keptEdges, sessions }
}

/**
 * 把缓存里「已经读不到会话」的节点补回来，标成孤儿。
 * 会话被删后事件日志没了，只能靠上一次成功构建的缓存留住分支形状。
 * @param {{nodes: any[], edges: any[], sessions: any[]}} graph 本次构建结果
 * @param {{nodes: any[], edges: any[], sessions: any[]} | null} cached 上次缓存
 * @param {Set<string>} missingIds 本次读不到或已归档的会话
 */
export function mergeOrphans(graph, cached, missingIds) {
  if (cached === null || !Array.isArray(cached.nodes)) return graph
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  for (const node of cached.nodes) {
    if (node === null || typeof node.id !== 'string') continue
    const existing = nodes.get(node.id)
    if (existing !== undefined) {
      for (const sessionId of node.sessionIds ?? []) {
        if (!existing.sessionIds.includes(sessionId)) existing.sessionIds.push(sessionId)
      }
      continue
    }
    if (!(node.sessionIds ?? []).some((sessionId) => missingIds.has(sessionId))) continue
    nodes.set(node.id, {
      ...node,
      ...place(node),
      orphan: true,
      liveSessionIds: (node.liveSessionIds ?? []).filter((sessionId) => !missingIds.has(sessionId)),
    })
  }

  const edgeIds = new Set(graph.edges.map((edge) => edge.id))
  const edges = [...graph.edges]
  for (const edge of cached.edges ?? []) {
    if (edge === null || typeof edge.id !== 'string' || edgeIds.has(edge.id)) continue
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue
    edgeIds.add(edge.id)
    edges.push({
      ...edge,
      orphan: nodes.get(edge.source).orphan || nodes.get(edge.target).orphan,
    })
  }

  const list = [...nodes.values()].sort((left, right) => (left.turn - right.turn) || (left.lane - right.lane))
  return { nodes: list, edges, sessions: graph.sessions }
}

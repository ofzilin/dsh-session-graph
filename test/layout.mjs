import assert from 'node:assert/strict'
import { buildPageGraph } from '../lib/graph.js'

// 真实数据（linux-study 那个图谱）的轮次边界：
// 根 f33c 三轮；a235/cb03/d02b 各从根的第 1 问分叉；dc64 前两问与根共享、第三问才分叉。
const turn = (n, seq, endSeq, q, a) => [
  { type: 'turn/start', seq, time: 1, data: { turn: n } },
  { type: 'user/message', seq: seq + 1, time: 1, data: { content: [{ type: 'text', text: q }], source: { kind: 'user' } } },
  { type: 'assistant/message', seq: seq + 2, time: 1, data: { turn: n, step: 0, message: { content: [{ type: 'text', text: a }] } } },
  { type: 'turn/end', seq: endSeq, time: 1, data: { turn: n, reason: 'completed' } },
]

const root = { sessionId: 'f33c24', events: [
  ...turn(1, 1, 81, '根问题1', '根回答1'),
  ...turn(2, 83, 122, '根问题2', '根回答2'),
  ...turn(3, 125, 193, '根问题3', '根回答3'),
] }
const a235 = { sessionId: 'a235db', events: [
  ...turn(1, 1, 81, '根问题1', '根回答1'),
  ...turn(2, 84, 190, 'a235问题2', 'a235回答2'),
  ...turn(3, 193, 271, 'a235问题3', 'a235回答3'),
] }
const cb03 = { sessionId: 'cb03f2', events: [
  ...turn(1, 1, 81, '根问题1', '根回答1'),
  ...turn(2, 84, 184, 'cb03问题2', 'cb03回答2'),
] }
const d02b = { sessionId: 'd02b35', events: [
  ...turn(1, 1, 81, '根问题1', '根回答1'),
  ...turn(2, 85, 122, 'd02b问题2', 'd02b回答2'),
] }
const dc64 = { sessionId: 'dc6449', events: [
  ...turn(1, 1, 81, '根问题1', '根回答1'),
  ...turn(2, 83, 122, '根问题2', '根回答2'),
  ...turn(3, 134, 225, 'dc64问题3', 'dc64回答3'),
] }

const page = {
  id: 'pg_test',
  title: '布局测试',
  sessions: [
    { sessionId: 'f33c24', kind: 'root' },
    { sessionId: 'a235db', kind: 'fork', fromSessionId: 'f33c24', atSeq: 81 },
    { sessionId: 'cb03f2', kind: 'fork', fromSessionId: 'f33c24', atSeq: 81 },
    { sessionId: 'd02b35', kind: 'fork', fromSessionId: 'f33c24', atSeq: 81 },
    { sessionId: 'dc6449', kind: 'fork', fromSessionId: 'f33c24', atSeq: 122 },
  ],
}

const graph = buildPageGraph(page, [root, a235, cb03, d02b, dc64], new Set())

// 同一个会话自己创建的卡片必须在同一列，从上到下对齐（共享前缀归最早创建它的会话，不看这里）。
const laneBySession = new Map()
for (const node of graph.nodes) {
  const creator = node.sessionIds[0]
  const lane = laneBySession.get(creator)
  if (lane === undefined) laneBySession.set(creator, node.lane)
  else assert.equal(node.lane, lane, `${creator} 的卡片不在同一列`)
}
console.log('每列:', [...laneBySession].map(([sessionId, lane]) => `${lane}:${sessionId}`).join('  '))
assert.equal(laneBySession.get('f33c24'), 0)
// 分叉越晚越靠左：dc64（从 A2 分出）在 1 列，A1 处分出的三支依次排在 2/3/4 列。
assert.equal(laneBySession.get('dc6449'), 1)
assert.equal(laneBySession.get('a235db'), 2)
assert.equal(laneBySession.get('cb03f2'), 3)
assert.equal(laneBySession.get('d02b35'), 4)

// 任何两个卡片都不能占同一个格子。
const cells = new Set()
for (const node of graph.nodes) {
  const cell = `${node.turn}:${node.lane}`
  assert.ok(!cells.has(cell), `第 ${node.turn} 轮第 ${node.lane} 列重叠`)
  cells.add(cell)
}

const rows = new Map()
for (const node of graph.nodes) {
  if (!rows.has(node.turn)) rows.set(node.turn, [])
  rows.get(node.turn).push(node)
}
for (const [turnNo, nodes] of rows) {
  nodes.sort((left, right) => left.lane - right.lane)
  console.log(`第 ${turnNo} 轮:`, nodes.map((node) => `${node.lane}:${node.sessionIds.join('+')}`).join('  '))
}

// 第 2 轮：a235 的 A2 落在 1 列，它上面第 1 轮的那一列必须是空的。
const first = rows.get(1)
assert.deepEqual(first.map((node) => node.lane), [0], '第 1 轮只应有根这一张卡')
// 第 2 轮：根 0、a235 2、cb03 3、d02b 4 —— a235 的 1 列上面留空给 dc64 那条分叉线。
const second = rows.get(2).sort((left, right) => left.lane - right.lane)
assert.deepEqual(second.map((node) => node.lane), [0, 2, 3, 4])
// 第 3 轮：根 0、dc64 1、a235 2 —— 每个会话都待在自己的列里，从上到下对齐。
const third = rows.get(3).sort((left, right) => left.lane - right.lane)
assert.deepEqual(third.map((node) => node.lane), [0, 1, 2])
assert.ok(third[1].sessionIds.includes('dc6449'))

console.log('LAYOUT_OK', JSON.stringify({ nodes: graph.nodes.length, edges: graph.edges.length }))

// 已经删掉的会话（读不到日志）不能占列，否则图上会出现一整个空列。
const ghostPage = {
  ...page,
  sessions: [page.sessions[0], { sessionId: 'ghost', kind: 'fork', fromSessionId: 'f33c24', atSeq: 81 }, ...page.sessions.slice(1)],
}
const ghostGraph = buildPageGraph(
  ghostPage,
  [root, { sessionId: 'ghost', error: 'gone' }, a235, cb03, d02b, dc64],
  new Set(),
)
const ghostLanes = new Map()
for (const node of ghostGraph.nodes) ghostLanes.set(node.sessionIds[0], node.lane)
assert.equal(ghostLanes.get('f33c24'), 0)
assert.equal(ghostLanes.get('dc6449'), 1)
assert.equal(ghostLanes.get('a235db'), 2)
assert.equal(ghostLanes.get('cb03f2'), 3)
assert.equal(ghostLanes.get('d02b35'), 4)
console.log('GHOST_OK', JSON.stringify({ lanes: [...ghostLanes] }))

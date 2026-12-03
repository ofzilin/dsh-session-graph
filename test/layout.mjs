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
const rows = new Map()
for (const node of graph.nodes) {
  if (!rows.has(node.turn)) rows.set(node.turn, [])
  rows.get(node.turn).push(node)
}
for (const [turnNo, nodes] of rows) {
  nodes.sort((left, right) => left.lane - right.lane)
  // 每一层都必须从 0 开始紧排，不能有空列（空列就是用户看到的「左右间距太大」）。
  assert.deepEqual(nodes.map((node) => node.lane), nodes.map((_, index) => index), `第 ${turnNo} 轮有空列`)
  console.log(`第 ${turnNo} 轮:`, nodes.map((node) => `${node.lane}:${node.sessionIds.join('+')}`).join('  '))
}

// 第 3 轮：根的第 3 问在 0 列，dc64 的分叉紧挨着它，才是「最前面」。
const third = rows.get(3).sort((left, right) => left.lane - right.lane)
assert.equal(third[0].lane, 0)
assert.equal(third[1].lane, 1)
assert.ok(third[1].sessionIds.includes('dc6449'), 'dc64 应该排在第 3 轮第 2 列')
// dc64 的父节点就是根的第 2 问：连线只跨一格。
const dc64Node = third.find((node) => node.sessionIds.includes('dc6449'))
const parent = graph.nodes.find((node) => node.id === graph.edges.find((edge) => edge.target === dc64Node.id)?.source)
assert.equal(parent.turn, 2)
assert.equal(parent.lane, 0)
// 平铺的卡片间距就是列宽，不再额外放大。
assert.equal(third[1].x - third[0].x, 300)

console.log('LAYOUT_OK', JSON.stringify({ nodes: graph.nodes.length, edges: graph.edges.length }))

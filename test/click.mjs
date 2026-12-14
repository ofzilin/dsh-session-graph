/**
 * 交互冒烟测试：在 jsdom 里真正渲染 App，覆盖
 *   1. 点卡片首行的「跳转」图标 → uiWorkspace.openSession 被调用（归属会话 = 第一个）
 *   2. 卡片首行 = 轮次 + 图标操作，无「N 个会话」/会话 chip，问答之间分隔线，回答走 markdown
 *   3. 搜索 → 命中卡加 --hit、其余 --dim、命中词包成 .vlg-mark
 *   4. 点命中卡 → 出现居中的 .vlg-detail，头部图标按钮齐全，主体走 markdown
 *   5. 点「关闭」→ 详情消失
 *   6. Esc → 先关详情、再按一次清空搜索
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:7797/',
  pretendToBeVisual: true,
})
const { window } = dom
globalThis.window = window
globalThis.document = window.document
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.self = window
globalThis.HTMLElement = window.HTMLElement
globalThis.Element = window.Element
globalThis.Node = window.Node
globalThis.Event = window.Event
globalThis.MouseEvent = window.MouseEvent
globalThis.getComputedStyle = window.getComputedStyle
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.ResizeObserver = globalThis.ResizeObserver
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})

const require = createRequire(import.meta.url)
let spec = null
window.__ModuleLoader__ = { load(input) { spec = input } }

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
new Function('window', source)(window)
const plugin = spec.factory(require)

/* ------------------------------- 桩数据 ------------------------------- */

const NODES = [
  {
    id: 't1', turn: 1, x: 40, y: 40, q: 'Q1 提问内容', a: 'A1 回答内容',
    sessionIds: ['s1'], liveSessionIds: ['s1'], orphan: false, endSeq: 10,
  },
  {
    id: 't2', turn: 2, x: 40, y: 240, q: 'Q2 换个问题', a: 'A2 这是**被命中的**回答\n\n[打开文档](docs/guide.md#L12)\n\n- 要点一\n- 要点二',
    sessionIds: ['s1'], liveSessionIds: ['s1'], orphan: false, endSeq: 30,
  },
  {
    id: 't3', turn: 3, x: 40, y: 440, q: 'Q3 继续追问', a: 'A3 收尾',
    sessionIds: ['s1'], liveSessionIds: ['s1'], orphan: false, endSeq: 50,
  },
]

const GRAPH = {
  page: { id: 'pg_1', title: 'T', workspacePath: 'ws-root', rootSessionId: 's1' },
  graph: {
    nodes: NODES,
    edges: [
      { id: 't1>t2', source: 't1', target: 't2', color: '#5b7fbf', orphan: false },
      { id: 't2>t3', source: 't2', target: 't3', color: '#5b7fbf', orphan: false },
    ],
    sessions: [{ sessionId: 's1', kind: 'root', missing: false, archived: false, turnCount: 3 }],
  },
}

globalThis.fetch = async (url) => {
  const method = String(url).split('/').pop()
  const value =
    method === 'boot'
      ? { workspaces: [{ path: 'ws-root', title: 'ws' }], pages: [GRAPH.page] }
      : method === 'page'
        ? GRAPH
        : {}
  return { ok: true, status: 200, json: async () => ({ ok: true, value }) }
}

/* ------------------------------- 桩 ctx ------------------------------- */

const opened = []
const selected = []
const resources = []
let mainComponent = null

const ctx = {
  slots: {
    inject(name, fn) { fn() },
    register(options, component) {
      if (options.name === 'main') mainComponent = component
      return () => {}
    },
  },
  effect(fn) { return fn() },
  get(name) {
    if (name === 'layout') return { selectPanel(id) { selected.push(id) } }
    if (name === 'uiWorkspace') return { openSession(id) { opened.push(id) } }
    if (name === 'sidebarRight') return { openResource(address, options) { resources.push({ address, options }) } }
    return undefined
  },
}

plugin.apply(ctx)
if (mainComponent === null) throw new Error('main 槽没有拿到组件')

const React = require('react')
const { createRoot } = require('react-dom/client')
const { act } = React

const root = createRoot(document.getElementById('root'))
await act(async () => {
  root.render(mainComponent())
})
await act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 120))
})

const settle = async (ms = 40) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

const cards = () => [...document.querySelectorAll('.vlg-node')]
const dimmed = () => cards().filter((card) => card.classList.contains('vlg-node--dim'))
const hitted = () => cards().filter((card) => card.classList.contains('vlg-node--hit'))

/* ------------------------------ 1. 打开 ------------------------------ */

const buttons = [...document.querySelectorAll('button')]
console.log('BUTTONS', JSON.stringify(buttons.map((b) => b.textContent)))

const open = document.querySelector('.vlg-node__head button[aria-label="跳转"]')
if (open === null) throw new Error('没有渲染出卡片首行的「跳转」图标按钮')

await act(async () => {
  open.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
await settle()

console.log('OPENED', JSON.stringify(opened), 'SELECTED', JSON.stringify(selected))
if (opened.length === 0) throw new Error('点击「跳转」没有触发 openSession')
if (opened[0] !== 's1') throw new Error(`「跳转」应打开归属会话 s1，实际 ${opened[0]}`)

/* ------------------- 2. 卡片结构：首行图标 / 分割线 / markdown ------------------- */

const firstCard = document.querySelector('.vlg-node')
if (firstCard === null) throw new Error('没有渲染出卡片')
const head = firstCard.querySelector('.vlg-node__head')
if (head === null || !head.textContent.includes('第 1 轮')) throw new Error('卡片首行没有轮次信息')
if (head.querySelector('button[aria-label="分叉"]') === null) throw new Error('卡片首行没有「分叉」图标按钮')
if (head.textContent.includes('跳转') || head.textContent.includes('分叉')) throw new Error('跳转/分叉仍是文字按钮，没有改成图标')
if (firstCard.querySelector('.vlg-node__sep') === null) throw new Error('提问和回答之间没有分隔线')
if (firstCard.querySelector('.vlg-node__a .vlg-md') === null) throw new Error('卡片回答没有按 markdown 渲染')
const body = firstCard.querySelector('.vlg-node__body')
if (body === null) throw new Error('卡片没有独立的问答区域（.vlg-node__body）')
const bodyKids = [...body.children].map((el) => el.className)
if (!bodyKids.includes('vlg-node__q') || !bodyKids.includes('vlg-node__sep') || !bodyKids.includes('vlg-node__a')) {
  throw new Error(`提问/分割线/回答应是问答区域的直接子元素，实际 ${JSON.stringify(bodyKids)}`)
}
if (body.querySelector('.vlg-node__head') !== null) throw new Error('首行不应在问答区域内，否则会参与问答伸缩')
for (const card of document.querySelectorAll('.vlg-node')) {
  if (card.textContent.includes('个会话')) throw new Error('卡片上仍有「N 个会话」label')
  if (card.querySelector('.vlg-chip--session') !== null) throw new Error('卡片上仍有「分支 N」跳转 chip')
  if (card.querySelector('.vlg-node__foot') !== null) throw new Error('卡片底栏还在，没有把空间让给问答')
}

/* ------------------------------ 3. 搜索 ------------------------------ */

if (cards().length !== 3) throw new Error(`应渲染 3 张卡片，实际 ${cards().length}`)
if (dimmed().length !== 0 || hitted().length !== 0) throw new Error('初始状态不应有命中/淡出')

const search = document.querySelector('.vlg-search')
if (search === null) throw new Error('没有搜索框')
const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set

await act(async () => {
  setValue.call(search, 'Q2')
  search.dispatchEvent(new window.Event('input', { bubbles: true }))
})
await settle()

const marks = [...document.querySelectorAll('.vlg-mark')]
console.log('SEARCH', JSON.stringify({ cards: cards().length, hit: hitted().length, dim: dimmed().length, marks: marks.length }))
if (hitted().length !== 1) throw new Error(`应 1 张命中，实际 ${hitted().length}`)
if (dimmed().length !== 2) throw new Error(`应 2 张淡出，实际 ${dimmed().length}`)
if (marks.length === 0) throw new Error('命中词没有高亮')

/* ------------------------ 4. 点卡片打开详情 ------------------------ */

const hitCard = hitted()[0]
await act(async () => {
  hitCard.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
await settle()

const detail = document.querySelector('.vlg-detail')
if (detail === null) throw new Error('点卡片没有出现详情面板')
if (!detail.textContent.includes('被命中的回答')) throw new Error('详情里没有完整回答')
const detailButtons = [...detail.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))
for (const label of ['跳转', '分叉', '关闭（Esc）']) {
  if (!detailButtons.includes(label)) throw new Error(`详情头部缺少「${label}」，实际 ${detailButtons.join('/')}`)
}
const detailMeta = detail.querySelector('.vlg-detail__meta')
if (detailMeta === null || !detailMeta.textContent.includes('第 2 轮')) throw new Error('详情头部没有轮次信息')
if (detail.querySelector('.vlg-md') === null) throw new Error('详情主体没有按 markdown 渲染')
const detailMarks = [...detail.querySelectorAll('.vlg-mark')]
if (detailMarks.length === 0) throw new Error('详情里没有高亮命中词')
if (!detailMarks.every((mark) => mark.textContent.toLowerCase() === 'q2')) {
  throw new Error(`详情高亮内容不对：${detailMarks.map((m) => m.textContent).join('/')}`)
}
if (detail.closest('.vlg-modal') === null) throw new Error('详情没有放在居中遮罩层里')

// 文件链接：拦截默认跳转，交给 sidebarRight 以 dsh-resource 地址打开，并带行号。
const fileLink = detail.querySelector('a[href="docs/guide.md#L12"]')
if (fileLink === null) throw new Error('详情里没有渲染文件链接')
await act(async () => {
  fileLink.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
})
await settle()
if (resources.length !== 1) throw new Error(`文件链接应打开 1 次预览，实际 ${resources.length}`)
if (resources[0].address !== 'dsh-resource://file/session/s1/docs/guide.md') {
  throw new Error(`文件地址不对：${resources[0].address}`)
}
if (resources[0].options?.params?.line !== 12) throw new Error(`文件行号不对：${JSON.stringify(resources[0].options)}`)
if (document.querySelector('.vlg-modal') === null) throw new Error('点文件链接不应关闭详情')

// 头部「关闭」收起详情。
const closeButton = [...detail.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '关闭（Esc）')
await act(async () => {
  closeButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
await settle()
if (document.querySelector('.vlg-detail') !== null) throw new Error('点「关闭」之后详情没有消失')

// 卡片正文里的文件链接也应拦截，不能顺带打开详情。
const cardLink = hitCard.querySelector('a[href="docs/guide.md#L12"]')
if (cardLink === null) throw new Error('卡片回答里没有渲染文件链接')
await act(async () => {
  cardLink.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
})
await settle()
if (resources.length !== 2) throw new Error(`卡片文件链接应再打开 1 次预览，实际 ${resources.length}`)
if (document.querySelector('.vlg-detail') !== null) throw new Error('点卡片里的文件链接不应打开详情')

/* ------------------------------ 5. Esc ------------------------------ */

// 详情打开时，第一次 Esc 只关详情，搜索保留。
await act(async () => {
  hitted()[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
await settle()
if (document.querySelector('.vlg-detail') === null) throw new Error('重新点卡片后详情没有出现')
await act(async () => {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
})
await settle()
if (document.querySelector('.vlg-detail') !== null) throw new Error('第一次 Esc 没有关掉详情')
if (search.value !== 'Q2') throw new Error('第一次 Esc 不应清空搜索')
if (hitted().length !== 1) throw new Error('第一次 Esc 不应清掉命中')

// 第二次 Esc 才清空搜索。
await act(async () => {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
})
await settle()

if (dimmed().length !== 0) throw new Error('Esc 之后仍在淡出')
if (document.querySelector('.vlg-mark') !== null) throw new Error('Esc 之后仍有高亮')
if (search.value !== '') throw new Error('Esc 之后搜索框没有清空')

console.log('CLICK_OK')
console.log('SEARCH_OK')

/* ------------------- 6. 再进面板：缓存先出图 ------------------- */

// 卸载后重挂：boot 与 page 都故意挂起，图谱仍应从 sessionStorage 立刻画出来。
await act(async () => root.unmount())
const cachedRoot = createRoot(document.getElementById('root'))
let releaseBoot = null
let releasePage = null
let pageRequests = 0
globalThis.fetch = async (url) => {
  const method = String(url).split('/').pop()
  if (method === 'page') {
    pageRequests += 1
    await new Promise((resolve) => { releasePage = resolve })
    return { ok: true, status: 200, json: async () => ({ ok: true, value: GRAPH }) }
  }
  await new Promise((resolve) => { releaseBoot = resolve })
  return { ok: true, status: 200, json: async () => ({ ok: true, value: { workspaces: [{ path: 'ws-root', title: 'ws' }], pages: [GRAPH.page] } }) }
}
await act(async () => {
  cachedRoot.render(mainComponent())
})
await act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 60))
})
if (releaseBoot === null) throw new Error('重挂后没有发出 boot 请求')
if (cards().length !== 3) throw new Error(`缓存没有先画出图谱，卡片数 ${cards().length}`)
if (pageRequests !== 0) throw new Error('boot 未返回时不应先发 page 请求')
if (document.querySelector('.vlg-chip')?.textContent !== '加载中…') throw new Error('缓存出图时仍应显示后台加载状态')
releaseBoot()
await settle(60)
if (pageRequests !== 1 || releasePage === null) throw new Error('boot 返回后没有发出 page 请求')
releasePage()
await settle(80)
console.log('CACHE_OK')

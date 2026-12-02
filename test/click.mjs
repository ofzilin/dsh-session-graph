/**
 * 点击测试：在 jsdom 里真正渲染 App，点「打开」，看 uiWorkspace.openSession 有没有被调用。
 * 目的：定位“卡片按钮点了没反应”是在渲染层还是在事件层。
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

const GRAPH = {
  page: { id: 'pg_1', title: 'T', workspacePath: 'ws-root', rootSessionId: 's1' },
  graph: {
    nodes: [
      {
        id: 't1', turn: 1, x: 40, y: 40, q: 'Q1 提问内容', a: 'A1 回答内容',
        sessionIds: ['s1'], liveSessionIds: ['s1'], orphan: false, endSeq: 10,
      },
    ],
    edges: [],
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
let mainComponent = null

const ctx = {
  slots: {
    inject(name, fn) { fn() },
    register(options, component) {
      if ((options.name === 'main')) mainComponent = component
      return () => {}
    },
  },
  effect(fn) { return fn() },
  get(name) {
    if (name === 'layout') return { selectPanel(id) { selected.push(id) } }
    if (name === 'uiWorkspace') return { openSession(id) { opened.push(id) } }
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

const buttons = [...document.querySelectorAll('button')]
const labels = buttons.map((b) => b.textContent)
console.log('BUTTONS', JSON.stringify(labels))

const open = buttons.find((b) => b.textContent === '打开')
if (open === undefined) throw new Error('没有渲染出「打开」按钮')

console.log('DISABLED', open.disabled)
await act(async () => {
  open.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
await act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50))
})

console.log('OPENED', JSON.stringify(opened), 'SELECTED', JSON.stringify(selected))
if (opened.length === 0) throw new Error('点击「打开」没有触发 openSession')
console.log('CLICK_OK')

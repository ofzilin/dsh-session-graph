import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 每个图谱的数据目录（相对工作区根）。 */
const DIR = '.dsh-session-graph'
const FILE = 'pages.json'

/** @param {string} root */
export function pagesPath(root) {
  return join(root, DIR, FILE)
}

/**
 * 读一个工作区的图谱档案。
 * @param {string} root 工作区根目录
 * @returns {Promise<{version: number, pages: any[]}>}
 */
export async function readPages(root) {
  try {
    const raw = await readFile(pagesPath(root), 'utf8')
    const doc = JSON.parse(raw)
    if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.pages)) {
      return { version: 1, pages: [] }
    }
    return { version: 1, pages: doc.pages.filter((page) => page !== null && typeof page.id === 'string') }
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { version: 1, pages: [] }
    throw error
  }
}

/**
 * 原子写回图谱档案（临时文件 + rename）。
 * @param {string} root 工作区根目录
 * @param {{version: number, pages: any[]}} doc
 */
export async function writePages(root, doc) {
  await mkdir(join(root, DIR), { recursive: true })
  const target = pagesPath(root)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await rename(temp, target)
}

/**
 * 图谱缓存：会话被删之后还能把它的分支画成孤儿。
 * @param {string} root
 * @param {string} pageId
 */
export function cachePath(root, pageId) {
  return join(root, DIR, 'graphs', `${pageId}.json`)
}

export async function readCache(root, pageId) {
  try {
    const raw = await readFile(cachePath(root, pageId), 'utf8')
    const doc = JSON.parse(raw)
    if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.nodes)) return null
    return doc
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

export async function writeCache(root, pageId, graph) {
  await mkdir(join(root, DIR, 'graphs'), { recursive: true })
  const target = cachePath(root, pageId)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(graph)}\n`, 'utf8')
  await rename(temp, target)
}

/** 删掉一页的图谱缓存（图谱删除时调用）。 */
export async function removeCache(root, pageId) {
  await rm(cachePath(root, pageId), { force: true })
}

/** 每个工作区一条串行链，避免「读-改-写」丢更新。 */
const chains = new Map()

/**
 * 同一个工作区的 pages.json 只能一个改完再改下一个。
 * 连点分叉时两个请求都读到旧文档、各自 push 一个子会话，后写的会覆盖前一个。
 * @template T
 * @param {string} root 工作区根目录
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function withPages(root, task) {
  const previous = chains.get(root) ?? Promise.resolve()
  const next = previous.then(task, task)
  chains.set(root, next.then(() => undefined, () => undefined))
  return next
}

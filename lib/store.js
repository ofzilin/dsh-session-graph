/**
 * 图谱档案与缓存：<工作区>/.dsh-session-graph/pages.json + graphs/<pageId>.json。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const DIR = '.dsh-session-graph'

const dataPath = (root, ...rest) => join(root, DIR, ...rest)

async function readJson(target, fallback) {
  try {
    return JSON.parse(await readFile(target, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

/** 临时文件 + rename 的原子写。 */
async function writeJson(target, value, pretty) {
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, pretty ? 2 : 0)}\n`, 'utf8')
  await rename(temp, target)
}

export const pagesPath = (root) => dataPath(root, 'pages.json')

export async function readPages(root) {
  const doc = await readJson(pagesPath(root), null)
  const pages = Array.isArray(doc?.pages) ? doc.pages.filter((page) => typeof page?.id === 'string') : []
  return { version: 1, pages }
}

export const writePages = (root, doc) => writeJson(pagesPath(root), doc, true)

const cachePath = (root, pageId) => dataPath(root, 'graphs', `${pageId}.json`)

export async function readCache(root, pageId) {
  const doc = await readJson(cachePath(root, pageId), null)
  return Array.isArray(doc?.nodes) ? doc : null
}

export const writeCache = (root, pageId, graph) => writeJson(cachePath(root, pageId), graph, false)
export const removeCache = (root, pageId) => rm(cachePath(root, pageId), { force: true })

/** 每个工作区一条串行链：连续分叉时两个请求都读到旧文档，后写的会覆盖前一个。 */
const chains = new Map()

export function withPages(root, task) {
  const previous = chains.get(root) ?? Promise.resolve()
  const next = previous.then(task, task)
  chains.set(root, next.then(() => undefined, () => undefined))
  return next
}

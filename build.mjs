/**
 * 把 client/index.jsx（连同 @xyflow/react）打成单文件 client.js。
 *
 * 产物必须是 `window.__ModuleLoader__.load({ id, factory(require) })` 形态，
 * 因为宿主通过 factory 注入共享的 React。做法：esbuild 以 CJS 格式打包、
 * React 系列标成 external，然后把整段 CJS 代码塞进一个带 require 形参的
 * 立即执行函数里，由 factory 调用。
 */
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const ID = 'dsh-session-graph'

const result = await build({
  entryPoints: [join(root, 'client/index.jsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  jsx: 'transform',
  jsxFactory: 'h',
  jsxFragment: 'Fragment',
  loader: { '.css': 'text' },
  external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'none',
  minify: false,
  logLevel: 'info',
})

const code = result.outputFiles[0].text

const banner = `/**
 * DSH Session Graph — 自动生成，勿手改。源码：client/index.jsx，重新构建：npm run build
 */
`
const output = `${banner}(function () {
  window.__ModuleLoader__.load({
    id: ${JSON.stringify(ID)},
    factory: function (require) {
      var module = { exports: {} }
      var exports = module.exports
      ;(function (require, module, exports) {
${code}
      })(require, module, exports)
      return module.exports.register(require)
    },
  })
})()
`

await writeFile(join(root, 'client.js'), output, 'utf8')
console.log(`client.js written (${(output.length / 1024).toFixed(0)} KB)`)

# dsh-session-graph

把「图谱」里的会话画成一张 Q/A 图谱：一轮提问/回答是一张卡片，从某轮回答分叉出去的子会话在图上是横向展开的一支。

## 它是什么

- 一个 DSH 插件（Host + Client 两半），在侧栏挂一个「会话图谱」入口，点开后是中央面板。
- 面板里按**工作区 → 图谱**分组列出图谱；一个图谱 = 一张图。
- 每张卡片对应「一轮问答」（`turn/start` 到 `turn/end`）：首行是轮次 + 右侧「跳转 / 分叉」图标；正文是两个互不挤压的独立区域，上半提问（最多两行）、下半回答（markdown 渲染，超出截断），中间用分隔线分开。
- 分叉出来的会话与父会话共享前半段历史，图上前缀自动合并，只在新问题处分出新枝。

## 功能

| 能力 | 说明 |
| --- | --- |
| 图谱管理 | 新建（选工作区 + 起名，自动创建根会话）、删除（两步确认）、清理失效（两步确认，摘掉日志已不在的会话） |
| 图谱浏览 | React Flow 动态渲染，直线连线，滚轮/拖动平移，滚轮缩放 |
| 跳转会话 | 卡片首行「跳转」图标 → 归属会话（共享前缀归最早的会话），并尽力滚到该轮 |
| 分叉 | 卡片首行「分叉」图标 → 从这一轮回答处复制前缀建子会话，自动改名并跳转 |
| 搜索 | 单图内即时过滤：命中描边 + 关键词高亮，其余淡出；`↑`/`↓` 逐个居中，`Ctrl/Cmd+K` 聚焦，`Esc` 清空 |
| 详情 | 点击卡片弹出居中面板（占屏 78%，markdown 渲染），头部右侧固定图标「跳转 / 分叉 / 关闭」；搜索命中时正文也高亮，多张命中先看清再决定点哪张「跳转」 |
| 会话筛选 | 顶栏会话 chip 显示会话标题（读不到才退回「主会话 / 分支 N」），只看某一支（含共享前缀），和搜索取交集 |
| 文件预览 | 卡片/详情里的 markdown 文件链接直接打开右侧栏预览，支持 `#L12` 行号定位 |
| 快速重开 | 图谱按页缓存在 `sessionStorage`，重开面板先用上次的图渲染，再后台刷新 |
| 颜色 | 一个会话一套配色（浅色底 + 同色连线），共享前缀保持根会话颜色 |
| 孤儿 | 会话被删/归档后，靠上次缓存保留分支形状，卡片与连线变虚线 |

## 安装

```text
plugin_manager install_bundle target="link:<本仓库路径>\dsh-session-graph"
```

（`plugin_manager` 是 DSH 的插件管理工具，不是 shell 命令。）

装完**重启 DSH**，侧栏会出现「会话图谱」。卸载用 `remove_bundle dsh-session-graph`。

## 使用流程

1. 侧栏「会话图谱」→ 顶栏「新建图谱」→ 选工作区、起名。
   会立刻创建一个根会话并跳到原生会话页。
2. 在会话里正常提问、回答。
3. 回到图谱点「刷新」，第一轮 Q/A 出现在图上。
4. 想在某轮另起一条思路：点那张卡片首行的「分叉」图标。
   子会话继承到该轮结束为止的全部历史，标题变成 `原标题 · 分支 1`，并自动跳过去。
5. 在子会话里继续提问；回图谱刷新，新分支从父卡片横向长出来。

## 数据放在哪

| 路径 | 内容 |
| --- | --- |
| `<工作区>/.dsh-session-graph/pages.json` | 图谱档案（页名、绑定的会话、分叉来源） |
| `<工作区>/.dsh-session-graph/graphs/<pageId>.json` | 最近一次成功构建的图谱，仅用于补孤儿 |
| DSH 自己的会话日志 | 本插件只读，不写 |

删除工作区注册不会删这两个文件；把同一路径重新加回工作区，图谱会原样回来。

## 删除语义

- 删除图谱只移除 `pages.json` 里的这一页和它的图谱缓存。
- **会话不删**：根会话、各分支仍在 DSH 侧栏里，只是不再出现在这张图上。
- 想彻底清理，请在原生侧栏里删除对应的会话（删除后图谱会把它们画成孤儿）。
- 「清理失效」只摘掉 `pages.json` 里**读不到日志**的会话（已被删除），并丢掉整张图谱缓存重建；同样不删任何会话数据。

## 已知限制

- 点「跳转」只能打开归属会话；滚动定位是 best-effort（找 `[data-chat-turn="N"]` 的行），原生聊天 DOM 结构改了就会停在会话默认位置。
- 分叉只能从「回答」卡片发起；问题卡片不分叉。
- 图谱是按需构建的：回到页面后需要点「刷新」，没有实时推送。
- 一个图谱一张图，不跨页、不跨工作区合并。
- 孤儿只能补到「上一次成功构建」为止；先删会话再刷新会丢形状。
- 改标题只在分叉时自动做一次；已有会话改名目前没有 UI（Host 侧 `rename` 接口已留好）。

## 开发

```bash
npm install
npm run build     # client/index.jsx → client.js（esbuild，产物已提交）
npm test          # host 冒烟 + jsdom 点击冒烟
```

> 仓库使用 SHA-256 对象格式（GitHub 建库时选定），需要 Git ≥ 2.29；更老的 Git 在 push/clone 时会报 `the receiving end does not support this repository's hash algorithm`。

- `client.js` 是构建产物，仓库里有提交，这样 `link:` 安装后不用构建就能用。
- 改 `client/` 后必须 `npm run build`；改 `index.js` / `lib/` 直接生效（重启 DSH）。
- 测试不依赖 DSH：`test/host.mjs` 用桩 ctx 跑完 boot/create/page/fork/delete，`test/click.mjs` 在 jsdom 里渲染面板并点按钮。

目录结构：

```
index.js            Host：HTTP API、会话读取、分叉、改名
lib/store.js        图谱档案与图谱缓存（原子写 + 串行化）
lib/graph.js        事件日志 → 图谱（合并前缀、泳道、颜色、孤儿）
client/index.jsx    Client：面板 UI + React Flow
client/panel.css    Client 的 .vlg-* 样式（构建时内联进 client.js）
build.mjs           esbuild 打包成 ModuleLoader 形态
test/*.mjs          冒烟测试
```

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 侧栏没有入口 | Settings → Plugins 看 `dsh-session-graph` 是否 enabled；改过 `client/` 却没 build 会继续用旧产物 |
| 分叉报 `AggregateError: Publication lifecycle cleanup failed` | 来自第三方 `dsh-ops` 的 publication 清理（agent 已被回收却仍注册工具）。本机已在 `dsh-ops/lib/publication/reentry.js` 加了「失活 ctx 直接跳过」的保护；若升级 `dsh-ops` 后复发，需要重新打这个补丁 |
| 其他 Host 异常 | 原始错误（含内层 `AggregateError`）会写到 `~/.dsh/dsh-session-graph-last-error.json` |
| 图谱空白 | 先确认会话有 `user/message` + `assistant/message`；只有 system 消息的会话不会形成节点 |

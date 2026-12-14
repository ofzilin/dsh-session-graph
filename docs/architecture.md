# dsh-session-graph 架构

> 面向后续维护者：讲清楚「数据从哪来、图怎么算出来、两边怎么协作」，以及几个必须知道的坑。

## 1. 全貌

DSH 的插件分 Host 和 Client 两半，跑在不同进程里，只通过 HTTP 通信：

```mermaid
flowchart LR
  subgraph Host["DSH 主进程（Node）"]
    API["index.js<br/>WebServer 路由 /dsh-session-graph/api"]
    G["lib/graph.js<br/>事件日志 → 图谱"]
    S["lib/store.js<br/>pages.json + graphs/*.json"]
    SQ["ctx.sessionQuery<br/>readSession(id)"]
    SC["ctx.sessionController<br/>fork / rename"]
  end
  subgraph Client["浏览器"]
    UI["client/index.jsx<br/>React Flow 面板"]
  end
  LOG[("~/.dsh/sessions/<br/>*.jsonl.zstd")]
  WS[("<工作区>/.dsh-session-graph/")]

  UI -- "POST {ok,value}" --> API
  API --> SQ --> LOG
  API --> G
  API --> S --> WS
  API --> SC
```

- **Host 不缓存事件**：每次 `page` 请求都重新读磁盘上的会话日志，图谱是即时算出来的。
- **Client 不碰磁盘**：它只发一个 JSON 请求，拿到 `{page, graph}` 后渲染；同时把最近的图谱按页缓存到 `sessionStorage`，用于重开面板时先出图。
- 唯一的持久状态是工作区里的 `pages.json`（谁属于哪个图谱）和 `graphs/<pageId>.json`（上次构建结果，只用于补孤儿）。

## 2. 数据模型

### 2.1 图谱档案 `<workspace>/.dsh-session-graph/pages.json`

```jsonc
{
  "version": 1,
  "pages": [
    {
      "id": "pg_e82acb39bf",
      "title": "示例图谱",
      "createdAt": 1764690000000,
      "updatedAt": 1764690000000,
      "sessions": [
        { "sessionId": "session-…", "kind": "root", "createdAt": 1764690000000 },
        // 分叉出来的会话：记录它来自哪条会话、切在第几个事件
        { "sessionId": "session-…", "kind": "fork",
          "fromSessionId": "session-…", "atSeq": 83, "createdAt": 1764690100000 }
      ]
    }
  ]
}
```

`atSeq` 是 fork 时传给 `sessionController.fork` 的**闭区间**切点（源日志里最后一个被继承事件的 seq）。DSH 自己不记录 fork 血缘，这张表就是唯一的血缘来源 —— 所以它必须落盘在工作区里，跟工作区一起走。

### 2.2 图谱（`page` 响应里的 `graph`）

```jsonc
{
  "nodes": [{
    "id": "t4-1s0mc1o",       // 见 4.1
    "turn": 1,
    "seq": 4,                  // turn/start 的 seq
    "endSeq": 9,               // turn/end 的 seq —— 分叉切点
    "q": "第一个问题…",
    "a": "回答开头…",
    "sessionIds": ["session-a", "session-b"],  // 共享这一轮的所有会话
    "liveSessionIds": ["session-a"],           // 还读得到的
    "orphan": false,
    "lane": 0,
    "color": "#5b7fbf", "bg": "#eef4ff",
    "x": 40, "y": 40
  }],
  "edges": [{ "id": "t4>t83", "source": "t4", "target": "t83",
              "color": "#c2703c", "orphan": false }],
  "sessions": [{ "id": "session-…", "title": "…" }]
}
```

一个节点 = 一个 turn，而不是一条消息：DSH 的 turn 是「一问 + 若干 step 的回答」，把 user/message 和 assistant/message 收在同一个 turn 里，图才读得懂。

## 3. Host API

所有请求都是 `POST /dsh-session-graph/api/<method>`，body 是 JSON，返回 `{ok:true,value}` 或 `{ok:false,error:{code,message}}`。

| method | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `boot` | — | `{version, workspaces[], pages[]}` | 面板启动：所有工作区 + 所有图谱摘要 |
| `page` | `{workspacePath, pageId}` | `{page, graph}` | 读会话、构图、写缓存 |
| `create` | `{workspacePath, title}` | `{pageId, sessionId}` | 建页 + 建根会话 |
| `fork` | `{workspacePath, pageId, sessionId, atSeq}` | `{sessionId, title}` | 复制前缀建子会话并改名 |
| `delete` | `{workspacePath, pageId}` | `{ok:true}` | 删页记录 + 图谱缓存，**不删会话** |
| `rename` | `{workspacePath, pageId, title}` | `{title}` | 改页名（UI 暂未使用） |
| `prune` | `{workspacePath, pageId}` | `{removed[], remaining}` | 摘掉 `pages.json` 里读不到日志的会话，清图谱缓存；不动会话数据 |

鉴权沿用 DSH 的连接层：handler 开头 `ctx.connection.requestRejection(req)`，非空即 403。所有路由注册都包在 `ctx.effect(...)` 里，插件卸载时自动摘除。

## 4. 图构建算法（`lib/graph.js`）

### 4.1 节点 id = seq + 内容指纹

```js
turnId(parentId, seq, q, a) → `t${seq}-${fingerprint(`${parentId ?? ''}|${seq}|${q}|${a}`)}`
```

fingerprint 是 32 位 FNV-1a 的 base36 输出。为什么不用纯 `t${seq}`：

- fork 复制的是**事件前缀**，父子会话里同一轮问答的 `turn/start.seq` 完全相同 —— 这正是我们要的「合并」依据。
- 但两个**兄弟分支**各自的第一问也可能落在同一 seq（父日志切点之后，两边都新写了一条同 seq 的 `turn/start`），纯 seq 会把两条不同的问答并成一张卡片。
- 加上 `parentId + 内容` 指纹后：前缀相同 → 三项全同 → 合并；分叉后各自新写的问答 → 指纹不同 → 分开。旧的纯 seq 缓存因此全部作废（升级时需要删一次 `graphs/`）。

### 4.2 合并：按事件 seq 回溯

`buildPageGraph` 对所有会话并行 `readSession`，逐个解析 turn，用 `parent` 串成链（每个会话第一个 turn 的 parent 为 `null`）。节点以 id 去重，命中就把 sessionId 并进 `sessionIds`，并记下 `live`（是否本次真读到）。

### 4.3 泳道：一个会话一列

一个会话的卡片从 `Q1` 往下排在同一列，分叉从父列右侧长出来：

```
lane 0:  Q1 ── Q2 ── Q3        （根会话）
                └── Q3'        （lane 1，分叉越晚越靠左）
lane 2:      Q1 ── Q2 ── Q3    （更早的分叉）
```

分配规则（`assignLane`）：

1. 列 **独占**，不复用 —— 这样「同一会话的 turn 从上到下对齐」，中间的轮次空了就空着，不会出现「A2 上面没东西」的错位。
2. 父会话的子节点先按「该分支第一张卡片所在轮次」**降序**（越晚分叉越靠左），再按创建顺序。
3. 子会话的列 = 从 `父列 + 1` 开始的第一条未占用列；没有父会话的（根或父会话已不在）从 0 开始找。
4. **读不到日志的会话不占列**（`deadSessions`）：否则删掉的会话会在图上留下整列空洞。

代价是图形会变宽，需要横向滚动 —— 可接受，因为图谱的问答通常只有个位数分支。

### 4.4 坐标

```
x = 40 + lane * COLUMN_WIDTH      // COLUMN_WIDTH = 300（卡片 260 + 40 间距）
y = 40 + (turn - 1) * ROW_HEIGHT  // ROW_HEIGHT = 260（卡片 210 + 50 间距）
```

卡片是 `box-sizing: border-box; width: 260px; height: 210px`，改卡片尺寸时**必须同步改这两个常量**，否则卡片会贴边甚至重叠 —— 这是最初「连线混乱」的直接原因。

### 4.5 颜色

8 组固定色板 `SESSION_COLORS`（浅底 + 同色线）。会话按 `page.sessions` 里的顺序取色，节点的颜色取 `sessionIds` 中**序号最小**的会话 —— 共享前缀因此永远是根会话的颜色，分叉点之后才变色，视觉上正好对应「从哪开始不一样了」。边跟随目标节点的颜色。

### 4.6 孤儿

会话被删/归档后 `readSession` 失败，但历史上这张图里有它。处理是两段式：

1. 只从**仍然读得到**的会话构图 → `fresh`；
2. 读上次缓存 `cached`，把「本次读不到、但缓存里存在」的节点和边补回来，`orphan: true`。

因此孤儿只能补到**上一次成功构建**为止：先删会话、再刷新，形状就没了。想更稳可以改成「每次 delete 前强制构建一次」，但当前没做。

### 4.7 缓存写入时机

`page` 每次构建完都覆盖写 `graphs/<pageId>.json`。这既是孤儿来源，也是「图谱快照」；它不参与正确性，删掉只是丢失孤儿形状。

### 4.8 首帧、缓存与文件链接

- **首帧预载**：`App` 用 `useState(() => preload())` 同步读 `sessionStorage` 里的 `dsh-session-graph:last`（上次选中的工作区/图谱）和 `dsh-session-graph:page:<ws>::<pageId>`（图谱快照），有缓存就先渲染，再后台 `boot`/`page` 刷新。缓存失败（配额、损坏）静默忽略。
- **缓存生命周期**：`loadPage` 成功写缓存；删除图谱时同时清快照和 last；孤儿补全后的 graph 仍以 Host 返回为准。
- **文件链接**：卡片和详情里的 markdown `<a>` 由 `followLink` 接管。`http(s)`/`mailto`/`#` 等外链放行；文件链接转成 `dsh-resource://file/...` 后调 `ctx.sidebarRight.openResource(address, { params: { line } })`。相对路径用节点首个存活会话的 cwd 解析，绝对路径走 `absolute/` 形式，`#L12` 转行号参数。
- **Host 并行**：`boot` 用 `Promise.all` 读各工作区 `pages.json`；`page` 用 `Promise.all` 同时读会话日志和标题，减少多会话图谱的串行等待。

## 5. 分叉时序

```mermaid
sequenceDiagram
  participant U as 用户
  participant UI as Client 面板
  participant H as Host
  participant D as DSH 内核
  U->>UI: 点卡片「分叉」
  UI->>H: POST fork {sessionId, atSeq}
  H->>D: sessionController.fork({sessionId, atSeq})
  D-->>H: {sessionId: child}
  H->>H: pages.json 追加 {kind:'fork', fromSessionId, atSeq}
  H->>D: sessionController.rename({sessionId: child, title: "原标题 · 分支 N"})
  H-->>UI: {sessionId: child, title}
  UI->>UI: 刷新图谱 → 再打开子会话
```

要点：

- `atSeq` 用 `node.endSeq`（即该轮 `turn/end` 的 seq），DSH 会把前缀复制到子会话并补一条 `session/end-seed`，子会话从「该轮答完」的状态继续。
- 先 fork 再登记：fork 成功才写 `pages.json`，避免登记了一个不存在的会话。但 `rename` 失败不影响 fork 结果（只吞掉错误），所以可能出现「会话建了、没改名、也没登记」的窗口 —— 这就是要 `withPages` 串行 + 前端加锁的原因。
- 前端 `actionLock`（`useRef`）挡住连点，否则一次点击会建出多个子会话。

## 6. Client 集成

### 6.1 挂载点

```js
slots.register({ name: 'sidebar.panellist', id: 'dsh-session-graph', order: 41, label })
slots.register({ name: 'main', key: 'dsh-session-graph' }, () => h(App, { ctx }))
```

两个 `id` **必须相同**：侧栏条目的点击处理器调 `selectPanel(entry.id)`，而中央面板按 `activePanelId` 渲染 `main` 槽里 key 相同的组件。切回对话用 `layout.selectPanel(null)`。

### 6.2 React Flow 的三个坑

1. **节点默认 `pointer-events: none`**。React Flow 只在节点「可拖 / 可选 / 有点击回调」时才给 `pointer-events: all`；我们把这三项都关了，节点就点不中，点击穿透到画布变成抓手。修法：在 `flowNodes` 里给每个 node 显式 `style: { pointerEvents: 'all' }`（它渲染在 React Flow 内联样式之后）。
2. **手柄必须和边对得上**。只保留上下两个 handle（`id: 't'` 顶部 target、`id: 'b'` 底部 source），所有边固定 `sourceHandle: 'b', targetHandle: 't'`。左右 handle 会让短线横穿卡片。
3. **`fitView` 只在首次生效**。切换图谱时组件复用，需要在切页后手动 `fitView()`，否则会停在上一次的视口。

### 6.3 状态

单个 `App` 组件持有：`boot`（工作区 + 页列表）、`graph`、`pageId`、`error`、`busy`、`deleteArm`。没有外部状态库；请求都走 `api(method, payload)` 这一个函数，错误统一 `setError` 显示在顶部红条。

## 7. 打包（`build.mjs`）

当前 DSH 的浏览器插件要求一个 `client.js`，内容是：

```js
window.__ModuleLoader__.load({ id: 'dsh-session-graph', factory(require) { … return module.exports.register(require) } })
```

esbuild 配置：`format: 'cjs'`、`bundle: true`、`jsxFactory: 'h'`、`jsxFragment: 'Fragment'`、`loader: { '.css': 'text' }`（把 `@xyflow/react` 的样式表当字符串打进 bundle，运行时塞进 `<style>`），externals 只有 `react` / `react-dom` / `react-dom/client` / `react/jsx-runtime`（由宿主模块表提供，见 `dsh.client.external` 规则）。

`client.js` 提交进仓库：`link:` 安装不会跑构建脚本，产物缺失插件就直接不可用。

## 8. 并发与一致性

- `lib/store.js` 的 `withPages(root, task)` 按工作区维护 Promise 链，把 `create`/`fork`/`delete`/`prune`/`rename` 的「读-改-写」串起来。没有它，连点两次「分叉」会互相覆盖 `pages.json`。
- 所有写入都是「临时文件 + rename」，即使进程被杀也不会留下半个 JSON。
- 图谱缓存不是事务的：`page` 构建完就覆盖，不需要和 `pages.json` 保持一致。

## 9. 已知边界

| 边界 | 原因 | 影响 |
| --- | --- | --- |
| 打开会话不能定位到某一轮 | `uiWorkspace.openSession(sessionId)` 只接受 sessionId | 用户自己滚 |
| 不能从问题卡分叉 | 产品决定 | 只能「重答」不能「重问」 |
| 无实时更新 | 没有订阅会话事件，纯拉取 | 回页面要手动刷新 |
| 一个图谱一张图 | 数据模型 | 跨页不合并 |
| 孤儿只到上次构建 | 缓存策略 | 先删会话再刷新会丢形状 |
| `rename` 无 UI | 未做 | 页名错了只能改 `pages.json` |

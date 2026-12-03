# 计划：搜索 / 预览分支收尾

分支：`feat/search-graph`（基于 `main@33c9cbb`，提交 `c4edb2d`）
状态：计划先落纸，随后执行，执行完交给评审。

## 1. 背景

`docs/design-search.md` 的决策 D1–D10 已实现并构建，`host` / `click` 两个冒烟测试只覆盖「打开」按钮与孤儿缓存。搜索、淡出、悬停预览这些新交互没有自动化覆盖，改动一次就要靠人眼回归。

## 2. 目标

1. 给搜索与预览补自动化覆盖，能在 CI/本地一条命令跑完。
2. 不引入浏览器依赖；继续用 jsdom + 真实 `client.js`。
3. 顺带确认既有行为没被这次改动破坏（打开、分叉、顶栏）。

## 3. 不做

- 不改卡片回答的文本选取策略（用户明确「先不改」）。
- 不加真浏览器 / Playwright。
- 不动 Host 接口与数据格式。

## 4. 步骤

1. `test/click.mjs`：桩数据从 1 个节点扩到 3 个（含一条边），形成可区分的前缀。
2. 新增断言：
   - 初始：3 个节点，无 `--hit`、无 `--dim`。
   - 在 `.vlg-search` 里输入 `Q2`：恰好 1 张 `--hit`、2 张 `--dim`、存在 `.vlg-mark` 高亮。
   - 悬停命中卡：出现 `.vlg-preview`，且含完整回答文本。
   - 按 `Esc`：搜索清空，`--dim` 归零。
3. 跑 `npm test`，失败则修实现而不是改断言凑数。

## 5. 验收

- `npm test` 输出 `CLICK_OK`，且新增 `SEARCH_OK`。
- 不新增运行时依赖；`jsdom` 仍是 devDependency。
- 提交到 `feat/search-graph`，不碰 `main`。

## 6. 风险

- jsdom 里 React 的受控输入需要走原生 `value` setter + `input` 事件，写错会「输入不进去」；用 `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set` 规避。
- `onMouseEnter` 在 jsdom 里通过 `mouseover` 冒泡触发；若 React 的 enter/leave 判定不触发，退化为直接断言 `mouseover` 后 DOM 有 `.vlg-preview`。

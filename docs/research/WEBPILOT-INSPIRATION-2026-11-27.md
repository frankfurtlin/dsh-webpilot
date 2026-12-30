# GitHub 巡览：computer-use / browser-agent 这一波，对我们意味着什么

- 调研日期：2026-11-27（下面的 star 数与 pushtime 都是这天用 `gh api` 实测的）
- 对象：`dsh-webpilot`（宿主内嵌 Chrome、每会话一个 tab、模型用 `webpilot_*` 工具、人通过右侧栏面板看特效并接管）
- 方法：我自己读了 Anthropic 官方 toolset 规格、browser-tools-mcp、page-agent、OmniParser、OpenAdapt、CUA 等文档；两名同事分别读了 **browser-use v1.0.9 + 0.9.7**、**Skyvern / Midscene / Stagehand** 的源码。子报告：
  - [browser-use 源码研究](./WEBPILOT-INSPIRATION-2026-11-27-browser-use.md)（201 行，逐条标了 `文件:行`）
  - [Skyvern / Midscene / Stagehand 源码研究](./WEBPILOT-INSPIRATION-2026-11-27-vision-agents.md)（268 行，同上）

---

## 0. 一句话结论

**我们缺的不是"看懂页面"，是"动作闭环"和"编号空间"。**

文本快照这条路是对的——`alibaba/page-agent`（29.8k★）干脆不做视觉，Anthropic 官方的 `read_page` 也是按 `ref_N` 出文本；真正拉开差距的是三件我们现在没有的事：

1. **动作后不知道成没成**（`click` 只回坐标）；
2. **动作前不知道点不点得着**（被横幅挡住也报 `found:true`）；
3. **文本里的编号和截图对不上**（图上看不到号，号上不了图）。

外加一件安全账：我们的 `webpilot_eval` 在能力上等于官方 toolset 里的 `javascript_exec`，而**官方明确要求它必须有 `confirm` 才能启用**，我们没有任何门。

---

## 1. 我们站在哪（对照表）

| 维度 | 我们 dsh-webpilot | Anthropic 官方 `browser_toolset_20260801` | browser-use v1.0 | Skyvern |
|---|---|---|---|---|
| 页面表示 | 硬编码选择器 + `innerText` | `read_page`（`ref_N`）与 `get_page_text` **分离** | 1.0 改成持久 Python REPL，a11y 树按需 | DOM 树 + `observe`（整数 ref 指活句柄），视觉按需 `look()` |
| 动作后反馈 | 坐标 + box | 每次调用后附 `browser_state`（tabs/弹窗/变化） | `probe → settle → change`，只回 `navigated / page changed / no change` | 字段级 readback（fail-closed）+ 终局 judge |
| 动作前预检 | 无 | 严格坐标契约（视口像素、DSF=1） | `elementFromPoint` 遮挡 / 视口 / disabled / inert | 可操作性判定 + hover 样式 |
| 编号空间 | 文本编号；截图无号 | `ref_N` 唯一，文本与动作共用 | `backendDOMNodeId` | `unique_id` + look 编号（同一 id） |
| 安全 | 无 url_policy / confirm / 请求拦截 | `url_policy` + `confirm` + `file_policy` 三件套 | 沙箱 | 沙箱 / self-hosted |
| 人机协作 | **`ask_human` 页面级接管**（二维码自动刷新 + `loginState`） | `confirm`（调用前批准，不带页面） | — | — |
| 给人看的可视化 | **面板特效**（光标/涟漪/拖拽轨迹/阅读扫描线） | 无 | 无 | 无 |

**两个差异化的东西**：`ask_human` 的页面级接管、面板上给人看的特效。这两样在 20+ 个项目里没有对标——是我们的护城河，不要为了"对齐官方"把它拆掉。

---

## 2. 六个值得抄的机制（按性价比排序）

### P0-1 动作即断言：`probe → settle → change`
**来源**：browser-use v1.0 `ax.py:109 PROBE_JS` / `:408 settle` / `:792 _change`（子报告 §2）。
**机制**：动作前在页面里装一个 MutationObserver 记账（变更计数 `n`、document 身份 `doc`、静默时长 `idle`）；动作后**事件驱动地等静默**（不睡固定时长），然后只输出三种结论之一：`navigated` / `page changed` / `no change`。同源 iframe 任意深度都算，自己注入的高亮层要排除。
**我们的现状**：`click()` 返回 `{found, x, y, box, tag, label}`；`type()` 不回读字段值。**"点了没反应"要靠下一回合肉眼比对**。
**改动**：`lib/browser.js` 里加一个 `probe(page)`（注入 JS 返回 `{n, doc, idle, url}`）与 `settle(page)`，在 `click/type/drag/press` 返回体里加 `{changed, navigated, ms}`；失败/无变化时附一句固定短语。
**代价**：约 80 行，无新依赖。

### P0-2 动作前预检：点得到吗？
**来源**：browser-use `ax.py:704 _point` + `POINT_JS`；Skyvern `isInteractable()`。
**机制**：点击前用 `document.elementFromPoint(x, y)` 看命中的是不是目标（或其后代）；检查视口越界、`:disabled`、`[inert]`；被挡时**点名遮挡者**而不是照点。
**我们的现状**：`locate()` 只 `scrollIntoView` + 取几何中心，**被 cookie 横幅/浮层盖住照样返回 `found:true`**，右侧面板还照常演一遍点击特效——人和模型都被骗。
**改动**：`locate()` 加三件事（遮挡、视口、disabled），返回 `{blockedBy: {label, box}}`，`click()` 把它变成一句可读错误。

### P0-3 snapshot 的三个现成缺陷（顺手修）
子报告核到的三处，都是我读代码能确认的：

1. `lib/tools.js:64 formatSnapshot()` **把 `total` 丢了**——snapshot 返回 `total/offset`，但渲染只打 `elements.length`，模型看到 80 个就以为全页就 80 个（我们 `MAX_INDEXED_ELEMENTS=800`）。
2. `lib/browser.js:867` 正文 `slice(0, textLimit)` **只留头、无提示**，尾部信息静默丢失。官方与 browser-use 都是「头 80% + 尾 20% + 一行 `… N lines cut (call js/get_page_text)`」。
3. `lib/browser.js:800 visible()` 只看 rect 与 `visibility/display`，没用 `checkVisibility({checkOpacity:true})`——**`opacity:0` 的预渲染"提交成功"横幅会被当正文读给模型**（browser-use 专门在 `ax.py:174` 注释了这条坑）。

### P1-4 编号上屏：截图 + 编号框 + 同号 legend
**来源**：Skyvern `tools.py:25031 look()` + `_annotate_screenshot()`；Stagehand `vision.ts:107 getAnnotatedScreenshot()`——图上的号就是 `selectorMap` 的 key。
**机制**：截当前视口 → 枚举视口内可操作控件（上限 60）→ 服务端画框编号 → 返回 `[图, legend]`，legend 每行 `[n] tag 'label'`。**只画拿到句柄的号**（枚举与抓句柄之间元素掉了就一起删），画完立刻清属性，并告知下一轮编号会重排。
**我们的现状**：有编号（`data-webpilot-index`）、有 `box`（面板的 `readBoxes` 就在用）、有截图，**唯独没把号画到图上**。模型要么读编号（看不见图），要么看图（没有号）。
**改动**：新增 `webpilot_look`（或给 `screenshot` 加 `annotate: true`），复用现有 index/box；合成的实现可以走离屏 CDP target，零依赖。
**收益**：一次修掉三件事——模型不用靠 box 猜位置、点错能自己看出来、截图与 snapshot 终于同一套坐标语义。**P0-1 的断言和以后的缓存都依赖这个统一编号空间才成立。**

### P1-5 对齐官方成员集（按我们踩过的坑排序）
官方成员 31 个（`navigate / list_tabs / new_tab / switch_tab / close_tab / read_page / get_page_text / read_console / read_network / find / form_input / file_upload / scroll_to / screenshot / zoom / left_click / right_click / middle_click / double_click / triple_click / hover / left_click_drag / left_mouse_down / left_mouse_up / mouse_move / scroll / type / key / hold_key / wait / javascript_exec`）。
我们 13 个。按**这次比价任务实际卡住的地方**排优先级：

| 缺的 | 这次怎么卡的 | 说明 |
|---|---|---|
| `zoom(region)` | 价格表在图片里，只能整屏截图再自己裁 | 区域放大截图，读小字最有用 |
| `read_console` / `read_network` | 页面点了没反应时，只能猜 | CDP 已在手，`Log`/`Runtime.consoleAPICalled` + `Network.*` 顺手就有；browser-tools-mcp 就是靠这个吃饭的 |
| `scroll_to(ref)` / `hover` | 下拉菜单、悬停才出现的元素点不到 | 现在的 click 只做 `scrollIntoView` |
| `key` 组合 / `hold_key` | `Ctrl+A` 只在 `selectAll()` 内部有 | 公开成工具即可 |
| `list/switch/close_tab` | 点卡片开新 tab，内容跑掉、session 不知道 | 官方契约还要求 `new_tab` 后新 tab 必须是唯一 active |

### P1-6 安全三件套 + 错误信息卫生
**来源**：官方 `browser-toolset.md` 的 "Running a browser toolset safely"（我读的原文，非二手）。
**机制与我们的现状**：
- `url_policy`：`navigate` 的地址要过白名单。我们**没有**，agent 带着用户的登录态可以去任何地方。
- `confirm`：`javascript_exec` 与 `file_upload` **必须**挂 confirm 才能启用。我们的 `webpilot_eval` 无门。
- 请求拦截：policy 只看模型写的地址，**看不到重定向/子资源/页面自己发起的跳转**，要用 `Fetch.enable` 再拦一层。我们 `Fetch.enable` 出现次数 **0**（刚 grep 过）。
- 错误信息：官方明确「错误文本会原样给模型」，要求**固定短语、不带路径和 URL、绝不 `str(exc)`」。我们现在的错误里塞了元素 label、扫描数量，甚至可能带页面文本——既泄露也可能被页面内容注入。
- 另外两条我们没有的：**DevTools 端口本身是未鉴权的全权控制**（我这次就用手写脚本直接连上去验了 loginState）；**每次调用后返回 `browser_state`**（tabs/下载/被 dismiss 的弹窗），并且**页面弹 `alert/confirm` 不处理，后续所有调用会挂 60 秒**——我们 `handleJavaScriptDialog` 出现次数也是 **0**。

---

## 3. 两个"反向"判断：别被大厂路线带偏

1. **文本优先是对的。** `page-agent` 明确"no screenshots"仍拿到 29.8k★；Anthropic 把 `read_page` 与 `get_page_text` 分成两个工具；browser-use 1.0 干脆把"每步一张 DOM dump"删了。视觉只该是**兜底**（canvas 页、图片型表格），不是主干。OmniParser（25.7k★）那套 YOLO 图标检测 + 编号标注，我们只在"DOM 里什么都没有"的页面上才需要。
2. **面板特效是差异化，不是负担。** Skyvern/Stagehand 的 `look()` 是画给**模型**的，我们的 fx 是画给**人**的；两者不冲突——把编号上屏，等于同一张图同时服务模型和人，这正是 Skyvern `look()` 的思路。

---

## 4. 明确不建议抄的

- **browser-use 1.0 的 REPL 化**（让模型写 Python 驱动裸 CDP）：会毁掉我们的 fx 事件契约，而且没有沙箱就是给模型一把没保险的枪。
- **自建 sandbox / VM 编排**（trycua/cua 33k★ 那套）：我们是宿主内嵌单一 Chrome，不是托管平台；学它的"人可接管"思路即可（我们已有）。
- **视觉 grounding 模型**（OmniParser、UI-TARS）：维护成本高，收益只在我们文本通道失效的少数页面上。
- **截图 token 的缓存/裁剪策略**（Anthropic best-practices 的 image pruning）：那是自建 agent loop 才有的问题，我们的截图走对话附件，由 harness 管上下文。
- **事后 judge / LLM 验证器**（Stagehand、Skyvern 的终局判定）：我们缺的信号在动作返回时就能免费拿到，没必要再烧一次模型。

---

## 5. 建议的落地顺序（等你点头）

| 阶段 | 内容 | 体量 | 直接收益 |
|---|---|---|---|
| **第 1 步** | P0-3 三个 bug（total / 正文截断 / checkVisibility） | ~30 行 | 模型不再误判"全页就 80 个元素"、不再把预渲染横幅当成功 |
| **第 2 步** | P0-2 预检 + P0-1 动作断言 | ~120 行 | "点了没反应/点错元素"从"下一回合才发现"变成"当次就知道" |
| **第 3 步** | P1-4 编号上屏（`look`） | ~80 行 | 模型与人第一次共享同一套坐标语义 |
| **第 4 步** | P1-6 安全（`eval` 加 confirm、`url_policy`、错误脱敏、弹窗处理） | ~60 行 | 把"能代用户操作登录态"这件事的风险收回到可控 |
| **第 5 步** | P1-5 成员补齐（zoom → console/network → hover/scroll_to → tabs） | 每个 ~20–40 行 | 按这次比价实际卡点排序 |

我建议从**第 1 步**开始：三行改动级别的收益，且能和现有 e2e 一起验。

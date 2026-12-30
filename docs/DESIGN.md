# DESIGN

## 架构与模块边界

- 双半插件：`package.json` 的 host export（`.` → `lib/index.js`）由 DSH 宿主加载；`dsh.client` 让 `lib/client.js` 在 Web UI 里挂右侧栏 tab；`cordis.patch.yml` 只插入 `id: webpilot` 的配置行。
- 宿主半（Node）：`lib/index.js` 解析 `DEFAULT_CONFIG`（浅合并，patch 里的 `config` 整键替换）、装配 `BrowserManager`、`HumanBroker`、`ScreencastHub`、路由/WS 与工具集；这些都在 Cordis effect 内注册/释放。
- `lib/browser.js` 拥有 Chrome 进程、Xvfb、远端运行时、每会话 page/CDP 会话、稳定 ref、iframe/shadow 遍历、上传/下载、动作回执、登录探测与 `allowedHosts`；上传路径策略在 `lib/upload-policy.js`。它不碰 HTTP/WS，也不直接发面板消息（通过 `onFx`/`onEvent` 回调）。
- `lib/routes.js` 只做鉴权 + JSON 路由；`/stream` 升级后由 `lib/ws.js` 承载，`lib/screencast.js` 决定前台 tab、给每个面板发本会话帧/状态并把白名单输入回放到该会话 page；`lib/human.js` 只管每会话至多一个待决人工请求。
- `lib/fx.js` 是特效事件白名单/节奏/读框过滤（不接触 Chrome）；`lib/tools.js` 是模型工具层（参数、会话映射、eval 闸、文本/图片投影）；`lib/define-tool.js` 是本地 schema shim；`lib/lazy.js` 按 `browser-use` skill 门控发布工具。
- `lib/client.js` 是客户端半：侧栏 tab 注册、画面 canvas、fx overlay、HUD、地址栏与输入回传；只依赖宿主提供的 React/slots API，不走打包，不做权限判断。
- `lib/remote.js` + `remote/`：只把 Chromium 进程与 profile/downloads/uploads 放到远端容器；CDP 客户端仍在宿主，经 SSH 本地环回转发访问。
- `docs/INTERFACE.md` 是 host↔client 协议（消息、坐标、视觉）的内部契约，改协议先改它；`docs/HANDOFF.md` 是历史决策/踩坑日志，不是规范来源。

## 必须保持的不变量

- 一个插件进程只有一只共享 Chrome（或一个远端容器）；每个 DSH 会话维护至多一个当前 tab（页面自己开的 popup 另记，直到 `use_tab` 接管）。会话间共享 profile（登录态），不共享页面状态。工具调用一律用调用者的 `exec.agent.id`，无会话即报错。
- 一个 target 创建后必须被 CDP 激活一次，否则后续输入事件被丢弃；只有前台/被观看的 tab 能用 screencast，其余由 poller 抓帧，前台归属由 `ScreencastHub` 决定。
- 会话 ID 是数据分区键，不是授权凭证；真正的权限边界只有 DSH 连接鉴权（见威胁模型）。所有面板路由/WS 都必须走同一套鉴权逻辑，失败 fail-closed。
- 元素编号（ref）是身份而非位置：映射存在页内 `window.__webpilotRefs`（WeakRef/WeakMap），计数器每会话单调递增；不向被访问页面写 DOM 属性；失效只能报 stale，不能转指邻居；每页最多给 800 个元素 ref，但报真实 `total`/`capped`。动作前有遮挡/禁用/可见性探针，跨域帧元素按宿主链换算到顶层坐标。
- 坐标统一为页面视口 CSS px（`viewport`，默认 1440x900）：CDP 输入、元素 box、`look` 标注、面板特效共用；客户端只做 contain-fit 变换，不改变语义。
- 地址归一化只有 `normalizeAddress` 一处；面板 `goto` 被拒绝即静默不导航，不维护乐观状态。
- 特效是纯展示：宿主在动作前发 `fx`（lead 上限 2s，默认 260ms），客户端只渲染；fx 不进入被访问页面；未知 kind 忽略。
- profile 是真实登录态：关闭 tab/空闲停浏览器保护 profile，只有显式 purge 才删；远端模式的 profile 在远端 `baseDir/profile`。默认 `$DSH_HOME/webpilot/profile`，下载默认其同级 `downloads/`。
- 远端模式 CDP 不直接暴露：容器 Chrome `--remote-debugging-address=127.0.0.1`，SSH `-L 127.0.0.1:localPort:127.0.0.1:cdpPort`；本机/远端 CDP 都只在环回且不传 `--remote-allow-origins=*`。
- 上传只能读取 `uploadRoots`（空 = `~/workspace`、`~/Downloads`、`downloadsDir`）内、realpath 仍在允许根内的普通文件；敏感路径（`.ssh`、`.aws`、DSH_HOME 非下载目录、Chrome profile、`.env*`、私钥/凭据文件、`/etc` 等系统目录）即使显式放宽允许根也拒绝。`webpilot_upload`/`dropFiles` 在启动浏览器或读字节之前完成校验。

## 关键取舍

- 共享持久 profile，不按会话分 profile：产品要求一次登录处处用；代价是登录态共享、必须把页面视为不可信。
- 手写零依赖 CDP（`lib/cdp.js`）与 WS（`lib/ws.js`），不引入 Playwright/Puppeteer/npm 运行时依赖：link 插件保持轻；代价是 frame/下载等细节自维护、回归面大。
- 宿主是唯一权威（地址、导航、权限、页面操作），客户端只显示/回传输入：避免两套行为漂移；代价是面板状态要等宿主回推。
- 工具默认加载（`lazyTools: false`），可选按 `browser-use` skill 门控（`lazyTools: true`）：减少工具 schema 常驻成本 vs 让工具立刻可见；两条路径共用一套注册函数。
- 动作前特效 lead vs 延迟：默认 260ms 换取人可观察；`effects: false` 关掉全部 fx。
- 空闲回收与 tab 上限（默认 `idleShutdownMinutes: 10`、`idleTabMinutes: 30`、`maxTabs: 16`）：防止 tab/Chrome 进程无限增长；代价是被回收 tab 下次重开需重载。
- eval 默认 `ask`、每会话一次且只记内存：把最危险的页面 JS 执行交给在场的人；无人值守只能显式 `allow` 或改用 snapshot/click。上传默认限制在保守允许根内，并以 `uploadRoots` 显式放宽，而不是放开的任意路径。

## 数据流 / 状态归属

- 配置：`DEFAULT_CONFIG` 在 `lib/index.js`（含 `uploadRoots`）；`remote` 由 `lib/remote.js` 的 `normalizeRemoteConfig` 校验/补默认（host/user/port/baseDir/container/image/cdpPort/memory/cpus）。Chrome 参数由 `browser.js` 的 `buildChromeArgs` 统一生成（本地/远端共用）。
- 运行态（内存）：`BrowserManager.sessions`（sessionId→tab/page/url/lastUsedAt）、`lastUrls`、`refSeq`、`frames`/`refHomes`、`downloads`/`dialogs`/`openTabs`；`HumanBroker.pending` 每会话一个请求；`ScreencastHub.connections`/`watched`/`pollers` 存面板连接与前台归属。重启即丢；profile 在磁盘。
- 事件流：manager 经 `onFx` → `index.js` → `hub.broadcast({...fx, sessionId}, sessionId)`，只发对应会话的面板；人工请求事件同样按会话过滤，overview 状态发全体。
- 工具结果：工具从 manager 取本会话数据，`formatSnapshot`/`look` 的文本投影在 `lib/tools.js`；`eval` 结果上限 40k 字符（超出返回 `{truncated,totalChars,preview}`）。
- 面板：客户端带 DSH cookie 连 `/api/dsh-webpilot/stream?session=…`，状态经 `/state`、`/sessions` 与 WS 推送获取；地址栏 goto 走 WS → `normalizeAddress` → `manager.navigate`。`window.WebPilotFx` 供 `dev/harness.html` 复用渲染层。
- 远端文件：`baseDir/{profile,downloads,uploads,logs}`。上传暂存为 `uploads/<batch>/<index>/<name>`，超过一天的旧暂存目录在下次启动清理；下载先在远端 `/downloads` 落盘，完成后拉回本机 `downloadsDir` 并删远端源；日志 `remote-browser.log`、`last-chrome.log`；组件缓存（SODA/Translate 等）每次启动清理，Cookies/Local State/Local Storage/IndexedDB 不清理。

## 相关文档

- `docs/INTERFACE.md` — host↔client 消息、坐标与视觉约定（内部契约）
- `docs/HANDOFF.md` — 决策与回归坑；`docs/RESEARCH.md`、`docs/UPSTREAM-README.zh.md`、`LICENSE`
- `e2e/README.md`；仓库暂无 `docs/adr/`（有真实取舍再建）

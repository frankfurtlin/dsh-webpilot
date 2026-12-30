# PRODUCT

## 用户与场景

- 谁：在自托管 DSH Web UI 里工作的单用户与其 agent；运维者可能把浏览器运行时放到另一台 Linux 主机。
- 场景：agent 需要读取、点击登录后的网页；登录墙要求扫码、短信/邮箱验证码、SSO 或交互式验证码；人需要实时看着 agent 操作并在必要时接管同一标签页；需要把本机文件上传到页面、把页面下载带回本机。
- 现状替代：纯 headless 自动化在需要真人的步骤卡死；把截图发到聊天窗也无法让用户直接操作 agent 所在的页面。

## 目标

- 每个 DSH 会话一个独立 tab，agent 用 `webpilot_*` 工具读写；所有会话共享持久 profile，登录一次后后续会话和重启仍可用。
- 人在右侧栏实时看并操作同一 tab；人工步骤用 `webpilot_ask_human` 明确交给用户，并返回登录是否成功的证据。
- 无显示器主机可用（Xvfb/headless）；也可用 SSH 远端 Docker 里的 Chromium，而不在 DSH 本机跑 Chrome。
- 浏览器操作要以模型回合和上下文为单位省成本：导航有预算并返回就绪状态，快照支持链接开关/compact/diff，动作回执可带增量状态，自包含动作可批量执行，诊断和遥测让优化可验证。
- 默认安全：eval 需人工批准、导航可设白名单、错误与诊断文本先脱敏（快照正文仍原样进入模型，须按不可信数据处理）、上传限制在非敏感允许根内、面板与 DSH 共用鉴权。

## 非目标

- 不做远程桌面：原生文件选择器、浏览器 chrome 不在面板内（上传由工具经 CDP 处理）。
- 不隔离身份：按会话隔离页面状态，不隔离登录态（共享 profile 是产品定义）。
- 不保证通过反爬/验证码：静默 managed 挑战是硬阻断，只支持人能交互完成的步骤。
- 不做多租户/跨用户权限、不让 tab 永久驻留、不引入 Playwright 等运行时自动化框架。

## 成功信号

- agent 能在用户扫码/登录后，在同一 tab 完成后续读取与操作；登录态在关闭 tab、空闲回收、重启后仍可用。
- 人能从面板观察 agent 正在点击/阅读/输入/滚动，并能在需要时接过去手动完成；`ask_human` 返回后可判断登录是否成功（`loginState` 有证据而非猜测）。
- 关键回归由 `e2e/` 的真实 Chrome/真 GUI 验收覆盖，纯逻辑由 `test/` 覆盖；评审能用 `docs/verify.md` 复现。
- `/health` 能看出工具耗时、错误类型、输出规模、导航不完整次数和 eval 审批结果；同一 profile/容器不会被两个实例同时占用。
- 页面内容不能静默变成宿主越权动作；当前做不到的边界（如上传只允许 `uploadRoots` 内非敏感文件、上传/下载无大小配额）必须显式记录为已知限制。

## 取舍判据

- 共享登录 vs 会话身份隔离：选共享；原因是一次登录到处可用的核心价值；代价是被访问页面可能接触该 profile 的登录态，必须按共同信任边界对待。
- 手写 CDP（raw）vs Playwright/Puppeteer：选零新增依赖的手写 CDP；原因是 link 插件保持轻量、可控；代价是 frame/下载/输入等细节自行维护。
- 先播特效再动作 vs 最小延迟：动作前保留 `effectLeadMs`（默认 260ms）让人看见；代价是每次动作多等一小段，可用 `effects: false` 关闭。
- 默认 `evalPolicy: ask` vs 无人值守顺畅：选 ask；面板未连接本会话时短暂 grace 后快速拒绝，连接后默认审批窗口 15s。无人值守 preset 应通过 `overrides.presets` 明确 `deny`/`allow`，或改用 snapshot/click/batch；不要把全局默认放开。
- 空闲回收（`idleShutdownMinutes`/`idleTabMinutes`/`maxTabs`）vs 保留所有 tab：选回收并记住 URL；原因是历史上有数百 tab 拖垮宿主；代价是重开需重新加载页面。
- 动作回执带状态 vs 纯 `changed/navigated`：默认带 compact 增量（`actionReceipts: compact`），省一次 snapshot 往返；代价是返回对象变大、改变模型下一步习惯；可设 `off` 或按会话/预设覆盖做 A/B。
- 默认不返回链接 href vs 链接直达：默认关闭以省上下文，需要时传 `includeLinks:true`；代价是模型必须显式索取 URL。
- 复用共享 profile vs 接入用户日常 Chrome：默认自己启动/远端容器；attach 模式可连接环回 CDP 端点，但不拥有浏览器/profile，停止时只 detach，且需要用户自己用独立 `--user-data-dir` 启动目标浏览器。

## 约束

- 运行环境：DSH `web` profile（`dsh` 引擎 `>=0.1.5-rc.2`）、Node.js `>=22.19`、本机 Chrome/Chromium，或远端 SSH + Docker 镜像；Xvfb/SwiftShader 可选。
- 单用户自托管：没有多租户/账户隔离；DSH 的认证即面板权限边界。
- 共享 profile 是真实登录态：不进仓库/日志；profile 默认 `$DSH_HOME/webpilot/profile`，下载默认 `$DSH_HOME/webpilot/downloads`。
- 无运行时 npm 依赖；客户端脚本由宿主提供 React 且无构建步骤；发布内容见 `package.json` 的 `files`。
- 上下文压缩/compaction 是 DSH 宿主能力；本插件只负责限制自己的输出（`snapshot`/`eval`/诊断/回执限幅）并给出 diff，无法单独替代宿主的会话级压缩。

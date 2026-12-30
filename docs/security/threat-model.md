# Threat Model

范围：自托管 DSH 上的 dsh-webpilot（本地 Chrome 或 SSH 远端 Chromium），包含宿主 Node 进程、浏览器 profile、右侧栏面板的 HTTP/WS、模型工具与安装脚本。本文记录当前实现的事实；安全策略与披露流程见 `SECURITY.md`。

## 资产

- 宿主机：DSH 进程可读的本机文件（`webpilot_upload` 的上传源、下载目录、插件/配置/日志）；Chrome profile 里的真实登录态（Cookies、Local State、Local Storage、IndexedDB）；DSH Web UI 的登录 cookie 与 launch token。
- 远端主机（remote 模式）：SSH 访问权/主机密钥、Docker 与容器、`<baseDir>/{profile,downloads,uploads,logs}`（profile 同样是真实登录态）、SSH 隧道。
- 操作可信度：agent 会话上下文（可能被页面文本污染而做出非预期工具调用）、面板呈现给用户的画面/状态、下载回来的文件、`eval` 审批的真实意图。
- 可用性与资源：Chrome 进程与 tab 数量、DSH 宿主内存/CPU（曾有数百 tab 拖垮宿主）、远端容器资源限额。

## 入口与不可信输入

- 任意被访问网页：HTML/JS/DOM 文本、iframe/shadow 内容、截图画面、下载文件名/内容、JS 对话框文本、页面错误、二维码/验证码文案、`localStorage`/cookie 内容。
- 模型/agent：工具参数（URL、JS 表达式、绝对路径、selector、文本、坐标、timeout）；页面内容进入 snapshot/错误/`eval` 返回值后可形成提示词注入。
- 面板请求：`GET /api/dsh-webpilot/{health,sessions,state}`、`POST {open,close,human-done}`、WS `/stream?session=`；`session` 参数/请求体由调用方给出。
- 运维入口：`scripts/install.sh` / `uninstall.sh`（root、改 profile manifest、重启服务、从 journal 读 launch token 换 cookie）、插件配置（`remote`、`allowedHosts`、`evalPolicy`、profile/downloads 路径、`extraArgs`、`browserPath`）、远端镜像与 SSH host key。
- 外部实现：DSH 核心的 connection 鉴权、Node、Chrome/Chromium、Docker 镜像与 SSH 传输。

## 信任边界

1. 页面 ↔ Chrome：页面不可信，可发起 DOM 欺骗、弹窗、下载、新开 tab、钓鱼表单。插件把页面内容当数据，但会送进模型上下文，并执行页面内 JS（经 `webpilot_eval` 或内部固定探测）。页面 JS 不能直接读宿主文件，但能把获批/上传的数据经网络发走。
2. Chrome/CDP ↔ 宿主 Node：CDP 能读浏览器全部页面、驱动输入、执行 JS。本地端口由 `--remote-debugging-port`（默认随机）开在环回，远端显式 `--remote-debugging-address=127.0.0.1` 并经 SSH 隧道；两种模式都不传 `--remote-allow-origins=*`；Node 客户端 WebSocket 握手不带 Origin，Chrome 默认拒绝带未知 Origin 的 CDP 连接。能连上该环回端口或持有远端 SSH 权限的主体等价于浏览器控制权。
3. DSH Web UI ↔ 插件路由：边界由 DSH `connection` 鉴权把守（DSH ≤0.3 `requestRejection`；0.4+ `isTrustedRequest` + `connection:authentication.authenticate`），本插件 fail-closed 401/403，不提供独立 token 或端口。认证后的同一 DSH 用户视为可信；`sessionId` 不是权限边界。
4. 宿主 ↔ 远端主机：SSH `BatchMode=yes`、`StrictHostKeyChecking=accept-new`、密钥认证；远端默认以 root 启动 Docker，容器挂载宿主目录并 `--network host`，因此远端主机可信度≈宿主机与登录态。远端配置来自运维，字段经校验/`shellQuote` 后才进 shell。
5. agent ↔ 工具：agent 可读写/点击页面、上传、下载。`webpilot_eval` 默认要人在面板批准（每会话一次，仅内存）；`allowedHosts` 只约束 `navigate`/`newTab` 与落地一次复查；`webpilot_upload` 不受 eval 闸约束，但只能读取 `uploadRoots` 内、realpath 仍在允许根内且未命中敏感路径的普通文件（默认 `~/workspace`、`~/Downloads` 与下载目录），再送进页面或远端暂存；下载由页面触发落盘。agent 可能被页面内容操控，这些能力不能视为"用户明确授权"。
6. 安装/运维 ↔ 宿主：安装脚本需 root、调 systemd、读服务 journal 的 launch token 并换 cookie；运维凭据与远端 SSH 密钥属于宿主信任域，不在仓库内。

## 认证 / 授权假设

- DSH 连接层正确鉴别 Web UI 用户/会话，部署为单用户自托管；同一 DSH 用户下的所有面板/会话视为同一主体。若实际多用户部署，本插件的"按 session 分区"不等于授权隔离。
- 工具会话归属来自 `exec.agent.id`；无会话 id 的调用被 `sessionOf` 拒绝。HTTP `/state` 可带任意 `session` 查询、`/open`/`/close`/`/human-done` 可带任意 id、`/stream?session=` 同样，`/sessions` 返回全部会话列表：通过 DSH 认证的调用者可以查看/操作其他会话的 tab 画面与输入（未做按用户/会话归属校验）；在单用户假设下接受。
- `webpilot_eval` 授权是每会话一次、仅内存的 Set；插件重启/重载后重新询问。审批经面板/HumanBroker，60s 超时按拒绝；没有面板且 `evalPolicy` 非 `allow` 时拒绝。`allow` 跳过人工，`deny` 拒绝。
- `allowedHosts` 只在 `webpilot_navigate` 与 `replaceTab` 进入时校验，并在 `navigate` 返回后检查一次落地 URL。它不拦截点击/表单/页面脚本发起的后续跳转、子资源、`eval` fetch，也不覆盖 `ensureSession` 的初始 URL（如面板 WS `open` 消息的 `url` 与 `startUrl`；面板地址栏 goto 走 `navigate`，受约束）。空列表 = 不限制。
- 远端配置由运维控制；SSH 首次连接用 `accept-new`（TOFU），不校验固定指纹。Docker 镜像按名称运行，不校验 digest。
- `human-done` 通过 HTTP/WS 用请求 id 解析；任何已认证客户端都能结束等待中的请求（单用户假设下接受）。

## 特权操作与高风险组件

- `webpilot_eval`（`lib/tools.js` → `BrowserManager.evaluate`）：在页面 origin/登录态执行任意 JS（读 storage、用页面 cookie 调站点 API），结果回给模型（上限 40k 字符）。默认人工闸；异常文本经 `scrub`，但结果仍可能携带页面提示词。
- `webpilot_upload` / `dropFiles` / `probeUpload`（`lib/browser.js`、`lib/upload-policy.js`、`lib/tools.js`）：上传路径先经 `resolveUploadPaths` 校验（绝对路径、允许根、realpath、敏感路径、存在且为普通文件），通过后才启动浏览器或读文件字节；本机模式经 CDP 交给 file input 或把字节注入页面 drop；远端模式先经 SSH 暂存到 `<baseDir>/uploads`。**没有大小/总量上限**：drop 模式整份文件进内存并 base64 注入，远端暂存需要磁盘；`probe`/`dropFiles` 是固定代码页内执行，不经过 eval 人工闸。仍有本机文件外泄面（只能读允许目录内的非敏感文件），依赖 agent 策略、用户监督与宿主权限治理。
- 下载：页面可触发下载；Chrome 以 `allowAndName` 写 guid 文件，插件按页面建议名重命名（`/`、`\` 替换，重名加 ` (n)`），默认落 `$DSH_HOME/webpilot/downloads`；远端模式先落远端 `/downloads`，取回本地后删远端源。文件内容不可信，可写入可配置目录/占满磁盘，不做内容扫描。
- 共享 profile：默认 `$DSH_HOME/webpilot/profile`，保存真实 cookie/登录态，全插件进程共享；关 tab/空闲停浏览器不删。`uninstall.sh --purge` 只删本地默认 profile；远端模式的 profile 在远端 `<baseDir>/profile`，需运维单独清理。权限依赖宿主文件系统，profile 不得进仓库/日志。
- CDP 与面板通道：`lib/routes.js` 所有路由与 `/stream` 过同一鉴权；WS 只回放白名单消息（focus/blur/input/nav/open/close/play/human-done/human-reply），不接受任意 JS/表达式。`lib/client.js` 用 React 文本节点渲染（未见 `innerHTML`/`eval` 注入点），特效只画在面板自己的 canvas。本地 CDP 端口默认随机但可固定配置，本地/远端参数都不含 `--remote-allow-origins=*`（`remote/entrypoint.sh` 独立默认也不带）。
- 远端运行时：`lib/remote.js` 用 `spawn('ssh', ...)` 建 ControlMaster + `-L` 隧道，再 `docker run -d --init --network host --memory/--cpus`；远端命令经 `shellQuote` 拼接，配置字段做正则/端口/路径校验。容器以 root 跑 Chromium（`--no-sandbox`），启动前清理旧容器与组件缓存（不清 Cookies/Storage），停止时把 `docker logs` 存到 `<baseDir>/logs`。
- 安装/卸载脚本：root 权限改 profile manifest、`systemctl restart`、从 journal 读 launch token 换 cookie（临时 cookie jar 用后删除）；写 `scripts/install.log`（`.gitignore` 的 `*.log`）与 `scripts/install-result.json`（当前被仓库跟踪，含本机路径/服务状态，提交前检查无敏感信息）；`postinstall-gui.mjs` 支持 `WEBPILOT_TOKEN` 环境变量。

## 代码之外无法确认的假设

- DSH 连接鉴权实现正确，且 `isTrustedRequest` 对不可信 Host/Origin 的拒绝（README 称 403）覆盖 CSRF 面；本仓库只调用该接口，无法在本仓验证其实现。
- 宿主文件系统权限能保护 `$DSH_HOME`/profile，本机其他用户/进程不可读；本机用户与 root 可信。
- 本地 Chrome 的 `--remote-debugging-port` 默认只绑定 `127.0.0.1`；无 `--remote-allow-origins=*` 时 Chrome 拒绝携带未知 Origin 的 CDP WebSocket，本仓 Node 客户端不发送 Origin。环回端口仍无额外认证；Chrome 版本对 Host/Origin 的具体校验由浏览器保证。
- 远端主机、SSH 密钥、Docker daemon、镜像来源由运维可信；远端网络与主机不被第三方控制。
- DSH 客户端的 React/slots API 与同源策略由 DSH 保证；本仓库只按现有接口注册槽位。
- 网络出口、代理与站点反爬策略由外部决定；本插件不保证通过人机验证或不被封号。

## 已知限制

- 共享 profile：无身份隔离；同一浏览器 profile 的登录态跨会话可用，按站点隔离但共享身份；会话间只隔离页面状态。
- `sessionId` 非授权边界：多用户/多主体 DSH 部署下，任何已认证面板都可读/控其他会话的 tab（`/state`、`/stream`、`/open`、`/close`、`/human-done` 无归属校验，`/sessions` 列出全部会话）。
- `allowedHosts` 不是全局限网策略（见认证/授权假设）；空=不限。
- eval 人工闸只在首次工具入口生效且仅内存；批准后同会话不再询问；重启后重新询问。固定内部页面探测（snapshot/locator/upload probe/loginState/refreshStaleQr）不经 eval 闸，但也不是任意表达式。
- 上传默认只可读 `~/workspace`、`~/Downloads` 与下载目录内的非敏感文件，敏感路径与 symlink 逃逸会被拒绝；显式 `uploadRoots` 可放宽目录（含 `/`，但敏感路径仍拒绝）。上传无大小/总量上限，页面文本仍可能诱导模型上传允许根内的文件。**待产品决策**：是否给上传/下载加大小或磁盘配额；默认上传根是否由 DSH 工作区自动派生。**已接受**：校验与读取之间的同用户 TOCTOU 竞态。下载不扫描、可写满磁盘。
- 页面内容的提示词注入：错误文本有 scrub，但 snapshot 文本、`eval` 结果、对话框/下载名仍会把页面数据交给模型，可能诱导后续工具调用（eval 需批准，upload 不需要）。
- 本地 CDP 不传 `--remote-allow-origins=*`；防护依赖 Chrome 环回绑定、Origin 校验与端口不可达，而不是本仓的额外认证。**已接受**：本地固定 `port` 时同机进程仍可直连环回 CDP（同用户可信）。远端 Chrome 在容器内以 root + `--no-sandbox` 运行。
- 远端 profile、上传暂存与日志留在远端；`uninstall.sh --purge` 不清远端 profile；远端主机失陷等价于登录态失陷。
- 无每请求 CSRF token（依赖 DSH 校验）；`human-done` 仅凭请求 id。
- 无持久化审计或告警：面板 HUD 与 DSH 会话日志是主要记录；远端仅有 start/stop/failure 生命周期日志。
- 不覆盖：DSH 核心/其他插件漏洞、已攻陷的本机 root/同用户、站点自身漏洞、多租户隔离、静默 managed 人机挑战、真实反爬指纹对抗（语言/时区/UA 一致性只减少矛盾，不是隐身）。

## 更新触发条件

- 改变认证/路由/WS 消息、新增或修改工具；改变 `evalPolicy`/`allowedHosts`/`uploadRoots`/会话归属/审批语义；改变上传、下载、profile、`downloadsDir`、`remote` 路径或权限；改变 CDP 绑定/启动参数/SSH/Docker/镜像配置；升级 DSH 认证接口（≤0.3 vs 0.4+）；改安装脚本或 profile 处置方式；引入新依赖/服务。上述变化必须同步审查并更新本文与 `SECURITY.md`。

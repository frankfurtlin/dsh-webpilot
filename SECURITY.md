# 安全策略

这是一个**个人自托管项目**：自己写、自己用，不提供托管服务，也没有安全响应 SLA。但 dsh-webpilot 在宿主机上驱动真实 Chrome（CDP），能读页面、执行 JS，所以安全报告**尤其欢迎**，也请务必走私密渠道。

## 怎么报

1. **优先：GitHub 私密报告** — 用 [Security Advisories](https://github.com/frankfurtlin/dsh-webpilot/security/advisories/new)（Private vulnerability reporting）提交，只有维护者可见。
2. **其次：Issue** — 如果私密报告不可用，就在 issue 里**只说明「有个安全问题」**，不要贴复现步骤、影响范围或利用代码。维护者会联系你，之后再在私密渠道里对细节。

绕过 eval 人工闸或导航白名单的细节，公开即等于给出本机任意代码执行的路径，修复发布前请不要披露。

## 支持范围

当前 `main` 分支的最新提交（含最新发布版本）。更早的版本请先升级到最新 `main` 再验证；问题在最新 `main` 上仍可复现才算受支持。

## 本仓关注什么

- **越权执行**：任何能让 agent 或页面内容绕过 `webpilot_eval` 的人工确认、绕过导航白名单、或在未授权下读本机文件/凭据的路径；
- **跨会话串台**：一个会话的标签页能读到另一个会话的登录态或页面数据（共享 profile 是设计如此，但不应互相泄露进行中的数据）；
- **注入**：被访问的恶意页面通过截图、DOM 快照或错误信息反向注入宿主（XSS / 提示词注入造成越权动作）；
- **本机暴露**：CDP 端口或调试接口绑到非环回地址。

部署建议：Chrome 调试端口只绑 `127.0.0.1`，不要把 `chrome-profile/` 目录同步或提交到任何地方。

威胁模型与信任边界见 [docs/security/threat-model.md](docs/security/threat-model.md)。

## 安全不变量

- 面板 HTTP 与 `/stream` 沿用 DSH 的同一套连接鉴权，失败一律拒绝（401/403）；缺少 `connection`/鉴权服务时 fail-closed，不提供独立端口或绕过。
- 每个 `webpilot_*` 工具只操作调用会话自己的 tab（会话 id 来自 `exec.agent.id`）；无会话调用报错，不回落到共享页面。
- `webpilot_eval` 默认 `ask`，每会话首次执行前需面板中的人批准（默认 15s，面板未连接本会话时短暂 grace 后快速拒绝）；`deny` 拒绝，`allow` 才跳过；无人面板时默认拒绝。`evalPolicy` 只允许经 `overrides.sessions`/`overrides.presets` 的显式覆盖扩大；非法枚举被忽略、数值收敛到安全范围，`deny` 先于已有 grant；批准状态只记本会话内存。
- `allowedHosts` 非空时，`webpilot_navigate`（含 `newTab`）只允许名单主机/子域，并在导航落地后复查一次。它不覆盖点击/页面脚本跳转/子资源/eval，也不是全局限网策略——不要把文档或报错写成"已限制所有出网"。
- CDP 只绑定环回（本地 Chrome 默认；远端显式 `127.0.0.1` 并经 SSH 隧道）；不得开放到非环回，也不得加回 `--remote-allow-origins=*`。CDP 客户端（Node 内置 WebSocket）握手不带 Origin，Chrome 默认拒绝带未知 Origin 的连接；见威胁模型。
- 共享 profile（默认 `$DSH_HOME/webpilot/profile`）与远端 `<baseDir>/profile` 是真实登录态：不进仓库、日志、错误信息或模型上下文；卸载默认保留，`--purge` 只覆盖本地默认 profile。
- 同一 profile/远端容器只允许一个 owner：租约文件只含 pid/host/时间/token，拒绝并发；`profileLock:false` 是运维显式放弃该保护。远端锁 5 分钟未心跳才视为过期，清理/接管不得误杀活跃 owner。
- attach 模式只连接环回 CDP 端点；`stop()` 只 detach，不发送 `Browser.close`、不删除用户 profile。`remote` 与 `attachPort` 不得同时生效。
- 特效只画在面板自己的 canvas/DOM，不注入被访问页面；面板 WS 只接受白名单消息，不新增任意脚本/eval 通道。
- 诊断（`webpilot_diagnostics`）不得采集 request headers、body 或 cookie；URL 默认去 query/hash（data/blob 只留 scheme），凭据样式文本打码；`includeQuery:true` 仍必须隐藏敏感 query。`webpilot_batch` 不得组合 `eval`/`navigate`/`upload`/`screenshot`；动作回执的 `state` 仍按不可信页面内容进入模型上下文并受限幅。
- 上传只允许 `uploadRoots`（默认 `~/workspace`、`~/Downloads` 与 `downloadsDir`）内、realpath 仍在允许根内且非敏感的文件；敏感路径（`.ssh`、`.aws`、DSH_HOME 非下载目录、Chrome profile、`.env*`、私钥/凭据文件、`/etc` 等系统目录）即使在允许根内也拒绝。`uploadRoots` 是运维显式配置，不是默认放开；无大小/总量上限（待产品决策）。下载（页面可控文件名写入下载目录）同样是高风险能力；改动上传/下载范围、路径或审批语义时要同步威胁模型。

## 严重程度口径

- **高**：绕过 eval 人工闸/`allowedHosts`/会话归属、未授权读本机文件或凭据、面板鉴权绕过、CDP 暴露非环回、页面内容导致宿主代码执行、远端主机/登录态泄露、跨用户（多用户部署）越权。
- **中**：同机同用户范围内的边界弱化——共享 profile/下载目录/远端暂存被非预期写入或暴露到日志、跨会话画面/输入串台（单用户假设下）、上传可读路径被诱导、下载绕过目录/命名约束、token/cookie 进入仓库或日志。
- **低**：需要已有本机 root/同用户权限才能利用的加固、版本/路径信息泄露、单一站点侧指纹或反爬规避（本身不保证）。

## 不适用范围

- 产品声明的能力本身：共享 profile 导致的跨站点登录态共享、agent 经人工批准后执行页面 JS、agent 使用 `webpilot_upload` 上传其（被允许的）本机文件、页面下载落盘——这些不是鉴权绕过；绕过上述不变量才属于安全发现。
- 需要宿主 root、任意 DSH 插件权限、或已能读 `$DSH_HOME` 的攻击；DSH 核心/其他插件的漏洞（报上游）；被访问站点自身漏洞或反爬策略；无法自动解开的静默 managed 验证码（已知硬阻断，不是缺陷）。
- 单用户自托管是假设；若部署成多用户/共享 DSH，按会话划分不构成授权隔离，相关跨会话访问属于威胁模型列出的已知限制（如实际受影响仍欢迎报告并请说明部署形态）。

## 响应

个人项目，尽力而为：一般 7 天内给初步回复；确认的问题会尽快在 `main` 上修掉，并在提交说明里写明。

# Changelog

本文件记录 dsh-webpilot 对外可见的变化。`1.2.0` 及更早的提交历史见 `git log`。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [1.15.0] — 2026-12-30

这一版来自 135 个 webpilot 会话、40,303 次工具调用与 36,051 次模型请求的实测：模型回合和
上下文才是大头，工具自身的毫秒不是。因此重点从“把点击再加速一点”转为减少一次模型往返、
减少每次请求携带的 schema/页面文本，并补齐诊断与运行安全能力。

### 性能与上下文

- **导航预算化与精简回执**：`navigate` 的 load 等待默认从 30s 降到 8s（`navigateTimeoutMs`，
  可按调用传 `timeoutMs`）；返回 `{url,title,readyState,loading,incomplete,elapsedMs}` 和
  可选 `state`，不再把完整 status（UA、profile、端口等）塞进上下文。超时明确标
  `loading/incomplete`，不再假装成功。
- **等待默认值**：`webpilot_wait` 默认 5s（上限仍 120s），超时结果带改用 snapshot 的提示。
- **快照瘦身**：`includeLinks` 默认关闭（约省链接密集页 13% 输出）；新增 `mode:compact`
  和 `mode:diff`（按稳定 ref 比对整页 inventory 与正文行）。快照首次加载完整 inventory
  只留在宿主用于 diff/自愈，不返回给模型。
- **动作回执（A0）**：`navigate` 始终附带 compact 首屏/增量 `state`；`click`/`type` 仅在页面变化时附带 compact `state`（增量元素 + 文本行，限幅）。可设 `actionReceipts: "off"`，也可按 session/preset 覆盖，便于做 A/B。
- **批量动作**：新增 `webpilot_batch`，一次调用顺序执行最多 20 个自包含动作
  （click/type/press/scroll/wait/drag），任一步失败即停；不包含 navigate/eval/screenshot/upload，
  复用同一套权限与安全闸。
- **稳定 ref 自愈**：click/type 的 ref 失效时，只有同一文档、同一 frame/href、同 tag + role/name 且最近行/容器文本、子位置都一致且唯一的目标才自动重解析一次（结果标 `resolvedFrom`）；上下文变化或多个候选只列 ref，不猜。

### 诊断与观测

- **`webpilot_diagnostics`**：捕获 console/exception、网络响应/加载失败，以及轻量性能
  指标（导航计时、资源字节、paint、堆/节点/布局/脚本耗时）。不采集 headers、body、cookie；
  URL 默认去掉 query/hash，凭据样式文本自动打码；`includeQuery:true` 仍隐藏敏感 query。
  这是性能快照，不是完整 Chrome trace 文件。
- **截图选项**：`webpilot_screenshot` 支持 `jpeg`/`webp`、`quality`、`clipX/Y/Width/Height`、
  `maxWidth/maxHeight`、`scale`；`fullPage` 现在按内容尺寸裁切。新增 `diagnostics` 工具后工具
  总数为 19，但总 schema 从 17 个工具的 16.3k 字符压到约 12.2k，顶层描述合计减半。
- **遥测**：`/health` 附带每工具调用数、错误类型、耗时中位/P95、输出字符，以及 eval 审批、
  导航不完整次数和回执纳入统计（`telemetry:false` 可关）。

### 运行与策略

- **eval 审批按会话/预设覆盖**：新增 `overrides.sessions` / `overrides.presets`，可覆盖
  `evalPolicy`、`evalApprovalTimeoutSeconds`、`navigateTimeoutMs`、`waitDefaultTimeoutMs`、
  `actionReceipts`、`snapshotLinks` 等。默认审批窗口 60s → 15s；面板没有连接本会话时
  （短暂 grace 后）快速失败，不再让无人值守空等。
- **特效前置按观看者判断**：只有 `watchedSessionId` 是当前会话时才等待 `effectLeadMs`；
  后台会话仍发 fx 但不为无人观看的动画拖慢动作。
- **共享 profile 租约**：本地用 `profile.lock`（pid 存活判断，清理死锁），远端用
  `<baseDir>/browser.lock`（1 分钟心跳、5 分钟过期）；第二个实例看到活跃租约直接拒绝
  `PROFILE_IN_USE`，不会误杀正在运行的远端容器。`profileLock:false` 可关。
- **attach 模式**：`attachPort` 可连接到环回 CDP 端口上的已有 Chrome/Chromium；WebPilot
  只 attach，不启动、不关闭用户浏览器，`stop()` 只 detach（profile 也不会被删）。
  **需要 Chrome 较新版本时，用独立 `--user-data-dir` + `--remote-debugging-port` 启动 attach 目标。**
- **值守预热**：`warmupTimes: ["05:50", ...]`（宿主本地时间）每天定时 `ensureBrowser()`；
  空闲回收仍生效，避免错过任务后永久常驻。
- **browser-use 技能随包安装**：`skills/browser-use/SKILL.md` 补齐原先缺失的路由技能；
  `install.sh` 自动把 `$DSH_HOME/skills/browser-use` 指向插件包（不覆盖用户自建的真实目录或指向他人的有效软链），
  `uninstall.sh` 只在链接指向本插件时移除。
- **上传路径白名单**：`webpilot_upload` 新增 `uploadRoots`；空值使用保守默认
  （`~/workspace`、`~/Downloads` 与下载目录），不再接受任意本机绝对路径。`.ssh`/`.aws`/
  DSH_HOME（下载目录除外）/Chrome profile/`.env*`/私钥凭据/系统目录等敏感路径即使位于
  允许根内也拒绝，软链先解析 realpath 再校验。上传仍无大小上限（待产品决策）。
- **CDP Origin 收紧**：本地与远端 Chromium 启动参数移除 `--remote-allow-origins=*`
  （Node CDP 客户端握手不带 Origin；已用真实 Chromium 验证连接与上传路径）。

### 修复

- `diagnostics` 内部环形缓冲属性与同名方法冲突的问题（曾导致 `manager.diagnostics` 不可用）。
- 远端租约的 shell 分支 `else; if` 语法错误（会把所有启动都误报成 profile 占用）。
- 远端租约先以 fresh/心跳语义解决启动竞态，避免正常重启被旧容器锁死。
- 精简后的 `navigate` 仍记录落地 `record.url`/`lastUrls`：此前不再调用 `status()` 会让崩溃重启、
  空闲回收后的 tab 重开丢失当前页，回到 about:blank。

### 测试

- 单测增至 **89 项**（`npm test`）：新增策略覆盖、遥测、租约、warmup、diff 算法、脱敏、
  上传路径白名单/敏感路径/软链逃逸、特效前置、工具批量/回执/审批快速失败（含 deny 优先于
  已有授权、面板 grace 与超时）与 schema 预算。
- `e2e/remote-smoke.mjs` 在 tencentOS 远端真 Chromium 上 **72 项全过**，新增覆盖：
  导航精简回执、console/network 诊断与脱敏、链接开关、diff、动作回执、batch、eval 无面板
  快速失败、截图 clip/缩放/webp、stale 唯一/多候选自愈、列表删行后同名邻居不误点、远端租约
  冲突、attach 模式。
- `e2e/backend-smoke.mjs` 经 remote-browser-run 在 tencentOS 容器真 Chromium 上 **182 项全过**：
  已同步新的导航回执、观看者前置与 `includeLinks` 测试；读特效断言改用屏内按钮，避免依赖
  example.com 当前布局。

## [1.14.0] — 2026-12-21

### 改进

- **远端容器生命周期**：不再用 `docker run --rm`。容器由插件显式 `docker rm -f`，消除每次空闲回收
  在 dockerd 里留下的 `removal of container ... is already in progress` 竞态报错；异常退出时容器会留到
  下次启动，先抓日志再清理，便于排查。
- **远端可观测性**：`<baseDir>/logs/remote-browser.log` 追加启动/停止/失败事件（含原因、容器、版本），
  停止前把 `docker logs --tail 120` 保存到 `<baseDir>/logs/last-chrome.log`；`status.remote` 新增
  `logsDir`。DSH journal 里看不到插件日志时仍能在远端查。
- **远端 profile 瘦身**：远端参数加 `--disable-component-update`；每次启动清理
  `component_crx_cache`、`SODA`、`SODALanguagePacks`、`TranslateKit`、`WasmTtsEngine`、
  `OnDeviceHeadSuggestModel`（3 天曾涨到 1.2G），不动 Cookies/Local Storage/IndexedDB 等登录数据。
- 远端 e2e 增补缓存清理、生命周期日志与最后日志留存断言（38 项）；单测 34 项。

## [1.13.0] — 2026-12-18

这一版把浏览器运行时搬到另一台 Linux 主机（已接 tencentOS）：DSH 本机仍跑插件和 CDP 客户端，
Chromium、profile、下载目录和上传暂存都在远端容器里。没有 `remote` 配置时仍是原来的本地 Chrome 路径。

### 新增

- **远端浏览器运行时**：`config.remote`（`host`/`user`/`port`/`baseDir`/`container`/`image`/`cdpPort`/`memory`/`cpus`）。
  每次浏览器实例起一条 SSH ControlMaster（`-L` 本地回环端口 → 远端 CDP）和一个 Docker 容器；
  容器挂载 `<baseDir>/{profile,downloads,uploads}` 到 `/profile`、`/downloads`、`/uploads`，
  带 `--memory`/`--memory-swap`/`--cpus` 限额。`Browser.close` 优雅退出后再清理容器与隧道；
  浏览器意外断开时清空会话状态、记 `restarts`/`lastExit`（`remote: true`），下一次调用重新起。
- **上传文件桥**：`webpilot_upload` 仍收本机绝对路径；先通过同一 SSH 主连接把文件落到远端
  `<baseDir>/uploads/<批次>/<序号>/<原文件名>`，再把容器内路径交给 `DOM.setFileInputFiles`。
  单文件独立目录，保留空格/中文文件名；超过一天的旧上传目录在下次启动时清理。拖拽兜底仍在本机读字节注入，不依赖远端文件系统。
- **下载文件桥**：`Browser.setDownloadBehavior` 指向容器 `/downloads`；完成后从远端 host 目录取回本机
  `downloadsDir`，沿用去重命名，成功后删远端源文件；回执在取回前给 `state: fetching` 和 `remotePath`，取回后给本地 `path`。
  远端取回失败记 `fetch-failed` + `error`，不会伪装成本地文件。
- **`status` / `/health`**：新增 `remote` 块（host、端口、容器、镜像、远端 profile/downloads/uploads 路径、active）；
  `profileDir` 在远端模式显示远端 host 路径，`downloadsDir` 仍是本机目录。
- **远端镜像源码**：`remote/Dockerfile` + `remote/entrypoint.sh`（Debian 12 + Chromium 156；传参直接 `exec`，
  只保留清理 `Default/Sessions` 和 standalone 默认参数）。容器强制 `LANG=C.UTF-8`：Chromium 在 C locale 下会把
  非 ASCII 上传路径转成空文件（Chromium issue 40719293），中文/空格文件名现在能保留原名和字节。

### 测试

- `test/remote.test.mjs` 新增 7 条：配置归一化/校验、shell 引号、远端与本地 argv、未启动时的状态显示；
  全套单测 34 条。
- `e2e/remote-smoke.mjs`：真实 SSH + 远端容器上的 BrowserManager 冒烟，33 条（导航、输入、点击、上传中文名并读回字节、
  下载取回、截图、重启后 cookie/localStorage、停止清理）；实测 33/33。
- `e2e/routes-smoke.mjs`：在隔离 dev DSH 上以 remote 配置跑真实插件 HTTP 路由，23 条全过；健康检查兼容远端 profileDir。

## [1.12.0] — 2026-12-18

这一版来自 2026-12-18 连续测试 8 个 AI 视频站时的真实问题：浏览器被
chrome-guard 反复按掉（`anon > 1500MB`），每次重启都丢标签页/登录中间态，
而且已结束会话的标签页会一直占着内存，因为 `idleShutdownMinutes`
只有在整个共享浏览器空闲时才会触发，另一个会话还在用就永远轮不到它。

### 新增

- **按会话回收空闲标签页**：新配置 `idleTabMinutes`（默认 30，0 关闭）。当浏览器里
  有多个会话标签页时，超过 N 分钟没有工具调用的会话会被关闭并记住当前 URL；
  最常使用的标签页和正在被面板观看的标签页始终保留，下一次调用按原 URL 重开。
  关闭事件的 reason 是 `idle`，不丢 profile 登录态。
- **`webpilot_status` 暴露浏览器退出信息**：新增 `idleTabMinutes`、`restarts`
  （宿主进程启动以来被外部杀掉/崩溃的次数）和 `lastExit`（`{at, code, signal, expected}`）。
  以前 Guard 杀完浏览器，agent 只能看到一个莫名的 `about:blank`。
- **异常退出的收尾**：清理 `frames` / `refHomes` / `openTabs` / `dialogs` 等页面域
  映射，避免进程活久了累积失效引用和弹窗条目。Chrome 异常退出打 warning。

### 变更

- `closeSession(..., {keepUrl:true})` 在关闭前读一次 `location.href`（1s 超时）再记住
  URL。SPA 内部跳转不会更新会话记录里的旧的 `record.url`，此前 LRU 淘汰可能
  重开成更早的页面。

### 测试

- 单测 27 条；`backend-smoke` **182** 条：新增空闲标签页回收（保留最新/被观看、
  超时关闭、URL 恢复、不关最后一个）和 Chrome 被 SIGKILL 后的重启计数/退出
  记录恢复四类断言。

## [1.11.0] — 2026-12-14

这一版来自两轮真实无人值守任务（噜噜素材值守 12:00/18:00、每日签到 09:07）里卡住的地方。

### 新增

- **`clickText` 全文兜底**：可点元素清单里找不到时，在整份文档（含 open shadow root 与
  同源 iframe）按文字再扫一遍；命中的元素补发一个 ref，之后走的就是正常的点击路径
  （遮挡预检、滚动兜底、stale 判定、fx 效果都不变）。签到任务里「通关任务 领秒点」
  这种 `cursor:default` 的 SPA 侧栏行，以前报「没有匹配」只能靠坐标盲点。
- **坐标点击回报 `hit`**：`webpilot_click(x,y)` 在按下之前记下 `elementFromPoint` 命中的
  元素（tag + label），盲点坐标也能一眼看出点没点偏。
- **`webpilot_status` 回报 `downloadsDir`**：即梦这类站点的下载落在插件的下载目录
  （不是 `~/Downloads`），模型不用再猜、也不用翻文档。

### 变更

- **同一按钮与子节点的同文案不再判成歧义**：「下载」会同时命中 `<button>` 和它内部的
  `<span>`，点哪个都等效（事件冒泡到同一个处理函数）；现在只保留最外层，不再要求人工给编号。
- **`webpilot_eval` 的说明与拒绝文案写明无人值守场景**：定时会话里没人看得到批准框，
  第一次执行会等约 60 秒然后失败；说明里直接建议改用 snapshot/screenshot。

### 测试

- 单测 26 条不变；`backend-smoke` **171** 条：新增「按钮 + 内部 span 归并成一个目标」
  「未进清单的 div 靠全文扫描点到」「坐标点击回报命中元素」「status 回报下载目录」四条。

## [1.10.0] — 2026-12-11

### 新增

- **嵌套跨域帧**：每个 OOPIF 会话也订阅 `Target.setAutoAttach`，帧里再嵌的跨域帧会递归
  登记；box 与命中测试沿父帧链逐层换算（`frameTopOffset` / `frameHitTest`），两层深的
  控件也能读、能点、能按文字点。
- **进程内跨域帧（`data:` 等）用隔离世界索引**：这类帧没有独立 target、同源策略又不让
  读 DOM。现在用 `Page.createIsolatedWorld` 在它自己的 realm 里跑同一套引用表，
  `elementFromPoint` 命中测试和输入派发仍走父页面会话；`frames.unreadable` 基本清零，
  只剩隔离世界都建不出来的极端帧才上报。
- **下载不再覆盖同名文件**：改用 `allowAndName`（Chrome 用 guid 落盘），完成后由插件改回
  可读的建议文件名，重名自动加 ` (1)`；回执里 `filename` 是原建议名、`path` 是真实路径。

### 变更

- wheel 兜底从最多 3 步提到 6 步（每步 800px），长页面上先靠 wheel 滚到位再退 CDP。

### 测试

- 单测 26 条（新增下载文件名去重与路径逃逸两条）；
  `backend-smoke` **167** 条：新增三层站点（127.0.0.1 → 127.0.0.2 → 127.0.0.3）的嵌套
  OOPIF 索引/点击/按文字点，`data:` 帧经隔离世界索引并被点中，同名下载第二次落成
  `... (1).txt` 且内容正确。

## [1.9.0] — 2026-12-11

### 新增

- **按文字点击覆盖所有 realm**：`webpilot_click(text=…)` 现在会在主文档和每个已接管的
  跨域帧里各跑一次匹配，再把结果合并。文字唯一时直接点（ref 会路由到子帧会话）；
  多个命中时列出的候选会标注 `(帧 xxxxxxxx)`，跨帧重名也能一眼分辨。

### 变更

- `clickText` 的匹配表达式抽成 `textMatchExpr()`，主文档与子帧共用一份，避免两处漂移。

### 测试

- `backend-smoke` 161 条：新增「跨域 iframe 内的按钮能被 `clickText` 找到并点中」。
- 单测 24 条不变。

## [1.8.0] — 2026-12-11

### 新增

- **跨域 iframe（OOPIF）纳入元素清单**：每个页面 tab 开 `Target.setAutoAttach`，子帧到来
  时自动登记成独立 CDP 会话；快照会读它自己的 DOM，把元素 ref 归属记到 frameId，并把 box
  换算到顶层坐标。点击仍按顶层坐标在页面会话上派发（浏览器的 hit-test 会把事件路由进子
  帧），跨域帧里的按钮/链接现在既能读也能点。
- 快照的 `frames` 增加 `indexed`：被索引的跨域帧不再计入 `unreadable`；没有独立 target
  的帧（例如 `data:` URL）仍然明确上报为盲区。
- 渲染里跨域帧的元素行带 `(帧 xxxxxxxx)`，模型知道控件来自哪个子帧。

### 变更

- `Target.detachedFromTarget` 会清理帧登记；帧被摘掉或帧内导航后，旧 ref 报 stale。
- `installPage()` 同时给页面会话装 auto-attach（新建 tab 与接管 tab 都生效）。
- `type` 的字段读回也走子会话：跨域帧里输入后能拿到真实值，不会因为读回是 null 而误报
  「没打进去」。

### 测试

- 单测 24 条（新增跨域帧元素标记）；
  `backend-smoke` **160** 条，用 127.0.0.1 / 127.0.0.2 两个回环站造真 OOPIF：子会话登记、
  元素可读且 box 在顶层坐标、点击落在子帧并触发子帧按钮、跨域输入框读回真实值、
  无 target 的跨域帧仍上报。

## [1.7.0] — 2026-12-11

### 新增

- **滚动兜底**：站点改写 `Element.prototype.scrollIntoView`（平滑滚动、虚拟列表）时，
  页面里的滚动会变成空操作。现在动作前定位若发现元素仍不在视口内，会先用可信 wheel
  事件分几步滚过去，再退到 CDP `DOM.scrollIntoViewIfNeeded`（绕开被改写的 API），
  最后才报「点不了」。错误文案也点明是「页面自己的滚动被改写，wheel 与 CDP 兜底都没
  把它带进视口」。

### 测试

- `backend-smoke` 154 条，新增：把 `scrollIntoView` 改成空函数后，仍在首屏外的按钮
  能被兜底滚进视口并点中（改前会报「滚动之后仍然不在视口内」）。

## [1.6.0] — 2026-12-11

### 新增

- **对话框可以选择「确定」**：`webpilot_click` / `press` / `type` 新增 `acceptDialog`
  与 `dialogText`。默认仍是一律 dismiss（安全），只有显式声明的那一次、且只对 3 秒内
  的第一个弹窗生效；`prompt` 会用 `dialogText` 作答。动作回执里的 `dialogs[]` 现在带
  `accepted`，模型能分清「弹窗被取消」和「按钮没反应」——删除确认类流程终于走得通。
- **下载回执**：动作触发的下载会记下来，回执里带 `downloads: [{filename, path, state,
  url}]`，完成时给真实落盘路径与字节数；`webpilot_status` 也会列最近几条。落盘目录默认
  `<DSH_HOME>/webpilot/downloads`，可用新配置 `downloadsDir` 覆盖。
- **页面自己开的 tab 可见、可接管**：点击触发的 `window.open` / `target=_blank` 会记成
  `newTabs: [{targetId, url, title}]`；新增 `webpilot_tabs` 列出当前 tab 与这些弹窗，
  `webpilot_use_tab` 把会话切过去（旧 tab 关闭、URL 记住），之后 snapshot/click 直接作用
  在新 tab 上。OAuth 弹窗、PDF 阅读器、分享窗口不再消失在视野外。
- 新建 tab 与接管 tab 共用同一套初始化（`installPage`）：接管来的页面同样装弹窗处理、
  视口与一次性激活，不会漏掉 confirm 处理而卡住后续命令。

### 测试

- 单测 23 条（新增回执记账：对话框授权窗口、下载/新 tab 只报一次、不跨会话错报）；
  `backend-smoke` 152 条，新增默认 dismiss / 显式 accept / prompt 作答、下载完成并读到文件
  内容、`window.open` 被发现→`tabs` 列出→`use_tab` 切换→新 tab 可点，以及 `clickText`
  命中同源 iframe 里的控件。

## [1.5.0] — 2026-12-11

### 新增

- **同源 iframe 与 open shadow root 纳入同一份元素清单**。快照递归遍历同源 iframe
  （含嵌套）和打开的 shadow root，里面的按钮/输入框和主文档一样有 ref、一样能点；
  元素 `box` 统一换算到最外层文档坐标，`webpilot_look` 的编号框与面板截图对齐。
- 动作前预检改成**逐层命中测试**：shadow 内容浏览器只报宿主、iframe 内容只报
  `<iframe>`，所以每层按该层文档的 `elementFromPoint` 判定；元素先在自己的文档里滚到
  中间，再把外层 iframe 逐层滚到中间，最后派发顶层坐标的鼠标事件。
- **跨域 iframe 明说读不到**：快照返回 `frames: { readable, unreadable, crossOrigin[] }`，
  渲染时补一行「还有 N 个跨域 iframe，内容读不到（src）；用 webpilot_screenshot 或直接
  navigate 到它的 src」，不再让模型以为页面就这些。

### 变更

- 新增 `attachedToTop()`：元素所在的 frame 链必须一路挂到顶层文档；帧被摘掉的元素
  直接报 stale，不会拿着失效坐标乱点。

### 测试

- 单测 20 条（新增跨域盲区文案）；`backend-smoke` 141 条，新增 shadow / 同源 iframe /
  嵌套 iframe 的索引与点击、iframe 内元素 box 的顶层坐标、跨域 iframe 的上报。

## [1.4.0] — 2026-12-11

### 变更

- **引用改由页内弱引用表承载**（`window.__webpilotRefs`：`Map<ref, WeakRef<Element>>` +
  `WeakMap<Element, ref>`），不再往被访问页面里写 `data-webpilot-index` 属性。于是：
  站点自己的 CSS/序列化看不到编号，`cloneNode` 也不会把编号复制到复制体上，
  「一个号对应多个元素」这条歧义分支结构上不再存在。
- 元素被移出文档或被回收后，它的号只会失效（`stale ref`），绝不会转指别的元素；
  下一次快照在旧号之上续号（编号仍然只增不减）。
- **快照报告真实总数**：新增 `indexed`（拿到 ref 的个数，上限 800）与 `capped`
  （页面可交互元素超过上限）。渲染文案变成「窗口 81-160 / 已编号 800 个，页面共
  1200 个（超出部分请滚动或缩小范围再看）」，不再暗示能翻到第 801 个。

### 修复

- `includeClickables` 过滤里的空白归一化正则被模板转义写坏（源码里只有一个反斜杠，
  页面实际拿到 `s+`），会把含 `s` 的文案改写；`clickSelector` 的效果标签同病。
  两处都改成正确的双反斜杠转义。

### 测试

- 单测 19 条；`e2e/backend-smoke.mjs` 134 条断言，新增「页面 DOM 里没有被注入属性」
  「页面清掉引用表后旧号变 stale、下一次快照续号」「900 个按钮时报 total/capped」
  「按 ref 上传文件落到指定 input、编号失效时不会落到另一个 input」。

## [1.3.0] — 2026-12-11

### 新增

- **快照编号变成稳定引用（ref）**。一个号发出去就不再发给第二个元素：重新快照、
  `webpilot_look`、页面重渲染都不会把旧号挪到别的元素上；节点真的被换掉时，动作
  报 `元素 #7 已失效（stale ref）`，而不是静默点中「现在排在第 7 位」的那个。
  页面把带号节点 `cloneNode` 复制一份时，复制体改发新号，保证「一个号 ↔ 一个元素」。
- `webpilot_click` 支持双击（`clicks: 2`）：画布类应用里项目卡片、组件常常只认双击。
- **页签上限 `maxTabs`**（默认 16，`0` = 不限）。新会话要开 tab 而达到上限时，关闭
  最久未使用的那个（正在被人类观看的 tab 最后才动），记住 URL，并在该会话下次调用
  时按最后页面重开；驱逐会以 `session-closed/evicted` 事件报给面板。
- **单测**：`test/` 下 18 条 `node:test`（地址归一化、失效 ref 文案、特效框过滤、
  交接状态机、快照文本投影），`npm test` 一条命令跑完；CI 增加单测步骤。

### 变更

- **失效与歧义分开报**：编号失效 → `stale ref` 文案并提示重新快照；一个号对应多个
  元素 → ambiguous 并列出候选；0×0 的元素 → 「现在不可见」，不再误报成「滚出视口」。
- **按文字点击不再默默取第一个**：`webpilot_click(text=…)` 精确或子串命中多个元素时
  直接拒绝，并列出候选编号（`#12 <button> "保存"` 这样），模型下一次就能指对。
- `webpilot_upload` 显式传编号时，编号失效不再悄悄回落成「页面上随便一个 file input」。
- 版本号改为单一来源：`lib/index.js` 的 `VERSION` 读 `package.json`（此前手写
  `1.0.0`，与 `1.2.0` 漂移）；本版 1.3.0，README 徽章同步。

### 修复

- Chrome 被外部杀掉（崩溃、守护脚本按死）时不再泄漏私有 Xvfb：每个漏下的 display
  会永久占着 `:99`/`:100` 和约 50MB，攒够之后 `mode: auto` 找不到空 display 会静默
  退化成 headless。Chrome 退出路径统一走 `stopXvfb()`。
- `/health` 报的版本号与 `package.json` 不再可能不一致。以前两端各写一份，导致
  `e2e/routes-smoke.mjs` 里的 `GET /health {ok:true, version}` 必然失败。

### 文档

- 新增本文件；README（英/中）补充 refs 语义、`maxTabs` 与测试命令，并链接本文件；
  `e2e/README.md` 记录 `backend-smoke` 新增的 ref 断言。

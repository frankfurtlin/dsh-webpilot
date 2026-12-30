# GLOSSARY

dsh-webpilot 的领域语言：一个 DSH 宿主里的共享 Chrome，每个会话一个 tab，人在右侧栏看着并接管它。

## 术语

| 术语 | 定义 | 不要叫成 |
|---|---|---|
| 会话 tab（session tab） | 某个 DSH 会话在共享 Chrome 中的专属标签页，`webpilot_*` 工具只操作调用方会话的 tab。 | 共享 tab、页面、窗口 |
| 共享 Chrome（shared Chrome） | 整个 DSH 宿主唯一的 Chrome/Chromium 实例（远端模式下是容器里的 Chromium），所有会话共用。 | 每会话一个浏览器、浏览器池 |
| 共享 profile | 全宿主共用的 Chrome 持久配置目录，保存真实登录态；关闭 tab 或浏览器不会清理它。 | 账号、缓存目录、每会话 profile |
| 面板（panel） | 挂在 DSH Web UI 右侧栏的 WebPilot 标签页，实时展示并接管 agent 的会话 tab，也承载人工请求交互。 | 弹窗、独立页面、控制台 |
| 宿主半（host half） | 由 DSH 宿主加载的 Node 侧：驱动 Chrome、注册工具，并提供 `/api/dsh-webpilot/*` 与 `/stream`。 | 后端服务、server |
| 客户端半（client half） | 在 DSH Web UI 中运行、由宿主提供的浏览器侧脚本（`lib/client.js`），负责面板与特效渲染、回传输入，不做权限判断。 | 浏览器半、前端应用、网页客户端 |
| 认证闸（auth gate） | 面板 HTTP 路由与 `/stream` 复用的 DSH `connection` 校验，未通过一律拒绝（fail-closed；401/403 或鉴权服务给出的 503）。 | 登录、token 校验、人工闸 |
| 人工闸（eval gate） | `webpilot_eval` 首次执行前必须由人在面板批准的机制，默认每会话一次且仅存于内存。 | 认证闸、权限系统、审批服务 |
| 元素编号（ref） | 页面内稳定元素引用：身份而非位置，失效只报 stale，每页最多 800 个。 | 选择器、index、数组下标 |
| 特效（fx） | 宿主在动作执行前发给面板的纯展示事件，只画在面板自己的 canvas/DOM，绝不进入被访问页面。 | 页面注入、动画脚本 |
| 前台 tab（watched tab） | 由 `ScreencastHub` 选中的唯一一个会话 tab，其画面经 WebSocket 推流给面板，其余面板轮询抓帧。 | 活动页、主 tab、共享 tab |
| 远端模式（remote mode） | 把 Chromium 进程与 profile/downloads/uploads 放到另一台 Linux 主机的 Docker 容器，CDP 仍由宿主经 SSH 隧道直连。 | 远程桌面、云端浏览器 |
| 动作回执（action receipt） | 一次 click/type/navigate 的返回：结果本身（changed/navigated/dialogs/downloads/newTabs）加上可选的 compact `state`（新增/变化/移除元素与正文行，或首屏摘要）。 | 操作日志、页面快照、状态全量 |
| 快照 diff | `webpilot_snapshot(mode:"diff")` 相对本会话上一个 tracked 快照的比较；按稳定 ref 比元素，按行比正文，完整 inventory 只在宿主保存。 | 增量截图、DOM patch |
| 租约（profile lease） | 同一 profile/远端容器只允许一个 owner 的锁：本地 `profile.lock` 记 pid/host/token，远端 `browser.lock` 记 token 并每分钟心跳。 | 登录凭证、per-session 锁、Chrome SingletonLock |
| attach 模式 | `attachPort` 指向一个已存在、监听环回 CDP 的 Chrome；插件只连接与操作，不启动、不关闭浏览器。 | 远程桌面、remote 模式、extension 注入 |
| 诊断包（diagnostics） | `webpilot_diagnostics` 返回的 console/exception、网络 response/失败与轻量性能快照；默认脱敏，不采 headers/body/cookie。 | trace 文件、HAR、性能报告 |
| 值守预热 | `warmupTimes` 在宿主本地时间触发 `ensureBrowser()`，让定时任务的首个动作不必冷启动；空闲回收仍适用。 | 常驻保活、定时任务 |

## 维护规则

- 代码、文档、提交、对话用同一个词；出现新术语当场补。
- 定义变了就改这里，不留两套说法。
- 只收本项目特有的词；通用词不收。

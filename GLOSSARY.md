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

## 维护规则

- 代码、文档、提交、对话用同一个词；出现新术语当场补。
- 定义变了就改这里，不留两套说法。
- 只收本项目特有的词；通用词不收。

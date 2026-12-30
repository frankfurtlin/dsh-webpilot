# AGENTS.md

dsh-webpilot 是 DSH 的浏览器插件：宿主半驱动一只共享 Chrome（或 SSH 远端容器里的 Chromium），每个 DSH 会话一个 tab；agent 用 `webpilot_*` 工具操作，人在 Web UI 右侧栏面板实时查看、接管。安全敏感、长期维护；动手前先读下方的产品/设计/安全/验证文档。

## 布局

- `lib/index.js` — Cordis 插件入口：`DEFAULT_CONFIG`、工具注册、路由/WS 挂载、manager/human/hub 装配、生命周期。
- `lib/browser.js` — `BrowserManager`：Chrome/Xvfb/远端启动、每会话 tab、CDP 动作、稳定 ref、frame 遍历、上传/下载、白名单、登录态探测；`lib/upload-policy.js` 是上传路径允许根/敏感路径策略。
- `lib/tools.js` — `webpilot_*` 工具、批量/诊断与 eval 人工闸；`lib/policy.js` 解析会话/预设级工具策略覆盖；`lib/define-tool.js` 是本地 schema shim（不 import DSH 内部包）。
- `lib/routes.js` + `lib/ws.js` + `lib/screencast.js` — HTTP `/api/dsh-webpilot/*`、`/stream` WS、DSH 认证闸、推流与输入回放。
- `lib/human.js` — `ask_human` 等待/完成；`lib/fx.js` — 特效事件词汇/节奏；`lib/lazy.js` — `browser-use` skill 门控工具发布；`lib/telemetry.js` — 每工具耗时/字符/错误与审批统计；`lib/lease.js` — 本地 profile 租约；`lib/warmup.js` — 值守预热时间计算。
- `lib/client.js` — Web UI 面板与特效渲染：无构建步骤、由宿主加载的浏览器脚本；不要当 Node 模块或打包入口改。
- `lib/remote.js` + `remote/` — SSH ControlMaster + Docker Chromium 运行时、镜像与入口点。
- `skills/browser-use/` — 浏览器任务路由技能（安装脚本链到 `$DSH_HOME/skills/browser-use`）；长工具教程写这里，不进每个工具 description。
- `test/` — `node:test` 纯逻辑单测；`e2e/` — 真 Chrome/真 GUI 验收（零依赖 raw CDP）；`dev/harness.html` — 客户端特效独立演示。
- `docs/` — `INTERFACE.md`（协议/视觉内部契约）、`HANDOFF.md`（改动与踩坑日志）、`RESEARCH.md`、`UPSTREAM-README.zh.md`；`scripts/` — 安装/卸载。

## 命令

```bash
# 单测：当前 89 项，无 Chrome/DSH；CI 也跑这个
npm test

# 语法检查（CI 同款，无浏览器）
for f in lib/*.js scripts/postinstall-gui.mjs; do node --check "$f"; done
for f in e2e/*.mjs e2e/lib/*.mjs; do node --check "$f"; done

# 真实验收：需隔离 dev 实例在 127.0.0.1:3090（见 e2e/README.md）；绝不碰线上 :3080
TZ=Asia/Shanghai node e2e/run-all.mjs
TZ=Asia/Shanghai node e2e/run-all.mjs --no-backend --no-gui
TZ=Asia/Shanghai node e2e/backend-smoke.mjs    # 只需真 Chrome，不需要 DSH；WEBPILOT_CHROME 可覆盖
TZ=Asia/Shanghai node e2e/remote-smoke.mjs     # 需 WEBPILOT_REMOTE_*、SSH、Docker、远端镜像
```

无运行时 npm 依赖，不需要 `npm install`；安装/卸载用 `scripts/install.sh` / `uninstall.sh`（需 root、脱离 agent 进程树执行）。CI 只做语法检查与 `npm test`，e2e 不进 CI（`.github/workflows/ci.yml`）。

## 硬规则（不变量与坑）

- 认证闸不可绕过：面板 HTTP 与 `/stream` 都必须走 DSH `connection` 的同代校验（DSH ≤0.3 `requestRejection`；0.4+ `isTrustedRequest` + `connection:authentication.authenticate`），失败 fail-closed 401/403；不另开端口、不造第二套 token。改路由/WS 必跑 `test/routes-auth.test.mjs` 与 `e2e/routes-smoke.mjs`。
- 工具只作用于调用会话自己的 tab：会话 id 取自 `exec.agent.id`（`lib/tools.js` 的 `sessionOf`）；无会话调用必须报错，不能回落到共享 tab。新工具保持 `webpilot_` 前缀。
- 共享 profile 是产品也是最大资产：所有会话共享登录态；profile、下载、上传、远端日志、安装日志里的 token/cookie 不得进仓库或文档。关闭 tab/浏览器不清理 profile（除非显式 purge）。同一 profile/容器只允许一个实例；本地/远端租约（`profileLock`，默认开）拒绝并发并在死锁/过期后自清理。
- 安全边界现状（涉及就同步 `docs/security/threat-model.md` 与 `SECURITY.md`）：`webpilot_eval` 默认按会话人工批准（`evalPolicy: ask`），审批只记内存；`allowedHosts` 只在 `webpilot_navigate`/`newTab` 与其后一次落地检查生效，不是全局出网策略；`webpilot_upload` 只读 `uploadRoots`（默认 `~/workspace`、`~/Downloads`、下载目录）内且 realpath 未逃逸的非敏感文件，敏感路径即使显式放宽目录也拒绝；上传无大小上限（待产品决策）。CDP 环回监听、启动参数不得加 `--remote-allow-origins=*`。不要声称比这更强的保证。
- 工具输出与诊断：`snapshot` 默认不含 href，inventory 只留宿主；`webpilot_diagnostics` 不采集 headers/body/cookie，URL 默认去 query、凭据文本打码。`webpilot_batch` 只允许 click/type/press/scroll/wait/drag，不得加入 eval/navigate/upload。动作回执的 compact `state` 可被 `actionReceipts: off` 或会话/预设覆盖关闭。
- 运行模式：`remote`、`attachPort` 互斥；attach 只连接环回 CDP、停止时只 detach，不关闭用户浏览器、不删它的 profile。`warmupTimes` 只预热共享浏览器，空闲回收仍生效。
- 宿主端是唯一权威：地址归一化只在 `lib/browser.js` 的 `normalizeAddress`；客户端不做第二套校验、不乐观显示；`lib/screencast.js` 的 WS 只接受白名单消息（focus/blur/play/input/nav/open/close/human-*），不要加任意 eval/脚本通道。特效只画在面板 canvas/DOM，绝不注入被访问页面。
- 依赖策略：不新增运行时 npm 依赖、不引入 Playwright；CDP（`lib/cdp.js`）与 WebSocket（`lib/ws.js`）是手写的。`@deepseek-ai/dsh-tools` 等宿主内部包从 link 插件解析不到，工具 schema 用 `lib/define-tool.js`。
- e2e 环境：只允许隔离 dev 实例（`:3090`，`DSH_HOME` 指到 `.dsh-dev`）；不要重启/写入线上 DSH 或 `~/.dsh`；`TZ=Asia/Shanghai` 必需（本机 `Asia/Beijing` 不是 IANA 时区）；不要用 `pkill -f "port 3090"` 重启（会匹配并杀死发起命令的 shell）。host 改动需重启 DSH，client 改动刷新 Web UI（按 HANDOFF 记录，待复核）。

## 先读

- 术语：GLOSSARY.md
- 产品范围与取舍：docs/PRODUCT.md
- 架构、模块边界与不变量：docs/DESIGN.md
- 安全策略与威胁模型：SECURITY.md、docs/security/threat-model.md
- 验证与证据：docs/verify.md
- 协议/坐标/视觉契约：docs/INTERFACE.md；历史改动与坑：docs/HANDOFF.md；e2e 说明：e2e/README.md
- 上游基线：`docs/UPSTREAM-README.zh.md`、`LICENSE`（vendored fork of `imroc/dsh-embedded-browser` v0.3.0）

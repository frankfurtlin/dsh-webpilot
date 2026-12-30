# Verify

## 一键命令 / 脚本

本仓库没有单一根 verify 脚本；按改动范围使用现有入口（均在仓库根执行）：

```bash
# 纯逻辑单测：无 Chrome、无 DSH；CI 同款
npm test

# 语法校验：CI 同款（分两段）
for f in lib/*.js scripts/postinstall-gui.mjs; do node --check "$f"; done
for f in e2e/*.mjs e2e/lib/*.mjs; do node --check "$f"; done

# 真 Chrome + 真 DSH 的隔离验收（先起 dev 实例，见下）
TZ=Asia/Shanghai node e2e/run-all.mjs
```

`run-all.mjs` 依次跑 `backend-smoke`、`routes-smoke`、`auto-reveal`、`address-bar`、`gui-verify`；也可单跑：

```bash
TZ=Asia/Shanghai node e2e/backend-smoke.mjs       # 只需真 Chrome，不需要 DSH；WEBPILOT_CHROME 可覆盖
TZ=Asia/Shanghai node e2e/remote-smoke.mjs        # 需 WEBPILOT_REMOTE_*、SSH、Docker、远端镜像
TZ=Asia/Shanghai node e2e/routes-smoke.mjs        # 可加 --no-browser
TZ=Asia/Shanghai node e2e/auto-reveal.mjs
TZ=Asia/Shanghai node e2e/address-bar.mjs
TZ=Asia/Shanghai node e2e/gui-verify.mjs          # 可加 --no-agent（模型凭证不可用时）
TZ=Asia/Shanghai node e2e/run-all.mjs --no-backend --no-gui   # 跳过慢步骤；另有 --no-routes/--no-auto/--no-address/--keep-open
```

## 前置环境

- Node.js `>=22.19`（有全局 `WebSocket`）；仓库无运行时 npm 依赖，不需要 `npm install`；单测用 Node 内置 `node:test`，e2e 用 `e2e/lib/cdp.mjs` 手写 CDP 客户端。
- 本地 Chrome/Chromium 可执行文件；`backend-smoke.mjs` 默认从 Playwright 缓存取，可用 `WEBPILOT_CHROME=/path/to/chrome` 覆盖；无需 X server。
- dev 实例（仅 e2e）：独立 profile 在 `~/workspace/.dsh-dev`（`DSH_HOME=~/workspace/.dsh-dev`），监听 `http://127.0.0.1:3090`，launch token 在其 `dev.log`；启动方式见 `e2e/README.md`：
  ```bash
  cd ~/workspace/.dsh-dev && TZ=Asia/Shanghai DSH_HOME=~/workspace/.dsh-dev \
    dsh --profile dev --port 3090 --no-open > ~/workspace/.dsh-dev/dev.log 2>&1 &
  ```
  **绝不使用线上 `:3080` 或 `~/.dsh`**。`gui-verify` 的 agent 步需要 dev profile 配好模型凭证；没有时用 `--no-agent`，并把该步记为未验证。
- 时区：本机 `/etc/localtime` 指向非 IANA 的 `Asia/Beijing`，不设 `TZ` 时 Node/Chrome 报无效时区、GUI 拒绝发送；统一 `TZ=Asia/Shanghai`。`routes-smoke`/`auto-reveal`/`address-bar`/`gui-verify`/`run-all` 会默认设 `TZ`，`backend-smoke` 与 `remote-smoke` 及手工启动 dev 实例需显式带上。
- 远端 e2e：`WEBPILOT_REMOTE_HOST` 必填，可选 `WEBPILOT_REMOTE_PORT/USER/BASE/CONTAINER/CDP_PORT/IMAGE/PROXY`；需要 SSH 密钥登录、目标机 Docker、由 `remote/Dockerfile` 构建的镜像；用独立的 base/container/cdpPort 避免撞线上。
- 证据目录：`e2e/shots/<step>-<stamp>/`（`summary.json` + PNG），可用 `E2E_SHOTS` 改根目录；默认被 `.gitignore` 忽略。

## 自动化检查

- 基线：`npm test` 当前 89 项全过（2026-12-30 实跑），`node --check` 全过；当前无 lint/typecheck 配置（CI 只做语法检查 + 单测）。只把新增失败算回归；静音、跳过或改断言变绿都不算通过。
- `test/` 覆盖纯逻辑：地址归一化、stale ref 文案、空闲 tab 挑选、特效框/遮挡、human 状态机、下载/新 tab 回执与路径、远端配置/argv（含不得带 `--remote-allow-origins`）、路由鉴权双代、工具渲染、策略覆盖、遥测、租约、warmup、diff 算法、诊断脱敏、上传路径允许根/敏感路径/软链逃逸/校验前不启动浏览器、动作回执/批量/审批快速失败、工具 schema 预算等（`node:test`）。
- `e2e/` 不进 CI（需要真 Chrome / DSH）：`backend-smoke` 覆盖真实 Chrome 的导航、动作、稳定 ref、iframe/shadow/OOPIF、上传下载、对话框/新 tab、`ask_human` 等；`remote-smoke` 在远端 SSH+Docker Chromium 上覆盖导航精简回执、诊断脱敏、链接/diff、动作回执、batch、eval 快速失败、截图选项、stale 自愈、租约冲突、attach 模式、重启/profile 权限等；`routes-smoke` 鉴权/路由/生命周期；`auto-reveal` 首用自动展开；`address-bar` 地址栏；`gui-verify` 真实 agent 回合。按改动范围至少跑对应单步；改 host/auth/ref/remote 跑 `npm test` + `backend-smoke`（远端再跑 `remote-smoke`）；改 UI/路由跑相关 e2e。
- 本轮（2026-12-30）：`npm test` **89/89**（含上传白名单、审批 deny 优先/grace 超时）；`remote-smoke` 在 tencentOS（`10.1.12.12:2222`）**72/72**；`backend-smoke` 经 `/root/scripts/browser/remote-browser-run.sh` 在 tencentOS 容器真 Chromium 上 **182/182**。按本机约定不在 DSH 主机启动 Chromium，GUI 未在本机重跑；接触面为 host-only 改动（client 未改），面板对新增 `status.attached`/`/health.telemetry` 字段的兼容仍未做真机 GUI 验证。
- 验收中修掉的两条：精简后的 `navigate` 不再调用 `status()`，因而没有写回 `record.url`/`lastUrls`，异常退出后重开会回 about:blank（本轮回归，已在 `navigate` 内记录落地 URL）；`read effect boxes include element regions` 依赖 example.com 当前布局（唯一链接在 1280×800 视口里 y=804，刚好出屏；HEAD 基线同样失败），测试改为在页面内注入固定屏内按钮。
- CI 配置见 `.github/workflows/ci.yml`：`node --check`（lib、postinstall、e2e）与 `npm test`。

## 浏览器 / 真机步骤（UI 改动）

1. 起隔离 dev 实例（3090）；不要用线上 3080。
2. 跑 `TZ=Asia/Shanghai node e2e/gui-verify.mjs`（可用 `--no-agent`）。它会启动真实 GUI，断言面板出现、画面 canvas 非空、HUD 有 NAV/READ、fx 有像素、`health`/`state` 200、无 console error；证据在 `e2e/shots/run-<stamp>/summary.json` 与 PNG。
3. 同一轮或单跑 `auto-reveal.mjs`（全新 Chrome profile：`POST /open` 后右侧栏自动展开、手动收起不重开）与 `address-bar.mjs`（地址栏可编辑、裸域名补 https、裸词拒绝）。
4. 需要人机接管时手工验证：agent 调 `webpilot_ask_human` → 右栏出现接管横幅/实时画面 → 人操作 → 点完成 → 工具返回并带 `loginState`；截图/记录结果。此流程不在自动化 e2e 中。
5. 客户端纯特效回归：`dev/harness.html` 加载真实 `lib/client.js`、用合成 fx 事件验证渲染层（`window.__harness`/`window.WebPilotFx`）。仓库没有现成 runner 脚本；按 `dev/VERIFY.md` 的方式用 CDP 截图，已有基线图在 `dev/screenshots/`。它只证明视觉层，不证明侧栏 slot 集成。
6. 生效方式：host 改动需重启 DSH；client 改动刷新 Web UI（按 HANDOFF 记录，未在本次复核）。验证中不要随意重启线上服务。

## 需要保存的证据

- 命令输出与退出码（失败断言名）；`npm test` 的 `pass/fail` 汇总。
- e2e 产物：GUI 各步的 `e2e/shots/<step>-<stamp>/summary.json` + PNG；`run-all` 的 `e2e/shots/run-all-<stamp>/summary.json`（含每步状态/ok 数/产物路径）。`backend-smoke` 只在 stdout 打印 ok/FAIL，不落 summary，需保留命令输出。
- `dev/screenshots/*.png` 用于客户端特效基线。
- 如涉及安装/卸载：`scripts/install.log`、`scripts/install-result.json`、`scripts/postinstall-gui.json/png`。**不要保存或提交** launch token、cookie、密码、profile 内容或含密钥的页面截图。
- 交付报告写清：改动文件、实际执行命令与结果、未验证项、评审覆盖范围。

## 无法自动验证时的替代检查

- 没有 Chrome：只能跑 `npm test` + `node --check`，并明确写"浏览器行为未验证"；不要用静态阅读冒充真机。
- 没有 dev 实例：可跑 `backend-smoke`（需 Chrome）；`routes-smoke`/`auto-reveal`/`address-bar`/`gui-verify` 记为未验证；不要临时去碰线上 3080。
- 没有模型凭证：`gui-verify --no-agent`，agent 回合记为未验证，不要伪造结论。
- 没有远端主机/镜像：`remote-smoke` 记为未验证，只跑 `test/remote.test.mjs` 的纯逻辑；不要声称远端路径已通。
- 无可跑 GUI 环境：`dev/harness.html` 的截图只能证明视觉层；侧栏 slot 集成、自动浮现、真实输入回传仍未验证。
- `e2e/README.md` 明列未覆盖：人工接管流程、移动/窄屏视口、真实远端延迟；这些只能手工检查或显式标注未验证。

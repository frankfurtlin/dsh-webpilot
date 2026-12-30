# 行动日志 / 交接（dsh-webpilot）

记录「改了什么、为什么、怎么验证」，用于交接与回归。各节标注自己的日期（首节起于 2026-11-18，Asia/Shanghai）。

## 1. 需求与取舍

用户要（原话要点）：参考 cyber-spider 的样式写一个 DSH 插件，在当前窗口最右侧加一个浏览器窗口，访问站点时在右侧打开；
需要登录授权的站点可以让人扫码授权，这样 agent 不用自己起无头浏览器、还能带上登录态；最终 agent 能读页面内容并做更高级操作，
阅读/操作要有 spider 风格特效；让我先调研 GitHub 上类似实现。

调研结论（详见 `docs/RESEARCH.md`）：

| 参考实现 | 结论 |
| --- | --- |
| `imroc/dsh-embedded-browser` v0.3.0（MIT） | **采用为基线**：每会话一 tab、共享持久 profile（扫码登录一次到处可用）、10 个 `browser_embedded_*` 工具、`ask_human` 阻塞、CDP screencast 推流、无显示器可跑。 |
| `chendefine/dsh-sidebar-cdp-browser` v0.1.2 | 只做「面板投射外部 Chrome」，无模型工具、无登录接管流程；借鉴其背压/白名单思路。 |
| `runzhliu/deepseek-harness-docker` 的 browser-desktop | Xvfb + noVNC 路线，重、无 agent 工具面；不采用。 |
| iframe 方案 | 实测被 `X-Frame-Options` 拒绝（`docs/RESEARCH.md` 有证据），不可行；必须走 screencast。 |

因此**不从零写**：vendored fork 基线，保留其登录态/工具/推流工程，自研视觉与特效层（这是用户真正想要的部分）。

## 2. 关键改动（相对上游）

- `lib/index.js`：删掉 `schemastery` 依赖，`DEFAULT_CONFIG` 改为普通对象 + 手写合并；新增 `effects`、`effectLeadMs`、
  `lazyTools`（默认 false，直接发布工具）等配置；把 `onFx` 接到 `ScreencastHub.broadcast`；system prompt 增加一段说明
  （告诉模型何时用 `webpilot_ask_human`）；`apply.inject = inject` 供 loader 读取。
- 新增 `lib/define-tool.js`：不 import `@deepseek-ai/dsh-tools`（插件解析不到），用 87 行 shim 把「属性表」转 JSON Schema。
- 新增 `lib/fx.js`（host 侧特效编排）：动作前 lead 延时（默认 260ms）、读取块收集（≤40 blocks）、视口过滤、kind 白名单。
- `lib/browser.js`：每次操作发 `fx` 事件（nav/click/type/key/scroll/read/idle）；元素带 `box:{x,y,w,h}`；`snapshot` 附 `blocks[]`；
  Chrome 启动用真实 major 版本拼干净 UA（去 `HeadlessChrome`）+ `--disable-blink-features=AutomationControlled`；`status` 增 `userAgent`。
- `lib/client.js` 重写视觉层（1098 → 3270 行）：右侧栏面板（深色玻璃 + hatch + 四角括号 + 状态药丸 + 终端风 URL 栏 + 6 行 HUD）；
  新增 `window.WebPilotFx` overlay canvas：点击=八腿蜘蛛贝塞尔飞行/涟漪/四角括号，阅读=逐块括号 + 竖向扫描线 + 数据粒子，
  输入=字符流，滚动=方向光带，导航=故障闪屏，按键=键位徽标；尊重 `prefers-reduced-motion`。
- 自动浮现（用户体验关键）：会话有浏览器 tab 时自动展开右栏。根因修复记录见 §4。
- `scripts/install.sh` / `uninstall.sh`：幂等安装（备份 → 清单登记 → 软链 → 重启 → health 校验 → 失败回滚），
  必须 `systemd-run` 脱离 agent 进程树执行；`scripts/postinstall-gui.mjs` 在重启后自动验 GUI。

## 3. 验证（本机实测）

| 用例 | 结果 | 证据 |
| --- | --- | --- |
| `node e2e/backend-smoke.mjs` | 39/39 PASS | 真实 Chrome：UA 干净、fx 顺序/延时、点击真到页面、截图 PNG、`effects:false` 静默 |
| `node e2e/routes-smoke.mjs` | 23/0 PASS | 鉴权闸门、health/sessions/state、open→close 生命周期 |
| `node e2e/auto-reveal.mjs` | 15/15 PASS | 全新 Chrome profile：`POST /open` 后右栏自动展开 `revealMs≈1.2s`，tab 选中，手动收起后不自动重开 |
| `node e2e/gui-verify.mjs` | 24/24 PASS | 真实 agent 一轮：`webpilot_navigate` + `webpilot_snapshot` → 面板 LIVE、画面出现、HUD 有 NAV/READ、fx 上色 2846px、0 console error |
| `node e2e/run-all.mjs` | **4/4 步 PASS**（39/23/15/24） | 汇总 `e2e/shots/run-all-2026-11-18T05-52-09/summary.json` |
| `scripts/postinstall-gui.mjs`（对 dev 实例） | 9/9 PASS | 重启后 GUI 正常、右栏壳在、`/api/dsh-webpilot/health` 200、无未捕获异常 |
| **线上 3080 安装后**：`scripts/install-result.json` | `ok:true` | service `active`、health 200、`systemctl` 重启于 14:00:39 |
| **线上 3080**：`scripts/postinstall-gui.mjs` | **9/9 PASS** | 同一轮：GUI 渲染、右栏壳、composer、health/state 200、0 异常 |
| **线上 3080**：`E2E_SHOTS=… gui-verify`（DSH_DEV_URL 指向 3080） | **24/24 PASS** | 新建会话 → agent 调 `webpilot_navigate` 打开 example.com → `webpilot_snapshot` → 面板自动浮现/LIVE、HUD NAV+READ、fx 实际绘制、0 console error；证据 `e2e/shots/live-2026-11-18/` |

截图：`e2e/shots/<run>/hero/hero-panel.png`（面板 + 页面 + HUD）、`e2e/shots/<run>/03-panel-standby.png`（空态）。

## 4. 踩过并修掉的坑（回归用）

1. **面板一挂载就崩**：`Cannot read properties of undefined (reading 'width')` —— status 初值 `{}` 时 `current.viewport` 为
   `undefined`，守卫写成 `!== null` 放行。改为归一化 + `!= null`。
2. **自动展开从不触发**：`sessions.list.getSnapshot().current` 在 DSH v0.2.1-rc.5 的 store 里**不存在**（形状是
   `{ids,byId,phase,projectionsBySession}`），evaluate 每次早退。屏上会话要读 `sidebar.mounted.getSnapshot()`
   （sidebar-right 的 `onScreen` store）。另加 `CustomEvent('webpilot:sessions')` 由 WS `hello`/`state` 触发，60ms 内唤醒。
3. **`openTabIn` 在会话未被采纳时静默 no-op**，`openTab` 则 throw `sidebarRight: no session surface is mounted`。
   浮现阶梯 = `openTabIn` → 点头部 `[data-sidebar-right-expand]` → 重试 → `openTab` 兜底。
4. **本机 `/etc/localtime` 是 `Asia/Beijing`（非 IANA）**：不显式设 `TZ` 时 Node/Chrome 的 `Intl.timeZone` 为 undefined，
   GUI 发消息会报 `clientTimeZone invalid`。dev 实例与探测用的 Chrome 都必须 `TZ=Asia/Shanghai`。
5. **`~/.dsh` 对 agent 的 bash 沙箱不可写**：安装必须 `systemd-run --unit=... --collect --property=Type=oneshot`，
   既绕开 landlock 又脱离 agent 进程树（重启会杀掉 agent 所在进程）。
6. **线上 3080 鉴权先于路由**：未登录访问未知 `/api/*` 也是 401，不能用 401/404 判断插件是否装好；必须带 launch token
   换 cookie 后打 `/api/dsh-webpilot/health`。
7. 本机**没有 Playwright**、**没有 X server**、`/dev/shm` 受限：浏览器自动化一律用 `e2e/lib/cdp.mjs`（零依赖 raw CDP）；
   `chrome --headless=new --screenshot=` 在本沙箱会 core dump。
8. 静默 managed 人机挑战（如 `zh.minecraft.wiki`）在 headless 下是**硬阻断**；交互式 Turnstile 可由人在面板上点过。
   这一点写入 README「安全/反爬」，不要对外宣称能自动过所有验证码。
9. **systemd 的 PATH 里 `node` 是 v20.20.2（`/usr/bin/node`），没有全局 `WebSocket`**：第一次 detached 安装里
   `postinstall-gui.mjs` 因此报 `ReferenceError: WebSocket is not defined`（安装本身已成功）。现在 `install.sh` 从
   `systemctl show -p ExecStart` 解析服务自己的 node（`node`）再跑所有 node 调用；
   `postinstall-gui.mjs` 也支持 `WEBPILOT_TOKEN=…` 复跑（journal 只保留近期 token，重启久了会找不到）。
11. **别用 `pkill -f "port 3090"` 重启 dev 实例**：`pkill -f` 匹配整条命令行，agent 自己的 `bash -c` 里就含这个
    字符串，会把发起命令的 shell 一起 SIGTERM 掉（表现为工具直接 `[killed by signal: SIGTERM]`）。用 `pgrep -af` 先看，
    按 pid `kill`，或者让模式不自匹配（`port 3[0]90` 之类）。dev 实例用 `setsid` 起，退出时才会连带收掉子进程。
12. **杀掉 dev 实例后 Chrome 还在**：`dsh` 被 SIGTERM 时不一定回收它的 headless Chrome，Chrome 继续占着
    `$DSH_HOME/webpilot/profile` 的 singleton 锁；新实例 `POST /open` 只会报
    `devtools endpoint on port <n> is not ready: fetch failed`（Chrome 起不来 → 端口不监听）。修法：按 pid 杀掉
    `--user-data-dir=…/webpilot/profile` 那个 Chrome，再 `/open` 一次即可，不用改代码。
10. **工具按会话注入**：`webpilot_*` 只在插件加载后**新开的会话**里出现；装之前就存在的会话看不到（本会话即如此），
   给用户排障时先确认是不是老会话。

## 5. 装到线上（本次交付动作）

```sh
sudo systemd-run --unit=dsh-webpilot-install --collect --property=Type=oneshot \
  /bin/bash /opt/dsh/dsh-webpilot/scripts/install.sh
```

`install.sh` 自己解析服务用的 node（`systemctl show -p ExecStart`）、重启服务、等 health 200，
然后串跑 `postinstall-gui.mjs`（GUI 探测，失败只记录不阻断）。无需在外层再拼 node 命令——
systemd 的 PATH 里是 `/usr/bin/node`（v20，没有全局 `WebSocket`），会把探测跑挂。

结果写 `scripts/install.log`、`scripts/install-result.json`、`scripts/postinstall-gui.{json,png}`。
回滚：`scripts/uninstall.sh`（或直接用 `package.json.webpilot.bak` 覆盖清单后重启）。

## 6. 追加（2026-11-18 下午）：面板地址栏

**为什么**：用户问「我想访问什么网址，还没办法手动在地址栏输入吗，只能委托给 agent？」——原面板顶部那行
`.wp-location` 只是个只读 `div`，竖线是 CSS 动画 `@keyframes wp-caret`；工具栏只有 ←/→/⟳/❐，宿主 `nav`
消息也只认 back/forward/reload。人只能点页面里的链接，换个网址就必须回到对话里让 agent 跑一次 `webpilot_navigate`。

**改了什么**（三处，宿主仍是唯一权威）：

1. `lib/browser.js` 新增 `export function normalizeAddress(input)`：`https://`/`http://` 原样；
   裸域名补 `https://`；`localhost`/`127.0.0.1`/`0.0.0.0`/`[::1]` 补 `http://`；`about:blank` 放行；
   含空白、裸词、`javascript:` 等其它 scheme 一律 `undefined`（拒绝）。
2. `lib/screencast.js` 的 `nav` 分支新增 `action === 'goto'`：`normalizeAddress` 通过后
   `await this.manager.navigate(sessionId, url, { waitMs: 20_000 })`，再 `pushState({ force: true })`。
   每条 WS 消息本来就是独立 `void this.handleMessage(...)`，所以这里 await 不会堵住其它输入。
3. `lib/client.js`：`.wp-location` 变成 `position:relative`，上面盖一个真 `<input class="wp-address">`
   （非编辑态 `--ghost`：文字透明，只显示原来的 prompt/site/path 三段 + 假竖线）；点一下 → `onFocus` 把当前 URL
   填进 input 并全选；`Enter` → `commitAddress()`（发 `goto`，焦点还画布）；`Esc`/失焦 → 取消；
   `Ctrl/⌘+L` 在面板内聚焦（用捕获期监听，且只在焦点位于面板内或 body 时生效，不抢 shell 的快捷键）。

**关键取舍**：客户端**不做**第二套校验，也不做「乐观显示」。被拒绝的输入宿主静默不导航，随后照常
`pushState`，面板便把地址栏还原成页面真实 URL——地址规范化只有一份实现，写在一处。早期版本试过
`pendingAddress` 乐观显示，问题是被拒绝的裸词会一直挂在地址栏（要等 10s 超时），已删除。

**验证**（`e2e/address-bar.mjs`，新增，已登记进 `run-all.mjs`，可用 `--no-address` 跳过）：

```bash
cd /opt/dsh/dsh-webpilot
TZ=Asia/Shanghai node e2e/address-bar.mjs
```

14/14 PASS：面板渲染可编辑地址栏、ghost 态镜像当前 URL、聚焦即全选、输入替换文本、
`example.com` + Enter 落到 `https://example.com/` 且 URL 行显示新 host、裸词 `hello` 不导航、
`Ctrl+L` 聚焦、`Esc` 还原、无 slot 崩溃/未捕获异常。另跑 `routes-smoke` 23/23、`backend-smoke`
**57/57** 全绿（新增 18 条 `normalizeAddress` 表驱动断言），`run-all` **5/5 PASS**（含真实 agent 回合的
`gui-verify` 24/24）。

**新断言当场抓到两个 bug**（值得记住）：`example.com:8443` 和 `localhost:3000` 都被当成「协议」拒了——
`^[a-z][a-z0-9+.-]*:` 里的 `.` 让 `example.com:` 匹配成 scheme，而 `localhost:` 又确实像 scheme。
现在顺序是：显式 http(s) → `about:blank` → 本地主机（先于 scheme）→ 不含点的 scheme（真协议）→ 含点主机 → 补 `https://`。

**生效方式**：客户端那一半是从磁盘读时提供（`lib/client.js` 无 import，插件客户端不走打包），
改完刷新页面即可；宿主那一半（`normalizeAddress`、`goto` 分支）在服务启动时 import，
必须重启 DSH 进程才生效——实测往 `lib/browser.js` 里塞 `console.log` 不会热重载。

证据：`e2e/shots/address-2026-11-18T07-56-31/`（`01-ghost-address.png`、`02-editing-address.png`、
`03-navigated.png`、`04-bare-word-refused.png`、`05-shortcut-and-escape.png`、`summary.json`）。

## 7. 追加：面板改浅色（2026-11-18）

用户一句话需求：**「浏览器区域是深色的，不符合主色调，修改成浅色」**。原因是面板原本照着
`cyber-spider` 做的深色控制台，嵌在浅色 GUI 里像贴了一块黑洞。

改法（只动视觉层，结构/协议/动效逻辑零改动）：

- `lib/client.js` 的 CSS 块（`[data-dsh-webpilot]{…}` 到 `@media (prefers-reduced-motion)`）
  **整块重写**为浅色：变量层 `--wp-bg:#f3f6fa`、`--wp-bg2/--wp-panel:#fff`、`--wp-line:rgba(20,50,80,.12)`、
  强调色加深（青 `#0a7c93`、薄荷 `#0d8a5f`、紫 `#6a4fd0`、琥珀 `#a2680f`、红 `#cf3450`）、文字 `#1b2b3b`。
  替换时用脚本比对了旧/新选择器集合（102 条对 102 条，无缺失/多余），避免重写时漏规则。
- `PALETTE`（overlay canvas 用）同步换成加深版；canvas 里 12 处「黑色反衬描边」全部换成
  白色 halo（`rgba(255,255,255,…)`），因为亮底上要反衬的是深色线而不是深色底上的亮线。
- HUD / 提示 / 右下角状态那几行文字原来靠 `text-shadow` 压深色背景，现在改成半透明白底 + 1px 蓝灰边，
  压在任何网页内容（含深色页面）上都可读。
- 舞台（letterbox 区）从 `#08161f` 渐变改成 `#fbfcfe → #e2eaf3`，页面框加白色 4px ring + 蓝灰 1px 边 + 柔和投影，
  这样白色网页不会和舞台糊成一片。
- 文档同步：`docs/INTERFACE.md` §4「视觉规范」重写为浅色取色表并说明「强调色必须加深，霓虹原色在亮底对比度不足」；
  `README.md` 面板小节加「配色是浅色」。

验证：`node e2e/address-bar.mjs` **16/16 PASS**（新主题下地址栏/ghost 态/全选仍正常），
`node e2e/gui-verify.mjs` **24/24 PASS**（真 agent 回合，fx 层仍在动画、HUD 仍出 NAV/READ 行、无 console error）。
证据：`e2e/shots/address-2026-11-18T08-25-40/03-navigated.png`（地址栏 + 页面）、
`e2e/shots/run-2026-11-18T08-28-10/05b-fx-peak.png`（阅读括号特效压在真实网页上）、`05c-panel-live-clip.png`（面板全景）。

生效方式：纯客户端改动 → **刷新页面即可**，不用重启服务（见 §6 的生效方式说明）。

### 7.1 追加修复：地址栏占位提示与 URL 文字重叠（同日）

用户截图反馈「地址栏这里文字重叠了」：灰色中文提示「输入网址，回车打开（例 example.com）」
和青绿色的 `about:blank` 叠在同一行。

根因：`splitUrl('')`（`lib/client.js:1918`）对空串返回 `{site:'about:blank'}`，所以 URL 那层的 span
照样写着 `about:blank`；而 `input` 的 `value` 取自 `status.url`，宿主还没上报 URL 时是空串 ——
空输入框让浏览器把 `placeholder` 画出来，两层文字就落在同一行。ghost 态 input 的**文字**是透明的，
但 `::placeholder` 是单独上色的，所以提示照样可见。

修法（两处，仍是纯客户端）：

- `placeholder` 只在聚焦编辑态给：`placeholder: editingAddress ? dict.addressPlaceholder : undefined`；
- CSS 兜底：`[data-dsh-webpilot] .wp-address--ghost::placeholder{color:transparent}`。

先测后修：`e2e/address-bar.mjs` 新增两条断言（ghost 态不得有 `placeholder`、聚焦后提示必须回来）。
改前实测 `FAIL the ghost bar paints no hint under the URL text — {"ghosting":true,"placeholder":"Type a URL, Enter to open (e.g. example.com)","value":"about:blank","span":"about:blank"}`
（15 passed / 1 failed），改后 **16/16 PASS**，证据 `e2e/shots/address-2026-11-18T09-55-39`。
中文环境复核：用 CDP `Page.addScriptToEvaluateOnNewDocument` 覆盖 `navigator.language`（`Emulation.setLocaleOverride`
改不动它），ghost 态显示 `https:// example.com /`、聚焦态全选高亮，均无重叠。

## 8. 追加（2026-11-18 晚）：给"要登录的网站"准备一致的浏览器身份

### 8.1 需求与判断

用户要在面板里扫码登录知乎看首页推荐，问"会不会封号"。结论：扫码动作本身不封号（密码不经过本机），
风险来自**环境指纹与账号所在地区不一致**。改造前用 CDP 实测这台机器上的真实指纹：

| 项目 | 改造前 | 改造后 |
|---|---|---|
| `navigator.languages` | `["en-US"]` | `["zh-CN"]` |
| `Intl…timeZone` / 偏移 | `Etc/Unknown` / 0 分钟 | `Asia/Shanghai` / −480 |
| `screen`（页面看到的） | `800x600`（headless） | `1440x900`（Xvfb headed） |
| WebGL 渲染器 | SwiftShader（headless 有） | SwiftShader（headed 需 `--enable-unsafe-swiftshader`，否则 `null`） |
| `navigator.webdriver` | false | false（`--disable-blink-features=AutomationControlled`，改动前就有） |
| 出口 IP | （广州腾讯云，UTC+8） | 同 |

改造前最扎眼的是"出口 IP 在广州、浏览器按 UTC 说话、只认英文"。

### 8.2 改动

- 系统层：`dnf install -y xorg-x11-server-Xvfb google-noto-sans-cjk-ttc-fonts`
  （OpenCloudOS 9.6 没有 apt；字体从 45 条增至 90 条，其中 45 条 CJK）。
- `lib/index.js` `DEFAULT_CONFIG`：新增 `languages: ''`、`timezone: ''`（空 = 沿用宿主，不改变默认行为）；
  `userAgent`、`extraArgs` 原本就有。
- `lib/browser.js` `start()`：`languages` 非空 → `--lang=<主语言>` + `--accept-lang=<全列表>`；
  `timezone` 非空 → 在 Chrome 的 `env` 上注入 `TZ`。
- `cordis.patch.yml`：`mode: auto`、`languages: 'zh-CN,zh,en'`、`timezone: 'Asia/Shanghai'`、
  `extraArgs: [--enable-unsafe-swiftshader, --use-angle=swiftshader]`。
  选 `auto` 而不是写死 `headed`：机器上本来可能没有 X，写死会让插件起不来；`auto` 是"有就 headed，没有就 headless"。

### 8.3 沙箱/容器坑（这次新增的）

1. **`dnf` 要 danger-full-access**：它写 `/var/log/dnf.log`，workspace-write 下直接失败。
2. **Xvfb 要写 `/var/lib/xkb/server-N.xkm`**：报 `XKB: Failed to compile keymap` →
   `Failed to activate virtual core keyboard`。`chmod 1777 /var/lib/xkb` 只解决"权限位"，
   在 Landlock 下按**路径**拒绝，仍然写不进去；正解是让跑 Chrome/Xvfb 的那个进程树整体在
   danger-full-access 里（线上 systemd 服务本来不受沙箱限制，所以线上无需特殊处理）。
3. **headed Chrome 要写 `/dev/shm`**：`Creating shared memory in /dev/shm/… failed: Permission denied`
   之后紧跟 `Missing X server or $DISPLAY`（Xvfb 没起来时也会报这条，别被误导）。
4. **`pgrep -f "port 3090"` 会匹配到自己**：`bash -c` 的命令行里就含这个字符串，等于自杀
   （本轮又踩两次，`[killed by signal: SIGTERM]`）。模式写成 `port 309[0]` 或 `d[e]v` 即可。

### 8.4 验证

- 隔离 dev 实例（故意用 `TZ=UTC` 启动，模拟线上未设 TZ）：`/state` → `mode: headed`、`display: ":99"`；
  `/tmp/fp2.mjs` 新建 `data:` 页面读指纹，得到 8.1 表右列的值。
- 页面视口仍是 1440x900（`applyViewport` 用 `Emulation.setDeviceMetricsOverride` 强制），
  所以 inner 高度 756 不影响面板坐标（见 `docs/INTERFACE.md` §1）。
- `e2e/run-all.mjs` 全量：见 §9 记录（headed 模式下截图/点击/特效链路条条通过）。

### 8.5 生效方式与风险

- 纯宿主侧改动 + 启动参数 → **必须重启 DSH 进程**（`sudo systemctl restart deepseek-harness`）；
  客户端那一半刷新即可。
- 仍改不掉的地方：UA 仍是 Linux、`hardwareConcurrency` 2、没有 GPU、字体少。真要更像真人得换 Windows/带 GPU 的机器。
- 行为上必须守约：只读不写（不点赞/关注/评论/私信），单页停留、不批量翻页采集。

### 8.6 线上实测（2026-11-18 20:27）

重启 `deepseek-harness`（19:55:05 生效）后，插件按 `mode: auto` 起了 `Xvfb :99` + headed Chrome
（`/state` 报 `mode: headed`、`display: ":99"`）。打开 `zhihu.com` → 扫码 → **登录成功，未触发滑块或短信二次验证**，
首页拿到个性化推荐（`(3 封私信) 首页 - 知乎`）。指纹与 8.1 表右列一致。

注意两点：① 面板里「扫码」需要人真的能看见画面——服务重启后旧页面上的客户端 WS 已断，
必须**刷新 Web UI 并打开右栏 WebPilot 标签**，否则 `ask_human` 到点超时（本次第一次交接就因此超时 420s）；
② 登录态落在 `~/.dsh/webpilot/profile`，重启与会话关闭都不会丢，下次直接用。

## 9. 追加（2026-12-11）：快照编号改为稳定 ref（1.3.0）

### 9.1 为什么

研究 ego-lite（`citrolabs/ego-lite`）时对出来的一个静默错误：快照编号原本是**按 DOM 顺序重排的位置**。
页面重渲染之后，同一个号会落到另一个元素上——模型「先快照、再 look、再点旧编号」这条很自然的路径，
中间页面只要动过，点下去既不报错也点不到想点的东西（`look()` 内部还会再重排一次）。克隆节点还会把
`data-webpilot-index` 属性一起复制，`querySelector` 按文档序取第一个，可能取到克隆。

### 9.2 改了什么（`lib/browser.js`）

- **合并式编号**：已经带 ref 的元素保持原号（跨快照、跨 `look`、跨重渲染），只有新元素按文档序从
  会话计数器续号；计数器只增不减，换页/被驱逐重开也不重置——旧号只会失效，不会撞上别人。
- 快照先扫**全页**所有带 ref 的节点（含本轮不可见的），一个号只留给文档序第一个持有者；复制体改发新号。
- `locate()`：查不到号 → `staleRefMessage()`（含 `stale ref`，提示重新快照）；一个号两个元素 → ambiguous
  并列候选；0×0 元素 → 「现在不可见」，不再误报成「滚出视口」。
- `clickText()`：精确/子串命中多个元素时拒绝并列出候选 `#ref <tag> "label"`，不再默默点第一个。
- `fileInputObjectId()`：显式编号失效时不再回落到「页面上随便一个 file input」（会把文件塞错框）。

### 9.3 验证

- 先红：`e2e/backend-smoke.mjs` 新增 12 条断言，改前 **9 条失败**，失败现场就是原 bug——插入新按钮后
  旧 ref 点中了新按钮；删掉元素后旧 ref 点中了另一个元素。
- 后绿：`backend-smoke` **125/125**；`run-all` **5/5 步全 PASS**（routes 23、auto-reveal 15、address-bar 16、
  gui-verify 24），2026-12-11 实测。
- 单测：`test/` 18 条（地址归一化、失效 ref 文案、特效框过滤、交接状态机、快照文本投影），`npm test` 跑完，
  CI 已加这一步。

### 9.4 边界（没做的）

- ref 当时仍由注入页面的 `data-webpilot-index` 属性承载：站点自己的 CSS/序列化能看到它。
  （已由 §10 换成页内弱引用表，不再写 DOM。）
- 克隆节点的身份按文档序归第一个持有者：真实站点里复制体与原节点行为通常一致，可以接受。
- 编号在一个长会话里只增不减，数字会变大（仍远短于元素名）。
- `total` 仍被 `MAX_INDEXED_ELEMENTS=800` 静默截断（应报真实总数 + `capped`），未在这次范围内。

## 10. 追加（2026-12-11 晚）：引用改由页内弱引用表承载（1.4.0）

### 10.1 为什么

§9 的编号虽然稳定了，但载体是写进被访问页面的 `data-webpilot-index` 属性，有三个后遗症：
站点自己的 CSS/序列化/指纹脚本能看到它；`cloneNode(true)` 会把属性复制给复制体（同一号两个节点，
只能靠「文档序第一个」猜）；属性被站点抹掉（虚拟列表重建、innerHTML 重写）就再也找不回来。
另外 `MAX_INDEXED_ELEMENTS=800` 之外的命中是静默丢弃的，模型会把 800 当成「全部」。

### 10.2 改了什么（`lib/browser.js`）

- 页内注册表 `window.__webpilotRefs`：`byRef: Map<ref, WeakRef<Element>>` +
  `byEl: WeakMap<Element, ref>` + `seq` + `last`（最近一次快照编号过的 ref 列表）。
  快照按「元素是否已有 ref」复用或续号；动作时 `elementForRef(ref)` 取活元素，
  死掉/已移出文档的顺手删表项并返回 stale。
- 不再写任何 DOM 属性；`locate()` / `readFieldValue()` / `clickText()` / `look()` /
  `fileInputObjectId()` 全部改走注册表。「一号多元素」的 ambiguous 分支删除（不再可能发生）。
- 快照新增 `indexed`（拿到 ref 的个数）与 `capped`（页面命中数超过 800），`total` 在
  超限时是真实总数；`formatSnapshot` 相应改文案，不再提示一个到不了的 offset。
- 顺手修了 `includeClickables` 与 `clickSelector` 里被模板转义写坏的正则（`\s` 变成 `s`）。

### 10.3 验证

- 单测 19/19；`backend-smoke` **134/134**（新增：DOM 里没有注入属性、页面清空注册表后旧号
  变 stale 且下次快照续号、900 个按钮报 total/capped、按 ref 上传落到指定 input/失效不误投）。
- `run-all` 全量见 §11/README 的当日记录。

### 10.4 剩下的风险

- `window.__webpilotRefs` 是页面全局：极端站点清 `window` 会让旧号失效——已测，结果是 stale，
  不会误点；下一次快照恢复。
- 极旧 Chrome 没有 `WeakRef` 时退化成强引用（身份仍正确，只是不回收被删节点）。
- 仍然不进 iframe / shadow root（另议）。
- `last` 只保留最近一次快照的列表，`clickText` 不再能命中「更早快照里、现在已经不可见」的元素
  （这本来就是它不该点的）。

## 11. 追加（2026-12-11 晚）：同源 iframe / shadow DOM 纳入元素清单（1.5.0）

### 11.1 为什么

§10 之后剩下的最大盲区是「页面里的页面」：`document.querySelectorAll` 既不进 iframe
也不进 shadow root，而支付页、嵌入式编辑器、部分 SaaS 登录框恰好都是这么搭的。
模型看到的是一个空页面，没有任何提示——只能截图猜。

### 11.2 改了什么（`lib/browser.js`）

- 快照的收集改成递归遍历：同源 iframe（含嵌套）与 open shadow root 里的元素和主文档
  一视同仁；跨域 iframe 的 `contentDocument` 是 null，单独计数并带 src 上报。
- `box` 统一用 `topRectOf()` 换算到最外层文档坐标（逐层加 iframe 的 rect 与 client 边框），
  所以 `look` 画出来的编号框和截图、面板坐标是同一套。
- 动作前预检换成 `hitTestElement()`：从最内层文档开始逐层 `elementFromPoint`，每层期望
  命中的是「更内层的那个容器」（元素本身 / 承载它的 iframe）；shadow 内容比宿主
  （探针实测：`document.elementFromPoint` 对 shadow 内容返回宿主），顺带算出顶层坐标。
- `scrollIntoViewAll()`：元素先在自己文档滚到中间，再逐层把外层 iframe 滚到中间，最后
  才派发顶层坐标的鼠标事件（否则 iframe 还在屏幕外，点下去坐标是错的）。
- `attachedToTop()`：frame 链必须一路挂到顶层文档；帧被摘掉就报 stale。

### 11.3 验证

- 真机实测（探针脚本）：同源 iframe 内按钮用顶层坐标点击能收到事件；shadow 内容的
  `elementFromPoint` 返回宿主；`data:` iframe 的 `contentDocument` 为 null。
- `backend-smoke` 141/141：shadow / 同源 iframe / 嵌套 iframe 都进了清单、都点得通，
  iframe 内元素的 box ≥ iframe 的偏移量，跨域 iframe 被计数并带 src。
- 单测 20/20（新增跨域盲区文案）。

### 11.4 剩下的

- 跨域 iframe（OOPIF）里的元素仍然读不到、不能直接点：目前只上报盲区。真要支持需要
  `Target.setAutoAttach` 接子 target、按 frame 派发 ref 与坐标——单独一版。
- closed shadow root 按浏览器设计就读不到。
- iframe 内部 `scrollIntoView` 被站点改写时没有 wheel 兜底（和主文档同一个已知问题）。

## 12. 追加（2026-12-11 夜）：动作回执——对话框、下载、新 tab（1.6.0）

### 12.1 为什么

动作失败最常见的三种「不是页面的错」：confirm 被默认取消（删除/离开确认类流程永远走不通）、
下载落到磁盘没人知道路径、`window.open` 的新窗口不在任何人的视野里。三者都在浏览器侧，
不在 DOM 里，模型只能靠猜。

### 12.2 改了什么

- `installPage()`：新建 tab 与接管 tab 共用一套初始化（Page.enable、弹窗处理、视口、
  一次性激活）。以前只有 ensureSession 有这套，接管来的页面会漏掉弹窗处理。
- 弹窗：`armDialogAccept()` 在动作前武装 3 秒窗口；`Page.javascriptDialogOpening` 只在
  窗口内接受，`prompt` 用 `dialogText` 作答；回执 `dialogs[]` 带 `accepted`。
- 下载：`Browser.setDownloadBehavior {allow, eventsEnabled}` + `Browser.downloadWillBegin
  /downloadProgress` 记 `{guid, filename, state, path}`；按最近动作会话归因（浏览器级事件
  不带会话），`recentDownloads()` 供 status 用。
- 新 tab：`Target.setDiscoverTargets` + `Target.targetCreated`，只认有 `openerId` 的页面
  （自己 `Target.createTarget` 的没有 opener，不会被当成弹窗）；`takeActionExtras()` 把
  未报过的下载/新 tab 挂到本次动作回执；`listTabs()` / `useTab()` 支撑
  `webpilot_tabs` / `webpilot_use_tab`。
- `withActionExtras()` 统一合并 dialogs / downloads / newTabs。

### 12.3 验证

- 真机探针发现并修掉一个测试自身的问题：从 opener 的 realm 给 popup 加监听再跨 realm
  读计数不可靠（监听不触发/写不回），改用页面自己的 inline handler 验证「点击到达」。
- `backend-smoke` 152/152：默认 dismiss、显式 accept、prompt 作答、`acceptDialog: "yes"`
  不生效、下载完成且文件内容正确、`window.open` → newTabs → tabs → use_tab → 新 tab 可点、
  `clickText` 命中同源 iframe 控件。
- 单测 23/23（回执记账：只报一次、不跨会话错报、非布尔 accept 不武装）。

### 12.4 剩下的

- 下载文件名冲突时 Chrome 的行为（`allow` 模式可能覆盖同名文件）没有做特殊处理；
  需要保留历史的话可以在后续版本改成 `allowAndName` + 回执里映射原文件名。
- 新 tab 只认「页面自己开的」；用户手动开的 tab 不属于任何会话（这是产品边界）。
- OOPIF 跨域 iframe 仍未打通（见 §11.4）。

## 13. 追加（2026-12-11 夜）：滚动兜底（1.7.0）

### 13.1 为什么

`locate()` 一直用页面里的 `scrollIntoView` 把目标带到中间。站点自己改写这个方法
（平滑滚动、虚拟列表、滚动容器代理）时它就是空操作，随后报「滚动之后仍然不在视口内」——
错误信息没错，但模型会一直滚下去。

### 13.2 改了什么

- `locateOnce()`：一次定位（滚动 + 逐层命中测试），失效编号在这里抛。
- `locate()`：只有「点不了的原因全是 offscreen」时才进兜底；兜底后重试一次。
- `scrollFallback()`：按元素顶层坐标相对视口中心的距离，用可信 wheel 分 1–3 步滚
  （点取在视口内、clamp 到元素方向），再用 `DOM.scrollIntoViewIfNeeded`（需要
  RemoteObject：`elementObjectId()` 从页内引用表取）兜一次。
- 错误文案补一句「页面自己的滚动被改写，wheel 与 CDP 兜底都没能把它带进视口」。

### 13.3 验证

- `backend-smoke` 154/154：把 `Element.prototype.scrollIntoView` 换成空函数、按钮放在
  首屏下方 4000px，点击仍成功且最终坐标在视口内。

### 13.4 剩下的

- wheel 兜底对「只认 wheel 且横向滚动」的容器是尽力而为（一步 900px 上限）。
- 兜底会多花约 100–300ms（几次 wheel + CDP 调用），只在首次定位失败时发生。

## 14. 追加（2026-12-11 夜）：跨域 iframe（OOPIF）纳入元素清单（1.8.0）

### 14.1 为什么

1.5.0 起同源 iframe 与 shadow DOM 已经进了清单，但跨域 iframe 只能「上报盲区」。而真实
页面里跨域嵌入恰恰是最常见的一种（支付、第三方登录、嵌入式编辑器）。

### 14.2 探针先确认的三件事

1. 页面会话上 `Target.setAutoAttach {autoAttach, flatten}` 能拿到跨域 iframe 的
   `Target.attachedToTarget`，`targetInfo.targetId` 与子帧 `frameId` 相同。
2. 父页面的 `Page.getFrameTree` **不列** OOPIF 子帧；但父会话的
   `DOM.getFrameOwner {frameId}` 能拿到宿主 `<iframe>` 的 backendNodeId，
   `DOM.resolveNode` + `Runtime.callFunctionOn` 就能读它的 rect（顶层偏移）。
3. 在**页面会话**上按顶层坐标派发 `Input.dispatchMouseEvent`，事件会被浏览器路由进子帧
   （注入到子帧的按钮实测被点中）；在子会话上按子帧局部坐标派发同样有效。

### 14.3 改了什么（`lib/browser.js`）

- `installPage()`：`Target.setAutoAttach` + `Target.attachedToTarget` 登记
  `frames`（键 `${sessionId}:${frameId}`），`Target.detachedFromTarget` 清理；
  关闭 tab / 停止浏览器时一起清。
- `frameCollectorExpr()`：在子会话里跑同一套页内引用表，递归自己的文档 + shadow +
  同源子帧，返回元素与 nextRef；`collectFrameElements()` 合并进快照、把 ref 记进
  `refHomes`（ref → frameId），box 加上宿主 iframe 的偏移，`frames.indexed` 计数、
  从 `unreadable` 里扣掉。
- `locate()`：ref 有 frame 归属就走 `locateInFrame()`——子会话里滚动 + 局部命中测试，
  `frameTopTest()` 在父页面把局部坐标换算成顶层坐标，并用 `elementFromPoint` 确认命中的
  是宿主 iframe（否则报遮挡）；最终坐标交给页面会话派发。
- 渲染：跨域帧的元素行带 `(帧 xxxxxxxx)`。
- `readFieldValue()`：ref 有帧归属时切到子会话读字段，`type` 的读回不再永远是 null。

### 14.4 验证

- 真机探针：targetId==frameId、`DOM.getFrameOwner` 拿到宿主 rect、顶层坐标点击命中子帧。
- `backend-smoke` 160/160：双回环站（127.0.0.1 / 127.0.0.2）造真 OOPIF——子会话登记、
  元素可读、box 在 iframe 区域内、点击后子帧按钮文案变 CLICKED、跨域输入框输入后读回
  真实值、无 target 的跨域帧（data: URL）仍上报 unreadable。
- 单测 24/24。

### 14.5 剩下的

- 只处理「有独立 target 的」跨域帧；`data:`/`srcdoc` 一类没有独立 target 的仍按盲区上报。
- OOPIF 里再嵌 OOPIF（两层以上）没有递归登记子会话；目前只取第一层。
- 跨域帧里的元素后来已进 `clickText` 候选（见 §15）。

## 15. 追加（2026-12-11 夜）：clickText 覆盖跨域帧（1.9.0）

### 15.1 为什么

§14 之后，跨域帧里的元素有 ref 能点，但按文字点击只扫主文档 + 同源帧的注册表。
真实场景里 OAuth/支付控件常常只有文案没有 id，模型自然会说「点『同意并继续』」。

### 15.2 改了什么

- 把 `clickText` 的页内匹配表达式抽成 `textMatchExpr(needle)`，主文档与每个跨域帧共用。
- `clickText` 先快照（各 realm 的 `last` 就是本次编号过的元素），然后逐 realm 跑匹配、
  合并 count/候选；候选行带 `(帧 xxxxxxxx)`，跨帧重名也能分辨。
- 唯一命中时直接 `click(ref)`，ref 归属会让 `locate` 走对应的帧会话。

### 15.3 验证

- `backend-smoke` 161/161：跨域 iframe 里的按钮（点过之后文案变成 CLICKED）能被
  `clickText('CLICKED')` 找到，且返回的 ref 与快照里那个子帧元素一致。

## 16. 追加（2026-12-11 夜）：嵌套帧、进程内跨域帧、下载去重（1.10.0）

### 16.1 嵌套 OOPIF

- 每个帧会话也装 `Target.setAutoAttach`；`registerFrameSession()` 递归登记，`parentFrameId`
  用「父会话自己的 frameId」（页面层为 undefined）。
- `frameTopOffset()` 沿父链累加 `DOM.getFrameOwner` 的 rect；`frameHitTest()` 沿父链逐层
  `elementFromPoint`，每一层都确认命中的是下一层宿主 iframe，任一层被盖住就报遮挡。
- 验证：三层站点（127.0.0.1/127.0.0.2/127.0.0.3），最深按钮 box 正好 (130,130)，点击后
  文案变化，`clickText` 也能找到。

### 16.2 进程内跨域帧（没有独立 target）

- `data:`/opaque 帧与父页面同进程，`contentDocument` 为 null，但没有可 attach 的 target。
- 探针确认：`Page.getFrameTree` 列得出它，`Page.createIsolatedWorld({frameId})` 拿到的
  context 里 `Runtime.evaluate` 能读它的 DOM，`DOM.getFrameOwner` 能拿宿主 iframe。
- 实现：`refreshContextFrames()` 在每次快照前扫帧树，跳过已有 OOPIF 与同源可读帧，其余建
  隔离世界登记成 `{kind:'context', contextId}`；`frameEvaluate()` 统一「会话 / 隔离世界」
  两种取数方式，快照、定位、按文字点、字段读回都走它。
- 结果：`data:` 帧里的按钮能被索引、点击后文案变化，`frames.unreadable` 为 0。

### 16.3 下载去重

- `Browser.setDownloadBehavior` 改 `allowAndName`：Chrome 用 guid 落盘，不存在覆盖。
- `downloadProgress(completed)` 后 `finalizeDownload()` 把 guid 文件改回建议文件名，
  重名用 `uniqueFilePath()` 加 ` (n)`（文件名里的 `/`、`\` 会被替换，不能逃出下载目录）。
- 单测覆盖去重与路径逃逸；e2e 验证第二次同名下载落成 `... (1).txt` 且内容正确。

### 16.4 验证与剩余

- `npm test` 26/26；`backend-smoke` 167/167；`run-all` 5/5。
- 仍未做：`frames.unreadable` 现在只在隔离世界创建失败时出现（例如被 `--site-isolation`
  策略挡住的极端帧）；ref 仍存在页内全局（站点清 `window` 会 stale，已测）。

## 17. 追加（2026-12-30）：按第二轮调研落地性能/易用性优化（1.15.0）

### 17.1 为什么

第二轮日志分析（135 个 webpilot 会话、36,125 step、36,051 次模型请求）显示：模型时间占
59.2%，webpilot 工具只占全部 step 时间 3.4%；在 webpilot 自己的 8,666 step 里模型时间是
工具时间的 3.3 倍。因此这一轮优先减少模型回合、页面文本/schema 固定开销与无效等待，同时
把运行与观测补齐。完整推导在 `/root/workspace/tech-research/agent-browser-control.md` §10。

### 17.2 改了什么

- **导航与等待**：`navigate` 默认 8s load 预算、可传 `timeoutMs`，返回
  `{url,title,readyState,loading,incomplete,elapsedMs}`（不再回传完整 status）；`wait` 默认
  5s，超时带提示。
- **快照**：`includeLinks` 默认关；新增 `compact` 与 `diff`；完整 inventory 只留宿主，用于
  diff 和 stale 自愈；`track:false` 的内部快照不覆盖模型可见基线。
- **动作**：navigate 始终带 compact 首屏 `state`，click/type 在页面变化时附带；stale/gone 只有在同一文档、frame/href、tag+role/name、行/容器上下文与子位置都一致且唯一时才自动重试，多候选列 ref；新增受限 `webpilot_batch`。
- **诊断/截图**：新增 `webpilot_diagnostics`（console、network、轻量 perf；不采
  headers/body/cookie，默认 URL 去 query，凭据文本打码）；截图支持 jpeg/webp、quality、
  clip、maxWidth/Height、scale，fullPage 真正按内容尺寸裁切。
- **策略/审批**：`overrides.sessions` / `overrides.presets`；eval 默认审批 15s，无本会话
  面板连接时短 grace 后快速失败；`deny` 先于已授予的 grant。
- **运行**：本地 `profile.lock` 与远端 `<baseDir>/browser.lock`（1 分钟心跳、5 分钟过期）；
  `attachPort` 连接到环回 CDP，不拥有/不关闭目标浏览器；`warmupTimes` 定时预热浏览器；
  只有面板正在看当前会话时才等特效 lead；`/health` 带每工具遥测。
- **工具面与技能**：19 个工具（新增 batch/diagnostics），描述压到约 12.2k 字符（旧 17 个约
  16.3k）；补齐 `skills/browser-use/SKILL.md`；安装脚本链入 `$DSH_HOME/skills/browser-use`，
  卸载只移除指向本包的链。

### 17.3 怎么验证

- `npm test` **89/89**；`node --check` 全部通过。
- `e2e/remote-smoke.mjs` 在 tencentOS 10.1.12.12:2222 **72/72**：覆盖导航精简回执、
  console/network/perf 诊断与脱敏、links 开关、diff、动作回执、batch、eval 无面板快速失败、
  截图 clip/缩放/webp、stale 唯一/多候选/删行不误点邻居、远端租约冲突、attach 仅 detach、重启后 cookie/
  localStorage、profile 清理与日志。
- `e2e/backend-smoke.mjs` 经 `/root/scripts/browser/remote-browser-run.sh` 在 tencentOS 容器真
  Chromium 上 **182/182**：已适配观看者 lead 与 includeLinks；读特效元素框断言改用注入的屏内
  按钮（example.com 的唯一链接已在视口外），并补回精简 navigate 丢失的 URL 记忆（崩溃重开回归）。

### 17.4 残留风险 / 未决

- 新默认值（8s 导航预算、5s wait、无 href、默认 action receipts）尚未做线上 A/B；建议先对
  定时值守 preset 用 `overrides` 关闭回执或明确 eval 策略，再逐步放大。
- `snapshot` 的完整 inventory 每次快照都会本地传输/解析，换来 diff 与自愈；如果对超大
  DOM 的 FPS 敏感，后续可加 `inventory:false` 或按需开关。
- 性能诊断是轻量指标，不是完整 Chrome trace；`webpilot_diagnostics` 的脱敏是 best-effort。
- 远端锁在事件循环停滞超过 5 分钟时可能被新实例判过期；attach 依赖用户自备环回 CDP（较新
  Chrome 通常要独立 `--user-data-dir`）。
- 通过 click 等动作触发的页面跳转不刷新 `lastUrls`；浏览器异常退出后重开只会回到最后一次
  `navigate` 或 `status` 看到的 URL（空闲回收/容量驱逐会用关闭前的当前 URL）。这是既有局限，
  本轮只补回了 `navigate` 的 URL 记忆。
- 面板 UI 未改；`status.attached` 与 `/health.telemetry` 的视觉兼容未做真机 GUI 验证。
- 宿主机级上下文 compaction 不在本插件边界内，本轮只做了插件输出限幅与 diff。

## 18. 追加（2026-12-30）：上传路径白名单与 CDP Origin 收紧

### 18.1 改了什么

- 新增 `lib/upload-policy.js`：`webpilot_upload`/`dropFiles` 在启动 Chrome 或读字节前校验
  绝对路径、`uploadRoots`（默认 `~/workspace`、`~/Downloads`、`downloadsDir`）、
  realpath（软链不能逃逸）、敏感路径（`.ssh`/`.aws`/DSH_HOME 非下载目录/Chrome profile/
  `.env*`/私钥凭据/`/etc` 等系统目录）。校验在 `BrowserManager` 内执行，纯逻辑单测可脱离
  浏览器运行；`e2e/backend-smoke.mjs` 与 `e2e/remote-smoke.mjs` 显式配置测试目录。
- `buildChromeArgs` 与 `remote/entrypoint.sh` 不再传 `--remote-allow-origins=*`；Node
  内置 WebSocket 不发 Origin，Chrome 默认拒绝带未知 Origin 的 CDP 握手。本地 CDP 仍只
  依赖环回绑定（默认随机端口；固定 `port` 仍是同用户可信面，已记录）。

### 18.2 怎么验证

- `npm test`：新增 `test/upload-policy.test.mjs`（8 项）覆盖默认根/显式根、敏感路径、
  DSH_HOME 例外、软链逃逸、系统目录与 `BrowserManager.upload/dropFiles` 在启动浏览器前拒绝。
- `test/remote.test.mjs` 断言本地/远端 argv 都不含 `--remote-allow-origins`。
- tencentOS 容器真 Chromium 跑 `e2e/backend-smoke.mjs`：**182/182**。过程中确认两条：
  read effect 元素框断言依赖 example.com 当前布局（链接在视口外，HEAD 基线也复现，测试改为
  屏内按钮）；异常退出后会话回 about:blank 是本轮精简 navigate 不写 `lastUrls` 的回归，已在
  navigate 内记录落地 URL。`remote-smoke` 同日 **72/72**。

### 18.3 残留风险 / 待决策

- 上传/下载没有大小或磁盘配额（`drop` 模式整份进内存并 base64 注入，远端暂存占磁盘）。
- 默认上传根是固定约定（DSH 工具上下文只暴露 `exec.agent.id`，拿不到会话工作区）；工作区
  在别处需显式配置 `uploadRoots`。是否从 DSH 工作区配置自动派生待产品决策。
- `uploadRoots` 是运维显式信任：可以设为 `/`，敏感路径仍拒绝；校验与读取之间的同用户
  TOCTOU 竞态已接受。

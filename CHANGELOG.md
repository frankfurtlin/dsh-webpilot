# Changelog

本文件记录 dsh-webpilot 对外可见的变化。`1.2.0` 及更早的提交历史见 `git log`。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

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

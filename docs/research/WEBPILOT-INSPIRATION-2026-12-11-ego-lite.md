# ego-lite 研究：一个「agent 原生」浏览器，哪些机制值得搬进 dsh-webpilot

**读的版本**：`citrolabs/ego-lite` HEAD `aa6659c`（2026-12-11 clone，234 个文件；核心 `package/ego-browser/src` 约 2.4 万行 TS（另有同量级单测）、46 个真机 e2e case）。
ego lite 是 Chromium 桌面浏览器（macOS 已发、Windows 内测、Linux 未支持）。agent 侧接口不是工具，而是 `ego-browser nodejs` 跑一段 Node 脚本，脚本里调 `TaskSpace` / `Page` 的 JS API；snapshot、ref、stable locator 这些关键能力由**原生绑定**提供（`docs/native-*.md` 是他们给原生侧写的需求单，反而比 README 更能看出设计意图）。

**为什么值得读**：不是抄功能——我们 14 个工具的粒度比它细。它的价值在于把我们最容易出错的三件事做成了机制：

1. **引用是身份**：一个 ref 永远指向它当初指的那个 DOM 节点，节点没了就报 stale，绝不悄悄指到别人身上。
2. **动作结果是证据**：每次 click 都回答两个问题——输入真的到页面了吗？页面到底动没动？另外新 tab、JS 弹窗、下载都挂在这次动作的返回值上。
3. **看不见的页不装看得见**：快照只覆盖视口时明说「下面还有」，iframe/shadow 里的东西要么给 ref、要么明说看不见。

**验证程度**：代码逐行读过，标了 `file:line`；少数行为是从注释/测试反推的，已在正文注明。指向 dsh-webpilot 的行号按 2026-12-11 下午改动前的工作区取的；第 1 节 Tier A 落地后 `lib/browser.js` 中后段行号整体下移，按代码搜索定位即可。ego lite 是 macOS 应用，本机跑不起来，所以它的运行时声明（README 说复杂任务快 20–50%）只当作者说法，未实测；我们这边的现状行号基于当前 `250cfee`。

---

## 0. 结论先行

| # | 从它那儿拿什么 | 我们的缺口 | 改动量 | 收益 |
|---|---|---|---|---|
| 1 | ref 身份化：编号永不复用，失效就报 stale | `index` 每次快照重排，旧编号会静默指到别的元素 | 小 | 消灭一类错点 |
| 2 | 快照自述盲区：iframe / shadow / 视口外 / 截断 | 跨域 iframe 整块消失且**没有任何提示** | 小 | 消灭一类死路 |
| 3 | 动作回执：popup / download 挂在结果上 | 新 tab 和下载对 agent 完全不可见 | 中 | 打开两类做不到的任务 |
| 4 | 点击两段证明：输入到没到 vs 页面变没变 | `no_change` 把两种失败混成一种 | 小 | 定位提速 |
| 5 | 滚进视口用可信 wheel + CDP 兜底 | `scrollIntoView` 被站点改写就废 | 小 | 中 |
| 6 | `webpilot_do`：一轮多步（半个「代码化」） | 每步一个回合；`eval` 又被人工闸挡着 | 中 | 少回合 |
| 7 | 结果带「我在哪」+ 预算提示 + 驱逐要通知 | 被 LRU 挤掉的会话静默重开，表单状态丢失 | 小 | 中 |
| 8 | 文档与 API 同源（`webpilot_help`） | 描述/README 手写，漂移不可见 | 小 | 维护 |
| 9 | 错误是教材：typed + 候选 + 下一步 | 字符串错误，无重试语义 | 小 | 中 |
| 10 | 对话框：默认 dismiss 对，但要留「确定」口 | 一律 dismiss，删除/离开类流程走不通 | 小 | 中 |

---

## 1. 引用是身份，不是序号（最该抄的一条）

**他们的机制**

- ref 由浏览器分配，**永不复用**：`PageRefRegistry` 的注释写得很直白——"Public Page refs retain node identity even when native snapshot ids restart"，`nextRef` 只增不退（`page-ref-registry.ts:19` 的注释、`:94-118`）。
- ref 绑定到**文档身份**：导航后旧 ref 全部置为 inactive，只留墓碑，动作时报 `Stale ref: @21; take a new snapshot`（`page-ref-registry.ts:59-72`；`element-resolver.ts:524-530`）。
- **部分快照不改变已有身份**：`snapshot({scope:'subtree', root:'@12'})` 只印出子树，但子树外的 `@18` 仍然可用、仍指原来那个节点——他们的 e2e 专门测这个（`scripts/real-browser-e2e/cases/page-ref-identity.mjs:34-40`，断言 "keeps the omitted first ref bound to the first button"）。
- **节点被框架换掉**时有一次自救：按 `role+name` 回找，找到唯一一个才继续；找到多个直接报错，不猜第一个（`element-resolver.ts:2000-2040`）。
- 快照同时印**稳定 locator**，但只在「唯一且指向同一节点」时才印；重复 href 不印（`docs/native-snapshot-ref-requirement.md` 的 "Stable locator correctness" 一节；e2e case `page-snapshot-locators.mjs:22-31`）。所以模型可以在重渲染之后不重新快照，直接 `click('loc=role:button[name="Sign in"]')`。

**他们解决什么**：模型手里的是一个**代词**，不是数组下标。页面上少一个按钮、多一条 toast，`@7` 不会因此变成「取消」按钮。这恰好是我们现在最危险的一类静默错误。

**我们的现状**（`lib/browser.js`）

- 每次快照先清掉旧属性再按 DOM 顺序重排：`for (const stale of document.querySelectorAll('[data-webpilot-index]')) stale.removeAttribute(...)`，然后 `all.forEach((el,index)=>el.setAttribute(attribute,String(index)))`（`browser.js:994`、`:1031`）。动作时按属性查元素（`browser.js:1146-1150`）。
- 三个具体失败模式：
  1. **旧编号指错人**：快照 A 里 `[7]` 是「保存」，页面重渲染后快照 B 里 `[7]` 是「删除」；模型若复用 A 的编号（很常见，它以为编号是稳定的），点下去没有任何报错。而且不只是 snapshot——`look()` 里也会顺手重排一次（`browser.js:2064`），模型「先快照、再 look、再点旧编号」这条很自然的路径，中间页面只要动过，编号就整体错位了。
  2. **克隆复制编号**：站点把一段 DOM `cloneNode(true)` 插到别处（虚拟列表、模板渲染都会），`data-webpilot-index` 跟着被复制；`querySelector` 按文档序取第一个，可能取到克隆。
  3. **属性泄漏**：`data-webpilot-index` 是写进**被访问页面**的，站点自己的 CSS/序列化/挂 hydration 检查都能看到它。这跟"特效绝不注入页面"的原则是矛盾的，只是没人抱怨过。

**建议**

- **Tier A（小，1 天内）**：编号改单调递增、快照时**合并**而不是重排——已有属性的元素保持原号，没有的才分配新号；同一编号出现多次（克隆）时只保留文档序第一个，其余重新编号；`locate()` 查不到时报 `stale ref #7: 页面已变，重新 webpilot_snapshot`，而不是 `element #7 is gone`（现在这句已经不错，但没说明「可能已经指到别人」）。改动集中在 `snapshot()`/`locate()` 两处，其它工具不动。
- **Tier B（中，3–5 天）**：快照时把每个 ref 的 `backendNodeId` + 文档 id 记在插件侧（`DOM.describeNode` 或 `DOM.getDocument` + `DOM.querySelectorAll` 一次批量拿），动作时先走属性快路径，属性不在就 `DOM.resolveNode` 校验身份再决定 stale。这样即使页面把属性抹掉也能正确报错/自救，且能把属性注入降级为纯加速手段。
- 顺带把 `clickText()`（`browser.js:1368-1391`）的「精确优先、否则第一个子串命中」改成**多个命中就报错并列出候选**（谁、可见/隐藏、位置），跟 `element-resolver.ts:1974-1998` 的 `formatCandidate` 一个样式。现在 12 个「编辑」按钮里它默默点第一个。

**验证**：照他们 `page-ref-identity.mjs` 写一个 e2e——点一个会重排列表的按钮，然后**用旧 ref 再点一次**，断言报 stale 而不是点到别的元素；再拍一次子树快照，断言子树外的 ref 仍可用。

**状态（2026-12-11）**：Tier A 已落地——快照改成合并式编号（ref 单调、跨快照/`look` 不变、克隆复制的属性改发新号），`locate()` 对失效编号报 `stale ref`、对「一号两元素」报 ambiguous（并列候选），`clickText` 多命中时列候选不再默默点第一个；回归在 `e2e/backend-smoke.mjs` 的 `stable refs` 段（12 条断言，改前 9 条红）。Tier B 用页内弱引用表完成（1.4.0：`window.__webpilotRefs` + WeakRef/WeakMap，免注入、clone 不复制）；`backendNodeId` 校验没做，也不再需要。

---

## 2. 快照必须自述盲区

**他们的机制**

- 默认只截**视口**（`public-api-schema.ts:263-273`："defaults to only_within_viewport"），视口外的节点原生就不返回；于是**每次视口快照末尾追加一行**：`[more content below the viewport: scrollY=1740, viewport 900 / page 3400 px; scroll or use snapshot({ scope: "full_page" })]`（`page-model.ts:4160-4183`、`:2437-2447`）。注释点明用途：不然 agent 分不清「还没加载出来」和「结果在下面」。
- iframe 不是藏起来，是**给 ref**：ref 带 `frameId`，跨进程 OOPIF 里的按钮也能 `@901` 点（`docs/native-snapshot-ref-requirement.md` 的 "Snapshot refs for iframe content"）。拿不到时用 `scope:'subtree', root:'@12'` 单独截那个 iframe。

**我们的现状**：`snapshot()` 用 `document.querySelectorAll`（`browser.js:993`）——**不进 iframe，不进 shadow DOM**，两者都没有任何提示。`document.body.innerText`（`browser.js:1055`）同样跳过 iframe 内容。于是「页面是空的」有三种完全不同的原因（还没加载 / 内容在跨域 iframe / 内容在 shadow root），模型看到的是同一个空结果，只能截图猜。这不是理论问题：支付页、嵌入式编辑器、部分 SSO、某些 SaaS 的登录框都是这种结构。

**状态（2026-12-11）**：1.5.0 已把「先做能做的」全部落地——同源 iframe（含嵌套）与 open shadow root 递归进清单、逐层命中测试、元素 box 换算到顶层坐标、跨域 iframe 报 `frames.unreadable` 并在正文提示。剩下的是 OOPIF 里的 ref 与动作派发（需要 `Target.setAutoAttach` 接子 target）。

**建议**（小改动，先做能做的）

1. 快照返回值加 `frames: [{src, sameOrigin, readable, box}]` 和 `shadowRoots: n`；渲染文字里加一行「本页有 2 个 iframe，其中 1 个跨域读数不可见：…；需要时用 webpilot_screenshot 或直接 navigate 到该 frame 的 src」。
2. 同源 iframe 与 open shadow root 先做**扁平化**：遍历 `contentDocument` / `shadowRoot`，把里面命中的元素一并编号（属性注入改成在所属 document 上做），box 坐标用 `frameElement` 逐层累加（见下一条）。这一步能覆盖大部分内嵌表单。
3. 真正给 iframe 内容 ref（带 frameId、动作派发到对应 session）是 Tier B，设计照抄 `native-snapshot-ref-requirement.md` 即可，但要先有第 1 条的 ref 身份化。

顺带：`MAX_INDEXED_ELEMENTS = 800` 之后被截掉的元素没有任何提示，`total` 也只数到 800（`browser.js:1014`、`:1115`）。应该报真实总数 + `capped: true`。

---

## 3. 动作回执：新 tab、弹窗、下载都算动作的结果

**他们的机制**

- `PageActionReceipt = { popups?, dialog? }`（`page-model.ts:610-613`）。点完一个 `target=_blank`，`receipt.popups` 直接给 `{label, targetId}`，下一条命令 `task.page(receipt.popups[0].label)` 就能接管。
- 发现新 tab 用 `Target.setDiscoverTargets` + `Target.setAutoAttach`，在 `Target.targetCreated` 里按 `openerId` 认领；动作结束后**额外一次 page round trip** 把 popup 事件排到前面（`page-model.ts:666-668` 的注释、`:317-340`（发现开关）、`:1865-1925`（认领））。没被接管的 popup 会被折进轮末状态行：`p3 "Seat map" (new from p1)`（`round-status.ts` 里的 `pageTags`）。
- 下载是**按动作武装**的：`Page.setDownloadBehavior {behavior:'allowAndName', downloadPath}`，监听 `Page.downloadWillBegin` 拿 guid 与建议文件名，然后轮询文件出现（因为最终 progress 事件可能不来），`download.saveAs()` 必须在同一轮内调用，轮末临时文件删除（`driver/downloads.ts:83-190`、`:28-40`）。默认行为在等待结束后恢复，不影响用户自己的下载。

**我们的现状**

- 没有 `Target.setDiscoverTargets`/`setAutoAttach`（`lib/cdp.js`、`lib/browser.js` 全无此调用）。session 的 tab 是我们自己 `Target.createTarget` 建的（`lib/cdp.js:177-182`），页面自己开的 tab 属于「另一个 target」，插件、面板、模型三方都不知道它存在。`click` 只能报 `changed/navigated`。
- 没有任何 download 处理（`lib/` 全目录无 `Download`/`setDownloadBehavior`）。点「导出报表」之后文件落在 profile 的下载目录，agent 拿不到路径，只能改走 eval/fetch 绕。
- 对话框是有的：自动 dismiss（`accept:false`）+ 记录，并挂到动作结果与 status 上（`browser.js:462-475`、`:326-333`）。

**建议**

1. 浏览器启动后 `Target.setDiscoverTargets({discover:true})`，维护 `targetId -> {openerId, url, title}`。动作结果里加 `popups: [{targetId, url}]`；`webpilot_status` 或新 `webpilot_tabs` 列出本 session 可接管的 tab；`webpilot_navigate` 加 `adopt: targetId` 把它变成 session 的 tab（关掉旧的或并存，二选一，建议并存 + `close` 收尾）。
2. 下载：`Browser.setDownloadBehavior {behavior:'allow', eventsEnabled:true}` 一次设置，收 `Browser.downloadWillBegin/downloadProgress`，按 `openerId`/时间窗把完成的下载挂到触发它的动作结果上（`{download:{path, filename, bytes}}`）。这条对我们特别值——研报 PDF、对账单、模板 xlsx 都是「点了下载」型任务。
3. 两者都要有「没有请求也会被通知」的兜底：动作后 1 秒内的新 target / 新下载都收进下一次结果的 `sinceLastAction`，别让模型靠猜。
4. 同一类「把文件拿回来」的原语还有 `page.fetch(url,{saveAs})`（`page-model.ts:4664-4688`）——在页面的 cookie/Service Worker 里发请求，二进制直接落盘。我们的 `webpilot_eval` 只能返回 JSON，大文件会被 40k 字符上限砍掉；给 eval 加个只写文件的 `saveAs` 就能补上（内容不进返回值）。

---

## 4. 一次点击要两段证明：输入到没到，页面变没变

**他们的机制**

- 派发真实鼠标事件**之前**，在页面里装一个一次性探针，记下 `elementFromPoint` 的结果，监听捕获阶段的 `click`，只认 `event.isTrusted` 且 `target` 命中该点（`driver/pointer.ts:363-388`）。
- 派发**之后**读探针：没读到可信点击，就先补发一套合成 `MouseEvent` 兜底，并在回执里区分「可信输入到达」与「兜底派发」（`driver/pointer.ts:412-460`）。
- hover / drag 的 mouseup 各有同样的探针（`driver/pointer.ts:462-524`）。探针 5 秒自毁，不给页面留垃圾（`:78`）。

**他们解决什么**：`no change` 有两种完全不同的原因——点击没落到页面上（别的元素挡住、`pointer-events:none`、动画把元素挪走、对话框吃掉输入），或者落到了但业务没反应。前者应该重定位，后者应该等待或换路子。不区分就只能盲目重试。

**我们的现状**：动作前有几何预检（`elementFromPoint`、`disabled`、`[inert]`、是否在视口内，`browser.js:1161-1182`），动作后有 MutationObserver + document 身份得出 `changed/navigated`（`browser.js:1213-1280`）。缺的正是「输入到达」这一层：点击被 `pointer-events:none` 的覆盖层吃掉、或者落在 iframe 边界上时，我们报 `no_change`，模型会以为按钮没反应。

**建议**（小）：`click/type/press` 前装一个 5 秒自毁的捕获探针（照抄他们的形态），结束后返回 `inputArrived: true/false`；`false` 时直接抛错说明「输入没有到达页面，检查是否有原生对话框/覆盖层/pointer-events」。**不要**照抄他们的合成事件兜底——静默降级成不受信事件，在登录、支付这类页面上会制造更难查的假成功。

---

## 5. 滚动到视口：用可信 wheel，别只信 `scrollIntoView`

**他们的机制**：动作前不是直接 `scrollIntoView`，而是让页面算「离视口多远」，然后**派发真实 wheel 事件**（eased、多帧、80px/步，`driver/scroll-motion.ts:1-60`）滚过去；wheel 可能被地图/画布 `preventDefault` 吃掉，或者已经到底，于是**回退一次 CDP `DOM.scrollIntoViewIfNeeded`**——这条专门用来绕过站点自己 patch 过的 `Element.prototype.scrollIntoView`（`driver/page-actions.ts:1587-1650`）。取点也讲究：中心点被裁掉时退到元素可见部分的中心（`driver/action-target.ts:150-183`），iframe 里的元素把 `frameElement` 逐层加到顶层坐标再校验每一层视口（`:273-307`）。

**我们的现状**：`el.scrollIntoView({block:'center'})` 之后就取几何中心（`browser.js:1150-1155`、`:1326-1331`）。站点把 `scrollIntoView` 改成平滑滚动/自定义容器时，滚动没发生，我们随后报「滚动之后仍然不在视口内」——错误信息没错，但结论误导。

**建议**（小）：`scrollIntoView` 之后仍不在视口 → 在元素附近派发两三次 wheel，再不行 `DOM.scrollIntoViewIfNeeded`，三选一都失败才报错，并把尝试过的手段写进错误里。附带好处：wheel 能触发虚拟列表/懒加载，`scrollIntoView` 有时不会。

---

## 6. 半个「代码化」：一轮多步的 `webpilot_do`

**他们的核心卖点**是「code base, not CLI base」：一轮脚本里可以写多少个动作就写多少个，只在「结果会改变下一步决策」时才中间观察。SKILL 明确教模型：把动作、等待、快照写在**一轮**里，快照放最后（`skill-body/SKILL.md` 的 "Continuing across rounds"）。

**但要看清代价**：那份 SKILL 有大量篇幅在讲 shell——heredoc 在 PowerShell 里没有、`-e` 的引号被 5.1 吃掉、中文编码坏掉、`.mjs` 文件路径要正斜杠、`await` 报 SyntaxError 多半是 shell 把脚本啃了。这些坑不是 ego lite 的 bug，是「用 shell 当 API」的固有税。它在 DSH 里的接入方式也印证了这点：**只注册 skill provider，不注册工具**（`plugins/ego/dsh/src/index.js:70-88`），agent 自己 bash 调 CLI。

**我们的现状**：一步一个工具调用；`webpilot_eval` 能批量，但默认 `evalPolicy=ask` 要人工批一次（README「Configuration」）。安全上合理，效率上等于把批量路径锁起来了。真实任务里「60 个开关逐个打开」「翻 5 页抓 20 条」这类循环，一步一个回合，按我们自己的经验一步 ≈ 14 秒。

**建议**（中，可先做实验）：加 `webpilot_do`，参数是一个**封闭词汇表**的步骤数组：

```json
{"steps":[
  {"op":"click","index":12},
  {"op":"type","index":15,"text":"…","replace":true},
  {"op":"wait","text":"保存成功","timeoutMs":5000},
  {"op":"snapshot","maxElements":40}
]}
```

服务端顺序执行，每步回 `{op, ok, change, inputArrived, error}`，遇硬错误（stale/遮挡/超时）即停并带上当前快照；不执行任意 JS，所以不需要人工闸。它拿到的是「代码化」八成的收益（少回合、动作贴在一起），避开的是 shell 那套税。做之前先拿 3 个真实任务量一下步数/耗时，别凭感觉。

---

## 7. 每条结果都要有「我在哪」，页面预算要显式

**他们的机制**

- 每轮输出最后一行是**全局状态**：`[7 "trip" ready: p1 "Flights", p3 "Seat map" (new from p1); 9 "notes" finished: p2 "Sign in" (user)]`——space 状态、page 标签、谁开的、还有没有新 tab 没接管（`round-status.ts:1-20`、`:179-249`）。状态读取有 1.5 秒硬 deadline，读不到就写 `unknown (reason)`，绝不拖住收尾（`:60-67`、`:131-178`）。
- 快照首行带身份与预算：`[p1 "Checkout" | budget 4/5]`（`page-model.ts:4194-4212`）。
- 页面是**硬预算**：`newPage()` 超预算不是静默关别人的页，而是报错并把当前页列出来让你自己关（`page-model.ts:4937-4990`）；超过 5 个自己的页会提示复用/关闭（`round-status.ts:67`）；任务结束时 `task.finish({keep:[]})` 显式收尾，**用户的页永远不关**（`page-ledger.ts:17-27` 的 `openedBy`/`createdInTask`、SKILL 的 "Do not close the user's Pages"）。

**我们的现状**：页面身份散在三处、形状还不一样——`click/type/press` 只有 `endAction` 带回的 `url`（`browser.js:1262-1265`），`snapshot` 有 `title`+`url`（`browser.js:1105-1112`），`status` 才有 tab 级信息（`browser.js:336-395`）。模型得自己拼，而且 tab 被换掉/被驱逐时这些字段没有任何「换过了」的标记。`maxTabs`（默认 16）超了会驱逐最久未用的会话 tab，记住 URL、下次调用在同一个 URL 重开（`browser.js:575-600`）。驱逐只发了一个内部 `session-closed/evicted` 事件给面板，**模型侧没有任何提示**：表单填了一半的会话，下次调用的结果里看起来就像什么都没发生过。

**建议**（小）

1. 所有动作结果加三行身份：`{tab, url, title, dialogs?}`（已有 dialogs，补前三个）。
2. 驱逐要**记账**：`evicted[sessionId] = {at, url}`，该会话下次调用时结果里带 `notice: "你的标签页在 12:03 因容量被关闭，已重开在 <url>，未保存的表单内容已丢失"`。这是我们自己 README 里承认的痛点（340 tabs / load 204）的另一半。
3. 面板里人正在输入时，agent 的动作应该有感知：hub 记录 `lastHumanInputAt(sessionId)`，最近 2 秒有人敲键盘/点面板时，动作结果带 `humanActive: true`，或直接 300ms 等待重试一次。他们靠「空间隔离」根治这个问题，我们没有空间，只能显式让位。

---

## 8. 文档与工具描述同源

**他们的机制**

- 入口 SKILL 只有一页，内容就一句「先跑 `ego-browser skill`」；真正的使用指南是**版本化、跟着安装包走**的，由 CLI 原样打印，首尾带哨兵行（`[ego-browser:skill] end of guide v2.3.1`）——哨兵不见了就说明输出被截断，SKILL 教你落盘再读（`docs/ego-browser-skill-command.md`、`skill-body/SKILL.md:1-30`）。
- `help()` 的文档是**从源码 JSDoc 抽的**：构建时用 acorn 解析 SDK，按显式 `PUBLIC_API_SCHEMA` 白名单输出（`help-runtime.ts:1-40`、`public-api-schema.ts:255-300`）。所以签名、参数说明、弃用提示只有一份。
- 弃用不是删，是**一次性提示**（`page-model.ts:938` `deprecationNotice`），老用法还能跑，但会被告知换法。

**我们的现状**：`lib/tools.js` 里 14 段描述、README 的工具表、`docs/INTERFACE.md` 三份手写，改一处忘两处是必然的；没有 `webpilot_help`，模型只能看工具描述。

**建议**（小）

1. 把工具表从 `TOOLS` 定义生成（一个 `scripts/render-tools.mjs`），README/INTERFACE 的表格改成生成区，CI 比对。
2. 加 `webpilot_help`：打印当前版本的工具清单 + 每条的注意事项（从同一份定义渲染），末尾加哨兵行。模型在长会话里被截断/压缩后可以重新对齐，跟他们的 `ego-browser skill` 同一个用途。
3. 工具行为变更时用一次性提示（比如 index → ref），别悄悄改语义。

---

## 9. 错误是教材

值得抄的四个细节：

- **错误分级**：`ElementResolutionError(message, "permanent" | "transient")`（`element-resolver.ts:29`、`:524-530`）。stale ref 是 permanent（重试无用，必须重新快照），遮挡/超时是 transient（可重试）。我们的错误全是字符串，模型只能猜要不要重试。
- **歧义给候选**：不只说「matched 3 elements」，还说每个候选的 tag/role/name/可见/禁用（`element-resolver.ts:1974-1998`）。这直接决定模型下一步能不能一次做对。
- **超时说清「哪一段超时」**：`page.goto` 超时会区分「请求根本没发出去」「发出去了但没 commit」「commit 了但 load 没完成」，并给下一步建议（`page-waits.ts:1045-1063`）。
- **按 host 记超时**：`hostNavigationTimeouts: Map<spaceId\0host, count>` 跨轮保存，同一个 host 连续超时就自动放宽并提示（`page-model.ts:594-600`、`:2214-2230`）。
- 还有一个便宜的小玩意：Node/Page 上下文搞混时，`document is not defined` 会被改写成「heredoc 跑在 Node 里，document 是页面的全局，把代码放进 page.evaluate()」（`page-context-guard.ts:1-40`）。我们的 `webpilot_eval` 报 `ReferenceError: document is not defined` 时也应该这么解释。

**建议**：工具抛错时带上 `{code, retryable, next}`；`wait` 超时区分「选择器没出现」与「出现了但不可见」，并补上 `state: attached/detached` 与一个走同样的 eval 闸的 `waitForFunction`（现在只能等选择器或文本，等「行数 > 0」这种条件得靠猜文案）；导航超时按 host 记账（一个小 Map，进程内即可）。

---

## 10. 对话框：默认 dismiss 是对的，但要留一个「确定」的口

**他们的机制**：`acceptDialog(promptText)` / `dismissDialog()` 是页面 API，弹窗作为动作回执的一部分返回（`receipt.dialog`）。他们专门写了需求单说明难点：**对话框打开时 Chromium 不响应渲染进程命令**，连 `Page.enable` 都会挂；如果一轮脚本结束时对话框还开着，下一轮根本发现不了它，每条命令都超时（`docs/native-javascript-dialog-requirement.md`）。

**我们的现状**：一律 dismiss + 记录（`browser.js:462-475`），永远不 accept。所以「确认删除」「离开未保存页面」这类流程，我们**结构上做不了**——点删除，confirm 被取消，页面没变，模型以为按钮坏了。而由于自动 dismiss 是同步的，我们反而不会踩「渲染进程被弹窗卡住」那个坑，这个取舍要保留。

**建议**（小）：保持默认 dismiss，但允许触发动作时声明「这个 confirm 我要接受」：`webpilot_click({index: 3, acceptDialog: true})`——在 `javascriptDialogOpening` 里对 2 秒内到达的该 session 的对话框 `accept:true`，`prompt` 用 `dialogText` 填。结果里照旧返回 `dialogs: [{type, message, accepted}]`。这样不改变默认安全姿态，只把死路打开一条。

---

## 11. 不要抄的（以及为什么）

| 他们这么做 | 为什么不抄 |
|---|---|
| 原生 C++ snapshot（角色/名字/ref/locator 一次出，含 OOPIF） | 我们是插件 + 原生 Chrome，拿不到。JS 侧逐节点拼 a11y 树要 N 次 CDP 往返，他们自己的需求单都写「per-locator 唯一性校验比 snapshot 本身还贵」（`native-snapshot-ref-requirement.md` "Stable locator correctness"）。我们该做的是扩 `Accessibility.getFullAXTree` 一次取全量再本地匹配，而不是逐节点。 |
| 用 shell + heredoc 当唯一接口 | SKILL 四成篇幅在处理引号/编码/heredoc，这是把环境问题转嫁给模型。DSH 的工具调用已经解决了这层；要学的是「一轮多步」，不是「用 bash 传代码」。 |
| Space = 独立浏览器工作区，人和 agent 各占一套 | 我们的产品前提是**共享一个 profile、一个 tab 一个会话**（登录只做一次）。做空间隔离等于换产品。能借鉴的只有「所有权显式化」（第 7 节第 3 点）。 |
| ref 广告出去就不再校验（性能取舍） | 他们的页面大、locator 多，校验比快照贵；我们页面小，动作前校验一次便宜得多，别为了省几十毫秒把歧义放过去。 |
| 合成鼠标事件兜底 | 静默降级成不受信事件会制造假成功，尤其在登录/支付页。宁可报「输入未到达」。 |
| 轮次状态存在进程里（脚本一退就清） | DSH 的会话生命周期由宿主管，tab 生命周期由我们管；照抄会把状态放错地方。 |

---

## 12. 如果只做三件

1. **ref 身份化（Tier A）+ stale 报错 + `clickText` 歧义报候选**——一天，消灭「静默点错/点空」这一类错。（已落地）
2. **快照自述盲区（iframe/shadow/截断）+ popup 与 download 进动作回执**——三到五天，把两类「结构上做不到」的任务变成能做。
3. **结果带身份 + 驱逐记账 + `webpilot_do`（先实验后落地）**——一到两周，直接减少回合数，并且让「tab 被挤掉」这种事不再无声。

其余的（wheel 滚动、错误分级、文档同源、对话框开口）都是半天级别，随时可以顺手做。

---

## 附：读到的文件

- 机制：`package/ego-browser/src/{page-model,browser-runtime,page-ref-registry,ref-map,ref-state,element-resolver,snapshot-result,round-status,page-ledger,page-discovery,page-context-guard,help-runtime,public-api-schema}.ts`、`src/driver/{action-target,pointer,scroll-motion,page-actions,page-waits,downloads,observe}.ts`
- 需求单：`docs/native-{snapshot-ref,javascript-dialog,sdk-lifecycle,bindings-api}*.md`、`docs/ego-browser-skill-command.md`
- agent 契约：`package/ego-browser/skill-body/SKILL.md`（607 行，版本 2.3.1）、`skills/ego-browser/SKILL.md`
- 测试：`package/ego-browser/scripts/real-browser-e2e/cases/page-{ref-identity,ref-workflows,snapshot-locators,actionability,click-hit-target,oopif,shadow-dom}.mjs`
- 接入：`plugins/ego/{index.js,dsh/src/index.js,cordis.patch.yml}`

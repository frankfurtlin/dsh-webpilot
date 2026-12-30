# 视觉 / LLM 驱动浏览器自动化：三家实现研读

> 研读方式：`git clone --depth 1` 到 `/tmp`，本地 ripgrep + 读源码。**行号以本文写作时的快照为准**。
>
> | 仓库 | 快照 | 备注 |
> |---|---|---|
> | Skyvern | `cab0eed` 2026-11-27 | 当前 main 的 agent 叫 "Task V3 native harness"，代码在 `skyvern/forge/taskv3/`，`ember/` 是编排层 |
> | Midscene | `091ce2d` 2026-11-26 | pnpm monorepo，核心在 `packages/core/src` 与 `packages/shared/src/extractor` |
> | Stagehand | main `97ff3e1` 2026-11-25 | **main 已把"脑子"挪到服务端**（`sdk-ts` 只剩 RPC 客户端），故另读 `v1.9.0`（最后一个完整本地脑）与 `v2.2.0`（视觉被删那版） |
>
> 标注「未验证」的结论是没读到实现、或只看到定义没看到调用点的地方。

---

## 0. 总览（三家的路线差异）

**Skyvern：DOM 优先，视觉按需。** 日常靠 `observe`（DOM 文本 + 整数 ref → 活句柄），视觉只在需要时由 `look()` 现画 set-of-marks（PIL 画框编号 + 同编号 legend）。重投在**动作后 readback** 与终局 judge，产物最厚。

**Midscene：视觉优先。** `aiQuery`/`aiAssert` 默认只给截图，DOM 树可选；模型只说"找什么"，由独立 locate 模型两级落点（先圈搜索区，再在裁剪图上定位）。缓存是"计划 YAML + xpath 重放"。

**Stagehand：折中，a11y 树为骨。** a11y 树清洗后编号即选择器 key，截图只在 vision 模式叠加同编号；v1.9 有 act 缓存 + 有效性校验 + LLM 验证器，v2.2 删视觉、v3 把 act/observe 挪进服务端。

取舍：Skyvern 用"证据"换可靠性，Midscene 用"看图"换通用性，Stagehand 用"a11y 树"换 token——但三家都承认：**编号必须能回到 DOM，否则动作落不下去**。

---

## 1. 视觉与 DOM 怎么合并成"可点击集合"

### 谁做得最好

**Skyvern**——两条通道共用一套编号语义，且编号能回到"活句柄"而不是字符串。**Stagehand** 的"一个编号空间"最干净（图上的号就是 selectorMap 的 key）。

### Skyvern 的机制

- **DOM 通道 `observe`**：给每个元素铸一个整数 ref，映射存内存 —— `skyvern/forge/taskv3/tools.py:15869 _public_ref()` 按 realm（frame）分域登记 `_public_ref_for_js`，动作时 `_resolve_ref()`（`tools.py:25392`）取活句柄。
- **元素本体**：`skyvern/webeye/scraper/domUtils.js:2381 buildElementObject()` —— 先 `ownUniqueId()`（`domUtils.js:1950`）在 DOM 上盖 `unique_id` 属性（帧前缀 + base62 三位计数器，`uniqueId()` `domUtils.js:1919`），再收全部 attributes + interactable + text/children。
- **树构造**：`domUtils.js:2584 buildTreeFromBody()` → `:2636 buildElementTree()`；可见且可交互才成为"元素"，但 table/iframe/svg/shadowRoot/带伪元素的节点即使不可交互也保留以维持结构；`maxElementNumber = 15000`。
- **可操作性判定**：`domUtils.js:1251 isInteractable()` + `:1113 isInteractableInput()`；带 `getHoverStylesMap()`——只在 hover 才出现的元素**保留**为可交互（"看不见但存在"和"看不见且不存在"分开处理）。
- **视觉通道 `look()`**：`tools.py:25031` = 截当前视口 → `_LOOK_ENUM_JS`（`tools.py:5730`）枚举视口内可操作控件（上限 `_LOOK_MAX_MARKS = 60`，`tools.py:5709`）→ 为每个 mark 临时盖 `data-tv3-look=n` 并抓 ElementHandle 存 `_look_manifest`（`tools.py:15324`）→ **服务端 PIL 画框 + 红底白字编号** `_annotate_screenshot()`（`tools.py:5852`）→ 返回 `[图, legend 文本]`，legend 每行 `[n] tag 'label' shows=… placeholder=…`。
- **三个关键细节**：
  1. **只画拿到句柄的号**——枚举与抓句柄之间元素掉了，就从图和 legend 里一起删掉，绝不给出"点不了的点"（`tools.py:25086` 附近的 `kept` 过滤）。
  2. **画完立刻清属性**（`_clear_look_tags()`），不污染页面；marks 是"一次性"的，`data={"marks_renumbered": true}` 告诉 loop 下一轮编号会重排。
  3. **dpr 与缩放合成一个因子**：截图是 device px、rect 是 CSS px，先缩到 `max_width=1024`，再用 `img.width / vw` 一次变换（`_annotate_screenshot` docstring 明说）。

### Stagehand 的机制（v1.9.0）

- a11y 树来自 CDP：`lib/a11y/utils.ts:272 getAccessibilityTree()`（`Accessibility.getFullAXTree`）；`cleanStructuralNodes()`（`:34`）折叠 generic/none、单子节点、负 id 节点；`formatSimplifiedTree()`（`:15`）输出 `[nodeId] role: name` 缩进树。
- 编号 → 选择器：`window.processDom(chunksSeen)`（`lib/dom/process.ts:12`）返回 `{outputString, selectorMap, chunk, chunks}`，`selectorMap: Record<number, string[]>` 是"编号 → 候选 xpath 列表"；反向 `getXPathByResolvedObjectId()`（`a11y/utils.ts:441`）。
- 视觉模式：`lib/vision.ts:107 getAnnotatedScreenshot()` 用 sharp + SVG 合成——红框 + 白底红圈 + 数字（`createElementAnnotation()`），数字即 selectorMap 的 key；`findNonOverlappingNumberPosition()` 防数字互相压。**同一编号既在图上、又在 selectorMap 里**，这是它比我们干净的地方。

### 我们 `webpilot_*` 的缺口

`lib/browser.js:786 snapshot()` 只产出**文本 + box 坐标**：模型要么读编号（看不见图）、要么看图（没有号），两条信息通道无法对齐。`visible()` 只看 rect 与 `visibility/display`，**没有遮挡判定**；`locate()`（`browser.js:898`）`scrollIntoView` 后直接点几何中心——被浮层盖住时点到的是浮层。

### 可落地改动

1. `lib/browser.js` 新增 `annotatedShot(sessionId)`：复用 `readBoxes()`（`lib/fx.js:80`，面板特效已在用的同一份 box），在**第二个离屏 CDP target** 里渲染 `<img src=data:…>` + 绝对定位 div 画框编号，`Page.captureScreenshot` 取回（零依赖；备选：Node `zlib` 手写 PNG 编码器 ~80 行）。
2. `webpilot_screenshot`（`lib/tools.js:282`）加 `marks:true` 参数走它；编号直接复用 snapshot 的 index，不另铸一套。
3. `lib/browser.js:786` 的 `visible()` 之后补一次 `document.elementFromPoint(中心)` 命中测试，被遮挡的元素标 `covered:{tag,label}`：不进编号，但留在清单里（Skyvern 的"存在但点不到"语义）。

---

## 2. 动作后如何验证成功

### 谁做得最好

**Skyvern**——唯一做到**字段级 readback** 与三档判定的，且**fail-closed**。Stagehand v1.9 的验证器是"模型自称完成后复核"，且异常时 fail-open。

### Skyvern 的机制

- **字段类动作**：`skyvern/forge/taskv3/field_commit.py:33 _classify_commit()` —— 动作前后各读一次 `_COMMIT_STATE_KEYS = ("value","checked","selected","pressed")`，分三档：
  - `OK`：状态朝提交方向变了，且目标**恰好重解析到 1 个**元素；
  - `DID_NOT_COMMIT`：能读到状态，但没变 → 明确报"没落地"；
  - `UNVERIFIED`：读不到可提交状态，或提交了但重解析到 n≠1（fail-closed，不冒充成功）。
  文本落地另有 `_typed_text_landed()`：**逐字比较**，`"3"→"03"`、`"abc "→"abc"` 都判失败（注释：判等错了是假成功，判严了只多一次重试）。
- **点击类**：不猜——结果串直接带 `clicked X — now at {url}`（`tools.py:18587`）并附 `page_state_changed`；选择器失效单独一档 `error_class="stale_selector"`（`tools.py` 约 18586），文案明确要求 "Re-observe and act on fresh selectors"。
- **失败后重试**：`tools.py:18540` 只对驱动报 "intercepts pointer events" 的情况重试——先用 composed-tree 探针证明"没有东西盖住它"，再 `force=True` 重点；其它异常原样抛，不做万能重试。
- **终局**：`skyvern/forge/taskv3/goal_check.py` —— `ToolTrail`（默认 `TRAIL_SIZE = 8`）记每条 `TrailEntry{tool, status, content, perception, page_changing, entered, url_before}`；finish 时让 judge LLM 判 `achieved / not_achieved / impossible`。两个防作弊设计：judge **看不到** agent 的 reason 与上报输出；`entered` 值只用于内部核对（"这个值真的被输入过吗"），**不进 prompt**。

### Stagehand 的机制（v1.9.0）

- `lib/inference.ts:26 verifyActCompletion()`：只在模型自称 `completed:true` 时才跑；输入 goal + steps + dom + **整页截图**，输出 `{completed: boolean}`（zod schema、temp 0.1）；解析异常返回 false。
- 但调用侧 `lib/handlers/actHandler.ts:1384` 的 catch 是 "error verifying action completion. **Assuming action completed**" 并 `return true`——验证器自身故障时放行。与 Skyvern 的 fail-closed 正好相反，是可借鉴的反例。
- 验证结果只影响 cache entry 的 `completed` 字段（见 §3）。

### 我们 `webpilot_*` 的缺口

`lib/browser.js:921 click()`、`:1328 type()`、`:1372 press()` 一律返回 `located`（"我点到哪了"），成功与否全靠模型下一步再 `snapshot` 自己看。`webpilot_wait`（`lib/tools.js:206` / `browser.js:1058 waitFor`）是**模型手选**的条件等待，不是动作自带的后置条件——也就是"验证"存在，但从不自动发生。

### 可落地改动

1. `lib/browser.js` 加 `postAction(sessionId, before)`：动作前后取 `{url, title, nodes: document.querySelectorAll('*').length, activeTag}`，返回 `{changed, urlChanged, domDelta}`；`changed:false` 时在 tool 文本尾部加一句"页面无变化——目标可能没点中或需要等待"。
2. `type()`（`browser.js:1328`）收尾读回 `el.value` 与输入串逐字比对，返回 `{value, landed:bool}`（照抄 `_typed_text_landed` 的比较规则）。
3. `locate()`（`browser.js:916`）的 `"element #N is gone"` 补 `errorClass:'stale_index'` 字段，把"元素消失"与"点错"分开，供上层决定重试还是重读。

---

## 3. 自愈与缓存

### 谁做得最好

**Stagehand v1.9**（缓存命中后先**验证**再回放，验证不过就删条目走 LLM）；**Skyvern** 的 ref 解析决策表则是"自愈"的反面正确答案——**宁可不自愈**。

### Stagehand v1.9 的 act 缓存

- **键**：`{url, action, previousSelectors}`（`lib/cache/ActionCache.ts:99 getActionStep()`）。`previousSelectors` 把"走到这一步之前点过哪些选择器"编进 key，避免同一句动作在流程不同位置串味。
- **值**：`ActionEntry{playwrightCommand, componentString, xpaths[], newStepString, completed, previousSelectors}`（`ActionCache.ts:11`）。
- **回放**：`actHandler.ts:743 _runCachedActionIfAvailable()` → `_getValidCachedStepXpath()` 倒序试每个 xpath → `_checkIfCachedStepIsValid_oneXpath()`（`:605`）：
  1. 元素还能被定位到；
  2. 元素当前文本（`componentString`）归一化空白后与缓存**逐字相等**。
  两条都过才回放；任一失败 → `removeActionStep()` 删条目 → 落到 LLM act（这就是"自愈"）。只有 `completed`（经 §2 的验证器）的条目算完整命中。
- **现状**：`v2.2.0` 里 `ActionCache` 变成**只写不读**（全仓无 `getActionStep` 调用点），main/v3 连实现都搬去了服务端——所以"act 缓存"在今天开源 main 上已不可见。

### Skyvern 的 ref 解析决策表

`tools.py:25392 _resolve_ref()` 的注释把整张表写死了（"三个独立缺陷都来自又补了一个 case"）：

| 情形 | 动作 |
|---|---|
| ref 不在最新一次 observe 里 | 报错，**绝不**拿别的条目顶替 |
| 句柄活着 + 唯一 + tag 对 + 记录里的 selector 仍指向它 | 直接操作句柄 |
| 句柄活着，但 tag 或 holder 不符 | **stale 错误，绝不重解析** |
| 句柄不存在/脱离/不再唯一 | 才允许按记住的 selector 重解析，且必须恰好命中 1 个 |

理由写在注释里：位置型 selector 会自己漂到新插入的邻居上，重解析等于把正确元素换成错的。**"重试一次"在这里是危险操作，不是善意。**

### Midscene 的缓存

- `.cache.yaml`（`packages/core/src/agent/task-cache.ts`），两类条目：`plan`（prompt → YAML 工作流）与 `locate`（prompt → `{xpaths}`）。命中 locate 就不调模型，直接按 xpath 定位；`matchPlanCache()`（`:222`）还会校验 YAML 里 `tasks[].flow` 非空，空计划视为 miss。
- 失效：重规划时 `invalidateFailedCacheHitLocates()`（`agent/tasks.ts:498`）把这一批里所有"缓存命中的 locate"标 stale，下次同 prompt **原地替换**，避免脏条目反复中毒（注释指向 issue #2529）。

### 我们 `webpilot_*` 的缺口

`locate()` 失配直接抛错，模型唯一出路是重 snapshot（贵）；没有任何"同一意图复用"；也没有"这个 index 还是原来那个元素吗"的校验（`data-webpilot-index` 是我们自己盖的，节点被替换后属性随之消失，这一点其实比 xpath 安全——但没有显式校验）。

### 可落地改动

1. `lib/browser.js:898 locate()` 失配时：重跑一次 snapshot，按 `{tag, label 全等, box 距离}` 找候选；唯一命中则用新 index 重试一次并在结果里标 `recoveredFrom:N`，否则抛错。
2. 新增 `lib/cache.js`：键 `{url, 意图, previousIndices}`，值 `{index, tag, label, box, ok}`；只缓存**动作成功**的条目，回放前用 label 全等 + box 距离 < 24px 校验（我们没有 `componentString` 那么强的指纹，label+位置是最接近的）。
3. 默认关闭（`WEBPILOT_CACHE=1` 才开），避免给一次性任务增加状态与陈旧风险。

---

## 4. 模型该看什么：token 预算、元素裁剪、多帧

### 谁做得最好

**Stagehand 的"按视口分块"**最实用；**Skyvern 的分层裁剪**最系统；**Midscene 的视觉优先**最省 token 但把成本推给了模型调用次数。

### Skyvern

- **同一棵树三种渲染**（`skyvern/webeye/scraper/scraped_page.py`）：
  - `:408 build_element_tree()` —— trim 后的完整 HTML；
  - `:430 build_economy_elements_tree()` —— 去掉 SVG 等次要元素；
  - `:519 build_lean_elements_tree()` —— 确定性瘦身，四个开关按模板组合：`compress_long_href` / `compress_image_src` / `strip_url_query_strings` / `compress_nonnavigable_href`；不想要内部 ID 就传 `html_need_skyvern_attrs=False`。
- **渲染器** `scraped_page.py:66 json_to_html()`：只保留必要属性；超过 150 字符的 href 换成 `{{_sha256}}` 占位（`context.hashed_href_map` 存回真值），避免 token 被 URL 吃掉。
- **裁剪**：`skyvern/webeye/scraper/scraper.py:1570 trim_element()` / `:1632 trim_element_tree()` / `:1544 _should_keep_unique_id()`。
- **observe 的输出宽度逐字段定**：`tools.py:10339 OBSERVE_DISPLAY_WIDTHS`（label 140 / placeholder 60 / value 100 / invalid 140 / group 200 / text 300 / qualifier 120）；页面侧先保留 2000 字符（`OBSERVE_RETAIN_WIDTH_MIN`），Python 侧**先脱敏再截断**（顺序有讲究：截断在前会让 secret 匹配失效）。
- **look 的预算**：只标视口内、最多 60 个、图缩到 1024 宽；且 `vision_enabled` 才挂这个工具（`build_browser_tools`，`tools.py:15058` docstring：非视觉模型根本不该看到它）。
- **多帧：没有。** 只有"当前视口一帧"；全页信息靠 observe 的文本。

### Stagehand v1.9

- **按视口切块**：`lib/dom/process.ts:609 pickChunk()` —— `chunks = ceil(documentHeight / viewportHeight)`，每次只喂一块，`chunksSeen` 记已看过的，选"离当前滚动位置最近且没看过"的块；块内元素进 `selectorMap`。模型看一块、没找到就下一块。
- a11y 树先清洗再格式化（§1），避免 generic 节点撑爆 prompt。
- **视觉是 fallback**：默认 `useVision: "fallback"`，DOM 找不到元素才升级到截图（`actHandler.ts:1180` 的 `useVision === "fallback"` 分支会先 `window.scrollToHeight(0)` 再重来）。v2.2 干脆删掉视觉（`lib/handlers/actHandler.ts` 文件头："Vision support has been removed from this version"）。

### Midscene

- 默认 `{domIncluded:false, screenshotIncluded:true}`（`packages/core/src/agent/insight.ts:17`）——`aiQuery`/`aiAssert` **只给截图**；要 DOM 时 `domIncluded:'visible-only'`（`agent/tasks.ts:1076`）走 `descriptionOfTree(tree, 200, false, visibleOnly)`。
- DOM 文本是 XML 风格、带 hash `id` 与 rect：`packages/shared/src/extractor/tree.ts:61 descriptionOfTree()`；`truncateText()` 默认 150 字（`:3`），`trimAttributes()`（`:34`）丢掉 `style/htmlTagName/nodeType`。
- **定位不喂整页图**：`packages/core/src/service/index.ts:105 locate()` 先 `resolveLocateSearchArea()` 圈一块区域，再 `AiLocateElement` 在裁剪图上找——两级注意力，等于用两次便宜调用换一次高分辨率定位。

### 我们 `webpilot_*` 的缺口

`snapshot` 固定"80 元素窗口 + 4000 字文本 + 全页 blocks"一次全给：没有分块、没有视口优先、没有"只要元素不要正文"的开关；排序是 DOM 顺序，不是视觉/相关性顺序；模型不知道"还有 N 个在窗口外、要翻页"（返回里有 `total`/`offset`，但工具说明没讲）。

### 可落地改动

1. `lib/browser.js:786` 加 `view:'viewport'|'page'`（默认 viewport）与 `includeText`（默认 true）；viewport 下先按 `box` 与视口相交过滤，再按 y→x 排序。
2. 返回里补 `hint` 字段：`"还有 {total-offset-limit} 个元素未返回，用 offset 翻页"`（现在模型看不出要翻页）。
3. `lib/tools.js:126` 的 description 把"先 snapshot(viewport)，不够再 offset"写成明确流程，而不是让模型猜。

---

## 5. 人机协作：什么时候交人、交人后怎么恢复

### 谁做得最好

**Skyvern**——唯一把"等人"当成**资源**来记账的。我们的 `lib/human.js` + `loginState()` 其实已经是同一档，缺的是记账与"恢复上下文"。

### Skyvern

- **交人时的结构**：`skyvern/forge/sdk/ember/ask_user.py` 的 `QuestionInput{prompt, choices[{text, recommended, detail_prompt}]}`——带**推荐项**，且"选这个还需要补充什么"用 `detail_prompt` 表达，避免来回追问。
- **等待记账**：`skyvern/forge/sdk/ember/human_input_wait.py` 的 `HumanInputWait` 记 `count / started_at / deadline / kinds(question|credential) / attended_spans（人实际在等的区间） / grace_used`；`CHARGED_WAIT_BACKSTOP_GRACE_SECONDS = 30` 是兜底——**等待计入 turn 预算**，超预算后靠 backstop 让工具返回、turn 收尾，而不是无限挂着。
- 凭证单独一路（`credential_pause.py`），不与普通提问混在一起。

### 我们

- `lib/human.js` `HumanBroker`：每 session 一个 pending、`expiresAt`、超时。
- `lib/browser.js:1204 loginState({before})`：用 cookie 差分 + 账号导航文案判断是否登录，判断不出返回 `null`（不猜）。
- **缺口**：① 交还之后模型不知道"人在这段时间改了什么"，只能重 snapshot；② 等待不计入任何预算；③ `instruction` 是自由文本，没有"推荐项"结构。

### 可落地改动

1. `webpilot_ask_human` 返回值补 `{loginState, urlBefore, urlAfter, changed}`：交接前记 url + 关键 cookie 指纹，返回后自动跑一次 `loginState` 与 url 比对（逻辑放 `browser.js`，`human.js` 只透传）。
2. 返回时附"变更摘要"：若 url 或 DOM 指纹变了，直接给新 snapshot 的头部（title/url/前 10 个元素），省掉一轮重读。
3. `instruction` 支持 `choices[]`（照 `QuestionChoiceInput`），面板渲染成按钮。

---

## 6. 可观测性：一次任务留下什么

### 谁做得最好

**Skyvern**——产物是"给人排障用的证据"，不是日志。**Midscene** 的报告最像"测试报告"，能回答"模型当时看到什么、原始返回是什么、花了多少 token"。

### Skyvern

- `skyvern/forge/taskv3/turn_dom.py TurnDomCapture`：在每一轮模型调用**期间**抓"这一轮决策所基于的那份 DOM"（不是动作后的），2 秒上限（`TURN_DOM_CAP_SECONDS`）、sha256 去重（状态 `stored / deduped / skipped`）、按 step 存 artifact，并进 metrics（`dom_wait_seconds` / `dom_bytes`）。这是"模型当时看到的到底是什么"的原始证据——排障时最值钱的一份。
- `skyvern/forge/taskv3/target_label.py`：给 run timeline 的每一行造"动作标签"——固定词表 + 元素可见名（仅在通过凭证形状过滤与 secret 匹配后）；名字长度到达 `TARGET_NAME_CAP = 400` 就视为"页面文本"而非名字**直接丢弃**（防止截断后的 secret 逃过匹配）。
- 其它产物：`skyvern/webeye/browser_artifacts.py`、`skyvern/forge/sdk/ember/outcome_verification_trace.py`、`ember/build_test_outcome.py`（solver receipts / challenge effects）。

### Midscene

- `packages/core/src/report-generator.ts:122 ReportGenerator` + `dump/execution-recorder.ts`：一次任务 = `executions` 数组，每条 `ExecutionTask`（type/subType/param/log/thought/usage/duration）+ 截图；截图两种模式 `inline` 或 `directory`（`screenshots/` 目录，`ReportImageStore` 按 id 去重）。
- 每个 AI 调用都有 dump：`{userQuery, matchedElement, taskInfo{rawResponse, rawAssistantOutput, usage, durationMs, searchArea}, error, deepLocate}`（`service/index.ts:105` 的 `createServiceDump`）。
- HTML 模板外置（`report-html-template.ts` 仅 4 行，内容来自模板文件）。

### 我们

`fx` 事件只进面板、不落盘；`screencast` 只推流不录制；没有 trace、没有截图序列、没有"模型当时看到什么"的记录。e2e 目录下的 `shots/` 是测试产物，不是运行产物。

### 可落地改动

1. 新增 `lib/trace.js`：把 `fx` 事件 + 每次工具调用（name/args 摘要/result 摘要/耗时/errorClass）+ snapshot 头部写成 `runs/<sessionId>/trace.jsonl`，默认开（体积小）。
2. 截图落盘：`webpilot_screenshot` 与**动作失败时**各存一张到 `runs/<sessionId>/shots/NN-<tool>.png`（序号 + 工具名，照 `turn_dom` 的"按 step 存"）。
3. `lib/tools.js` 每个工具结果附 `tracePath`，让模型和人都能回指同一份证据。

---

## 7. 如果只能抄一件事

**抄 Skyvern 的 `look()` 三件套：截图 + 服务端画的编号框 + 同编号 legend 文本，编号复用 `webpilot_snapshot` 的 index。**

理由：

1. **投入产出比最高。** 我们已经有编号（`data-webpilot-index`）、有 box（`lib/fx.js:80` 的 `readBoxes`，面板特效已在用）、有截图（`browser.js:1423`）。缺的只是"把号画到图上"这一步——Skyvern 用 ~60 行 PIL，我们零依赖可用离屏 CDP target 或 `zlib` 手写 PNG。
2. **它一次修掉三个问题**：模型不用再"读 box 坐标猜位置"；`click(index)` 的编号第一次有了视觉锚点（点错了模型自己能看出来）；截图与 snapshot 变成同一套坐标语义（§1 与 §4 一起解决）。
3. **§2 的验证与 §3 的缓存都要求"同一编号空间"才成立**：没有它，断言只能靠文本比对，缓存只能靠选择器字符串——而选择器字符串正是 Skyvern 用整张决策表证明"不可信"的东西。

**明确不抄的三件**（以及为什么）：

| 不抄 | 原因 |
|---|---|
| Stagehand 的 act 缓存 | 键依赖 `previousSelectors`，我们的工具是无状态 index；且它自己在 v2.2 就把读取端删了 |
| Skyvern 的 goal judge | 多一次 LLM 调用 + 需要"目标"概念，我们的工具层没有 goal |
| Midscene 的 plan/locate 双模型 | 需要独立的小模型做 grounding，我们只有一个模型；但它的"先圈搜索区再定位"值得在**单模型内**用裁剪图模拟 |

---

## 附：未验证清单

- Skyvern `domUtils.js:726 getBlockElementUniqueID()`（遮挡判定）**只找到定义，没找到当前 build 里的调用点**——它是否真的参与元素树构造，未验证。
- Skyvern 是否有跨 run 的 action cache：**未发现**（只看到 run 内的 ref/handle 机制）。
- Midscene 报告里是否在截图上画元素框：只确认了截图存储与 dump，`dump/report-image-export.ts` 未读。
- Stagehand main(v3) 的 act/observe 服务端实现不在开源仓库内，**无法读**；本文对 Stagehand 的结论全部来自 v1.9.0 / v2.2.0。
- Midscene 的人机协作：**未发现** HITL 相关实现（可能不存在）。

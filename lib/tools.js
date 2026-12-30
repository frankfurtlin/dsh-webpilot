/**
 * The model-facing tool set.
 *
 * Every tool works on **the calling session's own tab**: the handler reads the
 * session id off its execution context, so the model never has to know that
 * sessions exist, and two sessions can never steer each other's page. They do
 * share the Chrome profile — and therefore the login state — on purpose.
 *
 * Every action is mirrored to the person in front of the DSH Web UI. The
 * plugin's right-sidebar panel plays a matching effect — the spider cursor
 * flying to a target, a click ripple, typing, a page read, a scroll sweep, a
 * navigation glitch — before the real CDP command is sent, so the human can
 * follow the agent live and take the tab over when it hits something only a
 * human can do. Effects are cosmetic: they never change what the page does.
 *
 * Names are prefixed `webpilot_` so they cannot collide with another browser
 * suite a deployment may install (e.g. a `browser_*` set driving the user's own
 * browser); a duplicate tool name aborts plugin load. The prefix is also what
 * the `browser-use` skill routes on, so keep the two in step.
 *
 * Registration is lazy (see `./lazy.js`): nothing here is published until the
 * `browser-use` skill has been invoked, so this module *builds* the suite and
 * the caller decides when it goes live.
 *
 * @module dsh-webpilot/tools
 */

import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from './define-tool.js'
import { resolveCallPolicy } from './policy.js'

/** Canonical values must be lossless JSON: drop `undefined` and functions. */
const clean = (value) => JSON.parse(JSON.stringify(value ?? null))

/** Render one canonical value as a single text block. */
const asText = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, undefined, 1) }]

/** Unconstrained JSON output plus the plugin's own text projection. */
const jsonOutput = () => ({ schema: { type: 'json' }, render: (_args, value) => asText(value) })

/**
 * The session a tool call belongs to.
 *
 * `exec.agent` is absent on agentless dispatches (service-internal, UI, command
 * paths), and a browser without an owner would be shared state again — so that
 * case is an error rather than a silent fallback.
 */
function sessionOf(exec) {
  const sessionId = exec?.agent?.id
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('webpilot_* tools require a calling agent session; this call has no owning session')
  }
  return sessionId
}

/** 元素清单里链接的展示形式：太长就截断，路径足够判断是哪条链接。 */
function shortenHref(href) {
  const text = String(href)
  return text.length > 110 ? `${text.slice(0, 107)}…` : text
}

/** Human-readable snapshot: header, numbered inventory, then page text. */
export function formatSnapshot(value) {
  const lines = []
  if (value.title !== undefined || value.url !== undefined) lines.push(`${value.title ?? ''}`.trim(), `${value.url ?? ''}`.trim(), '')
  if (Array.isArray(value.elements) && value.elements.length > 0) {
    // 窗口 != 全页：`total` 是页面上的真实总数，`indexed` 是拿到 ref 的个数（有 800 上限）。
    // 三个数都要说，否则模型会把「窗口」「已编号」「整页」当成一回事。
    const total = Number.isFinite(value.total) ? value.total : value.elements.length
    const indexed = Number.isFinite(value.indexed) ? value.indexed : total
    const capped = value.capped === true || indexed < total
    const offset = Number.isFinite(value.offset) ? Math.max(0, value.offset) : 0
    const shown = value.elements.length
    const more = Math.max(0, indexed - offset - shown)
    const windowInfo = capped
      ? `窗口 ${offset + 1}-${offset + shown} / 已编号 ${indexed} 个，页面共 ${total} 个（超出部分请滚动或缩小范围再看）`
      : total > shown
        ? `窗口 ${offset + 1}-${offset + shown} / 共 ${total} 个${more > 0 ? `，还有 ${more} 个未列出（webpilot_snapshot offset=${offset + shown} 看下一页）` : ''}`
        : `共 ${total} 个`
    lines.push(`可交互元素 (${shown} 个，${windowInfo}):`)
    for (const element of value.elements) {
      lines.push(formatElementLine(element))
    }
    lines.push('')
  }
  // 盲区要明说：跨域 iframe 里的控件不在元素清单里，模型不该以为「页面就这些」。
  if (value.frames !== undefined && Number(value.frames?.unreadable ?? 0) > 0) {
    const sources = (Array.isArray(value.frames.crossOrigin) ? value.frames.crossOrigin : [])
      .filter((src) => typeof src === 'string' && src !== '')
      .slice(0, 3)
    const list = sources.length > 0 ? `（${sources.join('，')}）` : ''
    lines.push(
      `注意：页面里还有 ${value.frames.unreadable} 个跨域 iframe，里面的内容这里读不到${list}；需要时用 webpilot_screenshot 看，或直接 webpilot_navigate 到它的 src。`,
      '',
    )
  }
  if (typeof value.text === 'string' && value.text !== '') {
    const textTotal = Number.isFinite(value.textTotal) ? value.textTotal : value.text.length
    if (textTotal > value.text.length) {
      lines.push(`页面正文（已截断：全文 ${textTotal} 字，这里 ${value.text.length} 字）:`, value.text)
    } else {
      lines.push('页面正文:', value.text)
    }
  }
  return lines.join('\n')
}

/** One readable element row, shared by full snapshots and diffs. */
function formatElementLine(element) {
  const bits = [`[${element.index}]`, `<${element.tag}>`]
  if (element.type !== undefined && element.type !== null) bits.push(`type=${element.type}`)
  if (element.label !== undefined && element.label !== '') bits.push(`"${element.label}"`)
  if (element.href !== undefined && element.href !== '') bits.push(`→ ${shortenHref(element.href)}`)
  if (element.value !== undefined && element.value !== '') bits.push(`值="${element.value}"`)
  if (element.disabled === true) bits.push('(disabled)')
  if (typeof element.frame === 'string' && element.frame !== '') bits.push(`(帧 ${element.frame})`)
  return `  ${bits.join(' ')}`
}

/** Render a snapshot diff compactly; fall back to a full snapshot if absent. */
export function formatSnapshotDiff(value) {
  if (value?.diff === undefined) return formatSnapshot(value)
  const diff = value.diff
  const elements = diff.elements ?? {}
  const added = Array.isArray(elements.added) ? elements.added : []
  const changed = Array.isArray(elements.changed) ? elements.changed : []
  const removed = Array.isArray(elements.removed) ? elements.removed : []
  const text = diff.text ?? {}
  const addedText = Array.isArray(text.added) ? text.added : []
  const removedText = Array.isArray(text.removed) ? text.removed : []
  const lines = []
  if (value.title !== undefined || value.url !== undefined) lines.push(`${value.title ?? ''}`.trim(), `${value.url ?? ''}`.trim(), '')
  const addedTotal = Number.isFinite(elements.addedTotal) ? elements.addedTotal : added.length
  const changedTotal = Number.isFinite(elements.changedTotal) ? elements.changedTotal : changed.length
  const removedTotal = Number.isFinite(elements.removedTotal) ? elements.removedTotal : removed.length
  const textAddedTotal = Number.isFinite(text.addedTotal) ? text.addedTotal : addedText.length
  const textRemovedTotal = Number.isFinite(text.removedTotal) ? text.removedTotal : removedText.length
  lines.push(`相对上次快照：新增元素 ${addedTotal}，变更 ${changedTotal}，移除 ${removedTotal}；正文新增 ${textAddedTotal} 行，移除 ${textRemovedTotal} 行。`)
  if (text.available === false && typeof text.note === 'string') lines.push(`正文对比不可用：${text.note}`)
  if (diff.unchanged === true) {
    lines.push('无可见变化。')
    return lines.join('\n')
  }
  if (added.length > 0) {
    lines.push(addedTotal > added.length ? `新增元素（显示 ${added.length}/${addedTotal}）:` : `新增元素 (${addedTotal}):`)
    for (const element of added) lines.push(formatElementLine(element))
  }
  if (changed.length > 0) {
    lines.push(changedTotal > changed.length ? `变更元素（显示 ${changed.length}/${changedTotal}）:` : `变更元素 (${changedTotal}):`)
    for (const element of changed) {
      const fields = Array.isArray(element.changedFields) && element.changedFields.length > 0
        ? ` (改: ${element.changedFields.join(',')})`
        : ''
      lines.push(`${formatElementLine(element)}${fields}`)
    }
  }
  if (removed.length > 0) {
    lines.push(removedTotal > removed.length ? `已移除（显示 ${removed.length}/${removedTotal}）:` : `已移除 (${removedTotal}):`)
    for (const element of removed) {
      lines.push(`  [${element.index}] <${element.tag}>${element.label !== '' && element.label !== undefined ? ` "${element.label}"` : ''}${typeof element.frame === 'string' && element.frame !== '' ? ` (帧 ${element.frame})` : ''}`)
    }
  }
  if (addedText.length > 0) {
    lines.push(textAddedTotal > addedText.length ? `正文新增（显示 ${addedText.length}/${textAddedTotal} 行）:` : `正文新增 (${textAddedTotal} 行):`)
    for (const line of addedText) lines.push(`  + ${line}`)
  }
  if (removedText.length > 0) {
    lines.push(textRemovedTotal > removedText.length ? `正文移除（显示 ${removedText.length}/${textRemovedTotal} 行）:` : `正文移除 (${textRemovedTotal} 行):`)
    for (const line of removedText) lines.push(`  - ${line}`)
  }
  if (text.changed === true && addedText.length === 0 && removedText.length === 0) {
    lines.push('正文发生变化（可能只是行顺序或空白变化）。')
  }
  return lines.join('\n')
}

/**
 * Build every tool this plugin registers.
 *
 * @param deps - browser manager, human broker, screencast hub, config, and the
 *   optional attachment service used to hand screenshots back to the model.
 * @returns tool definitions to register inside one effect.
 */
export function defineTools({
  manager,
  human,
  hub,
  config,
  getAttachments,
  logger,
  getPanelAvailable = () => true,
  getPanelState,
  getPresetId,
  telemetry,
}) {
  /** eval 的结果上限：再大就不是"看一眼"，而是要模型别把上下文打满。 */
  const MAX_EVAL_CHARS = 40_000
  const MAX_BATCH_STEPS = 20
  const MAX_BATCH_WAIT_MS = 120_000
  const MAX_BATCH_RESULT_CHARS = 24_000
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** Resolve per-session/preset policy; failures keep the global config. */
  const policyFor = (exec, sessionId) => {
    let presetId
    if (typeof getPresetId === 'function') {
      try { presetId = getPresetId(exec) } catch { presetId = undefined }
    }
    const policy = resolveCallPolicy(config, { sessionId, presetId })
    // Inside one batch, intermediate receipts are collapsed into a single
    // final state; per-step snapshots would multiply work and output.
    if (exec?.__webpilotBatchStep === true) policy.actionReceipts = 'off'
    return policy
  }

  /** Panel availability for one conversation, not just the host server. */
  const panelStateOf = (sessionId) => {
    if (typeof getPanelState === 'function') {
      try {
        const state = getPanelState(sessionId)
        if (state !== null && typeof state === 'object') {
          return {
            available: state.available !== false,
            connections: Number(state.connections) || 0,
            watching: Number(state.watching) || 0,
          }
        }
      } catch {
        /* fall through to the server-level answer */
      }
    }
    const available = (() => {
      try { return getPanelAvailable() === true } catch { return false }
    })()
    return { available, connections: available ? 1 : 0, watching: available ? 1 : 0 }
  }

  /** A small public element shape for compact receipts. */
  const slimElement = (element, includeLinks) => ({
    index: element.index,
    tag: element.tag,
    ...(element.type !== undefined && element.type !== null && element.type !== '' ? { type: element.type } : {}),
    ...(element.label !== undefined && element.label !== '' ? { label: element.label } : {}),
    ...(element.value !== undefined && element.value !== null && element.value !== '' ? { value: element.value } : {}),
    ...(element.disabled === true ? { disabled: true } : {}),
    ...(typeof element.frame === 'string' && element.frame !== '' ? { frame: element.frame } : {}),
    ...(includeLinks && typeof element.href === 'string' && element.href !== '' ? { href: element.href } : {}),
  })

  const actionReceiptsEnabled = (policy) => (policy.actionReceipts ?? config.actionReceipts ?? 'compact') !== 'off'

  /** Compact state summarised from either a diff snapshot or a full one. */
  const compactState = (view, policy, { textLimit, elementLimit }) => {
    const state = { url: view.url, title: view.title }
    if (view.diff !== undefined) {
      const diff = view.diff
      if (diff.unchanged === true) return { ...state, unchanged: true }
      const elements = diff.elements ?? {}
      const added = Array.isArray(elements.added) ? elements.added : []
      const changed = Array.isArray(elements.changed) ? elements.changed : []
      const removed = Array.isArray(elements.removed) ? elements.removed : []
      const text = diff.text ?? {}
      return {
        ...state,
        elements: {
          added: added.slice(0, 8).map((element) => slimElement(element, policy.snapshotLinks === true)),
          changed: changed.slice(0, 8).map((element) => ({
            ...slimElement(element, policy.snapshotLinks === true),
            ...(Array.isArray(element.changedFields) && element.changedFields.length > 0
              ? { changedFields: element.changedFields }
              : {}),
          })),
          removed: removed.slice(0, 8),
          ...(Number(elements.addedTotal) > 8 ? { addedTotal: elements.addedTotal } : {}),
          ...(Number(elements.changedTotal) > 8 ? { changedTotal: elements.changedTotal } : {}),
          ...(Number(elements.removedTotal) > 8 ? { removedTotal: elements.removedTotal } : {}),
        },
        text: text.available === false
          ? { available: false }
          : {
            added: (Array.isArray(text.added) ? text.added : []).slice(0, 10),
            removed: (Array.isArray(text.removed) ? text.removed : []).slice(0, 10),
            ...(Number(text.addedTotal) > 10 ? { addedTotal: text.addedTotal } : {}),
            ...(Number(text.removedTotal) > 10 ? { removedTotal: text.removedTotal } : {}),
          },
      }
    }
    const elements = Array.isArray(view.elements) ? view.elements : []
    const shown = elements.slice(0, elementLimit).map((element) => slimElement(element, policy.snapshotLinks === true))
    const text = typeof view.text === 'string' ? view.text.slice(0, textLimit) : ''
    return {
      ...state,
      total: view.total,
      indexed: view.indexed,
      ...(view.capped === true ? { capped: true } : {}),
      ...(text !== '' ? { text, ...(text.length < (view.textTotal ?? text.length) ? { textTotal: view.textTotal } : {}) } : {}),
      ...(shown.length > 0 ? { elements: shown } : {}),
    }
  }

  /**
   * Attach a compact page state to an action receipt (A0).
   *
   * Uses the manager's snapshot diff when possible, so unchanged state is one
   * short marker and changed state lists only new/changed/removed elements and
   * text lines. The snapshot is internal (`emitFx:false`) and bounded.
   */
  const attachReceiptState = async (sessionId, policy, result, { always = false } = {}) => {
    if (!actionReceiptsEnabled(policy)) {
      telemetry?.recordReceipt({ included: false })
      return result
    }
    if (!always && result.changed !== true && result.navigated !== true) {
      telemetry?.recordReceipt({ included: false })
      return result
    }
    const textLimit = Math.max(80, Math.min(2_000, Number(config.actionReceiptMaxChars ?? 700)))
    const elementLimit = Math.max(1, Math.min(50, Number(config.actionReceiptMaxElements ?? 20)))
    try {
      const view = await manager.snapshot(sessionId, {
        diff: true,
        maxChars: textLimit,
        maxElements: elementLimit,
        includeLinks: policy.snapshotLinks === true,
        emitFx: false,
        // A receipt is an internal observation. Overwriting the tracked
        // snapshot would shrink the next user diff's text window to the
        // receipt budget and hide changes the receipt itself truncated.
        track: false,
      })
      const state = compactState(view, policy, { textLimit, elementLimit })
      telemetry?.recordReceipt({ included: true, bytes: JSON.stringify(state).length })
      return { ...result, state }
    } catch (error) {
      logger?.debug?.(`action receipt state failed: ${error.message}`)
      telemetry?.recordReceipt({ included: false })
      return result
    }
  }

  /** 超大结果截断成一段预览，并说明被截了。 */
  function boundResult(value, limit = MAX_EVAL_CHARS) {
    let text
    try {
      text = JSON.stringify(value)
    } catch (error) {
      return value
    }
    if (text === undefined || text.length <= limit) return value
    return { truncated: true, totalChars: text.length, preview: text.slice(0, limit) }
  }

  /** eval 的授权：默认每个会话问人一次，问过一次就记下来。 */
  const evalGrants = new Set()

  const screenshotRefs = new Map()
  let screenshotSequence = 0
  const askHumanTimeoutMs = Math.max(10_000, (config.askHumanTimeoutSeconds ?? 600) * 1000)

  const status = defineTool({
    name: 'webpilot_status',
    description:
      "Report this session's WebPilot tab and browser state (running, URL/title, profile). Call it first when unsure.",
    parameters: {},
    output: jsonOutput(),
    execute: async (_args, exec) => clean(await manager.status(sessionOf(exec))),
  })

  const navigate = defineTool({
    name: 'webpilot_navigate',
    description:
      "Open a URL in this session's tab (starts the browser if needed). Returns a compact receipt: url/title, readyState, loading/incomplete, elapsedMs, plus a compact page state. Loads are capped by navigateTimeoutMs (default 8s); pass timeoutMs for a slower site.",
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute http(s) URL to open.' },
      newTab: { type: 'boolean', description: 'Open in a fresh tab instead of reusing the current one.' },
      timeoutMs: { type: 'number', description: 'Load wait budget in ms (1000–30000); default from config.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://')
      const policy = policyFor(exec, sessionId)
      const options = {
        timeoutMs: args.timeoutMs ?? policy.navigateTimeoutMs ?? config.navigateTimeoutMs,
      }
      const result = args.newTab === true
        ? await manager.replaceTab(sessionId, url, options)
        : await manager.navigate(sessionId, url, options)
      telemetry?.recordNavigation({
        waitedMs: result.elapsedMs,
        incomplete: result.incomplete === true,
        failed: result.error !== undefined,
      })
      return clean(await attachReceiptState(sessionId, policy, result, { always: true }))
    },
  })

  const snapshot = defineTool({
    name: 'webpilot_snapshot',
    description:
      "Read the page as title/URL, numbered interactive elements and visible text. Numbers are stable refs; a replaced element fails as stale instead of clicking a neighbour. Modes: full (default), compact (smaller view), diff (only changes since the tracked snapshot).",
    parameters: {
      maxChars: { type: 'number', description: 'Truncate the page text at this many characters.' },
      maxElements: { type: 'number', description: 'Elements to list (default 80). Indexing still covers the page up to 800 refs.' },
      offset: { type: 'number', description: 'Skip this many elements to page through a long inventory.' },
      includeClickables: { type: 'boolean', description: 'Also index cursor:pointer role-less divs (portals, custom menus).' },
      includeLinks: { type: 'boolean', description: 'Include absolute link hrefs. Default false to save context; set true when the URL is the target.' },
      mode: { type: 'string', enum: ['full', 'compact', 'diff'], description: 'full (default), compact (smaller), diff (only changed refs/text since the last tracked snapshot).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => asText(value?.diff !== undefined ? formatSnapshotDiff(value) : formatSnapshot(value)),
    },
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const policy = policyFor(exec, sessionId)
      const mode = args.mode === 'compact' || args.mode === 'diff' ? args.mode : 'full'
      const configuredChars = policy.snapshotMaxChars ?? config.snapshotMaxChars ?? 4_000
      const configuredElements = policy.maxElements ?? config.maxElements ?? 80
      const maxChars = args.maxChars !== undefined
        ? args.maxChars
        : mode === 'compact' ? Math.min(configuredChars, 1_200) : configuredChars
      const maxElements = args.maxElements !== undefined
        ? args.maxElements
        : mode === 'compact' ? Math.min(configuredElements, 40) : configuredElements
      const includeLinks = args.includeLinks !== undefined
        ? args.includeLinks === true
        : policy.snapshotLinks === true
      return clean(
        await manager.snapshot(sessionId, {
          maxChars,
          maxElements,
          offset: args.offset,
          includeClickables: args.includeClickables === true,
          includeLinks,
          diff: mode === 'diff',
        }),
      )
    },
  })

  const click = defineTool({
    name: 'webpilot_click',
    description:
      "Click a snapshot ref, visible text, or page x/y with real input events. Refuses covered/disabled targets by naming the blocker; returns {changed, navigated, mutations}, any dialogs/downloads/newTabs, and a compact page state when changed. A stale ref is retried once only when the same role+name and row/control context match uniquely.",
    parameters: {
      index: { type: 'number', description: 'Snapshot ref.' },
      text: { type: 'string', description: 'Visible label (exact first, then substring); multiple matches are refused with refs.' },
      acceptDialog: { type: 'boolean', description: 'Accept the first JS confirm/prompt for 3s (default dismiss).' },
      dialogText: { type: 'string', description: 'Answer for an accepted prompt().' },
      x: { type: 'number', description: 'Page x coordinate, for targets with no usable DOM node.' },
      y: { type: 'number', description: 'Page y coordinate (with x).' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
      clicks: { type: 'number', description: '1 (default) or 2 for double-click.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const button = args.button === 'right' || args.button === 'middle' ? args.button : 'left'
      const clicks = Number(args.clicks) === 2 ? 2 : 1
      const dialogs = {
        acceptDialog: args.acceptDialog === true,
        dialogText: typeof args.dialogText === 'string' ? args.dialogText : '',
      }
      const policy = policyFor(exec, sessionId)
      let result
      if (typeof args.index === 'number') result = await manager.click(sessionId, args.index, { button, clicks, ...dialogs })
      else if (typeof args.text === 'string' && args.text !== '') result = await manager.clickText(sessionId, args.text, { button, clicks, ...dialogs })
      else if (typeof args.x === 'number' && typeof args.y === 'number') result = await manager.clickAt(sessionId, args.x, args.y, { button, clicks, ...dialogs })
      else throw new Error('provide index, text, or x+y')
      return clean(await attachReceiptState(sessionId, policy, result))
    },
  })

  const drag = defineTool({
    name: 'webpilot_drag',
    description:
      "Real press-move-release drag for sliders, CAPTCHAs, carousels and sortable lists. Use page coordinates x1,y1→x2,y2 or a ref plus dx/dy; reports changed/navigated.",
    parameters: {
      x1: { type: 'number', description: 'Start x (with y1).' },
      y1: { type: 'number', description: 'Start y.' },
      x2: { type: 'number', description: 'End x (with y2).' },
      y2: { type: 'number', description: 'End y.' },
      index: { type: 'number', description: 'Start from this ref centre instead of x1/y1.' },
      dx: { type: 'number', description: 'Horizontal offset from the ref.' },
      dy: { type: 'number', description: 'Vertical offset from the ref.' },
      steps: { type: 'number', description: 'Intermediate moves (default 12, 2–60).' },
      durationMs: { type: 'number', description: 'Total duration in ms (default 420).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      let from
      let to
      if (typeof args.index === 'number') {
        const located = await manager.locate(sessionId, args.index)
        from = { x: located.x, y: located.y }
        to = { x: Math.round(located.x + Number(args.dx ?? 0)), y: Math.round(located.y + Number(args.dy ?? 0)) }
      } else if ([args.x1, args.y1, args.x2, args.y2].every((value) => typeof value === 'number')) {
        from = { x: args.x1, y: args.y1 }
        to = { x: args.x2, y: args.y2 }
      } else {
        throw new Error('webpilot_drag needs x1,y1,x2,y2 (page coordinates) or index plus dx,dy')
      }
      return clean(await manager.drag(sessionId, from, to, { steps: args.steps, durationMs: args.durationMs }))
    },
  })

  const wait = defineTool({
    name: 'webpilot_wait',
    description:
      "Wait until a CSS selector or visible text appears (or disappears with gone:true). Polls every 200ms; default 5s, cap 120s. A timeout returns matched:false and a hint instead of throwing.",
    parameters: {
      selector: { type: 'string', description: 'CSS selector to wait for.' },
      text: { type: 'string', description: 'Visible text to wait for.' },
      gone: { type: 'boolean', description: 'Wait until it disappears.' },
      timeoutMs: { type: 'number', description: 'Max wait in ms (default 5000, cap 120000).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const policy = policyFor(exec, sessionId)
      return clean(
        await manager.waitFor(sessionId, {
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
          gone: args.gone === true,
          timeoutMs: args.timeoutMs ?? policy.waitDefaultTimeoutMs,
        }),
      )
    },
  })

  const type = defineTool({
    name: 'webpilot_type',
    description:
      "Focus a ref and insert text (works with React/Vue inputs). Returns the field value after typing and a compact state if something changed. Set submit:true to press Enter; use replace:true to clear old content first.",
    parameters: {
      index: { type: 'number', required: true, description: 'Field ref from a snapshot.' },
      text: { type: 'string', required: true, description: 'Text to insert.' },
      submit: { type: 'boolean', description: 'Press Enter after typing.' },
      replace: { type: 'boolean', description: 'Clear the field first (use when it already has content).' },
      acceptDialog: { type: 'boolean', description: 'Accept the first JS confirm/prompt for 3s (default dismiss).' },
      dialogText: { type: 'string', description: 'Answer for an accepted prompt().' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const policy = policyFor(exec, sessionId)
      const result = await manager.type(sessionId, args.index, String(args.text), {
          submit: args.submit === true,
          replace: args.replace === true,
          acceptDialog: args.acceptDialog === true,
          dialogText: typeof args.dialogText === 'string' ? args.dialogText : '',
        })
      return clean(await attachReceiptState(sessionId, policy, result))
    },
  })

  const evaluate = defineTool({
    name: 'webpilot_eval',
    description:
      "Run JavaScript in the page and return JSON (awaits promises). Use for storage, same-origin APIs, or DOM work the other tools cannot express. Runs with the page's cookies: never interpolate untrusted page text. Default approval ask is per session and fails fast when no panel is watching; unattended presets should use snapshot/click or override evalPolicy. Results cap at 40k chars.",
    parameters: {
      expression: { type: 'string', required: true, description: 'JS expression or async IIFE; result must be JSON-serialisable.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const policy = policyFor(exec, sessionId)
      const evalPolicy = String(policy.evalPolicy ?? config.evalPolicy ?? 'ask').toLowerCase()
      if (evalPolicy === 'deny') {
        telemetry?.recordEval({ outcome: 'denied' })
        throw new Error('本部署关闭了 webpilot_eval；改用 webpilot_snapshot / click / type / wait 完成同样的目标')
      }
      if (evalPolicy === 'allow') {
        telemetry?.recordEval({ outcome: 'allowed' })
      } else if (!evalGrants.has(sessionId)) {
        let panel = panelStateOf(sessionId)
        if (panel.available !== true) {
          telemetry?.recordEval({ outcome: 'no-panel' })
          throw new Error('webpilot_eval 需要人工批准，但这台机器没有面板可以问人；请改用 webpilot_snapshot / click / type / wait')
        }
        // The panel may still be mounting/opening; allow a short grace period
        // instead of waiting the full approval budget with nobody connected.
        if (panel.connections === 0) {
          const graceMs = Math.max(0, Math.min(10_000, Number(policy.evalApprovalGraceMs ?? config.evalApprovalGraceMs ?? 3_000)))
          const deadline = Date.now() + graceMs
          while (Date.now() < deadline && panel.connections === 0) {
            await pause(150)
            panel = panelStateOf(sessionId)
          }
        }
        if (panel.connections === 0) {
          telemetry?.recordEval({ outcome: 'no-panel' })
          throw new Error('webpilot_eval 需要人工批准，但当前没有打开本会话的 WebPilot 面板（或已断开）；请先打开面板，或改用 webpilot_snapshot / click / type / wait')
        }
        const timeoutSeconds = Math.max(5, Math.min(600, Number(policy.evalApprovalTimeoutSeconds ?? config.evalApprovalTimeoutSeconds ?? 15)))
        const started = Date.now()
        const outcome = await human.ask(
          sessionId,
          `Agent 想在这个页面执行一段 JavaScript。点「我已完成」表示允许（本会话不再问），点取消或超时表示拒绝。\n\n${String(args.expression).slice(0, 400)}`,
          { timeoutMs: timeoutSeconds * 1_000 },
        )
        if (outcome?.status !== 'done') {
          telemetry?.recordEval({
            outcome: outcome?.status === 'timeout' ? 'timeout' : 'rejected',
            waitedMs: Date.now() - started,
          })
          throw new Error(`人工没有在 ${timeoutSeconds} 秒内批准 webpilot_eval，这次调用已取消；先说明你想读什么，或改用 webpilot_snapshot / webpilot_look`)
        }
        telemetry?.recordEval({ outcome: 'approved', waitedMs: Date.now() - started })
        evalGrants.add(sessionId)
      } else {
        telemetry?.recordEval({ outcome: 'cached' })
      }
      return clean(boundResult(await manager.evaluate(sessionId, String(args.expression))))
    },
  })

  const upload = defineTool({
    name: 'webpilot_upload',
    description:
      "Put local files (absolute paths) into the page: uploads work with this host's files even when Chrome runs remotely. Paths must resolve inside uploadRoots (default ~/workspace, ~/Downloads, downloads dir); sensitive files are refused. Omit index/selector for the first visible file input; pass a ref/selector of the file input or its button; or use probe:true to inspect upload widgets.",
    parameters: {
      path: { type: 'array', items: { type: 'string' }, description: 'Absolute host file path(s), in order; omit for probe.' },
      index: { type: 'number', description: 'File input ref or the button that opens the picker.' },
      selector: { type: 'string', description: 'CSS selector for the file input or upload button.' },
      text: { type: 'string', description: 'Visible label of the upload button/menu item.' },
      drop: { type: 'boolean', description: 'Synthetic drop onto index/selector for drop zones with no file input.' },
      probe: { type: 'boolean', description: 'Read-only inventory of inputs, upload widgets and iframes.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      if (args.probe === true) return clean(await manager.probeUpload(sessionId))
      const paths = Array.isArray(args.path) ? args.path : typeof args.path === 'string' ? [args.path] : []
      if (paths.length === 0) {
        throw new Error('webpilot_upload 需要 path（文件绝对路径）；只想看页面上有哪些上传控件请用 probe: true')
      }
      if (args.drop === true) {
        const located = typeof args.index === 'number'
          ? await manager.locate(sessionId, args.index)
          : typeof args.selector === 'string'
            ? await manager.clickSelector(sessionId, args.selector)
            : null
        if (located === null) throw new Error('drop 模式需要 index 或 selector 指向投放目标')
        return clean({ ...(await manager.dropFiles(sessionId, { x: located.x, y: located.y }, paths)), mode: 'drop', files: paths })
      }
      return clean(
        await manager.upload(
          sessionId,
          {
            index: typeof args.index === 'number' ? args.index : undefined,
            selector: typeof args.selector === 'string' ? args.selector : undefined,
            text: typeof args.text === 'string' ? args.text : undefined,
          },
          paths,
        ),
      )
    },
  })

  const press = defineTool({
    name: 'webpilot_press',
    description:
      "Press one key in the page (Enter, Tab, Escape, Backspace, Delete, arrows, Home/End, PageUp/Down, Space).",
    parameters: {
      key: { type: 'string', required: true, description: 'Key name, e.g. Enter.' },
      acceptDialog: { type: 'boolean', description: 'Accept the first JS confirm/prompt for 3s (default dismiss).' },
      dialogText: { type: 'string', description: 'Answer for an accepted prompt().' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(
        await manager.press(sessionOf(exec), String(args.key), {
          acceptDialog: args.acceptDialog === true,
          dialogText: typeof args.dialogText === 'string' ? args.dialogText : '',
        }),
      ),
  })

  const scroll = defineTool({
    name: 'webpilot_scroll',
    description:
      "Scroll the viewport down/up/left/right/top/bottom; optional pixels. Returns the direction and scroll position.",
    parameters: {
      direction: { type: 'string', required: true, description: 'One of down, up, left, right, top, bottom.' },
      pixels: { type: 'number', description: 'Explicit distance instead of one page.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => clean(await manager.scroll(sessionOf(exec), String(args.direction), { pixels: args.pixels })),
  })

  const screenshot = defineTool({
    name: 'webpilot_screenshot',
    description:
      "Capture the page as an image (viewport by default). Use snapshot for text and look when you need numbered element boxes. PNG/JPEG/WebP, optional clip, scale and pixel cap.",
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page instead of the viewport.' },
      format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Image format; default png.' },
      quality: { type: 'number', description: '1–100 for jpeg/webp (default 80).' },
      maxWidth: { type: 'number', description: 'Cap output width in pixels.' },
      maxHeight: { type: 'number', description: 'Cap output height in pixels.' },
      scale: { type: 'number', description: 'Zoom factor (default 1, clamp 0.1–4); use >1 for small text.' },
      clipX: { type: 'number', description: 'Clip left (CSS px); use with clipY/clipWidth/clipHeight.' },
      clipY: { type: 'number', description: 'Clip top (CSS px).' },
      clipWidth: { type: 'number', description: 'Clip width (CSS px).' },
      clipHeight: { type: 'number', description: 'Clip height (CSS px).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        try {
          const ref = value.attachmentId !== undefined ? screenshotRefs.get(value.attachmentId) : undefined
          if (ref !== undefined) {
            return [{ type: 'text', text: `屏幕截图 ${value.mediaType} ${value.bytes} 字节` }, { type: 'image', attachment: ref }]
          }
          return asText(value)
        } catch (error) {
          return asText({ error: `screenshot render failed: ${error.message}` })
        }
      },
    },
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const clipValues = [args.clipX, args.clipY, args.clipWidth, args.clipHeight]
      const clipCount = clipValues.filter((value) => typeof value === 'number').length
      if (clipCount > 0 && clipCount < 4) throw new Error('clipX, clipY, clipWidth and clipHeight must be provided together')
      const clip = clipCount === 4
        ? { x: args.clipX, y: args.clipY, width: args.clipWidth, height: args.clipHeight }
        : undefined
      const shot = await manager.screenshot(sessionId, {
        fullPage: args.fullPage === true,
        format: args.format,
        quality: args.quality,
        clip,
        maxWidth: args.maxWidth,
        maxHeight: args.maxHeight,
        scale: args.scale,
      })
      const attachments = getAttachments?.()
      if (attachments !== undefined) {
        try {
          const ref = await attachments.saveImage({ data: shot.data, mediaType: shot.mediaType })
          const attachmentId = `webpilot-shot-${++screenshotSequence}`
          screenshotRefs.set(attachmentId, ref)
          if (screenshotRefs.size > 8) screenshotRefs.delete(screenshotRefs.keys().next().value)
          return { attachmentId, bytes: shot.data.length, mediaType: shot.mediaType }
        } catch (error) {
          logger?.debug?.(`attachment save failed: ${error.message}`)
        }
      }
      const extension = shot.mediaType === 'image/jpeg' ? 'jpg' : shot.mediaType === 'image/webp' ? 'webp' : 'png'
      const file = join(tmpdir(), `dsh-webpilot-${Date.now()}.${extension}`)
      await writeFile(file, shot.data)
      return { path: file, bytes: shot.data.length, mediaType: shot.mediaType }
    },
  })

  const tabs = defineTool({
    name: 'webpilot_tabs',
    description:
      "List this session's current tab plus tabs the page opened itself (window.open/target=_blank). Follow with webpilot_use_tab.",
    parameters: {},
    output: jsonOutput(),
    execute: async (_args, exec) => clean(await manager.listTabs(sessionOf(exec))),
  })

  const useTab = defineTool({
    name: 'webpilot_use_tab',
    description:
      "Switch to a tab from webpilot_tabs; closes the previous tab (remembering its URL) and makes the new one this session's page.",
    parameters: {
      targetId: { type: 'string', required: true, description: 'Tab id from webpilot_tabs (or a click result\'s newTabs[].targetId).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => clean(await manager.useTab(sessionOf(exec), String(args.targetId))),
  })

  const look = defineTool({
    name: 'webpilot_look',
    description:
      "Annotated viewport screenshot: element boxes + numbers and a legend matching webpilot_snapshot refs. Use to see where things are or disambiguate identical controls; prefer this over screenshot when you also need refs.",
    parameters: {
      maxMarks: { type: 'number', description: 'How many elements to box and number (default 60, max 60).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        try {
          const legend = Array.isArray(value.legend) ? value.legend : []
          const hiddenNote = Number(value.hidden) > 0 ? `；另有 ${value.hidden} 个被遮挡或不可见，未编号` : ''
          const head = legend.length === 0
            ? `标注截图：没有点得着的元素（本视图 ${value.drawn ?? 0} 个）${hiddenNote}`
            : `标注截图：${legend.length} 个元素已编号（编号可直接用于 webpilot_click / webpilot_type）${hiddenNote}`
          const blocks = [{ type: 'text', text: [head, ...legend].join('\n') }]
          const ref = value.attachmentId !== undefined ? screenshotRefs.get(value.attachmentId) : undefined
          if (ref !== undefined) blocks.push({ type: 'image', attachment: ref })
          return blocks
        } catch (error) {
          return asText({ error: `look render failed: ${error.message}` })
        }
      },
    },
    execute: async (args, exec) => {
      const looked = await manager.look(sessionOf(exec), { maxMarks: args.maxMarks })
      const legend = looked.marks.map(
        (mark) => `[${mark.index}] <${mark.tag}>${mark.label !== '' ? ` "${mark.label}"` : ''}`,
      )
      const attachments = getAttachments?.()
      if (attachments !== undefined) {
        try {
          const ref = await attachments.saveImage({ data: looked.data, mediaType: looked.mediaType })
          const attachmentId = `webpilot-look-${++screenshotSequence}`
          screenshotRefs.set(attachmentId, ref)
          if (screenshotRefs.size > 8) screenshotRefs.delete(screenshotRefs.keys().next().value)
          return { attachmentId, bytes: looked.data.length, mediaType: looked.mediaType, drawn: looked.drawn, legend }
        } catch (error) {
          logger?.debug?.(`attachment save failed: ${error.message}`)
        }
      }
      const file = join(tmpdir(), `dsh-webpilot-look-${Date.now()}.png`)
      await writeFile(file, looked.data)
      return { path: file, bytes: looked.data.length, mediaType: looked.mediaType, drawn: looked.drawn, legend }
    },
  })

  const askHuman = defineTool({
    name: 'webpilot_ask_human',
    description:
      "Hand the tab to a human and wait: credentials, QR scan, passcode, CAPTCHA or SSO. Brings the panel to the front, refreshes an expired QR code, and returns loginState evidence plus the final URL/title/text.",
    parameters: {
      instruction: { type: 'string', required: true, description: 'What the human should do, in their language.' },
      timeoutSeconds: { type: 'number', description: 'Wait budget (default from plugin config).' },
      url: { type: 'string', description: 'Optional URL to open first.' },
    },
    output: jsonOutput(),
    timeoutMs: askHumanTimeoutMs + 60_000,
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      if (getPanelAvailable() !== true) {
        throw new Error('this deployment has no DSH Web UI, so the browser tab cannot be shown to a human; ask the human to supply the value directly')
      }
      const instruction = String(args.instruction ?? '请在浏览器面板里完成操作，然后点「我已完成」。')
      const timeoutMs = args.timeoutSeconds !== undefined ? Math.max(5_000, Number(args.timeoutSeconds) * 1000) : askHumanTimeoutMs
      if (typeof args.url === 'string' && args.url !== '') await manager.navigate(sessionId, args.url)
      else await manager.ensureSession(sessionId)
      // 交接前先记一次 cookie 指纹：结束时的「新增 cookie」是登录是否成功最硬的证据。
      const cookiesBefore = await manager.cookies(sessionId).catch(() => undefined)
      // 码可能在你叫人的那一刻就已经凉了。
      let qrRefreshes = 0
      const prime = await manager.refreshStaleQr(sessionId).catch(() => undefined)
      if (prime?.refreshed === true) qrRefreshes += 1
      await hub.pushState({ force: true })
      // 人可能十分钟后才回来；等待期间每隔 10s 检查一次码是不是凉了，凉了就换一张。
      // 只有页面确实写着「失效/过期」才会动手，不会打断正在扫码的人。
      const refreshTimer = setInterval(() => {
        manager
          .refreshStaleQr(sessionId)
          .then((result) => {
            if (result?.refreshed === true) qrRefreshes += 1
          })
          .catch(() => {})
      }, 10_000)
      refreshTimer.unref?.()
      const onAbort = () => human.cancel(sessionId, 'cancelled')
      exec?.signal?.addEventListener?.('abort', onAbort, { once: true })
      try {
        const outcome = await human.ask(sessionId, instruction, { timeoutMs })
        const loginState = await manager
          .loginState(sessionId, { before: cookiesBefore })
          .catch((error) => ({ loggedIn: null, reason: 'probe-failed', error: String(error?.message ?? error) }))
        const status = await manager.status(sessionId)
        const view = await manager.snapshot(sessionId, { maxChars: 1500 }).catch(() => undefined)
        return clean({
          ...outcome,
          qrRefreshes,
          loginState,
          url: status.session?.url ?? null,
          title: status.session?.title ?? null,
          text: view?.text ?? null,
          elements: view?.elements?.slice(0, 40) ?? null,
        })
      } finally {
        clearInterval(refreshTimer)
        exec?.signal?.removeEventListener?.('abort', onAbort)
      }
    },
  })

  const close = defineTool({
    name: 'webpilot_close',
    description:
      "Close this session's tab and free its memory. The shared profile keeps every login, so the next call opens a fresh authenticated tab.",
    parameters: {},
    output: jsonOutput(),
    execute: async (_args, exec) => {
      const sessionId = sessionOf(exec)
      const closed = await manager.closeSession(sessionId, { reason: 'closed by the agent' })
      await hub.sync()
      await hub.pushState({ force: true })
      return { closed, sessionId }
    },
  })

  const diagnostics = defineTool({
    name: 'webpilot_diagnostics',
    description:
      "Inspect recent console/exceptions, network responses/failures and lightweight page performance. URLs are query-redacted by default; headers, bodies and cookies are never captured. Use this to diagnose a page instead of guessing.",
    parameters: {
      kind: { type: 'string', enum: ['all', 'console', 'network', 'perf'], description: 'Section to read (default all).' },
      limit: { type: 'number', description: 'Entries per section (default 50, max 200).' },
      includeQuery: { type: 'boolean', description: 'Show non-sensitive query values; sensitive names stay [redacted].' },
      failedOnly: { type: 'boolean', description: 'Only failed/4xx/5xx network responses.' },
      clear: { type: 'boolean', description: 'Clear captured console/network entries after reading.' },
    },
    output: jsonOutput(),
    timeoutMs: 30_000,
    execute: async (args, exec) => {
      const report = await manager.diagnostics(sessionOf(exec), {
        kind: args.kind === 'console' || args.kind === 'network' || args.kind === 'perf' ? args.kind : 'all',
        limit: args.limit,
        includeQuery: args.includeQuery === true,
        clear: args.clear === true,
      })
      if (args.failedOnly === true && report.network !== undefined) {
        const entries = report.network.entries.filter((entry) =>
          entry.failed === true || (typeof entry.status === 'number' && entry.status >= 400))
        report.network = { total: report.network.count, count: entries.length, entries }
      }
      return clean(report)
    },
  })

  const baseTools = [status, navigate, tabs, useTab, snapshot, look, click, drag, type, press, upload, scroll, wait, screenshot, evaluate, askHuman, close]

  // Batch calls the raw action tools, not the telemetry wrappers, so one batch
  // is one outer tool execution plus the individual actions it actually ran.
  const rawToolsByName = new Map(baseTools.map((tool) => [tool.name, tool]))
  const batchActions = new Set(['click', 'type', 'press', 'scroll', 'wait', 'drag'])

  const batch = defineTool({
    name: 'webpilot_batch',
    description:
      "Run up to 20 self-contained actions (click, type, press, scroll, wait, drag) sequentially in one round trip. Each step is {tool, args} with the same arguments as the individual tool. Stops at the first error unless continueOnError:true; wait steps share a 120s budget. No navigate/eval/screenshot/upload.",
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: 'Ordered actions; each is {tool, args}.',
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string', required: true, description: 'click | type | press | scroll | wait | drag' },
            args: { type: 'json', description: 'Arguments for that tool.' },
          },
        },
      },
      continueOnError: { type: 'boolean', description: 'Continue after a failed step (default false).' },
    },
    output: jsonOutput(),
    timeoutMs: 240_000,
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const steps = Array.isArray(args.steps) ? args.steps : []
      if (steps.length === 0) throw new Error('webpilot_batch needs a non-empty steps array')
      if (steps.length > MAX_BATCH_STEPS) throw new Error(`webpilot_batch accepts at most ${MAX_BATCH_STEPS} steps (got ${steps.length})`)
      const policy = policyFor(exec, sessionId)
      const stepExec = { ...exec, __webpilotBatchStep: true }
      let waitBudgetMs = MAX_BATCH_WAIT_MS
      const results = []
      let failed = 0
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index]
        const tool = typeof step?.tool === 'string' ? step.tool : ''
        if (!batchActions.has(tool)) {
          const message = `step ${index}: unsupported batch tool ${JSON.stringify(tool)}; allowed: ${[...batchActions].join(', ')}`
          results.push({ index, tool, ok: false, error: message })
          failed += 1
          if (args.continueOnError !== true) break
          continue
        }
        let stepArgs = step?.args !== null && typeof step?.args === 'object' && !Array.isArray(step.args) ? { ...step.args } : {}
        if (tool === 'wait') {
          const requested = Number(stepArgs.timeoutMs) || Number(policy.waitDefaultTimeoutMs ?? config.waitDefaultTimeoutMs) || 5_000
          if (waitBudgetMs < 200) {
            results.push({ index, tool, ok: false, error: 'batch wait budget exhausted (120s total across wait steps)' })
            failed += 1
            if (args.continueOnError !== true) break
            continue
          }
          stepArgs.timeoutMs = Math.max(200, Math.min(requested, waitBudgetMs))
        }
        const stepStarted = Date.now()
        try {
          const value = await rawToolsByName.get(`webpilot_${tool}`).execute(stepArgs, stepExec)
          results.push({ index, tool, ok: true, result: value })
        } catch (error) {
          failed += 1
          results.push({ index, tool, ok: false, error: String(error?.message ?? error) })
          if (args.continueOnError !== true) break
        } finally {
          if (tool === 'wait') waitBudgetMs = Math.max(0, waitBudgetMs - (Date.now() - stepStarted))
        }
      }
      const summary = {
        ok: failed === 0,
        ran: results.length,
        failed,
        ...(args.continueOnError !== true && failed > 0 && results.length < steps.length ? { stoppedEarly: true } : {}),
        results,
      }
      // One final compact state instead of one per step. Only when a real
      // session exists (unit-test doubles may not implement session()).
      if (
        actionReceiptsEnabled(policy)
        && results.some((entry) => entry.ok === true)
        && typeof manager.session === 'function'
        && manager.session(sessionId) !== undefined
      ) {
        Object.assign(summary, await attachReceiptState(sessionId, policy, summary, { always: true }))
      }
      let value = clean(summary)
      const serialized = JSON.stringify(value)
      if (serialized.length > MAX_BATCH_RESULT_CHARS) {
        value = {
          ok: value.ok,
          ran: value.ran,
          failed: value.failed,
          ...(value.stoppedEarly === true ? { stoppedEarly: true } : {}),
          truncated: true,
          totalChars: serialized.length,
          preview: serialized.slice(0, 12_000),
        }
      }
      return value
    },
  })

  const tools = [...baseTools, diagnostics, batch]
  if (telemetry === undefined || telemetry === null) return tools

  /** Measure tool duration and serialized result size without changing output. */
  const instrumented = tools.map((tool) => {
    const execute = tool.execute
    return {
      ...tool,
      execute: async (args, exec) => {
        const started = Date.now()
        try {
          const value = await execute(args, exec)
          let chars = 0
          try {
            const text = JSON.stringify(value)
            chars = typeof text === 'string' ? text.length : 0
          } catch {
            chars = 0
          }
          telemetry.recordTool({ name: tool.name, durationMs: Date.now() - started, chars })
          return value
        } catch (error) {
          telemetry.recordTool({ name: tool.name, durationMs: Date.now() - started, error })
          throw error
        }
      },
    }
  })
  return instrumented
}

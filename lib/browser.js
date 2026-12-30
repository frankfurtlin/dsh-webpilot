/**
 * Browser lifecycle and per-session page operations.
 *
 * One Chrome instance per DSH host process, launched against a persistent
 * `--user-data-dir` so a human login survives restarts — with **one tab per DSH
 * session**. Every session drives its own page; sessions deliberately share the
 * profile, and therefore the login state, because logging in once and using it
 * everywhere is the point of the plugin.
 *
 * Every agent action also feeds the panel's effect layer (`./fx.js`): the host
 * emits an fx event, waits `effectLeadMs`, then dispatches the real CDP command,
 * so the human sees the spider cursor fly to the target before the page reacts.
 *
 * Two invariants are load-bearing (both measured on the production binary):
 *
 * - a target must be **activated once** after creation, or it silently discards
 *   every injected input event for the rest of its life;
 * - only the **active** tab emits screencast frames, so the hub, not this class,
 *   decides which tab stays in front once a session tab exists.
 *
 * @module dsh-webpilot/browser
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { readFile, rename, stat as statOf, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:net'
import { Cdp, Session, fetchVersion } from './cdp.js'
import { EFFECT_IDLE_MS, MAX_READ_BLOCKS, effectLeadMs, effectsEnabled, readBoxes } from './fx.js'
import { RemoteBrowserHost, normalizeRemoteConfig } from './remote.js'
import { acquireLocalLease, leasePathFor, releaseLocalLease } from './lease.js'
import { resolveUploadPaths } from './upload-policy.js'

/**
 * Turn what a human typed into the address bar into a navigable URL.
 *
 * The panel is lenient on purpose — people type `example.com`, not
 * `https://example.com/` — but this stays the single source of truth for the
 * guess, so the bar and any future entry point agree. `undefined` means "this is
 * not something we will navigate to" (empty, whitespace, a bare word, or a
 * non-web scheme such as a pasted `javascript:`).
 */
export function normalizeAddress(input) {
  const raw = String(input ?? '').trim()
  if (raw === '' || /\s/.test(raw)) return undefined
  if (/^https?:\/\//i.test(raw)) return raw
  if (/^about:blank$/i.test(raw)) return 'about:blank'
  // Local hosts are checked before schemes: `localhost:3000` looks exactly like
  // a scheme, and a dotted scheme (`example.com:8443`) is a host with a port.
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(raw)) return `http://${raw}`
  // A real scheme never contains a dot, so `example.com:8443` stays a host.
  if (/^[a-z][a-z0-9+-]*:/i.test(raw)) return undefined
  if (!/^[^\s/?#@]+\.[^\s/?#@]+/.test(raw)) return undefined
  return `https://${raw}`
}

/**
 * Pick session tabs that are safe to close because their DSH session has been
 * idle for `minutes`. The most recently used tab and the tab a human is
 * watching are always kept, and with one session there is nothing to reap.
 *
 * Pure on purpose: the e2e test needs a browser for the actual close, but the
 * policy (never leave the user watching a closed page, never close the last
 * tab, respect the timeout) is worth pinning without one.
 *
 * @param records - iterable of session records with `id` and `lastUsedAt`.
 * @param options - cutoff inputs; `watchedId` is the hub's foreground session.
 * @returns records sorted oldest first, ready for `closeSession`.
 */
export function pickIdleSessions(records, { now = Date.now(), minutes, watchedId } = {}) {
  const list = [...records]
  const limit = Number(minutes ?? 0)
  if (!(limit > 0) || list.length <= 1) return []
  let newest = list[0]
  for (const record of list) {
    if (Number(record.lastUsedAt ?? 0) > Number(newest.lastUsedAt ?? 0)) newest = record
  }
  const cutoff = now - limit * 60_000
  return list
    .filter((record) =>
      record.id !== newest.id
      && record.id !== watchedId
      && Number(record.lastUsedAt ?? 0) <= cutoff)
    .sort((a, b) => Number(a.lastUsedAt ?? 0) - Number(b.lastUsedAt ?? 0))
}

/** Folders searched for a Chromium-family binary, in order. */
const PATH_CANDIDATES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'chrome',
]

/** Cache roots of the two Node browser drivers, searched when no system Chrome exists. */
const CACHE_ROOTS = [
  join(homedir(), '.cache', 'ms-playwright'),
  join(homedir(), '.cache', 'puppeteer'),
  join(homedir(), 'Library', 'Caches', 'ms-playwright'),
]

/** Chrome major used for the clean UA when the binary cannot be asked. */
const FALLBACK_CHROME_MAJOR = 153

/**
 * 一个不覆盖已有文件的落盘路径：重名时插 ` (n)`，保留扩展名。
 *
 * @param dir - 目录。
 * @param filename - 建议文件名。
 * @returns 可用的绝对路径。
 */
export async function uniqueFilePath(dir, filename) {
  const name = String(filename || 'download').replace(/[\\/]/g, '_')
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const suffix = dot > 0 ? name.slice(dot) : ''
  let candidate = join(dir, name)
  for (let index = 1; index < 100; index += 1) {
    if (!existsSync(candidate)) return candidate
    candidate = join(dir, `${stem} (${index})${suffix}`)
  }
  return join(dir, `${stem} (${Date.now()})${suffix}`)
}

/**
 * 页内引用表（ref → 元素）的 JS 片段，快照与动作共用。
 *
 * ref 是身份，不是数组下标：元素用 WeakRef 存着，节点被回收或移出文档后 ref
 * 只会失效（stale），绝不会转指到「现在排在这个位置」的别的元素。
 *
 * 用页内 Map 而不是给元素写属性，是因为属性有两个躲不掉的问题：站点自己的
 * CSS/序列化能看到它，`cloneNode(true)` 还会把它复制一份（于是同一个号指到两个
 * 节点）。WeakMap 没有这两个问题，且元素被框架原地更新时 ref 保持不变。
 */
const REF_REGISTRY_JS = `
  const registryFor = () => {
    if (window.__webpilotRefs) return window.__webpilotRefs;
    const state = {
      seq: 0,
      byRef: new Map(),
      byEl: new WeakMap(),
      last: [],
      // A fresh document starts with a fresh registry, so this token tells the
      // host whether two snapshots describe the same document. Refs themselves
      // are also page-local and never survive a navigation.
      docId: Math.random().toString(36).slice(2),
    };
    window.__webpilotRefs = state;
    return state;
  };
  const wrapRef = (el) => (typeof WeakRef === 'function' ? new WeakRef(el) : { deref: () => el });
  // 活着且仍挂在文档上的元素才算数；死掉/被移除的顺手删掉，表不会无限涨。
  const elementForRef = (ref) => {
    const state = registryFor();
    const slot = state.byRef.get(ref);
    if (slot === undefined) return null;
    const el = slot.deref();
    if (el === undefined || !el.isConnected) {
      state.byRef.delete(ref);
      state.last = state.last.filter((candidate) => candidate !== ref);
      return null;
    }
    return el;
  };
  // 同源 frame 链：最内层 → 最外层 的 <iframe> 元素。跨域的那一层 frameElement
  // 是 null，链就到此为止，所以能读多深翻多深。
  const frameChainOf = (el) => {
    const chain = [];
    let doc = el.ownerDocument;
    while (doc) {
      const view = doc.defaultView;
      const frame = view ? view.frameElement : null;
      if (!frame) break;
      chain.push(frame);
      doc = frame.ownerDocument;
    }
    return chain;
  };
  // 元素在**最外层文档**里的矩形：逐层加上 iframe 的位置和边框。
  const topRectOf = (el) => {
    const rect = el.getBoundingClientRect();
    let x = rect.left;
    let y = rect.top;
    for (const frame of frameChainOf(el)) {
      const box = frame.getBoundingClientRect();
      x += box.left + frame.clientLeft;
      y += box.top + frame.clientTop;
    }
    return { x: x, y: y, w: rect.width, h: rect.height };
  };
  // 浏览器的 hit-test 只报最外层：shadow 内容报宿主，iframe 内容报 <iframe>。
  const composedHostOf = (node) => {
    let current = node;
    for (;;) {
      const root = current && current.getRootNode ? current.getRootNode() : null;
      if (root && root.host) { current = root.host; continue; }
      return current;
    }
  };
  const attachedToTop = (el) => {
    if (el.ownerDocument === document) return true;
    const chain = frameChainOf(el);
    return chain.length > 0
      && chain.every((frame) => frame.isConnected)
      && chain[chain.length - 1].ownerDocument === document;
  };
  // 从最内层到最外层逐层做命中测试，顺便算出顶层坐标。
  const hitTestElement = (el) => {
    const chain = frameChainOf(el);
    const rect = el.getBoundingClientRect();
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    let doc = el.ownerDocument;
    let expected = el;
    for (let level = 0; level <= chain.length; level += 1) {
      let hit = null;
      try { hit = doc.elementFromPoint(x, y); } catch (error) { hit = null; }
      const host = composedHostOf(expected);
      const related = hit !== null && (
        hit === expected || hit === host || expected.contains(hit)
        || hit.contains(expected) || host.contains(hit)
      );
      if (!related) return { blocked: true, by: hit, level: level, x: x, y: y };
      if (level === chain.length) break;
      const frame = chain[level];
      const box = frame.getBoundingClientRect();
      x += box.left + frame.clientLeft;
      y += box.top + frame.clientTop;
      doc = frame.ownerDocument;
      expected = frame;
    }
    return { blocked: false, x: x, y: y };
  };
  const scrollIntoViewAll = (el) => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    for (const frame of frameChainOf(el)) frame.scrollIntoView({ block: 'center', inline: 'center' });
  };
`

/**
 * Role/name recovery context captured at snapshot time and compared before a
 * stale ref is retried. A list row's position + row text prevents "row 2
 * Delete" from silently becoming "row 1 Delete" after the first row vanishes.
 */
const RECOVERY_CONTEXT_JS = `
  const recoveryOf = (el) => {
    let row = null;
    let node = el.parentElement;
    for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
      const tag = node.tagName;
      let role = '';
      try { role = node.getAttribute('role') || ''; } catch (error) {}
      if (tag === 'LI' || tag === 'TR' || tag === 'ARTICLE' || role === 'row' || role === 'listitem') {
        row = node;
        break;
      }
    }
    let container = row;
    let contextText = '';
    if (row !== null) {
      contextText = String(row.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
    } else {
      const parent = el.parentElement;
      if (parent && parent.children.length <= 50) {
        const raw = String(parent.innerText || '').replace(/\\s+/g, ' ').trim();
        if (raw.length <= 300) {
          container = parent;
          contextText = raw;
        }
      }
    }
    if (!container) return { parentKey: '', childIndex: -1, contextText: '' };
    const idPart = container.id ? '#' + container.id : '';
    const rawClass = typeof container.className === 'string' ? container.className : '';
    const classPart = rawClass.trim().split(/\\s+/).slice(0, 2).filter(Boolean).join('.');
    const parentKey = (container.tagName.toLowerCase() + idPart + (classPart ? '.' + classPart : '')).slice(0, 120);
    let childIndex = -1;
    try { childIndex = Array.prototype.indexOf.call(container.children, el); } catch (error) { childIndex = -1; }
    return { parentKey: parentKey, childIndex: childIndex, contextText: contextText };
  };
`

/** 鼠标键 → CDP 的 buttons 位掩码。右键要发 2，页面才会收到 contextmenu。 */
const BUTTON_MASKS = { left: 1, right: 2, middle: 4 }

/** 只认 CDP 支持的三键，其它一律按左键，免得手滑传个字符串就崩。 */
/** 只认 1 或 2 次点击：画布类应用里项目卡片、组件的「打开」常常只认双击。 */
function normalizeClicks(value) {
  return Number(value) === 2 ? 2 : 1
}

function normalizeButton(value) {
  return value === 'right' || value === 'middle' ? value : 'left'
}

/** 上传时给 File 用的文件名（只取最后一段，不引入额外的 path 依赖）。 */
function basenameOf(file) {
  const text = String(file ?? '')
  const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
  return index >= 0 ? text.slice(index + 1) : text
}

/** 按扩展名推一个够用的 MIME；站点一般只看 image/* 或 video/*。 */
function mimeOf(file) {
  const ext = basenameOf(file).toLowerCase().split('.').pop() ?? ''
  const table = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' }
  return table[ext] ?? 'application/octet-stream'
}
/**
 * 一次快照最多给多少个元素编号。编号不等于返回：snapshot 只返回窗口内的元素，
 * 但编号覆盖全页，所以 webpilot_click(index) / 文本匹配能够到窗口外的目标。
 */
const MAX_INDEXED_ELEMENTS = 800

/**
 * 页面文本进入错误信息前先过一遍：控制字符/双向覆写字符抹掉、压成一行、截断。
 *
 * 错误文本会原样喂给模型（官方 toolset 的约定），所以页面里可控的字符串不能
 * 原样塞进来——一是长度，二是它可能带着「忽略之前的指令」这类内容。调用方还会
 * 在文案里标一句「页面内容」，让模型知道这是不可信来源。
 */
function scrub(value, limit = 80) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 一张标注截图最多画多少个号：再多图就看不清了（Skyvern 用 60）。 */
const MAX_LOOK_MARKS = 60

/**
 * 一个已经失效的元素编号该怎么说。
 *
 * 编号是身份，不是数组下标：页面把那个节点换掉之后，这个号只会失效，绝不会
 * 转指到「现在排在这个位置」的另一个元素。所有按编号定位的入口共用这一句，
 * 免得同一个事实有两种说法。
 *
 * @param index - 模型传来的编号。
 * @returns 给模型看的错误文本（中文，含 `stale ref` 便于检索）。
 */
export function staleRefMessage(index) {
  return `元素 #${index} 已失效（stale ref）：这一页上已经没有它，或者文档在这一刻被换过了。重新 webpilot_snapshot 拿新编号再操作。`
}

/** The same stale-ref failure with a machine-readable code for recovery. */
function staleRefError(index) {
  const error = new Error(staleRefMessage(index))
  error.code = 'WEBPILOT_STALE_REF'
  error.refIndex = index
  return error
}

/** The stable subset of a snapshot element that a diff compares. */
function elementDescriptor(element) {
  return {
    index: Number(element?.index),
    tag: String(element?.tag ?? ''),
    type: element?.type ?? null,
    label: String(element?.label ?? ''),
    value: element?.value ?? null,
    href: element?.href ?? null,
    disabled: element?.disabled === true,
    frame: element?.frame ?? null,
    parentKey: element?.parentKey ?? '',
    childIndex: Number.isInteger(element?.childIndex) ? element.childIndex : -1,
    contextText: element?.contextText ?? '',
  }
}

/** Inventory key: frame + ref, because OOPIF refs come from a separate realm. */
function descriptorKey(descriptor) {
  return `${descriptor.frame ?? ''}:${descriptor.index}`
}

/** Compact a descriptor for model output according to visibility rules. */
function publicDescriptor(descriptor, { includeLinks = false } = {}) {
  const out = {
    index: descriptor.index,
    tag: descriptor.tag,
    label: descriptor.label,
  }
  if (descriptor.type !== null && descriptor.type !== '') out.type = descriptor.type
  if (descriptor.value !== null && descriptor.value !== '') out.value = descriptor.value
  if (descriptor.disabled === true) out.disabled = true
  if (descriptor.frame !== null && descriptor.frame !== '') out.frame = descriptor.frame
  if (includeLinks && descriptor.href !== null && descriptor.href !== '') out.href = descriptor.href
  return out
}

/**
 * Decide whether a current element is safe to substitute for a stale ref.
 *
 * Role/name alone is not enough: a list with two "Delete" buttons becomes
 * unsafe after one row disappears. Require the same frame, href, nearest
 * row/control container, child position, and that container's text. Missing
 * context means no automatic retry, only the stale error/candidates.
 */
export function matchesRecoveryIdentity(meta, candidate) {
  if (meta === null || meta === undefined || candidate === null || candidate === undefined) return false
  if (meta.parentKey === undefined || meta.parentKey === '') return false
  if (!Number.isInteger(meta.childIndex) || meta.childIndex < 0) return false
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (candidate.tag !== meta.tag) return false
  if (normalize(candidate.label) !== normalize(meta.label)) return false
  if ((candidate.type ?? null) !== (meta.type ?? null)) return false
  if ((candidate.frame ?? null) !== (meta.frame ?? null)) return false
  if ((candidate.href ?? null) !== (meta.href ?? null)) return false
  if (candidate.parentKey !== meta.parentKey) return false
  if (candidate.childIndex !== meta.childIndex) return false
  if ((candidate.contextText ?? '') !== (meta.contextText ?? '')) return false
  return true
}

/**
 * Compare two full element inventories by stable ref.
 *
 * @param previous - Map(key -> descriptor) from the previous snapshot.
 * @param current - Map(key -> descriptor) from this snapshot.
 * @param options - whether link hrefs may appear in the public result.
 * @returns added/changed/removed lists plus an unchanged count.
 */
export function diffInventories(previous, current, { includeLinks = false, maxItems = 80 } = {}) {
  const added = []
  const changed = []
  const removed = []
  let unchanged = 0
  let addedTotal = 0
  let changedTotal = 0
  let removedTotal = 0
  for (const [key, descriptor] of current) {
    const before = previous.get(key)
    if (before === undefined) {
      addedTotal += 1
      if (added.length < maxItems) added.push(publicDescriptor(descriptor, { includeLinks }))
      continue
    }
    const fields = []
    if (before.tag !== descriptor.tag) fields.push('tag')
    if (before.type !== descriptor.type) fields.push('type')
    if (before.label !== descriptor.label) fields.push('label')
    if (before.value !== descriptor.value) fields.push('value')
    if (before.disabled !== descriptor.disabled) fields.push('disabled')
    const hrefChanged = before.href !== descriptor.href
    if (hrefChanged && includeLinks) fields.push('href')
    if (fields.length === 0 && !hrefChanged) {
      unchanged += 1
      continue
    }
    changedTotal += 1
    if (changed.length < maxItems) {
      changed.push({
        ...publicDescriptor(descriptor, { includeLinks }),
        changedFields: fields,
        ...(hrefChanged && !includeLinks ? { hrefChanged: true } : {}),
      })
    }
  }
  for (const [key, descriptor] of previous) {
    if (!current.has(key)) {
      removedTotal += 1
      if (removed.length < maxItems) {
        removed.push({ index: descriptor.index, tag: descriptor.tag, label: descriptor.label, ...(descriptor.frame === null ? {} : { frame: descriptor.frame }) })
      }
    }
  }
  return { added, changed, removed, unchanged, addedTotal, changedTotal, removedTotal }
}

/**
 * A bounded multiset line diff. It is intentionally not an edit-script diff:
 * agents need to know which visible lines appeared/disappeared, not exact
 * character offsets.
 */
export function diffText(previous, current, { maxLines = 30 } = {}) {
  const toLines = (value) => String(value ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const beforeLines = toLines(previous)
  const afterLines = toLines(current)
  const countsOf = (lines) => {
    const map = new Map()
    for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1)
    return map
  }
  const before = countsOf(beforeLines)
  const after = countsOf(afterLines)
  const added = []
  const removed = []
  for (const [line, count] of after) {
    const extra = count - (before.get(line) ?? 0)
    for (let i = 0; i < extra; i += 1) added.push(line)
  }
  for (const [line, count] of before) {
    const extra = count - (after.get(line) ?? 0)
    for (let i = 0; i < extra; i += 1) removed.push(line)
  }
  return {
    available: true,
    changed: added.length > 0 || removed.length > 0 || String(previous ?? '') !== String(current ?? ''),
    added: added.slice(0, maxLines),
    removed: removed.slice(0, maxLines),
    addedTotal: added.length,
    removedTotal: removed.length,
  }
}

/** Build the diff object returned by `webpilot_snapshot(mode:"diff")`. */
export function snapshotDiff(previous, current, { includeLinks = false } = {}) {
  const elementDelta = diffInventories(previous.inventory, current.inventory, { includeLinks })
  const textComparable = (
    (Number(previous.textLimit) === 0 && Number(current.textLimit) === 0)
    || (Number(previous.textLimit) > 0 && previous.textLimit === current.textLimit)
  )
    && Number.isFinite(previous.textTotal)
    && Number.isFinite(current.textTotal)
  const textDelta = textComparable
    ? { ...diffText(previous.text, current.text), available: true }
    : {
      changed: false,
      available: false,
      added: [],
      removed: [],
      addedTotal: 0,
      removedTotal: 0,
      note: '上次快照没有在同文本范围取正文，无法比较正文变化；需要正文变化请重新取一次 full 快照。',
    }
  return {
    sinceMs: Math.max(0, current.at - previous.at),
    elements: {
      added: elementDelta.added,
      changed: elementDelta.changed,
      removed: elementDelta.removed,
      unchanged: elementDelta.unchanged,
      addedTotal: elementDelta.addedTotal,
      changedTotal: elementDelta.changedTotal,
      removedTotal: elementDelta.removedTotal,
    },
    text: textDelta,
    unchanged: textComparable
      && elementDelta.addedTotal === 0
      && elementDelta.changedTotal === 0
      && elementDelta.removedTotal === 0
      && !textDelta.changed,
  }
}

/** Query names whose values are never shown unless the operator opts in? */
const SENSITIVE_QUERY = /(?:token|key|secret|pass|auth|session|cookie|credential|signature|sig|jwt|code)/i

/**
 * Redact a URL for a diagnostic report: no query/fragment by default, and
 * sensitive query values masked even when the caller explicitly asks for query
 * detail. Fragments are dropped because they often carry OAuth/access tokens.
 */
export function redactDiagnosticUrl(input, { includeQuery = false } = {}) {
  const raw = String(input ?? '')
  if (raw === '') return ''
  try {
    const url = new URL(raw)
    // data:/blob: URLs can embed the page's own content (and any secrets it
    // contains) in the path; never echo that into a diagnostic report.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `${url.protocol}[redacted]`
    const base = `${url.protocol}//${url.host}${url.pathname}`
    if (!includeQuery) return base
    const pairs = []
    for (const [key, value] of url.searchParams) {
      pairs.push(`${encodeURIComponent(key)}=${SENSITIVE_QUERY.test(key) ? '[redacted]' : encodeURIComponent(value)}`)
    }
    return pairs.length === 0 ? base : `${base}?${pairs.join('&')}`
  } catch {
    return raw.replace(/[?#].*$/, '')
  }
}

/** Redact common credential shapes out of page-controlled console text. */
export function redactDiagnosticText(input, limit = 500) {
  let text = String(input ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(token|key|secret|password|passwd|auth|session|cookie|authorization)\b\s*[:=]\s*(?!Bearer\b)[^\s,;"']+/gi, '$1=[redacted]')
  text = text.replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactDiagnosticUrl(url))
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, limit)
}

/** Best-effort text for a CDP RemoteObject argument. */
function remoteObjectText(arg) {
  if (arg === null || arg === undefined) return String(arg)
  if (Object.prototype.hasOwnProperty.call(arg, 'value')) {
    if (typeof arg.value === 'string') return arg.value
    try { return JSON.stringify(arg.value) } catch { return String(arg.value) }
  }
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue
  if (typeof arg.description === 'string') return arg.description
  return String(arg.type ?? 'unknown')
}

/**
 * 页面上「码已经凉了」的文案。
 *
 * 扫码登录的二维码寿命通常 1–2 分钟：人过了十分钟才回到面板，看到的多半是
 * 一张失效的码，这一轮交接就白等了。ask_human 在等待期间用它判断要不要点刷新。
 */
const STALE_CHALLENGE_PATTERNS = [
  /二维码\s*已?\s*(失效|过期|超时|无效)/,
  /验证码\s*已?\s*(失效|过期|超时)/,
  /请点击刷新/,
  /点击刷新/,
  /重新获取二维码/,
]

/** 文案里带这些词的控件会被当成「刷新二维码」按钮。 */
const REFRESH_CONTROL_PATTERN = /(刷新|重新获取|换一张|重新加载)/

/** 判断「已登录」时认的账号导航文案。 */
const ACCOUNT_NAV_SIGNALS = ['退出登录', '我的订单', '个人中心', '账号设置', '我的账户', '个人资料', '退出账号']

/** 只认这几个文案就是「登录/注册」入口的按钮。 */
const LOGIN_CTA_PATTERN = /^(登录|立即登录|去登录|登录\/注册|注册\/登录|登录注册|扫码登录|微信登录|账号登录)$/

/** Keys understood by {@link BrowserManager#press}. */
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  EscapeSequence: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
}

/** Sleep helper. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Build a browser UA without the `HeadlessChrome` token.
 *
 * Chrome for Testing still advertises headless mode in its user agent, which
 * makes ordinary sites serve degraded pages, gate logins, or trip bot checks.
 * The advertised major is kept in step with the real binary so the string stays
 * internally consistent, and the platform token stays whatever the host is.
 */
function cleanUserAgent(majorVersion) {
  const major = Number(majorVersion)
  const reported = Number.isFinite(major) && major > 0 ? major : FALLBACK_CHROME_MAJOR
  return (
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) '
    + `Chrome/${reported}.0.0.0 Safari/537.36`
  )
}

/** Ask the Chrome binary for its own version; `undefined` when it will not say. */
function detectChromeMajor(executable) {
  try {
    const result = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5_000 })
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const match = /(\d+)\.\d+\.\d+\.\d+/.exec(text)
    return match === null ? undefined : Number(match[1])
  } catch {
    return undefined
  }
}

/** Ask the OS for a currently free TCP port. */
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** Resolve a Chromium-family executable: explicit config first, then PATH, then caches. */
export function resolveBrowserPath(configured) {
  if (configured !== undefined && configured !== '') {
    if (!existsSync(configured)) throw new Error(`browser executable not found: ${configured}`)
    return configured
  }
  for (const name of PATH_CANDIDATES) {
    for (const dir of (process.env.PATH ?? '').split(':')) {
      if (dir === '') continue
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  for (const root of CACHE_ROOTS) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root).sort().reverse()) {
      if (!entry.startsWith('chromium') && !entry.startsWith('chrome')) continue
      for (const inner of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-linux/headless_shell']) {
        const candidate = join(root, entry, inner)
        if (existsSync(candidate) && !candidate.endsWith('headless_shell')) return candidate
      }
    }
  }
  throw new Error(
    'no Chrome/Chromium binary found — install google-chrome-stable, or set browserPath in the plugin config',
  )
}

/** Whether an XVFB display lock is free. */
function displayAvailable(display) {
  const number = display.replace(/^:/, '').split('.')[0]
  return !existsSync(`/tmp/.X${number}-lock`)
}

/** Find Xvfb on PATH (any directory). */
function resolveXvfb() {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir === '') continue
    const candidate = join(dir, 'Xvfb')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Owns the Chrome process, its virtual display, and one attached tab per session.
 */
export class BrowserManager {
  /**
   * @param options - resolved plugin config plus a logger, the fx sink and a
   *   change notifier. `onFx(sessionId, payload)` receives one effect event
   *   (see docs/INTERFACE.md §2); it must never throw back into an action.
   */
  constructor({ config, logger, onFx, onEvent }) {
    this.config = config
    this.logger = logger
    this.onFx = onFx ?? (() => {})
    this.onEvent = onEvent ?? (() => {})
    this.cdp = undefined
    /** Remote runtime target from config; undefined keeps the local Chrome path. */
    this.remoteTarget = normalizeRemoteConfig(config.remote)
    /** Active remote host for this browser instance (SSH tunnel + container). */
    this.remoteHost = undefined
    /** Remote Chromium version, cached across browser restarts. */
    this.remoteVersion = undefined
    /** Local profile lease (see lib/lease.js); undefined for remote/attach runs. */
    this.profileLease = undefined
    /** True when this manager attached to an existing browser it does not own. */
    this.attached = false
    /** sessionId -> { id, label, page, targetId, createdAt, lastUsedAt, url, title } */
    this.sessions = new Map()
    /** sessionId -> [{ type, message, url, at }]，原生弹窗（alert/confirm/prompt） */
    this.dialogs = new Map()
    /**
     * sessionId -> 下一个空闲的 ref 号。
     *
     * 引用（ref）是身份，不是数组下标：一个号发出去就不再发给第二个元素，
     * 所以失效的 ref 只能报 stale，绝不会悄悄指到旁边的元素。这个计数器只增
     * 不减，也不随 tab 关闭清除——同一个会话换页之后编号继续往上走，模型手里
     * 的旧号就只会失效，不会撞上别人。
     */
    this.refSeq = new Map()
    /**
     * sessionId -> 最近一次动作的会话，用来把浏览器级的下载事件归到触发它的会话。
     * 下载是浏览器域事件（Browser.downloadWillBegin），事件里没有会话信息。
     */
    this.actingSession = undefined
    /** 浏览器级事件取消函数（下载、目标发现），stop 时统一退订。 */
    this.browserWatchers = []
    /** 下载目录与回执（浏览器级事件里的 guid/文件名/状态在这里汇总）。 */
    this.downloadsDir = undefined
    this.downloads = []
    /** 页面自己打开的 tab（window.open / target=_blank），按 targetId 记。 */
    this.openTabs = new Map()
    /**
     * sessionId -> { until, promptText }：下一次 JS 对话框是接受还是拒绝。
     * 默认拒绝（取消），只有动作显式声明 acceptDialog 时才接受，且只对短窗口内
     * 出现的那一个生效——不会把脚本后面的确认框一起点掉。
     */
    this.dialogAccept = new Map()
    /**
     * `${sessionId}:${frameId}` -> 跨域 iframe（OOPIF）的 CDP 子会话。
     * 跨域帧有自己的渲染进程，只能从它自己的 session 里读 DOM；点击仍然在页面
     * session 上按顶层坐标派发（浏览器 hit-test 会把事件路由进子帧）。
     */
    this.frames = new Map()
    /** sessionId -> Map(ref -> frameId)：跨域帧里元素的 ref 归属，动作时据此选会话。 */
    this.refHomes = new Map()
    this.chrome = undefined
    this.xvfb = undefined
    this.display = undefined
    this.port = undefined
    this.executable = undefined
    this.userAgent = undefined
    this.mode = undefined
    this.startedAt = undefined
    this.lastUsedAt = Date.now()
    this.starting = undefined
    this.stopping = false
    this.idleTimer = undefined
    /** Per-session idle-tab reaper; see scheduleTabReaper. */
    this.idleTabTimer = undefined
    /**
     * Chrome exits the plugin did not ask for (guard kill, crash, OOM). Each
     * one costs every open tab and costs the next call a browser cold start, so
     * expose the count in status instead of letting it look like a normal page.
     */
    this.restarts = 0
    /** Last Chrome exit: { at, code, signal, expected }; expected=false is a kill. */
    this.lastExit = undefined
    /** sessionId -> pending effect-idle timer (see {@link BrowserManager#finishAction}). */
    this.idleFxTimers = new Map()
    /** Last page of every session seen in this process, so a browser restart can
     * reopen it instead of dropping the session back to about:blank. */
    this.lastUrls = new Map()
    /**
     * sessionId -> Map(ref -> { tag, type, label, value, href, docId }).
     * Lets a stale click/type recover from the page's own next element only
     * when the document is unchanged and the old role/name maps to one target.
     */
    this.refMeta = new Map()
    /**
     * sessionId -> { docId, inventory: Map(ref -> descriptor), text, textTotal, at }.
     * The full inventory never goes to the model; it exists so a `diff` snapshot
     * can say which refs are genuinely new, changed or gone.
     */
    this.lastSnapshots = new Map()
    /** sessionId -> latest full inventory (even for untracked observations). */
    this.latestInventories = new Map()
    /** sessionId -> { console: [], network: [], pending: Map(requestId -> start) } */
    this.diagnosticRings = new Map()
    /** Session whose tab the hub currently keeps in front, for `/state`. */
    this.watchedSessionId = undefined
  }

  /**
   * Everything the panel needs to render a status line.
   *
   * @param sessionId - optional session whose own page state is included.
   * @returns browser-level state, plus `session` when an id was given.
   */
  /** 记一条原生弹窗（每个会话最多留 10 条）。 */
  recordDialog(sessionId, entry) {
    const list = this.dialogs.get(sessionId) ?? []
    list.push(entry)
    if (list.length > 10) list.splice(0, list.length - 10)
    this.dialogs.set(sessionId, list)
  }

  /** 取走某会话在 `sinceAt` 之后记下的弹窗（取走即清，避免重复上报）。 */
  takeDialogs(sessionId, sinceAt = 0) {
    const list = this.dialogs.get(sessionId)
    if (list === undefined || list.length === 0) return []
    const picked = list.filter((entry) => entry.at >= sinceAt)
    if (picked.length === 0) return []
    const rest = list.filter((entry) => entry.at < sinceAt)
    if (rest.length === 0) this.dialogs.delete(sessionId)
    else this.dialogs.set(sessionId, rest)
    return picked
  }

  /** 看一眼最近的原生弹窗（不清空）——status 会被面板高频调用，不能顺手把消息吃掉。 */
  peekDialogs(sessionId, limit = 3) {
    const list = this.dialogs.get(sessionId) ?? []
    return list.slice(Math.max(0, list.length - limit))
  }

  /** 动作结果里附上这次动作期间弹出来的原生弹窗。 */
  /**
   * 一次动作的「回执」：这期间弹出的原生对话框、开始的下载、页面自己开的新 tab。
   *
   * 三样东西都发生在页面里、都不在动作的直接返回值里，但模型必须马上知道——
   * 否则「点了没反应」「下载去哪了」「OAuth 窗口在哪」只能靠猜。
   */
  withActionExtras(sessionId, before, result) {
    const since = before?.at ?? 0
    const dialogs = this.takeDialogs(sessionId, since)
    const extras = this.takeActionExtras(sessionId, since)
    const merged = { ...result }
    if (dialogs.length > 0) merged.dialogs = dialogs
    if (extras.downloads.length > 0) merged.downloads = extras.downloads
    if (extras.newTabs.length > 0) merged.newTabs = extras.newTabs
    return merged
  }

  /**
   * 取出这次动作期间开始的下载和页面自己开的 tab（取过就标记已报，不重复报）。
   *
   * @param sessionId - 动作所属会话。
   * @param sinceAt - 动作开始时间。
   * @returns `{ downloads, newTabs }`。
   */
  takeActionExtras(sessionId, sinceAt) {
    const record = this.sessions.get(sessionId)
    const downloads = []
    for (const entry of this.downloads) {
      if (entry.reported || entry.at < sinceAt - 50) continue
      if (entry.sessionId !== undefined && entry.sessionId !== sessionId) continue
      entry.reported = true
      downloads.push({
        filename: entry.filename,
        path: entry.path ?? (entry.remoteSource === undefined ? join(entry.dir, entry.guid ?? entry.filename) : undefined),
        state: entry.state,
        url: entry.url,
        ...(entry.remoteSource === undefined ? {} : { remotePath: entry.remoteSource }),
        ...(entry.error === undefined ? {} : { error: entry.error }),
      })
    }
    const newTabs = []
    for (const entry of this.openTabs.values()) {
      if (entry.reported || entry.at < sinceAt) continue
      if (record === undefined || entry.openerId !== record.targetId) continue
      entry.reported = true
      newTabs.push({ targetId: entry.targetId, url: entry.url, title: entry.title })
    }
    return { downloads, newTabs }
  }

  async status(sessionId) {
    const base = {
      running: this.cdp !== undefined,
      mode: this.mode ?? null,
      executable: this.executable ?? null,
      userAgent: this.userAgent ?? null,
      profileDir: this.profileLocation(),
      downloadsDir: this.downloadsDirPath(),
      port: this.port ?? null,
      display: this.display ?? null,
      startedAt: this.startedAt ?? null,
      sessions: this.sessions.size,
      maxTabs: Number(this.config.maxTabs ?? 0),
      idleTabMinutes: Number(this.config.idleTabMinutes ?? 0),
      restarts: this.restarts,
      lastExit: this.lastExit ?? null,
      attached: this.attached === true,
      watched: this.watchedSessionId ?? null,
      remote: this.remoteStatus(),
    }
    if (sessionId === undefined) return base
    const record = this.sessions.get(sessionId)
    if (record === undefined) {
      return {
        ...base,
        session: { id: sessionId, open: false, url: null, title: null, viewport: null, watched: false, createdAt: null },
      }
    }
    let url
    let title
    let viewport
    try {
      const info = await record.page.evaluate(
        'JSON.stringify({url: location.href, title: document.title, w: innerWidth, h: innerHeight})',
      )
      const parsed = JSON.parse(info)
      url = parsed.url
      title = parsed.title
      viewport = { width: parsed.w, height: parsed.h }
      record.url = url
      record.title = title
      if (typeof url === 'string' && url !== '' && url !== 'about:blank') this.lastUrls.set(sessionId, url)
    } catch {
      /* the page may be navigating; report what we last saw */
      url = record.url
      title = record.title
    }
    const dialogs = this.peekDialogs(sessionId)
    const downloads = this.recentDownloads(sessionId, 3)
    const openedTabs = [...this.openTabs.values()]
      .filter((entry) => entry.openerId === record.targetId)
      .map((entry) => ({ targetId: entry.targetId, url: entry.url, title: entry.title }))
    return {
      ...base,
      ...(dialogs.length > 0 ? { dialogs } : {}),
      ...(downloads.length > 0 ? { downloads } : {}),
      ...(openedTabs.length > 0 ? { tabs: openedTabs } : {}),
      session: {
        id: sessionId,
        open: true,
        label: record.label ?? null,
        url: url ?? null,
        title: title ?? null,
        viewport: viewport ?? null,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
        watched: this.watchedSessionId === sessionId,
      },
    }
  }

  /** Every open session tab, newest first — the sidebar overview's data. */
  listSessions() {
    const entries = [...this.sessions.values()].map((record) => ({
      id: record.id,
      label: record.label ?? null,
      url: record.url ?? null,
      title: record.title ?? null,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      watched: this.watchedSessionId === record.id,
    }))
    entries.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    return entries
  }

  /** Absolute path of the persistent local Chrome profile (local mode). */
  profileDir() {
    const configured = this.config.profileDir
    if (configured !== undefined && configured !== '') return configured.replace(/^~(?=\/)/, homedir())
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    return join(home, 'webpilot', 'profile')
  }

  /** Location shown to the panel and status: remote host path or local profile. */
  profileLocation() {
    if (this.remoteTarget !== undefined) return this.remoteTarget.profileHostDir
    if (this.attached === true || Number(this.config.attachPort) > 0) {
      return typeof this.config.profileDir === 'string' && this.config.profileDir !== ''
        ? this.config.profileDir
        : '(attached browser profile)'
    }
    return this.profileDir()
  }

  /** Release the local profile lease, if this manager holds one. */
  releaseProfileLease() {
    const lease = this.profileLease
    if (lease === undefined) return false
    this.profileLease = undefined
    return releaseLocalLease(lease)
  }

  /** The remote block of status(); null when running the local browser. */
  remoteStatus() {
    if (this.remoteTarget === undefined) return null
    const target = this.remoteTarget
    return {
      host: target.host,
      port: target.port,
      user: target.user,
      cdpPort: target.cdpPort,
      container: target.container,
      image: target.image,
      baseDir: target.baseDir,
      profileDir: target.profileHostDir,
      downloadsDir: target.downloadsHostDir,
      uploadsDir: target.uploadsHostDir,
      logsDir: target.logsHostDir,
      active: this.remoteHost !== undefined,
    }
  }

  /** The live record for one session, or undefined when it has no tab. */
  session(sessionId) {
    return this.sessions.get(sessionId)
  }

  /** Start (or reuse) the browser process. */
  async ensureBrowser() {
    this.lastUsedAt = Date.now()
    if (this.cdp !== undefined) return
    if (this.starting !== undefined) return this.starting
    this.starting = this.start()
      .catch(async (error) => {
        // A failed local launch may have left a profile lease, Xvfb or a
        // half-started Chrome behind. Clean up once here so every caller sees
        // a failed start with no leaked runtime.
        if (this.chrome !== undefined || this.cdp !== undefined || this.remoteHost !== undefined || this.xvfb !== undefined) {
          await this.stop({ keepProfile: true }).catch(() => {})
        } else {
          this.releaseProfileLease()
        }
        throw error
      })
      .finally(() => {
        this.starting = undefined
      })
    return this.starting
  }

  /**
   * The tab belonging to one session, created on first use.
   *
   * Creation activates the tab once — without it the target never receives
   * injected input (see the module header) — and records it so the hub can put
   * the foreground back where a watching human expects it.
   *
   * @param sessionId - the calling DSH session.
   * @param options - optional display label and first URL.
   * @returns the session record.
   */
  /**
   * 接管一个页面 target：启用域、装弹窗处理、设视口、激活一次。
   *
   * 新建 tab（ensureSession）和接管页面自己开的 tab（useTab）走同一套，
   * 否则接管来的页面会漏掉弹窗处理，原生 confirm 一开就卡住后续所有命令。
   *
   * @param sessionId - 该页面归属的会话。
   * @param page - 已 attach 的页面会话。
   */
  async installPage(sessionId, page) {
    await page.enable()
    this.installDiagnostics(sessionId, page)
    // 原生 alert/confirm 不处理的话，页面会一直等在那儿：之后每一次 CDP 输入和
    // evaluate 都会挂到超时（官方 toolset 文档里写的是 60 秒）。默认 dismiss——
    // 确认框自动点「确定」比自动点「取消」危险得多；只有动作显式声明 acceptDialog
    // 的那一次才接受，并把弹窗内容记下来报给模型。
    page.on('Page.javascriptDialogOpening', (params) => {
      const armed = this.dialogAccept.get(sessionId)
      const accept = armed !== undefined && Date.now() <= armed.until
      if (accept) this.dialogAccept.delete(sessionId)
      const entry = {
        type: scrub(params.type ?? 'alert', 20),
        message: scrub(params.message ?? '', 200),
        url: scrub(params.url ?? '', 200),
        at: Date.now(),
        accepted: accept,
      }
      this.recordDialog(sessionId, entry)
      this.logger?.debug?.(`${accept ? 'accepted' : 'dismissed'} a ${entry.type} dialog on ${sessionId}`)
      const reply = accept
        ? { accept: true, ...(params.type === 'prompt' && armed?.promptText ? { promptText: armed.promptText } : {}) }
        : { accept: false }
      page.send('Page.handleJavaScriptDialog', reply).catch(() => {})
    })
    // 跨域 iframe（OOPIF）是独立 target：给页面开 auto-attach，子会话到了就登记，
    // 读它自己的 DOM、回报顶层坐标；帧被摘掉时清掉登记，旧 ref 自然失效。
    this.watchFrameAttachments(sessionId, page, undefined)
    await this.applyViewport(page)
    // The one activation that matters: a target that was never activated drops
    // every Input.* call for the rest of its life.
    await this.cdp.activate(page.targetId).catch(() => {})
  }

  /** Per-session diagnostic ring buffer; lazily created. */
  diagnosticsState(sessionId) {
    let state = this.diagnosticRings.get(sessionId)
    if (state === undefined) {
      state = { console: [], network: [], pending: new Map() }
      this.diagnosticRings.set(sessionId, state)
    }
    return state
  }

  /**
   * Capture console, exceptions and failed/successful XHR/fetch responses.
   *
   * Headers, bodies and cookies are never captured. URLs are redacted when the
   * model reads the report (default: path only). This is intentionally a small
   * diagnostic ring, not a HAR or a tracing profiler.
   */
  installDiagnostics(sessionId, page) {
    const state = this.diagnosticsState(sessionId)
    const pushConsole = (entry) => {
      state.console.push(entry)
      if (state.console.length > 200) state.console.splice(0, state.console.length - 200)
    }
    const pushNetwork = (entry) => {
      state.network.push(entry)
      if (state.network.length > 200) state.network.splice(0, state.network.length - 200)
    }
    page.send('Log.enable').catch(() => {})
    page.send('Network.enable').catch(() => {})
    page.on('Runtime.consoleAPICalled', (params) => {
      const text = (params?.args ?? []).map(remoteObjectText).join(' ')
      pushConsole({
        at: Date.now(),
        source: 'console',
        level: String(params?.type ?? 'log'),
        text,
        ...(typeof params?.stackTrace?.callFrames?.[0]?.url === 'string'
          ? { url: params.stackTrace.callFrames[0].url }
          : {}),
      })
    })
    page.on('Runtime.exceptionThrown', (params) => {
      const details = params?.exceptionDetails ?? {}
      pushConsole({
        at: Date.now(),
        source: 'exception',
        level: 'error',
        text: String(details.exception?.description ?? details.text ?? 'uncaught exception'),
        ...(typeof details.url === 'string' ? { url: details.url } : {}),
      })
    })
    page.on('Log.entryAdded', (params) => {
      const entry = params?.entry ?? {}
      pushConsole({
        at: Date.now(),
        source: String(entry.source ?? 'log'),
        level: String(entry.level ?? 'info'),
        text: String(entry.text ?? ''),
        ...(typeof entry.url === 'string' && entry.url !== '' ? { url: entry.url } : {}),
      })
    })
    page.on('Network.requestWillBeSent', (params) => {
      if (typeof params?.requestId !== 'string') return
      state.pending.set(params.requestId, {
        method: String(params.request?.method ?? 'GET'),
        url: String(params.request?.url ?? ''),
        type: String(params.type ?? 'Other'),
        timestamp: Number(params.timestamp) || 0,
      })
      if (state.pending.size > 400) {
        const oldest = state.pending.keys().next().value
        if (oldest !== undefined) state.pending.delete(oldest)
      }
    })
    page.on('Network.responseReceived', (params) => {
      const pending = state.pending.get(params?.requestId)
      const response = params?.response ?? {}
      const start = pending?.timestamp ?? 0
      const elapsed = Number(params?.timestamp) - start
      pushNetwork({
        at: Date.now(),
        method: pending?.method ?? 'GET',
        url: String(response.url ?? pending?.url ?? ''),
        type: String(params?.type ?? pending?.type ?? 'Other'),
        status: Number(response.status) || null,
        statusText: String(response.statusText ?? ''),
        mimeType: String(response.mimeType ?? ''),
        failed: false,
        ...(start > 0 && Number.isFinite(elapsed) ? { durationMs: Math.round(elapsed * 1000) } : {}),
      })
      if (typeof params?.requestId === 'string') state.pending.delete(params.requestId)
    })
    page.on('Network.loadingFailed', (params) => {
      const pending = state.pending.get(params?.requestId)
      const start = pending?.timestamp ?? 0
      const elapsed = Number(params?.timestamp) - start
      pushNetwork({
        at: Date.now(),
        method: pending?.method ?? 'GET',
        url: pending?.url ?? '',
        type: String(params?.type ?? pending?.type ?? 'Other'),
        status: null,
        failed: true,
        errorText: String(params?.errorText ?? 'loading failed'),
        ...(params?.canceled === true ? { canceled: true } : {}),
        ...(start > 0 && Number.isFinite(elapsed) ? { durationMs: Math.round(elapsed * 1000) } : {}),
      })
      if (typeof params?.requestId === 'string') state.pending.delete(params.requestId)
    })
  }

  /**
   * Read a bounded diagnostic report. `clear` empties the rings after reading
   * so the next call can report only what happened since the last look.
   */
  async diagnostics(sessionId, { kind = 'all', limit = 50, includeQuery = false, clear = false } = {}) {
    const allowed = new Set(['console', 'network', 'perf', 'all'])
    if (!allowed.has(kind)) throw new Error('kind must be console, network, perf, or all')
    const max = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)))
    const page = await this.pageFor(sessionId)
    const state = this.diagnosticsState(sessionId)
    const now = Date.now()
    const consoleEntries = (kind === 'console' || kind === 'all')
      ? state.console.slice(-max).map((entry) => ({
        ageMs: Math.max(0, now - entry.at),
        source: entry.source,
        level: entry.level,
        text: redactDiagnosticText(entry.text),
        ...(entry.url === undefined ? {} : { url: redactDiagnosticUrl(entry.url, { includeQuery }) }),
      }))
      : undefined
    const networkEntries = (kind === 'network' || kind === 'all')
      ? state.network.slice(-max).map((entry) => ({
        ageMs: Math.max(0, now - entry.at),
        method: entry.method,
        url: redactDiagnosticUrl(entry.url, { includeQuery }),
        type: entry.type,
        status: entry.status,
        ...(entry.statusText === undefined || entry.statusText === '' ? {} : { statusText: entry.statusText }),
        ...(entry.mimeType === undefined || entry.mimeType === '' ? {} : { mimeType: entry.mimeType }),
        ...(entry.failed ? { failed: true } : {}),
        ...(entry.errorText === undefined ? {} : { errorText: redactDiagnosticText(entry.errorText, 200) }),
        ...(entry.canceled === true ? { canceled: true } : {}),
        ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      }))
      : undefined
    let perf
    if (kind === 'perf' || kind === 'all') {
      perf = { available: false }
      try {
        await page.send('Performance.enable').catch(() => {})
        const metrics = await page.send('Performance.getMetrics').catch(() => null)
        const wanted = new Set([
          'Timestamp', 'Documents', 'Frames', 'Nodes', 'LayoutCount', 'RecalcStyleCount',
          'JSHeapUsedSize', 'JSHeapTotalSize', 'TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration',
        ])
        const values = {}
        for (const metric of metrics?.metrics ?? []) {
          if (!wanted.has(metric.name)) continue
          const value = Number(metric.value)
          if (Number.isFinite(value)) values[metric.name] = Math.round(value * 100) / 100
        }
        const timing = await page.evaluate(`(() => {
          const nav = performance.getEntriesByType('navigation')[0];
          const resources = performance.getEntriesByType('resource');
          const paints = performance.getEntriesByType('paint');
          return JSON.stringify({
            navigation: nav ? {
              domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
              loadMs: Math.round(nav.loadEventEnd),
              responseEndMs: Math.round(nav.responseEnd),
              transferSize: nav.transferSize,
              encodedBodySize: nav.encodedBodySize,
              decodedBodySize: nav.decodedBodySize,
            } : null,
            resources: {
              count: resources.length,
              transferSize: Math.round(resources.reduce((sum, entry) => sum + (entry.transferSize || 0), 0)),
              encodedBodySize: Math.round(resources.reduce((sum, entry) => sum + (entry.encodedBodySize || 0), 0)),
            },
            paints: paints.map((entry) => ({ name: entry.name, startMs: Math.round(entry.startTime) })),
          });
        })()`).catch(() => null)
        perf = {
          available: Object.keys(values).length > 0 || timing !== null,
          metrics: values,
          ...(timing === null ? {} : JSON.parse(timing)),
        }
      } catch (error) {
        perf = { available: false, error: redactDiagnosticText(error?.message ?? String(error), 200) }
      }
    }
    const report = {
      sessionId,
      url: redactDiagnosticUrl(await page.evaluate('location.href').catch(() => ''), { includeQuery }),
      title: await page.evaluate('document.title').catch(() => ''),
      ...(consoleEntries === undefined ? {} : { console: { count: state.console.length, entries: consoleEntries } }),
      ...(networkEntries === undefined ? {} : { network: { count: state.network.length, entries: networkEntries } }),
      ...(perf === undefined ? {} : { perf }),
    }
    if (clear === true) {
      if (consoleEntries !== undefined) state.console.length = 0
      if (networkEntries !== undefined) state.network.length = 0
    }
    return report
  }

  /**
   * 声明「下一个对话框我要接受」。
   *
   * 只在 3 秒窗口内对第一个弹窗生效，随后自动失效：脚本连开两个 confirm 时，
   * 第二个仍然按默认取消处理。
   *
   * @param sessionId - 动作所属会话。
   * @param options - `acceptDialog: true` 时生效，`dialogText` 填 prompt 的回复。
   */
  armDialogAccept(sessionId, options = {}) {
    if (options.acceptDialog !== true) return
    this.dialogAccept.set(sessionId, {
      until: Date.now() + 3_000,
      promptText: typeof options.dialogText === 'string' ? options.dialogText : '',
    })
  }

  async ensureSession(sessionId, { label, url } = {}) {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      existing.lastUsedAt = Date.now()
      this.touch()
      return existing
    }
    await this.ensureBrowser()
    await this.reapTabs(sessionId)
    const target = url ?? this.lastUrls.get(sessionId) ?? this.config.startUrl ?? 'about:blank'
    const page = await this.cdp.newPage(target)
    try {
      await this.installPage(sessionId, page)
    } catch (error) {
      await page.close().catch(() => {})
      throw error
    }
    const record = {
      id: sessionId,
      label: label ?? undefined,
      page,
      targetId: page.targetId,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      url: target,
      title: undefined,
    }
    this.sessions.set(sessionId, record)
    this.touch()
    this.logger?.info?.(`session tab opened (${sessionId}${label !== undefined ? `, ${label}` : ''})`)
    this.onEvent({ type: 'session-created', sessionId })
    return record
  }

  /** Apply the emulated viewport so the panel's canvas space matches the page. */
  async applyViewport(page, viewport = this.viewportSize()) {
    await page
      .send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      .catch(() => {})
  }

  /** Configured emulated viewport, falling back to the window size. */
  viewportSize() {
    const raw = String(this.config.viewport ?? this.config.windowSize ?? '1440x900')
    const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(raw.trim())
    if (match === null) return { width: 1440, height: 900 }
    return { width: Number(match[1]), height: Number(match[2]) }
  }

  /** Bring one session's tab to the front (the hub does this for watched panels). */
  async activateSession(sessionId) {
    const record = this.sessions.get(sessionId)
    if (record === undefined || this.cdp === undefined) return false
    await this.cdp.activate(record.targetId).catch(() => {})
    return true
  }

  /** Remember which session the hub is streaming, so `/state` can report it. */
  setWatched(sessionId) {
    this.watchedSessionId = sessionId
  }

  /**
   * Close one session's tab and forget it.
   *
   * @param sessionId - the session to tear down.
   * @param options - reason recorded in the log and returned to callers;
   *   `keepUrl` remembers the page instead of forgetting it, which is what a
   *   capacity eviction wants: the next call reopens the same URL.
   * @returns whether a tab was actually closed.
   */
  async closeSession(sessionId, { reason = 'closed', keepUrl = false } = {}) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) return false
    if (keepUrl) {
      // Eviction must not silently reopen an old URL when the tab has since
      // navigated (SPA clicks do not update record.url). Ask the page once, with
      // a short timeout so a wedged renderer cannot block teardown.
      let url = record.url
      try {
        const live = await record.page.evaluate('location.href', { timeoutMs: 1_000 })
        if (typeof live === 'string' && live !== '' && live !== 'about:blank') url = live
      } catch {
        /* the page may be navigating or unresponsive; fall back to the last URL we saw */
      }
      if (typeof url === 'string' && url !== '' && url !== 'about:blank') this.lastUrls.set(sessionId, url)
    }
    this.clearIdleFx(sessionId)
    this.sessions.delete(sessionId)
    for (const key of [...this.frames.keys()]) {
      if (key.startsWith(`${sessionId}:`)) this.frames.delete(key)
    }
    this.refHomes.delete(sessionId)
    this.refMeta.delete(sessionId)
    this.lastSnapshots.delete(sessionId)
    this.latestInventories.delete(sessionId)
    this.diagnosticRings.delete(sessionId)
    if (this.watchedSessionId === sessionId) this.watchedSessionId = undefined
    await record.page.close().catch(() => {})
    await this.cdp?.closeTarget(record.targetId).catch(() => {})
    if (!keepUrl) this.lastUrls.delete(sessionId)
    this.logger?.info?.(`session tab closed (${sessionId}, ${reason})`)
    this.onEvent({ type: 'session-closed', sessionId, reason })
    return true
  }

  /** Close every session tab, keeping the browser process alive. */
  async closeAllSessions(reason = 'closed') {
    for (const sessionId of [...this.sessions.keys()]) {
      await this.closeSession(sessionId, { reason }).catch(() => {})
    }
  }

  /**
   * Close tabs whose DSH session has gone quiet, keeping the newest tab and the
   * tab the human is watching. The URL is remembered so the evicted session
   * reopens where it left off, just like a `maxTabs` eviction.
   *
   * This is deliberately per-tab: `idleShutdownMinutes` only fires when *no*
   * session is using the shared browser, so one live session used to pin every
   * finished session's heavy page in memory until chrome-guard killed Chrome.
   *
   * @returns how many tabs were closed.
   */
  async reapIdleSessions() {
    const victims = pickIdleSessions(this.sessions.values(), {
      minutes: this.config.idleTabMinutes,
      watchedId: this.watchedSessionId,
    })
    let closed = 0
    for (const victim of victims) {
      // A tool call can touch a session while we await a previous close; never
      // close the record that replaced the one this pass selected.
      if (this.sessions.get(victim.id) !== victim) continue
      if (await this.closeSession(victim.id, { reason: 'idle', keepUrl: true }).catch(() => false)) closed += 1
    }
    if (closed > 0) this.logger?.info?.(`closed ${closed} idle session tab${closed === 1 ? '' : 's'}`)
    return closed
  }

  /**
   * Hold the open tab count under `config.maxTabs`, oldest tab first.
   *
   * Called just before a new tab is opened — the only place the count can grow.
   * Eviction is lossless: the page URL is remembered, so the evicted session's
   * next call reopens where it left off instead of falling back to `startUrl`.
   *
   * Without a cap the count only ever rises, because a tab is closed when its
   * session is disposed, and sessions outlive the work that used them. One host
   * reached ~340 tabs / 330 Chrome processes in a single browser that way and
   * swapped itself to a load average of 204.
   *
   * @param requestingId - the session about to open a tab; never evicted.
   */
  async reapTabs(requestingId) {
    const limit = Number(this.config.maxTabs ?? 0)
    if (!Number.isFinite(limit) || limit <= 0) return
    while (this.sessions.size >= limit) {
      const candidates = [...this.sessions.values()].filter((record) => record.id !== requestingId)
      // The tab a human is watching goes last: closing the page someone is
      // looking at is worse than carrying one tab over the cap for a moment.
      candidates.sort((a, b) => {
        const watched = Number(a.id === this.watchedSessionId) - Number(b.id === this.watchedSessionId)
        return watched === 0 ? a.lastUsedAt - b.lastUsedAt : watched
      })
      const victim = candidates[0]
      if (victim === undefined) return
      if (typeof victim.url === 'string' && victim.url !== '' && victim.url !== 'about:blank') {
        this.lastUrls.set(victim.id, victim.url)
      }
      const before = this.sessions.size
      await this.closeSession(victim.id, { reason: 'evicted', keepUrl: true }).catch(() => {})
      // A tab that would not close would spin this loop forever; give up and
      // let the new tab push one over the cap instead.
      if (this.sessions.size >= before) return
    }
  }

  /**
   * The UA Chrome is launched with: the configured override when one is set,
   * otherwise a clean UA built from the binary's real major version.
   */
  launchUserAgent(majorVersion) {
    const configured = typeof this.config.userAgent === 'string' ? this.config.userAgent.trim() : ''
    if (configured !== '') return configured
    return cleanUserAgent(majorVersion ?? detectChromeMajor(this.executable))
  }

  /**
   * Chromium argv shared by the local and remote runtimes.
   *
   * `profileDir` and `port` are in the runtime's own namespace: local paths for
   * local Chrome, container paths (`/profile`, the remote CDP port) when remote.
   * Remote mode is always headless and always runs as root in the container.
   */
  buildChromeArgs({ mode, profileDir, port, remote = false }) {
    const args = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-features=Translate,OptimizationHints,MediaRouter',
      '--password-store=basic',
      '--use-mock-keychain',
      '--hide-crash-restore-bubble',
      `--window-size=${(this.config.windowSize ?? '1440x900').replace('x', ',')}`,
      '--window-position=0,0',
    ]
    if (mode === 'headless') args.push('--headless=new')
    if (remote) {
      args.push('--remote-debugging-address=127.0.0.1')
      // Remote profiles are long-lived automation profiles: stop the component
      // updater from downloading hundreds of MB of speech/translate/Safe
      // Browsing payloads that this headless browser never uses. `remote.js`
      // prunes the existing component caches on start as well.
      args.push('--disable-component-update')
    }
    if (remote || (typeof process.getuid === 'function' && process.getuid() === 0)) args.push('--no-sandbox')
    // A headless Chrome identifies itself as `HeadlessChrome`, which sites use
    // to serve degraded pages and to gate logins — the human has to be able to
    // take this tab over, so present the same surface a headed browser would.
    args.push(`--user-agent=${this.userAgent}`)
    // Keep `navigator.webdriver` and the related automation tells off; some
    // bot walls (and SSO flows) gate on them. Site-visible behaviour only, no
    // CDP capability changes.
    args.push('--disable-blink-features=AutomationControlled')
    // Language and timezone are two of the cheapest bot-wall signals: an
    // account that lives in one place but reports another zone, in a language
    // its owner never writes, is a mismatch real browsers do not have.
    const languages = String(this.config.languages ?? '').trim()
    if (languages !== '') {
      const primary = (languages.split(',')[0] ?? '').trim()
      if (primary !== '') args.push(`--lang=${primary}`)
      args.push(`--accept-lang=${languages}`)
    }
    if (Array.isArray(this.config.extraArgs)) args.push(...this.config.extraArgs)
    // Chrome always needs at least one page target; sessions open their own.
    args.push('about:blank')
    return args
  }

  async start() {
    if (this.remoteTarget !== undefined) {
      if (Number(this.config.attachPort) > 0) throw new Error('configure either remote or attachPort, not both')
      return this.startRemote()
    }
    if (Number(this.config.attachPort) > 0) return this.startAttached()
    this.executable = resolveBrowserPath(this.config.browserPath)
    this.userAgent = this.launchUserAgent()
    const profileDir = this.profileDir()
    mkdirSync(profileDir, { recursive: true })
    if (this.config.profileLock !== false) {
      this.profileLease = acquireLocalLease(leasePathFor(profileDir))
    }

    const wanted = this.config.mode ?? 'auto'
    const xvfb = resolveXvfb()
    let mode = 'headless'
    let display = process.env.DISPLAY
    if (wanted === 'auto' || wanted === 'headed') {
      if (display !== undefined && display !== '') {
        mode = 'headed'
      } else if (xvfb !== undefined) {
        const base = Number((this.config.xvfbDisplay ?? ':99').replace(/^:/, '')) || 99
        for (let offset = 0; offset < 12; offset += 1) {
          const candidate = `:${base + offset}`
          if (!displayAvailable(candidate)) continue
          await this.startXvfb(xvfb, candidate)
          display = candidate
          mode = 'headed'
          break
        }
        if (mode !== 'headed' && wanted === 'headed') throw new Error('no free X display for the headed browser')
      } else if (wanted === 'headed') {
        throw new Error('headed mode requested but neither $DISPLAY nor Xvfb is available')
      }
    }

    const port = this.config.port !== undefined && this.config.port > 0 ? this.config.port : await freePort()
    const args = this.buildChromeArgs({ mode, profileDir, port })

    const env = { ...process.env }
    if (mode === 'headed' && display !== undefined) env.DISPLAY = display
    const timezone = String(this.config.timezone ?? '').trim()
    if (timezone !== '') env.TZ = timezone
    this.chrome = spawn(this.executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    this.chrome.stdout.on('data', (chunk) => this.logger?.debug?.(`chrome: ${String(chunk).trim()}`))
    this.chrome.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') this.logger?.debug?.(`chrome: ${text}`)
    })
    this.chrome.on('exit', (code, signal) => {
      const expected = this.stopping === true
      this.lastExit = { at: Date.now(), code: code ?? null, signal: signal ?? null, expected }
      if (!expected) this.restarts += 1
      this.logger?.[expected ? 'info' : 'warn']?.(`chrome exited ${expected ? '' : 'unexpectedly '}(code=${code} signal=${signal})`)
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
      clearTimeout(this.idleTabTimer)
      this.idleTabTimer = undefined
      this.clearAllIdleFx()
      this.cdp?.close()
      this.cdp = undefined
      this.sessions.clear()
      this.watchedSessionId = undefined
      // A dead browser invalidates every page-scoped map; leaving them behind
      // would keep stale refs, frame sessions and popup entries for the life of
      // the host process across every guard kill.
      this.frames.clear()
      this.refHomes.clear()
      this.refMeta.clear()
      this.lastSnapshots.clear()
      this.latestInventories.clear()
      this.diagnosticRings.clear()
      this.openTabs.clear()
      this.dialogs.clear()
      this.dialogAccept.clear()
      this.chrome = undefined
      this.releaseProfileLease()
      // Chrome 自己死掉（崩溃、被守护脚本按死）时不会走到 stop()，Xvfb 得在这里收。
      this.stopXvfb()
      this.onEvent({ type: 'browser-stopped' })
    })

    this.port = port
    this.mode = mode
    this.display = mode === 'headed' ? display : undefined

    const version = await fetchVersion(port, this.config.startTimeoutMs ?? 20_000)
    this.cdp = await Cdp.connect(port, { version })
    this.cdp.onClose(() => {
      this.sessions.clear()
    })
    this.setupBrowserWatches()
    this.startedAt = Date.now()
    this.logger?.info?.(`browser ready (mode=${mode} port=${port} profile=${profileDir})`)
    this.scheduleIdleShutdown()
    this.scheduleTabReaper()
    this.onEvent({ type: 'browser-started' })
  }

  /**
   * Attach to an existing Chrome/Chromium DevTools endpoint on loopback.
   *
   * The browser and its profile stay owned by the user. WebPilot only attaches,
   * never launches or closes it; `stop()` detaches and leaves the browser and
   * every tab it did not create alone. Useful when the user's daily Chrome is
   * started with `--remote-debugging-port` (or reached through an SSH tunnel).
   */
  async startAttached() {
    const port = Math.round(Number(this.config.attachPort))
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('attachPort must be an integer between 1 and 65535')
    }
    const version = await fetchVersion(port, this.config.startTimeoutMs ?? 20_000)
    const cdp = await Cdp.connect(port, { version })
    this.port = port
    this.mode = 'attached'
    this.display = undefined
    this.executable = `127.0.0.1:${port}`
    const configuredUa = typeof this.config.userAgent === 'string' ? this.config.userAgent.trim() : ''
    this.userAgent = configuredUa !== '' ? configuredUa : (typeof version['User-Agent'] === 'string' ? version['User-Agent'] : null)
    this.cdp = cdp
    this.attached = true
    this.cdp.onClose(() => this.handleAttachedClose())
    this.setupBrowserWatches()
    this.startedAt = Date.now()
    this.logger?.info?.(`attached to existing browser (port=${port})`)
    this.scheduleIdleShutdown()
    this.scheduleTabReaper()
    this.onEvent({ type: 'browser-started' })
  }

  /** The user's browser went away; drop the connection but never launch anything. */
  handleAttachedClose() {
    if (this.stopping === true) return
    if (this.attached !== true) return
    this.logger?.warn?.('attached browser connection closed')
    this.lastExit = { at: Date.now(), code: null, signal: null, expected: false, attached: true }
    this.attached = false
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    clearTimeout(this.idleTabTimer)
    this.idleTabTimer = undefined
    this.clearAllIdleFx()
    this.cdp?.close()
    this.cdp = undefined
    this.sessions.clear()
    this.watchedSessionId = undefined
    this.frames.clear()
    this.refHomes.clear()
    this.refMeta.clear()
    this.lastSnapshots.clear()
    this.latestInventories.clear()
    this.diagnosticRings.clear()
    this.openTabs.clear()
    this.dialogs.clear()
    this.dialogAccept.clear()
    this.onEvent({ type: 'browser-stopped' })
  }

  /**
   * Start the configured remote Chromium: one SSH tunnel + one container.
   *
   * The DSH host never launches a local browser in this mode. The local port is
   * chosen like the local path; the remote CDP port is the tunnel's far end, and
   * Chrome reports the local port in /json/version because it echoes the Host
   * header (the same reason the standalone tunnel experiment worked).
   */
  async startRemote() {
    const target = this.remoteTarget
    if (this.remoteHost !== undefined) await this.remoteHost.stop({ reason: 'stale-host' }).catch(() => {})
    const host = new RemoteBrowserHost({ target, logger: this.logger })
    // Record the host before the slow SSH/container handshake so a stop or
    // plugin unload that arrives mid-start can tear it down.
    this.remoteHost = host
    this.executable = `${target.label}/${target.image}`
    this.mode = 'headless'
    this.display = undefined
    const port = this.config.port !== undefined && this.config.port > 0 ? this.config.port : await freePort()
    const env = {}
    const timezone = String(this.config.timezone ?? '').trim()
    if (timezone !== '') env.TZ = timezone

    let version
    try {
      version = await host.start({
        localPort: port,
        env,
        lock: this.config.profileLock !== false,
        buildArgs: (remoteVersion) => {
          this.remoteVersion = remoteVersion
          this.userAgent = this.launchUserAgent(remoteVersion.major)
          return this.buildChromeArgs({
            mode: 'headless',
            profileDir: target.profilePath,
            port: target.cdpPort,
            remote: true,
          })
        },
      })
    } catch (error) {
      this.remoteHost = undefined
      const wrapped = new Error(`remote browser failed to start: ${error.message}`)
      wrapped.cause = error
      throw wrapped
    }

    this.port = port
    try {
      const payload = await fetchVersion(port, this.config.startTimeoutMs ?? 20_000)
      this.cdp = await Cdp.connect(port, { version: payload })
    } catch (error) {
      const logs = await host.containerLogs().catch(() => '')
      this.remoteHost = undefined
      this.cdp?.close()
      this.cdp = undefined
      await host.stop({ reason: 'cdp-not-ready' }).catch(() => {})
      const wrapped = new Error(
        `remote browser did not answer CDP on 127.0.0.1:${port}: ${error.message}${logs ? `\ncontainer logs:\n${logs}` : ''}`,
      )
      wrapped.cause = error
      throw wrapped
    }

    this.cdp.onClose(() => this.handleRemoteClose())
    this.setupBrowserWatches()
    this.startedAt = Date.now()
    this.logger?.info?.(
      `browser ready (mode=headless remote=${target.target} localPort=${port} profile=${target.profilePath} version=${version.version})`,
    )
    this.scheduleIdleShutdown()
    this.scheduleTabReaper()
    this.onEvent({ type: 'browser-started' })
  }

  /** The remote Chrome/CDP connection vanished without stop() asking for it. */
  handleRemoteClose() {
    if (this.stopping === true) return
    if (this.remoteHost === undefined) return
    const host = this.remoteHost
    this.remoteHost = undefined
    this.lastExit = { at: Date.now(), code: null, signal: null, expected: false, remote: true }
    this.restarts += 1
    this.logger?.warn?.('remote chrome connection closed unexpectedly')
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    clearTimeout(this.idleTabTimer)
    this.idleTabTimer = undefined
    this.clearAllIdleFx()
    this.cdp?.close()
    this.cdp = undefined
    this.sessions.clear()
    this.watchedSessionId = undefined
    this.frames.clear()
    this.refHomes.clear()
    this.refMeta.clear()
    this.lastSnapshots.clear()
    this.latestInventories.clear()
    this.diagnosticRings.clear()
    this.openTabs.clear()
    this.dialogs.clear()
    this.dialogAccept.clear()
    this.onEvent({ type: 'browser-stopped' })
    void host.stop({ reason: 'unexpected-close' }).catch((error) => this.logger?.warn?.(`remote browser cleanup failed: ${error.message}`))
  }

  async startXvfb(xvfb, display) {
    const screen = this.config.screen ?? '1440x900x24'
    this.xvfb = spawn(xvfb, [display, '-screen', '0', screen, '-nolisten', 'tcp', '-noreset'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    this.xvfb.stderr.on('data', (chunk) => this.logger?.debug?.(`xvfb: ${String(chunk).trim()}`))
    this.xvfb.on('exit', () => {
      this.xvfb = undefined
    })
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (existsSync(`/tmp/.X${display.replace(/^:/, '')}-lock`)) {
        await sleep(150)
        return
      }
      await sleep(100)
    }
    this.logger?.warn?.(`xvfb ${display} did not report a lock file; continuing`)
  }

  /** 下载落盘目录：默认与 profile 同级，`--purge` 卸载时不会连它一起删。 */
  downloadsDirPath() {
    const configured = typeof this.config.downloadsDir === 'string' ? this.config.downloadsDir.trim() : ''
    if (configured !== '') return configured.replace(/^~(?=\/)/, homedir())
    return join(dirname(this.profileDir()), 'downloads')
  }

  /**
   * Context for the upload path allowlist (`lib/upload-policy.js`).
   * `uploadRoots` is explicit ops config; empty uses the conservative defaults
   * (`~/workspace`, `~/Downloads`, and the browser's downloads directory).
   */
  uploadPolicyOptions() {
    const home = homedir()
    return {
      uploadRoots: this.config.uploadRoots,
      home,
      dshHome: process.env.DSH_HOME ?? join(home, '.dsh'),
      downloadsDir: this.downloadsDirPath(),
      profileDir: this.profileDir(),
    }
  }

  /**
   * 下载完成：把 Chrome 的 guid 文件名改回建议文件名（重名加 ` (n)`）。
   *
   * @param entry - 下载记录（会被就地更新 path / bytes）。
   */
  async finalizeDownload(entry) {
    if (entry.remoteSource !== undefined) {
      const host = this.remoteHost
      if (host === undefined) {
        entry.state = 'fetch-failed'
        entry.error = 'browser stopped before the remote download could be fetched'
        return
      }
      const temp = join(entry.dir, `.webpilot-remote-${entry.guid}.part`)
      try {
        await host.fetchFile(entry.remoteSource, temp)
        const target = await uniqueFilePath(entry.dir, entry.filename)
        await rename(temp, target)
        entry.path = target
        entry.state = 'completed'
        const info = await statOf(target)
        if (info !== null) entry.bytes = info.size
        await host.removeFile(entry.remoteSource)
      } catch (error) {
        await unlink(temp).catch(() => {})
        entry.state = 'fetch-failed'
        entry.error = String(error?.message ?? error)
        this.logger?.warn?.(`remote download fetch failed: ${entry.error}`)
      }
      return
    }
    const source = join(entry.dir, entry.guid)
    const target = await uniqueFilePath(entry.dir, entry.filename)
    try {
      await rename(source, target)
      entry.path = target
    } catch (error) {
      // 改名失败（文件被占用/已消失）就保留 guid 路径：至少模型还能找到文件。
      entry.path = source
      this.logger?.debug?.(`download rename failed: ${error.message}`)
    }
  }

  /** 最近一次动作期间开始的下载/新 tab 之外，也允许外部直接查最近几条。 */
  recentDownloads(sessionId, limit = 5) {
    return this.downloads
      .filter((entry) => entry.sessionId === undefined || entry.sessionId === sessionId)
      .slice(-Math.max(1, limit))
      .map((entry) => ({
        filename: entry.filename,
        path: entry.path ?? (entry.remoteSource === undefined ? join(entry.dir, entry.guid ?? entry.filename) : undefined),
        state: entry.state,
        at: entry.at,
        ...(entry.remoteSource === undefined ? {} : { remotePath: entry.remoteSource }),
        ...(entry.error === undefined ? {} : { error: entry.error }),
      }))
  }

  /**
   * 浏览器级事件：下载回执与「页面自己开的 tab」的发现。
   *
   * 两者都是 Browser/Target 域的事件，不带会话信息：下载按最近的动作用户归因，
   * 新 tab 按 openerId 归到开出它的那个会话。
   */
  setupBrowserWatches() {
    const cdp = this.cdp
    if (cdp === undefined) return
    const downloadsDir = this.downloadsDirPath()
    this.downloadsDir = downloadsDir
    try {
      mkdirSync(downloadsDir, { recursive: true })
    } catch (error) {
      this.logger?.debug?.(`download dir not created: ${error.message}`)
    }
    this.browserWatchers.forEach((off) => off())
    this.browserWatchers = []
    // Remote Chrome writes to its own container path; the host directory is
    // bind-mounted there and finalizeDownload pulls the completed file back.
    const chromeDownloadsDir = this.remoteTarget === undefined ? downloadsDir : this.remoteTarget.downloadsPath
    // allowAndName：Chrome 用 guid 落盘，不会和已有文件撞名；完成后再由我们改回
    // 建议文件名（重名就加 (1)），这样回执里既有可读的名字、也不会覆盖旧文件。
    cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: chromeDownloadsDir, eventsEnabled: true }).catch((error) => {
      this.logger?.debug?.(`download behavior not set: ${error.message}`)
    })
    cdp.send('Target.setDiscoverTargets', { discover: true }).catch((error) => {
      this.logger?.debug?.(`target discovery not set: ${error.message}`)
    })
    this.browserWatchers.push(cdp.on('Browser.downloadWillBegin', (params) => {
      if (typeof params?.guid !== 'string') return
      this.downloads.push({
        guid: params.guid,
        url: scrub(params.url ?? '', 200),
        filename: String(params.suggestedFilename || 'download'),
        dir: downloadsDir,
        state: 'started',
        at: Date.now(),
        sessionId: this.actingSession,
        reported: false,
        ...(this.remoteTarget === undefined
          ? {}
          : { remoteSource: `${this.remoteTarget.downloadsHostDir}/${params.guid}` }),
      })
      // 只留最近 50 条：这是回执，不是档案。
      if (this.downloads.length > 50) this.downloads.splice(0, this.downloads.length - 50)
    }))
    this.browserWatchers.push(cdp.on('Browser.downloadProgress', (params) => {
      const entry = this.downloads.find((item) => item.guid === params?.guid)
      if (entry === undefined) return
      if (params.state === 'completed') {
        entry.state = entry.remoteSource === undefined ? 'completed' : 'fetching'
        entry.bytes = Number(params.totalBytes ?? params.receivedBytes ?? 0) || 0
        void this.finalizeDownload(entry)
      } else if (params.state === 'canceled') {
        entry.state = 'canceled'
      }
    }))
    // 只有带 openerId 的新页面才是「页面自己开的」：我们自己的 Target.createTarget
    // 没有 opener，不能当弹窗报给模型。
    this.browserWatchers.push(cdp.on('Target.targetCreated', (params) => {
      const info = params?.targetInfo
      if (info?.type !== 'page' || typeof info.targetId !== 'string' || info.targetId === '') return
      if (typeof info.openerId !== 'string' || info.openerId === '') return
      this.openTabs.set(info.targetId, {
        targetId: info.targetId,
        url: info.url ?? '',
        title: info.title ?? '',
        openerId: info.openerId,
        at: Date.now(),
        reported: false,
      })
    }))
    this.browserWatchers.push(cdp.on('Target.targetInfoChanged', (params) => {
      const entry = this.openTabs.get(params?.targetInfo?.targetId)
      if (entry === undefined) return
      entry.url = params.targetInfo.url ?? entry.url
      entry.title = params.targetInfo.title ?? entry.title
    }))
    this.browserWatchers.push(cdp.on('Target.targetDestroyed', (params) => {
      if (typeof params?.targetId === 'string') this.openTabs.delete(params.targetId)
    }))
  }

  /**
   * 列出这个会话能用的 tab：自己当前那个，加上页面自己开出来的那些。
   *
   * @param sessionId - 会话。
   * @returns `{ current, tabs }`，url/title 用 /json/list 的新鲜值。
   */
  async listTabs(sessionId) {
    const record = this.sessions.get(sessionId)
    let pages = []
    try {
      pages = this.cdp === undefined ? [] : await this.cdp.pages()
    } catch (error) {
      this.logger?.debug?.(`tab inventory failed: ${error.message}`)
    }
    const fresh = new Map(pages.map((page) => [String(page.id), page]))
    const tabs = []
    for (const entry of this.openTabs.values()) {
      if (record === undefined || entry.openerId !== record.targetId) continue
      const live = fresh.get(entry.targetId)
      if (live === undefined) continue
      tabs.push({ targetId: entry.targetId, url: live.url ?? entry.url, title: live.title ?? entry.title, current: false })
    }
    let current = null
    if (record !== undefined) {
      const live = fresh.get(record.targetId)
      current = {
        targetId: record.targetId,
        url: live?.url ?? record.url ?? '',
        title: live?.title ?? record.title ?? '',
        current: true,
      }
    }
    return { session: sessionId, current, tabs }
  }

  /**
   * 把这个会话切到另一个 tab（通常是页面自己开的 OAuth/PDF 窗口）。
   *
   * 旧 tab 会关掉（避免泄漏），但它的 URL 记在 lastUrls 里，下次重开还能回去。
   *
   * @param sessionId - 会话。
   * @param targetId - 要接管的 tab；先用 listTabs 拿到。
   */
  async useTab(sessionId, targetId) {
    if (typeof targetId !== 'string' || targetId === '') throw new Error('webpilot_use_tab 需要 targetId；先用 webpilot_tabs 列出来')
    await this.ensureBrowser()
    const record = this.sessions.get(sessionId)
    if (record !== undefined && record.targetId === targetId) return this.status(sessionId)
    const pages = await this.cdp.pages()
    const page = pages.find((entry) => String(entry.id) === targetId)
    if (page === undefined) throw new Error(`没有这个 tab：${targetId}；可能已经自己关掉了，先用 webpilot_tabs 看看`)
    const label = record?.label
    if (record !== undefined) await this.closeSession(sessionId, { reason: 'switched', keepUrl: true })
    const session = await this.cdp.attach(targetId)
    const next = {
      id: sessionId,
      label,
      page: session,
      targetId,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      url: page.url,
      title: page.title,
    }
    this.sessions.set(sessionId, next)
    try {
      await this.installPage(sessionId, session)
    } catch (error) {
      this.sessions.delete(sessionId)
      await session.close().catch(() => {})
      throw error
    }
    const known = this.openTabs.get(targetId)
    if (known !== undefined) known.reported = true
    this.onEvent({ type: 'session-switched', sessionId, targetId })
    return this.status(sessionId)
  }

  /**
   * 收掉本次启动的私有 Xvfb。
   *
   * 2026-12-09：Chrome 被外部杀掉（守护脚本按死、或浏览器自己崩）时，`exit` 处理
   * 只清了 CDP 与会话，没管 Xvfb，于是每个漏下来的 Xvfb 永久占着一个 display
   * （:99、:100…）和 ~50MB。攒到 12 个之后 `auto` 模式找不到空 display 会静默退化成
   * headless，反倒更容易撞上 bot 墙。所以 chrome 退出路径也走这里。
   */
  stopXvfb() {
    if (this.xvfb === undefined) return
    this.xvfb.kill('SIGTERM')
    this.xvfb = undefined
  }

  /** Stop Chrome (and the private Xvfb) and drop every session tab. */
  async stop({ keepProfile = true } = {}) {
    const attached = this.attached
    this.browserWatchers.forEach((off) => off())
    this.browserWatchers = []
    this.openTabs.clear()
    this.frames.clear()
    this.refHomes.clear()
    this.refMeta.clear()
    this.lastSnapshots.clear()
    this.latestInventories.clear()
    this.diagnosticRings.clear()
    this.downloads = []
    this.dialogAccept.clear()
    this.actingSession = undefined
    this.stopping = true
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    clearTimeout(this.idleTabTimer)
    this.idleTabTimer = undefined
    this.clearAllIdleFx()
    const records = [...this.sessions.values()]
    for (const record of records) {
      if (typeof record.url === 'string' && record.url !== '' && record.url !== 'about:blank') this.lastUrls.set(record.id, record.url)
    }
    this.sessions.clear()
    this.watchedSessionId = undefined
    for (const record of records) await record.page.close().catch(() => {})
    if (this.cdp !== undefined) {
      let remoteClosed
      if (this.remoteHost !== undefined) {
        const cdp = this.cdp
        remoteClosed = new Promise((resolve) => {
          const timer = setTimeout(resolve, 4000)
          timer.unref?.()
          const off = cdp.onClose(() => {
            clearTimeout(timer)
            off?.()
            resolve()
          })
        })
      }
      if (!attached) {
        // Ask Chrome to exit gracefully: cookies and storage only flush on a clean
        // shutdown, and a lost flush would log the human out. An attached
        // browser belongs to the user; we only detach, never close it.
        await this.cdp.send('Browser.close', undefined, 3000).catch(() => {})
      }
      if (remoteClosed !== undefined) await remoteClosed
      this.cdp.close()
      this.cdp = undefined
    }
    const remoteHost = this.remoteHost
    if (remoteHost !== undefined) {
      this.remoteHost = undefined
      this.lastExit = { at: Date.now(), code: null, signal: null, expected: true, remote: true }
      await remoteHost.stop({ purgeProfile: !keepProfile, reason: 'browser-close' }).catch((error) => {
        this.logger?.warn?.(`remote browser cleanup failed: ${error.message}`)
      })
    } else if (this.chrome !== undefined) {
      const chrome = this.chrome
      const exited = new Promise((resolve) => chrome.once('exit', resolve))
      const timer = setTimeout(() => chrome.kill('SIGKILL'), 4000)
      await exited.catch(() => {})
      clearTimeout(timer)
      this.chrome = undefined
    }
    this.stopXvfb()
    if (!keepProfile && this.remoteTarget === undefined && !attached) {
      const dir = this.profileDir()
      rmSync(dir, { recursive: true, force: true })
    }
    this.releaseProfileLease()
    this.attached = false
    this.stopping = false
    this.startedAt = undefined
    this.onEvent({ type: 'browser-stopped' })
  }

  /** Restart the browser process, keeping the profile (and every login in it). */
  async restart() {
    await this.stop()
    return this.ensureBrowser()
  }

  scheduleIdleShutdown() {
    const minutes = this.config.idleShutdownMinutes ?? 0
    clearTimeout(this.idleTimer)
    if (!(minutes > 0)) return
    this.idleTimer = setTimeout(() => {
      const idleFor = Date.now() - this.lastUsedAt
      if (idleFor >= minutes * 60_000) void this.stop()
      else this.scheduleIdleShutdown()
    }, Math.min(minutes * 60_000, 5 * 60_000))
    this.idleTimer.unref?.()
  }

  /** Record activity so the idle timer does not fire mid-use. */
  touch() {
    this.lastUsedAt = Date.now()
    this.scheduleIdleShutdown()
  }

  /**
   * Run idle-tab reaping at least once a minute while Chrome is up. The timer is
   * intentionally independent of tool calls: a finished session's tab must be
   * reaped while another session is keeping the browser busy elsewhere.
   */
  scheduleTabReaper() {
    clearTimeout(this.idleTabTimer)
    this.idleTabTimer = undefined
    const minutes = Number(this.config.idleTabMinutes ?? 0)
    if (!(minutes > 0)) return
    const delay = Math.min(60_000, Math.max(1_000, minutes * 60_000))
    this.idleTabTimer = setTimeout(() => {
      this.idleTabTimer = undefined
      void this.reapIdleSessions()
        .catch((error) => this.logger?.warn?.(`idle tab reaper failed: ${error.message}`))
        .finally(() => {
          if (this.cdp !== undefined) this.scheduleTabReaper()
        })
    }, delay)
    this.idleTabTimer.unref?.()
  }

  // ------------------------------------------------------------------ effects

  /** Emit one effect to the panel watching this session; never throws. */
  fx(sessionId, payload) {
    if (!effectsEnabled(this.config)) return
    try {
      this.onFx(sessionId, payload)
    } catch (error) {
      this.logger?.debug?.(`fx listener failed: ${error.message}`)
    }
  }

  /**
   * Emit an effect, then hold the action back long enough for the panel to play
   * it. This is the whole pacing mechanism: the CDP command is dispatched after
   * the `await`, so a human sees the intent before the page changes. Effects
   * switched off turn this into a plain emit-free no-op with no latency.
   */
  async leadFx(sessionId, payload) {
    this.fx(sessionId, payload)
    // The lead exists so a person can see the intent before the page changes.
    // A background session has no focused panel watching its tab, so holding
    // the action back for an animation nobody sees is pure latency.
    const lead = this.watchedSessionId === sessionId ? effectLeadMs(this.config) : 0
    if (lead > 0) await sleep(lead)
  }

  /**
   * Settle a session's effect turn: one `idle` after the last action landed,
   * coalesced so a multi-step action (a text click is read + click) closes once.
   */
  finishAction(sessionId) {
    if (!effectsEnabled(this.config)) return
    this.clearIdleFx(sessionId)
    const timer = setTimeout(() => {
      this.idleFxTimers.delete(sessionId)
      this.fx(sessionId, { kind: 'idle' })
    }, EFFECT_IDLE_MS)
    timer.unref?.()
    this.idleFxTimers.set(sessionId, timer)
  }

  /** Drop one session's pending effect-idle timer (no trailing event). */
  clearIdleFx(sessionId) {
    const timer = this.idleFxTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.idleFxTimers.delete(sessionId)
  }

  /** Drop every pending effect-idle timer (browser teardown). */
  clearAllIdleFx() {
    for (const timer of this.idleFxTimers.values()) clearTimeout(timer)
    this.idleFxTimers.clear()
  }

  // ---------------------------------------------------------------- page ops

  /** Resolve a session's page, creating its tab when needed. */
  async pageFor(sessionId, { label, url } = {}) {
    const record = await this.ensureSession(sessionId, { label, url })
    this.touch()
    return record.page
  }

  /** Evaluate an expression in one session's page. */
  async evaluate(sessionId, expression) {
    const page = await this.pageFor(sessionId)
    return page.evaluate(expression)
  }

  /**
   * Navigate one session's page, bracketed by `nav` start/done effects so the
   * panel can glitch-flash to the new address before the load begins.
   */
  /**
   * 白名单检查（`config.allowedHosts`，默认空 = 不限制）。
   *
   * 官方 toolset 的 `url_policy` 只检查模型写下的地址，看不到重定向和页面自己发起
   * 的跳转；所以落地的页还要再查一次最终 URL，越界就把标签页退回 about:blank。
   */
  assertHostAllowed(url) {
    const hosts = Array.isArray(this.config?.allowedHosts) ? this.config.allowedHosts : []
    const allowed = hosts
      .map((entry) => String(entry ?? '').trim().toLowerCase().replace(/\.$/, ''))
      .filter((entry) => entry !== '')
    if (allowed.length === 0) return { host: '', enforced: false }
    const text = String(url ?? '').trim()
    if (/[\s\u0000-\u001f]/.test(text)) throw new Error('已拒绝导航：地址里含有空白或控制字符')
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`
    let parsed
    try {
      parsed = new URL(withScheme)
    } catch (error) {
      throw new Error('已拒绝导航：地址解析不了')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`已拒绝导航：只允许 http/https，收到 ${scrub(parsed.protocol, 20)}`)
    }
    const host = parsed.hostname.toLowerCase()
    const ok = allowed.some((entry) => host === entry || host.endsWith(`.${entry}`))
    if (!ok) {
      throw new Error(`白名单不允许访问 ${scrub(host, 100)}（允许：${allowed.slice(0, 8).join(', ')}）；需要时让用户把它加进 allowedHosts`)
    }
    return { host, enforced: true }
  }

  /**
   * Compact page readiness for receipts. Reading one JSON value is much
   * cheaper than serializing the whole `status()` object into model context.
   */
  async pageState(sessionId) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) return null
    try {
      const raw = await record.page.evaluate(
        'JSON.stringify({url:location.href,title:document.title,readyState:document.readyState})',
      )
      return JSON.parse(raw)
    } catch {
      return { url: record.url ?? null, title: record.title ?? null, readyState: 'loading' }
    }
  }

  /**
   * Navigate one session's page within a bounded load budget.
   *
   * The caller gets a compact receipt: URL/title/readiness plus the action
   * extras. It no longer dumps the entire status object (UA, profile paths,
   * browser flags) into the model context on every navigation. If the load
   * event has not arrived by the budget, `loading/incomplete` say so instead of
   * silently spending 30 seconds and pretending the page is ready.
   */
  async navigate(sessionId, url, options = {}) {
    this.actingSession = sessionId
    const policy = this.assertHostAllowed(url)
    const page = await this.pageFor(sessionId)
    const budget = Math.max(1_000, Math.min(30_000, Number(options.timeoutMs ?? options.waitMs ?? this.config.navigateTimeoutMs ?? 8_000) || 8_000))
    const started = Date.now()
    // A navigation invalidates the old document's ref metadata and diff
    // baseline; keeping them would make stale recovery or a later diff compare
    // refs across two different DOMs.
    this.refMeta.delete(sessionId)
    this.lastSnapshots.delete(sessionId)
    this.latestInventories.delete(sessionId)
    await this.leadFx(sessionId, { kind: 'nav', url, phase: 'start', tool: 'webpilot_navigate' })
    let navigation
    try {
      navigation = await page.navigate(url, { waitMs: budget })
    } finally {
      this.fx(sessionId, { kind: 'nav', url, phase: 'done', tool: 'webpilot_navigate' })
      this.finishAction(sessionId)
    }
    const state = await this.pageState(sessionId)
    if (policy.enforced) {
      // 重定向/页面自己跳走的情况：白名单只看模型写的地址是拦不住的。
      const landed = state?.url ?? ''
      const landedPolicy = this.assertHostAllowed(landed === '' ? url : landed)
      if (landedPolicy.enforced && landedPolicy.host !== policy.host) {
        await page.navigate('about:blank', { waitMs: Math.min(5_000, budget) }).catch(() => {})
        throw new Error(`页面跳到了白名单之外的 ${scrub(landedPolicy.host, 100)}，已退回空白页`)
      }
    }
    // The compact receipt replaced status(); status() used to be what refreshed
    // the remembered URL. Keep it current here so an idle eviction, a crash
    // restart or a later tab reopen still returns to the page we actually landed
    // on (including redirects), not the pre-navigation address.
    const record = this.sessions.get(sessionId)
    if (record !== undefined && typeof state?.url === 'string') {
      record.url = state.url
      if (typeof state?.title === 'string') record.title = state.title
      if (state.url !== '' && state.url !== 'about:blank') this.lastUrls.set(sessionId, state.url)
    }
    const readyState = typeof state?.readyState === 'string' ? state.readyState : null
    const receipt = {
      url: state?.url ?? null,
      title: state?.title ?? null,
      readyState,
      loading: readyState === null ? true : readyState !== 'complete',
      incomplete: navigation?.loaded !== true,
      elapsedMs: navigation?.elapsedMs ?? Date.now() - started,
      ...(navigation?.errorText === undefined ? {} : { error: navigation.errorText }),
    }
    return this.withActionExtras(sessionId, { at: started }, receipt)
  }

  /** Replace a session's tab with a fresh one (the old page is discarded). */
  async replaceTab(sessionId, url, options = {}) {
    if (typeof url === 'string' && url !== '') this.assertHostAllowed(url)
    await this.closeSession(sessionId, { reason: 'replaced' })
    await this.ensureSession(sessionId)
    // Navigate owns the nav fx pair, host allow-list landing check and load
    // budget, so a replacement has the same observable contract as goto.
    return this.navigate(sessionId, url, options)
  }

  async goBack(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.evaluate('history.back()')
    await sleep(600)
    return this.status(sessionId)
  }

  async goForward(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.evaluate('history.forward()')
    await sleep(600)
    return this.status(sessionId)
  }

  async reload(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.send('Page.reload')
    await sleep(600)
    return this.status(sessionId)
  }

  /**
   * Structured page read: text, a numbered inventory of actionable elements
   * with page-space boxes, and the visible text blocks the panel scans.
   *
   * Boxes are what make the reading effect possible: every element gets
   * `box:{x,y,w,h}` in the emulated viewport's CSS pixels, and `blocks` lists up
   * to {@link MAX_READ_BLOCKS} on-screen prose blocks. The original return keys
   * are untouched, so anything reading `title`/`url`/`text`/`elements` keeps
   * working; the `read` fx event is emitted once both are known.
   */
  async snapshot(sessionId, {
    maxChars,
    maxElements,
    offset = 0,
    includeClickables = false,
    includeLinks = false,
    diff = false,
    emitFx = true,
    track = true,
  } = {}) {
    const page = await this.pageFor(sessionId)
    const previous = this.lastSnapshots.get(sessionId)
    const requestedTextLimit = maxChars ?? this.config.snapshotMaxChars ?? 4000
    // Comparing clipped text at different limits would manufacture removals.
    // A diff reads the same text window the prior tracked snapshot used.
    const textLimit = diff === true && previous !== undefined && Number.isFinite(previous.textLimit)
      ? previous.textLimit
      : requestedTextLimit
    const elementLimit = maxElements ?? this.config.maxElements ?? 80
    // 编号永远覆盖整页，只有“返回的窗口”受 elementLimit 限制：否则第 81 个按钮
    // 根本没有 ref，webpilot_click/text 都够不着（CNB 的令牌表单就卡在这里）。
    const startOffset = Math.max(0, Number(offset) || 0)
    const startRef = Number(this.refSeq.get(sessionId) ?? 0)
    const viewport = this.viewportSize()
    const raw = await page.evaluate(`(() => {
      const limit = ${elementLimit};
      const blockLimit = ${MAX_READ_BLOCKS};
      const startRef = ${startRef};
      ${REF_REGISTRY_JS}
      const selector = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable="true"],[onclick]';
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 && rect.height < 1) return false;
        // checkVisibility 把 opacity:0 也算进去：预渲染的「提交成功」横幅就是靠
        // opacity 藏起来的，只看 display/visibility 会把它当正常元素喂给模型。
        if (typeof el.checkVisibility === 'function') {
          try { return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch (error) { /* 旧版 Chrome 不认选项 */ }
        }
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      // box 一律是**顶层文档**坐标：iframe 里的元素也要能画在面板截图和 look 的标注图上。
      const boxOf = (el) => {
        const rect = topRectOf(el);
        return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
      };
      const label = (el) => {
        const raw = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.getAttribute('title') || el.getAttribute('name') || '';
        return String(raw).replace(/\\s+/g, ' ').trim().slice(0, 100);
      };
      // 递归收集：同源 iframe 与 open shadow root 里的元素和主文档一视同仁；
      // 跨域 iframe 读不到 contentDocument，单独记下来报给模型（capped 之外的盲区）。
      // 命中总数与「能给多少个号」是两件事：只给前 800 个发 ref，但总数照实报。
      const all = [];
      const frames = { readable: 0, unreadable: 0, crossOrigin: [] };
      let matchedTotal = 0;
      const consider = (el) => {
        matchedTotal += 1;
        if (all.length < ${MAX_INDEXED_ELEMENTS}) all.push(el);
      };
      const isInteractive = (el) => {
        try { return el.matches(selector); } catch (error) { return false; }
      };
      // 兜底：没有语义角色的可点击 div（React 的 onClick 不会留下 [onclick]）。
      const isClickableFallback = (el) => {
        if (el.querySelector(selector) !== null) return false;
        const text = String(el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (text === '' || text.length > 120) return false;
        if (getComputedStyle(el).cursor !== 'pointer') return false;
        const rect = el.getBoundingClientRect();
        return rect.width >= 4 && rect.height >= 4;
      };
      const walkFrame = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.tagName === 'IFRAME') {
            let doc = null;
            try { doc = el.contentDocument; } catch (error) { doc = null; }
            if (!visible(el)) continue;
            if (doc && doc.documentElement) {
              frames.readable += 1;
              walkFrame(doc);
            } else {
              frames.unreadable += 1;
              if (frames.crossOrigin.length < 5) {
                const src = el.getAttribute('src') || (el.hasAttribute('srcdoc') ? '(srcdoc)' : '');
                frames.crossOrigin.push(String(src).replace(/\\s+/g, ' ').slice(0, 120));
              }
            }
            continue;
          }
          if (isInteractive(el)) {
            if (visible(el)) consider(el);
          } else if (${includeClickables ? 'true' : 'false'} && isClickableFallback(el)) {
            if (visible(el)) consider(el);
          }
          if (el.shadowRoot) walkFrame(el.shadowRoot);
        }
      };
      walkFrame(document);
      const state = registryFor();
      // 合并式编号：已经发过 ref 的元素保持原号（跨快照、跨 look、重渲染都不变），
      // 新元素按文档序从 startRef 续号。先清掉已经死掉的 WeakRef，再映射；
      // 元素被框架原地更新时 byEl 里还是同一个节点，号就不会变。
      for (const [ref, slot] of state.byRef) {
        if (slot.deref() === undefined) state.byRef.delete(ref);
      }
      let nextRef = Math.max(startRef, state.seq);
      const refs = all.map((el) => {
        let ref = state.byEl.get(el);
        if (ref === undefined) {
          ref = nextRef++;
          state.byEl.set(el, ref);
          state.byRef.set(ref, wrapRef(el));
        }
        return ref;
      });
      state.seq = nextRef;
      state.last = refs;
      const start = Math.min(${startOffset}, all.length);
      const elements = all.slice(start, start + limit);
      const windowRefs = refs.slice(start, start + limit);
      const valueOf = (el) => (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? String(el.value || '').slice(0, 100) : undefined);
      const hrefOf = (el) => (el.tagName === 'A' && el.href ? String(el.href).slice(0, 400) : undefined);
      ${RECOVERY_CONTEXT_JS}
      // Full inventory is kept host-side for diffs and stale-ref recovery; it is
      // deliberately not rendered to the model. It costs a little local JSON,
      // not model context, and makes "what actually changed" precise even when
      // the visible window moved.
      const inventory = all.map((el, index) => ({
        index: refs[index],
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || undefined,
        label: label(el),
        value: valueOf(el),
        href: hrefOf(el),
        disabled: el.disabled === true ? true : undefined,
        ...recoveryOf(el),
      }));
      const capped = matchedTotal > all.length;
      // opacity:0 / visibility:hidden 的叶子里的字不算「看得到」。做法是临时把这些
      // 叶子藏起来再读 innerText（innerText 会自动跳掉 visibility:hidden），读完立刻
      // 还原——比事后从字符串里删子串安全（同一句话可能出现两次）。
      const visibleInnerText = () => {
        const body = document.body;
        if (body === null) return '';
        const touched = [];
        let checked = 0;
        for (const el of body.querySelectorAll('*')) {
          if (checked >= 4000) break;
          if (el.childElementCount !== 0) continue;
          if (String(el.textContent || '').trim() === '') continue;
          checked += 1;
          if (typeof el.checkVisibility !== 'function') continue;
          let shown = true;
          try { shown = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch (error) { shown = true; }
          if (shown) continue;
          touched.push([el, el.style.visibility]);
          el.style.visibility = 'hidden';
        }
        let text = '';
        try {
          text = String(body.innerText || '');
        } finally {
          for (const entry of touched) entry[0].style.visibility = entry[1];
        }
        return text.replace(/\\n{3,}/g, '\\n\\n');
      };
      // 头 80% + 尾 20%：一页的结论（合计、金额、状态）常在末尾，只留头会把它切掉，
      // 而且必须明说被切了——静默截断会让模型以为页面就这么短。
      const clipText = (source, cap) => {
        const text = String(source || '');
        const limit = Math.max(0, Math.round(cap) || 0);
        if (limit <= 0 || text.length <= limit) return { text: text, cut: 0 };
        const head = Math.max(1, Math.round(limit * 0.8));
        const tail = Math.max(0, limit - head);
        const cut = text.length - limit;
        return {
          text: text.slice(0, head)
            + '\\n…（已省略中间 ' + cut + ' 字，全文 ' + text.length + ' 字；要全量用 webpilot_eval 或分段滚动）…\\n'
            + (tail > 0 ? text.slice(text.length - tail) : ''),
          cut: cut,
        };
      };
      // Visible text blocks: the nearest block-level ancestor of each text run,
      // clipped to the viewport, so the reading effect scans prose rather than
      // painting one full-page rectangle.
      const blockTags = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'TD', 'TH', 'DD', 'DT', 'FIGCAPTION', 'SUMMARY', 'ARTICLE', 'SECTION', 'MAIN', 'ASIDE', 'NAV', 'HEADER', 'FOOTER', 'FORM', 'DIV']);
      const body = document.body || document.documentElement;
      const blocks = [];
      const seen = new Set();
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const text = String(node.nodeValue || '').trim();
          if (text.length < 4) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (parent === null) return NodeFilter.FILTER_REJECT;
          const tag = parent.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      for (let node = walker.nextNode(); node !== null && blocks.length < blockLimit; node = walker.nextNode()) {
        let el = node.parentElement;
        while (el !== null && el !== body && !blockTags.has(el.tagName)) el = el.parentElement;
        if (el === null || el === body || seen.has(el)) continue;
        seen.add(el);
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) <= 0.1) continue;
        const candidate = boxOf(el);
        const onScreen = candidate.w >= 12 && candidate.h >= 8 && candidate.x + candidate.w > 0 && candidate.y + candidate.h > 0 && candidate.x < innerWidth && candidate.y < innerHeight;
        const oversized = candidate.w * candidate.h > innerWidth * innerHeight * 0.5;
        if (onScreen && !oversized) blocks.push(candidate);
      }
      blocks.sort((a, b) => a.y - b.y || a.x - b.x);
      const fullText = visibleInnerText();
      const clipped = clipText(fullText, ${textLimit});
      return JSON.stringify({
        title: document.title,
        url: location.href,
        text: clipped.text,
        textTotal: fullText.length,
        frames: frames,
        total: capped ? matchedTotal : all.length,
        indexed: all.length,
        capped: capped,
        offset: ${startOffset},
        nextRef: nextRef,
        docId: state.docId,
        inventory,
        elements: elements.map((el, windowIndex) => ({
          index: windowRefs[windowIndex],
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || undefined,
          label: label(el),
          value: valueOf(el),
          // Hrefs are optional now: they are useful for tokenised links, but
          // cost context on every row. Request them with includeLinks when the
          // target URL is the thing you need.
          href: ${includeLinks ? 'true' : 'false'} ? hrefOf(el) : undefined,
          disabled: el.disabled === true ? true : undefined,
          box: boxOf(el),
        })),
        blocks,
      });
    })()`)
    const snapshot = JSON.parse(raw)
    const docId = typeof snapshot.docId === 'string' ? snapshot.docId : undefined
    const inventory = new Map()
    delete snapshot.docId
    const nextRef = Number(snapshot.nextRef)
    if (Number.isSafeInteger(nextRef) && nextRef >= 0) {
      this.refSeq.set(sessionId, Math.max(nextRef, Number(this.refSeq.get(sessionId) ?? 0)))
    }
    delete snapshot.nextRef
    await this.refreshContextFrames(sessionId).catch((error) => {
      this.logger?.debug?.(`context frame refresh failed: ${error.message}`)
    })
    await this.collectFrameElements(sessionId, snapshot, { includeLinks }).catch((error) => {
      this.logger?.debug?.(`frame collection failed: ${error.message}`)
    })
    // The main document and every OOPIF contribute metadata to the host-only
    // inventory. Public frame elements may omit hrefs, but the inventory keeps
    // them for diffing and role/name recovery.
    for (const element of Array.isArray(snapshot.inventory) ? snapshot.inventory : []) {
      const descriptor = elementDescriptor(element)
      if (Number.isFinite(descriptor.index)) inventory.set(descriptorKey(descriptor), descriptor)
    }
    delete snapshot.inventory
    for (const element of Array.isArray(snapshot.elements) ? snapshot.elements : []) {
      const descriptor = elementDescriptor(element)
      if (!inventory.has(descriptorKey(descriptor))) inventory.set(descriptorKey(descriptor), descriptor)
    }
    let meta = this.refMeta.get(sessionId)
    if (meta === undefined || (meta.size > 0 && meta.values().next().value.docId !== docId)) meta = new Map()
    for (const descriptor of inventory.values()) {
      if (Number.isFinite(descriptor.index)) meta.set(descriptor.index, { ...descriptor, docId })
    }
    while (meta.size > 2_000) meta.delete(meta.keys().next().value)
    this.refMeta.set(sessionId, meta)
    this.latestInventories.set(sessionId, inventory)
    const current = {
      docId,
      inventory,
      text: snapshot.text ?? '',
      textTotal: snapshot.textTotal ?? 0,
      textLimit,
      at: Date.now(),
    }
    if (track === true) this.lastSnapshots.set(sessionId, current)
    let result = snapshot
    if (diff === true) {
      if (previous !== undefined && previous.docId === docId) {
        result = {
          title: snapshot.title,
          url: snapshot.url,
          total: snapshot.total,
          indexed: snapshot.indexed,
          capped: snapshot.capped,
          offset: snapshot.offset,
          frames: snapshot.frames,
          diff: snapshotDiff(previous, current, { includeLinks }),
        }
      } else {
        result = { ...snapshot, diffUnavailable: true }
      }
    }
    if (emitFx === true) {
      this.fx(sessionId, {
        kind: 'read',
        title: snapshot.title,
        url: snapshot.url,
        boxes: readBoxes({ elements: snapshot.elements, blocks: snapshot.blocks, viewport }),
        tool: 'webpilot_snapshot',
      })
      this.finishAction(sessionId)
    }
    return result
  }

  /** 跨域帧里的元素收集表达式（在子会话里执行，返回 JSON 字符串）。 */
  frameCollectorExpr(startRef) {
    return `(() => {
      ${REF_REGISTRY_JS}
      const limit = ${MAX_INDEXED_ELEMENTS};
      const selector = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable="true"],[onclick]';
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 && rect.height < 1) return false;
        if (typeof el.checkVisibility === 'function') {
          try { return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch (error) { /* 旧版 Chrome 不认选项 */ }
        }
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      const boxOf = (el) => {
        const rect = topRectOf(el);
        return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
      };
      const labelOf = (el) => String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.getAttribute('title') || el.getAttribute('name') || '').trim().slice(0, 100);
      ${RECOVERY_CONTEXT_JS}
      const all = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.tagName === 'IFRAME') {
            let doc = null;
            try { doc = el.contentDocument; } catch (error) { doc = null; }
            if (doc && doc.documentElement && visible(el)) walk(doc);
            continue;
          }
          let interactive = false;
          try { interactive = el.matches(selector); } catch (error) { interactive = false; }
          if (interactive && visible(el) && all.length < limit) all.push(el);
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      const state = registryFor();
      for (const [ref, slot] of state.byRef) { if (slot.deref() === undefined) state.byRef.delete(ref); }
      let nextRef = Math.max(${startRef}, state.seq);
      const refs = all.map((el) => {
        let ref = state.byEl.get(el);
        if (ref === undefined) { ref = nextRef++; state.byEl.set(el, ref); state.byRef.set(ref, wrapRef(el)); }
        return ref;
      });
      state.seq = nextRef;
      state.last = refs;
      return JSON.stringify({
        url: location.href,
        title: document.title,
        nextRef: nextRef,
        elements: all.map((el, index) => ({
          index: refs[index],
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || undefined,
          label: labelOf(el),
          value: (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? String(el.value || '').slice(0, 100) : undefined,
          href: (el.tagName === 'A' && el.href) ? String(el.href).slice(0, 400) : undefined,
          disabled: el.disabled === true ? true : undefined,
          box: boxOf(el),
          ...recoveryOf(el),
        })),
      });
    })()`
  }

  /** 给一个会话装上「子帧 attach/detach」监听；页面和每个 OOPIF 会话都用它。 */
  watchFrameAttachments(sessionId, ownerSession, parentFrameId) {
    ownerSession.on('Target.attachedToTarget', (params) => {
      const info = params?.targetInfo
      if (info?.type !== 'iframe' || typeof info.targetId !== 'string' || info.targetId === '') return
      if (typeof params.sessionId !== 'string' || params.sessionId === '') return
      this.registerFrameSession(sessionId, ownerSession, params, parentFrameId)
    })
    ownerSession.on('Target.detachedFromTarget', (params) => {
      const targetId = params?.targetId
      if (typeof targetId !== 'string') return
      this.dropFrameTree(sessionId, targetId)
    })
    ownerSession.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {})
  }

  /**
   * 在帧的 realm 里执行表达式：OOPIF 走自己的会话，进程内帧走隔离世界。
   *
   * @param entry - frames 里登记的帧。
   * @param expression - 要执行的 JS。
   * @param timeoutMs - 超时毫秒。
   */
  async frameEvaluate(entry, expression, timeoutMs = 8_000) {
    if (entry.kind === 'context') {
      const page = this.sessions.get(entry.sessionId)?.page
      if (page === undefined) throw new Error('session closed')
      const result = await page.send('Runtime.evaluate', {
        expression,
        contextId: entry.contextId,
        returnByValue: true,
        awaitPromise: true,
      }, timeoutMs)
      if (result?.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? 'frame evaluate failed')
      }
      return result?.result?.value
    }
    return entry.session.evaluate(expression, { timeoutMs })
  }

  /** 帧内容能不能从父页面直接读（同源）；读不了才需要隔离世界。 */
  async frameContentReadable(session, frameId) {
    try {
      const owner = await session.send('DOM.getFrameOwner', { frameId }, 3_000)
      if (!owner?.backendNodeId) return false
      const resolved = await session.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId }, 3_000)
      const objectId = resolved?.object?.objectId
      if (objectId === undefined) return false
      const res = await session.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { try { return Boolean(this.contentDocument); } catch (error) { return false; } }',
        returnByValue: true,
      }, 3_000)
      await session.send('Runtime.releaseObject', { objectId }).catch(() => {})
      return res?.result?.value === true
    } catch (error) {
      return false
    }
  }

  /**
   * 给「没有独立 target 的跨域帧」（data:、opaque srcdoc 等）建隔离世界。
   *
   * 这类帧和父页面同进程，但 DOM 按同源策略不可读；CDP 的隔离世界能绕开
   * 同源检查读它的 DOM，坐标与命中测试仍在父页面会话里做。
   */
  async refreshContextFrames(sessionId) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) return
    let tree
    try {
      tree = await record.page.send('Page.getFrameTree', {}, 3_000)
    } catch (error) {
      return
    }
    const seen = new Set()
    const visit = (node) => {
      const frame = node.frame
      if (frame.parentId !== undefined) seen.add(frame.id)
      for (const child of node.childFrames ?? []) visit(child)
    }
    visit(tree.frameTree)
    for (const [key, entry] of [...this.frames]) {
      if (!key.startsWith(`${sessionId}:`)) continue
      if (entry.kind === 'context' && !seen.has(entry.frameId)) this.frames.delete(key)
    }
    for (const frameId of seen) {
      if (this.frames.has(`${sessionId}:${frameId}`)) continue
      if (await this.frameContentReadable(record.page, frameId)) continue
      const world = await record.page.send('Page.createIsolatedWorld', { frameId, worldName: 'webpilot' }, 3_000).catch(() => null)
      if (!world?.executionContextId) continue
      this.frames.set(`${sessionId}:${frameId}`, {
        kind: 'context',
        session: record.page,
        sessionId,
        frameId,
        contextId: world.executionContextId,
        parentFrameId: undefined,
        url: '',
      })
      this.logger?.debug?.(`in-process cross-origin frame indexed via isolated world: ${sessionId}:${frameId}`)
    }
  }

  /** 登记一个跨域帧会话，并在它自己身上递归订阅下一层。 */
  registerFrameSession(sessionId, ownerSession, params, parentFrameId) {
    const info = params.targetInfo
    const frameSession = new Session(this.cdp, info.targetId, params.sessionId)
    this.frames.set(`${sessionId}:${info.targetId}`, {
      session: frameSession,
      targetId: info.targetId,
      frameId: info.targetId,
      parentFrameId,
      url: info.url ?? '',
      sessionId,
    })
    frameSession.send('Page.enable').catch(() => {})
    this.installDiagnostics(sessionId, frameSession)
    // 帧里还可以再嵌跨域帧：递归订阅。
    this.watchFrameAttachments(sessionId, frameSession, info.targetId)
    this.logger?.debug?.(`oopif attached on ${sessionId}: ${info.targetId}${parentFrameId === undefined ? '' : ` in ${parentFrameId}`}`)
  }

  /** 摘掉一个帧及其所有已登记的子孙。 */
  dropFrameTree(sessionId, frameId) {
    if (!this.frames.delete(`${sessionId}:${frameId}`)) return
    for (const [key, entry] of [...this.frames]) {
      if (!key.startsWith(`${sessionId}:`)) continue
      if (entry.parentFrameId === frameId) this.dropFrameTree(sessionId, entry.frameId)
    }
    this.logger?.debug?.(`oopif detached on ${sessionId}: ${frameId}`)
  }

  /** 跨域帧的宿主 <iframe> 在指定会话（它的父层）里的位置。 */
  async ownerRectInSession(session, frameId) {
    try {
      const owner = await session.send('DOM.getFrameOwner', { frameId }, 3_000)
      if (!owner?.backendNodeId) return null
      const resolved = await session.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId }, 3_000)
      const objectId = resolved?.object?.objectId
      if (objectId === undefined) return null
      const rect = await session.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { const r = this.getBoundingClientRect(); return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height, visible: r.width > 0 && r.height > 0 }); }',
        returnByValue: true,
      }, 3_000)
      await session.send('Runtime.releaseObject', { objectId }).catch(() => {})
      const parsed = JSON.parse(rect?.result?.value ?? 'null')
      return parsed && parsed.visible === true ? parsed : null
    } catch (error) {
      return null
    }
  }

  /**
   * 一个（可能嵌套的）跨域帧在顶层页面里的偏移：沿父帧链累加宿主 iframe 的 rect。
   *
   * @param sessionId - 会话。
   * @param frameId - 最内层帧 ID。
   */
  async frameTopOffset(sessionId, frameId) {
    let x = 0
    let y = 0
    let current = frameId
    for (let depth = 0; depth < 8; depth += 1) {
      const frame = this.frames.get(`${sessionId}:${current}`)
      if (frame === undefined) return null
      const parentFrame = frame.parentFrameId === undefined ? undefined : this.frames.get(`${sessionId}:${frame.parentFrameId}`)
      const parentSession = parentFrame === undefined ? this.sessions.get(sessionId)?.page : parentFrame.session
      if (parentSession === undefined) return null
      const rect = await this.ownerRectInSession(parentSession, frame.frameId)
      if (rect === null) return null
      x += rect.x
      y += rect.y
      if (parentFrame === undefined) return { x, y }
      current = parentFrame.frameId
    }
    return null
  }

  /**
   * 把跨域帧里的元素并进快照：ref 归属记进 refHomes，box 换算到顶层坐标。
   *
   * 帧会话里的注册表是独立 realm，locate 时要回到它自己的会话里找元素，
   * 所以这里必须记录「这个 ref 住在哪个 frameId」。
   */
  async collectFrameElements(sessionId, snapshot, { includeLinks = false } = {}) {
    const frames = [...this.frames.entries()].filter(([key]) => key.startsWith(`${sessionId}:`))
    if (frames.length === 0) return
    const homes = this.refHomes.get(sessionId) ?? new Map()
    this.refHomes.set(sessionId, homes)
    let indexedFrames = 0
    let added = 0
    for (const [, frame] of frames) {
      const startRef = Number(this.refSeq.get(sessionId) ?? 0)
      let raw
      try {
        raw = await this.frameEvaluate(frame, this.frameCollectorExpr(startRef), 8_000)
      } catch (error) {
        continue
      }
      let parsed
      try { parsed = JSON.parse(raw) } catch (error) { continue }
      const next = Number(parsed.nextRef)
      if (Number.isSafeInteger(next) && next >= startRef) {
        this.refSeq.set(sessionId, Math.max(next, Number(this.refSeq.get(sessionId) ?? 0)))
      }
      const offset = await this.frameTopOffset(sessionId, frame.frameId)
      if (offset === null) continue
      indexedFrames += 1
      for (const element of parsed.elements ?? []) {
        homes.set(element.index, frame.frameId)
        const frameLabel = String(frame.frameId).slice(0, 8)
        const box = { x: element.box.x + offset.x, y: element.box.y + offset.y, w: element.box.w, h: element.box.h }
        const { parentKey, childIndex, contextText, ...publicElement } = element
        snapshot.elements.push({
          ...publicElement,
          ...(includeLinks ? {} : { href: undefined }),
          box,
          frame: frameLabel,
        })
        if (Array.isArray(snapshot.inventory)) {
          snapshot.inventory.push({ ...element, box, frame: frameLabel })
        }
        added += 1
      }
    }
    if (indexedFrames > 0) {
      snapshot.total = Number(snapshot.total ?? 0) + added
      snapshot.indexed = Number(snapshot.indexed ?? 0) + added
      snapshot.frames = {
        ...(snapshot.frames ?? {}),
        indexed: indexedFrames,
        unreadable: Math.max(0, Number(snapshot.frames?.unreadable ?? 0) - indexedFrames),
      }
    }
  }

  /**
   * 跨域帧里的元素：在它自己的会话里定位，再在父页面按顶层坐标做命中测试。
   *
   * @param sessionId - 会话。
   * @param frameId - 子帧 ID（OOPIF 的 targetId 与 frameId 相同）。
   * @param index - 元素 ref。
   */
  async locateInFrame(sessionId, frameId, index) {
    const frame = this.frames.get(`${sessionId}:${frameId}`)
    if (frame === undefined) throw staleRefError(index)
    let raw
    try {
      raw = await this.frameEvaluate(frame, `(() => {
      ${REF_REGISTRY_JS}
      const el = elementForRef(${JSON.stringify(Number(index))});
      if (el === null || !el.isConnected) return JSON.stringify({ found: false });
      scrollIntoViewAll(el);
      const rect = el.getBoundingClientRect();
      const hidden = rect.width < 1 && rect.height < 1;
      const test = hidden ? { blocked: false, x: 0, y: 0 } : hitTestElement(el);
      const blocked = [];
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') blocked.push({ reason: 'disabled' });
      if (el.closest('[inert]') !== null) blocked.push({ reason: 'inert' });
      if (hidden) blocked.push({ reason: 'hidden' });
      else if (test.blocked) blocked.push({ reason: 'occluded' });
      return JSON.stringify({
        found: true,
        x: test.x,
        y: test.y,
        box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        tag: el.tagName.toLowerCase(),
        label: String(el.getAttribute('aria-label') || el.innerText || el.value || '').trim().slice(0, 80),
        blocked: blocked,
      });
    })()`, 8_000)
    } catch (error) {
      throw staleRefError(index)
    }
    const located = JSON.parse(raw)
    if (located.found !== true) throw staleRefError(index)
    const top = await this.frameHitTest(sessionId, frameId, located.x, located.y)
    if (top === null) throw staleRefError(index)
    const blocked = Array.isArray(located.blocked) ? [...located.blocked] : []
    if (top.inViewport !== true) blocked.push({ reason: 'offscreen', box: top.box })
    if (top.blocked === true) blocked.push({ reason: 'occluded', by: top.by })
    if (blocked.length > 0) {
      const first = blocked[0]
      const detail =
        first.reason === 'occluded'
          ? first.by !== undefined
            ? `被 <${scrub(first.by.tag, 20)}> "${scrub(first.by.label, 40)}" 盖住`
            : '在跨域 iframe 内部被别的元素盖住'
          : first.reason === 'disabled'
            ? '是 disabled 状态'
            : first.reason === 'inert'
              ? '在一个 [inert] 子树里'
              : first.reason === 'hidden'
                ? '现在不可见（0×0）'
                : '滚动之后仍然不在视口内'
      throw new Error(`元素 #${index}（"${scrub(located.label, 40)}"，跨域 iframe 内）现在点不了：${detail}。重新 webpilot_snapshot 或 webpilot_screenshot 看看。`)
    }
    // 元素的 box 要用「子帧局部 rect + 父页面里的偏移」，不能用宿主 iframe 的 box。
    const offsetX = Math.round(top.x - located.x)
    const offsetY = Math.round(top.y - located.y)
    return {
      found: true,
      x: Math.round(top.x),
      y: Math.round(top.y),
      box: { x: located.box.x + offsetX, y: located.box.y + offsetY, w: located.box.w, h: located.box.h },
      tag: located.tag,
      label: located.label,
      blocked: [],
    }
  }

  /**
   * 在指定会话里对子帧的局部坐标做换算 + 命中测试。
   *
   * @param session - 父层会话（页面或外层 OOPIF）。
   * @param frameId - 子帧 ID。
   * @param px - 子帧局部 x。
   * @param py - 子帧局部 y。
   */
  async hitInSession(session, frameId, px, py) {
    try {
      const owner = await session.send('DOM.getFrameOwner', { frameId }, 3_000)
      if (!owner?.backendNodeId) return null
      const resolved = await session.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId }, 3_000)
      const objectId = resolved?.object?.objectId
      if (objectId === undefined) return null
      const res = await session.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function (px, py) {
          const r = this.getBoundingClientRect();
          const x = r.left + this.clientLeft + px;
          const y = r.top + this.clientTop + py;
          let hit = null;
          try { hit = document.elementFromPoint(x, y); } catch (error) { hit = null; }
          const hitBox = hit ? (() => { const b = hit.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; })() : { x: 0, y: 0, w: 0, h: 0 };
          return JSON.stringify({
            x: x,
            y: y,
            box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            inViewport: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight,
            hitOwner: hit === this,
            hitTag: hit ? hit.tagName.toLowerCase() : '',
            hitLabel: hit ? String(hit.getAttribute('aria-label') || hit.innerText || '').trim().slice(0, 40) : '',
            hitBox: hitBox,
          });
        }`,
        arguments: [{ value: px }, { value: py }],
        returnByValue: true,
      }, 5_000)
      await session.send('Runtime.releaseObject', { objectId }).catch(() => {})
      return JSON.parse(res?.result?.value ?? 'null')
    } catch (error) {
      return null
    }
  }

  /**
   * 沿父帧链把子帧局部坐标换算到顶层，并在每一层做命中测试。
   *
   * 返回 null 表示帧已不存在；`blocked: true` 表示某一层被别的元素盖住。
   */
  async frameHitTest(sessionId, frameId, px, py) {
    let x = px
    let y = py
    let current = frameId
    for (let depth = 0; depth < 8; depth += 1) {
      const frame = this.frames.get(`${sessionId}:${current}`)
      if (frame === undefined) return null
      const parentFrame = frame.parentFrameId === undefined ? undefined : this.frames.get(`${sessionId}:${frame.parentFrameId}`)
      const parentSession = parentFrame === undefined ? this.sessions.get(sessionId)?.page : parentFrame.session
      if (parentSession === undefined) return null
      const test = await this.hitInSession(parentSession, frame.frameId, x, y)
      if (test === null) return null
      if (test.hitOwner !== true) {
        return {
          blocked: true,
          x: test.x,
          y: test.y,
          box: test.box,
          inViewport: test.inViewport,
          by: { tag: test.hitTag || 'element', label: test.hitLabel || '', box: test.hitBox ?? { x: 0, y: 0, w: 0, h: 0 } },
        }
      }
      x = test.x
      y = test.y
      if (parentFrame === undefined) return { blocked: false, x, y, box: test.box, inViewport: test.inViewport }
      current = parentFrame.frameId
    }
    return null
  }

  /**
   * 一次定位：滚到视口、算出顶层坐标、做逐层命中测试。
   *
   * 失效的编号在这里抛；「点不了」的原因原样返回，交给 {@link BrowserManager#locate}
   * 决定要不要试试滚动兜底。
   */
  async locateOnce(sessionId, index) {
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      ${REF_REGISTRY_JS}
      const el = elementForRef(${JSON.stringify(Number(index))});
      if (el === null) return JSON.stringify({ found: false });
      const boxOf = (node) => {
        const r = topRectOf(node);
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
      };
      // 跨域帧里的元素（拿不到 frameElement 链）和已经被摘掉的帧，一律当失效。
      if (!attachedToTop(el)) return JSON.stringify({ found: false });
      // 元素先在自己的文档里滚到中间，再逐层把外层 iframe 滚到中间——只滚元素的话，
      // iframe 本身还在屏幕外，点下去坐标是错的。
      scrollIntoViewAll(el);
      const rect = el.getBoundingClientRect();
      const box = boxOf(el);
      // 0×0 的元素不是「滚出去了」，是根本不可见（display:none、折叠面板、被移除前
      // 的残影）。这两种要说清，否则模型会一直滚下去找一个不存在的框。
      const hidden = rect.width < 1 && rect.height < 1;
      // 逐层命中测试：shadow 内容浏览器只报宿主、iframe 内容只报 <iframe>，所以
      // 每层比的是「更内层的那个容器」，顺便把坐标换算到顶层。
      const test = hidden ? { blocked: false, x: 0, y: 0 } : hitTestElement(el);
      const cx = Math.round(test.x);
      const cy = Math.round(test.y);
      // 动作前预检：被浮层盖住 / disabled / inert / 滚出视口时，几何中心点下去打到的
      // 是别的东西——以前照样返回 found:true，右侧面板还演一遍点击，骗了模型也骗了人。
      const blocked = [];
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') blocked.push({ reason: 'disabled' });
      if (el.closest('[inert]') !== null || frameChainOf(el).some((frame) => frame.closest('[inert]') !== null)) blocked.push({ reason: 'inert' });
      if (hidden) blocked.push({ reason: 'hidden' });
      else {
        const inViewport = cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight;
        if (!inViewport || (test.blocked && test.by === null)) blocked.push({ reason: 'offscreen', box: box });
        if (test.blocked && test.by !== null) {
          blocked.push({
            reason: 'occluded',
            by: {
              tag: test.by.tagName.toLowerCase(),
              label: String(test.by.getAttribute('aria-label') || test.by.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
              box: boxOf(test.by),
            },
          });
        }
      }
      return JSON.stringify({
        found: true,
        x: cx,
        y: cy,
        box: box,
        tag: el.tagName.toLowerCase(),
        label: String(el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        blocked: blocked,
      });
    })()`)
    const located = JSON.parse(raw)
    if (located.found === false) throw staleRefError(index)
    return located
  }

  /**
   * 定位一个元素，必要时先兜底滚动。
   *
   * 站点改写 `Element.prototype.scrollIntoView`（平滑滚动、虚拟列表）时，页面里的
   * 滚动会变成空操作——这时改用可信 wheel 事件把页面滚过去，再不行用 CDP 的
   * `DOM.scrollIntoViewIfNeeded`（它绕开被改写的 API），最后才报「还是点不了」。
   */
  async locate(sessionId, index) {
    // 跨域帧里的元素住在自己的会话里，用顶层坐标派发；走单独一条路径。
    const frameId = this.refHomes.get(sessionId)?.get(index)
    if (frameId !== undefined) return this.locateInFrame(sessionId, frameId, index)
    let located = await this.locateOnce(sessionId, index)
    const blocked = Array.isArray(located.blocked) ? located.blocked : []
    const offscreenOnly = blocked.length > 0 && blocked.every((entry) => entry.reason === 'offscreen')
    if (located.found === true && offscreenOnly) {
      await this.scrollFallback(sessionId, index, located)
      located = await this.locateOnce(sessionId, index)
      const retry = Array.isArray(located.blocked) ? located.blocked : []
      if (retry.length === 0) this.finishAction(sessionId)
    }
    const remaining = Array.isArray(located.blocked) ? located.blocked : []
    if (remaining.length > 0) {
      const first = remaining[0]
      const detail =
        first.reason === 'occluded'
          ? `被 <${scrub(first.by.tag, 20)}> "${scrub(first.by.label, 40)}" 盖住（它的 box ${JSON.stringify(first.by.box)}）`
          : first.reason === 'disabled'
            ? '是 disabled 状态，点了不会有任何反应'
            : first.reason === 'inert'
              ? '在一个 [inert] 子树里，浏览器不会派发事件给它'
              : first.reason === 'hidden'
                ? '现在不可见（0×0：display:none、折叠面板或者还没展开）'
                : '滚动之后仍然不在视口内（页面自己的滚动被改写，wheel 与 CDP 兜底都没能把它带进视口）'
      throw new Error(`元素 #${index}（"${scrub(located.label, 40)}"，页面内容）现在点不了：${detail}。先关掉遮挡层/等它可用，再重新 webpilot_snapshot。`)
    }
    return located
  }

  /**
   * Try to re-resolve a stale ref by the role/name the old element had.
   *
   * Only a unique match in the same document **with the same frame, href,
   * nearest row/control container, child position and container text** is
   * used. Role/name alone could turn "row 2 Delete" into "row 1 Delete" after
   * row 2 vanished. If the document/context changed, or candidates are
   * multiple, the original stale error stands (with candidates if useful) so
   * the model must choose explicitly. Never guess among similar buttons.
   */
  async recoverStaleRef(sessionId, index) {
    const meta = this.refMeta.get(sessionId)?.get(index)
    if (meta === undefined || typeof meta.label !== 'string' || meta.label === '') {
      return { reason: 'no-metadata', candidates: [] }
    }
    const record = this.sessions.get(sessionId)
    if (record === undefined) return { reason: 'no-page', candidates: [] }
    let docId
    try {
      docId = await record.page.evaluate('window.__webpilotRefs ? window.__webpilotRefs.docId : null')
    } catch {
      return { reason: 'unreadable', candidates: [] }
    }
    if (typeof docId !== 'string' || docId !== meta.docId) {
      return { reason: 'document-changed', candidates: [] }
    }
    const refreshed = await this.snapshot(sessionId, {
      maxChars: 0,
      maxElements: MAX_INDEXED_ELEMENTS,
      includeClickables: true,
      emitFx: false,
      track: false,
    }).catch(() => undefined)
    if (refreshed === undefined) return { reason: 'no-inventory', candidates: [] }
    const inventory = this.latestInventories.get(sessionId)
    if (inventory === undefined || inventory.size === 0) return { reason: 'no-inventory', candidates: [] }
    const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
    const wantedLabel = normalize(meta.label)
    const loose = []
    for (const candidate of inventory.values()) {
      if (candidate.tag !== meta.tag) continue
      if (normalize(candidate.label) !== wantedLabel) continue
      if ((candidate.type ?? null) !== (meta.type ?? null)) continue
      if ((candidate.frame ?? null) !== (meta.frame ?? null)) continue
      loose.push(candidate)
    }
    const matches = loose.filter((candidate) => matchesRecoveryIdentity(meta, candidate))
    if (matches.length === 1) return { index: matches[0].index, candidates: matches }
    if (matches.length > 1) return { reason: 'ambiguous', candidates: matches.slice(0, 6) }
    if (loose.length > 0) return { reason: 'context-mismatch', candidates: loose.slice(0, 6) }
    return { reason: 'not-found', candidates: [] }
  }

  /** Locate a ref, with one safe role+name recovery when it went stale. */
  async locateWithRecovery(sessionId, index) {
    try {
      return { index, located: await this.locate(sessionId, index) }
    } catch (error) {
      if (error?.code !== 'WEBPILOT_STALE_REF') throw error
      const recovery = await this.recoverStaleRef(sessionId, index).catch(() => ({ reason: 'recovery-failed', candidates: [] }))
      if (Number.isInteger(recovery.index)) {
        const located = await this.locate(sessionId, recovery.index)
        return { index: recovery.index, located, resolvedFrom: index }
      }
      let extra = ''
      if (recovery.reason === 'document-changed') {
        extra = ' 页面文档已经换过，不能按旧文案自动重解析；请重新 webpilot_snapshot。'
      } else if (Array.isArray(recovery.candidates) && recovery.candidates.length > 0) {
        const list = recovery.candidates
          .map((candidate) => `  #${candidate.index} <${scrub(candidate.tag, 16)}> "${scrub(candidate.label, 50)}"`)
          .join('\n')
        const why = recovery.reason === 'context-mismatch'
          ? '（行/容器上下文或位置与旧元素不同，未自动重试）'
          : recovery.reason === 'ambiguous'
            ? '（多个候选，未自动重试）'
            : ''
        extra = ` 在当前页面按角色 + 名称找到 ${recovery.candidates.length} 个候选${why}：\n${list}\n请明确选择其中一个编号。`
      }
      const enriched = new Error(`${staleRefMessage(index)}${extra}`)
      enriched.code = error.code
      enriched.refIndex = index
      throw enriched
    }
  }

  /**
   * 滚动兜底：可信 wheel 分几步滚，再用 CDP 的 scrollIntoViewIfNeeded 兜一次。
   *
   * @param sessionId - 会话。
   * @param index - 元素编号。
   * @param located - 上一次定位结果（带顶层 box）。
   */
  async scrollFallback(sessionId, index, located) {
    const page = await this.pageFor(sessionId)
    const box = located.box ?? { x: 0, y: 0, w: 0, h: 0 }
    const viewport = this.viewportSize()
    const width = Math.max(1, viewport.width)
    const height = Math.max(1, viewport.height)
    const x = Math.min(width - 8, Math.max(8, Math.round(box.x + box.w / 2)))
    const y = Math.min(height - 8, Math.max(8, Math.round(box.y + box.h / 2)))
    const deltaX = Math.round(box.x + box.w / 2 - x)
    const deltaY = Math.round(box.y + box.h / 2 - y)
    const steps = Math.min(6, Math.max(1, Math.ceil(Math.max(Math.abs(deltaX), Math.abs(deltaY)) / 800)))
    for (let step = 1; step <= steps; step += 1) {
      await page.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x, y,
        deltaX: Math.round(deltaX / steps),
        deltaY: Math.round(deltaY / steps),
        modifiers: 0,
      }).catch(() => {})
      await sleep(60)
    }
    // 页面把 wheel 吃掉（地图、画布）或已经滚到头时，让浏览器直接滚。
    const objectId = await this.elementObjectId(sessionId, index)
    if (objectId !== null) {
      await page.send('DOM.scrollIntoViewIfNeeded', { objectId }, 2_000).catch(() => {})
      await page.send('Runtime.releaseObject', { objectId }).catch(() => {})
      await sleep(80)
    }
  }

  /** 编号对应的元素在页面里的 RemoteObject id（滚动兜底用）。 */
  async elementObjectId(sessionId, index) {
    const page = await this.pageFor(sessionId)
    try {
      const result = await page.send('Runtime.evaluate', {
        expression: `(() => { ${REF_REGISTRY_JS}; return elementForRef(${JSON.stringify(Number(index))}); })()`,
        returnByValue: false,
      }, 3_000)
      return result?.result?.objectId ?? null
    } catch (error) {
      return null
    }
  }

  /**
   * 动作前在页面里装一个变更探针，返回动作前的基线。
   *
   * 探针 = 页面里的 MutationObserver 计数 + 一个随机 document 身份：文档内的变化
   * 记在计数上，整页跳转会连 window 和上下文一起销毁——「探针不见了」本身就是最
   * 可靠的「导航发生了」信号。
   */
  async beginAction(sessionId) {
    this.actingSession = sessionId
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      if (!window.__webpilotProbe) {
        const state = { n: 0, last: Date.now(), doc: Math.random().toString(36).slice(2) };
        try {
          new MutationObserver(() => { state.n += 1; state.last = Date.now(); })
            .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch (error) { /* 极端页面拒绝 observe：退化成只看导航 */ }
        window.__webpilotProbe = state;
      }
      const probe = window.__webpilotProbe;
      return JSON.stringify({ n: probe.n, doc: probe.doc, url: location.href });
    })()`)
    let baseline = {}
    try { baseline = JSON.parse(raw) } catch (error) { baseline = {} }
    return { ...baseline, at: Date.now() }
  }

  /**
   * 动作后等到页面安静下来，给出三种结论之一：navigated / changed / none。
   *
   * 用「变更计数 + 静默时长」而不是固定 sleep：DOM 还在抖就继续等，什么都没发生
   * 就到预算为止（默认 1200ms 上限、180ms 静默）。这样「点了没反应」当次就能看见，
   * 不用等下一轮 snapshot 肉眼比对。
   */
  async endAction(sessionId, before, { quietMs = 160, timeoutMs = 800, pollMs = 50 } = {}) {
    if (before === undefined || before === null) return { changed: null, navigated: null, reason: 'no-baseline' }
    const page = await this.pageFor(sessionId)
    const started = Date.now()
    for (;;) {
      let current
      try {
        const raw = await page.evaluate(`(() => {
          const probe = window.__webpilotProbe;
          if (!probe) return JSON.stringify({ alive: false, url: location.href });
          return JSON.stringify({ alive: true, n: probe.n, doc: probe.doc, url: location.href, idle: Date.now() - probe.last });
        })()`)
        current = JSON.parse(raw)
      } catch (error) {
        return this.withActionExtras(sessionId, before, { changed: true, navigated: true, reason: 'context-replaced', mutations: null, waitedMs: Date.now() - started })
      }
      if (current.alive !== true) {
        return this.withActionExtras(sessionId, before, { changed: true, navigated: true, reason: 'probe-gone', url: current.url, waitedMs: Date.now() - started })
      }
      const mutations = current.n - (before.n ?? 0)
      const navigated = typeof before.url === 'string' && current.url !== before.url
      const changed = mutations > 0 || current.doc !== before.doc || navigated
      if (changed && (navigated || current.idle >= quietMs)) {
        return this.withActionExtras(sessionId, before, { changed: true, navigated, mutations, url: current.url, waitedMs: Date.now() - started })
      }
      if (Date.now() - started >= timeoutMs) {
        return this.withActionExtras(sessionId, before, { changed, navigated, mutations, url: current.url, waitedMs: Date.now() - started })
      }
      await sleep(pollMs)
    }
  }

  /** 输入之后读回字段值——「打了字但没进去」是受控输入最常见的一种失败。 */
  async readFieldValue(sessionId, index) {
    // 跨域帧里的字段要在它自己的会话里读；否则 type 的「读回字段值」永远是 null，
    // 模型会把一次成功的输入当成失败再打一遍。
    const frameId = this.refHomes.get(sessionId)?.get(index)
    if (frameId !== undefined) {
      const frame = this.frames.get(`${sessionId}:${frameId}`)
      if (frame !== undefined) {
        try {
          const raw = await this.frameEvaluate(frame, `(() => {
            ${REF_REGISTRY_JS}
            const el = elementForRef(${JSON.stringify(Number(index))});
            if (el === null) return JSON.stringify({ found: false });
            const value = el.value !== undefined && el.value !== null ? el.value : el.textContent || '';
            return JSON.stringify({ found: true, value: String(value) });
          })()`, 5_000)
          return JSON.parse(raw)
        } catch (error) {
          return { found: false }
        }
      }
    }
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      ${REF_REGISTRY_JS}
      const el = elementForRef(${JSON.stringify(Number(index))});
      if (el === null) return JSON.stringify({ found: false });
      const value = el.value !== undefined && el.value !== null ? el.value : el.textContent || '';
      return JSON.stringify({ found: true, value: String(value) });
    })()`)
    try { return JSON.parse(raw) } catch (error) { return { found: false } }
  }

  /** Click one indexed element with real input events. */
  async click(sessionId, index, options = {}) {
    const page = await this.pageFor(sessionId)
    const resolved = await this.locateWithRecovery(sessionId, index)
    const located = resolved.located
    const targetIndex = resolved.index
    const before = await this.beginAction(sessionId)
    await this.leadFx(sessionId, {
      kind: 'click',
      x: located.x,
      y: located.y,
      box: located.box,
      label: located.label,
      tool: 'webpilot_click',
    })
    const button = normalizeButton(options.button)
    const mask = BUTTON_MASKS[button]
    const clicks = normalizeClicks(options.clicks)
    this.armDialogAccept(sessionId, options)
    const base = { x: located.x, y: located.y, button }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: located.x, y: located.y, buttons: 0 })
    for (let count = 1; count <= clicks; count += 1) {
      // Chrome 靠 clickCount=2 的那一轮派发 dblclick，所以双击要发两轮 press/release。
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, clickCount: count, buttons: mask })
      await sleep(30)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, clickCount: count, buttons: 0 })
      if (count < clicks) await sleep(60)
    }
    await sleep(120)
    const assertion = await this.endAction(sessionId, before)
    this.finishAction(sessionId)
    return {
      index: targetIndex,
      ...(resolved.resolvedFrom === undefined ? {} : { resolvedFrom: resolved.resolvedFrom }),
      ...located,
      button,
      clicks,
      ...assertion,
    }
  }

  /**
   * 按 CSS 选择器点一下。
   *
   * 给「清单里没有的控件」用：快照只收录可交互元素，而动态弹出的上传按钮、
   * 画布里的浮层按钮往往既没有 role 也没有稳定文案，只能用选择器定位。
   * 点法和 click 一样走真实鼠标事件，这样才会给页面一次真实的 user activation。
   */
  async clickSelector(sessionId, selector, options = {}) {
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      let el = null;
      try { el = document.querySelector(${JSON.stringify(selector)}); } catch (error) { el = null; }
      if (!el) return JSON.stringify({ found: false });
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      return JSON.stringify({
        found: true,
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
        box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        label: String(el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      });
    })()`)
    const located = JSON.parse(raw)
    if (located.found !== true) throw new Error(`选择器没有匹配到元素：${selector}`)
    const before = await this.beginAction(sessionId)
    await this.leadFx(sessionId, {
      kind: 'click',
      x: located.x,
      y: located.y,
      box: located.box,
      label: located.label,
      tool: 'webpilot_upload',
    })
    const base = { x: located.x, y: located.y, button: 'left', clickCount: 1 }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: located.x, y: located.y, buttons: 0 })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 })
    await sleep(30)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 })
    await sleep(120)
    const assertion = await this.endAction(sessionId, before)
    this.finishAction(sessionId)
    return { ...located, ...assertion }
  }

  /**
   * Click by visible text — a convenience for stable, human-readable targets.
   *
   * The match runs over every indexed element on the page, not just the window
   * the last snapshot returned, and it includes role-less clickable divs
   * (`includeClickables`): a dropdown shipped through a portal is usually a
   * `<div>` with an onClick, which has neither a role nor an `[onclick]`
   * attribute for the selector to find.
   */
  /** 按文字匹配的页内表达式（主文档与跨域帧共用）。 */
  textMatchExpr(needle) {
    return `(() => {
      ${REF_REGISTRY_JS}
      const needle = ${JSON.stringify(needle)};
      const labelOf = (el) => String(
        el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText ||
        el.value || el.getAttribute('title') || el.getAttribute('name') || ''
      ).replace(/\\s+/g, ' ').trim().toLowerCase();
      // 只扫最近一次快照编号过的元素：它们才是模型此刻能看见、能点的那些。
      const entries = [];
      for (const ref of registryFor().last) {
        const el = elementForRef(ref);
        if (el !== null) entries.push({ ref, el });
      }
      const exact = entries.filter((entry) => labelOf(entry.el) === needle);
      const partial = exact.length > 0 ? [] : entries.filter((entry) => labelOf(entry.el).includes(needle));
      const candidates = exact.length > 0 ? exact : partial;
      // 按钮和它里面的 <span> 常常是同一段文案（"下载" 会同时命中 <button> 和子节点）：
      // 点外层和内层等效，事件都冒泡到同一个处理函数。只留最外层，别把常见按钮判成歧义。
      const matches = candidates.filter(
        (entry) => !candidates.some((other) => other !== entry && other.el.contains(entry.el)),
      );
      return JSON.stringify({
        count: matches.length,
        scanned: entries.length,
        matches: matches.slice(0, 4).map((entry) => ({
          index: entry.ref,
          tag: entry.el.tagName.toLowerCase(),
          label: String(entry.el.getAttribute('aria-label') || entry.el.innerText || entry.el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
        })),
      });
    })()`
  }

  /**
   * 兜底扫描：按文字在**整份文档**里找，而不是只看快照编号过的元素。
   *
   * 有些 SPA 的可点行是 `<div onClick>` 但光标仍是默认箭头，`isClickableFallback`
   * 不会给它们编号（「通关任务 领秒点」这种侧栏入口就这样漏掉过）。这里按文字
   * 找到最深的可见元素，**补发一个 ref**，后面沿用 click() 的完整路径：遮挡预检、
   * 滚动兜底、stale 判定、fx 效果都和按编号点一致。
   *
   * 比较时把空白全部压掉：`<div><span>通关任务</span><span>领秒点</span></div>`
   * 的 textContent 是「通关任务领秒点」，和带空格的可视文案不一样。
   */
  textScanExpr(needle) {
    return `(() => {
      ${REF_REGISTRY_JS}
      const needle = ${JSON.stringify(needle)}.replace(/\\s+/g, '');
      const squash = (value) => String(value || '').replace(/\\s+/g, '').toLowerCase();
      const registry = registryFor();
      const refOf = (el) => {
        for (const [ref, slot] of registry.byRef) {
          if (slot.deref() === el) return ref;
        }
        const ref = (registry.seq += 1);
        registry.byRef.set(ref, wrapRef(el));
        registry.byEl.set(el, ref);
        registry.last.push(ref);
        return ref;
      };
      const matches = [];
      let scanned = 0;
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          scanned += 1;
          if (scanned > 20000) return;
          if (el.shadowRoot) walk(el.shadowRoot);
          if (el.tagName === 'IFRAME') {
            let doc = null;
            try { doc = el.contentDocument; } catch (error) { doc = null; }
            if (doc && doc.documentElement) walk(doc);
            continue;
          }
          const ownText = squash(el.textContent);
          if (ownText === '' || !ownText.includes(needle)) continue;
          // 只留最深的命中：父容器承载的是同一段文字，点父容器通常点偏。
          let deeper = false;
          for (const child of el.children) {
            if (squash(child.textContent).includes(needle)) { deeper = true; break; }
          }
          if (deeper) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;
          const style = getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
          matches.push(el);
          if (matches.length >= 6) return;
        }
      };
      walk(document);
      return JSON.stringify({
        scanned,
        count: matches.length,
        matches: matches.slice(0, 4).map((el) => ({
          index: refOf(el),
          tag: el.tagName.toLowerCase(),
          label: String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
        })),
      });
    })()`
  }

  async clickText(sessionId, text, options = {}) {
    const page = await this.pageFor(sessionId)
    await this.snapshot(sessionId, { maxChars: 0, maxElements: MAX_INDEXED_ELEMENTS, includeClickables: true, track: false })
    const needle = String(text).trim().toLowerCase()
    // 主文档和每个跨域帧各跑一次同一个匹配表达式：文字点名的元素可能在子帧里。
    const realms = [{ key: undefined, run: () => page.evaluate(this.textMatchExpr(needle)) }]
    for (const [key, frame] of this.frames) {
      if (!key.startsWith(`${sessionId}:`)) continue
      const frameKey = String(frame.frameId).slice(0, 8)
      realms.push({ key: frameKey, run: () => this.frameEvaluate(frame, this.textMatchExpr(needle), 5_000) })
    }
    const results = []
    for (const realm of realms) {
      try {
        results.push({ key: realm.key, found: JSON.parse(await realm.run()) })
      } catch (error) {
        /* 帧可能在匹配前消失；跳过它，别的 realm 照常匹配 */
      }
    }
    let scanned = 0
    let count = 0
    const matches = []
    for (const { key, found } of results) {
      scanned += Number(found?.scanned ?? 0)
      count += Number(found?.count ?? 0)
      for (const match of found?.matches ?? []) matches.push({ ...match, frame: key })
    }
    if (matches.length === 0) {
      // 索引里没有不等于页面上没有：没被判成「可点」的 div/行在这里再扫一遍。
      let fallback = { scanned: 0, count: 0, matches: [] }
      try {
        fallback = JSON.parse(await page.evaluate(this.textScanExpr(needle)))
      } catch (error) {
        fallback = { scanned: 0, count: 0, matches: [] }
      }
      if (Number(fallback.count ?? 0) === 0) {
        throw new Error(`页面上没有匹配 ${JSON.stringify(text)} 的可点击元素（已扫描全页 ${scanned} 个元素，全文兜底又扫了 ${Number(fallback.scanned ?? 0)} 个节点）`)
      }
      if (Number(fallback.count) > 1) {
        const lines = (fallback.matches ?? [])
          .map((match) => `  #${match.index} <${match.tag}> "${match.label}"`)
          .join('\n')
        throw new Error(`"${text}" 在全文里匹配到 ${fallback.count} 处（都不在可点元素清单里），不确定指哪一个：\n${lines}\n用 webpilot_click 传其中一个编号，或者换更精确的文本。`)
      }
      const scanIndex = Number(fallback.matches[0].index)
      const located = await this.click(sessionId, scanIndex, options)
      return { ...located, index: scanIndex, matchedBy: 'text-scan' }
    }
    // 精确匹配多于一个，或者只能按子串匹配到多个：以前会默默点第一个，
    // 那正是「12 个『编辑』按钮点错行」的来源。现在把候选（带 ref）列出来。
    if (count > 1) {
      const lines = matches
        .map((match) => `  #${match.index} <${match.tag}> "${match.label}"${match.frame === undefined ? '' : ` (帧 ${match.frame})`}`)
        .join('\n')
      throw new Error(`"${text}" 匹配到 ${count} 个元素，不确定指哪一个：\n${lines}\n用 webpilot_click 传其中一个编号，或者换更精确的文本。`)
    }
    const index = Number(matches[0].index)
    const located = await this.click(sessionId, index, options)
    return { ...located, index }
  }

  /** 按页面坐标点击：截图里看到了目标、但没有可抓取的 DOM 元素时用它。 */
  async clickAt(sessionId, x, y, { probe = true, button: rawButton = 'left', clicks: rawClicks = 1, acceptDialog = false, dialogText = '' } = {}) {
    const page = await this.pageFor(sessionId)
    this.armDialogAccept(sessionId, { acceptDialog, dialogText })
    const box = { x: Math.round(x), y: Math.round(y), w: 1, h: 1 }
    const before = probe === true ? await this.beginAction(sessionId) : null
    await this.leadFx(sessionId, { kind: 'click', x: box.x, y: box.y, box, label: `(${box.x}, ${box.y})`, tool: 'webpilot_click' })
    const button = normalizeButton(rawButton)
    const clicks = normalizeClicks(rawClicks)
    // 坐标点击没有 DOM 身份，点完只看得到 changed/mutations；先记下这一点上到底是谁，
    // 面板和模型才能判断「我以为点了下载，其实点到画布」。
    let hit = null
    try {
      hit = JSON.parse(await page.evaluate(`(() => {
        const el = document.elementFromPoint(${box.x}, ${box.y});
        if (el === null) return JSON.stringify(null);
        return JSON.stringify({
          tag: el.tagName.toLowerCase(),
          label: String(el.getAttribute('aria-label') || el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
        });
      })()`))
    } catch (error) {
      hit = null
    }
    const base = { x: box.x, y: box.y, button }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 })
    for (let count = 1; count <= clicks; count += 1) {
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, clickCount: count, buttons: BUTTON_MASKS[button] })
      await sleep(30)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, clickCount: count, buttons: 0 })
      if (count < clicks) await sleep(60)
    }
    await sleep(120)
    const assertion = before === null ? {} : await this.endAction(sessionId, before)
    this.finishAction(sessionId)
    return { ...box, found: true, source: 'coordinates', ...(hit === null ? {} : { hit }), ...assertion }
  }

  /**
   * 按住 → 拖过去 → 松开，一次真实拖拽。
   *
   * 滑块验证码（阿里、腾讯、美团那几家）只认完整的三段式：mousePressed 之后
   * 必须有一串 **buttons:1 的 mouseMoved**，再 mouseReleased；缺了中间那段，
   * 页面判定「不是人」。轨迹用 ease-out 收敛，而不是匀速直线——匀速拖拽本身
   * 就是脚本特征。
   *
   * 面板看到的是起点一次 click 特效 + 终点一次 click 特效（宿主故意不发新的
   * fx kind：未知 kind 客户端会忽略，改契约要动 UI 半）。
   */
  async drag(sessionId, from, to, { steps = 12, durationMs = 420 } = {}) {
    const page = await this.pageFor(sessionId)
    const x1 = Math.round(Number(from?.x))
    const y1 = Math.round(Number(from?.y))
    const x2 = Math.round(Number(to?.x))
    const y2 = Math.round(Number(to?.y))
    if (![x1, y1, x2, y2].every((value) => Number.isFinite(value))) {
      throw new Error('drag 需要有限的起点 {x,y} 与终点 {x,y}')
    }
    const total = Math.min(60, Math.max(2, Math.round(Number(steps) || 12)))
    const budget = Math.min(6_000, Math.max(60, Math.round(Number(durationMs) || 420)))
    const stepDelay = Math.max(4, Math.round(budget / total))
    const before = await this.beginAction(sessionId)
    await this.leadFx(sessionId, {
      kind: 'click',
      x: x1,
      y: y1,
      box: { x: x1, y: y1, w: 1, h: 1 },
      label: `drag → (${x2}, ${y2})`,
      tool: 'webpilot_drag',
    })
    // 拖拽轨迹：和真实按下同时发出，面板上那条线按 durationMs 长到终点——人看到
    // 的轨迹和鼠标走的是同一段时间，而不是事后补画一条线。
    this.fx(sessionId, {
      kind: 'drag',
      from: { x: x1, y: y1 },
      to: { x: x2, y: y2 },
      durationMs: budget,
      label: `${x1},${y1} → ${x2},${y2}`,
      tool: 'webpilot_drag',
    })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, buttons: 0 })
    await page.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1, buttons: 1,
    })
    for (let index = 1; index <= total; index += 1) {
      const t = index / total
      const eased = 1 - (1 - t) ** 3
      const x = Math.round(x1 + (x2 - x1) * eased)
      const y = Math.round(y1 + (y2 - y1) * eased)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 1 })
      await sleep(stepDelay)
    }
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1, buttons: 0,
    })
    await sleep(140)
    const assertion = await this.endAction(sessionId, before)
    this.finishAction(sessionId)
    return { from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, steps: total, durationMs: budget, ...assertion }
  }

  /**
   * 等一个条件成立再返回：选择器出现、文本出现，或它们消失（`gone`）。
   *
   * 所有 SPA 都是「点了之后过一会儿才渲染」，没有这个原语就只能盲目 sleep：
   * 等短了抓空，等长了浪费。轮询在页面里做，默认 200ms 一次、10s 超时、上限 120s。
   */
  async waitFor(sessionId, { selector, text, gone = false, timeoutMs, pollMs = 200 } = {}) {
    const page = await this.pageFor(sessionId)
    const needle = typeof text === 'string' && text !== '' ? text : undefined
    const query = typeof selector === 'string' && selector !== '' ? selector : undefined
    if (needle === undefined && query === undefined) throw new Error('waitFor 需要 selector 或 text 之一')
    const fallback = this.config.waitDefaultTimeoutMs ?? 10_000
    const requested = timeoutMs === undefined ? fallback : timeoutMs
    const budget = Math.min(120_000, Math.max(200, Math.round(Number(requested) || fallback)))
    const interval = Math.min(2_000, Math.max(50, Math.round(Number(pollMs) || 200)))
    const probe = `(() => {
      const selector = ${JSON.stringify(query ?? null)};
      const needle = ${JSON.stringify(needle ?? null)};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 && rect.height < 1) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      const describe = (el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          label: String(el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          href: el.tagName === 'A' && el.href ? String(el.href).slice(0, 400) : undefined,
          box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        };
      };
      let hit = null;
      if (selector !== null) {
        for (const el of document.querySelectorAll(selector)) {
          if (visible(el)) { hit = el; break; }
        }
      }
      if (hit === null && needle !== null) {
        const body = document.body;
        if (body !== null && String(body.innerText || '').includes(needle)) {
          for (const el of body.querySelectorAll('*')) {
            if (!String(el.innerText || '').includes(needle)) continue;
            if (!visible(el)) continue;
            // 只认最深的命中：父节点的 innerText 必然也包含这段文本
            if ([...el.children].some((child) => String(child.innerText || '').includes(needle))) continue;
            hit = el;
            break;
          }
          if (hit === null) hit = body;
        }
      }
      return JSON.stringify({ present: hit !== null, element: hit === null ? null : describe(hit) });
    })()`
    const started = Date.now()
    const deadline = started + budget
    for (;;) {
      let probeResult
      try {
        probeResult = JSON.parse(await page.evaluate(probe))
      } catch (error) {
        throw new Error(`页面内探测失败：${error.message}`)
      }
      const satisfied = gone === true ? probeResult.present === false : probeResult.present === true
      if (satisfied) {
        this.finishAction(sessionId)
        return {
          matched: true,
          gone: gone === true,
          waitedMs: Date.now() - started,
          selector: query ?? null,
          text: needle ?? null,
          element: probeResult.element ?? null,
        }
      }
      if (Date.now() + interval > deadline) break
      await sleep(interval)
    }
    this.finishAction(sessionId)
    return {
      matched: false,
      gone: gone === true,
      timedOut: true,
      waitedMs: Date.now() - started,
      selector: query ?? null,
      text: needle ?? null,
      element: null,
      hint: '等待超时：先用 webpilot_snapshot 看当前页面/确认选择器或文本，再决定是否继续等；不要盲目重复同一个 wait。',
    }
  }

  /**
   * 二维码/验证码过期时，点一下页面上的「刷新」。
   *
   * 交接给人之后，宿主每 10s 调一次；只有在页面确实写着「失效/过期/点击刷新」
   * 时才动手，所以不会打断正在扫码的人。返回 `refreshed:true` 说明点过了。
   */
  async refreshStaleQr(sessionId) {
    const page = await this.pageFor(sessionId)
    const probe = `(() => {
      const staleSources = ${JSON.stringify(STALE_CHALLENGE_PATTERNS.map((pattern) => pattern.source))};
      const controlSource = ${JSON.stringify(REFRESH_CONTROL_PATTERN.source)};
      const text = String(document.body ? document.body.innerText : '');
      const stale = staleSources.map((source) => new RegExp(source)).find((pattern) => pattern.test(text));
      if (stale === undefined) return JSON.stringify({ stale: false });
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.1;
      };
      const control = new RegExp(controlSource);
      const candidates = [];
      for (const el of document.querySelectorAll('a,button,[role=button],div,span')) {
        const label = String(el.getAttribute('aria-label') || el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (label === '' || label.length > 24) continue;
        if (!control.test(label)) continue;
        if (!visible(el)) continue;
        const rect = el.getBoundingClientRect();
        candidates.push({
          label,
          area: rect.width * rect.height,
          box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        });
      }
      candidates.sort((a, b) => a.area - b.area);
      return JSON.stringify({ stale: true, matched: String(text.match(stale)?.[0] ?? ''), control: candidates[0] ?? null });
    })()`
    let probeResult
    try {
      probeResult = JSON.parse(await page.evaluate(probe))
    } catch (error) {
      throw new Error(`页面内探测失败：${error.message}`)
    }
    if (probeResult.stale !== true) return { refreshed: false, reason: 'no-stale-challenge' }
    const control = probeResult.control
    if (control === null || control === undefined) {
      return { refreshed: false, reason: 'stale-but-no-control', matched: probeResult.matched }
    }
    const x = control.box.x + Math.round(control.box.w / 2)
    const y = control.box.y + Math.round(control.box.h / 2)
    await this.clickAt(sessionId, x, y, { probe: false })
    await sleep(400)
    return { refreshed: true, control: control.label, x, y, matched: probeResult.matched }
  }

  /**
   * 这一页现在算不算「已登录」——ask_human 结束时给模型一个可判断的返回。
   *
   * 证据三条：页面上还挂着登录/注册入口（`login-cta`，说明没登进去）、出现了
   * 账号导航或头像（`account-nav`，说明登进去了）、相比交接前多了新 cookie
   * （`new-cookies`，最强但需要 `before`）。判断不出来时 `loggedIn:null`：
   * 宁可说不知道，也不猜。
   */
  async loginState(sessionId, { before } = {}) {
    const page = await this.pageFor(sessionId)
    const probe = `(() => {
      const text = String(document.body ? document.body.innerText : '');
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      const ctaPattern = ${JSON.stringify(LOGIN_CTA_PATTERN.source)};
      const cta = [];
      for (const el of document.querySelectorAll('a,button,[role=button]')) {
        const label = String(el.getAttribute('aria-label') || el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (label === '' || label.length > 16) continue;
        if (!new RegExp(ctaPattern).test(label)) continue;
        if (!visible(el)) continue;
        cta.push(label);
      }
      const signals = [];
      for (const needle of ${JSON.stringify(ACCOUNT_NAV_SIGNALS)}) {
        if (text.includes(needle)) signals.push(needle);
      }
      // 头像单独报，不混进 signals：广告位、默认图、别人的头像都会命中
      // [class*=avatar]，把它当「已登录」会跟页面上的登录按钮打架（B 站就是这样）。
      const avatar = document.querySelector('img[class*="avatar" i], [class*="avatar" i] img') !== null;
      return JSON.stringify({
        url: location.href,
        title: document.title,
        loginCta: cta.slice(0, 4),
        signals: signals.slice(0, 6),
        avatar,
        head: text.replace(/\\s+/g, ' ').slice(0, 200),
      });
    })()`
    let pageInfo
    try {
      pageInfo = JSON.parse(await page.evaluate(probe))
    } catch (error) {
      throw new Error(`页面内探测失败：${error.message}`)
    }
    let newCookies = []
    let cookieError
    if (Array.isArray(before)) {
      try {
        const now = await this.cookies(sessionId)
        const beforeKeys = new Set(before.map((cookie) => `${cookie.domain}|${cookie.name}`))
        newCookies = now
          .filter((cookie) => !beforeKeys.has(`${cookie.domain}|${cookie.name}`))
          .map((cookie) => cookie.name)
          .slice(0, 12)
      } catch (error) {
        cookieError = error.message
      }
    }
    let loggedIn = null
    let reason = 'unknown'
    if (pageInfo.signals.length > 0 && pageInfo.loginCta.length === 0) {
      loggedIn = true
      reason = 'account-nav'
    } else if (pageInfo.loginCta.length > 0 && pageInfo.signals.length === 0) {
      // 登录入口还在，就当没登进去：头像/广告位上的图不能推翻这一条（B 站
      // 未登录时既有「登录」按钮，也有 [class*=avatar] 的占位图）。
      loggedIn = false
      reason = 'login-cta'
    } else if (pageInfo.loginCta.length === 0 && pageInfo.signals.length === 0 && pageInfo.avatar === true) {
      loggedIn = true
      reason = 'avatar'
    }
    if (loggedIn === null && newCookies.length > 0) {
      loggedIn = true
      reason = 'new-cookies'
    }
    return {
      loggedIn,
      reason,
      url: pageInfo.url,
      title: pageInfo.title,
      loginCta: pageInfo.loginCta,
      signals: pageInfo.signals,
      avatar: pageInfo.avatar === true,
      newCookies,
      ...(cookieError === undefined ? {} : { cookieError }),
      head: pageInfo.head,
    }
  }

  /**
   * 在页面上下文里执行一段 JS 并返回 JSON 结果。
   *
   * 这是让 agent 在登录态里做事的唯一实用通道：读 localStorage、用页面自己的
   * 凭据调接口、批量处理 DOM，都比「截图 + 逐个点击」可靠得多。
   */
  async evaluate(sessionId, expression, { awaitPromise = true } = {}) {
    const page = await this.pageFor(sessionId)
    this.fx(sessionId, { kind: 'read', title: 'evaluate', url: page.url?.() ?? '', boxes: [], tool: 'webpilot_eval' })
    // 表达式既可能是 `() => v` 也可能是 `fetch(...)`：先取出值，是函数就调用。
    const source = `(async () => {
      const candidate = (${expression});
      const value = typeof candidate === 'function' ? await candidate() : await candidate;
      return JSON.stringify(value === undefined ? null : value);
    })()`
    let raw
    try {
      raw = await page.evaluate(source, { awaitPromise })
    } catch (error) {
      // 页面抛出的异常文本也是页面可控的：压成一行、去掉控制字符、截断。
      throw new Error(`页面内执行失败：${scrub(error?.message ?? error, 240)}`)
    }
    this.finishAction(sessionId)
    if (typeof raw !== 'string') return raw ?? null
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }

  /**
   * Focus an indexed field and insert text.
   *
   * The click is not decoration: `Input.insertText` is a silent no-op unless the
   * renderer has a focused text-accepting element, so the field is focused with
   * a real press/release pair first.
   */
  /**
   * 找到「文件输入框」并返回它的 Runtime objectId（拿不到返回 null）。
   *
   * 三种定位方式，优先级 index → selector → 「页面上任意一个 file input」：
   *   · index 走页内引用表（快照发的 ref），和 click/type 完全同一套定位；
   *   · selector 是给元素清单里没有的控件（比如动态弹出的上传框）用的；
   *   · 都不给就自己找一个可见的 <input type=file>。
   * 只有真正是 `input[type=file]` 才返回，否则一律 null —— 由调用方决定是不是
   * 走「点按钮 → 拦截文件选择框」那条路。
   */
  async fileInputObjectId(sessionId, { index, selector } = {}) {
    const page = await this.pageFor(sessionId)
    let expression
    if (index !== undefined && index !== null) {
      // 显式给 ref 时先确认它还活着：悄悄回落成「页面上随便一个 file input」
      // 会把文件塞进错的上传框。
      const present = await page.evaluate(`(() => { ${REF_REGISTRY_JS}; return elementForRef(${JSON.stringify(Number(index))}) === null ? 0 : 1; })()`)
      if (Number(present) === 0) throw staleRefError(index)
      expression = `(() => {
        ${REF_REGISTRY_JS}
        const el = elementForRef(${JSON.stringify(Number(index))});
        return el instanceof HTMLInputElement && el.type === 'file' ? el : null;
      })()`
    } else if (typeof selector === 'string' && selector !== '') {
      expression = `(() => {
        let el = null;
        try { el = document.querySelector(${JSON.stringify(selector)}); } catch (error) { el = null; }
        return el instanceof HTMLInputElement && el.type === 'file' ? el : null;
      })()`
    } else {
      expression = `(() => {
        const all = [...document.querySelectorAll('input[type=file]')];
        return all.find((el) => el.offsetParent !== null) ?? all[0] ?? null;
      })()`
    }
    const result = await page.send('Runtime.evaluate', { expression, returnByValue: false })
    return result?.result?.objectId ?? null
  }

  /**
   * 把本机文件喂进页面的上传框。
   *
   * 浏览器就在这台机器上，所以直接给绝对路径即可（不用先传 base64 进页面）。
   * 两条路：
   *   1. 目标本身就是 `<input type=file>` → `DOM.setFileInputFiles({objectId})`；
   *   2. 目标是「上传」按钮 → 打开 `Page.setInterceptFileChooserDialog`，点一下，
   *      等 `Page.fileChooserOpened` 拿到 backendNodeId，再按它塞文件。
   * 走第 2 条时必须有 index/selector，否则不知道该点哪。
   */
  /**
   * 只读探查：页面上跟「上传」有关的元素都有什么。
   *
   * 有些上传区既不是 `<input type=file>`、也不弹原生选择框（纯拖拽区，或者把
   * `<input>` 藏在 Shadow DOM 里）。这时先看清楚再下手，总比一遍遍瞎试强。
   * 只读，不改页面，所以不走 eval 的审批流程。
   */
  async probeUpload(sessionId) {
    const page = await this.pageFor(sessionId)
    return page.evaluate(`(() => {
      const boxOf = (el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      };
      const inputs = [...document.querySelectorAll('input')].map((el) => ({
        type: el.type,
        accept: el.accept || null,
        hidden: el.offsetParent === null,
        box: boxOf(el),
      }));
      const candidates = [...document.querySelectorAll('[class*="upload" i], [class*="drop" i], [class*="dragger" i], [data-testid*="upload" i], [aria-label*="上传"]')]
        .slice(0, 12)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className).slice(0, 90),
          label: el.getAttribute('aria-label'),
          box: boxOf(el),
        }));
      const iframes = [...document.querySelectorAll('iframe')].map((el) => el.src || '(inline)');
      return { inputs, candidates, iframes, url: location.href };
    })()`)
  }

  /**
   * 把文件以「拖拽投放」的方式丢到某个坐标上。
   *
   * 给纯拖拽的上传区用：把文件字节读进来构造 File + DataTransfer，然后派发
   * dragenter / dragover / drop。站点如果只监听 drop 就能收到；React 的合成事件
   * 也照常触发。走 tool 代码注入，不经过模型，也不需要 eval 授权。
   */
  async dropFiles(sessionId, { x, y }, files) {
    const paths = Array.isArray(files) ? files : [files]
    // Validate before touching the page or reading any bytes: the upload path
    // policy must fail closed without starting Chrome.
    await resolveUploadPaths(paths, this.uploadPolicyOptions())
    const page = await this.pageFor(sessionId)
    const payload = []
    for (const file of paths) {
      const bytes = await readFile(file)
      payload.push({ name: basenameOf(file), type: mimeOf(file), b64: bytes.toString('base64') })
    }
    const expression = `(() => {
      const items = ${JSON.stringify(payload)};
      const target = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)}) || document.body;
      const dt = new DataTransfer();
      for (const item of items) {
        const bin = atob(item.b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        dt.items.add(new File([arr], item.name, { type: item.type }));
      }
      const make = (type) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(make(type));
      return { dropped: items.length, target: target.tagName.toLowerCase() };
    })()`
    return page.evaluate(expression)
  }

  async upload(sessionId, { index, selector, text } = {}, paths) {
    const files = (Array.isArray(paths) ? paths : [paths]).map((item) => String(item ?? '')).filter((item) => item !== '')
    if (files.length === 0) throw new Error('webpilot_upload 需要至少一个文件路径')
    await resolveUploadPaths(files, this.uploadPolicyOptions())
    const page = await this.pageFor(sessionId)

    const target = {
      ...(index === undefined || index === null ? {} : { index: Number(index) }),
      ...(typeof selector === 'string' && selector !== '' ? { selector } : {}),
      ...(typeof text === 'string' && text !== '' ? { text } : {}),
    }

    // 1) 直接命中文件输入框。远端模式下文件必须先在远端落一份，Chrome 才能读。
    const objectId = await this.fileInputObjectId(sessionId, target)
    if (objectId !== null) {
      const pageFiles = this.remoteHost === undefined ? files : await this.remoteHost.stageUpload(files)
      await page.send('DOM.setFileInputFiles', { files: pageFiles, objectId })
      return { mode: 'input', files, ...target }
    }
    if (target.index === undefined && target.selector === undefined && target.text === undefined) {
      throw new Error('页面上没有可见的 <input type=file>；请用 index / selector / text 指向上传按钮')
    }
    const pageFiles = this.remoteHost === undefined ? files : await this.remoteHost.stageUpload(files)

    // 2) 点按钮 → 拦截弹出的文件选择框
    await page.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {})
    try {
      const opened = page.next('Page.fileChooserOpened', 8000)
      if (target.index !== undefined) await this.click(sessionId, target.index)
      else if (target.selector !== undefined) await this.clickSelector(sessionId, target.selector)
      else await this.clickText(sessionId, target.text)
      const event = await opened
      if (event !== undefined && event.backendNodeId !== undefined) {
        await page.send('DOM.setFileInputFiles', { files: pageFiles, backendNodeId: event.backendNodeId })
        return { mode: 'chooser', files, ...target }
      }
      // 兜底一：有些站点的上传入口是「点一下才把 <input type=file> 插进 DOM 再 .click()」，
      // 选择框事件可能已经错过；这时如果 DOM 里冒出了 file input，直接往它身上塞。
      const late = await this.fileInputObjectId(sessionId, {})
      if (late !== null) {
        await page.send('DOM.setFileInputFiles', { files: pageFiles, objectId: late })
        return { mode: 'late-input', files, ...target }
      }
      // 兜底二：纯拖拽区 —— 在点击的位置合成一次 drop（带真实文件字节）。
      // 这条路读本机文件字节注入页面，不依赖远端文件系统。
      const spot = target.index !== undefined
        ? await this.locate(sessionId, target.index)
        : target.selector !== undefined
          ? await this.clickSelector(sessionId, target.selector).then((info) => ({ x: info.x, y: info.y }))
          : null
      if (spot !== null && spot.x !== undefined) {
        const dropped = await this.dropFiles(sessionId, { x: spot.x, y: spot.y }, files)
        if (dropped?.dropped > 0) return { mode: 'drop', files, ...target, ...dropped }
      }
      throw new Error('这个元素既不是文件输入框、也不会弹选择框、拖拽也没接住；先用 probe 看一眼页面的上传控件')
    } finally {
      await page.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    }
  }

  async type(sessionId, index, text, { submit = false, replace = false, acceptDialog = false, dialogText = '' } = {}) {
    const page = await this.pageFor(sessionId)
    const resolved = await this.locateWithRecovery(sessionId, index)
    const located = resolved.located
    const targetIndex = resolved.index
    this.armDialogAccept(sessionId, { acceptDialog, dialogText })
    await this.leadFx(sessionId, {
      kind: 'type',
      x: located.x,
      y: located.y,
      box: located.box,
      label: located.label,
      text: typeof text === 'string' ? text : '',
      tool: 'webpilot_type',
    })
    const before = await this.beginAction(sessionId)
    const valueBefore = await this.readFieldValue(sessionId, targetIndex).catch(() => null)
    const base = { x: located.x, y: located.y, button: 'left', clickCount: 1 }
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 })
    await sleep(60)
    if (replace === true) {
      // 现有内容必须先清掉：insertText 是“插入”，不替换，之前的实现会把新文本
      // 直接拼在旧值后面（CNB 的确认框要求整段路径，拼上去就永远不匹配）。
      await this.selectAll(sessionId)
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
      await sleep(40)
    }
    if (text !== undefined && text !== '') await page.send('Input.insertText', { text })
    await sleep(60)
    if (submit) await this.press(sessionId, 'Enter', { acceptDialog, dialogText })
    const assertion = await this.endAction(sessionId, before, { timeoutMs: 400 })
    const field = await this.readFieldValue(sessionId, targetIndex).catch(() => null)
    const valueAfter = field !== null && field.found === true ? field.value : null
    // 输入框的 value 变化不是 DOM 变更，MutationObserver 看不见——type 的「成了没」
    // 只能靠读回字段值来判断（受控输入把值吞掉时也会在这里露出来）。
    const fieldChanged =
      valueBefore !== null && valueBefore.found === true && valueAfter !== null ? valueAfter !== valueBefore.value : null
    this.finishAction(sessionId)
    return {
      index: targetIndex,
      ...(resolved.resolvedFrom === undefined ? {} : { resolvedFrom: resolved.resolvedFrom }),
      ...located,
      submitted: submit === true,
      replaced: replace === true,
      value: valueAfter,
      ...assertion,
      changed: fieldChanged === null ? assertion.changed : fieldChanged || assertion.changed === true,
    }
  }

  /** 全选当前焦点内的文本（Ctrl+A），供 replace 输入使用。 */
  async selectAll(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2,
    })
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2,
    })
    await sleep(40)
  }

  /** Dispatch one named key press. */
  async press(sessionId, key, options = {}) {
    const page = await this.pageFor(sessionId)
    const spec = KEYS[key]
    if (spec === undefined) throw new Error(`unsupported key ${JSON.stringify(key)}; use one of ${Object.keys(KEYS).join(', ')}`)
    this.armDialogAccept(sessionId, options)
    const before = await this.beginAction(sessionId)
    await this.leadFx(sessionId, { kind: 'key', key, tool: 'webpilot_press' })
    const common = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
    }
    await page.send('Input.dispatchKeyEvent', { type: spec.text === undefined ? 'rawKeyDown' : 'keyDown', ...common, text: spec.text })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
    await sleep(80)
    const assertion = await this.endAction(sessionId, before)
    this.finishAction(sessionId)
    return { key, ...assertion }
  }

  /** Scroll the viewport, either in whole pages or by an explicit delta. */
  async scroll(sessionId, direction, { pixels } = {}) {
    const page = await this.pageFor(sessionId)
    const viewport = await page.viewport()
    const step = pixels ?? Math.round(viewport.height * 0.85)
    const deltas = {
      down: { deltaX: 0, deltaY: step },
      up: { deltaX: 0, deltaY: -step },
      left: { deltaX: -step, deltaY: 0 },
      right: { deltaX: step, deltaY: 0 },
      top: { deltaX: 0, deltaY: -1_000_000 },
      bottom: { deltaX: 0, deltaY: 1_000_000 },
    }
    const delta = deltas[direction]
    if (delta === undefined) throw new Error(`unsupported direction ${JSON.stringify(direction)}`)
    const position = async () => {
      try {
        return JSON.parse(await page.evaluate(
          'JSON.stringify({x:scrollX,y:scrollY,scrollHeight:document.scrollingElement?.scrollHeight ?? 0,clientHeight:innerHeight})',
        ))
      } catch {
        return null
      }
    }
    const before = await position()
    await this.leadFx(sessionId, {
      kind: 'scroll',
      direction,
      dy: direction === 'down' ? step : direction === 'up' ? -step : undefined,
      tool: 'webpilot_scroll',
    })
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(viewport.width / 2),
      y: Math.round(viewport.height / 2),
      ...delta,
    })
    await sleep(350)
    this.finishAction(sessionId)
    const at = await position()
    return {
      direction,
      step,
      ...(at === null ? {} : {
        scrollX: at.x,
        scrollY: at.y,
        scrollHeight: at.scrollHeight,
        clientHeight: at.clientHeight,
        changed: before === null ? null : before.x !== at.x || before.y !== at.y,
      }),
    }
  }

  /**
   * Screenshot as raw bytes, with optional format/quality, clip, zoom and a
   * pixel-size cap. Defaults stay the viewport (no clip) and PNG so existing
   * callers keep working; JPEG/WebP are available where image bytes matter.
   */
  async screenshot(sessionId, {
    format = 'png',
    quality,
    fullPage = false,
    clip,
    maxWidth,
    maxHeight,
    scale,
  } = {}) {
    const page = await this.pageFor(sessionId)
    const type = String(format).toLowerCase()
    const mediaTypes = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }
    if (mediaTypes[type] === undefined) throw new Error('screenshot format must be png, jpeg, or webp')
    const params = { format: type, captureBeyondViewport: fullPage === true || clip !== undefined }
    if (type !== 'png' && quality !== undefined) {
      params.quality = Math.min(100, Math.max(1, Math.round(Number(quality) || 80)))
    }

    let area
    if (clip !== undefined && clip !== null) {
      const x = Number(clip.x)
      const y = Number(clip.y)
      const width = Number(clip.width)
      const height = Number(clip.height)
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
        throw new Error('screenshot clip needs finite x, y, width > 0, height > 0')
      }
      area = { x, y, width, height }
    } else if (fullPage === true) {
      const metrics = await page.send('Page.getLayoutMetrics').catch(() => null)
      const content = metrics?.cssContentSize ?? metrics?.contentSize
      if (content !== undefined && Number(content.width) > 0 && Number(content.height) > 0) {
        area = { x: 0, y: 0, width: Number(content.width), height: Number(content.height) }
      }
    } else if ((Number(maxWidth) > 0 || Number(maxHeight) > 0 || Number(scale) > 0)) {
      const metrics = await page.send('Page.getLayoutMetrics').catch(() => null)
      const viewport = metrics?.cssLayoutViewport ?? metrics?.layoutViewport
      const width = Number(viewport?.clientWidth ?? this.viewportSize().width)
      const height = Number(viewport?.clientHeight ?? this.viewportSize().height)
      area = { x: 0, y: 0, width, height }
    }

    if (area !== undefined) {
      const requestedScale = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1
      let effective = Math.min(4, Math.max(0.1, requestedScale))
      const capW = Number(maxWidth)
      const capH = Number(maxHeight)
      if (capW > 0) effective = Math.min(effective, capW / area.width)
      if (capH > 0) effective = Math.min(effective, capH / area.height)
      params.clip = {
        x: area.x,
        y: area.y,
        width: area.width,
        height: area.height,
        scale: Math.max(0.1, effective),
      }
    }
    const result = await page.send('Page.captureScreenshot', params)
    this.finishAction(sessionId)
    return { data: Buffer.from(result.data, 'base64'), mediaType: mediaTypes[type] }
  }

  /**
   * 标注截图：视口截图 + 每个可交互元素的编号框，再把同编号的 legend 一起给模型。
   *
   * 为什么值得单独一个工具：文本里的编号和截图里的位置是两条通道，模型看图时
   * 没有号、读号时看不见图。把号画到图上之后，"点第 7 个"才第一次既能在文本里
   * 指认、也能在图上看到（Skyvern 的 look() / Stagehand 的 selectorMap 同思路）。
   *
   * 合成走一个离屏 CDP target，**不往被访问页面注入任何东西**，也不需要新的 npm
   * 依赖（画布就在 Chrome 里）。坐标契约与 click 一致：视口 CSS px、DSF 1。
   */
  async look(sessionId, { maxMarks = MAX_LOOK_MARKS } = {}) {
    const page = await this.pageFor(sessionId)
    // 用真实的布局视口，不是配置里的窗口尺寸：headed Chrome 的内容区会比窗口小一截，
    // 拿错尺寸会让编号框整体偏移。
    const metrics = await page.send('Page.getLayoutMetrics').catch(() => null)
    const cssWidth = Math.round(metrics?.cssLayoutViewport?.clientWidth ?? this.viewportSize().width)
    const cssHeight = Math.round(metrics?.cssLayoutViewport?.clientHeight ?? this.viewportSize().height)
    const viewport = { width: Math.max(1, cssWidth), height: Math.max(1, cssHeight) }
    const shot = await page.send('Page.captureScreenshot', { format: 'png' })
    const snapshot = await this.snapshot(sessionId, {
      maxChars: 0,
      maxElements: Math.max(1, Math.min(maxMarks, MAX_LOOK_MARKS)),
      track: false,
    })
    let marks = (snapshot.elements ?? [])
      .filter((element) => {
        const box = element.box
        if (box === undefined || box === null) return false
        if (box.w < 3 || box.h < 3) return false
        return box.x + box.w > 0 && box.y + box.h > 0 && box.x < viewport.width && box.y < viewport.height
      })
      .map((element) => ({ index: element.index, tag: element.tag, label: element.label ?? '', box: element.box }))
    // 只给"点得着"的元素画号：被浮层盖住的号画上去就是骗人（点了会被预检拒绝）。
    // 判定和 locate() 用同一套规则，避免"图上能点、点了不行"。
    let hidden = 0
    if (marks.length > 0) {
      try {
        const raw = await page.evaluate(`(() => {
          ${REF_REGISTRY_JS}
          const kept = [];
          let hidden = 0;
          for (const index of ${JSON.stringify(marks.map((mark) => mark.index))}) {
            const el = elementForRef(index);
            if (el === null || !attachedToTop(el) || hitTestElement(el).blocked) { hidden += 1; continue; }
            kept.push(index);
          }
          return JSON.stringify({ kept: kept, hidden: hidden });
        })()`)
        const visibility = JSON.parse(raw)
        const visible = new Set(visibility.kept ?? [])
        hidden = visibility.hidden ?? 0
        marks = marks.filter((mark) => visible.has(mark.index))
      } catch (error) {
        hidden = 0
      }
    }
    if (marks.length === 0) {
      const buffer = Buffer.from(shot.data, 'base64')
      return { data: buffer, mediaType: 'image/png', marks: [], drawn: 0, hidden }
    }
    // 后台创建 + 用完提回前台：新建 target 会抢走前台，会话页一旦变成后台标签，
    // Chrome 会节流它的渲染和输入派发（实测下一次点击从 100ms 变 6.3s）。
    const offscreen = await this.cdp.newPage('about:blank', { background: true })
    try {
      const payload = {
        image: `data:image/png;base64,${shot.data}`,
        viewport: { w: viewport.width, h: viewport.height },
        marks: marks.map((mark) => ({ index: mark.index, box: mark.box })),
      }
      const raw = await offscreen.evaluate(`(async () => {
        const payload = ${JSON.stringify(payload)};
        const image = new Image();
        await new Promise((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error('screenshot decode failed'));
          image.src = payload.image;
        });
        const canvas = document.createElement('canvas');
        // 官方建议截图不要超过 XGA/WXGA：太宽的图既贵又不会更准，缩到 1280 宽。
        const shrink = Math.min(1, 1280 / Math.max(1, image.naturalWidth));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * shrink));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * shrink));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const scale = canvas.width / payload.viewport.w;
        const placed = [];
        const overlaps = (x, y, w, h) => placed.some((r) => x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + h > r.y);
        let drawn = 0;
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.textBaseline = 'top';
        for (const mark of payload.marks) {
          const box = mark.box;
          const x = Math.round(box.x * scale);
          const y = Math.round(box.y * scale);
          const w = Math.max(2, Math.round(box.w * scale));
          const h = Math.max(2, Math.round(box.h * scale));
          if (x + w < 0 || y + h < 0 || x > canvas.width || y > canvas.height) continue;
          ctx.strokeStyle = 'rgba(10,124,147,0.95)';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, h - 1));
          const text = String(mark.index);
          const chipW = Math.max(16, Math.round(ctx.measureText(text).width) + 8);
          const chipH = 14;
          let chipX = x;
          let chipY = y - chipH - 1;
          if (chipY < 0) chipY = y + 1;
          // 角标互相压住就右移 / 下移，最多试 12 次
          for (let attempt = 0; attempt < 12 && overlaps(chipX, chipY, chipW, chipH); attempt += 1) {
            chipX += chipW + 2;
            if (chipX + chipW > canvas.width) { chipX = x; chipY += chipH + 2; }
          }
          if (chipX + chipW > canvas.width) chipX = Math.max(0, canvas.width - chipW);
          placed.push({ x: chipX, y: chipY, w: chipW, h: chipH });
          ctx.fillStyle = 'rgba(10,124,147,0.95)';
          ctx.fillRect(chipX, chipY, chipW, chipH);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(text, chipX + 4, chipY + 2);
          drawn += 1;
        }
        return JSON.stringify({ dataUrl: canvas.toDataURL('image/png'), drawn: drawn });
      })()`)
      const composed = JSON.parse(raw)
      const base64 = String(composed.dataUrl || '').replace(/^data:image\/png;base64,/, '')
      this.fx(sessionId, {
        kind: 'read',
        boxes: marks.map((mark) => ({ ...mark.box, kind: 'element' })),
        title: `look · ${marks.length} marks`,
        url: page.url?.() ?? '',
        tool: 'webpilot_look',
      })
      this.finishAction(sessionId)
      return {
        data: Buffer.from(base64, 'base64'),
        mediaType: 'image/png',
        marks,
        drawn: composed.drawn ?? 0,
        hidden,
      }
    } finally {
      await offscreen.close().catch(() => {})
      await page.send('Page.bringToFront').catch(() => {})
    }
  }

  /** Current cookies (names and domains only — values are truncated). */
  async cookies(sessionId) {
    const page = await this.pageFor(sessionId)
    // getAllCookies 只在 Network 域启用后才稳定返回；启用是无副作用的，
    // 失败也只是没拿到 cookie（登录态判定会退回页面文案证据）。
    await page.send('Network.enable').catch(() => {})
    const result = await page.send('Network.getAllCookies')
    return (result.cookies ?? []).map((cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      session: cookie.session,
    }))
  }
}

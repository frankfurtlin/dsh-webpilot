/**
 * Per-call policy resolution.
 *
 * Most plugin settings are host-wide (one browser, one profile). A few tool
 * decisions are genuinely per-conversation: whether this session's agent may
 * run `webpilot_eval`, how long a navigation may wait, whether action receipts
 * carry a compact page state. Those live here so operators can tune a preset
 * (for scheduled work) or one session without changing the shared browser.
 *
 * Precedence: session override > preset override > plugin config. Unknown keys
 * are ignored; invalid values keep the next layer, so a bad override cannot
 * accidentally turn an approval gate off.
 *
 * @module dsh-webpilot/policy
 */

/** Tool-call policy keys an override may set. */
export const POLICY_KEYS = Object.freeze([
  'evalPolicy',
  'evalApprovalTimeoutSeconds',
  'evalApprovalGraceMs',
  'navigateTimeoutMs',
  'waitDefaultTimeoutMs',
  'actionReceipts',
  'snapshotLinks',
  'snapshotMaxChars',
  'maxElements',
])

const EVAL_POLICIES = new Set(['ask', 'allow', 'deny'])
const ACTION_RECEIPTS = new Set(['compact', 'off'])

/** A finite number within [min, max], or undefined when unusable. */
function boundedNumber(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return undefined
  return Math.min(max, Math.max(min, number))
}

/**
 * Normalize one raw policy object. Only known keys with valid values survive.
 *
 * @param source - config or override fragment.
 * @returns normalized partial policy.
 */
export function pickPolicy(source) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return {}
  const out = {}
  if (EVAL_POLICIES.has(source.evalPolicy)) out.evalPolicy = source.evalPolicy
  if (ACTION_RECEIPTS.has(source.actionReceipts)) out.actionReceipts = source.actionReceipts
  // YAML 1.1 parsers turn bare `off` into boolean false; accept that spelling
  // so a config that looks like `actionReceipts: off` actually disables it.
  else if (source.actionReceipts === false) out.actionReceipts = 'off'

  const timeout = boundedNumber(source.evalApprovalTimeoutSeconds, 5, 600)
  if (timeout !== undefined) out.evalApprovalTimeoutSeconds = timeout
  const grace = boundedNumber(source.evalApprovalGraceMs, 0, 10_000)
  if (grace !== undefined) out.evalApprovalGraceMs = grace
  const navigation = boundedNumber(source.navigateTimeoutMs, 1_000, 30_000)
  if (navigation !== undefined) out.navigateTimeoutMs = navigation
  const wait = boundedNumber(source.waitDefaultTimeoutMs, 200, 60_000)
  if (wait !== undefined) out.waitDefaultTimeoutMs = wait
  const chars = boundedNumber(source.snapshotMaxChars, 0, 100_000)
  if (chars !== undefined) out.snapshotMaxChars = chars
  const elements = boundedNumber(source.maxElements, 1, 800)
  if (elements !== undefined) out.maxElements = Math.round(elements)
  if (typeof source.snapshotLinks === 'boolean') out.snapshotLinks = source.snapshotLinks
  return out
}

/** Normalize the session/preset override maps without trusting their shape. */
export function normalizeOverrides(source) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return { sessions: {}, presets: {} }
  const sessions = {}
  const presets = {}
  if (source.sessions !== null && typeof source.sessions === 'object' && !Array.isArray(source.sessions)) {
    for (const [key, value] of Object.entries(source.sessions)) {
      if (typeof key === 'string' && key !== '') sessions[key] = pickPolicy(value)
    }
  }
  if (source.presets !== null && typeof source.presets === 'object' && !Array.isArray(source.presets)) {
    for (const [key, value] of Object.entries(source.presets)) {
      if (typeof key === 'string' && key !== '') presets[key] = pickPolicy(value)
    }
  }
  return { sessions, presets }
}

/**
 * Resolve the policy for one tool call.
 *
 * @param config - resolved plugin config.
 * @param options - calling session id and (when DSH exposes it) preset id.
 * @returns effective policy with plugin defaults already applied by the caller.
 */
export function resolveCallPolicy(config, { sessionId, presetId } = {}) {
  const { sessions, presets } = normalizeOverrides(config?.overrides)
  return {
    ...pickPolicy(config),
    ...(typeof presetId === 'string' && presetId !== '' ? pickPolicy(presets[presetId]) : {}),
    ...(typeof sessionId === 'string' && sessionId !== '' ? pickPolicy(sessions[sessionId]) : {}),
  }
}

/**
 * In-process telemetry for tool latency, payload size and the two guarded
 * paths (`eval` approval and page navigation).
 *
 * Deliberately not an analytics pipeline: numbers stay in memory, are exposed
 * through the authenticated health route, and disappear on restart. That is
 * enough to compare an A/B preset or spot a regression without adding network
 * I/O or a second data store.
 *
 * @module dsh-webpilot/telemetry
 */

/** Classify an error for the error-type counter. */
export function errorKindOf(error) {
  if (error === null || error === undefined) return 'none'
  if (typeof error.code === 'string' && error.code !== '') return error.code
  const text = String(error.message ?? error)
  if (/stale ref|已失效/i.test(text)) return 'stale_ref'
  if (/timeout|timed out|超时/i.test(text)) return 'timeout'
  if (/白名单|allowedHost/i.test(text)) return 'host_policy'
  if (/没有匹配|匹配到|歧义|ambiguous/i.test(text)) return 'match'
  if (/点不了|遮挡|盖住|不可见|occluded|disabled|inert/i.test(text)) return 'blocked'
  if (/no owning session|session/i.test(text)) return 'session'
  return 'error'
}

/** Round to two decimals for a compact JSON surface. */
function round(value) {
  return Math.round(value * 100) / 100
}

/** A bounded sample keeps p50/p95 useful without unbounded memory. */
const MAX_SAMPLES = 512

/** Add one duration to a bounded sample array. */
function pushSample(samples, value) {
  if (!Number.isFinite(value) || value < 0) return
  samples.push(value)
  if (samples.length > MAX_SAMPLES) samples.shift()
}

/** Percentile from an unsorted sample. */
function percentile(samples, fraction) {
  if (samples.length === 0) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return sorted[index]
}

/**
 * Accumulates counters and bounded samples for the current plugin process.
 */
export class Telemetry {
  /**
   * @param options - clock injection for tests; `enabled:false` turns recording
   *   into a no-op while keeping the report shape.
   */
  constructor({ enabled = true, clock = Date.now } = {}) {
    this.enabled = enabled !== false
    this.clock = clock
    this.since = clock()
    this.tools = new Map()
    this.eval = { requests: 0, approved: 0, allowed: 0, rejected: 0, timeouts: 0, denied: 0, noPanel: 0, cached: 0, waitedMs: 0 }
    this.navigation = { calls: 0, incomplete: 0, failed: 0, waitedMs: 0 }
    this.receipts = { included: 0, skipped: 0, bytes: 0 }
  }

  /** Record one tool execution (success or failure). */
  recordTool({ name, durationMs = 0, chars = 0, error } = {}) {
    if (!this.enabled || typeof name !== 'string' || name === '') return
    let entry = this.tools.get(name)
    if (entry === undefined) {
      entry = { calls: 0, errors: 0, totalMs: 0, chars: 0, samples: [], errorKinds: {} }
      this.tools.set(name, entry)
    }
    entry.calls += 1
    entry.totalMs += Math.max(0, Number(durationMs) || 0)
    entry.chars += Math.max(0, Number(chars) || 0)
    pushSample(entry.samples, Number(durationMs))
    if (error !== undefined) {
      entry.errors += 1
      const kind = errorKindOf(error)
      entry.errorKinds[kind] = (entry.errorKinds[kind] ?? 0) + 1
    }
  }

  /** Record an `eval` approval attempt or cached grant. */
  recordEval({ outcome, waitedMs = 0 } = {}) {
    if (!this.enabled) return
    this.eval.requests += 1
    this.eval.waitedMs += Math.max(0, Number(waitedMs) || 0)
    if (outcome === 'approved') this.eval.approved += 1
    else if (outcome === 'allowed') this.eval.allowed += 1
    else if (outcome === 'rejected') this.eval.rejected += 1
    else if (outcome === 'timeout') this.eval.timeouts += 1
    else if (outcome === 'denied') this.eval.denied += 1
    else if (outcome === 'no-panel') this.eval.noPanel += 1
    else if (outcome === 'cached') this.eval.cached += 1
  }

  /** Record a navigation's observed load state. */
  recordNavigation({ waitedMs = 0, incomplete = false, failed = false } = {}) {
    if (!this.enabled) return
    this.navigation.calls += 1
    this.navigation.waitedMs += Math.max(0, Number(waitedMs) || 0)
    if (incomplete) this.navigation.incomplete += 1
    if (failed) this.navigation.failed += 1
  }

  /** Record whether an action receipt embedded state. */
  recordReceipt({ included = false, bytes = 0 } = {}) {
    if (!this.enabled) return
    if (included) {
      this.receipts.included += 1
      this.receipts.bytes += Math.max(0, Number(bytes) || 0)
    } else {
      this.receipts.skipped += 1
    }
  }

  /** JSON-safe snapshot for the authenticated health route. */
  snapshot() {
    const tools = {}
    let calls = 0
    let errors = 0
    let totalMs = 0
    let chars = 0
    for (const [name, entry] of this.tools) {
      calls += entry.calls
      errors += entry.errors
      totalMs += entry.totalMs
      chars += entry.chars
      tools[name] = {
        calls: entry.calls,
        errors: entry.errors,
        totalMs: round(entry.totalMs),
        avgMs: entry.calls === 0 ? null : round(entry.totalMs / entry.calls),
        p50Ms: percentile(entry.samples, 0.5),
        p95Ms: percentile(entry.samples, 0.95),
        chars: entry.chars,
        errorKinds: { ...entry.errorKinds },
      }
    }
    return {
      since: this.since,
      uptimeMs: Math.max(0, this.clock() - this.since),
      totals: {
        calls,
        errors,
        totalMs: round(totalMs),
        chars,
      },
      tools,
      eval: { ...this.eval, waitedMs: round(this.eval.waitedMs) },
      navigation: { ...this.navigation, waitedMs: round(this.navigation.waitedMs) },
      receipts: { ...this.receipts },
    }
  }
}

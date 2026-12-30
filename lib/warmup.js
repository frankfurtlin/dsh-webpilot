/**
 * Daily browser warm-up schedule.
 *
 * Scheduled DSH sessions otherwise pay a cold Chromium start on their first
 * navigation. Ops can list wall-clock times (`HH:MM`, host local time) that
 * call `ensureBrowser()` a few minutes before a recurring task. The configured
 * `idleShutdownMinutes` still closes the browser after the window, so a missed
 * schedule does not pin it forever.
 *
 * @module dsh-webpilot/warmup
 */

const TIME_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/

/** Parse `HH:MM` into `{hours, minutes}`; invalid values are dropped. */
export function parseWarmupTime(value) {
  if (typeof value !== 'string') return undefined
  const match = TIME_PATTERN.exec(value.trim())
  if (match === null) return undefined
  return { hours: Number(match[1]), minutes: Number(match[2]) }
}

/** Validate/deduplicate a configured list of daily warm-up times. */
export function normalizeWarmupTimes(values) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  const out = []
  for (const value of values) {
    const parsed = parseWarmupTime(value)
    if (parsed === undefined) continue
    const label = `${String(parsed.hours).padStart(2, '0')}:${String(parsed.minutes).padStart(2, '0')}`
    if (seen.has(label)) continue
    seen.add(label)
    out.push(label)
  }
  return out
}

/**
 * Next local-time occurrence strictly after `now` for any configured time.
 *
 * @param values - raw or normalized warm-up times (`['05:50', '11:50']`).
 * @param now - reference Date.
 * @returns next Date, or undefined when no valid time is configured.
 */
export function nextWarmupAt(values, now = new Date()) {
  const times = normalizeWarmupTimes(values)
  let next
  for (const label of times) {
    const parsed = parseWarmupTime(label)
    const candidate = new Date(now.getTime())
    candidate.setHours(parsed.hours, parsed.minutes, 0, 0)
    if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1)
    if (next === undefined || candidate.getTime() < next.getTime()) next = candidate
  }
  return next
}

/** Milliseconds until the next warm-up time, or undefined when disabled. */
export function nextWarmupDelay(values, now = Date.now()) {
  const next = nextWarmupAt(values, new Date(now))
  return next === undefined ? undefined : Math.max(0, next.getTime() - now)
}

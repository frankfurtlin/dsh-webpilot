import assert from 'node:assert/strict'
import test from 'node:test'

import { Telemetry, errorKindOf } from '../lib/telemetry.js'

test('telemetry summarizes calls, chars, percentiles and error kinds', () => {
  let now = 1000
  const telemetry = new Telemetry({ clock: () => now })
  telemetry.recordTool({ name: 'webpilot_click', durationMs: 10, chars: 100 })
  telemetry.recordTool({ name: 'webpilot_click', durationMs: 30, chars: 300 })
  const error = new Error('元素 #7 已失效（stale ref）')
  error.code = 'WEBPILOT_STALE_REF'
  telemetry.recordTool({ name: 'webpilot_click', durationMs: 20, chars: 50, error })
  telemetry.recordTool({ name: 'webpilot_wait', durationMs: 100, chars: 20 })
  telemetry.recordEval({ outcome: 'approved', waitedMs: 1200 })
  telemetry.recordEval({ outcome: 'timeout', waitedMs: 15000 })
  telemetry.recordNavigation({ waitedMs: 8000, incomplete: true })
  telemetry.recordReceipt({ included: true, bytes: 80 })
  now = 3000

  const snapshot = telemetry.snapshot()
  assert.equal(snapshot.totals.calls, 4)
  assert.equal(snapshot.totals.errors, 1)
  assert.equal(snapshot.totals.chars, 470)
  assert.equal(snapshot.tools.webpilot_click.calls, 3)
  assert.equal(snapshot.tools.webpilot_click.errors, 1)
  assert.equal(snapshot.tools.webpilot_click.avgMs, 20)
  assert.equal(snapshot.tools.webpilot_click.p50Ms, 20)
  assert.equal(snapshot.tools.webpilot_click.p95Ms, 30)
  assert.equal(snapshot.tools.webpilot_click.errorKinds.WEBPILOT_STALE_REF, 1)
  assert.equal(snapshot.tools.webpilot_wait.calls, 1)
  assert.equal(snapshot.eval.requests, 2)
  assert.equal(snapshot.eval.approved, 1)
  assert.equal(snapshot.eval.timeouts, 1)
  assert.equal(snapshot.eval.waitedMs, 16200)
  assert.equal(snapshot.navigation.calls, 1)
  assert.equal(snapshot.navigation.incomplete, 1)
  assert.equal(snapshot.navigation.waitedMs, 8000)
  assert.equal(snapshot.receipts.included, 1)
  assert.equal(snapshot.uptimeMs, 2000)
})

test('disabled telemetry records nothing but keeps a valid report shape', () => {
  const telemetry = new Telemetry({ enabled: false })
  telemetry.recordTool({ name: 'x', durationMs: 1, chars: 1 })
  telemetry.recordEval({ outcome: 'approved' })
  telemetry.recordNavigation({ waitedMs: 1, incomplete: true })
  telemetry.recordReceipt({ included: true, bytes: 2 })
  const snapshot = telemetry.snapshot()
  assert.equal(snapshot.totals.calls, 0)
  assert.equal(snapshot.eval.requests, 0)
  assert.equal(snapshot.navigation.calls, 0)
  assert.equal(snapshot.receipts.included, 0)
})

test('error classification names stale refs, timeouts and policy errors', () => {
  assert.equal(errorKindOf(Object.assign(new Error('x'), { code: 'MY_CODE' })), 'MY_CODE')
  assert.equal(errorKindOf(new Error('stale ref')), 'stale_ref')
  assert.equal(errorKindOf(new Error('navigate failed: timeout')), 'timeout')
  assert.equal(errorKindOf(new Error('白名单不允许访问 example.com')), 'host_policy')
  assert.equal(errorKindOf(new Error('遇到 ambiguous match')), 'match')
  assert.equal(errorKindOf(new Error('按钮被遮挡')), 'blocked')
  assert.equal(errorKindOf(new Error('something else')), 'error')
  assert.equal(errorKindOf(undefined), 'none')
})

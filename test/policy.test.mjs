import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeOverrides, pickPolicy, resolveCallPolicy } from '../lib/policy.js'

test('policy precedence is session > preset > config', () => {
  const config = {
    evalPolicy: 'ask',
    navigateTimeoutMs: 8000,
    actionReceipts: 'compact',
    overrides: {
      presets: {
        scheduled: {
          evalPolicy: 'deny',
          navigateTimeoutMs: 15000,
          actionReceipts: 'off',
        },
      },
      sessions: {
        'session-1': {
          evalPolicy: 'allow',
          waitDefaultTimeoutMs: 3000,
        },
      },
    },
  }

  assert.deepEqual(pickPolicy(resolveCallPolicy(config, { sessionId: 'session-1', presetId: 'scheduled' })), {
    evalPolicy: 'allow',
    navigateTimeoutMs: 15000,
    waitDefaultTimeoutMs: 3000,
    actionReceipts: 'off',
  })
  assert.equal(resolveCallPolicy(config, { sessionId: 'other', presetId: 'scheduled' }).evalPolicy, 'deny')
  assert.equal(resolveCallPolicy(config, { sessionId: 'other', presetId: 'missing' }).evalPolicy, 'ask')
  assert.equal(resolveCallPolicy(config, {}).navigateTimeoutMs, 8000)
})

test('invalid enum values are ignored and numeric extremes clamp safely', () => {
  const config = {
    evalPolicy: 'ask',
    navigateTimeoutMs: 8000,
    evalApprovalTimeoutSeconds: 15,
    overrides: {
      sessions: {
        s: {
          evalPolicy: 'bogus',
          navigateTimeoutMs: 999999,
          evalApprovalTimeoutSeconds: -1,
          actionReceipts: 'maybe',
          snapshotLinks: 'yes',
          maxElements: 0,
        },
      },
    },
  }
  const policy = resolveCallPolicy(config, { sessionId: 's' })
  assert.equal(policy.evalPolicy, 'ask')
  assert.equal(policy.navigateTimeoutMs, 30000)
  assert.equal(policy.evalApprovalTimeoutSeconds, 5)
  assert.equal(policy.actionReceipts, undefined)
  assert.equal(policy.snapshotLinks, undefined)
  assert.equal(policy.maxElements, 1)
})

test('override normalization tolerates absent or malformed maps', () => {
  assert.deepEqual(normalizeOverrides(undefined), { sessions: {}, presets: {} })
  assert.deepEqual(normalizeOverrides({ sessions: [], presets: 'nope' }), { sessions: {}, presets: {} })
  assert.deepEqual(normalizeOverrides({ sessions: { a: { evalPolicy: 'deny' } } }).sessions.a, { evalPolicy: 'deny' })
})

test('numbers are clamped into safe ranges', () => {
  assert.equal(pickPolicy({ navigateTimeoutMs: 1 }).navigateTimeoutMs, 1000)
  assert.equal(pickPolicy({ navigateTimeoutMs: 1_000_000 }).navigateTimeoutMs, 30000)
  assert.equal(pickPolicy({ evalApprovalTimeoutSeconds: 1 }).evalApprovalTimeoutSeconds, 5)
  assert.equal(pickPolicy({ evalApprovalTimeoutSeconds: 9000 }).evalApprovalTimeoutSeconds, 600)
  assert.equal(pickPolicy({ actionReceipts: false }).actionReceipts, 'off')
})

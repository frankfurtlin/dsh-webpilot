/**
 * Pure host helpers from `lib/browser.js`: address normalization (the address
 * bar's only rule) and the stale-ref message every ref-based action shares.
 *
 * These run without Chrome, so they are the fast half of the acceptance story;
 * the browser half is `e2e/backend-smoke.mjs`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BrowserManager,
  diffInventories,
  diffText,
  matchesRecoveryIdentity,
  normalizeAddress,
  pickIdleSessions,
  redactDiagnosticText,
  redactDiagnosticUrl,
  snapshotDiff,
  staleRefMessage,
} from '../lib/browser.js'

test('normalizeAddress keeps a typed URL and upgrades a bare host', () => {
  const cases = [
    ['https://a.com/x?q=1', 'https://a.com/x?q=1'],
    ['http://a.com', 'http://a.com'],
    ['example.com', 'https://example.com'],
    ['example.com/deep/path', 'https://example.com/deep/path'],
    ['localhost:3000', 'http://localhost:3000'],
    ['127.0.0.1:8080/x', 'http://127.0.0.1:8080/x'],
    ['[::1]:80', 'http://[::1]:80'],
    ['about:blank', 'about:blank'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(normalizeAddress(input), expected, `normalizeAddress(${JSON.stringify(input)})`)
  }
})

test('normalizeAddress refuses anything that is not a plain web address', () => {
  const forbidden = ['', '   ', 'hello', 'two words.com', 'javascript:alert(1)', 'file:///etc/passwd', 'user@mail.com', undefined]
  for (const input of forbidden) {
    assert.equal(normalizeAddress(input), undefined, `normalizeAddress(${JSON.stringify(input)}) must not navigate`)
  }
})

test('staleRefMessage names the number and says the ref is stale', () => {
  const message = staleRefMessage(7)
  assert.match(message, /#7/)
  assert.match(message, /stale ref/)
  assert.match(message, /webpilot_snapshot/)
  // 编号失效时不能暗示「换了个元素继续点」——模型要重新观察，而不是重试。
  assert.doesNotMatch(message, /重试|retry/i)
})

test('pickIdleSessions keeps the newest and watched tabs, oldest idle first', () => {
  const now = 1_000_000
  const records = [
    { id: 'old', lastUsedAt: now - 10 * 60_000 },
    { id: 'watched', lastUsedAt: now - 8 * 60_000 },
    { id: 'newest', lastUsedAt: now - 1_000 },
  ]
  assert.deepEqual(
    pickIdleSessions(records, { now, minutes: 5 }).map((record) => record.id),
    ['old', 'watched'],
    'oldest idle first; newest protected',
  )
  assert.deepEqual(
    pickIdleSessions(records, { now, minutes: 5, watchedId: 'watched' }).map((record) => record.id),
    ['old'],
    'the tab a human is watching is never reaped',
  )
  assert.deepEqual(pickIdleSessions(records, { now, minutes: 0 }), [], '0 disables the reaper')
  assert.deepEqual(pickIdleSessions(records.slice(0, 1), { now, minutes: 5 }), [], 'never close the last tab')
  assert.deepEqual(
    pickIdleSessions([{ id: 'a', lastUsedAt: now }, { id: 'b', lastUsedAt: now }], { now, minutes: 5 }),
    [],
    'fresh tabs are not idle',
  )
})

const descriptor = (overrides) => ({
  index: 1,
  tag: 'button',
  type: null,
  label: 'Save',
  value: null,
  href: null,
  disabled: false,
  frame: null,
  ...overrides,
})
const mapOf = (...items) => new Map(items.map((item) => [`${item.frame ?? ''}:${item.index}`, item]))

test('diffInventories compares stable refs and reports changed fields', () => {
  const before = mapOf(descriptor({ index: 1 }), descriptor({ index: 2, label: 'Old', type: 'button' }), descriptor({ index: 3, label: 'Gone' }))
  const after = mapOf(
    descriptor({ index: 1 }),
    descriptor({ index: 2, label: 'New', type: 'button' }),
    descriptor({ index: 4, tag: 'a', label: 'Added', href: 'https://example.test/?token=x' }),
  )
  const diff = diffInventories(before, after)
  assert.equal(diff.unchanged, 1)
  assert.deepEqual(diff.added, [{ index: 4, tag: 'a', label: 'Added' }])
  assert.deepEqual(diff.changed, [{ index: 2, tag: 'button', type: 'button', label: 'New', changedFields: ['label'] }])
  assert.deepEqual(diff.removed, [{ index: 3, tag: 'button', label: 'Gone' }])
  assert.equal(diff.addedTotal, 1)
  assert.equal(diff.changedTotal, 1)
  assert.equal(diff.removedTotal, 1)

  const withLinks = diffInventories(before, after, { includeLinks: true })
  assert.equal(withLinks.added[0].href, 'https://example.test/?token=x')
})

test('diffInventories caps large deltas without lying about totals', () => {
  const before = new Map()
  const after = new Map()
  for (let index = 1; index <= 5; index += 1) after.set(`:${index}`, descriptor({ index }))
  const diff = diffInventories(before, after, { maxItems: 2 })
  assert.equal(diff.added.length, 2)
  assert.equal(diff.addedTotal, 5)
})

test('stale-ref recovery requires matching row/control context, not just role and name', () => {
  const old = {
    tag: 'button',
    label: 'Delete',
    type: null,
    frame: null,
    href: null,
    parentKey: 'li.row#row2',
    childIndex: 0,
    contextText: 'Row 2 Delete',
  }
  assert.equal(matchesRecoveryIdentity(old, { ...old, index: 9 }), true)
  assert.equal(
    matchesRecoveryIdentity(old, { ...old, index: 9, contextText: 'Row 1 Delete' }),
    false,
    'a same-label button in another row must not be clicked automatically',
  )
  assert.equal(
    matchesRecoveryIdentity(old, { ...old, index: 9, parentKey: 'li.row#row3' }),
    false,
  )
  assert.equal(
    matchesRecoveryIdentity({ ...old, parentKey: '' }, { ...old, index: 9 }),
    false,
    'without container identity there is no safe automatic retry',
  )
})

test('diffText reports added/removed lines and tolerates empty input', () => {
  const delta = diffText('alpha\nbeta\nbeta', 'alpha\nbeta\ngamma')
  assert.equal(delta.changed, true)
  assert.deepEqual(delta.added, ['gamma'])
  assert.deepEqual(delta.removed, ['beta'])
  assert.equal(delta.addedTotal, 1)
  assert.equal(delta.removedTotal, 1)
  assert.equal(diffText('', '').changed, false)
})

test('diff treats maxChars:0 as an uncapped text window instead of unavailable', () => {
  const base = {
    inventory: new Map(),
    textLimit: 0,
    textTotal: 3,
    at: 1000,
  }
  const delta = snapshotDiff(
    { ...base, text: 'a\nb' },
    { ...base, text: 'a\nc', at: 1500 },
  )
  assert.equal(delta.text.available, true)
  assert.equal(delta.text.changed, true)
  assert.deepEqual(delta.text.added, ['c'])
  assert.deepEqual(delta.text.removed, ['b'])
  assert.equal(delta.unchanged, false)
})

test('diagnostic URLs drop queries by default and mask sensitive query values on request', () => {
  const raw = 'https://site.test/api/items?xsec_token=secret&page=2&q=hello#token=frag'
  assert.equal(redactDiagnosticUrl(raw), 'https://site.test/api/items')
  assert.equal(
    redactDiagnosticUrl(raw, { includeQuery: true }),
    'https://site.test/api/items?xsec_token=[redacted]&page=2&q=hello',
  )
  assert.equal(redactDiagnosticUrl('not a url?token=secret'), 'not a url')
  assert.equal(redactDiagnosticUrl('data:text/html,secret-page-content'), 'data:[redacted]')
})

test('diagnostic text scrubs bearer tokens, credential assignments and URLs', () => {
  const text = redactDiagnosticText('failed Authorization: Bearer abc.def at https://x.test/p?token=secret cookie=abc123')
  assert.match(text, /Bearer \[redacted\]/)
  assert.match(text, /https:\/\/x\.test\/p/)
  assert.doesNotMatch(text, /abc\.def|secret|abc123/)
})

test('the effect lead only delays an action when a human is watching that session', async () => {
  const manager = new BrowserManager({
    config: { effects: true, effectLeadMs: 60 },
    logger: undefined,
    onFx: () => {},
    onEvent: () => {},
  })
  manager.watchedSessionId = 'watched'
  let started = Date.now()
  await manager.leadFx('watched', { kind: 'click' })
  const watchedMs = Date.now() - started
  assert.ok(watchedMs >= 45, `watched lead waited ${watchedMs}ms`)

  started = Date.now()
  await manager.leadFx('background', { kind: 'click' })
  const backgroundMs = Date.now() - started
  assert.ok(backgroundMs < 35, `background lead waited ${backgroundMs}ms`)
})

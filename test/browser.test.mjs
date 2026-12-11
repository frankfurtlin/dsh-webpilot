/**
 * Pure host helpers from `lib/browser.js`: address normalization (the address
 * bar's only rule) and the stale-ref message every ref-based action shares.
 *
 * These run without Chrome, so they are the fast half of the acceptance story;
 * the browser half is `e2e/backend-smoke.mjs`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeAddress, staleRefMessage } from '../lib/browser.js'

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

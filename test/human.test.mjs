/**
 * `HumanBroker`: one outstanding handover per session, resolved by the panel
 * (done), by a newer request (superseded), by cancellation, or by its timeout.
 * The browser side of ask_human is covered by `e2e/backend-smoke.mjs`; this is
 * the state machine on its own.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { HumanBroker } from '../lib/human.js'

test('a request is visible to its own session only, then resolves on done', async () => {
  const events = []
  const broker = new HumanBroker({ onEvent: (event) => events.push(event) })

  const pending = broker.ask('a', '扫码登录', { timeoutMs: 5_000 })
  assert.equal(broker.has('a'), true)
  assert.equal(broker.has('b'), false)

  const request = broker.snapshot('a')
  assert.equal(request.instruction, '扫码登录')
  assert.equal(request.sessionId, 'a')
  assert.ok(request.expiresAt > request.createdAt)

  assert.equal(broker.done(request.id, { note: 'ok' }), true)
  const outcome = await pending
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.note, 'ok')
  assert.equal(broker.has('a'), false)
  assert.deepEqual(events.map((event) => event.type), ['human-request', 'human-done'])
})

test('a timed-out request resolves as timeout and stops blocking the session', async () => {
  const broker = new HumanBroker({ onEvent: () => {} })
  const outcome = await broker.ask('a', '登录', { timeoutMs: 30 })
  assert.equal(outcome.status, 'timeout')
  assert.equal(broker.has('a'), false)
})

test('a newer request supersedes the old one and one session keeps one request', async () => {
  const broker = new HumanBroker({ onEvent: () => {} })
  const first = broker.ask('a', '第一件事', { timeoutMs: 5_000 })
  const second = broker.ask('a', '第二件事', { timeoutMs: 5_000 })

  assert.equal((await first).status, 'superseded')
  assert.equal(broker.snapshot('a').instruction, '第二件事')
  broker.cancel('a')
  assert.equal((await second).status, 'cancelled')
})

test('two sessions can wait on two humans at the same time', async () => {
  const broker = new HumanBroker({ onEvent: () => {} })
  const first = broker.ask('a', 'A 的任务', { timeoutMs: 5_000 })
  const second = broker.ask('b', 'B 的任务', { timeoutMs: 5_000 })
  assert.deepEqual(broker.snapshotAll().map((request) => request.sessionId), ['a', 'b'])

  broker.done(broker.snapshot('a').id)
  broker.done(broker.snapshot('b').id)
  assert.equal((await first).status, 'done')
  assert.equal((await second).status, 'done')
  assert.deepEqual(broker.snapshotAll(), [])
})

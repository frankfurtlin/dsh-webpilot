import assert from 'node:assert/strict'
import test from 'node:test'

import { nextWarmupAt, nextWarmupDelay, normalizeWarmupTimes, parseWarmupTime } from '../lib/warmup.js'

test('warmup times accept HH:MM, normalize, deduplicate and drop invalid entries', () => {
  assert.deepEqual(normalizeWarmupTimes(['5:50', '05:50', '23:59', '24:00', 'noon', null]), ['05:50', '23:59'])
  assert.deepEqual(parseWarmupTime('00:00'), { hours: 0, minutes: 0 })
  assert.equal(parseWarmupTime('7:60'), undefined)
  assert.deepEqual(normalizeWarmupTimes('05:50'), [])
})

test('the next warmup is the next local occurrence, rolling to tomorrow after the last time', () => {
  const afternoon = new Date(2026, 0, 1, 12, 30, 0)
  const next = nextWarmupAt(['05:50', '18:00'], afternoon)
  assert.equal(next.getFullYear(), 2026)
  assert.equal(next.getMonth(), 0)
  assert.equal(next.getDate(), 1)
  assert.equal(next.getHours(), 18)
  assert.equal(next.getMinutes(), 0)

  const evening = new Date(2026, 0, 1, 19, 0, 0)
  const tomorrow = nextWarmupAt(['05:50', '18:00'], evening)
  assert.equal(tomorrow.getDate(), 2)
  assert.equal(tomorrow.getHours(), 5)
  assert.equal(tomorrow.getMinutes(), 50)
  assert.equal(nextWarmupAt([], afternoon), undefined)
})

test('warmup delay is non-negative and undefined when disabled', () => {
  const now = new Date(2026, 0, 1, 5, 45, 0).getTime()
  assert.equal(nextWarmupDelay(['05:50'], now), 5 * 60_000)
  assert.equal(nextWarmupDelay([], now), undefined)
})

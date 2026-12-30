import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  acquireLocalLease,
  holdsLocalLease,
  leasePathFor,
  processIsAlive,
  readLease,
  releaseLocalLease,
} from '../lib/lease.js'

const temp = () => mkdtempSync(join(tmpdir(), 'webpilot-lease-'))

test('a lease is exclusive, written without secrets, and released idempotently', () => {
  const dir = temp()
  try {
    const path = leasePathFor(join(dir, 'profile'))
    assert.equal(path, join(dir, 'profile.lock'))
    const lease = acquireLocalLease(path, { pid: 4242, host: 'test-host', token: 'token-a', now: 1000 })
    assert.equal(holdsLocalLease(path), true)
    const record = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(record, { pid: 4242, host: 'test-host', startedAt: 1000, token: 'token-a' })
    assert.throws(() => acquireLocalLease(path, { token: 'token-b' }), (error) => error.code === 'PROFILE_IN_USE')
    assert.equal(releaseLocalLease(lease), true)
    assert.equal(existsSync(path), false)
    assert.equal(holdsLocalLease(path), false)
    assert.equal(releaseLocalLease(lease), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a dead local pid or a stale foreign lock can be reclaimed', () => {
  const dir = temp()
  try {
    const path = leasePathFor(join(dir, 'dead'))
    writeFileSync(path, JSON.stringify({ pid: 2_147_483_647, host: hostname(), startedAt: 0, token: 'old' }))
    assert.equal(processIsAlive(2_147_483_647), false)
    const reclaimed = acquireLocalLease(path, { token: 'new' })
    assert.equal(readLease(path).token, 'new')
    releaseLocalLease(reclaimed)

    const foreign = leasePathFor(join(dir, 'foreign'))
    writeFileSync(foreign, JSON.stringify({ pid: 1, host: 'somewhere-else', startedAt: 0, token: 'old' }))
    assert.throws(() => acquireLocalLease(foreign, { token: 'new', now: Date.now() }), (error) => error.code === 'PROFILE_IN_USE')
    const afterDay = Date.now() + 25 * 60 * 60 * 1000
    const taken = acquireLocalLease(foreign, { token: 'new', now: afterDay })
    assert.equal(readLease(foreign).token, 'new')
    releaseLocalLease(taken)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt lock is only trusted briefly and cannot delete another owner', () => {
  const dir = temp()
  try {
    const path = leasePathFor(join(dir, 'corrupt'))
    writeFileSync(path, 'not-json')
    assert.equal(readLease(path), undefined)
    assert.throws(() => acquireLocalLease(path, { now: Date.now() }), (error) => error.code === 'PROFILE_IN_USE')
    const future = Date.now() + 20_000
    const lease = acquireLocalLease(path, { token: 'ours', now: future })
    writeFileSync(path, JSON.stringify({ pid: 1, host: 'x', startedAt: 0, token: 'theirs' }))
    assert.equal(releaseLocalLease(lease), false)
    assert.equal(readLease(path).token, 'theirs')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Local profile lease.
 *
 * Chrome has its own SingletonLock, but its failure mode is a generic startup
 * error after the browser already tried to open the profile. This lease gives a
 * clear "profile is already in use" message before spawning, and is released
 * on normal stop, unexpected browser exit, and failed startup.
 *
 * The lock is metadata only (pid, host, timestamp, random token); no cookies or
 * page data are written. A stale lock from a dead local process is reclaimed.
 * A lock held by another host is respected for 24 hours because we cannot
 * safely probe that process.
 *
 * @module dsh-webpilot/lease
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Locks currently held by this Node process, keyed by absolute lock path. */
const active = new Map()

/** How long a lock owned by another hostname is trusted without probing. */
const FOREIGN_STALE_MS = 24 * 60 * 60 * 1000

/** Lock path sits beside the profile directory, never inside Chrome's profile. */
export function leasePathFor(profileDir) {
  return `${profileDir}.lock`
}

/** Parse a lock file, returning undefined for missing/corrupt content. */
export function readLease(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/** Whether a pid on this host still exists. EPERM still means it exists. */
export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Acquire the profile lease.
 *
 * @param path - lock path (usually `leasePathFor(profileDir)`).
 * @param options - testability overrides for pid/host/time/token.
 * @returns `{ path, token, record }` to hand to {@link releaseLocalLease}.
 */
export function acquireLocalLease(path, {
  pid = process.pid,
  host = hostname(),
  now = Date.now(),
  token = randomBytes(8).toString('hex'),
} = {}) {
  if (active.has(path)) {
    const error = new Error(`profile is already in use by this process (lock ${path})`)
    error.code = 'PROFILE_IN_USE'
    throw error
  }
  mkdirSync(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = openSync(path, 'wx', 0o600)
      const record = { pid, host, startedAt: now, token }
      writeFileSync(fd, `${JSON.stringify(record)}\n`)
      closeSync(fd)
      active.set(path, token)
      return { path, token, record }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const existing = readLease(path)
      let stale = true
      if (existing !== undefined) {
        const sameHost = existing.host === host
        if (sameHost) {
          stale = !processIsAlive(Number(existing.pid))
          // A live pid on this host means a real browser is using the profile
          // (including this same process holding a lease through another module
          // instance). Never silently take it over.
          if (Number(existing.pid) === pid) stale = false
        } else {
          try {
            stale = now - statSync(path).mtimeMs > FOREIGN_STALE_MS
          } catch {
            stale = true
          }
        }
      } else {
        // A corrupt/empty lock: only trust it briefly so a concurrent writer
        // that has not finished writing cannot be mistaken for garbage.
        try {
          stale = now - statSync(path).mtimeMs > 10_000
        } catch {
          stale = true
        }
      }
      if (!stale) {
        const error = new Error(
          `profile is already in use by pid ${existing?.pid ?? 'unknown'} on ${existing?.host ?? 'this host'} (lock ${path})`,
        )
        error.code = 'PROFILE_IN_USE'
        error.lock = existing
        throw error
      }
      try {
        unlinkSync(path)
      } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError
      }
    }
  }
  const error = new Error(`could not acquire profile lease at ${path}`)
  error.code = 'PROFILE_IN_USE'
  throw error
}

/**
 * Release this process's lease. Safe to call twice, or after a crash left a
 * different token in the file (it will not delete another owner's lock).
 */
export function releaseLocalLease(lease) {
  if (lease === undefined || lease === null) return false
  if (active.get(lease.path) === lease.token) active.delete(lease.path)
  try {
    if (!existsSync(lease.path)) return false
    const existing = readLease(lease.path)
    if (existing?.token !== lease.token) return false
    unlinkSync(lease.path)
    return true
  } catch {
    return false
  }
}

/** Whether this process still holds a lease for the given path (tests/diagnostics). */
export function holdsLocalLease(path) {
  return active.has(path)
}

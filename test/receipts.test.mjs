/**
 * Action receipts that live outside the page: a download the browser reports, a
 * tab the page opened by itself, and the "accept this dialog" arming window.
 * These are pure bookkeeping — the live behaviour is in
 * `e2e/backend-smoke.mjs` (dialogs / downloads / tabs section).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { BrowserManager } from '../lib/browser.js'

/** A manager with no browser behind it: these tests only touch its bookkeeping. */
function bareManager() {
  return new BrowserManager({ config: {}, logger: {}, onFx: () => {}, onEvent: () => {} })
}

test('armDialogAccept only arms an explicit boolean true', () => {
  const manager = bareManager()
  manager.armDialogAccept('a', { acceptDialog: true, dialogText: 'webpilot' })
  assert.equal(manager.dialogAccept.get('a').promptText, 'webpilot')
  assert.ok(manager.dialogAccept.get('a').until > Date.now())

  manager.armDialogAccept('b', { acceptDialog: 'yes' })
  assert.equal(manager.dialogAccept.has('b'), false)
  manager.armDialogAccept('c', {})
  assert.equal(manager.dialogAccept.has('c'), false)
})

test('a download and a new tab are reported to their session exactly once', () => {
  const manager = bareManager()
  manager.sessions.set('a', { id: 'a', targetId: 'TAB-A' })
  manager.downloads.push({
    guid: 'g1',
    filename: 'probe.txt',
    dir: '/tmp',
    state: 'completed',
    path: '/tmp/probe.txt',
    at: Date.now(),
    sessionId: 'a',
    reported: false,
  })
  manager.openTabs.set('POPUP', { targetId: 'POPUP', openerId: 'TAB-A', url: 'u', title: 't', at: Date.now(), reported: false })

  const first = manager.takeActionExtras('a', Date.now() - 1_000)
  assert.deepEqual(first.downloads.map((entry) => entry.path), ['/tmp/probe.txt'])
  assert.deepEqual(first.newTabs.map((entry) => entry.targetId), ['POPUP'])

  const second = manager.takeActionExtras('a', Date.now() - 1_000)
  assert.equal(second.downloads.length, 0)
  assert.equal(second.newTabs.length, 0)
})

test('another session\'s download and another opener\'s tab are not reported', () => {
  const manager = bareManager()
  manager.sessions.set('a', { id: 'a', targetId: 'TAB-A' })
  manager.downloads.push({ guid: 'g2', filename: 'b.txt', dir: '/tmp', state: 'started', at: Date.now(), sessionId: 'b', reported: false })
  manager.openTabs.set('OTHER', { targetId: 'OTHER', openerId: 'TAB-B', url: 'u', title: 't', at: Date.now(), reported: false })

  const extras = manager.takeActionExtras('a', Date.now() - 1_000)
  assert.equal(extras.downloads.length, 0)
  assert.equal(extras.newTabs.length, 0)
})

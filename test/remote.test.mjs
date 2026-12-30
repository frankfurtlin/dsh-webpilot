/**
 * Pure host helpers for the remote browser runtime: config normalization,
 * remote shell quoting, and the shared Chromium argv builder.
 *
 * No SSH or Chrome is touched here; the live path is `e2e/remote-smoke.mjs`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { BrowserManager } from '../lib/browser.js'
import { normalizeRemoteConfig, shellQuote } from '../lib/remote.js'

function managerWith(config) {
  return new BrowserManager({
    config,
    logger: {},
    onFx: () => {},
    onEvent: () => {},
  })
}

test('remote config is disabled by null/undefined/false and accepts enabled:false', () => {
  assert.equal(normalizeRemoteConfig(undefined), undefined)
  assert.equal(normalizeRemoteConfig(null), undefined)
  assert.equal(normalizeRemoteConfig(false), undefined)
  assert.equal(normalizeRemoteConfig({ enabled: false, host: 'x' }), undefined)
})

test('remote config fills defaults and derives host paths and the ssh target', () => {
  const target = normalizeRemoteConfig({ host: '10.1.12.12', port: 2222 })
  assert.equal(target.host, '10.1.12.12')
  assert.equal(target.user, 'root')
  assert.equal(target.port, 2222)
  assert.equal(target.cdpPort, 9222)
  assert.equal(target.baseDir, '/srv/webpilot-remote')
  assert.equal(target.profileHostDir, '/srv/webpilot-remote/profile')
  assert.equal(target.downloadsHostDir, '/srv/webpilot-remote/downloads')
  assert.equal(target.uploadsHostDir, '/srv/webpilot-remote/uploads')
  assert.equal(target.logsHostDir, '/srv/webpilot-remote/logs')
  assert.equal(target.target, 'root@10.1.12.12')
  assert.equal(target.image, 'webpilot-remote:bookworm')
  assert.equal(target.container, 'webpilot-remote')
})

test('remote config rejects missing or unsafe core fields', () => {
  assert.throws(() => normalizeRemoteConfig({}), /remote\.host/)
  assert.throws(() => normalizeRemoteConfig({ host: 'a b' }), /must not contain whitespace/)
  assert.throws(() => normalizeRemoteConfig({ host: 'a', port: 70000 }), /remote\.port/)
  assert.throws(() => normalizeRemoteConfig({ host: 'a', baseDir: 'relative/path' }), /absolute/)
  assert.throws(() => normalizeRemoteConfig({ host: 'a', container: 'bad/name' }), /container name/)
  assert.throws(() => normalizeRemoteConfig({ host: 'a', memory: 'lots' }), /remote\.memory/)
})

test('shellQuote leaves safe words alone and quotes spaces and single quotes', () => {
  assert.equal(shellQuote('--headless=new'), '--headless=new')
  assert.equal(shellQuote('/srv/webpilot-remote/profile'), '/srv/webpilot-remote/profile')
  assert.equal(shellQuote('/tmp/hello world.txt'), "'/tmp/hello world.txt'")
  assert.equal(shellQuote("it's"), "'it'\\''s'")
})

test('remote argv uses the container profile/CDP and keeps browser-visible settings', () => {
  const manager = managerWith({
    remote: { host: '10.1.12.12' },
    languages: 'zh-CN,zh,en',
    windowSize: '1440x900',
    extraArgs: ['--enable-unsafe-swiftshader', '--proxy-server=http://127.0.0.1:7891'],
  })
  manager.userAgent = 'Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36'
  const args = manager.buildChromeArgs({
    mode: 'headless',
    profileDir: '/profile',
    port: 9222,
    remote: true,
  })
  assert.ok(args.includes('--user-data-dir=/profile'))
  assert.ok(args.includes('--remote-debugging-port=9222'))
  assert.ok(args.includes('--headless=new'))
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'))
  assert.ok(!args.some((arg) => arg.startsWith('--remote-allow-origins')), 'no wildcard Origin allowlist')
  assert.ok(args.includes('--disable-component-update'))
  assert.ok(args.includes('--no-sandbox'))
  assert.ok(args.includes('--user-agent=Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36'))
  assert.ok(args.includes('--lang=zh-CN'))
  assert.ok(args.includes('--accept-lang=zh-CN,zh,en'))
  assert.ok(args.includes('--enable-unsafe-swiftshader'))
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:7891'))
  assert.equal(args.at(-1), 'about:blank')
})

test('local argv is unchanged: no remote debugging address or forced container path', () => {
  const manager = managerWith({ languages: 'zh-CN' })
  manager.userAgent = 'UA'
  const args = manager.buildChromeArgs({ mode: 'headless', profileDir: '/tmp/p', port: 1234 })
  assert.ok(args.includes('--user-data-dir=/tmp/p'))
  assert.ok(args.includes('--remote-debugging-port=1234'))
  assert.ok(args.includes('--headless=new'))
  assert.equal(args.includes('--remote-debugging-address=127.0.0.1'), false)
  assert.ok(!args.some((arg) => arg.startsWith('--remote-allow-origins')), 'no wildcard Origin allowlist')
  assert.equal(args.includes('--disable-component-update'), false)
})

test('status reports the remote target and host profile without starting anything', async () => {
  const manager = managerWith({ remote: { host: '10.1.12.12', port: 2222 } })
  const status = await manager.status()
  assert.equal(status.running, false)
  assert.equal(status.profileDir, '/srv/webpilot-remote/profile')
  assert.equal(status.remote.host, '10.1.12.12')
  assert.equal(status.remote.active, false)
  assert.equal(status.remote.logsDir, '/srv/webpilot-remote/logs')
  assert.equal(manager.profileLocation(), '/srv/webpilot-remote/profile')
  // The local profile path is still the fallback for downloads/defaults.
  assert.match(manager.profileDir(), /webpilot\/profile$/)
})

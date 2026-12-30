#!/usr/bin/env node
/**
 * Remote runtime end-to-end smoke.
 *
 * Exercises the full `BrowserManager` remote path: SSH ControlMaster tunnel,
 * one Chromium container, CDP commands, upload staging, download fetch,
 * profile persistence across a restart, and teardown. Nothing runs locally
 * except this Node process; no local Chrome is launched.
 *
 * Required environment:
 *   WEBPILOT_REMOTE_HOST=10.1.12.12
 * Optional:
 *   WEBPILOT_REMOTE_PORT=2222
 *   WEBPILOT_REMOTE_USER=root
 *   WEBPILOT_REMOTE_BASE=/srv/webpilot-remote-e2e
 *   WEBPILOT_REMOTE_CONTAINER=webpilot-remote-e2e
 *   WEBPILOT_REMOTE_CDP_PORT=9322
 *   WEBPILOT_REMOTE_IMAGE=webpilot-remote:bookworm
 *   WEBPILOT_REMOTE_PROXY=http://127.0.0.1:7891
 *
 * Run: WEBPILOT_REMOTE_HOST=... TZ=Asia/Shanghai node e2e/remote-smoke.mjs
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager, sleep } from '../lib/browser.js'

const SESSION = 'remote-smoke'
const host = String(process.env.WEBPILOT_REMOTE_HOST ?? '').trim()
if (host === '') {
  console.error('WEBPILOT_REMOTE_HOST is required (the SSH host or IP of the remote runtime)')
  process.exit(2)
}
const remote = {
  host,
  port: Number(process.env.WEBPILOT_REMOTE_PORT ?? 2222),
  user: process.env.WEBPILOT_REMOTE_USER ?? 'root',
  baseDir: process.env.WEBPILOT_REMOTE_BASE ?? '/srv/webpilot-remote-e2e',
  container: process.env.WEBPILOT_REMOTE_CONTAINER ?? 'webpilot-remote-e2e',
  image: process.env.WEBPILOT_REMOTE_IMAGE ?? 'webpilot-remote:bookworm',
  cdpPort: Number(process.env.WEBPILOT_REMOTE_CDP_PORT ?? 9322),
  memory: process.env.WEBPILOT_REMOTE_MEMORY ?? '2300m',
  cpus: process.env.WEBPILOT_REMOTE_CPUS ?? '1.5',
}
const proxy = process.env.WEBPILOT_REMOTE_PROXY ?? 'http://127.0.0.1:7891'

let passed = 0
let failed = 0
function check(label, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const logger = {
  info: (message) => process.env.WEBPILOT_SMOKE_DEBUG === '1' && console.log(`[remote] ${message}`),
  debug: (message) => process.env.WEBPILOT_SMOKE_DEBUG === '1' && console.log(`[remote] ${message}`),
  warn: (message) => console.error(`[remote warn] ${message}`),
  error: (message) => console.error(`[remote error] ${message}`),
}

function dataUrl(html) {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

async function waitFor(condition, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return true
    await sleep(intervalMs)
  }
  return false
}

function directSsh(command) {
  return spawnSync(
    'ssh',
    [
      '-p', String(remote.port),
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      `${remote.user}@${remote.host}`,
      command,
    ],
    { encoding: 'utf8', timeout: 20_000 },
  )
}

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'webpilot-remote-smoke-'))
  const profileDir = join(work, 'local-profile')
  const downloadsDir = join(work, 'downloads')
  const manager = new BrowserManager({
    config: {
      remote,
      mode: 'headless',
      profileDir,
      downloadsDir,
      uploadRoots: [work],
      windowSize: '1280x800',
      viewport: '1280x800',
      languages: 'zh-CN,zh,en',
      timezone: 'Asia/Shanghai',
      extraArgs: ['--enable-unsafe-swiftshader', `--proxy-server=${proxy}`],
      idleShutdownMinutes: 0,
      maxTabs: 4,
      snapshotMaxChars: 2000,
      maxElements: 40,
      effects: false,
    },
    logger,
    onFx: () => {},
    onEvent: () => {},
  })

  try {
    console.log(`remote-smoke: ${remote.user}@${remote.host}:${remote.port} base=${remote.baseDir} cdp=${remote.cdpPort}`)

    const initial = await manager.status()
    check('no browser before first use', initial.running === false)
    check('status exposes the remote target', initial.remote?.host === remote.host && initial.remote?.active === false, JSON.stringify(initial.remote))
    check('profileDir reports the remote host path', initial.profileDir === `${remote.baseDir}/profile`, initial.profileDir)
    check('remote logs directory is reported', initial.remote?.logsDir === `${remote.baseDir}/logs`, JSON.stringify(initial.remote))

    const prep = directSsh(
      `mkdir -p ${remote.baseDir}/profile/component_crx_cache ${remote.baseDir}/profile/SODA ${remote.baseDir}/profile/TranslateKit ${remote.baseDir}/profile/Default && touch ${remote.baseDir}/profile/component_crx_cache/old-marker ${remote.baseDir}/profile/SODA/old-marker ${remote.baseDir}/profile/TranslateKit/old-marker ${remote.baseDir}/profile/Default/keep-marker`,
    )
    check('remote test profile was seeded', prep.status === 0, prep.stderr.trim())

    await manager.ensureSession(SESSION, { label: 'remote-smoke' })
    const status = await manager.status(SESSION)
    check('remote browser is running', status.running === true)
    check('remote status is active', status.remote?.active === true, JSON.stringify(status.remote))
    const pruneProbe = directSsh(
      `for d in component_crx_cache SODA TranslateKit; do test -e ${remote.baseDir}/profile/$d/old-marker && echo "$d-left"; done; test -e ${remote.baseDir}/profile/Default/keep-marker && echo keep-ok || true`,
    )
    check(
      'prunable remote caches were removed on start, login files were kept',
      !/(crx_cache|SODA|TranslateKit)-left/.test(pruneProbe.stdout) && pruneProbe.stdout.includes('keep-ok'),
      pruneProbe.stdout.trim() || pruneProbe.stderr.trim(),
    )
    check('remote mode is headless', status.mode === 'headless', String(status.mode))
    check('remote executable names the target', String(status.executable).includes(remote.host), String(status.executable))
    check('local profile directory was not created', existsSync(profileDir) === false, profileDir)
    check('clean UA is advertised', /Chrome\/\d+\.0\.0\.0/.test(String(status.userAgent)) && !/HeadlessChrome/i.test(String(status.userAgent)), String(status.userAgent))
    check('downloadsDir is the local directory', status.downloadsDir === downloadsDir, String(status.downloadsDir))

    const uploadName = 'probe upload 测试.txt'
    const uploadContent = 'webpilot remote upload probe\n'
    const uploadPath = join(work, uploadName)
    await writeFile(uploadPath, uploadContent, 'utf8')
    const downloadName = 'remote-probe.txt'
    const downloadContent = 'hello from remote chromium\n'
    const downloadBase64 = Buffer.from(downloadContent).toString('base64')
    const html = `<!doctype html><meta charset="utf-8"><body style="font:20px sans-serif">
      <h1 id="title">remote smoke</h1>
      <input id="q" type="text">
      <button id="go" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('q').value">go</button>
      <div id="out"></div>
      <input id="file" type="file">
      <a id="dl" download="${downloadName}" href="data:text/plain;base64,${downloadBase64}">download</a>
    </body>`

    await manager.navigate(SESSION, dataUrl(html))
    check('data URL page loaded', (await manager.evaluate(SESSION, "document.getElementById('title').textContent")) === 'remote smoke')
    const language = await manager.evaluate(SESSION, 'navigator.language')
    const timezone = await manager.evaluate(SESSION, 'Intl.DateTimeFormat().resolvedOptions().timeZone')
    check('remote page language is zh-CN', String(language).toLowerCase().startsWith('zh'), String(language))
    check('remote page timezone is Asia/Shanghai', timezone === 'Asia/Shanghai', String(timezone))

    const snap = await manager.snapshot(SESSION, { maxChars: 200, maxElements: 40 })
    const q = snap.elements.find((element) => element.tag === 'input' && element.type === 'text')
    const go = snap.elements.find((element) => element.tag === 'button' && /go/i.test(element.label ?? ''))
    check('snapshot finds the input and button', q !== undefined && go !== undefined, JSON.stringify(snap.elements.map((element) => [element.tag, element.label])))
    if (q !== undefined) {
      await manager.type(SESSION, q.index, 'hello 世界', { replace: true })
    }
    if (go !== undefined) {
      await manager.click(SESSION, go.index)
      await sleep(150)
    } else {
      await manager.clickSelector(SESSION, '#go')
    }
    const out = await manager.evaluate(SESSION, "document.getElementById('out').textContent")
    check('input typing and click reach the page', out === 'clicked:hello 世界', String(out))

    const uploaded = await manager.upload(SESSION, {}, [uploadPath])
    check('upload selected the file input', uploaded.mode === 'input', JSON.stringify(uploaded))
    check('upload result keeps the local path', uploaded.files?.[0] === uploadPath, JSON.stringify(uploaded.files))
    const remoteFile = JSON.parse(
      await manager.evaluate(
        SESSION,
        "(async () => { const f = document.getElementById('file').files[0]; return JSON.stringify({ name: f?.name ?? null, size: f?.size ?? null, text: f ? await f.text() : null }); })()",
      ),
    )
    check('remote page received the uploaded file', remoteFile.text === uploadContent, JSON.stringify(remoteFile))
    check(
      'upload kept the original file name and size',
      remoteFile.name === uploadName && remoteFile.size === Buffer.byteLength(uploadContent),
      JSON.stringify(remoteFile),
    )

    await manager.clickSelector(SESSION, '#dl')
    const downloaded = await waitFor(async () => {
      const entry = manager.downloads.find((item) => item.filename === downloadName)
      if (entry === undefined) return false
      return entry.state === 'completed' && typeof entry.path === 'string' && existsSync(entry.path)
    }, 15_000)
    const dlEntry = manager.downloads.find((item) => item.filename === downloadName)
    check('download landed locally', downloaded, JSON.stringify(dlEntry))
    if (dlEntry !== undefined && typeof dlEntry.path === 'string') {
      const bytes = await readFile(dlEntry.path)
      check('downloaded bytes match', bytes.toString('utf8') === downloadContent, `${bytes.length} bytes`)
      check('download path is inside the local downloads dir', dlEntry.path.startsWith(downloadsDir), dlEntry.path)
      check('remote download source was used', typeof dlEntry.remoteSource === 'string' && dlEntry.remoteSource.startsWith(`${remote.baseDir}/downloads/`), String(dlEntry.remoteSource))
    }

    const shot = await manager.screenshot(SESSION, { format: 'jpeg' })
    check('screenshot comes back from the remote browser', shot.data.length > 1000 && shot.mediaType === 'image/jpeg', `${shot.data.length} bytes`)

    await manager.navigate(SESSION, 'https://frankfurtlin.top/')
    const publicTitle = await manager.evaluate(SESSION, 'document.title')
    check('remote browser reaches a public site', typeof publicTitle === 'string' && publicTitle.includes('FRANKFURTLIN'), String(publicTitle))
    await manager.evaluate(
      SESSION,
      "(() => { document.cookie='webpilot_remote_smoke=1; max-age=86400; path=/'; localStorage.setItem('webpilot_remote_smoke','1'); return 'ok'; })()",
    )

    await manager.restart()
    check('restart leaves no local profile', existsSync(profileDir) === false, profileDir)
    await manager.ensureSession(SESSION, { url: 'https://frankfurtlin.top/' })
    await sleep(500)
    const persisted = JSON.parse(
      await manager.evaluate(
        SESSION,
        "JSON.stringify({cookie: document.cookie.includes('webpilot_remote_smoke=1'), local: localStorage.getItem('webpilot_remote_smoke')})",
      ),
    )
    check('cookie survived the remote browser restart', persisted.cookie === true, JSON.stringify(persisted))
    check('localStorage survived the remote browser restart', persisted.local === '1', JSON.stringify(persisted))

    const beforeStop = await manager.status(SESSION)
    check('browser restarted on the remote target', beforeStop.running === true && beforeStop.remote?.active === true)

    await manager.stop({ keepProfile: false })
    const stopped = await manager.status()
    check('stop reports no running browser', stopped.running === false && stopped.remote?.active === false)
    const after = directSsh(`docker ps -a --filter name=^/${remote.container}$ --format '{{.Names}}'; test -d ${remote.baseDir}/profile && echo profile-still-there || true`)
    check('remote container is gone after stop', !after.stdout.includes(remote.container), after.stdout.trim() || after.stderr.trim())
    check('remote test profile was purged', !after.stdout.includes('profile-still-there'), after.stdout.trim())
    check('local profile directory was never created', existsSync(profileDir) === false, profileDir)

    const logProbe = directSsh(
      `cat ${remote.baseDir}/logs/remote-browser.log 2>/dev/null; echo '---last-chrome-size---'; wc -c < ${remote.baseDir}/logs/last-chrome.log 2>/dev/null || true`,
    )
    check(
      'remote lifecycle log records start and browser-close stop',
      / start container=/.test(logProbe.stdout) && / stop reason=browser-close/.test(logProbe.stdout),
      logProbe.stdout.trim().slice(-400) || logProbe.stderr.trim(),
    )
    const lastChromeSize = /---last-chrome-size---\s*(\d+)/.exec(logProbe.stdout)
    check('last Chrome log survived the stop', lastChromeSize !== null && Number(lastChromeSize[1]) > 0, logProbe.stdout.trim().slice(-200))
  } finally {
    await manager.stop({ keepProfile: false }).catch((error) => {
      console.error(`[remote] cleanup failed: ${error.message}`)
    })
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }

  console.log(`\nremote-smoke: ${passed} passed, ${failed} failed`)
  process.exitCode = failed === 0 ? 0 : 1
}

await main()

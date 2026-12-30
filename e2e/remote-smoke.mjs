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
import { defineTools } from '../lib/tools.js'
import { HumanBroker } from '../lib/human.js'

const SESSION = 'remote-smoke'
const ATTACH_SESSION = 'remote-attach-smoke'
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

/** PNG IHDR width/height from a screenshot buffer. */
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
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
    const lockProbe = directSsh(`test -d ${remote.baseDir}/browser.lock && cat ${remote.baseDir}/browser.lock/owner || true`)
    check('remote profile lease is held while the browser runs', /^[0-9a-f]{24}$/.test(lockProbe.stdout.trim()), lockProbe.stdout.trim() || lockProbe.stderr.trim())
    const contender = new BrowserManager({
      config: {
        remote,
        mode: 'headless',
        profileDir,
        downloadsDir,
        windowSize: '1280x800',
        viewport: '1280x800',
        idleShutdownMinutes: 0,
        effects: false,
        profileLock: true,
      },
      logger,
      onFx: () => {},
      onEvent: () => {},
    })
    let contenderError
    try {
      await contender.ensureBrowser()
    } catch (error) {
      contenderError = error
    }
    check('a second DSH using the same remote profile is refused', /already in use/.test(String(contenderError?.message)), String(contenderError?.message))
    check('the refused contender leaves the original browser running', (await manager.status()).running === true)
    await contender.stop({ keepProfile: true }).catch(() => {})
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
      <button id="count" onclick="window.__smokeClicks=(window.__smokeClicks||0)+1;document.getElementById('countOut').textContent=String(window.__smokeClicks)">count</button>
      <div id="countOut">0</div>
      <input id="file" type="file">
      <a id="dl" download="${downloadName}" href="data:text/plain;base64,${downloadBase64}">download</a>
      <script>console.error('webpilot console smoke token=super-secret-value')</script>
    </body>`

    const navResult = await manager.navigate(SESSION, dataUrl(html))
    check(
      'navigate returns a compact readiness receipt instead of full status',
      typeof navResult.url === 'string'
      && navResult.readyState === 'complete'
      && navResult.loading === false
      && navResult.incomplete === false
      && typeof navResult.elapsedMs === 'number'
      && navResult.userAgent === undefined
      && navResult.profileDir === undefined,
      JSON.stringify(navResult),
    )
    check('data URL page loaded', (await manager.evaluate(SESSION, "document.getElementById('title').textContent")) === 'remote smoke')
    const initialDiagnostics = await manager.diagnostics(SESSION, { kind: 'all', limit: 50 })
    check(
      'diagnostics captures console text with its marker',
      initialDiagnostics.console?.entries?.some((entry) => entry.text.includes('webpilot console smoke')),
      JSON.stringify(initialDiagnostics.console?.entries?.slice(-3)),
    )
    check(
      'diagnostics redacts credential-looking console text by default',
      !JSON.stringify(initialDiagnostics).includes('super-secret-value')
      && /token=\[redacted\]/.test(JSON.stringify(initialDiagnostics.console?.entries)),
      JSON.stringify(initialDiagnostics.console?.entries?.slice(-1)),
    )
    check('diagnostics reports lightweight performance metrics', initialDiagnostics.perf?.available === true, JSON.stringify(initialDiagnostics.perf))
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

    const defaultLink = snap.elements.find((element) => element.label === 'download')
    check('snapshot omits link hrefs by default', defaultLink !== undefined && defaultLink.href === undefined, JSON.stringify(defaultLink))
    const linkedSnap = await manager.snapshot(SESSION, { maxChars: 1000, maxElements: 40, includeLinks: true })
    const linked = linkedSnap.elements.find((element) => element.label === 'download')
    check(
      'snapshot includeLinks exposes the absolute href',
      typeof linked?.href === 'string' && linked.href.startsWith('data:text/plain'),
      JSON.stringify(linked),
    )

    const human = new HumanBroker({ onEvent: () => {} })
    let panelConnections = 1
    const makeToolSet = (overrides = {}) => {
      const list = defineTools({
        manager,
        human,
        hub: { pushState: async () => {}, sync: async () => {} },
        config: {
          actionReceipts: 'compact',
          actionReceiptMaxChars: 500,
          actionReceiptMaxElements: 10,
          snapshotMaxChars: 2000,
          maxElements: 40,
          waitDefaultTimeoutMs: 1500,
          evalPolicy: 'ask',
          evalApprovalGraceMs: 0,
          evalApprovalTimeoutSeconds: 5,
          ...overrides,
        },
        getAttachments: () => undefined,
        logger,
        getPanelState: () => ({ available: true, connections: panelConnections, watching: panelConnections }),
      })
      return new Map(list.map((tool) => [tool.name, tool]))
    }
    const tools = makeToolSet()
    const countButton = snap.elements.find((element) => element.label === 'count')
    check('fixture exposes the counter button', countButton !== undefined, JSON.stringify(snap.elements.map((element) => element.label)))
    const counterClick = await tools.get('webpilot_click').execute({ index: countButton.index }, { agent: { id: SESSION } })
    check(
      'tool click receipt carries compact page state',
      counterClick.state !== undefined && counterClick.state.url === linkedSnap.url,
      JSON.stringify(counterClick.state),
    )
    check('the tool click reached the page', (await manager.evaluate(SESSION, "document.getElementById('countOut').textContent")) === '1')

    const batch = await tools.get('webpilot_batch').execute({
      steps: [
        { tool: 'type', args: { index: q.index, text: 'batch', replace: true } },
        { tool: 'click', args: { index: go.index } },
        { tool: 'wait', args: { text: 'clicked:batch', timeoutMs: 2000 } },
      ],
    }, { agent: { id: SESSION } })
    check('batch runs type, click and wait in one call', batch.ok === true && batch.ran === 3, JSON.stringify(batch.results.map((entry) => entry.ok)))
    check('batch actions reach the page', (await manager.evaluate(SESSION, "document.getElementById('out').textContent")) === 'clicked:batch')

    panelConnections = 0
    const evalStarted = Date.now()
    let evalError
    try {
      await tools.get('webpilot_eval').execute({ expression: '1 + 1' }, { agent: { id: SESSION } })
    } catch (error) {
      evalError = error
    }
    check(
      'eval fails fast when no panel is connected for the session',
      evalError !== undefined && /没有打开本会话/.test(evalError.message) && Date.now() - evalStarted < 1000,
      String(evalError?.message),
    )
    panelConnections = 1

    const baseline = await manager.snapshot(SESSION, { maxChars: 1000, maxElements: 40 })
    await manager.evaluate(
      SESSION,
      "(() => { document.getElementById('out').textContent='diff text'; const fresh=document.createElement('button'); fresh.id='fresh'; fresh.textContent='Fresh Button'; document.body.append(fresh); document.getElementById('go').remove(); return 'ok'; })()",
    )
    const diffSnap = await manager.snapshot(SESSION, { diff: true, maxChars: 1000, maxElements: 40 })
    check(
      'diff snapshot reports added and removed refs',
      diffSnap.diff?.elements.added.some((element) => element.label === 'Fresh Button') === true
      && diffSnap.diff?.elements.removed.some((element) => element.label === 'go') === true,
      JSON.stringify(diffSnap.diff?.elements),
    )
    check('diff snapshot carries text changes', diffSnap.diff?.text.changed === true, JSON.stringify(diffSnap.diff?.text))
    check('diff snapshot omits the full inventory', diffSnap.elements === undefined && baseline.elements.length > 0)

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
    const clippedShot = await manager.screenshot(SESSION, { format: 'png', clip: { x: 0, y: 0, width: 200, height: 100 } })
    check(
      'screenshot clip returns the requested dimensions',
      clippedShot.mediaType === 'image/png' && pngSize(clippedShot.data)?.width === 200 && pngSize(clippedShot.data)?.height === 100,
      JSON.stringify(pngSize(clippedShot.data)),
    )
    const scaledShot = await manager.screenshot(SESSION, {
      format: 'png',
      clip: { x: 0, y: 0, width: 200, height: 100 },
      scale: 1.5,
    })
    const scaledSize = pngSize(scaledShot.data)
    check(
      'screenshot scale zooms a clipped region',
      scaledSize?.width === 300 && scaledSize?.height === 150,
      JSON.stringify(scaledSize),
    )
    const cappedShot = await manager.screenshot(SESSION, { format: 'png', maxWidth: 320, maxHeight: 200 })
    const cappedSize = pngSize(cappedShot.data)
    check(
      'screenshot maxWidth/maxHeight caps the output',
      cappedSize !== null && cappedSize.width <= 320 && cappedSize.height <= 200,
      JSON.stringify(cappedSize),
    )
    const webpShot = await manager.screenshot(SESSION, { format: 'webp', quality: 60 })
    check('screenshot supports webp', webpShot.mediaType === 'image/webp' && webpShot.data.length > 100, `${webpShot.data.length} bytes`)

    // ------------------------------------------------------- stale recovery
    await manager.navigate(SESSION, dataUrl(`<!doctype html><body><button id="same" onclick="window.__staleHits=(window.__staleHits||0)+1">Repeated</button></body>`))
    const staleSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const staleRef = staleSnap.elements.find((element) => element.label === 'Repeated')?.index
    await manager.evaluate(
      SESSION,
      "(() => { document.getElementById('same').remove(); const b=document.createElement('button'); b.id='same2'; b.textContent='Repeated'; b.onclick=()=>{window.__staleHits=(window.__staleHits||0)+1}; document.body.append(b); return 'ok'; })()",
    )
    const recoveredClick = await manager.click(SESSION, staleRef)
    check(
      'a stale ref with one role+name match is retried once',
      recoveredClick.resolvedFrom === staleRef && recoveredClick.index !== staleRef,
      JSON.stringify({ staleRef, index: recoveredClick.index, resolvedFrom: recoveredClick.resolvedFrom }),
    )
    check('the recovered click reached the replacement element', (await manager.evaluate(SESSION, 'window.__staleHits')) === 1)

    await manager.navigate(SESSION, dataUrl(`<!doctype html><body>
      <button id="twin1" onclick="window.__twin=(window.__twin||0)+1">Twin</button>
    </body>`))
    const twinSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const twinRef = twinSnap.elements.find((element) => element.label === 'Twin')?.index
    await manager.evaluate(
      SESSION,
      "(() => { document.getElementById('twin1').remove(); for (let i = 0; i < 2; i += 1) { const b=document.createElement('button'); b.textContent='Twin'; document.body.append(b); } return 'ok'; })()",
    )
    const ambiguous = await manager.click(SESSION, twinRef).then(() => undefined, (error) => error)
    check(
      'a stale ref with multiple role+name matches lists candidates instead of guessing',
      ambiguous !== undefined && /候选/.test(ambiguous.message) && /#\d+ <button> "Twin"/.test(ambiguous.message),
      String(ambiguous?.message),
    )

    await manager.navigate(SESSION, dataUrl(`<!doctype html><body><ul>
      <li id="row1">Row 1 <button onclick="window.__rowHits=(window.__rowHits||0)+1">Delete</button></li>
      <li id="row2">Row 2 <button onclick="window.__rowHits=(window.__rowHits||0)+1">Delete</button></li>
    </ul></body>`))
    const rowsSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const deleteRef = rowsSnap.elements.filter((element) => element.label === 'Delete')[1]?.index
    await manager.evaluate(SESSION, "document.getElementById('row2').remove()")
    const rowMiss = await manager.click(SESSION, deleteRef).then(() => undefined, (error) => error)
    check(
      'a stale row-button ref is refused when only a same-label neighbour remains',
      rowMiss !== undefined && /stale ref/.test(rowMiss.message) && /候选/.test(rowMiss.message),
      String(rowMiss?.message),
    )
    check('the neighbour row was not clicked', (await manager.evaluate(SESSION, 'window.__rowHits ?? 0')) === 0)

    await manager.navigate(SESSION, 'https://frankfurtlin.top/?token=webpilot_secret_smoke')
    const publicTitle = await manager.evaluate(SESSION, 'document.title')
    check('remote browser reaches a public site', typeof publicTitle === 'string' && publicTitle.includes('FRANKFURTLIN'), String(publicTitle))
    const networkDiag = await manager.diagnostics(SESSION, { kind: 'network', limit: 50 })
    check('diagnostics captures network responses', (networkDiag.network?.count ?? 0) > 0, JSON.stringify(networkDiag.network))
    check(
      'diagnostics hides query strings by default',
      !JSON.stringify(networkDiag).includes('webpilot_secret_smoke')
      && networkDiag.network.entries.every((entry) => !entry.url.includes('?')),
      JSON.stringify(networkDiag.network.entries.slice(0, 2)),
    )
    const queryDiag = await manager.diagnostics(SESSION, { kind: 'network', limit: 50, includeQuery: true })
    check(
      'diagnostics masks sensitive query values even when queries are requested',
      !JSON.stringify(queryDiag).includes('webpilot_secret_smoke') && JSON.stringify(queryDiag).includes('[redacted]'),
      JSON.stringify(queryDiag.network.entries.slice(0, 1)),
    )
    await manager.evaluate(
      SESSION,
      "(() => { document.cookie='webpilot_remote_smoke=1; max-age=86400; path=/'; localStorage.setItem('webpilot_remote_smoke','1'); return 'ok'; })()",
    )

    // ----------------------------------------------------------- attach mode
    const attached = new BrowserManager({
      config: {
        attachPort: manager.port,
        mode: 'headless',
        profileLock: false,
        downloadsDir: join(work, 'attached-downloads'),
        idleShutdownMinutes: 0,
        effects: false,
      },
      logger,
      onFx: () => {},
      onEvent: () => {},
    })
    try {
      await attached.ensureSession(ATTACH_SESSION, { label: 'attached-smoke' })
      const attachedStatus = await attached.status(ATTACH_SESSION)
      check(
        'attach mode connects to the existing CDP endpoint without owning it',
        attachedStatus.running === true && attachedStatus.attached === true && attachedStatus.mode === 'attached',
        JSON.stringify({ running: attachedStatus.running, attached: attachedStatus.attached, mode: attachedStatus.mode }),
      )
      check('attached browser can evaluate in its own tab', (await attached.evaluate(ATTACH_SESSION, '2 + 2')) === 4)
      await attached.stop({ keepProfile: true })
      check(
        'stopping an attached manager only detaches',
        (await manager.status()).running === true && (await manager.evaluate(SESSION, '6 * 7')) === 42,
      )
    } finally {
      await attached.stop({ keepProfile: true }).catch(() => {})
    }

    await manager.restart()
    check('restart leaves no local profile', existsSync(profileDir) === false, profileDir)
    await manager.ensureSession(SESSION, { url: 'https://frankfurtlin.top/' })
    await waitFor(async () => {
      try {
        return (await manager.evaluate(SESSION, 'location.protocol')) === 'https:'
      } catch {
        return false
      }
    }, 15_000)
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
    const lockAfter = directSsh(`test -d ${remote.baseDir}/browser.lock && echo lock-left || true`)
    check('remote profile lease is released after stop', !lockAfter.stdout.includes('lock-left'), lockAfter.stdout.trim())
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

#!/usr/bin/env node
/**
 * Host-half end-to-end smoke test.
 *
 * Drives `BrowserManager` directly against a real Chrome over raw CDP — no DSH
 * runtime, no Playwright, no X server. It is the acceptance check for the parts
 * the side panel depends on: a clean UA, nav/read/click/scroll effects emitted
 * in contract order, page-space boxes, screenshots, and a quiet run when
 * `effects:false`. It also pins the ref contract: element numbers survive a
 * re-render, a vanished element reports a stale ref instead of clicking its
 * neighbour, and an ambiguous text click lists candidates instead of guessing.
 *
 * Run:   node e2e/backend-smoke.mjs
 * Exit:  0 = PASS, 1 = FAIL (every failed check is named on stderr).
 *
 * Point it at another Chromium-family binary with `WEBPILOT_CHROME=/path/to/chrome`.
 */

import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager, normalizeAddress, sleep } from '../lib/browser.js'
import { HumanBroker } from '../lib/human.js'
import { defineTools } from '../lib/tools.js'

const CHROME = process.env.WEBPILOT_CHROME ?? (await import('./lib/chrome.mjs')).defaultChrome()
const SESSION = 'backend-smoke'
const LEAD_MS = 120
const DEBUG = process.env.WEBPILOT_SMOKE_DEBUG === '1'

const startedAt = Date.now()
let passed = 0
let failed = 0

/** One named assertion; failures never abort the run, they are counted. */
function check(label, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

/** Quiet logger: warnings and errors only, unless WEBPILOT_SMOKE_DEBUG=1. */
function makeLogger(prefix) {
  return {
    info: (message) => DEBUG && console.log(`[${prefix}] ${message}`),
    debug: (message) => DEBUG && console.log(`[${prefix}] ${message}`),
    warn: (message) => console.error(`[${prefix} warn] ${message}`),
    error: (message) => console.error(`[${prefix} error] ${message}`),
  }
}

/** Collect fx events with timestamps and the Seq position they arrived at. */
function makeFxSink(sink) {
  return (sessionId, payload) => {
    sink.push({ at: Date.now(), sessionId, payload })
  }
}

async function main() {
  console.log('backend-smoke: host half against real Chrome (raw CDP, no DSH)')

  // The address bar's only rule: what does a typed string navigate to? Pure
  // function, so it is checked before any browser starts.
  const addressCases = [
    ['https://a.com/x', 'https://a.com/x'],
    ['http://a.com', 'http://a.com'],
    ['HTTPS://A.COM/P', 'HTTPS://A.COM/P'],
    ['example.com', 'https://example.com'],
    ['example.com/deep/path?q=1', 'https://example.com/deep/path?q=1'],
    ['example.com:8443', 'https://example.com:8443'],
    ['localhost:3000', 'http://localhost:3000'],
    ['127.0.0.1:8080/x', 'http://127.0.0.1:8080/x'],
    ['[::1]:80', 'http://[::1]:80'],
    ['about:blank', 'about:blank'],
    ['', undefined],
    ['   ', undefined],
    ['hello', undefined],
    ['two words.com', undefined],
    ['javascript:alert(1)', undefined],
    ['file:///etc/passwd', undefined],
    ['user@mail.com', undefined],
    [undefined, undefined],
  ]
  for (const [input, expected] of addressCases) {
    const actual = normalizeAddress(input)
    check(`normalizeAddress(${JSON.stringify(input)}) → ${JSON.stringify(expected)}`, actual === expected, JSON.stringify(actual))
  }

  check('chrome binary exists', existsSync(CHROME), CHROME)
  if (!existsSync(CHROME)) throw new Error(`chrome not found: ${CHROME}`)

  const profileDir = await mkdtemp(join(tmpdir(), 'webpilot-smoke-'))
  const fx = []
  const manager = new BrowserManager({
    config: {
      browserPath: CHROME,
      profileDir,
      mode: 'headless',
      windowSize: '1280x800',
      viewport: '1280x800',
      startUrl: 'about:blank',
      snapshotMaxChars: 4000,
      maxElements: 60,
      downloadsDir: join(profileDir, 'downloads'),
      uploadRoots: [tmpdir()],
      idleShutdownMinutes: 0,
      effectLeadMs: LEAD_MS,
      effects: true,
    },
    logger: makeLogger('main'),
    onFx: makeFxSink(fx),
    onEvent: () => {},
  })
  // A panel is watching this session in these effect-timing assertions.
  // Background sessions intentionally skip the visual lead (covered below by
  // the no-watcher path in the unit tests).
  manager.setWatched(SESSION)
  let stopped = false
  try {
    // ---------------------------------------------------------- launch + UA
    const before = await manager.status(SESSION)
    check('no browser before first use', before.running === false)

    const record = await manager.ensureSession(SESSION, { label: 'smoke' })
    check('session tab opened', record !== undefined && manager.session(SESSION) !== undefined)

    const status = await manager.status(SESSION)
    check('chrome process is running', status.running === true)
    check('headless mode was used', status.mode === 'headless', String(status.mode))
    check('status reports where downloads land', typeof status.downloadsDir === 'string' && status.downloadsDir.endsWith('downloads'), String(status.downloadsDir))
    check(
      'reported UA is not HeadlessChrome',
      typeof status.userAgent === 'string' && !/HeadlessChrome/i.test(status.userAgent),
      status.userAgent,
    )
    check(
      'reported UA looks like a clean desktop Chrome',
      /Chrome\/\d+\.0\.0\.0/.test(String(status.userAgent)) && /Safari\/537\.36/.test(String(status.userAgent)),
      String(status.userAgent),
    )
    const liveUa = await manager.evaluate(SESSION, 'navigator.userAgent')
    check('page navigator.userAgent matches the launched UA', liveUa === status.userAgent, String(liveUa))

    // -------------------------------------------------------------- navigate
    const navMark = fx.length
    const navT0 = Date.now()
    await manager.navigate(SESSION, 'https://example.com/')
    const navResolvedAt = Date.now()
    const navElapsed = navResolvedAt - navT0
    const navEvents = fx.slice(navMark).filter((event) => event.payload.kind === 'nav')
    check('navigate emits nav start then nav done', navEvents.length === 2 && navEvents[0].payload.phase === 'start' && navEvents[1].payload.phase === 'done')
    check(
      'nav start is emitted before the load begins',
      navEvents.length > 0 && navEvents[0].at - navT0 < LEAD_MS + 80 && navEvents[0].at < navEvents[1]?.at,
      `start+${navEvents[0]?.at - navT0}ms done+${navEvents[1]?.at - navT0}ms`,
    )
    check('nav events carry url + tool', navEvents.every((event) => event.payload.tool === 'webpilot_navigate' && String(event.payload.url).startsWith('https://example.com')))
    check('navigate waited for the effect lead', navElapsed >= LEAD_MS, `elapsed=${navElapsed}ms`)
    const pageInfo = JSON.parse(await manager.evaluate(SESSION, 'JSON.stringify({ url: location.href, title: document.title })'))
    check('page really loaded example.com', pageInfo.url.startsWith('https://example.com') && /Example Domain/.test(pageInfo.title), JSON.stringify(pageInfo))

    // The reading effect must carry both element and text boxes, and whether an
    // element is on-screen depends on the live page layout. example.com put its
    // only link at y=804 in a 1280x800 viewport (just below the fold), so add a
    // fixed on-screen control for this assertion instead of depending on the
    // external page. The plugin itself never injects anything into a page — this
    // only exists inside the smoke page and is reused by the click test below.
    await manager.evaluate(
      SESSION,
      `(() => {
        const button = document.createElement('button');
        button.id = 'webpilot-smoke-button';
        button.textContent = 'Smoke Click';
        button.style.cssText = 'position:fixed;left:40px;top:80px;z-index:2147483647;padding:8px 16px';
        button.addEventListener('click', () => { window.__webpilotSmokeClicks = (window.__webpilotSmokeClicks ?? 0) + 1 });
        document.body.append(button);
        return 'appended';
      })()`,
    )

    // -------------------------------------------------------------- snapshot
    const readMark = fx.length
    const snapshot = await manager.snapshot(SESSION, { maxChars: 2500 })
    check(
      'snapshot keeps the baseline keys',
      typeof snapshot.title === 'string' && typeof snapshot.url === 'string' && Array.isArray(snapshot.elements) && typeof snapshot.text === 'string',
    )
    check('snapshot returns page text', typeof snapshot.text === 'string' && snapshot.text.trim().length > 50, `chars=${snapshot.text?.length}`)
    check(
      'every interactive element has a page-space box',
      snapshot.elements.length > 0
        && snapshot.elements.every((element) => element.box !== undefined && ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(element.box[key]))),
      `elements=${snapshot.elements.length}`,
    )
    check(
      'snapshot returns visible text blocks',
      Array.isArray(snapshot.blocks)
        && snapshot.blocks.length > 0
        && snapshot.blocks.every((block) => Number.isFinite(block.x) && Number.isFinite(block.y) && block.w >= 12 && block.h >= 8 && block.x + block.w > 0 && block.y + block.h > 0),
      `blocks=${snapshot.blocks?.length}`,
    )
    const readEvent = fx.slice(readMark).find((event) => event.payload.kind === 'read')
    check('snapshot emits one read effect', readEvent !== undefined)
    check(
      'read effect carries title, url and tool',
      readEvent?.payload.tool === 'webpilot_snapshot'
        && typeof readEvent?.payload.title === 'string'
        && String(readEvent?.payload.url).startsWith('https://example.com'),
    )
    const readBoxes = readEvent?.payload.boxes ?? []
    check('read effect boxes include element regions', readBoxes.some((box) => box.kind === 'element' && Number.isFinite(box.x) && Number.isFinite(box.w)))
    check('read effect boxes include text regions', readBoxes.some((box) => box.kind === 'text' && Number.isFinite(box.x) && Number.isFinite(box.w)))
    check('read effect box count is bounded', readBoxes.length > 0 && readBoxes.length <= 80, `boxes=${readBoxes.length}`)

    // ----------------------------------------------------------------- click
    // The same-page button injected above keeps the click assertion independent
    // of the network and of example.com's layout.
    const inventory = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 60 })
    const target = inventory.elements.find((element) => element.label === 'Smoke Click')
    check('injected button appears in the element inventory', target !== undefined, `elements=${inventory.elements.length}`)
    if (target !== undefined) {
      const clickMark = fx.length
      const clickT0 = Date.now()
      const clickResult = await manager.click(SESSION, target.index)
      const clickResolvedAt = Date.now()
      const clickEvent = fx.slice(clickMark).find((event) => event.payload.kind === 'click')
      check('click emits a click effect with tool + coords', clickEvent !== undefined && clickEvent.payload.tool === 'webpilot_click' && Number.isFinite(clickEvent.payload.x) && Number.isFinite(clickEvent.payload.y))
      check(
        'click effect carries the target box and label',
        ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(clickEvent?.payload.box?.[key])) && clickEvent?.payload.label === 'Smoke Click',
        JSON.stringify(clickEvent?.payload),
      )
      check('click effect is emitted before the click settles', clickEvent !== undefined && clickResolvedAt - clickEvent.at >= LEAD_MS - 20, `lead=${clickResolvedAt - (clickEvent?.at ?? clickResolvedAt)}ms`)
      check('click delayed the action by the effect lead', clickResolvedAt - clickT0 >= LEAD_MS, `elapsed=${clickResolvedAt - clickT0}ms`)
      check('page actually received the click', (await manager.evaluate(SESSION, 'window.__webpilotSmokeClicks ?? 0')) === 1)
      check('click result keeps the page-space box', clickResult.box !== undefined && Number.isFinite(clickResult.box.w) && clickResult.box.w > 0)
    }

    // ---------------------------------------------------------------- scroll
    const scrollMark = fx.length
    await manager.scroll(SESSION, 'down', { pixels: 400 })
    const scrollEvent = fx.slice(scrollMark).find((event) => event.payload.kind === 'scroll')
    check(
      'scroll emits a scroll effect with direction and delta',
      scrollEvent?.payload.tool === 'webpilot_scroll' && scrollEvent?.payload.direction === 'down' && scrollEvent?.payload.dy === 400,
      JSON.stringify(scrollEvent?.payload),
    )

    // ------------------------------------------------------------ screenshot
    const shot = await manager.screenshot(SESSION)
    check('screenshot returns real PNG bytes', shot.mediaType === 'image/png' && shot.data.length > 1000 && shot.data[0] === 0x89 && shot.data.toString('ascii', 1, 4) === 'PNG', `bytes=${shot.data.length}`)

    // ------------------------------------------------------------------ idle
    await new Promise((resolve) => setTimeout(resolve, 900))
    const last = fx[fx.length - 1]
    check('last effect after the action settles is idle', last?.payload.kind === 'idle', String(last?.payload.kind))
    check('every effect is scoped to the acting session', fx.every((event) => event.sessionId === SESSION))

    // ---------------------------------------- drag / wait / href / handover
    // Four capabilities that the price-comparison run showed missing: link
    // hrefs in the inventory, a real drag, a conditional wait, and a handover
    // that keeps an expired QR alive and reports whether the login landed.
    // Everything here runs on injected fixtures over about:blank, so no check
    // depends on the network.
    await manager.navigate(SESSION, 'about:blank')

    await manager.evaluate(
      SESSION,
      `(() => {
        const anchor = document.createElement('a');
        anchor.href = 'https://example.com/with-token?xsec_token=abc';
        anchor.textContent = 'Href Probe';
        anchor.style.cssText = 'position:fixed;left:20px;top:20px;z-index:2147483647';
        document.body.append(anchor);
        return 'ok';
      })()`,
    )
    const hrefSnapshot = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 40, includeLinks: true })
    const hrefTarget = hrefSnapshot.elements.find((element) => element.label === 'Href Probe')
    check(
      'snapshot exposes absolute href on links',
      hrefTarget?.href === 'https://example.com/with-token?xsec_token=abc',
      JSON.stringify(hrefTarget),
    )

    // A drag is only credible to a slider CAPTCHA when it is press → several
    // button-held moves → release, so the fixture records exactly that.
    await manager.evaluate(
      SESSION,
      `(() => {
        const zone = document.createElement('div');
        zone.id = 'drag-zone';
        zone.style.cssText = 'position:fixed;left:120px;top:240px;width:240px;height:48px;background:#ccd;z-index:2147483647';
        window.__webpilotDrag = { down: 0, moves: 0, movesHeld: 0, up: 0, lastX: 0 };
        zone.addEventListener('mousedown', (event) => {
          window.__webpilotDrag.down += 1;
          window.__webpilotDrag.lastX = event.clientX;
        });
        zone.addEventListener('mousemove', (event) => {
          window.__webpilotDrag.moves += 1;
          if (event.buttons === 1) window.__webpilotDrag.movesHeld += 1;
        });
        zone.addEventListener('mouseup', (event) => {
          window.__webpilotDrag.up += 1;
          window.__webpilotDrag.lastX = event.clientX;
        });
        document.body.append(zone);
        return 'ok';
      })()`,
    )
    const dragMark = fx.length
    const dragResult = await manager.drag(SESSION, { x: 140, y: 264 }, { x: 336, y: 264 }, { steps: 10, durationMs: 200 })
    const dragState = JSON.parse(await manager.evaluate(SESSION, 'JSON.stringify(window.__webpilotDrag)'))
    const dragEvents = fx.slice(dragMark)
    const dragPressFx = dragEvents.filter((event) => event.payload.kind === 'click')
    const dragTrailFx = dragEvents.filter((event) => event.payload.kind === 'drag')
    check('drag dispatches press and release once', dragState.down === 1 && dragState.up === 1, JSON.stringify(dragState))
    check('drag moves with the button held down', dragState.movesHeld >= 8, JSON.stringify(dragState))
    check('drag ends on the requested coordinate', Math.abs(dragState.lastX - 336) <= 2, String(dragState.lastX))
    check('drag marks the press with one click effect', dragPressFx.length === 1, `${dragPressFx.length}`)
    check(
      'drag emits a trail effect with from/to/duration',
      dragTrailFx.length === 1
        && dragTrailFx[0].payload.from?.x === 140
        && dragTrailFx[0].payload.to?.x === 336
        && Number.isFinite(dragTrailFx[0].payload.durationMs),
      JSON.stringify(dragTrailFx[0]?.payload),
    )
    check('drag returns from/to', dragResult.from.x === 140 && dragResult.to.x === 336 && dragResult.steps === 10)

    // A conditional wait is the whole point: the node shows up 500ms late.
    await manager.evaluate(
      SESSION,
      `(() => {
        window.setTimeout(() => {
          const late = document.createElement('div');
          late.id = 'late-node';
          late.textContent = 'LATE_MARKER';
          late.style.cssText = 'position:fixed;left:20px;top:120px';
          document.body.append(late);
        }, 500);
        return 'armed';
      })()`,
    )
    const lateWait = await manager.waitFor(SESSION, { text: 'LATE_MARKER', timeoutMs: 4000, pollMs: 100 })
    check('wait resolves on text that appears late', lateWait.matched === true && lateWait.element?.label === 'LATE_MARKER', JSON.stringify(lateWait.element))
    check('wait reports the real elapsed time', lateWait.waitedMs >= 400, `${lateWait.waitedMs}ms`)
    const timeoutWait = await manager.waitFor(SESSION, { text: 'NEVER_THERE', timeoutMs: 400, pollMs: 100 })
    check('wait times out with matched:false instead of throwing', timeoutWait.matched === false && timeoutWait.timedOut === true)
    await manager.evaluate(SESSION, "(() => { document.querySelector('#late-node')?.remove(); return 'ok' })()")
    const goneWait = await manager.waitFor(SESSION, { selector: '#late-node', gone: true, timeoutMs: 1000, pollMs: 80 })
    check('wait can wait for something to disappear', goneWait.matched === true)

    // ------------------------------------------- preflight + action assertion
    // The action layer used to return one coordinate and nothing else: a covered
    // button got "clicked" through the overlay, a disabled one was clicked for
    // nothing, and a dead click only showed up on the next snapshot. These
    // checks pin the three behaviours that replace it.
    await manager.navigate(SESSION, 'https://example.com/')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        window.__hits = { yes: 0, no: 0, disabled: 0, covered: 0 };
        const add = (id, text, handler) => {
          const button = document.createElement('button');
          button.id = id;
          button.textContent = text;
          if (handler) button.addEventListener('click', handler);
          document.body.append(button);
          return button;
        };
        add('yes', 'YES_BUTTON', () => {
          window.__hits.yes += 1;
          const note = document.createElement('div');
          note.textContent = 'changed';
          document.body.append(note);
        });
        add('no', 'NO_BUTTON', () => { window.__hits.no += 1; });
        const disabled = add('dis', 'DISABLED_BUTTON', () => { window.__hits.disabled += 1; });
        disabled.disabled = true;
        const covered = add('cov', 'COVERED_BUTTON', () => { window.__hits.covered += 1; });
        covered.style.cssText = 'position:fixed;left:640px;top:420px;width:200px;height:40px';
        const overlay = document.createElement('div');
        overlay.textContent = 'COOKIE BANNER';
        overlay.style.cssText = 'position:fixed;left:620px;top:400px;width:240px;height:80px;z-index:99999;background:rgba(0,0,0,0.08)';
        document.body.append(overlay);
        return 'ok';
      })()`,
    )
    const actionSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 60 })
    const indexOfLabel = (label) => actionSnap.elements.find((element) => element.label === label)?.index

    let coveredError = null
    try {
      await manager.click(SESSION, indexOfLabel('COVERED_BUTTON'))
    } catch (error) {
      coveredError = error.message
    }
    check('click refuses a covered target', /盖住|occluded/.test(coveredError ?? ''), String(coveredError))
    check('the refusal names the blocker', /COOKIE BANNER/.test(coveredError ?? ''), String(coveredError))

    let disabledError = null
    try {
      await manager.click(SESSION, indexOfLabel('DISABLED_BUTTON'))
    } catch (error) {
      disabledError = error.message
    }
    check('click refuses a disabled target', /disabled/.test(disabledError ?? ''), String(disabledError))

    const yesClick = await manager.click(SESSION, indexOfLabel('YES_BUTTON'))
    check('click reports a real DOM change', yesClick.changed === true && yesClick.mutations > 0, JSON.stringify(yesClick))
    const noClick = await manager.click(SESSION, indexOfLabel('NO_BUTTON'))
    check('click reports no change for a no-op handler', noClick.changed === false, JSON.stringify(noClick))
    const hits = JSON.parse(await manager.evaluate(SESSION, 'JSON.stringify(window.__hits)'))
    check('covered and disabled targets never received a click', hits.covered === 0 && hits.disabled === 0, JSON.stringify(hits))
    check('visible targets did receive their click', hits.yes === 1 && hits.no === 1, JSON.stringify(hits))

    await manager.evaluate(
      SESSION,
      `(() => {
        const field = document.createElement('input');
        field.id = 'field';
        field.style.cssText = 'position:fixed;left:20px;top:640px;width:320px;height:28px';
        document.body.append(field);
        return 'ok';
      })()`,
    )
    const fieldSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 60 })
    const fieldIndex = fieldSnap.elements.find((element) => element.tag === 'input')?.index
    const typed = await manager.type(SESSION, fieldIndex, 'hello webpilot')
    check('type reads the field back', typed.value === 'hello webpilot', String(typed.value))
    check('type reports the change', typed.changed === true, JSON.stringify(typed))

    // Annotated screenshot: the numbers on the image must be the same numbers
    // webpilot_click takes, and the composite must stay inside the viewport frame.
    const looked = await manager.look(SESSION, { maxMarks: 10 })
    check('look returns a PNG', looked.data.length > 1000 && looked.data.slice(1, 4).toString('ascii') === 'PNG', String(looked.data.length))
    check('look boxes every element it reports', looked.marks.length > 0 && looked.drawn === looked.marks.length, JSON.stringify({ marks: looked.marks.length, drawn: looked.drawn }))
    check('look marks carry an index and a box', looked.marks.every((mark) => Number.isInteger(mark.index) && mark.box && mark.box.w >= 3 && mark.box.h >= 3), JSON.stringify(looked.marks[0]))
    check('look keeps the screenshot frame', looked.data.readUInt32BE(16) === 1280 && looked.data.readUInt32BE(20) === 800, `${looked.data.readUInt32BE(16)}x${looked.data.readUInt32BE(20)}`)
    check(
      'look does not number an element hidden behind an overlay',
      looked.marks.every((mark) => mark.label !== 'COVERED_BUTTON') && looked.hidden >= 1,
      JSON.stringify({ hidden: looked.hidden, labels: looked.marks.map((mark) => mark.label) }),
    )

    await manager.evaluate(
      SESSION,
      `(() => {
        const link = document.createElement('a');
        link.href = 'https://example.com/?after=click';
        link.textContent = 'NAV_LINK';
        link.style.cssText = 'position:fixed;left:20px;top:700px';
        document.body.append(link);
        return 'ok';
      })()`,
    )
    const navSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 60 })
    const navIndex = navSnap.elements.find((element) => element.label === 'NAV_LINK')?.index
    const navClick = await manager.click(SESSION, navIndex)
    check('click reports a navigation', navClick.navigated === true, JSON.stringify(navClick))

    // ------------------------------------- stable refs / stale refs / ambiguity
    // A snapshot used to renumber every element from scratch, so a number issued
    // by an earlier snapshot could silently point at a different element once the
    // page re-rendered. These checks pin the three behaviours that replace it:
    // refs are stable and monotonic, a vanished element reports a stale ref, and
    // an ambiguous text click lists candidates instead of picking the first.
    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        window.__refHits = { save: 0, del: 0, dup: 0, inserted: 0, fresh: 0, same: 0 };
        const add = (id, text, key) => {
          const button = document.createElement('button');
          button.id = id;
          button.textContent = text;
          button.addEventListener('click', () => { window.__refHits[key] += 1 });
          document.body.append(button);
          return button;
        };
        add('r-save', 'REF_SAVE', 'save');
        add('r-del', 'REF_DELETE', 'del');
        add('r-dup', 'REF_DUPLICATE', 'dup');
        return 'ok';
      })()`,
    )
    const refHits = async () => JSON.parse(await manager.evaluate(SESSION, 'JSON.stringify(window.__refHits)'))
    const refFor = (snapshot, label) => snapshot.elements.find((element) => element.label === label)?.index

    const firstRefs = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    const saveRef = refFor(firstRefs, 'REF_SAVE')
    const deleteRef = refFor(firstRefs, 'REF_DELETE')
    const duplicateRef = refFor(firstRefs, 'REF_DUPLICATE')
    check('snapshot numbers elements with integer refs', [saveRef, deleteRef, duplicateRef].every(Number.isInteger), JSON.stringify({ saveRef, deleteRef, duplicateRef }))

    // A re-render puts a brand-new button in front of the three: exactly the
    // change positional numbering cannot survive.
    await manager.evaluate(
      SESSION,
      `(() => {
        const inserted = document.createElement('button');
        inserted.id = 'r-inserted';
        inserted.textContent = 'REF_INSERTED';
        inserted.addEventListener('click', () => { window.__refHits.inserted += 1 });
        document.body.prepend(inserted);
        return 'ok';
      })()`,
    )
    const secondRefs = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    check(
      'a re-render keeps every existing ref',
      refFor(secondRefs, 'REF_SAVE') === saveRef && refFor(secondRefs, 'REF_DELETE') === deleteRef && refFor(secondRefs, 'REF_DUPLICATE') === duplicateRef,
      JSON.stringify({ before: firstRefs.elements.map((e) => [e.index, e.label]), after: secondRefs.elements.map((e) => [e.index, e.label]) }),
    )
    const insertedRef = refFor(secondRefs, 'REF_INSERTED')
    check(
      'the new element gets a ref that was never used',
      Number.isInteger(insertedRef) && !firstRefs.elements.some((element) => element.index === insertedRef),
      String(insertedRef),
    )

    // An old ref must still hit the element it was issued for, even though the
    // order changed and a snapshot ran in between.
    await manager.click(SESSION, saveRef)
    const afterReorder = await refHits()
    check('an old ref still clicks the element it was issued for', afterReorder.save === 1 && afterReorder.inserted === 0 && afterReorder.del === 0 && afterReorder.dup === 0, JSON.stringify(afterReorder))

    // An element that vanished reports a stale ref, and nothing else is clicked.
    await manager.evaluate(SESSION, "(() => { document.querySelector('#r-del').remove(); return 'ok' })()")
    await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    let staleError = null
    try {
      await manager.click(SESSION, deleteRef)
    } catch (error) {
      staleError = error.message
    }
    const afterStale = await refHits()
    check('clicking a ref whose element is gone reports a stale ref', /stale|失效/i.test(staleError ?? ''), String(staleError))
    check('a stale ref clicks nothing at all', afterStale.save === 1 && afterStale.del === 0 && afterStale.dup === 0 && afterStale.inserted === 0, JSON.stringify(afterStale))

    // A retired number is never handed to a different element.
    await manager.evaluate(
      SESSION,
      `(() => {
        const fresh = document.createElement('button');
        fresh.id = 'r-fresh';
        fresh.textContent = 'REF_FRESH';
        fresh.addEventListener('click', () => { window.__refHits.fresh += 1 });
        document.body.prepend(fresh);
        return 'ok';
      })()`,
    )
    const thirdRefs = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    const freshRef = refFor(thirdRefs, 'REF_FRESH')
    check(
      'a new element never reuses a retired ref',
      Number.isInteger(freshRef) && freshRef > Math.max(saveRef, deleteRef, duplicateRef),
      JSON.stringify({ freshRef, saveRef, deleteRef, duplicateRef }),
    )

    // A cloned node carries the old attribute with it; one number must not be
    // published for two elements.
    await manager.evaluate(
      SESSION,
      `(() => {
        const clone = document.querySelector('#r-save').cloneNode(true);
        clone.id = 'r-clone';
        clone.addEventListener('click', () => { window.__refHits.dup += 1 });
        document.body.prepend(clone);
        return 'ok';
      })()`,
    )
    const cloneRefs = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    const cloneNumbers = cloneRefs.elements.map((element) => element.index)
    check('published refs stay unique after a cloned node copies the attribute', new Set(cloneNumbers).size === cloneNumbers.length, JSON.stringify(cloneNumbers))
    const saveEntries = cloneRefs.elements.filter((element) => element.label === 'REF_SAVE')
    check(
      'both the original and its clone are addressable',
      saveEntries.length === 2 && new Set(saveEntries.map((element) => element.index)).size === 2,
      JSON.stringify(saveEntries.map((element) => element.index)),
    )

    // Ambiguous text: report the candidates instead of clicking the first one.
    await manager.evaluate(
      SESSION,
      `(() => {
        for (const id of ['r-same-1', 'r-same-2']) {
          const button = document.createElement('button');
          button.id = id;
          button.textContent = 'REF_SAME';
          button.addEventListener('click', () => { window.__refHits.same += 1 });
          document.body.append(button);
        }
        return 'ok';
      })()`,
    )
    await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    let ambiguousError = null
    try {
      await manager.clickText(SESSION, 'REF_SAME')
    } catch (error) {
      ambiguousError = error.message
    }
    check('an ambiguous text click reports the candidates', /2/.test(ambiguousError ?? '') && /REF_SAME/.test(ambiguousError ?? ''), String(ambiguousError))
    check('an ambiguous text click clicks nothing', (await refHits()).same === 0)
    const uniqueText = await manager.clickText(SESSION, 'REF_FRESH')
    check('an unambiguous text click still works', uniqueText.index === freshRef, JSON.stringify(uniqueText))

    // A button and its own <span> share the label; clicking either is the same
    // event, so it must not be reported as an ambiguity.
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '<button id="nest" style="position:absolute;left:20px;top:20px;width:240px;height:44px">NEST_TARGET<span>NEST_TARGET</span></button>';
        window.__nestHits = 0;
        document.getElementById('nest').addEventListener('click', () => { window.__nestHits += 1 });
        return 'ok';
      })()`,
    )
    await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    const nestedText = await manager.clickText(SESSION, 'NEST_TARGET')
    check('a button and its inner span are one target, not an ambiguity', (await manager.evaluate(SESSION, 'window.__nestHits')) === 1, JSON.stringify(nestedText))

    // A clickable <div> that keeps the default cursor is not in the indexed
    // inventory (isClickableFallback wants cursor:pointer); the text scan has to
    // find it anyway — this is the "通关任务 领秒点" sidebar case.
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '<div id="plain" style="position:absolute;left:20px;top:20px;width:260px;height:44px;cursor:default">PLAIN_TARGET 领秒点</div>';
        window.__plainHits = 0;
        document.getElementById('plain').addEventListener('click', () => { window.__plainHits += 1 });
        return 'ok';
      })()`,
    )
    await manager.snapshot(SESSION, { maxChars: 0, maxElements: 200 })
    const scanText = await manager.clickText(SESSION, 'PLAIN_TARGET')
    check('clickText falls back to a full-document text scan for un-indexed targets', (await manager.evaluate(SESSION, 'window.__plainHits')) === 1 && scanText.matchedBy === 'text-scan', JSON.stringify(scanText))

    // A coordinate click has no DOM identity: report what was actually under the
    // pointer so a blind click is auditable instead of silent.
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '<button id="hitme" style="position:absolute;left:40px;top:40px;width:160px;height:40px">HIT_ME</button>';
        window.__hitHits = 0;
        document.getElementById('hitme').addEventListener('click', () => { window.__hitHits += 1 });
        return 'ok';
      })()`,
    )
    const hitClick = await manager.clickAt(SESSION, 120, 60)
    check('a coordinate click reports which element it hit', hitClick.hit?.tag === 'button' && /HIT_ME/.test(hitClick.hit?.label ?? ''), JSON.stringify(hitClick.hit))

    // The registry lives in the page and nothing is written into the DOM: a site
    // cannot see refs, and cloneNode cannot copy them.
    const injected = await manager.evaluate(SESSION, "document.querySelectorAll('*[data-webpilot-index]').length")
    check('refs are kept out of the page DOM', injected === 0, String(injected))

    // A site that clears page globals must turn its refs into stale refs, not
    // into a crash or a click on the wrong element; the next snapshot rebuilds
    // the registry above the old numbers.
    await manager.evaluate(SESSION, "(() => { window.__webpilotRefs = undefined; return 'ok' })()")
    let clearedError = null
    try {
      await manager.click(SESSION, freshRef)
    } catch (error) {
      clearedError = error.message
    }
    check('a cleared registry turns refs into stale refs', /stale|失效/i.test(clearedError ?? ''), String(clearedError))
    const rebuilt = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    check(
      'the next snapshot rebuilds refs above the old numbers',
      rebuilt.elements.length > 0 && rebuilt.elements.every((element) => element.index > freshRef),
      JSON.stringify(rebuilt.elements.map((element) => element.index)),
    )

    // 900 visible buttons is past the 800-ref cap: the model must be told the
    // page holds more than it can address, instead of believing 800 is all.
    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        for (let index = 0; index < 900; index += 1) {
          const button = document.createElement('button');
          button.textContent = 'BULK ' + index;
          document.body.append(button);
        }
        return document.querySelectorAll('button').length;
      })()`,
    )
    const capped = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 5 })
    check(
      'snapshot reports the true element count past the ref cap',
      capped.total === 900 && capped.indexed === 800 && capped.capped === true,
      JSON.stringify({ total: capped.total, indexed: capped.indexed, capped: capped.capped }),
    )
    check(
      'a capped snapshot still returns a small window of refs',
      capped.elements.length === 5 && capped.elements.every((element) => Number.isInteger(element.index)),
    )

    // Upload by ref is the other consumer of the registry: the file must land on
    // the input the ref names, and a removed input must not silently hand the
    // file to a different one.
    const uploadDir = await mkdtemp(join(tmpdir(), 'webpilot-upload-'))
    const uploadPath = join(uploadDir, 'probe.txt')
    await writeFile(uploadPath, 'webpilot upload probe\n')
    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(SESSION, `(() => {
      document.body.innerHTML = '<input id="first" type="file"><input id="second" type="file">';
      return 'ok';
    })()`)
    const uploadSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const fileRefs = uploadSnap.elements.filter((element) => element.tag === 'input').map((element) => element.index)
    check('both file inputs get distinct refs', fileRefs.length === 2 && fileRefs[0] !== fileRefs[1], JSON.stringify(fileRefs))
    const uploaded = await manager.upload(SESSION, { index: fileRefs[0] }, [uploadPath])
    check('upload by ref fills the input the ref points at', uploaded.mode === 'input', JSON.stringify(uploaded))
    const landed = JSON.parse(
      await manager.evaluate(SESSION, "JSON.stringify({ first: document.querySelector('#first').files.length, second: document.querySelector('#second').files.length })"),
    )
    check('the file landed on the first input only', landed.first === 1 && landed.second === 0, JSON.stringify(landed))
    await manager.evaluate(SESSION, "(() => { document.querySelector('#first').remove(); return 'ok' })()")
    let uploadStale = null
    try {
      await manager.upload(SESSION, { index: fileRefs[0] }, [uploadPath])
    } catch (error) {
      uploadStale = error.message
    }
    check('upload refuses a stale ref instead of filling another input', /stale|失效/i.test(uploadStale ?? ''), String(uploadStale))
    await rm(uploadDir, { recursive: true, force: true })

    // ------------------------------------------------ iframes + open shadow DOM
    // From the agent's side these are one page: a control inside a same-origin
    // iframe (even nested) or an open shadow root must be indexed, its box must
    // land in top-page coordinates, and a click must reach it. A cross-origin
    // frame is a blind spot that has to be named, not silently dropped.
    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        window.__npHits = { shadow: 0, frame: 0, nested: 0 };
        const host = document.createElement('div');
        host.id = 'shadow-host';
        host.style.cssText = 'position:fixed;left:40px;top:40px;width:260px;height:80px;background:#eee';
        const root = host.attachShadow({ mode: 'open' });
        const shadowButton = document.createElement('button');
        shadowButton.textContent = 'SHADOW_BTN';
        shadowButton.style.cssText = 'position:absolute;left:10px;top:10px';
        shadowButton.addEventListener('click', () => { window.__npHits.shadow += 1 });
        root.append(shadowButton);
        document.body.append(host);

        const frame = document.createElement('iframe');
        frame.id = 'same-frame';
        frame.style.cssText = 'position:fixed;left:420px;top:40px;width:300px;height:120px';
        frame.srcdoc = '<button id="frame-btn" style="position:absolute;left:20px;top:20px">FRAME_BTN</button>';
        frame.addEventListener('load', () => {
          frame.contentDocument.getElementById('frame-btn').addEventListener('click', () => { window.__npHits.frame += 1 });
          const nested = frame.contentDocument.createElement('iframe');
          nested.id = 'nested-frame';
          nested.style.cssText = 'position:absolute;left:20px;top:50px;width:200px;height:60px';
          nested.srcdoc = '<button id="nested-btn" style="position:absolute;left:10px;top:10px">NESTED_BTN</button>';
          nested.addEventListener('load', () => {
            nested.contentDocument.getElementById('nested-btn').addEventListener('click', () => { window.__npHits.nested += 1 });
          });
          frame.contentDocument.body.append(nested);
        });
        document.body.append(frame);

        const cross = document.createElement('iframe');
        cross.id = 'cross-frame';
        cross.style.cssText = 'position:fixed;left:420px;top:200px;width:200px;height:80px';
        cross.src = 'data:text/html,<button id="cross">CROSS_BTN</button><script>document.getElementById("cross").addEventListener("click", function () { this.textContent = "CROSS_CLICKED" })</script>';
        document.body.append(cross);
        return 'ok';
      })()`,
    )
    let nestedReady = false
    for (let attempt = 0; attempt < 30 && !nestedReady; attempt += 1) {
      nestedReady = (await manager.evaluate(
        SESSION,
        "(() => { const f = document.querySelector('#same-frame'); const n = f?.contentDocument?.querySelector('#nested-frame'); return Boolean(n && n.contentDocument?.querySelector('#nested-btn')); })()",
      )) === true
      if (!nestedReady) await sleep(100)
    }
    check('the nested iframe fixture loaded', nestedReady)
    let frameSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 40 })
    for (let attempt = 0; attempt < 20 && !frameSnap.elements.some((element) => element.label === 'CROSS_BTN'); attempt += 1) {
      await sleep(100)
      frameSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 40 })
    }
    const frameRef = (label) => frameSnap.elements.find((element) => element.label === label)?.index
    const shadowRef = frameRef('SHADOW_BTN')
    const sameRef = frameRef('FRAME_BTN')
    const nestedRef = frameRef('NESTED_BTN')
    check(
      'shadow, iframe and nested-iframe controls are all indexed',
      Number.isInteger(shadowRef) && Number.isInteger(sameRef) && Number.isInteger(nestedRef),
      JSON.stringify(frameSnap.elements.map((element) => element.label)),
    )
    const sameBox = frameSnap.elements.find((element) => element.label === 'FRAME_BTN')?.box
    check(
      'an iframe control box is reported in top-page coordinates',
      sameBox !== undefined && sameBox.x >= 420 && sameBox.y >= 40,
      JSON.stringify(sameBox),
    )
    const crossButton = frameSnap.elements.find((element) => element.label === 'CROSS_BTN')
    check(
      'a data: URL frame is indexed through an isolated world',
      Number.isInteger(crossButton?.index) && typeof crossButton?.frame === 'string' && Number(frameSnap.frames?.unreadable ?? 0) === 0,
      JSON.stringify({ frames: frameSnap.frames, labels: frameSnap.elements.map((element) => element.label) }),
    )

    await manager.click(SESSION, shadowRef)
    await manager.click(SESSION, sameRef)
    await manager.click(SESSION, nestedRef)
    const npHits = JSON.parse(await manager.evaluate(SESSION, 'JSON.stringify(window.__npHits)'))
    check('the shadow-root button received the click', npHits.shadow === 1, JSON.stringify(npHits))
    check('the iframe button received the click through top-page coordinates', npHits.frame === 1, JSON.stringify(npHits))
    check('the nested iframe button received the click', npHits.nested === 1, JSON.stringify(npHits))
    await manager.click(SESSION, crossButton.index)
    const afterCross = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 40 })
    check(
      'a control inside a data: URL frame acts on the click',
      afterCross.elements.some((element) => element.label === 'CROSS_CLICKED'),
      JSON.stringify(afterCross.elements.map((element) => element.label)),
    )

    // clickText walks the same registry, so a label inside a same-origin frame is
    // reachable by text as well.
    await manager.evaluate(SESSION, "(() => { window.__npHits.frame = 0; return 'ok' })()")
    const frameTextClick = await manager.clickText(SESSION, 'FRAME_BTN')
    check(
      'clickText reaches a control inside a same-origin iframe',
      frameTextClick.index === sameRef && (await manager.evaluate(SESSION, 'window.__npHits.frame')) === 1,
      JSON.stringify(frameTextClick),
    )

    // A site that replaces Element.prototype.scrollIntoView makes the page-side
    // scroll a no-op; the click must still reach an element below the fold via
    // the trusted-wheel + DOM.scrollIntoViewIfNeeded fallback.
    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.style.margin = '0';
        Element.prototype.scrollIntoView = function () { /* site-patched no-op */ };
        window.__npScrollHits = 0;
        const spacer = document.createElement('div');
        spacer.style.cssText = 'height:4000px';
        document.body.append(spacer);
        const button = document.createElement('button');
        button.textContent = 'FAR_BUTTON';
        button.style.cssText = 'display:block;margin-left:40px;width:160px;height:32px';
        button.addEventListener('click', () => { window.__npScrollHits += 1 });
        document.body.append(button);
        return 'ok';
      })()`,
    )
    const farSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const farRef = farSnap.elements.find((element) => element.label === 'FAR_BUTTON')?.index
    const farClick = await manager.click(SESSION, farRef)
    check(
      'a patched scrollIntoView is compensated by the wheel/CDP fallback',
      (await manager.evaluate(SESSION, 'window.__npScrollHits')) === 1,
      JSON.stringify(farClick),
    )
    check(
      'the fallback leaves the element inside the viewport',
      Number.isFinite(farClick.y) && farClick.y >= 0 && farClick.y <= 800,
      JSON.stringify(farClick.box ?? farClick),
    )

    // ------------------------------------------ cross-origin iframe (OOPIF)
    // Two loopback addresses are two sites, so Chrome puts the frame in its own
    // process: the parent document cannot read it, and the plugin must talk to
    // the frame's own CDP session while still clicking in top-page coordinates.
    const startServer = (host, html) => new Promise((resolve) => {
      const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html)
      })
      server.listen(0, host, () => resolve(server))
    })
    const childServer = await startServer(
      '127.0.0.2',
      '<!doctype html><button id="oopif-btn" style="position:absolute;left:10px;top:10px;width:200px;height:40px">OOPIF_BTN</button><input id="oopif-input" style="position:absolute;left:10px;top:80px;width:260px;height:32px"><script>document.getElementById("oopif-btn").addEventListener("click", function () { this.textContent = "CLICKED" })</script>',
    )
    const childPort = childServer.address().port
    const parentServer = await startServer(
      '127.0.0.1',
      `<!doctype html><iframe id="oopif" style="position:absolute;left:100px;top:100px;width:600px;height:400px;border:0" src="http://127.0.0.2:${childPort}/child"></iframe>`,
    )
    const parentPort = parentServer.address().port
    await manager.navigate(SESSION, `http://127.0.0.1:${parentPort}/`)
    let oopifAttached = false
    for (let attempt = 0; attempt < 40 && !oopifAttached; attempt += 1) {
      oopifAttached = [...manager.frames.keys()].some((key) => key.startsWith(`${SESSION}:`))
      if (!oopifAttached) await sleep(100)
    }
    check('the cross-origin frame gets its own CDP session', oopifAttached)
    const oopifSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const oopifButton = oopifSnap.elements.find((element) => element.label === 'OOPIF_BTN')
    check(
      'a cross-origin iframe contributes clickable elements',
      Number.isInteger(oopifButton?.index) && typeof oopifButton?.frame === 'string',
      JSON.stringify(oopifSnap.elements.map((element) => [element.index, element.label, element.frame])),
    )
    check(
      'an indexed cross-origin frame stops being reported as unreadable',
      Number(oopifSnap.frames?.indexed ?? 0) >= 1 && Number(oopifSnap.frames?.unreadable ?? 0) === 0,
      JSON.stringify(oopifSnap.frames),
    )
    const oopifClick = await manager.click(SESSION, oopifButton.index)
    check(
      'a click reaches a control inside a cross-origin iframe',
      oopifClick.found === true && Number.isFinite(oopifClick.x) && oopifClick.x > 100,
      JSON.stringify(oopifClick),
    )
    await sleep(300)
    const afterOopif = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    check(
      'the cross-origin control acted on the click',
      afterOopif.elements.some((element) => element.label === 'CLICKED'),
      JSON.stringify(afterOopif.elements.map((element) => element.label)),
    )
    const oopifText = await manager.clickText(SESSION, 'CLICKED')
    check(
      'clickText finds a control inside a cross-origin iframe',
      oopifText.index === oopifButton.index,
      JSON.stringify(oopifText),
    )
    const oopifInput = afterOopif.elements.find((element) => element.tag === 'input' && typeof element.frame === 'string')
    const oopifTyped = await manager.type(SESSION, oopifInput.index, 'oopif text')
    check(
      'typing into a cross-origin field reads the value back',
      oopifTyped.value === 'oopif text' && oopifTyped.changed === true,
      JSON.stringify({ value: oopifTyped.value, changed: oopifTyped.changed }),
    )
    // Nested OOPIF: 127.0.0.1 -> 127.0.0.2 -> 127.0.0.3 is two frames deep.
    const deepServer = await startServer(
      '127.0.0.3',
      '<!doctype html><button id="deep" style="position:absolute;left:10px;top:10px;width:200px;height:40px">DEEP_BTN</button><script>document.getElementById("deep").addEventListener("click", function () { this.textContent = "DEEP_CLICKED" })</script>',
    )
    const midServer = await startServer(
      '127.0.0.2',
      `<!doctype html><iframe style="position:absolute;left:20px;top:20px;width:300px;height:200px;border:0" src="http://127.0.0.3:${deepServer.address().port}/deep"></iframe>`,
    )
    const outerServer = await startServer(
      '127.0.0.1',
      `<!doctype html><iframe style="position:absolute;left:100px;top:100px;width:600px;height:400px;border:0" src="http://127.0.0.2:${midServer.address().port}/mid"></iframe>`,
    )
    await manager.navigate(SESSION, `http://127.0.0.1:${outerServer.address().port}/`)
    let deepButton
    for (let attempt = 0; attempt < 50 && deepButton === undefined; attempt += 1) {
      const deepSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
      deepButton = deepSnap.elements.find((element) => element.label === 'DEEP_BTN')
      if (deepButton === undefined) await sleep(100)
    }
    check(
      'a frame two levels deep is indexed at its composed position',
      Number.isInteger(deepButton?.index) && deepButton.box?.x === 130 && deepButton.box?.y === 130,
      JSON.stringify(deepButton),
    )
    const deepClick = await manager.click(SESSION, deepButton.index)
    check('a click reaches a frame two levels deep', deepClick.found === true, JSON.stringify(deepClick))
    await sleep(300)
    const afterDeep = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    check(
      'the deepest control acted on the click',
      afterDeep.elements.some((element) => element.label === 'DEEP_CLICKED'),
      JSON.stringify(afterDeep.elements.map((element) => element.label)),
    )
    const deepText = await manager.clickText(SESSION, 'DEEP_CLICKED')
    check('clickText finds a control two levels deep', deepText.index === deepButton.index, JSON.stringify(deepText))
    outerServer.close()
    midServer.close()
    deepServer.close()

    parentServer.close()
    childServer.close()

    // --------------------------------------------- dialogs / downloads / tabs
    // Receipts: things an action causes outside the page itself. A confirm used
    // to be dismissed blindly (so "delete" never worked); a download went to
    // disk with no path; a window.open was invisible.
    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        window.__npConfirm = 0;
        window.__npPrompt = '';
        const button = (label, onClick) => {
          const el = document.createElement('button');
          el.textContent = label;
          el.style.cssText = 'position:fixed;left:40px;top:40px';
          el.addEventListener('click', onClick);
          document.body.append(el);
          return el;
        };
        button('CONFIRM_BTN', () => {
          if (window.confirm('确定删除？')) window.__npConfirm += 1;
        });
        button('PROMPT_BTN', () => {
          window.__npPrompt = window.prompt('名字？') || '';
        }).style.top = '80px';
        return 'ok';
      })()`,
    )
    const dialogSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const dialogRef = (label) => dialogSnap.elements.find((element) => element.label === label)?.index
    const dismissed = await manager.click(SESSION, dialogRef('CONFIRM_BTN'))
    check(
      'a confirm is dismissed by default and reported',
      (await manager.evaluate(SESSION, 'window.__npConfirm')) === 0
        && dismissed.dialogs?.[0]?.accepted === false
        && /确定删除/.test(dismissed.dialogs?.[0]?.message ?? ''),
      JSON.stringify(dismissed.dialogs),
    )
    const accepted = await manager.click(SESSION, dialogRef('CONFIRM_BTN'), { acceptDialog: true })
    check(
      'acceptDialog accepts that confirm',
      (await manager.evaluate(SESSION, 'window.__npConfirm')) === 1 && accepted.dialogs?.[0]?.accepted === true,
      JSON.stringify(accepted.dialogs),
    )
    const promptAccepted = await manager.click(SESSION, dialogRef('PROMPT_BTN'), { acceptDialog: true, dialogText: 'webpilot' })
    check(
      'a prompt gets the supplied answer',
      (await manager.evaluate(SESSION, 'window.__npPrompt')) === 'webpilot' && promptAccepted.dialogs?.[0]?.accepted === true,
      JSON.stringify(promptAccepted.dialogs),
    )
    let noAcceptError = null
    try {
      await manager.click(SESSION, dialogRef('CONFIRM_BTN'), { acceptDialog: 'yes' })
    } catch (error) {
      noAcceptError = error.message
    }
    check('a non-boolean acceptDialog does not accept', (await manager.evaluate(SESSION, 'window.__npConfirm')) === 1, String(noAcceptError ?? ''))

    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        const link = document.createElement('a');
        link.textContent = 'DOWNLOAD_LINK';
        link.href = 'data:text/plain,webpilot-download-probe';
        link.download = 'webpilot-probe.txt';
        link.style.cssText = 'position:fixed;left:40px;top:40px';
        document.body.append(link);
        return 'ok';
      })()`,
    )
    const downloadSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const downloadRef = downloadSnap.elements.find((element) => element.label === 'DOWNLOAD_LINK')?.index
    const downloadClick = await manager.click(SESSION, downloadRef)
    check('a click that starts a download reports it', Array.isArray(downloadClick.downloads) && downloadClick.downloads.length === 1, JSON.stringify(downloadClick))
    let download = downloadClick.downloads?.[0] ?? {}
    for (let attempt = 0; attempt < 50 && download.state !== 'completed'; attempt += 1) {
      await sleep(100)
      const status = await manager.status(SESSION)
      download = (status.downloads ?? []).find((entry) => entry.filename === 'webpilot-probe.txt') ?? download
    }
    check(
      'the download completes to a real file with the expected bytes',
      download.state === 'completed'
        && typeof download.path === 'string'
        && existsSync(download.path)
        && (await readFile(download.path, 'utf8')).includes('webpilot-download-probe'),
      JSON.stringify(download),
    )
    // A second download with the same suggested name must not overwrite the first.
    await manager.click(SESSION, downloadRef)
    let duplicate = {}
    for (let attempt = 0; attempt < 50 && duplicate.state !== 'completed'; attempt += 1) {
      await sleep(100)
      const status = await manager.status(SESSION)
      duplicate = (status.downloads ?? []).find((entry) => entry.state === 'completed' && entry.path !== download.path) ?? duplicate
    }
    check(
      'a duplicate download gets its own file instead of overwriting',
      duplicate.state === 'completed'
        && duplicate.path !== download.path
        && String(duplicate.path).endsWith('.txt')
        && String(duplicate.path).includes('(')
        && existsSync(duplicate.path)
        && (await readFile(duplicate.path, 'utf8')).includes('webpilot-download-probe'),
      JSON.stringify(duplicate),
    )

    await manager.navigate(SESSION, 'about:blank')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        window.__npPopup = null;
        const button = document.createElement('button');
        button.textContent = 'OPEN_POPUP';
        button.style.cssText = 'position:fixed;left:40px;top:40px';
        button.addEventListener('click', () => {
          const popup = window.open('about:blank', 'webpilot-popup');
          if (!popup) return;
          window.__npPopup = popup;
          // 事件处理器写成页面自己的 inline handler（在 popup 的 realm 里执行）：
          // 从 opener 的 realm 给 popup 加监听再跨 realm 读计数是不可靠的写法。
          popup.document.body.innerHTML = '<button id="popup-btn" style="position:absolute;left:10px;top:10px" onclick="location.hash=\\'hit\\'">POPUP_BTN</button>';
        });
        document.body.append(button);
        return 'ok';
      })()`,
    )
    const popupSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const popupTrigger = popupSnap.elements.find((element) => element.label === 'OPEN_POPUP')?.index
    const popupClick = await manager.click(SESSION, popupTrigger)
    check('a click that opens a tab reports it', Array.isArray(popupClick.newTabs) && popupClick.newTabs.length === 1, JSON.stringify(popupClick))
    await sleep(300)
    const tabList = await manager.listTabs(SESSION)
    check(
      'webpilot_tabs lists the opened tab next to the current one',
      tabList.tabs?.length === 1 && tabList.current?.targetId !== tabList.tabs[0].targetId,
      JSON.stringify(tabList),
    )
    const popupTarget = tabList.tabs?.[0]?.targetId
    await manager.useTab(SESSION, popupTarget)
    const popupView = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const popupButton = popupView.elements.find((element) => element.label === 'POPUP_BTN')?.index
    check('use_tab makes the opened tab the session page', Number.isInteger(popupButton), JSON.stringify(popupView.elements.map((element) => element.label)))
    await manager.click(SESSION, popupButton)
    check('the switched tab is clickable', (await manager.evaluate(SESSION, 'location.hash')) === '#hit', String(await manager.evaluate(SESSION, 'location.href')))

    // Handover fixture: an expired QR with a refresh control, plus a login CTA
    // so loginState has something to report before the "human" logs in. It runs
    // on a real https origin because the fixture needs to write a cookie.
    await manager.navigate(SESSION, 'https://example.com/')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        window.__qrRefreshes = 0;
        const stale = document.createElement('div');
        stale.id = 'qr-text';
        stale.textContent = '二维码失效，点击刷新';
        stale.style.cssText = 'position:fixed;left:40px;top:60px';
        const refresh = document.createElement('button');
        refresh.textContent = '点击刷新';
        refresh.style.cssText = 'position:fixed;left:40px;top:100px';
        refresh.addEventListener('click', () => {
          window.__qrRefreshes += 1;
          stale.textContent = '请扫码登录';
        });
        const cta = document.createElement('a');
        cta.href = '#login';
        cta.textContent = '登录';
        cta.style.cssText = 'position:fixed;left:40px;top:140px';
        document.body.append(stale, refresh, cta);
        return 'ok';
      })()`,
    )
    const human = new HumanBroker({ onEvent: () => {} })
    const toolList = defineTools({
      manager,
      human,
      hub: { pushState: async () => {}, sync: async () => {} },
      config: { askHumanTimeoutSeconds: 30 },
      getAttachments: () => undefined,
      logger: makeLogger('tools'),
      getPanelAvailable: () => true,
    })
    const byName = new Map(toolList.map((tool) => [tool.name, tool]))
    check('drag and wait are registered as tools', byName.has('webpilot_drag') && byName.has('webpilot_wait'))

    const pending = byName.get('webpilot_ask_human').execute({ instruction: '扫码登录', timeoutSeconds: 30 }, { agent: { id: SESSION } })
    await sleep(2000)
    const request = human.snapshot(SESSION)
    const refreshesBeforeDone = await manager.evaluate(SESSION, 'window.__qrRefreshes ?? 0')
    check('ask_human re-requests an expired QR before the human looks', refreshesBeforeDone >= 1, String(refreshesBeforeDone))
    // The "human" comes back having logged in: a new cookie and account nav.
    await manager.evaluate(
      SESSION,
      `(() => {
        document.cookie = 'webpilot_smoke_session=1; path=/';
        document.body.innerHTML = '';
        const nav = document.createElement('div');
        nav.textContent = '我的订单 退出登录';
        nav.style.cssText = 'position:fixed;left:40px;top:60px';
        document.body.append(nav);
        return 'ok';
      })()`,
    )
    human.done(request?.id)
    const handover = await pending
    check('ask_human reports how many QR refreshes it did', handover.qrRefreshes >= 1, String(handover.qrRefreshes))
    check('ask_human reports loggedIn:true after the login', handover.loginState?.loggedIn === true, JSON.stringify(handover.loginState))
    check(
      'ask_human login evidence names the signal',
      Array.isArray(handover.loginState?.signals) && handover.loginState.signals.length > 0 && typeof handover.loginState.reason === 'string',
      JSON.stringify(handover.loginState),
    )

    // ------------------------------------------------------------- security
    // JavaScript execution is the widest hole in a toolset that drives the user's
    // logged-in profile; official browser toolsets refuse to enable it without an
    // approval hook. These four checks pin the gate, the allowlist and the native
    // dialog handler.
    const buildTools = (overrides = {}, panelAvailable = true) => {
      const list = defineTools({
        manager,
        human,
        hub: { pushState: async () => {}, sync: async () => {} },
        config: { askHumanTimeoutSeconds: 30, ...overrides },
        getAttachments: () => undefined,
        logger: makeLogger('tools'),
        getPanelAvailable: () => panelAvailable,
      })
      return new Map(list.map((tool) => [tool.name, tool]))
    }
    const tryEval = async (tools, expression) => {
      try {
        return { value: await tools.get('webpilot_eval').execute({ expression }, { agent: { id: SESSION } }) }
      } catch (error) {
        return { error: error.message }
      }
    }
    const denied = await tryEval(buildTools({ evalPolicy: 'deny' }), '1 + 1')
    check('evalPolicy=deny refuses JavaScript execution', /关闭了 webpilot_eval/.test(denied.error ?? ''), String(denied.error))
    const noPanel = await tryEval(buildTools({ evalPolicy: 'ask' }, false), '1 + 1')
    check('evalPolicy=ask needs a panel to ask', /没有面板/.test(noPanel.error ?? ''), String(noPanel.error))
    const allowedTools = buildTools({ evalPolicy: 'allow' })
    const evaluated = await tryEval(allowedTools, '({ answer: 1 + 1 })')
    check('evalPolicy=allow executes and returns the value', evaluated.value?.answer === 2, JSON.stringify(evaluated))
    const oversized = await tryEval(allowedTools, "'x'.repeat(50000)")
    check(
      'eval caps an oversized result',
      oversized.value?.truncated === true && typeof oversized.value?.preview === 'string' && oversized.value?.totalChars > 50000,
      JSON.stringify({ truncated: oversized.value?.truncated, total: oversized.value?.totalChars }),
    )

    const originalAllowedHosts = manager.config.allowedHosts
    manager.config.allowedHosts = ['example.com']
    let hostError = null
    try {
      await manager.navigate(SESSION, 'https://www.iana.org/domains/reserved')
    } catch (error) {
      hostError = error.message
    }
    check('navigate refuses a host outside the allowlist', /白名单/.test(hostError ?? ''), String(hostError))
    check('the allowlist admits the listed host', await manager.navigate(SESSION, 'https://example.com/').then(() => true, () => false))
    check('the allowlist admits a subdomain', manager.assertHostAllowed('https://sub.example.com/x').enforced === true)
    let lookalikeError = null
    try {
      manager.assertHostAllowed('https://notexample.com/')
    } catch (error) {
      lookalikeError = error.message
    }
    check('the allowlist rejects a lookalike host', lookalikeError !== null, String(lookalikeError))
    manager.config.allowedHosts = originalAllowedHosts

    await manager.navigate(SESSION, 'https://example.com/')
    await manager.evaluate(
      SESSION,
      `(() => {
        const button = document.createElement('button');
        button.textContent = 'ASK_ALERT';
        button.style.cssText = 'position:fixed;left:320px;top:320px;width:180px;height:40px';
        button.addEventListener('click', () => { alert('确定要继续吗'); });
        document.body.append(button);
        return 'ok';
      })()`,
    )
    const alertSnap = await manager.snapshot(SESSION, { maxChars: 0, maxElements: 20 })
    const alertIndex = alertSnap.elements.find((element) => element.label === 'ASK_ALERT')?.index
    const alertClick = await manager.click(SESSION, alertIndex)
    const afterDialog = await manager.evaluate(SESSION, '1 + 1').catch((error) => `err:${error.message}`)
    check('a native dialog is dismissed instead of hanging the next call', afterDialog === 2, String(afterDialog))
    check(
      'the dismissed dialog is reported in the action result',
      Array.isArray(alertClick.dialogs) && /确定/.test(alertClick.dialogs[0]?.message ?? ''),
      JSON.stringify(alertClick.dialogs),
    )

    // Regression from the live-site run: bilibili's logged-out page carries both
    // a 登录 button and a [class*=avatar] placeholder image, so a stray avatar
    // must not be able to call it "logged in".
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        const avatar = document.createElement('img');
        avatar.className = 'user-avatar';
        avatar.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
        avatar.style.cssText = 'position:fixed;left:10px;top:10px;width:16px;height:16px';
        const cta = document.createElement('a');
        cta.href = '#login';
        cta.textContent = '登录';
        cta.style.cssText = 'position:fixed;left:60px;top:10px';
        document.body.append(avatar, cta);
        return 'ok';
      })()`,
    )
    const negativePending = byName.get('webpilot_ask_human').execute({ instruction: 'noop', timeoutSeconds: 5 }, { agent: { id: SESSION } })
    await sleep(600)
    human.done(human.snapshot(SESSION)?.id)
    const negative = await negativePending
    check(
      'a visible login CTA wins over a stray avatar',
      negative.loginState?.loggedIn === false && negative.loginState.reason === 'login-cta',
      JSON.stringify(negative.loginState),
    )

    // ------------------------------------------------ snapshot payload text
    // Three defects found in the source review: a silently dropped `total`, a
    // head-only truncation that loses the page's conclusion, and opacity:0
    // pre-rendered banners being read as if they were visible copy.
    await manager.navigate(SESSION, 'https://example.com/')
    await manager.evaluate(
      SESSION,
      `(() => {
        document.body.innerHTML = '';
        const banner = document.createElement('div');
        banner.textContent = 'INVISIBLE_BANNER 提交成功';
        banner.style.cssText = 'opacity:0;position:fixed;left:0;top:0';
        const box = document.createElement('div');
        for (let i = 0; i < 6; i += 1) {
          const button = document.createElement('button');
          button.textContent = 'btn-' + i;
          box.append(button);
        }
        const head = document.createElement('p');
        head.textContent = 'HEAD_MARKER ' + 'A'.repeat(400);
        const tail = document.createElement('p');
        tail.textContent = 'B'.repeat(400) + ' TAIL_MARKER';
        document.body.append(banner, box, head, tail);
        return 'ok';
      })()`,
    )
    const truncated = await manager.snapshot(SESSION, { maxChars: 320, maxElements: 3 })
    check('snapshot reports the full text length', truncated.textTotal > 800, String(truncated.textTotal))
    check('truncated text keeps the head marker', truncated.text.includes('HEAD_MARKER'))
    check('truncated text keeps the tail marker', truncated.text.includes('TAIL_MARKER'))
    check('truncation says how much it dropped', /已省略中间 \d+ 字/.test(truncated.text), truncated.text.slice(0, 160))
    check('opacity:0 pre-rendered text is not read', !truncated.text.includes('INVISIBLE_BANNER'), truncated.text.slice(0, 200))
    const snapshotTool = byName.get('webpilot_snapshot')
    const renderedSnapshot = snapshotTool.output.render([], truncated).map((block) => block.text).join('\n')
    const renderedLines = renderedSnapshot.split('\n')
    check('rendered snapshot names the full element count', /共 \d+ 个/.test(renderedSnapshot), renderedLines.slice(2, 4).join(' | '))
    check('rendered snapshot explains the visible window', /窗口 1-3/.test(renderedSnapshot), renderedLines[2] ?? '')
    check(
      'rendered snapshot flags a truncated body',
      /已截断：全文 \d+ 字/.test(renderedSnapshot),
      renderedLines.find((line) => line.startsWith('页面正文')) ?? '',
    )

    // -------------------------------------------------------- effects:false
    const quietDir = await mkdtemp(join(tmpdir(), 'webpilot-smoke-quiet-'))
    const quietFx = []
    const quiet = new BrowserManager({
      config: {
        browserPath: CHROME,
        profileDir: quietDir,
        mode: 'headless',
        windowSize: '1280x800',
        viewport: '1280x800',
        idleShutdownMinutes: 0,
        effects: false,
      },
      logger: makeLogger('quiet'),
      onFx: makeFxSink(quietFx),
      onEvent: () => {},
    })
    try {
      await quiet.ensureSession('quiet-session', { label: 'quiet' })
      const quietSnapshot = await quiet.snapshot('quiet-session', { maxChars: 200 })
      await quiet.scroll('quiet-session', 'down')
      const quietShot = await quiet.screenshot('quiet-session')
      check('effects:false still performs a snapshot', Array.isArray(quietSnapshot.elements))
      check('effects:false still performs a screenshot', quietShot.data.length > 1000)
      check('effects:false emits no effects at all', quietFx.length === 0, `${quietFx.length} events`)
    } finally {
      await quiet.stop({ keepProfile: false }).catch(() => {})
      await rm(quietDir, { recursive: true, force: true })
    }

    // -------------------------------------------------------------- tab cap
    // A cap of 2 with 3 sessions must close the least recently used tab instead
    // of opening a third one, and the evicted session must come back at the page
    // it was showing — otherwise eviction would silently reset someone's browser.
    const capDir = await mkdtemp(join(tmpdir(), 'webpilot-smoke-cap-'))
    const capEvents = []
    const cap = new BrowserManager({
      config: {
        browserPath: CHROME,
        profileDir: capDir,
        mode: 'headless',
        windowSize: '1280x800',
        viewport: '1280x800',
        startUrl: 'about:blank',
        idleShutdownMinutes: 0,
        effects: false,
        maxTabs: 2,
      },
      logger: makeLogger('cap'),
      onFx: () => {},
      onEvent: (event) => capEvents.push(event),
    })
    try {
      await cap.ensureSession('cap-1')
      await cap.navigate('cap-1', 'https://example.com/')
      await cap.ensureSession('cap-2')
      check('tabs stay under the cap below the limit', cap.sessions.size === 2, String(cap.sessions.size))

      await cap.ensureSession('cap-3')
      check('a tab past the cap closes one instead of opening', cap.sessions.size === 2, String(cap.sessions.size))
      check(
        'the least recently used tab is the one evicted',
        cap.session('cap-1') === undefined && cap.session('cap-2') !== undefined && cap.session('cap-3') !== undefined,
      )
      const evictions = capEvents.filter((event) => event.type === 'session-closed' && event.reason === 'evicted')
      check('an eviction is announced with its own reason', evictions.length === 1 && evictions[0].sessionId === 'cap-1', JSON.stringify(evictions))

      const reopened = await cap.ensureSession('cap-1')
      check('an evicted session reopens at its last page', String(reopened.url).startsWith('https://example.com'), String(reopened.url))
      check('the reopened tab is still held to the cap', cap.sessions.size === 2, String(cap.sessions.size))
    } finally {
      await cap.stop({ keepProfile: false }).catch(() => {})
      await rm(capDir, { recursive: true, force: true })
    }

    // ------------------------------------------------------- idle tabs
    // A finished DSH session's tab must not pin a heavy page forever just
    // because another session keeps the shared browser active. The newest and
    // watched tabs survive; the oldest idle tab closes and reopens at its URL.
    const idleDir = await mkdtemp(join(tmpdir(), 'webpilot-smoke-idle-'))
    const idleEvents = []
    const idle = new BrowserManager({
      config: {
        browserPath: CHROME,
        profileDir: idleDir,
        mode: 'headless',
        windowSize: '1280x800',
        viewport: '1280x800',
        startUrl: 'about:blank',
        idleShutdownMinutes: 0,
        idleTabMinutes: 1,
        effects: false,
      },
      logger: makeLogger('idle'),
      onFx: () => {},
      onEvent: (event) => idleEvents.push(event),
    })
    try {
      await idle.ensureSession('idle-1')
      await idle.navigate('idle-1', 'https://example.com/')
      await idle.ensureSession('idle-2')
      await idle.ensureSession('idle-3')
      const staleAt = Date.now() - 2 * 60_000
      idle.session('idle-1').lastUsedAt = staleAt
      idle.session('idle-2').lastUsedAt = staleAt
      idle.session('idle-3').lastUsedAt = Date.now()
      idle.setWatched('idle-2')

      const reaped = await idle.reapIdleSessions()
      check('idle reaper closes exactly the old unwatched tab', reaped === 1, String(reaped))
      check('the newest tab survives idle reaping', idle.session('idle-3') !== undefined)
      check('the watched tab survives idle reaping', idle.session('idle-2') !== undefined)
      check('the old tab is gone', idle.session('idle-1') === undefined)
      const idleClosed = idleEvents.filter((event) => event.type === 'session-closed' && event.reason === 'idle')
      check('idle close uses its own event reason', idleClosed.length === 1 && idleClosed[0].sessionId === 'idle-1', JSON.stringify(idleClosed))

      const reopenedIdle = await idle.ensureSession('idle-1')
      check('an idle-reaped session reopens at its last page', String(reopenedIdle.url).startsWith('https://example.com'), String(reopenedIdle.url))

      await idle.closeSession('idle-2')
      await idle.closeSession('idle-3')
      idle.session('idle-1').lastUsedAt = staleAt
      const last = await idle.reapIdleSessions()
      check('the reaper never closes the last remaining tab', last === 0 && idle.session('idle-1') !== undefined)
    } finally {
      await idle.stop({ keepProfile: false }).catch(() => {})
      await rm(idleDir, { recursive: true, force: true })
    }

    // ---------------------------------------------------- unexpected exit
    // Guard kills and crashes look like an ordinary about:blank next call
    // unless status carries the restart count and the exit that caused it.
    const crashDir = await mkdtemp(join(tmpdir(), 'webpilot-smoke-crash-'))
    const crash = new BrowserManager({
      config: {
        browserPath: CHROME,
        profileDir: crashDir,
        mode: 'headless',
        windowSize: '1280x800',
        viewport: '1280x800',
        startUrl: 'about:blank',
        idleShutdownMinutes: 0,
        effects: false,
      },
      logger: makeLogger('crash'),
      onFx: () => {},
      onEvent: () => {},
    })
    try {
      await crash.ensureSession('crash-1')
      await crash.navigate('crash-1', 'https://example.com/')
      crash.chrome.kill('SIGKILL')
      for (let attempt = 0; attempt < 50 && crash.chrome !== undefined; attempt += 1) await sleep(100)
      const down = await crash.status()
      check('status reports the Chrome exit', down.running === false && down.lastExit?.expected === false, JSON.stringify(down.lastExit))
      check('an unexpected exit increments the restart counter', down.restarts === 1, String(down.restarts))
      const reopenedCrash = await crash.ensureSession('crash-1')
      check('a session reopens after an unexpected browser exit', String(reopenedCrash.url).startsWith('https://example.com/'), String(reopenedCrash.url))
      const up = await crash.status()
      check('status keeps the restart count after restart', up.running === true && up.restarts === 1, String(up.restarts))
    } finally {
      await crash.stop({ keepProfile: false }).catch(() => {})
      await rm(crashDir, { recursive: true, force: true })
    }

    // --------------------------------------------------------------- teardown
    await manager.closeSession(SESSION)
    check('session tab closed', manager.session(SESSION) === undefined)
    await manager.stop({ keepProfile: false })
    stopped = true
    const finalStatus = await manager.status()
    check('browser stopped cleanly', finalStatus.running === false)
    check('profile directory removed', !existsSync(profileDir))
  } finally {
    if (!stopped) {
      await manager.stop({ keepProfile: false }).catch(() => {})
      await rm(profileDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

main()
  .then(() => {
    const elapsed = Date.now() - startedAt
    console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} backend-smoke — ${passed} passed, ${failed} failed in ${elapsed}ms`)
    process.exit(failed === 0 ? 0 : 1)
  })
  .catch((error) => {
    console.error(`\nFAIL backend-smoke — ${error.stack ?? error.message}`)
    process.exit(1)
  })

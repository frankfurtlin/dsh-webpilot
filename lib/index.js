/**
 * dsh-webpilot — host half.
 *
 * Owns one Chrome instance for the whole DSH host and gives **every session its
 * own tab** in it. The AI drives its own tab through `webpilot_*` tools,
 * the human watches and takes over that same tab from the DSH Web UI, and the
 * whole host shares one persistent profile — so a login performed once works
 * for every session. Because the browser lives in the host, it works on a
 * machine with no display at all.
 *
 * @module dsh-webpilot
 */

import { readFileSync } from 'node:fs'

import { BrowserManager } from './browser.js'
import { HumanBroker } from './human.js'
import { ScreencastHub } from './screencast.js'
import { BASE_PATH, makeRoutes, makeUpgradeRoute } from './routes.js'
import { defineTools } from './tools.js'
import { SKILL_NAME, armLazyTools } from './lazy.js'
import { Telemetry } from './telemetry.js'
import { nextWarmupAt, normalizeWarmupTimes } from './warmup.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'webpilot'

/** Hard dependency: the tool registry. Web services are resolved optionally. */
export const inject = ['tools']

/**
 * Version reported by the panel header and the health route.
 *
 * Read from `package.json` instead of being a second literal: the badge, the
 * release notes and `/health` all have to agree, and a hand-maintained copy had
 * already drifted once (`1.0.0` here while the package said `1.2.0`).
 */
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/** Plugin configuration defaults; override any field from your patch layer. */
export const DEFAULT_CONFIG = {
  /** Explicit Chrome/Chromium path; empty means auto-detect. */
  browserPath: '',
  /**
   * Run the browser on another host over SSH instead of locally:
   * `{ host, user?, port?, cdpPort?, baseDir?, container?, image?, memory?, cpus? }`.
   * null/omitted keeps the local Chrome path. See lib/remote.js.
   */
  remote: null,
  /**
   * Attach to an existing Chrome DevTools endpoint on loopback instead of
   * launching one. 0 = off. The user's browser/profile stay user-owned; stop()
   * only detaches. Cannot be combined with `remote`.
   */
  attachPort: 0,
  /** Persistent Chrome profile directory; empty means `$DSH_HOME/webpilot/profile`. */
  profileDir: '',
  /** Refuse a second local/remote owner of the same profile/container. */
  profileLock: true,
  /** auto = headed on a private Xvfb when available, otherwise headless. */
  mode: 'auto',
  /** Virtual display geometry for the private Xvfb (WxHxD). */
  screen: '1440x900x24',
  /** Chrome window size, used in headed mode. */
  windowSize: '1440x900',
  /** Emulated page viewport, also the panel canvas coordinate space. */
  viewport: '1440x900',
  /** Preferred X display number for the private Xvfb. */
  xvfbDisplay: ':99',
  /** Fixed DevTools port; 0 picks a free one. */
  port: 0,
  /** First URL of a session's fresh tab. */
  startUrl: 'about:blank',
  /** Extra Chrome command-line switches. */
  extraArgs: [],
  /**
   * Override the advertised User-Agent. Empty derives a clean UA from the
   * installed Chrome, because headless Chrome still advertises `HeadlessChrome`
   * and ordinary sites gate logins and bot-check on it.
   */
  userAgent: '',
  /**
   * Languages advertised to sites, as an Accept-Language list; the first entry
   * also becomes Chrome's UI locale via `--lang`. Empty keeps the host default,
   * but a machine that answers `en-US` while its account is Chinese is exactly
   * the IP-vs-locale mismatch bot walls score.
   */
  languages: '',
  /**
   * Timezone handed to the browser process through `TZ`. Empty inherits the
   * host; set it when the host runs in UTC while the account lives elsewhere.
   */
  timezone: '',
  /** Characters of page text returned by webpilot_snapshot. */
  snapshotMaxChars: 4000,
  /** Maximum interactive elements listed per snapshot. */
  maxElements: 80,
  /**
   * Include absolute hrefs on link rows by default. Off saves a meaningful part
   * of a link-heavy snapshot's context; ask with includeLinks:true when needed.
   */
  snapshotLinks: false,
  /** Default visibility wait budget for webpilot_wait (ms). */
  waitDefaultTimeoutMs: 5000,
  /** JPEG quality of the panel picture (1-100). */
  screencastQuality: 60,
  /** Maximum streamed frame width. */
  screencastMaxWidth: 1440,
  /** Poll interval for panels that cannot own the foreground screencast, in ms. */
  pollFrameMs: 140,
  /** Default budget of webpilot_ask_human, in seconds. */
  askHumanTimeoutSeconds: 600,
  /** Stop the browser (and every session tab) after this many idle minutes; 0 keeps it running. */
  idleShutdownMinutes: 10,
  /**
   * Close tabs belonging to DSH sessions that have been idle for this many
   * minutes, keeping the most recently used tab (and anything a human is
   * watching). A tab closed this way reopens at its last URL on the session's
   * next call. This is per-tab, unlike `idleShutdownMinutes`, which needs the
   * whole shared browser to be idle; one active session no longer keeps every
   * finished session's heavy page alive. 0 disables it.
   */
  idleTabMinutes: 30,
  /** Where downloads land; empty = `<DSH_HOME>/webpilot/downloads`, next to the profile. */
  downloadsDir: '',
  /**
   * Directories `webpilot_upload` may read from (absolute paths, `~/` expands).
   * Empty = conservative defaults: `~/workspace`, `~/Downloads`, and the
   * downloads directory above. Sensitive paths (`.ssh`, `.aws`, DSH_HOME
   * outside downloads, the browser profile, credential files, `/etc`, ...) are
   * refused even inside an allowed root; symlinks are resolved before the
   * check. Set explicit roots to widen the allowlist (never `/` by default).
   */
  uploadRoots: [],
  /**
   * Hard cap on open session tabs. When a new session needs a tab and the cap is
   * reached, the least recently used tab is closed; it reopens at its last URL on
   * the session's next call, so the eviction costs a reload, not the page. 0 = no
   * cap. One tab per DSH session only ever grows — 2026-12-02 one browser reached
   * ~340 tabs (330 Chrome processes) and swapped this host into a load of 204.
   */
  maxTabs: 16,
  /** Start the browser together with the host, without waiting for a first call. */
  autoStart: false,
  /**
   * Daily wall-clock times (`HH:MM`, host local time) to pre-start the browser.
   * Set a few minutes before a recurring scheduled task; idleShutdownMinutes
   * still reclaims the browser after the task window. Empty disables.
   */
  warmupTimes: [],
  /** Publish the tools at load (true) or behind the browser-use skill gate (false). */
  lazyTools: false,
  /** How long to wait for the DevTools endpoint after launching Chrome. */
  startTimeoutMs: 20000,
  /**
   * Navigation load budget. The old path waited up to 30s and then silently
   * looked successful; receipts now say readyState/loading/incomplete so the
   * model can decide to wait or inspect. Override per call with timeoutMs.
   */
  navigateTimeoutMs: 8000,
  /**
   * What `webpilot_eval` is allowed to do: `ask` (default) asks a person once per
   * session before the first execution, `allow` skips the question, `deny` turns
   * the tool into a refusal. Official browser toolsets treat JavaScript execution
   * the same way: it cannot be enabled without an approval hook.
   */
  evalPolicy: 'ask',
  /** How long a person has to approve the first eval in a session. */
  evalApprovalTimeoutSeconds: 15,
  /** Grace period to let a just-opened panel subscribe before failing fast. */
  evalApprovalGraceMs: 3000,
  /**
   * Compact page state attached to click/type/navigate receipts (A0):
   * `compact` (default) or `off`. Override by session/preset.
   */
  actionReceipts: 'compact',
  /** Text budget for the compact receipt state. */
  actionReceiptMaxChars: 700,
  /** Element budget for the compact receipt state. */
  actionReceiptMaxElements: 20,
  /**
   * Per-session/preset overrides for tool policy, e.g.
   * `{ presets: { unattended: { evalPolicy: 'deny', actionReceipts: 'off' } },
   *    sessions: { '<id>': { waitDefaultTimeoutMs: 3000 } } }`.
   * Precedence: session > preset > this config.
   */
  overrides: { sessions: {}, presets: {} },
  /**
   * Hosts `webpilot_navigate` may open (exact host or any subdomain). Empty means
   * no restriction. A landing page that redirects off the list is closed and
   * reported, since the policy alone only sees the address the model wrote.
   */
  allowedHosts: [],
  /** Milliseconds the panel gets to animate an agent action before it lands. */
  effectLeadMs: 260,
  /** Send fx events for agent actions to the panel (set false for a quiet run). */
  effects: true,
  /** Collect per-tool latency / payload / error telemetry for /health. */
  telemetry: true,
}

/** Parse `1440x900` into a viewport pair. */
function parseViewport(value) {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(String(value ?? '').trim())
  if (match === null) return { width: 1440, height: 900 }
  return { width: Number(match[1]), height: Number(match[2]) }
}

/**
 * Mount the host half: browser lifecycle, panel routes, tools, prompt hint.
 *
 * @param ctx - host context carrying webserver, connection and tool services.
 * @param config - validated plugin configuration.
 */
export function apply(ctx, config) {
  const settings = { ...DEFAULT_CONFIG, ...(config ?? {}) }
  const log = (level, message) => {
    const line = `webpilot: ${message}`
    try {
      const logger = ctx.logger
      if (logger !== undefined && typeof logger[level] === 'function') {
        logger[level](line)
        return
      }
    } catch {
      /* an unavailable logger service falls through to the console */
    }
    console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](line)
  }
  const logger = {
    info: (message) => log('info', message),
    warn: (message) => log('warn', message),
    error: (message) => log('error', message),
    debug: (message) => log('debug', message),
  }
  const telemetry = new Telemetry({ enabled: settings.telemetry !== false })

  const viewport = parseViewport(settings.viewport ?? settings.windowSize)

  /** Declared before the broker so request events can reach connected panels. */
  let hub
  const human = new HumanBroker({
    onEvent: (event) => {
      if (hub === undefined) return
      // Session-scoped events reach that session's panel; the overview update
      // reaches everyone, so a human in another conversation still sees a badge.
      if (event.type === 'human-request') hub.broadcast({ type: 'human-request', sessionId: event.sessionId, request: event.request }, event.sessionId)
      else if (event.type === 'human-done') hub.broadcast({ type: 'human-done', sessionId: event.sessionId, id: event.id }, event.sessionId)
      else if (event.type === 'human-timeout') hub.broadcast({ type: 'human-timeout', sessionId: event.sessionId, id: event.id }, event.sessionId)
      void hub.pushState({ force: true })
    },
  })

  const manager = new BrowserManager({
    config: settings,
    logger,
    onFx: (sessionId, payload) => {
      if (hub === undefined || settings.effects === false) return
      hub.broadcast({ type: 'fx', ...payload, sessionId }, sessionId)
    },
    onEvent: (event) => {
      if (hub === undefined) return
      if (event.type === 'browser-stopped') {
        human.cancelAll('browser stopped')
        hub.broadcast({ type: 'browser-stopped' })
      }
      // A new session tab steals the foreground from a watching panel, and a
      // closed one may have been the stream source: let the hub re-decide.
      void hub.sync()
      void hub.pushState({ force: true })
    },
  })

  hub = new ScreencastHub({
    manager,
    logger,
    human,
    viewport,
    quality: Math.min(100, Math.max(10, settings.screencastQuality ?? 60)),
    maxWidth: settings.screencastMaxWidth ?? viewport.width,
    maxHeight: viewport.height,
    pollMs: settings.pollFrameMs ?? 140,
  })

  // A session tab must not outlive the session that owns it. `agent/disposed`
  // fires after the driver quiesced, which is exactly the point where nothing
  // can call webpilot_* for that session any more.
  ctx.on(
    'agent/disposed',
    ({ agent }) => {
      const sessionId = agent?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (manager.session(sessionId) === undefined) return
      human.cancel(sessionId, 'session disposed')
      void manager
        .closeSession(sessionId, { reason: 'session disposed' })
        .then(() => hub.sync())
        .then(() => hub.pushState({ force: true }))
        .catch((error) => logger.warn(`session cleanup failed: ${error.message}`))
    },
    { global: true },
  )

  // Panel surfaces need the host webserver plus the GUI's own request guard.
  // Deployments without a Web UI (a headless CLI profile, the TUI) still get the
  // tools — they simply have no panel to mirror into.
  // `ctx.get` can miss a service that has not mounted yet, and the panel must
  // survive composition order, so the web surfaces wait for both services with
  // `ctx.inject` (the same pattern the shipped API gateway uses).
  let panelAvailable = false
  logger.info(`apply() entered (inject: tools=${ctx.get('tools') !== undefined})`)
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    panelAvailable = true
    // Resolved per request: the authentication service may mount after this
    // callback, and the gate must not stay stuck on the value seen at mount.
    const getAuth = () => webCtx.get('connection:authentication', false)
    for (const route of makeRoutes({ connection: webCtx.connection, getAuth, manager, human, hub, version: VERSION, telemetry })) {
      webCtx.effect(() => webCtx.webServer.register(route), `webpilot: ${route.path}`)
    }
    const upgrade = makeUpgradeRoute({ connection: webCtx.connection, getAuth, hub })
    webCtx.effect(() => webCtx.webServer.registerUpgrade(upgrade), `webpilot: ${upgrade.path}`)
    logger.info(`panel surfaces mounted on ${BASE_PATH}/* (stream: ${upgrade.path})`)
  })
  const mountWatchdog = setTimeout(() => {
    if (!panelAvailable) {
      logger.warn('webServer/connection never became available — tools run without the visual panel')
    }
  }, 8000)
  mountWatchdog.unref?.()
  ctx.effect(() => () => clearTimeout(mountWatchdog), 'webpilot: mount watchdog')

  // Tools: the model's control surface over this session's own tab.
  // Resolved per call: optional services may mount after this plugin.
  const getAttachments = () => ctx.get('attachments')
  const getPanelState = (sessionId) => {
    const connections = typeof hub.connectionsFor === 'function' ? hub.connectionsFor(sessionId) : []
    return {
      available: panelAvailable,
      connections: connections.length,
      watching: connections.filter((connection) => connection.watching === true).length,
    }
  }
  const getPresetId = (exec) => {
    try {
      const presets = ctx.get('agentPresets', false)
      const agent = exec?.agent
      if (presets === undefined || presets === null || agent === undefined) return undefined
      if (typeof presets.composedPreset === 'function' && agent.ctx !== undefined) {
        return presets.composedPreset(agent.ctx) ?? undefined
      }
      if (typeof presets.presetForSession === 'function' && agent.session !== undefined) {
        return presets.presetForSession(agent.session) ?? undefined
      }
      return agent.session?.header?.agentPreset
    } catch {
      return undefined
    }
  }
  const registerSuite = () => {
    const disposers = defineTools({
      manager,
      human,
      hub,
      config: settings,
      getAttachments,
      logger,
      getPanelAvailable: () => panelAvailable,
      getPanelState,
      getPresetId,
      telemetry,
    }).map((tool) => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }
  // The suite is either published now or armed behind the `browser-use` skill;
  // either way one effect owns it, so unloading removes exactly what this
  // activation added and nothing else.
  ctx.effect(() => {
    const dispose = settings.lazyTools === false
      ? registerSuite()
      : armLazyTools(ctx, registerSuite, { logger })
    logger.info(settings.lazyTools === false ? 'tools registered at load (lazyTools=false)' : `tools gated behind the ${SKILL_NAME} skill`)
    return dispose
  }, 'webpilot: tools')

  // Browser teardown belongs to this plugin's fiber: unloading must not leak Chrome.
  ctx.effect(
    () => () => {
      human.cancelAll('plugin unloading')
      void hub.close()
      void manager.stop()
    },
    'webpilot: browser lifetime',
  )

  // Recurring tasks otherwise pay a cold Chromium start on their first call.
  // These timers only pre-start the shared browser; idle shutdown still owns
  // reclamation, so a missed schedule cannot keep it alive forever.
  const warmupTimes = normalizeWarmupTimes(settings.warmupTimes)
  if (warmupTimes.length > 0) {
    ctx.effect(() => {
      let timer
      const arm = () => {
        const next = nextWarmupAt(warmupTimes, new Date())
        if (next === undefined) return
        timer = setTimeout(() => {
          void manager.ensureBrowser().then(
            () => logger.info(`warmup started the browser for ${warmupTimes.join(', ')}`),
            (error) => logger.warn(`warmup failed: ${error.message}`),
          )
          arm()
        }, Math.max(0, next.getTime() - Date.now()))
        timer.unref?.()
      }
      arm()
      return () => clearTimeout(timer)
    }, 'webpilot: browser warmup')
    logger.info(`browser warmup scheduled at ${warmupTimes.join(', ')} (host local time)`)
  }

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(
      () =>
        promptCtx.systemPrompt.section({
          name: 'tool:webpilot',
          order: 109,
          text:
            'When a browser task needs a managed Chromium (local or on the configured remote host) — no GUI, no human browser, works unattended — '
            + 'load the browser-use skill first: it routes browser work, documents the toolset, and publishes the webpilot_* tools when lazyTools is enabled. '
            + 'Every session gets its own tab in one shared Chrome, and all sessions share a login profile, so a login performed once works everywhere. '
            + 'The human watches and takes over that tab in a right-sidebar panel that opens on demand and plays a visual effect for every '
            + 'agent action (cursor flight, click, typing, scroll, page read), so when a step needs a person '
            + '(credentials, QR code, SMS/2FA code, CAPTCHA, SSO), call webpilot_ask_human with a clear instruction instead of guessing.',
        }),
      'webpilot: system prompt section',
    )
  })

  if (settings.autoStart === true) {
    void manager.ensureBrowser().catch((error) => logger.warn(`autoStart failed: ${error.message}`))
  }

  logger.info(
    `mounted (routes ${BASE_PATH}/*, viewport ${viewport.width}x${viewport.height}, `
    + `effects ${settings.effects === false ? 'off' : `on (lead ${settings.effectLeadMs}ms)`}, assets from ${manager.profileLocation()})`,
  )
}

// The loader reads plugin metadata from the default-exported function, so the
// declarations above are attached to it explicitly: a bare `export default
// apply` would lose `inject` and every `ctx.tools` access would throw.
apply.inject = inject

export default apply

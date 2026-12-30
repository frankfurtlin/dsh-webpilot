# dsh-webpilot

**English** · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-1.15.0-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Platform](https://img.shields.io/badge/DSH-DeepSeek%20Harness-5b5ef7)](https://github.com/frankfurtlin/dsh-pocket)

A real Chrome that lives inside the DSH host: one tab per session, driven by `webpilot_*` tools, watched and taken over from the right sidebar.

![The WebPilot panel on example.com: live picture, address bar, spider-cursor effect and action log](docs/screenshots/hero.png)

## The problem

DSH agents run on machines without a display, and the sites they need are behind a login. Headless automation stops at the first step that needs a person: an SSO redirect, an SMS code, a QR code, an image captcha. Sending a screenshot to a chat window does not help either — the person still cannot click the page the agent is on.

## Quick example

A session that has to get past a cloud-console login:

```text
agent   webpilot_navigate("https://console.cloud.tencent.com")
        → Chrome starts, this session gets a tab, the sidebar panel opens

agent   webpilot_snapshot()
        → "登录 / Login" and a QR code: the page is behind a login wall

agent   webpilot_ask_human("Scan the QR code in the sidebar, then press Done.")
        → the tab is brought to the front for the person, the tool call waits

person  scans the code in the panel and presses 完成 / Done

agent   webpilot_snapshot()
        → the project list, three rows with clickable boxes
```

The login now lives in the shared Chrome profile, so the next session is already signed in.

## Install

Adding a plugin row is a startup-time change to the composition, and the `web` profile has no HMR. Restarting DSH also kills the agent turn that runs in the same process, so the installer has to run detached from the agent's process tree:

The commands below assume the checkout is at `/opt/dsh/dsh-webpilot` — substitute your own path if it lives elsewhere.

```sh
sudo systemd-run --unit=dsh-webpilot-install --collect --property=Type=oneshot \
  /bin/bash /opt/dsh/dsh-webpilot/scripts/install.sh
```

The script is idempotent: it backs up the profile manifest, registers the `link:` dependency and the bundle, creates the `node_modules` symlink, restarts the service, waits for the port, swaps the token cookie and probes `/api/dsh-webpilot/health`. On failure it rolls back (manifest and symlink) and restarts once more. The whole run is logged to `scripts/install.log`.

Without systemd, run it in its own process group so the agent's cgroup cannot kill it:

```sh
setsid nohup /bin/bash /opt/dsh/dsh-webpilot/scripts/install.sh >/dev/null 2>&1 &
```

Refresh the Web UI afterwards; the "WebPilot" entry appears in the right-sidebar guide page. No X server is required: `mode: auto` starts a private Xvfb and runs headed there, and falls back to `--headless=new` only if that fails.

Editing the manifest by hand instead: add `"dsh-webpilot": "link:/opt/dsh/dsh-webpilot"` to `dependencies`, append `"dsh-webpilot"` to the `dsh.profile.bundles` array, symlink the package under the profile's `node_modules/`, then restart. To uninstall (the Chrome profile and its logins survive; add `--purge` to delete them):

```sh
sudo systemd-run --unit=dsh-webpilot-uninstall --collect --property=Type=oneshot \
  /bin/bash /opt/dsh/dsh-webpilot/scripts/uninstall.sh
```

Requirements: DSH with a `web` profile (`dsh` engine `>= 0.1.5-rc.2`), Node.js `>= 22.19`, and Chrome or Chromium on the host. Xvfb and SwiftShader are optional, and only matter on a machine without a GPU or a display.

## Usage

The agent gets nineteen tools. `status` reports whether the browser is up and which tab this session owns. `navigate` opens a URL and returns a compact readiness receipt (`url/title/readyState/loading/incomplete/elapsedMs` plus a compact page state), with an 8s load budget by default. `snapshot` reads the page as numbered interactive elements (each with its `box`; absolute link `href`s only when `includeLinks:true`) plus visible text, and supports `mode:"compact"` and `mode:"diff"` (changed refs/text only). `look` returns an **annotated screenshot**: the same numbers drawn onto the image with a matching legend, so "click the 7th element" is visible in the picture and usable as an index — and it only numbers elements that are actually clickable, because anything behind an overlay is left out. `click`, `drag`, `type`, `press` and `scroll` act on it with real input events, so focus, hover and React/Vue controlled inputs behave like a human click. `navigate` always carries a compact first-screen `state`; `click`/`type` carry a compact `state` when the page changed. A stale ref is retried once only when the same document, frame, role/name, link target and row/control context match uniquely. `batch` runs up to 20 self-contained actions in one round trip; `diagnostics` reports console, network responses/failures and lightweight performance metrics. `screenshot` returns the page as an image with format/clip/scale/cap options. `wait` blocks until a selector or a piece of text appears (or disappears), default 5s. `ask_human` hands the tab to a person and blocks until they press Done. `tabs` and `use_tab` take over a tab the page opened by itself (OAuth popup, PDF viewer) — the tab appears in `newTabs` of the click that opened it. `close` closes the tab and leaves the profile alone.

Several details below exist because the plain click-and-type loop is not always enough:

- `snapshot` indexes **the whole page** even though it only prints a window of it, and takes `offset` / `maxElements` / `includeClickables` / `includeLinks`. A long settings form with sixty switches no longer hides the submit button behind element 80, and role-less clickable `<div>`s (portal dropdowns, custom menus) can be indexed on demand. Links omit their `href` by default to save context; pass `includeLinks:true` when a target only opens behind a tokenised URL. `mode:"diff"` compares the current page against the last tracked snapshot by stable ref and text line.
- `snapshot` sees **the whole page, not just its top document**: same-origin iframes (even nested) and open shadow roots are walked recursively, so a checkout form or editor embedded in a frame is indexed and clickable like the rest of the page; element boxes are reported in top-page coordinates, which is what `look` draws on. Cross-origin frames are **indexed too**: a frame with its own target gets attached to its CDP session (nested frames recursively), while an in-process cross-origin frame such as a `data:` URL is read through a `Page.createIsolatedWorld` context. Either way the boxes are translated into top-page coordinates (along the whole parent chain), and clicks are dispatched with the same parent-session input. `frames: {readable, unreadable, indexed, crossOrigin[]}` reports what could not be reached at all instead of silently dropping it.
- Element numbers are **stable refs, not positions**, kept in a page-side weak registry (`window.__webpilotRefs`) rather than injected DOM attributes: the visited page's DOM is never modified, `cloneNode` cannot copy a ref, and a number issued by one snapshot still names the same element after a re-render, a second snapshot, or a `look`. If the page really replaced or removed the node, the action fails as a stale ref (`元素 #7 已失效（stale ref）`) instead of silently clicking whatever moved into slot 7. `click` by text is the same: an ambiguous label is refused with the candidate refs listed, so "Save" no longer picks the first of twelve "Save" buttons. A page with more interactive elements than the 800-ref cap reports its true `total` plus `capped`, so the model never mistakes the cap for the whole page.
- `drag` presses, moves with the button held and releases, with eased intermediate steps — the only shape a slider CAPTCHA (Alibaba, Tencent, Meituan) accepts. Give it page coordinates (`x1,y1 → x2,y2`, usually read off a screenshot) or an element index plus `dx`/`dy`.
- `wait` replaces guessing `sleep` after an action: it polls for a CSS selector or visible text (default 5s, cap 120s) and returns what matched, or `matched:false` with a hint on timeout instead of throwing.
- `batch` accepts `{tool, args}` steps for `click`/`type`/`press`/`scroll`/`wait`/`drag` only (no `navigate`, `eval`, `screenshot`, `upload`); it stops at the first failure by default. `diagnostics` never captures headers, bodies or cookies and redacts URLs/credentials by default.
- `upload` only reads files under `uploadRoots` (default `~/workspace`, `~/Downloads` and the downloads directory). Sensitive paths (`.ssh`, `.aws`, DSH_HOME outside downloads, the Chrome profile, `.env*`, private keys/credential files, `/etc`, ...) are refused even inside an allowed root, and symlinks are resolved before the check. Add directories explicitly with `uploadRoots`; `/` is never a default. There is no size limit on an uploaded file.
- `type` accepts `replace: true`, which clears the field first. Without it `Input.insertText` appends, so re-entering a corrected value silently produces "oldvalue newvalue".
- `eval` runs a JS expression in the page and returns JSON. Reading `localStorage`, calling the site's own API with the logged-in session, or batching a hundred DOM actions in one round trip all beat screenshot-and-click. It runs with the page's own origin and cookies.
- `click` also accepts `x` / `y` for the case where the target only exists visually.
- Every acting tool (`click`, `type`, `press`, `drag`) is bracketed by a page-side probe: before the action, the target is checked for occlusion (`elementFromPoint`), `disabled` / `[inert]` and viewport position — a covered button is refused with the blocker's name instead of being "clicked" through an overlay; after the action, a MutationObserver plus the document identity decide whether the page **navigated**, **changed**, or did nothing, and that verdict comes back in the same result. `type` additionally reads the field back, because a controlled input can swallow the text without a single DOM mutation.

`ask_human` is built for the way QR logins actually fail: it re-requests an expired code before the human looks and every ten seconds while waiting, and its result carries a `loginState` probe (`loggedIn: true/false/null` plus the evidence — a login CTA still on screen, account navigation appearing, or new cookies landing).

For the human, the panel in the right sidebar is a live picture: CDP screencast into a canvas. It accepts mouse, wheel, keyboard and IME input and replays it into the tab the agent is using, so it is not a screenshot viewer. The address bar works: click it, type, press Enter. Back, forward and reload sit next to it. A status line reads `● LIVE`, `STANDBY` or `HUMAN-TAKEOVER`, and the bottom-left HUD logs every agent action. Effects — spider-cursor flight, click ripples, the drag trail (dashed route, growing stroke, DROP bracket at the release point), reading scanline, scroll bands — are painted on the panel's own overlay canvas, never injected into the visited page, and they respect `prefers-reduced-motion`.

Example prompts:

> Open https://example.com with webpilot_navigate, read the page with webpilot_snapshot, then click the first link.

> Open https://console.cloud.tencent.com. If it asks for a login, call webpilot_ask_human and ask me to scan the QR code.

Login state lives in `$DSH_HOME/webpilot/profile` by default and is shared by every session. `webpilot_close` and the idle shutdown do not touch it.

## Configuration

Override fields in the profile's patch layer. `config` replaces the whole key; it is not a deep merge:

```yaml
- id: webpilot
  config:
    mode: headless              # auto | headed | headless
    viewport: 1440x900          # page viewport, also the effect coordinate space
    idleShutdownMinutes: 30     # stop Chrome after N idle minutes; 0 = never
    idleTabMinutes: 30          # close other sessions' idle tabs; newest/watched stay; 0 = off
    maxTabs: 16                 # cap on open session tabs, LRU eviction; 0 = no cap
    effects: true               # false = the host stops emitting fx events
    effectLeadMs: 260           # time reserved for the animation before the action lands
    lazyTools: false            # true = publish the tools only after the browser-use skill gate
    navigateTimeoutMs: 8000     # load wait budget; per-call timeoutMs can override
    waitDefaultTimeoutMs: 5000  # default webpilot_wait budget
    snapshotLinks: false        # include link hrefs by default?
    actionReceipts: compact     # compact page state on click/type/navigate; off disables
    evalApprovalTimeoutSeconds: 15
    profileLock: true           # refuse a second local/remote owner of this profile
    uploadRoots: []             # upload allowlist; empty = ~/workspace, ~/Downloads, downloadsDir
    warmupTimes: []             # e.g. ['05:50', '11:50'] host-local pre-start times
    languages: 'zh-CN,zh,en'    # empty = inherit the host
    timezone: 'Asia/Shanghai'   # empty = inherit the host
    extraArgs:
      - --enable-unsafe-swiftshader
```

The fields below are the ones worth knowing. The full list is `DEFAULT_CONFIG` in `lib/index.js`.

| Field | Default | Meaning |
|---|---|---|
| `browserPath` | `''` | Chrome/Chromium binary; empty = auto-detect |
| `profileDir` | `''` | Persistent profile; empty = `$DSH_HOME/webpilot/profile` |
| `mode` | `auto` | Headed on a private Xvfb when possible, otherwise headless |
| `screen` / `windowSize` / `viewport` | `1440x900x24` / `1440x900` / `1440x900` | Virtual display, Chrome window, page viewport |
| `port` | `0` | Fixed DevTools port; 0 picks a free one |
| `startUrl` | `about:blank` | First URL of a new session tab |
| `snapshotMaxChars` / `maxElements` | `4000` / `80` | Snapshot text budget and element cap |
| `screencastQuality` / `screencastMaxWidth` | `60` / `1440` | Panel picture quality and stream width |
| `askHumanTimeoutSeconds` | `600` | Default budget for `webpilot_ask_human` |
| `idleShutdownMinutes` | `10` | Stop Chrome after N idle minutes; 0 keeps it alive |
| `idleTabMinutes` | `30` | Close tabs of sessions idle for N minutes while another session keeps the browser alive. The newest tab and the watched tab are kept; a closed tab reopens at its last URL on the session's next call. `0` = off |
| `downloadsDir` | `''` | Where downloads are written; empty = `<DSH_HOME>/webpilot/downloads`, next to the profile |
| `uploadRoots` | `[]` | Directories `webpilot_upload` may read (absolute; `~/` expands). Empty = `~/workspace`, `~/Downloads` and `downloadsDir`. Sensitive paths are still refused; no upload size cap (product decision pending) |
| `maxTabs` | `16` | Cap on open session tabs. When a new session needs a tab and the cap is reached, the least recently used tab is closed and reopened at its last URL on the session's next call. `0` = no cap |
| `autoStart` / `startTimeoutMs` | `false` / `20000` | Start with the host; wait for the DevTools endpoint |
| `effects` / `effectLeadMs` / `lazyTools` | `true` / `260` / `false` | Panel effects, their lead time, tool gating |
| `evalPolicy` | `ask` | `ask` = a person approves the first `webpilot_eval` in a session; `allow` = never ask; `deny` = the tool always refuses |
| `evalApprovalTimeoutSeconds` / `evalApprovalGraceMs` | `15` / `3000` | Approval window, and how long to wait for a just-opened panel to subscribe |
| `overrides.sessions` / `overrides.presets` | `{}` / `{}` | Per-session or per-preset tool policy overrides (`evalPolicy`, timeouts, receipts, links, snapshot limits); session wins |
| `allowedHosts` | `[]` | Hosts `webpilot_navigate` may open (exact or subdomain). Empty = unrestricted; a redirect off the list is closed and reported |
| `navigateTimeoutMs` / `waitDefaultTimeoutMs` | `8000` / `5000` | Navigation load budget and default wait budget (ms) |
| `snapshotLinks` | `false` | Include link `href`s by default; available per call |
| `actionReceipts` | `compact` | Attach compact `state` to click/type/navigate receipts; `off` disables |
| `profileLock` | `true` | Refuse a second owner of the same local profile / remote container |
| `attachPort` | `0` | Attach to an existing loopback CDP browser instead of launching; mutually exclusive with `remote` |
| `warmupTimes` | `[]` | Host-local `HH:MM` times to pre-start the shared browser |
| `telemetry` | `true` | Per-tool latency/chars/error counters exposed on authenticated `/health` |

`languages` and `timezone` matter for sites you log into. Headless Chrome answers `en-US` and `Etc/Unknown` (offset 0); if the account sits in UTC+8, a browser that reports UTC is one of the strongest bot-wall signals. `mode: auto` with Xvfb also reports a real 1440x900 screen (headless says 800x600), and WebGL needs the SwiftShader fallback.

The installer reads `DSH_PROFILE_DIR` (default `~/.dsh/profiles/web`), `DSH_SERVICE` (default `deepseek-harness`), and `DSH_WEB_HOST` / `DSH_WEB_PORT` (default `127.0.0.1:3080`). The plugin reads `DSH_HOME`. It also links the bundled `skills/browser-use` into `$DSH_HOME/skills/browser-use` unless a real directory or a valid symlink to another skill already exists there; the uninstaller removes only a link pointing at this package.

### Remote browser runtime

Set `remote` to run Chromium on another Linux host over SSH while DSH and every WebPilot tool stay here:

```yaml
- id: webpilot
  config:
    remote:
      host: 10.1.12.12
      port: 2222
      user: root
      # optional: baseDir=/srv/webpilot-remote, container=webpilot-remote,
      # image=webpilot-remote:bookworm, cdpPort=9222, memory=2300m, cpus=1.5
```

The remote host needs SSH key auth, Docker, and the Chromium image built from `remote/Dockerfile`
(Debian 12 — CentOS 7's glibc is too old for current Chromium). Each browser instance opens an SSH
ControlMaster with a loopback CDP forward and starts one container mounting
`<baseDir>/{profile,downloads,uploads}` at `/profile`, `/downloads`, `/uploads`; stopping the browser
closes both. `webpilot_upload` still takes local paths (inside `uploadRoots`, as above) and stages the files remotely (keeping names,
including non-ASCII); downloads are pulled back into `downloadsDir`. Remote mode is always headless and
`profileDir` reports the remote host profile. Remove the `remote` block to return to local Chrome.
The image's entrypoint clears stale tab-session snapshots on every start; `LANG=C.UTF-8` is forced
because Chromium otherwise drops non-ASCII upload paths (Chromium issue 40719293). Remote Chrome also
runs with `--disable-component-update`; each start prunes the unused component/speech/translate
directories from `<baseDir>/profile`. The plugin owns the container without Docker's `--rm`, so
`<baseDir>/logs/remote-browser.log` keeps a small start/stop/failure record and
`<baseDir>/logs/last-chrome.log` holds the last container log capture. `status.remote.logsDir` exposes
that directory; login data (Cookies, Local State, Local Storage, IndexedDB) is never pruned.

Only one runtime may own a profile/container: local mode writes `profile.lock` beside the profile
(pid/host/token), remote mode takes `<baseDir>/browser.lock` with a one-minute heartbeat and a
five-minute stale window. A live lock returns `PROFILE_IN_USE` instead of killing the running
browser; `profileLock:false` disables this guard.

### Attach to an existing Chrome

`attachPort: 9222` (instead of `remote`) connects to an existing Chrome/Chromium DevTools endpoint on
loopback. WebPilot only attaches: it never launches or closes that browser, and `stop()` only detaches
(the user's profile is never deleted). The endpoint is powerful browser control, so keep it on
loopback or behind an SSH tunnel. Recent Chrome versions require a non-default `--user-data-dir` to
open a debugging port. `remote` and `attachPort` are mutually exclusive.

### Warm up scheduled runs

`warmupTimes: ['05:50', '11:50', '17:50', '23:50']` pre-starts the shared browser at those host-local
times so a scheduled task's first navigation does not pay a cold start. `idleShutdownMinutes` still
closes the browser after the task window.

## DSH compatibility

The panel HTTP routes and the `/stream` WebSocket upgrade share DSH's login gate: `connection.requestRejection(req)` on DSH ≤ 0.3, and `connection.isTrustedRequest(req)` followed by `connection:authentication.authenticate(req)` on DSH 0.4+ (read lazily with `ctx.get('connection:authentication', false)`). Untrusted Host/Origin gets 403, an unauthenticated request gets 401, and missing services or a failed check are rejected with 401.


## What it doesn't do

- It is not a remote desktop. Native dialogs, file pickers and browser chrome are outside the panel.
- It cannot pass a silent bot wall. A person can solve an interactive challenge in the panel, but a managed challenge that never shows a human-solvable step is a hard stop (for example `zh.minecraft.wiki`), and the plugin reports it instead of pretending.
- It does not isolate identities. Sessions are isolated by page state, not by login: all sessions share one profile and therefore one set of logins. That is the product, and also its main risk.
- It does not keep the browser running forever. Chrome stops after `idleShutdownMinutes` (default 10) and open tabs go with it; the profile and logins stay.
- It does not keep every tab open. Open tabs are capped by `maxTabs` (default 16); the least recently used one is closed when a new session needs a tab, and it comes back at its last URL. In addition, `idleTabMinutes` (default 30) closes a session's tab after that many minutes without a tool call while other sessions keep the browser active; the newest and watched tabs are kept. Without these the count only rises — one host reached ~340 tabs / 330 Chrome processes and swapped itself into a load average of 204.
- It cannot see a long page at once. `snapshot` truncates text (4000 characters by default) and lists at most 80 elements, so long pages need scrolling or a second snapshot.
- It cannot inject tools into old sessions. Tools are published per session; sessions created before installation may not see `webpilot_*` until they are restarted.

## Tests

Two levels, both dependency-free:

- `npm test` — 89 pure unit tests (`node:test`): address normalization, the stale-ref message, effect-box filtering, the hand-over state machine, snapshot projection/diff, policy overrides, telemetry, profile leases, warmup, diagnostics redaction, upload path policy, action receipts/batch and the tool-schema budget. No Chrome, no DSH; this is what CI runs.
- `TZ=Asia/Shanghai node e2e/backend-smoke.mjs` — the host half against a real Chrome over raw CDP (182 assertions): navigation, effect order, real clicks, drag, wait, `look`, the ref contract (a re-render keeps every ref, a vanished one is refused as stale), and the `ask_human` hand-over.
- `TZ=Asia/Shanghai node e2e/remote-smoke.mjs` — the same host half against a real Chromium on a remote SSH/Docker host: 72 assertions covering compact navigation receipts, diagnostics/redaction, links/diff, action receipts, batch, fast eval refusal, screenshot options, stale recovery, lease contention, attach mode, restart persistence and profile cleanup.
- `TZ=Asia/Shanghai node e2e/run-all.mjs` — the five-step acceptance on an isolated dev instance (`:3090`, `DSH_HOME=~/workspace/.dsh-dev`, never production): host smoke, HTTP routes, sidebar auto-reveal, address bar, and one real agent turn. Prerequisites are in [e2e/README.md](e2e/README.md).

## Docs

The Chinese README is the full reference: [README.zh-CN.md](README.zh-CN.md). Sections worth opening:

- **能力**: the full tool table and every panel detail.
- **配置**: the complete configuration surface and the environment variables.
- **验收**: the recorded e2e and production runs, with screenshots.
- **安全**: the security model in full.
- **与上游的关系 / 许可**: what this fork changes and where the code came from.

Design and engineering notes are in [docs/RESEARCH.md](docs/RESEARCH.md), [docs/INTERFACE.md](docs/INTERFACE.md) and [docs/HANDOFF.md](docs/HANDOFF.md); the e2e harness is described in [e2e/README.md](e2e/README.md), and release notes are in [CHANGELOG.md](CHANGELOG.md). To re-run everything: `node e2e/run-all.mjs` (isolated dev instance on port 3090, never touches production), or a single script such as `node e2e/backend-smoke.mjs`.

## Contributing

Issues and pull requests are welcome. Run the e2e suite before sending a patch, keep the change small, and check with the maintainer before adding a runtime dependency: the fork is deliberately dependency-light, with a hand-written CDP client.

## License

MIT — see [LICENSE](LICENSE). This is a vendored fork of [`imroc/dsh-embedded-browser`](https://github.com/imroc/dsh-embedded-browser) v0.3.0 (MIT). The upstream README is kept at [docs/UPSTREAM-README.zh.md](docs/UPSTREAM-README.zh.md), and `LICENSE` keeps the upstream copyright notice (`Copyright (c) 2026 roc`); this repository adds no separate copyright line.

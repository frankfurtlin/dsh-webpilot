/**
 * Remote Chromium runtime for dsh-webpilot.
 *
 * A remote target is one Chromium container on another Linux host, reached
 * over SSH. One `RemoteBrowserHost` exists for the lifetime of one browser
 * instance: it keeps an SSH ControlMaster (with a local CDP port forward),
 * starts the container on demand, and moves uploads/downloads over the same
 * connection. The DSH host keeps the CDP client and every WebPilot tool; only
 * the browser process and its profile live remotely.
 *
 * Everything the remote Chromium sees is inside the container:
 *   `/profile`   persistent Chrome profile (bind-mounted from the host)
 *   `/downloads` Chrome download directory (bind-mounted)
 *   `/uploads`   files staged by webpilot_upload (bind-mounted)
 *
 * @module dsh-webpilot/remote
 */

import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, rmSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Defaults that match the image and the tencentOS deployment. */
const REMOTE_DEFAULTS = {
  user: 'root',
  port: 22,
  cdpPort: 9222,
  baseDir: '/srv/webpilot-remote',
  container: 'webpilot-remote',
  image: 'webpilot-remote:bookworm',
  memory: '2300m',
  cpus: '1.5',
}

/** Paths inside the browser container; the Dockerfile defines the same set. */
const CONTAINER_PATHS = {
  profile: '/profile',
  downloads: '/downloads',
  uploads: '/uploads',
}

/** A 4-digit version is the only thing needed to build a clean UA. */
const CHROMIUM_VERSION_CACHE = new Map()

/**
 * Component/speech/translate downloads that a headless automation profile never
 * uses. Component updates are disabled in remote mode (`buildChromeArgs`), and
 * these directories are pruned on every start so an old profile shrinks too.
 * Login state lives in Cookies/Local State/Local Storage/IndexedDB and is kept.
 */
export const PRUNABLE_PROFILE_DIRS = [
  'component_crx_cache',
  'SODA',
  'SODALanguagePacks',
  'TranslateKit',
  'WasmTtsEngine',
  'OnDeviceHeadSuggestModel',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Quote one value for a POSIX remote shell. */
export function shellQuote(value) {
  const text = String(value)
  if (text !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text
  return `'${text.replace(/'/g, `'\\''`)}'`
}

function requireText(value, name, fallback) {
  const raw = value === undefined || value === null ? fallback : value
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error(`${name} must not be empty`)
  if (/\s/.test(text)) throw new Error(`${name} must not contain whitespace`)
  return text
}

function portNumber(value, name, fallback) {
  const port = Number(value ?? fallback)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a TCP port between 1 and 65535`)
  }
  return port
}

/**
 * Parse the plugin's `remote` config into one normalized target.
 *
 * @param input - `null`/missing/`{enabled:false}` means local mode.
 * @returns normalized target, or undefined for local mode.
 */
export function normalizeRemoteConfig(input) {
  if (input === undefined || input === null || input === false) return undefined
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('remote config must be an object with a host (or null for local mode)')
  }
  if (input.enabled === false) return undefined

  const host = requireText(input.host, 'remote.host')
  const user = requireText(input.user, 'remote.user', REMOTE_DEFAULTS.user)
  const port = portNumber(input.port, 'remote.port', REMOTE_DEFAULTS.port)
  const cdpPort = portNumber(input.cdpPort, 'remote.cdpPort', REMOTE_DEFAULTS.cdpPort)
  const baseDir = requireText(input.baseDir, 'remote.baseDir', REMOTE_DEFAULTS.baseDir).replace(/\/+$/, '')
  if (!isAbsolute(baseDir)) throw new Error('remote.baseDir must be an absolute path')
  const container = requireText(input.container, 'remote.container', REMOTE_DEFAULTS.container)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) {
    throw new Error('remote.container must be a Docker container name')
  }
  const image = requireText(input.image, 'remote.image', REMOTE_DEFAULTS.image)
  if (!/^[A-Za-z0-9][A-Za-z0-9_./:@-]*$/.test(image)) throw new Error('remote.image must be a Docker image reference')
  const memory = requireText(input.memory, 'remote.memory', REMOTE_DEFAULTS.memory)
  if (!/^\d+[kmg]?$/i.test(memory)) throw new Error('remote.memory must look like 2300m or 2g')
  const cpus = requireText(input.cpus, 'remote.cpus', REMOTE_DEFAULTS.cpus)
  if (!/^\d+(?:\.\d+)?$/.test(cpus)) throw new Error('remote.cpus must be a number such as 1.5')

  return {
    host,
    user,
    port,
    cdpPort,
    baseDir,
    container,
    image,
    memory,
    cpus,
    profilePath: CONTAINER_PATHS.profile,
    downloadsPath: CONTAINER_PATHS.downloads,
    uploadsPath: CONTAINER_PATHS.uploads,
    profileHostDir: `${baseDir}/profile`,
    downloadsHostDir: `${baseDir}/downloads`,
    uploadsHostDir: `${baseDir}/uploads`,
    logsHostDir: `${baseDir}/logs`,
    target: `${user}@${host}`,
    label: `remote:${user}@${host}:${port}`,
  }
}

/**
 * One remote browser instance: SSH master + forwarded CDP + Docker container.
 */
export class RemoteBrowserHost {
  /**
   * @param options - normalized target plus an optional logger.
   */
  constructor({ target, logger }) {
    this.target = target
    this.logger = logger
    this.socket = undefined
    this.master = undefined
    this.masterExit = undefined
    this.opening = false
    this.started = false
    this.closing = false
    this.version = undefined
    this._stopping = undefined
    /** Remote container/profile lease `{ dir, token }`; released on stop. */
    this.lease = undefined
    this.leaseTimer = undefined
  }

  _sshArgs(command, { direct = false } = {}) {
    const args = [
      '-p', String(this.target.port),
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
    ]
    if (!direct) args.push('-S', this.socket)
    args.push(this.target.target, command)
    return args
  }

  /** Run one command on the remote host, optionally through the ControlMaster. */
  _run(command, { timeoutMs = 30_000, allowFailure = false, direct = false } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const child = spawn('ssh', this._sshArgs(command, { direct }), { stdio: ['ignore', 'pipe', 'pipe'] })
      const finish = (error, result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error !== undefined) reject(error)
        else resolve(result)
      }
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 500).unref?.()
        finish(new Error(`remote command timed out after ${timeoutMs}ms: ${command.slice(0, 180)}`))
      }, timeoutMs)
      timer.unref?.()
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 200_000) stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 20_000) stderr += chunk
      })
      child.on('error', (error) => finish(error))
      child.on('close', (code, signal) => {
        if (timedOut) return
        const result = { code: code ?? -1, signal: signal ?? null, stdout: stdout.trim(), stderr: stderr.trim() }
        if (result.code !== 0 && !allowFailure) {
          finish(new Error(`remote command failed (exit ${result.code}): ${result.stderr || result.stdout || command.slice(0, 180)}`))
          return
        }
        finish(undefined, result)
      })
    })
  }

  _masterStderr() {
    return (this.masterStderr ?? '').trim().slice(-1_000)
  }

  /**
   * Best-effort lifecycle line on the remote host. DSH's own plugin logger is
   * not always visible in journald, and `--rm` used to discard container logs;
   * this file is the small persistent audit trail for start/stop/failure.
   */
  async _logLifecycle(action, detail = '', { direct = false } = {}) {
    const target = this.target
    const line = `${new Date().toISOString()} ${action}${detail === '' ? '' : ` ${detail}`}`
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 600)
    const command = `mkdir -p ${shellQuote(target.logsHostDir)} && printf '%s\\n' ${shellQuote(line)} >> ${shellQuote(`${target.logsHostDir}/remote-browser.log`)}`
    await this._run(command, { allowFailure: true, timeoutMs: 5_000, direct }).catch(() => {})
  }

  async _waitForMaster(timeoutMs = 12_000) {
    const deadline = Date.now() + timeoutMs
    let lastError
    while (Date.now() < deadline) {
      if (this.masterExit !== undefined) {
        const detail = this._masterStderr()
        throw new Error(`ssh tunnel exited (code=${this.masterExit.code ?? 'null'} signal=${this.masterExit.signal ?? 'null'})${detail ? `: ${detail}` : ''}`)
      }
      if (this.socket !== undefined && existsSync(this.socket)) {
        try {
          await this._run('true', { timeoutMs: 1_500 })
          return
        } catch (error) {
          lastError = error
        }
      }
      await sleep(100)
    }
    throw new Error(`ssh tunnel was not ready after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`)
  }

  async _openTunnel(localPort) {
    if (this.master !== undefined || this.opening) throw new Error('remote SSH tunnel is already open')
    this.opening = true
    this.masterExit = undefined
    this.masterStderr = ''
    this.socket = join(tmpdir(), `wp-ssh-${process.pid}-${randomBytes(4).toString('hex')}.sock`)
    const args = [
      '-M', '-N',
      '-S', this.socket,
      '-o', 'ControlMaster=yes',
      '-o', 'ControlPersist=no',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-p', String(this.target.port),
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${this.target.cdpPort}`,
      this.target.target,
    ]
    const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    this.master = child
    child.stderr.on('data', (chunk) => {
      if (this.masterStderr.length < 8_000) this.masterStderr += chunk
    })
    child.on('error', (error) => {
      this.masterExit = { code: null, signal: null, error: error.message }
    })
    child.on('exit', (code, signal) => {
      if (this.master === child) {
        this.masterExit = { code: code ?? null, signal: signal ?? null }
        if (!this.closing && this.started) {
          this.logger?.warn?.(`remote ssh tunnel exited unexpectedly (code=${code} signal=${signal})`)
        }
      }
    })
    try {
      await this._waitForMaster()
    } catch (error) {
      await this._closeTunnel()
      throw error
    } finally {
      this.opening = false
    }
  }

  async _closeTunnel() {
    const child = this.master
    this.master = undefined
    this.closing = true
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          resolve()
        }, 1_500)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      child.kill('SIGTERM')
      await exited.catch(() => {})
    }
    this.closing = false
    if (this.socket !== undefined) {
      try {
        rmSync(this.socket, { force: true })
      } catch {
        /* socket already gone */
      }
      this.socket = undefined
    }
    this.masterExit = undefined
  }

  /** Ensure the image is present and read its Chromium version (cached). */
  async chromiumVersion() {
    if (this.version !== undefined) return this.version
    const key = `${this.target.host}:${this.target.port}/${this.target.image}`
    if (CHROMIUM_VERSION_CACHE.has(key)) {
      this.version = CHROMIUM_VERSION_CACHE.get(key)
      return this.version
    }
    const { stdout } = await this._run(
      `docker run --rm --entrypoint /usr/bin/chromium ${shellQuote(this.target.image)} --version`,
      { timeoutMs: 30_000 },
    )
    const match = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(stdout)
    if (match === null) throw new Error(`cannot read remote Chromium version from: ${stdout.slice(0, 200) || '(empty)'}`)
    this.version = { version: match[0], major: Number(match[1]) }
    CHROMIUM_VERSION_CACHE.set(key, this.version)
    return this.version
  }

  /**
   * Claim the remote container/profile with an atomic mkdir on the remote host.
   * A fresh lock (refreshed every minute) is never stolen. Only a lock whose
   * directory has not been touched for five minutes is reclaimed, and the
   * takeover itself is serialized through a short-lived guard directory so two
   * starters cannot both delete and recreate the lock.
   */
  async _acquireLease() {
    const target = this.target
    const dir = `${target.baseDir}/browser.lock`
    const token = randomBytes(12).toString('hex')
    const q = shellQuote
    // An owner that has not refreshed for 5 minutes is from a dead DSH
    // process; a live process touches both the owner file and the lock
    // directory every minute. A fresh lock is never stolen, even if the
    // container has not finished starting yet.
    const command = `mkdir -p ${q(target.baseDir)}; L=${q(dir)}; G="$L.takeover"; if mkdir "$L" 2>/dev/null; then printf '%s' ${q(token)} > "$L/owner"; echo acquired; else if [ -n "$(find "$L" -mmin +5 -print -quit 2>/dev/null)" ]; then if [ -d "$G" ] && [ -n "$(find "$G" -mmin +5 -print -quit 2>/dev/null)" ]; then rm -rf "$G"; fi; if mkdir "$G" 2>/dev/null; then if [ -n "$(find "$L" -mmin +5 -print -quit 2>/dev/null)" ]; then rm -rf "$L"; fi; if mkdir "$L" 2>/dev/null; then printf '%s' ${q(token)} > "$L/owner"; echo acquired; else echo in-use; fi; rmdir "$G" 2>/dev/null || rm -rf "$G" 2>/dev/null || true; else echo in-use; fi; else echo in-use; fi; fi`
    const result = await this._run(command, { timeoutMs: 20_000, allowFailure: true })
    if (!/\bacquired\b/.test(result.stdout)) {
      const detail = String(result.stderr || result.stdout || '').trim().slice(0, 300)
      const error = new Error(
        `remote browser is already in use (container ${target.container}, lock ${dir})`
        + `${result.code !== 0 ? ` [lock command exit ${result.code}${detail === '' ? '' : `: ${detail}`}]` : ''}; stop the owning runtime first`,
      )
      error.code = 'PROFILE_IN_USE'
      throw error
    }
    this.lease = { dir, token }
    clearInterval(this.leaseTimer)
    this.leaseTimer = setInterval(() => {
      if (this.lease === undefined) return
      // Refresh both files: the owner proves who holds it, and the directory
      // mtime is what `find "$L" -mmin +5` checks for a dead owner.
      void this._run(
        `touch ${shellQuote(`${this.lease.dir}/owner`)} ${shellQuote(this.lease.dir)}`,
        { allowFailure: true, timeoutMs: 5_000 },
      ).catch(() => {})
    }, 60_000)
    this.leaseTimer.unref?.()
    return this.lease
  }

  /** Remove only this instance's remote lock, using the tunnel or directly. */
  async _releaseLease({ direct = false } = {}) {
    const lease = this.lease
    if (lease === undefined) return
    this.lease = undefined
    clearInterval(this.leaseTimer)
    this.leaseTimer = undefined
    const command = `if [ "$(cat ${shellQuote(`${lease.dir}/owner`)} 2>/dev/null)" = ${shellQuote(lease.token)} ]; then rm -rf ${shellQuote(lease.dir)}; fi`
    await this._run(command, { timeoutMs: 5_000, allowFailure: true, direct }).catch(() => {})
  }

  /**
   * Start the SSH tunnel and one Chromium container.
   *
   * @param options - local port to forward, remote env, and a builder called
   *   with the remote Chromium version to produce the Chrome argv.
   */
  async start({ localPort, env = {}, buildArgs, lock = true }) {
    if (this.started) throw new Error('remote browser is already running')
    if (typeof buildArgs !== 'function') throw new Error('remote browser start requires buildArgs(version)')
    await this._openTunnel(localPort)
    try {
      if (lock !== false) await this._acquireLease()
      const target = this.target
      const lastChromeLog = `${target.logsHostDir}/last-chrome.log`
      const prunable = PRUNABLE_PROFILE_DIRS.map((name) => `${target.profileHostDir}/${name}`)
      const preflight = [
        `mkdir -p ${shellQuote(target.profileHostDir)} ${shellQuote(target.downloadsHostDir)} ${shellQuote(target.uploadsHostDir)} ${shellQuote(target.logsHostDir)}`,
        `rm -rf -- ${prunable.map(shellQuote).join(' ')}`,
        // Keep a stale container's last logs before removing it (crash/DSH kill).
        `if docker inspect ${shellQuote(target.container)} >/dev/null 2>&1; then { printf '=== %s stale container ===\\n' "$(date -u +%FT%TZ 2>/dev/null || date)"; docker logs --tail 80 ${shellQuote(target.container)} 2>&1 || true; } > ${shellQuote(lastChromeLog)}; docker rm -f ${shellQuote(target.container)} >/dev/null 2>&1 || true; fi`,
        // Old staged uploads are not needed after a day; downloads are fetched
        // and removed on completion, so only upload staging needs pruning.
        `find ${shellQuote(target.uploadsHostDir)} -mindepth 1 -maxdepth 1 -type d -mtime +1 -exec rm -rf -- {} +`,
      ].join('; ')
      await this._run(preflight, { timeoutMs: 20_000 })
      const version = await this.chromiumVersion()
      const chromeArgs = buildArgs(version)
      if (!Array.isArray(chromeArgs) || chromeArgs.some((arg) => typeof arg !== 'string')) {
        throw new Error('remote buildArgs must return an array of strings')
      }

      // No `--rm`: Docker would auto-remove the container while our explicit
      // `docker rm -f` is racing it (dockerd "removal already in progress").
      // The plugin owns removal in stop(), and a crashed container stays for
      // post-mortem until the next start's preflight captures and removes it.
      const docker = [
        'docker', 'run', '-d',
        '--name', target.container,
        '--init',
        '--network', 'host',
        '--memory', target.memory,
        '--memory-swap', target.memory,
        '--cpus', target.cpus,
      ]
      // Chromium converts file paths through mbstowcs()/wcrtomb(), so a C/POSIX
      // locale silently rejects any non-ASCII upload path (Chromium issue
      // 40719293). Debian's base image has C.UTF-8 available; force it for the
      // browser so Chinese file names reach file inputs with name and bytes.
      const containerEnv = { LANG: 'C.UTF-8', ...env }
      for (const [key, value] of Object.entries(containerEnv)) {
        if (value === undefined || value === null || value === '') continue
        docker.push('-e', `${key}=${value}`)
      }
      docker.push(
        '-v', `${target.profileHostDir}:${target.profilePath}`,
        '-v', `${target.downloadsHostDir}:${target.downloadsPath}`,
        '-v', `${target.uploadsHostDir}:${target.uploadsPath}`,
        target.image,
        '/usr/bin/chromium',
        ...chromeArgs,
      )
      this.started = true
      await this._run(docker.map(shellQuote).join(' '), { timeoutMs: 30_000 })
      await this._logLifecycle(
        'start',
        `container=${target.container} host=${target.host} cdp=${target.cdpPort} local=${localPort} version=${version.version}`,
      )
      this.logger?.info?.(
        `remote browser container started (container=${target.container} host=${target.host} cdp=${target.cdpPort} local=${localPort} version=${version.version})`,
      )
      return version
    } catch (error) {
      const detail = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 300)
      await this._logLifecycle('start-failed', `error=${detail}`).catch(() => {})
      await this.stop({ reason: 'start-failed' }).catch(() => {})
      throw error
    }
  }

  /**
   * Stop the container and close the tunnel.
   *
   * @param options - purgeProfile removes the host-side persistent profile;
   *   reason is recorded in the remote lifecycle log.
   */
  async stop({ purgeProfile = false, reason = 'stop' } = {}) {
    if (this._stopping !== undefined) return this._stopping
    this._stopping = this._doStop({ purgeProfile, reason }).finally(() => {
      this._stopping = undefined
    })
    return this._stopping
  }

  async _doStop({ purgeProfile, reason }) {
    const target = this.target
    const masterAlive = this.master !== undefined && this.masterExit === undefined
    const lastChromeLog = `${target.logsHostDir}/last-chrome.log`
    const capture = `mkdir -p ${shellQuote(target.logsHostDir)}; if docker inspect ${shellQuote(target.container)} >/dev/null 2>&1; then { printf '=== %s stop reason=%s ===\\n' "$(date -u +%FT%TZ 2>/dev/null || date)" ${shellQuote(reason)}; docker logs --tail 120 ${shellQuote(target.container)} 2>&1 || true; } > ${shellQuote(lastChromeLog)}; docker rm -f ${shellQuote(target.container)} >/dev/null 2>&1 || true; fi`
    if (masterAlive) {
      if (this.started) {
        await this._run(capture, { allowFailure: true, timeoutMs: 15_000 }).catch(() => {})
        await this._logLifecycle('stop', `reason=${reason}${purgeProfile ? ' purgeProfile=1' : ''}`)
      }
      if (purgeProfile) {
        await this._run(`rm -rf -- ${shellQuote(target.profileHostDir)}`, { allowFailure: true, timeoutMs: 15_000 }).catch(() => {})
      }
    } else if (this.started || purgeProfile) {
      // The tunnel died first (network blip or DSH bug). One direct best-effort
      // command cleans the orphan so the next start is not blocked by its name.
      const cleanup = [
        capture,
        ...(purgeProfile ? [`rm -rf -- ${shellQuote(target.profileHostDir)}`] : []),
      ].join('; ')
      await this._run(cleanup, { allowFailure: true, timeoutMs: 10_000, direct: true }).catch(() => {})
      if (this.started) {
        await this._logLifecycle('stop', `reason=${reason}${purgeProfile ? ' purgeProfile=1' : ''} direct=1`, { direct: true })
      }
    }
    await this._releaseLease({ direct: !masterAlive })
    this.started = false
    await this._closeTunnel()
  }

  /** Copy one local file to the remote host (arbitrary bytes and names). */
  _copyToRemote(localPath, remoteHostPath) {
    return new Promise((resolve, reject) => {
      let settled = false
      let stderr = ''
      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error !== undefined) reject(error)
        else resolve()
      }
      const child = spawn('ssh', this._sshArgs(`cat > ${shellQuote(remoteHostPath)}`), {
        stdio: ['pipe', 'ignore', 'pipe'],
      })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        finish(new Error(`remote upload timed out: ${localPath}`))
      }, 300_000)
      timer.unref?.()
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 8_000) stderr += chunk
      })
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') finish(error)
      })
      child.on('error', (error) => finish(error))
      child.on('close', (code) => {
        if (code === 0) finish(undefined)
        else finish(new Error(`remote upload failed (exit ${code}): ${stderr.trim() || localPath}`))
      })
      const input = createReadStream(localPath)
      input.on('error', (error) => {
        child.kill('SIGTERM')
        finish(error)
      })
      input.pipe(child.stdin)
    })
  }

  /** Copy one remote file back to a local path. */
  async fetchFile(remoteHostPath, localPath) {
    await mkdir(dirname(localPath), { recursive: true })
    return new Promise((resolve, reject) => {
      let settled = false
      let stderr = ''
      let code = undefined
      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error !== undefined) reject(error)
        else resolve()
      }
      const child = spawn('ssh', this._sshArgs(`cat -- ${shellQuote(remoteHostPath)}`), {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const output = createWriteStream(localPath, { mode: 0o600 })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        output.destroy()
        finish(new Error(`remote download timed out: ${remoteHostPath}`))
      }, 300_000)
      timer.unref?.()
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 8_000) stderr += chunk
      })
      output.on('error', (error) => {
        child.kill('SIGTERM')
        finish(error)
      })
      child.on('error', (error) => {
        output.destroy()
        finish(error)
      })
      child.on('close', (exitCode) => {
        code = exitCode
        if (exitCode !== 0) {
          output.destroy()
          finish(new Error(`remote download failed (exit ${exitCode}): ${stderr.trim() || remoteHostPath}`))
        }
      })
      output.on('finish', () => {
        if (code === 0) finish(undefined)
        else if (code === undefined) {
          // The stream can finish just before the child's close event; wait for it.
          child.once('close', (exitCode) => {
            if (exitCode === 0) finish(undefined)
            else finish(new Error(`remote download failed (exit ${exitCode}): ${stderr.trim() || remoteHostPath}`))
          })
        }
      })
      child.stdout.pipe(output)
    })
  }

  /** Remove one remote file (best effort). */
  async removeFile(remoteHostPath) {
    await this._run(`rm -f -- ${shellQuote(remoteHostPath)}`, { allowFailure: true, timeoutMs: 10_000 }).catch(() => {})
  }

  /**
   * Stage local files in the remote uploads directory and return the paths the
   * remote Chromium sees. Each file gets its own directory so duplicate base
   * names and names with spaces/quotes keep working.
   */
  async stageUpload(localPaths) {
    const batch = `up-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const items = localPaths.map((local, index) => {
      const name = basename(local) || `file-${index}`
      const dir = `${this.target.uploadsHostDir}/${batch}/${index}`
      return {
        local,
        dir,
        hostPath: `${dir}/${name}`,
        containerPath: `${this.target.uploadsPath}/${batch}/${index}/${name}`,
      }
    })
    await this._run(`mkdir -p ${items.map((item) => shellQuote(item.dir)).join(' ')}`, { timeoutMs: 15_000 })
    for (const item of items) await this._copyToRemote(item.local, item.hostPath)
    return items.map((item) => item.containerPath)
  }

  /** Read the last container logs for an error message; returns '' when unavailable. */
  async containerLogs(lines = 25) {
    if (this.master === undefined || this.masterExit !== undefined) return ''
    try {
      const { stdout, stderr } = await this._run(
        `docker logs --tail ${Number(lines) || 25} ${shellQuote(this.target.container)} 2>&1`,
        { allowFailure: true, timeoutMs: 5_000 },
      )
      return `${stdout}\n${stderr}`.trim()
    } catch {
      return ''
    }
  }
}

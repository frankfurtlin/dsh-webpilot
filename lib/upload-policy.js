/**
 * Path policy for `webpilot_upload`.
 *
 * Upload is the plugin's main host-file exfiltration surface: an agent (possibly
 * steered by page text) names an absolute local path and the file goes into the
 * page or the remote upload staging area. This module keeps that capability
 * useful for ordinary work without letting it read anything on the machine:
 *
 * - `webpilot_upload` may only read files under explicit `uploadRoots`. Empty
 *   config uses conservative defaults: `~/workspace`, `~/Downloads` and the
 *   configured downloads directory. `/` is never a default.
 * - Obvious secrets are refused even inside an allowed root: SSH/AWS/GnuPG/Kube
 *   style directories, DSH_HOME outside the downloads directory, the browser
 *   profile, system config directories, `.env*`, private keys and credential
 *   files. Symlinks are resolved, so a link inside the workspace cannot smuggle
 *   out `/etc/passwd` or `~/.ssh/id_rsa`.
 * - Ops can widen or narrow roots with `uploadRoots` (absolute paths, `~/`
 *   expands). That is an explicit configuration decision, not a default.
 *
 * The validator is intentionally separate from Chrome/CDP so the whole policy
 * is unit-testable without a browser.
 *
 * @module dsh-webpilot/upload-policy
 */

import { realpath, stat as statOf } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'

/** Directories that hold credentials or private keys wherever they appear. */
const DENIED_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.docker',
  '.password-store',
  '.1password',
])

/** Multi-segment credential directories, checked relative to any parent. */
const DENIED_SEQUENCES = [
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['.config', 'hub'],
  ['.config', 'op'],
  ['.local', 'share', 'keyrings'],
]

/** Files that are credentials regardless of where they live. */
const DENIED_BASENAMES = new Set([
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.pgpass',
  '.npmrc',
  '.pypirc',
  '.htpasswd',
  '.my.cnf',
  '.bash_history',
  '.zsh_history',
  '.python_history',
  '.node_repl_history',
  '.viminfo',
  '.lesshst',
  'credentials',
  '.credentials',
  '.credentials.yaml',
  '.credentials.yml',
  'token.json',
  'secrets.json',
])

/** Extensions that normally carry private key material. */
const DENIED_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk', '.kdbx', '.gpg', '.ovpn']

/** System locations that never need to be uploaded by a browser agent. */
const DENIED_SYSTEM_DIRS = ['/etc', '/proc', '/sys', '/dev', '/boot', '/run', '/var/lib', '/var/log']

/** Resolve `~/...` like the other path config fields do. */
function expandHome(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

/** Canonical path when it exists; otherwise the lexical absolute path. */
async function canonicalPath(value) {
  try {
    return await realpath(value)
  } catch {
    return resolve(value)
  }
}

/** True when `candidate` is `root` or lies below it. */
function isInside(candidate, root) {
  if (candidate === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return candidate.startsWith(prefix)
}

/** True when the path's segments contain the sequence. */
function hasSequence(segments, sequence) {
  outer: for (let index = 0; index <= segments.length - sequence.length; index += 1) {
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (segments[index + offset] !== sequence[offset]) continue outer
    }
    return true
  }
  return false
}

/**
 * Default allowlist roots when `uploadRoots` is empty/omitted.
 *
 * Kept deliberately narrow: the common workspace directory, the browser's own
 * downloads directory, and the conventional `~/Downloads` inbox. Anything else
 * requires an explicit `uploadRoots` entry.
 */
export function defaultUploadRoots({ home = homedir(), downloadsDir } = {}) {
  const resolvedHome = resolve(home)
  const resolvedDownloads = resolve(downloadsDir ?? join(resolvedHome, '.dsh', 'webpilot', 'downloads'))
  const roots = [join(resolvedHome, 'workspace'), join(resolvedHome, 'Downloads'), resolvedDownloads]
  return [...new Set(roots)]
}

/**
 * The effective allowlist roots: `uploadRoots` when configured, otherwise the
 * conservative defaults. Configured entries must be absolute (after `~/`
 * expansion); an invalid entry is a configuration error, not a fallback to
 * unrestricted access.
 */
export function resolveUploadRoots({ uploadRoots, home, downloadsDir } = {}) {
  const resolvedHome = resolve(home ?? homedir())
  if (Array.isArray(uploadRoots) && uploadRoots.length > 0) {
    const roots = []
    for (const entry of uploadRoots) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw new Error('uploadRoots 只能包含非空的绝对路径字符串')
      }
      const expanded = expandHome(entry.trim(), resolvedHome)
      if (!isAbsolute(expanded)) {
        throw new Error(`uploadRoots 里的路径必须是绝对路径（或 ~/ 开头）：${entry}`)
      }
      roots.push(resolve(expanded))
    }
    return [...new Set(roots)]
  }
  return defaultUploadRoots({ home: resolvedHome, downloadsDir })
}

/** Why the path is sensitive, if it is. */
export function uploadPathSensitivity(absPath, context) {
  const candidate = resolve(absPath)

  for (const directory of DENIED_SYSTEM_DIRS) {
    if (isInside(candidate, directory)) return `系统目录 ${directory}`
  }

  const segments = candidate.split(sep).filter((part) => part !== '')
  const lowerSegments = segments.map((part) => part.toLowerCase())
  for (const segment of lowerSegments) {
    if (DENIED_SEGMENTS.has(segment)) return `凭据目录 ${segment}`
  }
  for (const sequence of DENIED_SEQUENCES) {
    if (hasSequence(lowerSegments, sequence)) return `凭据目录 ${sequence.join('/')}`
  }

  const name = basename(candidate)
  const lowerName = name.toLowerCase()
  if (lowerName === '.env' || (lowerName.startsWith('.env.') && !/\.(example|sample|template)$/.test(lowerName))) {
    return '环境文件 .env'
  }
  if (DENIED_BASENAMES.has(lowerName)) return `凭据文件 ${name}`
  if (/^(?:\.)?credentials(?:\.(?:json|ya?ml))?$/i.test(name)) return `凭据文件 ${name}`
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?$/i.test(name) && !name.toLowerCase().endsWith('.pub')) {
    return `私钥文件 ${name}`
  }
  if (/(?:^|[-_])service[-_]?account.*\.json$/i.test(name)) return `服务账号凭据 ${name}`
  if (/^client[_-]?secret.*\.json$/i.test(name)) return `OAuth 凭据 ${name}`
  if (DENIED_EXTENSIONS.some((extension) => lowerName.endsWith(extension))) return `密钥/凭据扩展名 ${name}`

  if (context?.dshHome !== undefined && isInside(candidate, context.dshHome)) {
    const downloads = context.downloadsDir === undefined ? undefined : resolve(context.downloadsDir)
    if (downloads === undefined || !isInside(candidate, downloads)) {
      return 'DSH_HOME（凭据/会话/profile）'
    }
  }
  if (context?.profileDir !== undefined && isInside(candidate, resolve(context.profileDir))) {
    return 'Chrome profile（登录态）'
  }
  return undefined
}

/** Build the normalized context used by path checks. */
function normalizeContext(options = {}) {
  const home = resolve(options.home ?? homedir())
  const dshHome = resolve(options.dshHome ?? process.env.DSH_HOME ?? join(home, '.dsh'))
  const downloadsDir = resolve(options.downloadsDir ?? join(dshHome, 'webpilot', 'downloads'))
  const profileDir = resolve(options.profileDir ?? join(dshHome, 'webpilot', 'profile'))
  return { home, dshHome, downloadsDir, profileDir }
}

/**
 * Resolve and validate upload paths.
 *
 * Returns `{ input, realPath }` entries in caller order. Throws an Error with a
 * clear, model-readable message for a missing/non-file path, a path outside the
 * allowed roots, or a sensitive path. Both the provided path and its symlink
 * target (realpath) are checked.
 *
 * @param {string[]} paths - host file paths (absolute, `~/` accepted)
 * @param {object} options - `{ uploadRoots, home, dshHome, downloadsDir, profileDir }`
 */
export async function resolveUploadPaths(paths, options = {}) {
  const context = normalizeContext(options)
  const roots = resolveUploadRoots({
    uploadRoots: options.uploadRoots,
    home: context.home,
    downloadsDir: context.downloadsDir,
  })
  const canonicalRoots = await Promise.all(roots.map((root) => canonicalPath(root)))
  const canonicalContext = {
    ...context,
    dshHome: await canonicalPath(context.dshHome),
    downloadsDir: await canonicalPath(context.downloadsDir),
    profileDir: await canonicalPath(context.profileDir),
  }

  const list = Array.isArray(paths) ? paths : [paths]
  const resolved = []
  for (const rawInput of list) {
    const input = String(rawInput ?? '')
    if (input === '') throw new Error('webpilot_upload 需要至少一个文件路径')
    const expanded = expandHome(input, context.home)
    if (!isAbsolute(expanded)) throw new Error(`webpilot_upload 需要绝对路径：${input}`)
    const lexical = resolve(expanded)
    const deniedLexical = uploadPathSensitivity(lexical, context)
    if (deniedLexical !== undefined) {
      throw new Error(`webpilot_upload 拒绝读取敏感路径：${input}（${deniedLexical}）`)
    }

    let realPath
    try {
      realPath = await realpath(lexical)
    } catch {
      throw new Error(`文件不存在：${input}`)
    }
    const deniedReal = uploadPathSensitivity(realPath, canonicalContext)
    if (deniedReal !== undefined) {
      throw new Error(`webpilot_upload 拒绝读取敏感路径：${input}（${deniedReal}）`)
    }
    if (!canonicalRoots.some((root) => isInside(realPath, root))) {
      throw new Error(
        `webpilot_upload 不允许读取该路径：${input}（uploadRoots：${roots.join('、')}）。` +
          '请把文件放到允许目录，或在插件配置 uploadRoots 显式加入该目录',
      )
    }
    const stat = await statOf(realPath).catch(() => null)
    if (stat === null) throw new Error(`文件不存在：${input}`)
    if (!stat.isFile()) throw new Error(`不是普通文件：${input}`)
    resolved.push({ input, realPath })
  }
  return resolved
}

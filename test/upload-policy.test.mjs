/**
 * The upload path allowlist/sensitive-path policy (`lib/upload-policy.js`).
 * Pure filesystem logic: no Chrome, no DSH, no network.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { BrowserManager } from '../lib/browser.js'
import { defaultUploadRoots, resolveUploadPaths, resolveUploadRoots } from '../lib/upload-policy.js'

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'webpilot-upload-policy-')))
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(home, 'workspace')
  const downloadsDir = join(dshHome, 'webpilot', 'downloads')
  const profileDir = join(dshHome, 'webpilot', 'profile')
  await mkdir(workspace, { recursive: true })
  await mkdir(downloadsDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  return { base, home, dshHome, workspace, downloadsDir, profileDir }
}

async function touch(path, content = 'x') {
  await writeFile(path, content)
  return path
}

test('default roots stay conservative: workspace, ~/Downloads and the downloads dir', () => {
  const roots = defaultUploadRoots({ home: '/home/me', downloadsDir: '/home/me/.dsh/webpilot/downloads' })
  assert.deepEqual(roots, ['/home/me/workspace', '/home/me/Downloads', '/home/me/.dsh/webpilot/downloads'])
  assert.ok(!roots.includes('/'))
  assert.ok(!roots.includes('/home/me'))

  const configured = resolveUploadRoots({ uploadRoots: ['~/work', '/srv/files'], home: '/home/me' })
  assert.deepEqual(configured, ['/home/me/work', '/srv/files'])
  assert.throws(() => resolveUploadRoots({ uploadRoots: ['relative/dir'], home: '/home/me' }), /绝对路径/)
})

test('files inside a default root pass; files outside every root fail closed', async () => {
  const fx = await fixture()
  try {
    const allowed = await touch(join(fx.workspace, 'report.txt'))
    const downloaded = await touch(join(fx.downloadsDir, 'invoice.txt'))
    const outside = await touch(join(fx.base, 'outside.txt'))
    const options = { home: fx.home, dshHome: fx.dshHome, downloadsDir: fx.downloadsDir, profileDir: fx.profileDir }

    const ok = await resolveUploadPaths([allowed, downloaded], options)
    assert.deepEqual(ok.map((entry) => entry.input), [allowed, downloaded])
    assert.equal(ok[0].realPath, allowed)

    await assert.rejects(resolveUploadPaths([outside], options), /uploadRoots/)
    await assert.rejects(resolveUploadPaths(['relative.txt'], options), /绝对路径/)
    await assert.rejects(resolveUploadPaths([join(fx.workspace, 'missing.txt')], options), /文件不存在/)
    await assert.rejects(resolveUploadPaths([fx.workspace], options), /不是普通文件/)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('explicit uploadRoots replaces the defaults and expands ~', async () => {
  const fx = await fixture()
  try {
    const work = join(fx.home, 'work')
    await mkdir(work, { recursive: true })
    const file = await touch(join(work, 'asset.bin'))
    const workspaceFile = await touch(join(fx.workspace, 'old.txt'))
    const options = {
      uploadRoots: ['~/work'],
      home: fx.home,
      dshHome: fx.dshHome,
      downloadsDir: fx.downloadsDir,
      profileDir: fx.profileDir,
    }
    const ok = await resolveUploadPaths(['~/work/asset.bin'], options)
    assert.equal(ok[0].realPath, file)
    await assert.rejects(resolveUploadPaths([workspaceFile], options), /uploadRoots/)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('sensitive files are refused even inside an allowed root', async () => {
  const fx = await fixture()
  try {
    const options = {
      uploadRoots: [fx.workspace],
      home: fx.home,
      dshHome: fx.dshHome,
      downloadsDir: fx.downloadsDir,
      profileDir: fx.profileDir,
    }
    const cases = [
      [join(fx.workspace, '.ssh', 'id_ed25519'), '.ssh'],
      [join(fx.workspace, '.aws', 'credentials'), '.aws'],
      [join(fx.workspace, '.env'), '.env'],
      [join(fx.workspace, '.env.production'), '.env'],
      [join(fx.workspace, '.npmrc'), '凭据'],
      [join(fx.workspace, 'id_rsa'), '私钥'],
      [join(fx.workspace, 'service-account-prod.json'), '服务账号'],
      [join(fx.workspace, 'server.pem'), '密钥'],
      [join(fx.workspace, '.config', 'gcloud', 'credentials.db'), 'gcloud'],
    ]
    for (const [path, reason] of cases) {
      await mkdir(dirname(path), { recursive: true })
      await touch(path, 'secret')
      await assert.rejects(resolveUploadPaths([path], options), new RegExp(`敏感路径.*${reason}`), path)
    }

    // Harmless look-alikes stay usable.
    const example = await touch(join(fx.workspace, '.env.example'), 'KEY=value')
    const publicKey = await touch(join(fx.workspace, 'id_rsa.pub'), 'ssh-rsa AAA')
    await resolveUploadPaths([example, publicKey], options)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('DSH_HOME and the Chrome profile are refused except the downloads subtree', async () => {
  const fx = await fixture()
  try {
    const credential = await touch(join(fx.dshHome, '.credentials.yaml'), 'token: x')
    const session = await touch(join(fx.dshHome, 'random.txt'), 'private')
    await mkdir(join(fx.profileDir, 'Default'), { recursive: true })
    const profileFile = await touch(join(fx.profileDir, 'Default', 'Cookies'), 'cookie')
    const download = await touch(join(fx.downloadsDir, 'report.pdf'), 'pdf')
    const options = {
      uploadRoots: [fx.dshHome],
      home: fx.home,
      dshHome: fx.dshHome,
      downloadsDir: fx.downloadsDir,
      profileDir: fx.profileDir,
    }
    await assert.rejects(resolveUploadPaths([credential], options), /敏感路径/)
    await assert.rejects(resolveUploadPaths([session], options), /DSH_HOME/)
    await assert.rejects(resolveUploadPaths([profileFile], options), /敏感路径/)
    const ok = await resolveUploadPaths([download], options)
    assert.equal(ok[0].realPath, download)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('symlinks cannot escape the allowlist or reach sensitive targets', async () => {
  const fx = await fixture()
  try {
    const outside = await touch(join(fx.base, 'outside.txt'), 'outside')
    const secretDir = join(fx.home, '.ssh')
    await mkdir(secretDir, { recursive: true })
    const secret = await touch(join(secretDir, 'id_rsa'), 'private')
    const escape = join(fx.workspace, 'escape.txt')
    const toSecret = join(fx.workspace, 'to-secret')
    await symlink(outside, escape)
    await symlink(secret, toSecret)
    const options = {
      home: fx.home,
      dshHome: fx.dshHome,
      downloadsDir: fx.downloadsDir,
      profileDir: fx.profileDir,
    }
    await assert.rejects(resolveUploadPaths([escape], options), /uploadRoots/)
    await assert.rejects(resolveUploadPaths([toSecret], options), /敏感路径/)

    const inner = await touch(join(fx.workspace, 'inner.txt'))
    const innerLink = join(fx.workspace, 'inner-link.txt')
    await symlink(inner, innerLink)
    const ok = await resolveUploadPaths([innerLink], options)
    assert.equal(ok[0].realPath, inner)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('system configuration directories stay refused even when / is an explicit root', async () => {
  const fx = await fixture()
  try {
    const options = {
      uploadRoots: ['/'],
      home: fx.home,
      dshHome: fx.dshHome,
      downloadsDir: fx.downloadsDir,
      profileDir: fx.profileDir,
    }
    await assert.rejects(resolveUploadPaths(['/etc/hostname'], options), /系统目录 \/etc/)
    const ok = await resolveUploadPaths([await touch(join(fx.workspace, 'ok.txt'))], options)
    assert.ok(ok[0].realPath.endsWith('ok.txt'))
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('BrowserManager upload/dropFiles reject disallowed paths before starting Chrome', async () => {
  const fx = await fixture()
  try {
    const manager = new BrowserManager({
      config: {
        uploadRoots: [fx.workspace],
        profileDir: fx.profileDir,
        downloadsDir: fx.downloadsDir,
        effects: false,
      },
      logger: {},
      onFx: () => {},
      onEvent: () => {},
    })
    const outside = await touch(join(fx.base, 'outside.txt'))
    const secret = join(fx.workspace, '.env')
    await touch(secret)

    await assert.rejects(manager.upload('s1', {}, [outside]), /uploadRoots/)
    await assert.rejects(manager.dropFiles('s1', { x: 1, y: 1 }, [outside]), /uploadRoots/)
    await assert.rejects(manager.upload('s1', {}, [secret]), /敏感路径/)
    const status = await manager.status()
    assert.equal(status.running, false, 'invalid uploads must not launch the browser')
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

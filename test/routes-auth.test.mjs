/**
 * Route auth gate tests: the panel HTTP routes and the /stream upgrade must
 * accept both DSH authentication generations.
 *
 * - DSH <= 0.3: connection.requestRejection(req)
 * - DSH 0.4+:   connection.isTrustedRequest(req) + connection:authentication.authenticate(req)
 *
 * These tests only use fake request/response objects; no browser or DSH process.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { BASE_PATH, makeRoutes, makeUpgradeRoute } from '../lib/routes.js'

const manager = {
  executable: '/usr/bin/chromium',
  mode: 'headless',
  profileDir: () => '/tmp/profile',
  status: async () => ({ running: false, mode: 'headless', sessions: 0, profileDir: '/tmp/profile', remote: null }),
  listSessions: () => [],
  ensureSession: async () => {},
  closeSession: async () => true,
}
const human = {
  snapshot: () => null,
  snapshotAll: () => [],
  cancel() {},
  done: () => true,
}
const hub = {
  watched: null,
  pollers: new Map(),
  connections: new Map(),
  connectionsFor: () => [],
  framesDropped: 0,
  pushState: async () => {},
  sync: async () => {},
  attach() {},
}

function buildRoutes(connection, auth) {
  return makeRoutes({ connection, auth, manager, human, hub, version: 'test' })
}

function healthRoute(routes) {
  const route = routes.find((item) => item.path === `${BASE_PATH}/health`)
  assert.ok(route, 'health route exists')
  return route
}

function fakeResponse() {
  return {
    status: undefined,
    body: '',
    writeHead(status) { this.status = status },
    end(chunk) { this.body += chunk ?? '' },
  }
}

async function requestHealth(connection, auth) {
  const res = fakeResponse()
  await healthRoute(buildRoutes(connection, auth)).handler(
    { method: 'GET', url: `${BASE_PATH}/health` },
    res,
  )
  return res
}

test('legacy DSH ≤ 0.3: requestRejection 401/403/undefined', async () => {
  const denied = await requestHealth({ requestRejection: () => 401 }, undefined)
  assert.equal(denied.status, 401)
  assert.equal(denied.body, 'unauthorized')

  const forbidden = await requestHealth({ requestRejection: () => 403 }, undefined)
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body, 'forbidden')

  const allowed = await requestHealth({ requestRejection: () => undefined }, undefined)
  assert.equal(allowed.status, 200)
  assert.equal(JSON.parse(allowed.body).ok, true)
})

test('DSH 0.4+: isTrustedRequest + connection:authentication.authenticate', async () => {
  const connection = {
    admit() { throw new Error('admit() must not be called without the authentication inject') },
    isTrustedRequest: () => true,
  }
  const auth = {
    authenticate: () => ({ peer: { id: 'owner' } }),
  }
  const allowed = await requestHealth(connection, auth)
  assert.equal(allowed.status, 200)
  assert.equal(JSON.parse(allowed.body).ok, true)

  const untrusted = await requestHealth(
    { ...connection, isTrustedRequest: () => false },
    { authenticate() { throw new Error('must not authenticate an untrusted request') } },
  )
  assert.equal(untrusted.status, 403)

  const unauthenticated = await requestHealth(connection, {
    authenticate: () => ({ rejection: 401 }),
  })
  assert.equal(unauthenticated.status, 401)

  const missingAuth = await requestHealth(connection, undefined)
  assert.equal(missingAuth.status, 401)
})

test('no usable connection service fails closed with 401', async () => {
  const response = await requestHealth(undefined, undefined)
  assert.equal(response.status, 401)
})

test('the /stream upgrade shares the same dual-generation gate', () => {
  const upgrade = makeUpgradeRoute({ connection: { requestRejection: () => 401 }, auth: undefined, hub })
  const socket = {
    written: '',
    destroyed: false,
    write(chunk) { this.written += chunk },
    destroy() { this.destroyed = true },
  }
  upgrade.handler({ url: `${BASE_PATH}/stream?session=s1` }, socket)
  assert.match(socket.written, /^HTTP\/1\.1 401 Unauthorized/)
  assert.equal(socket.destroyed, true)

  const modern = makeUpgradeRoute({
    connection: { admit() {}, isTrustedRequest: () => false },
    auth: { authenticate() { throw new Error('must not authenticate an untrusted request') } },
    hub,
  })
  const modernSocket = {
    written: '',
    destroyed: false,
    write(chunk) { this.written += chunk },
    destroy() { this.destroyed = true },
  }
  modern.handler({ url: `${BASE_PATH}/stream?session=s1` }, modernSocket)
  assert.match(modernSocket.written, /^HTTP\/1\.1 403 Forbidden/)
  assert.equal(modernSocket.destroyed, true)
})

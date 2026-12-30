/**
 * Route auth gate tests: the panel HTTP routes and the /stream upgrade must
 * accept both DSH authentication generations and fail closed on everything else.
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

function buildRoutes(gate) {
  return makeRoutes({ ...gate, manager, human, hub, version: 'test' })
}

function routeOf(gate, path) {
  const route = buildRoutes(gate).find((item) => item.path === `${BASE_PATH}${path}`)
  assert.ok(route, `${path} route exists`)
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

async function requestHealth(gate = {}) {
  const res = fakeResponse()
  await routeOf(gate, '/health').handler(
    { method: 'GET', url: `${BASE_PATH}/health` },
    res,
  )
  return res
}

test('legacy DSH ≤ 0.3: requestRejection 401/403/undefined', async () => {
  const denied = await requestHealth({ connection: { requestRejection: () => 401 } })
  assert.equal(denied.status, 401)
  assert.equal(denied.body, 'unauthorized')

  const forbidden = await requestHealth({ connection: { requestRejection: () => 403 } })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body, 'forbidden')

  const allowed = await requestHealth({ connection: { requestRejection: () => undefined } })
  assert.equal(allowed.status, 200)
  assert.equal(JSON.parse(allowed.body).ok, true)
})

test('legacy DSH ≤ 0.3: exceptions and non-status answers fail closed', async () => {
  const thrown = await requestHealth({
    connection: { requestRejection() { throw new Error('connection gone') } },
  })
  assert.equal(thrown.status, 401)
  assert.equal(thrown.body, 'unauthorized')

  for (const value of [null, false, true, '401', {}, 200, 700, Promise.resolve(undefined)]) {
    const res = await requestHealth({ connection: { requestRejection: () => value } })
    assert.equal(res.status, 401, `requestRejection() -> ${String(value)} must fail closed`)
  }
})

test('DSH 0.4+: trusted request with a peer is admitted', async () => {
  const allowed = await requestHealth({
    connection: { isTrustedRequest: () => true },
    auth: { authenticate: () => ({ peer: { id: 'owner' } }) },
  })
  assert.equal(allowed.status, 200)
  assert.equal(JSON.parse(allowed.body).ok, true)
})

test('DSH 0.4+: connection.admit is not a version marker and is never called', async () => {
  const missing = await requestHealth({
    connection: { admit() {} },
    auth: { authenticate: () => ({ peer: {} }) },
  })
  assert.equal(missing.status, 401, 'a connection without isTrustedRequest is not DSH 0.4+')

  let admitted = 0
  const allowed = await requestHealth({
    connection: { admit() { admitted += 1 }, isTrustedRequest: () => true },
    auth: { authenticate: () => ({ peer: {} }) },
  })
  assert.equal(allowed.status, 200)
  assert.equal(admitted, 0)
})

test('DSH 0.4+: only a strict true from isTrustedRequest is trusted', async () => {
  for (const value of [false, undefined, null, 1, 'true', {}]) {
    let authCalls = 0
    const res = await requestHealth({
      connection: { isTrustedRequest: () => value },
      getAuth: () => {
        authCalls += 1
        return { authenticate: () => ({ peer: {} }) }
      },
    })
    assert.equal(res.status, 403, `isTrustedRequest() -> ${String(value)} must be 403`)
    assert.equal(res.body, 'forbidden')
    assert.equal(authCalls, 0, 'an untrusted request must not reach authenticate')
  }
})

test('DSH 0.4+: a connection without isTrustedRequest fails closed with 401', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: undefined }]) {
    const res = await requestHealth({ connection, auth: { authenticate: () => ({ peer: {} }) } })
    assert.equal(res.status, 401, `connection ${JSON.stringify(connection)} must fail closed`)
  }
})

test('DSH 0.4+: a missing authentication service fails closed with 401', async () => {
  const connection = { isTrustedRequest: () => true }
  for (const gate of [
    { connection },
    { connection, auth: null },
    { connection, auth: {} },
    { connection, auth: { authenticate: 'not-a-function' } },
    { connection, getAuth: () => false },
    { connection, getAuth: () => undefined },
  ]) {
    const res = await requestHealth(gate)
    assert.equal(res.status, 401)
  }
})

test('DSH 0.4+: a throwing authenticate fails closed with 401', async () => {
  const res = await requestHealth({
    connection: { isTrustedRequest: () => true },
    auth: { authenticate() { throw new Error('authentication backend down') } },
  })
  assert.equal(res.status, 401)
  assert.equal(res.body, 'unauthorized')
})

test('DSH 0.4+: malformed authenticate results fail closed with 401', async () => {
  const connection = { isTrustedRequest: () => true }
  const results = [
    ['undefined', undefined],
    ['null', null],
    ['empty object', {}],
    ['array', []],
    ['non-object', 'peer'],
    ['number', 42],
    ['boolean', true],
    ['promise', Promise.resolve({ peer: { id: 'owner' } })],
    ['string rejection', { rejection: '401' }],
    ['null rejection', { rejection: null }],
    ['NaN rejection', { rejection: Number.NaN }],
    ['2xx rejection', { rejection: 200 }],
    ['out-of-range rejection', { rejection: 700 }],
    ['function', () => ({ peer: {} })],
  ]
  for (const [label, admission] of results) {
    const res = await requestHealth({ connection, auth: { authenticate: () => admission } })
    assert.equal(res.status, 401, `${label} must fail closed`)
  }
})

test('DSH 0.4+: a numeric rejection is used as the response status', async () => {
  const connection = { isTrustedRequest: () => true }
  for (const status of [401, 403, 503]) {
    const res = await requestHealth({ connection, auth: { authenticate: () => ({ rejection: status }) } })
    assert.equal(res.status, status)
  }
  const both = await requestHealth({
    connection,
    auth: { authenticate: () => ({ rejection: 503, peer: { id: 'owner' } }) },
  })
  assert.equal(both.status, 503, 'rejection wins over a peer')

  const oddWithPeer = await requestHealth({
    connection,
    auth: { authenticate: () => ({ rejection: 200, peer: { id: 'owner' } }) },
  })
  assert.equal(oddWithPeer.status, 401, 'an invalid numeric rejection still rejects')
})

test('DSH 0.4+: an admission with peer is allowed', async () => {
  const res = await requestHealth({
    connection: { isTrustedRequest: () => true },
    auth: { authenticate: () => ({ peer: { id: 'owner', trusted: false } }) },
  })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).ok, true)

  const undefinedPeer = await requestHealth({
    connection: { isTrustedRequest: () => true },
    auth: { authenticate: () => ({ peer: undefined }) },
  })
  assert.equal(undefinedPeer.status, 200)
})

test('DSH 0.4+: connection:authentication is read lazily on every request', async () => {
  const connection = { isTrustedRequest: () => true }
  let service
  let lookups = 0
  const gate = {
    connection,
    getAuth: () => {
      lookups += 1
      return service
    },
  }

  const beforeMount = await requestHealth(gate)
  assert.equal(beforeMount.status, 401)
  assert.equal(lookups, 1)

  service = { authenticate: () => ({ peer: { id: 'owner' } }) }
  const afterMount = await requestHealth(gate)
  assert.equal(afterMount.status, 200)
  assert.equal(lookups, 2)

  service = { authenticate: () => ({ rejection: 401 }) }
  const afterRevoke = await requestHealth(gate)
  assert.equal(afterRevoke.status, 401)
  assert.equal(lookups, 3)
})

test('DSH 0.4+: a throwing authentication lookup fails closed with 401', async () => {
  const res = await requestHealth({
    connection: { isTrustedRequest: () => true },
    getAuth: () => { throw new Error('service lookup failed') },
  })
  assert.equal(res.status, 401)
})

function fakeSocket() {
  return {
    written: '',
    destroyed: false,
    write(chunk) { this.written += chunk },
    destroy() { this.destroyed = true },
  }
}

function runUpgrade(gate, url = `${BASE_PATH}/stream?session=s1`) {
  const socket = fakeSocket()
  makeUpgradeRoute({ ...gate, hub }).handler({ url }, socket)
  return socket
}

test('the /stream upgrade shares the same dual-generation gate', () => {
  const legacy = runUpgrade({ connection: { requestRejection: () => 401 } })
  assert.match(legacy.written, /^HTTP\/1\.1 401 Unauthorized/)
  assert.equal(legacy.destroyed, true)

  const untrusted = runUpgrade({
    connection: { admit() {}, isTrustedRequest: () => false },
    auth: { authenticate() { throw new Error('must not authenticate an untrusted request') } },
  })
  assert.match(untrusted.written, /^HTTP\/1\.1 403 Forbidden/)
  assert.equal(untrusted.destroyed, true)

  const missingTrust = runUpgrade({
    connection: { admit() {} },
    auth: { authenticate: () => ({ peer: {} }) },
  })
  assert.match(missingTrust.written, /^HTTP\/1\.1 401 Unauthorized/)
  assert.equal(missingTrust.destroyed, true)

  const missingAuth = runUpgrade({ connection: { isTrustedRequest: () => true } })
  assert.match(missingAuth.written, /^HTTP\/1\.1 401 Unauthorized/)

  const thrown = runUpgrade({
    connection: { isTrustedRequest: () => true },
    auth: { authenticate() { throw new Error('boom') } },
  })
  assert.match(thrown.written, /^HTTP\/1\.1 401 Unauthorized/)

  const rejected = runUpgrade({
    connection: { isTrustedRequest: () => true },
    auth: { authenticate: () => ({ rejection: 503 }) },
  })
  assert.match(rejected.written, /^HTTP\/1\.1 503 /)
})

test('the /stream upgrade admits a trusted peer and reads auth lazily', () => {
  // Without a session the allowed upgrade gets 400 before touching ws.js,
  // which is how these tests prove the auth gate passed.
  let service
  let lookups = 0
  const gate = {
    connection: { isTrustedRequest: () => true },
    getAuth: () => {
      lookups += 1
      return service
    },
  }

  const beforeMount = runUpgrade(gate, `${BASE_PATH}/stream`)
  assert.match(beforeMount.written, /^HTTP\/1\.1 401 Unauthorized/)
  assert.equal(lookups, 1)

  service = { authenticate: () => ({ peer: { id: 'owner' } }) }
  const admitted = runUpgrade(gate, `${BASE_PATH}/stream`)
  assert.match(admitted.written, /^HTTP\/1\.1 400 Bad Request/)
  assert.equal(lookups, 2)
})

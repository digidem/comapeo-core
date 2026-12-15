import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import pTimeout from 'p-timeout'
import { createManager } from './utils.js'

const require = createRequire(import.meta.url)
const { version } = require('../package.json')

/**
 * A server that records the `User-Agent` of the `PUT /projects` request and of
 * the websocket upgrade that follows it.
 *
 * @param {import('node:test').TestContext} t
 */
async function startRecordingServer(t) {
  const serverDeviceId = randomBytes(32).toString('hex')
  /** @type {Array<string | undefined>} */
  const putUserAgents = []
  /** @type {Array<string | undefined>} */
  const websocketUserAgents = []

  const server = http.createServer((req, res) => {
    if (req.method === 'PUT' && req.url === '/projects') {
      putUserAgents.push(req.headers['user-agent'])
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ data: { deviceId: serverDeviceId } }))
    } else {
      res.statusCode = 404
      res.end()
    }
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, req) => {
    websocketUserAgents.push(req.headers['user-agent'])
    ws.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    wss.close()
    server.close()
  })
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  )
  return {
    baseUrl: `http://127.0.0.1:${port}/`,
    putUserAgents,
    websocketUserAgents,
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Parameters<typeof createManager>[2]} overrides
 */
async function addServerAndGetUserAgents(t, overrides) {
  const { baseUrl, putUserAgents, websocketUserAgents } =
    await startRecordingServer(t)
  const manager = createManager('device0', t, overrides)
  await manager.setDeviceInfo({ name: 'device0', deviceType: 'mobile' })
  const projectId = await manager.createProject({ name: 'test project' })
  const project = await manager.getProject(projectId)
  // The sync that follows the handshake never completes against this fake
  // server, so wait for the requests instead of for the call to settle.
  project.$member
    .addServerPeer(baseUrl, { dangerouslyAllowInsecureConnections: true })
    .catch(() => {})
  await pTimeout(
    (async () => {
      while (websocketUserAgents.length === 0) await delay(10)
    })(),
    { milliseconds: 10_000 }
  )
  return { putUserAgents, websocketUserAgents }
}

test('adding a server sends the core User-Agent by default', async (t) => {
  const { putUserAgents, websocketUserAgents } =
    await addServerAndGetUserAgents(t, {})
  assert.deepEqual(putUserAgents, [`comapeo-core/${version}`])
  assert.deepEqual(websocketUserAgents, [`comapeo-core/${version}`])
})

test('adding a server sends app info when given', async (t) => {
  const { putUserAgents, websocketUserAgents } =
    await addServerAndGetUserAgents(t, {
      appInfo: {
        name: 'CoMapeo-Mobile',
        version: '15.0.0',
        platform: 'android',
      },
    })
  const expected = `CoMapeo-Mobile/15.0.0 (android) comapeo-core/${version}`
  assert.deepEqual(putUserAgents, [expected])
  assert.deepEqual(websocketUserAgents, [expected])
})

test('adding a server ignores invalid app info', async (t) => {
  const { putUserAgents, websocketUserAgents } =
    await addServerAndGetUserAgents(t, {
      appInfo: { name: 'bad name', version: '1', platform: 'android' },
    })
  assert.deepEqual(putUserAgents, [`comapeo-core/${version}`])
  assert.deepEqual(websocketUserAgents, [`comapeo-core/${version}`])
})

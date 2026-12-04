import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { WebSocketServer } from 'ws'
import {
  buildUserAgent,
  createMakeWebsocket,
  defaultMakeWebsocket,
  CORE_USER_AGENT,
} from '../../src/lib/server-request.js'
import { CORE_VERSION } from '../../src/lib/version.js'

const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
)

const validAppInfo = {
  name: 'CoMapeo-Mobile',
  version: '15.0.0',
  platform: 'android',
}

test('CORE_VERSION matches package.json', () => {
  assert.equal(CORE_VERSION, version)
})

test('CORE_USER_AGENT uses the package version', () => {
  assert.equal(CORE_USER_AGENT, `comapeo-core/${version}`)
})

test('buildUserAgent without app info', () => {
  assert.equal(buildUserAgent(), `comapeo-core/${version}`)
})

test('buildUserAgent with valid app info', () => {
  assert.equal(
    buildUserAgent(validAppInfo),
    `CoMapeo-Mobile/15.0.0 (android) comapeo-core/${version}`
  )
  for (const platform of ['android', 'ios', 'windows', 'macos', 'linux']) {
    assert.match(
      buildUserAgent({ ...validAppInfo, platform }),
      new RegExp(`\\(${platform}\\) comapeo-core/`)
    )
  }
  assert.equal(
    buildUserAgent({
      name: 'A',
      version: '1.2.3-rc.1+build5',
      platform: 'ios',
    }),
    `A/1.2.3-rc.1+build5 (ios) comapeo-core/${version}`
  )
})

test('buildUserAgent ignores invalid app info', () => {
  const invalid = [
    null,
    'CoMapeo-Mobile',
    {},
    { ...validAppInfo, name: '' },
    { ...validAppInfo, name: '1app' },
    { ...validAppInfo, name: 'my app' },
    { ...validAppInfo, name: 'a/b' },
    { ...validAppInfo, name: 'a'.repeat(33) },
    { ...validAppInfo, version: '' },
    { ...validAppInfo, version: '1.0 (x)' },
    { ...validAppInfo, version: '1'.repeat(33) },
    { ...validAppInfo, platform: 'web' },
    { ...validAppInfo, platform: 'Android' },
    { ...validAppInfo, name: 'x\r\nInjected: 1' },
    { name: 'CoMapeo-Mobile', version: '15.0.0' },
    { ...validAppInfo, version: 15 },
  ]
  for (const appInfo of invalid) {
    assert.equal(buildUserAgent(appInfo), `comapeo-core/${version}`)
  }
})

test('buildUserAgent accepts the longest valid values', () => {
  const ua = buildUserAgent({
    name: 'a'.repeat(32),
    version: '1'.repeat(32),
    platform: 'linux',
  })
  assert.ok(ua.startsWith('a'.repeat(32) + '/'))
})

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ url: string, headers: Promise<http.IncomingHttpHeaders> }>}
 */
async function startWebsocketServer(t) {
  const server = http.createServer()
  const wss = new WebSocketServer({ server })
  const headers = new Promise((resolve) => {
    wss.once('connection', (ws, req) => {
      resolve(req.headers)
      ws.close()
    })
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
  return { url: `ws://127.0.0.1:${port}/`, headers }
}

test('defaultMakeWebsocket sends the core User-Agent', async (t) => {
  const { url, headers } = await startWebsocketServer(t)
  const ws = defaultMakeWebsocket(url)
  assert.equal((await headers)['user-agent'], `comapeo-core/${version}`)
  await once(ws, 'close')
})

test('createMakeWebsocket sends the given User-Agent', async (t) => {
  const { url, headers } = await startWebsocketServer(t)
  const ws = createMakeWebsocket(buildUserAgent(validAppInfo))(url)
  assert.equal(
    (await headers)['user-agent'],
    `CoMapeo-Mobile/15.0.0 (android) comapeo-core/${version}`
  )
  await once(ws, 'close')
})

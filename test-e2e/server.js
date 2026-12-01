import { valueOf } from '@comapeo/schema'
import { generate } from '@mapeo/mock-data'
import { execa } from 'execa'
import createFastify from 'fastify'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import fsPromises from 'node:fs/promises'
import pDefer from 'p-defer'
import { pEvent } from 'p-event'
import pTimeout from 'p-timeout'
import { map } from 'iterpal'
import {
  BLOCKED_ROLE_ID,
  COORDINATOR_ROLE_ID,
  MEMBER_ROLE_ID,
} from '../src/roles.js'
import comapeoServer from '@comapeo/cloud'
import {
  connectPeers,
  createManager,
  createManagers,
  invite,
  seedProjectBlobs,
  waitForPeers,
  waitForSync,
} from './utils.js'
import { createWebsocketRelay } from './controllable-wire.js'
import { defaultConfigPath } from '../test/helpers/default-config.js'
import FakeTimers from '@sinonjs/fake-timers'
import { kSyncState } from '../src/sync/sync-api.js'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { temporaryDirectory } from 'tempy'

import {
  IncompleteProjectDataError,
  InvalidServerResponseError,
  InvalidUrlError,
  NetworkError,
} from '../src/errors.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { MapeoManager } from '../src/mapeo-manager.js' */
/** @import { MapeoProject } from '../src/mapeo-project.js' */
/** @import { MemberInfo } from '../src/member-api.js' */
/** @import { State as SyncState } from '../src/sync/sync-api.js' */

const USE_REMOTE_SERVER = Boolean(process.env.REMOTE_TEST_SERVER)
// Set by CI, which saves each app's logs and then destroys it after the run
const CI_FLY_APP_PREFIX = process.env.FLY_APP_PREFIX
const FLY_APP_PREFIX = CI_FLY_APP_PREFIX ?? 'comapeo-cloud-test-local-'
// The image self-hosters deploy, so remote tests run against the latest release
const REMOTE_SERVER_IMAGE =
  process.env.REMOTE_SERVER_IMAGE ??
  'docker.io/communityfirst/comapeo-cloud:latest'
const FLY_CONFIG_PATH = fileURLToPath(
  new URL('./fixtures/fly.toml', import.meta.url)
)
const MULTI_DEVICE_TEST_TIMEOUT = USE_REMOTE_SERVER ? 10 * 60_000 : 60_000

const comapeoCoreUrl = new URL('..', import.meta.url)

test('invalid base URLs', async (t) => {
  const manager = createManager('device0', t)
  await manager.setDeviceInfo({ name: 'device0', deviceType: 'mobile' })
  const projectId = await manager.createProject()
  const project = await manager.getProject(projectId)

  const invalidUrls = [
    '',
    'no-protocol.example',
    'ftp://invalid-protocol.example',
    'http://invalid-protocol.example',
    'https:',
    'https://',
    'https://.',
    'https://..',
    'https://https://',
    'https://https://double-protocol.example',
    'https://bare-domain',
    'https://bare-domain:1234',
    'https://empty-part.',
    'https://.empty-part',
    'https://spaces .in-part',
    'https://spaces.in part',
    'https://bad-port.example:-1',
    'https://username@has-auth.example',
    'https://username:password@has-auth.example',
    'https://has-query.example/?foo=bar',
    'https://has-hash.example/#hash',
    `https://${'x'.repeat(2000)}.example`,
    // We may want to support this someday. See <https://github.com/digidem/comapeo-core/issues/908>.
    'https://has-pathname.example/p',
  ]
  await Promise.all(
    invalidUrls.map((url) =>
      assert.rejects(
        () => project.$member.addServerPeer(url),
        {
          code: InvalidUrlError.code,
        },
        `${url} should be invalid`
      )
    )
  )

  assert(!(await findServerPeer(project)), 'no server peers should be added')
})

test('project with no name', async (t) => {
  const manager = createManager('device0', t)
  const projectId = await manager.createProject()
  const project = await manager.getProject(projectId)

  await assert.rejects(
    () =>
      project.$member.addServerPeer('http://localhost:9999', {
        dangerouslyAllowInsecureConnections: true,
      }),
    {
      code: IncompleteProjectDataError.code,
    }
  )
})

test("fails if we can't connect to the server", async (t) => {
  const manager = createManager('device0', t)
  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)

  const serverBaseUrl = 'http://localhost:9999'
  await assert.rejects(
    () =>
      project.$member.addServerPeer(serverBaseUrl, {
        dangerouslyAllowInsecureConnections: true,
      }),
    {
      code: NetworkError.code,
      message: /Failed to add server peer due to network error/,
    }
  )
})

test(
  "translates some of the server's error codes when adding one",
  { concurrency: true },
  async (t) => {
    const manager = createManager('device0', t)
    const projectId = await manager.createProject({ name: 'foo' })
    const project = await manager.getProject(projectId)

    const serverErrorToLocalError = new Map([
      ['PROJECT_NOT_IN_ALLOWLIST', 'PROJECT_NOT_IN_SERVER_ALLOWLIST'],
      ['TOO_MANY_PROJECTS', 'SERVER_HAS_TOO_MANY_PROJECTS'],
      ['__TEST_UNRECOGNIZED_ERROR', 'INVALID_SERVER_RESPONSE'],
    ])
    await Promise.all(
      map(serverErrorToLocalError, ([serverError, expectedCode]) =>
        t.test(`turns a ${serverError} into ${expectedCode}`, async (t) => {
          const fastify = createFastify()
          fastify.put('/projects', (_req, reply) => {
            reply.status(403).send({
              error: { code: serverError },
            })
          })
          const serverBaseUrl = await fastify.listen()
          t.after(() => fastify.close())

          await assert.rejects(
            () =>
              project.$member.addServerPeer(serverBaseUrl, {
                dangerouslyAllowInsecureConnections: true,
              }),
            {
              code: expectedCode,
            }
          )
        })
      )
    )
  }
)

test(
  "fails if server doesn't return a 200",
  { concurrency: true },
  async (t) => {
    const manager = createManager('device0', t)
    const projectId = await manager.createProject({ name: 'foo' })
    const project = await manager.getProject(projectId)

    await Promise.all(
      [204, 302, 400, 500].map((statusCode) =>
        t.test(`when returning a ${statusCode}`, async (t) => {
          const fastify = createFastify()
          fastify.put('/projects', (_req, reply) => {
            reply.status(statusCode).send()
          })
          const serverBaseUrl = await fastify.listen()
          t.after(() => fastify.close())

          await assert.rejects(
            () =>
              project.$member.addServerPeer(serverBaseUrl, {
                dangerouslyAllowInsecureConnections: true,
              }),
            {
              code: InvalidServerResponseError.code,
              message: `Failed to add server peer due to HTTP status code ${statusCode}`,
            }
          )
        })
      )
    )
  }
)

test(
  "fails if server doesn't return data in the right format",
  { concurrency: true },
  async (t) => {
    const manager = createManager('device0', t)
    const projectId = await manager.createProject({ name: 'foo' })
    const project = await manager.getProject(projectId)

    await Promise.all(
      [
        '',
        '{bad_json',
        JSON.stringify({ data: {} }),
        JSON.stringify({ data: { deviceId: 123 } }),
        JSON.stringify({ error: { deviceId: '123' } }),
        JSON.stringify({ deviceId: 'not under "data"' }),
      ].map((responseData) =>
        t.test(`when returning ${responseData}`, async (t) => {
          const fastify = createFastify()
          fastify.put('/projects', (_req, reply) => {
            reply.header('Content-Type', 'application/json').send(responseData)
          })
          const serverBaseUrl = await fastify.listen()
          t.after(() => fastify.close())

          await assert.rejects(
            () =>
              project.$member.addServerPeer(serverBaseUrl, {
                dangerouslyAllowInsecureConnections: true,
              }),
            {
              code: InvalidServerResponseError.code,
            }
          )
        })
      )
    )
  }
)

test("fails if first request succeeds but sync doesn't", async (t) => {
  const manager = createManager('device0', t)
  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)

  const fastify = createFastify()
  fastify.put('/projects', (_req, reply) => {
    reply.send({ data: { deviceId: 'abc123' } })
  })
  const serverBaseUrl = await fastify.listen()
  t.after(() => fastify.close())

  await assert.rejects(
    () =>
      project.$member.addServerPeer(serverBaseUrl, {
        dangerouslyAllowInsecureConnections: true,
      }),
    (err) => {
      assert(err instanceof Error, 'receives an error')
      assert('code' in err, 'gets an error code')
      assert.equal(
        err.code,
        'INVALID_SERVER_RESPONSE',
        'gets the correct error code'
      )
      assert(err.cause instanceof Error, 'error has a cause')
      assert(err.cause.message.includes('404'), 'error cause is an HTTP 404')
      return true
    }
  )
})

test('adding a server peer', async (t) => {
  const manager = createManager('device0', t)
  await manager.setDeviceInfo({ name: 'device0', deviceType: 'mobile' })
  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)

  const { serverBaseUrl } = await createTestServer(t)

  assert(!(await findServerPeer(project)), 'no server peers before adding')

  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })

  const serverPeer = await findServerPeer(project)
  assert(serverPeer, 'expected a server peer to be found by the client')
  assert.equal(serverPeer.name, 'test server', 'server peers have name')
  assert.equal(
    serverPeer.role.roleId,
    MEMBER_ROLE_ID,
    'server peers are added as regular members'
  )
  assert.deepEqual(
    new URL(serverPeer.selfHostedServerDetails?.baseUrl || ''),
    new URL(serverBaseUrl),
    'server peer stores base URL'
  )
})

test('adding a server peer and getting stream errors in connectServers', async (t) => {
  let failNext = false
  /** @type {import('p-defer').DeferredPromise<WebSocket>} */
  let nextWebsocket = pDefer()
  /**
   * @param {string} url
   * @returns {WebSocket}
   */
  function makeWebsocket(url) {
    const ws = new WebSocket(url)
    if (failNext) {
      failNext = false
      process.nextTick(() => {
        ws.emit('error', new Error('Unexpected error'))
        // A real ws error always tears the socket down
        ws.terminate()
      })
    }
    nextWebsocket.resolve(ws)
    return ws
  }

  const manager = createManager('device0', t, {
    makeWebsocket,
  })
  await manager.setDeviceInfo({ name: 'device0', deviceType: 'mobile' })

  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)

  const { serverBaseUrl } = await createTestServer(t)

  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })

  const serverPeer = await findServerPeer(project)
  assert(serverPeer, 'expected a server peer to be found by the client')

  failNext = true
  nextWebsocket = pDefer()
  project.$sync.connectServers()
  const failingWebsocket = await nextWebsocket.promise
  await pEvent(failingWebsocket, 'close', { rejectionEvents: [] })

  nextWebsocket = pDefer()
  project.$sync.connectServers()
  const retryWebsocket = await nextWebsocket.promise
  assert.notEqual(retryWebsocket, failingWebsocket, 'reconnects after an error')
  await pEvent(retryWebsocket, 'open')

  project.$sync.disconnectServers()
  await pEvent(retryWebsocket, 'close')
})

test("can't add a server to two different projects", async (t) => {
  const [managerA, managerB] = await createManagers(2, t, 'mobile')
  const projectIdA = await managerA.createProject({ name: 'project A' })
  const projectIdB = await managerB.createProject({ name: 'project B' })
  const projectA = await managerA.getProject(projectIdA)
  const projectB = await managerB.getProject(projectIdB)

  const { serverBaseUrl } = await createTestServer(t)

  await projectA.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })

  await assert.rejects(async () => {
    await projectB.$member.addServerPeer(serverBaseUrl, {
      dangerouslyAllowInsecureConnections: true,
    })
  }, Error)
})

test(
  'data can be synced via a server',
  { timeout: MULTI_DEVICE_TEST_TIMEOUT },
  async (t) => {
    const [managers, { serverBaseUrl }] = await Promise.all([
      createManagers(2, t, 'mobile'),
      createTestServer(t),
    ])
    const [managerA, managerB] = managers

    // Manager A: create project and add the server to it
    const projectId = await managerA.createProject({ name: 'foo' })
    const managerAProject = await managerA.getProject(projectId)
    t.after(() => managerAProject.$sync.disconnectServers())
    log(t, 'A addServerPeer')
    await managerAProject.$member.addServerPeer(serverBaseUrl, {
      dangerouslyAllowInsecureConnections: true,
    })
    const serverDeviceIdPromise = findServerPeer(managerAProject).then(
      (serverMember) => {
        assert(serverMember, 'Manager A must have a server member')
        return serverMember.deviceId
      }
    )

    // Add Manager B to project
    const disconnectManagers = connectPeers(managers)
    t.after(disconnectManagers)
    log(t, 'waitForPeers')
    await waitForPeers(managers)
    log(t, 'invite B')
    await invite({ invitor: managerA, invitees: [managerB], projectId })
    const managerBProject = await managerB.getProject(projectId)
    t.after(() => managerBProject.$sync.disconnectServers())

    // Sync managers to tell Manager B about the server
    const projects = [managerAProject, managerBProject]
    log(t, 'waitForSync')
    await waitForSync(projects, 'initial')
    const serverPeer = await findServerPeer(managerBProject)
    assert(serverPeer, 'expected a server peer to be found by the client')

    // Manager A adds data that Manager B doesn't know about
    log(t, 'disconnect managers')
    await disconnectManagers()
    await Promise.all([
      waitForNoPeersToBeConnected(managerA),
      waitForNoPeersToBeConnected(managerB),
    ])
    managerAProject.$sync.start()
    managerAProject.$sync.connectServers()
    const observation = await managerAProject.observation.create(
      valueOf(generate('observation')[0])
    )
    const serverDeviceId = await serverDeviceIdPromise
    log(t, 'A waitForSyncWithServer')
    await waitForSyncWithServer(managerAProject, serverDeviceId)
    managerAProject.$sync.disconnectServers()
    managerAProject.$sync.stop()
    await assert.rejects(
      () => managerBProject.observation.getByDocId(observation.docId),
      "manager B doesn't see observation yet"
    )

    // Manager B sees observation after syncing
    managerBProject.$sync.connectServers()
    managerBProject.$sync.start()
    log(t, 'B waitForSyncWithServer')
    await waitForSyncWithServer(managerBProject, serverDeviceId)
    assert(
      await managerBProject.observation.getByDocId(observation.docId),
      'manager B now sees data'
    )
  }
)

test('add server, remove server, check that it knows it got blocked', async (t) => {
  const manager = createManager('seed', t)
  await manager.setDeviceInfo({ name: 'manager', deviceType: 'mobile' })

  // Because we need to stop the server, we can't use a remote server here.
  const { server, serverBaseUrl } = await createLocalTestServer(t)
  t.after(() => server.close())

  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)
  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })
  const serverPeer = await findServerPeer(project)
  assert(serverPeer, 'test setup: server peer exists')

  await project.$member.removeServerPeer(serverPeer.deviceId, {
    dangerouslyAllowInsecureConnections: true,
  })

  const serverMember = await findServerPeer(project)

  assert.equal(serverMember?.role.roleId, BLOCKED_ROLE_ID, 'server now blocked')

  // @ts-expect-error - does not exist on type
  const serverManager = /** @type {MapeoManager} */ server.comapeo
  const serverProject = await serverManager.getProject(projectId)
  const serverMemberState = await findServerPeer(serverProject)
  assert.equal(
    serverMemberState?.role.roleId,
    BLOCKED_ROLE_ID,
    'server knows it is blocked'
  )
})

test('removing a server over a slow connection still tells it that it is blocked', async (t) => {
  // Slow uploads let the client sync the server's auth cores, and re-read its
  // role, before its own auth cores reach the server
  const manager = createManager('seed', t, {
    makeWebsocket: (url) => delaySends(new WebSocket(url), 200),
  })
  await manager.setDeviceInfo({ name: 'manager', deviceType: 'mobile' })

  const { server, serverBaseUrl } = await createLocalTestServer(t)

  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)
  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })
  const serverPeer = await findServerPeer(project)
  assert(serverPeer, 'test setup: server peer exists')

  await pTimeout(
    project.$member.removeServerPeer(serverPeer.deviceId, {
      dangerouslyAllowInsecureConnections: true,
    }),
    { milliseconds: 10_000, message: 'removeServerPeer timed out' }
  )

  // @ts-expect-error - does not exist on type
  const serverManager = /** @type {MapeoManager} */ server.comapeo
  const serverProject = await serverManager.getProject(projectId)
  const serverMemberState = await findServerPeer(serverProject)
  assert.equal(
    serverMemberState?.role.roleId,
    BLOCKED_ROLE_ID,
    'server knows it is blocked'
  )
})

test('connecting and then immediately disconnecting (and then immediately connecting again)', async (t) => {
  const manager = createManager('seed', t)
  await manager.setDeviceInfo({ name: 'manager', deviceType: 'mobile' })

  // Because we need to stop the server, we can't use a remote server here.
  const { server, serverBaseUrl } = await createLocalTestServer(t)

  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)
  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })
  assert(await findServerPeer(project), 'test setup: server peer exists')

  await server.close()

  const bogusServer = createFastify()
  const madeAnyRequestToServer = pDefer()
  const anyRequestHandler = mock.fn(() => {
    madeAnyRequestToServer.resolve()
    return 'some request was made'
  })
  bogusServer.all('*', anyRequestHandler)
  const { port } = new URL(serverBaseUrl)
  const bogusServerAddress = await bogusServer.listen({ port: Number(port) })
  t.after(() => bogusServer.close())
  assert.equal(
    bogusServerAddress,
    serverBaseUrl,
    'test setup: bogus server should have same address as "real" test server'
  )

  project.$sync.connectServers()
  project.$sync.disconnectServers()

  await delay(500)

  assert.strictEqual(
    anyRequestHandler.mock.calls.length,
    0,
    'no connection was made to the server'
  )

  project.$sync.connectServers()
  project.$sync.disconnectServers()
  project.$sync.connectServers()

  await madeAnyRequestToServer.promise

  assert.strictEqual(
    anyRequestHandler.mock.calls.length,
    1,
    'a connection was made to the server'
  )
})

test(
  'duplicate add server from more than one device',
  { timeout: MULTI_DEVICE_TEST_TIMEOUT },
  async (t) => {
    const [managers, { serverBaseUrl }] = await Promise.all([
      createManagers(2, t, 'mobile'),
      createTestServer(t),
    ])
    const [managerA, managerB] = managers

    // Manager A: create project and add the server to it
    const projectId = await managerA.createProject({ name: 'foo' })
    const managerAProject = await managerA.getProject(projectId)
    t.after(() => managerAProject.$sync.disconnectServers())

    // Add Manager B to project
    const disconnectManagers1 = connectPeers(managers)
    log(t, 'waitForPeers (1)')
    await waitForPeers(managers)
    log(t, 'invite B')
    await invite({
      invitor: managerA,
      invitees: [managerB],
      projectId,
      roleId: COORDINATOR_ROLE_ID,
    })
    const managerBProject = await managerB.getProject(projectId)
    t.after(() => managerBProject.$sync.disconnectServers())
    await disconnectManagers1()

    // Both managers add the same server without syncing with each other
    log(t, 'A addServerPeer')
    await managerAProject.$member.addServerPeer(serverBaseUrl, {
      dangerouslyAllowInsecureConnections: true,
    })

    log(t, 'B addServerPeer')
    await managerBProject.$member.addServerPeer(serverBaseUrl, {
      dangerouslyAllowInsecureConnections: true,
    })

    // Sync managers so that duplicate server entries sync
    const disconnectManagers2 = connectPeers(managers)
    t.after(disconnectManagers2)
    log(t, 'waitForPeers (2)')
    await waitForPeers(managers)
    const projects = [managerAProject, managerBProject]
    log(t, 'waitForSync (1)')
    await waitForSync(projects, 'initial')

    // manager A tries to remove server peer
    const serverPeerA = await findServerPeer(managerAProject)
    assert(serverPeerA, 'Manager A must have a server peer')
    log(t, 'A removeServerPeer')
    await managerAProject.$member.removeServerPeer(serverPeerA.deviceId, {
      dangerouslyAllowInsecureConnections: true,
    })

    // Sync managers so that removal syncs
    log(t, 'waitForSync (2)')
    await waitForSync(projects, 'initial')

    const serverPeerInA = await findServerPeer(managerAProject)
    assert(
      serverPeerInA?.role.roleId === BLOCKED_ROLE_ID,
      'server in A is blocked'
    )
    const serverPeerInB = await findServerPeer(managerBProject)
    assert(
      serverPeerInB?.role.roleId === BLOCKED_ROLE_ID,
      'server in B is blocked'
    )
  }
)

/**
 * @typedef {object} LocalTestServer
 * @prop {'local'} type
 * @prop {string} serverBaseUrl
 * @prop {FastifyInstance} server
 */

/**
 * @typedef {object} RemoteTestServer
 * @prop {'remote'} type
 * @prop {string} serverBaseUrl
 */

test('disconnectServers() finishes uploading to the server first', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  project.$sync.start()
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ data }) => data.isSyncEnabled && data.want > 0
  )

  relay.pause()
  project.$sync.disconnectServers()
  await delay(500)
  assert(
    isServerConnected(project, serverDeviceId),
    'still connected while the server is downloading'
  )

  relay.resume()
  await waitForServerDisconnected(project, serverDeviceId)
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.data.want,
    0,
    'server had everything before we disconnected'
  )
})

test('connectServers() cancels a pending disconnect', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })

  project.$sync.start()
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ data }) => data.isSyncEnabled && data.want > 0
  )

  relay.pause()
  project.$sync.disconnectServers()
  project.$sync.connectServers()
  relay.resume()

  await waitForServerSyncState(project, serverDeviceId, isSyncedState)
  await delay(1000)
  assert(
    isServerConnected(project, serverDeviceId),
    'still connected after sync finished'
  )
})

test('disconnectServers() gives up on a server that stops making progress', async (t) => {
  // Real time for the close to travel through the relay and the server
  const realSetTimeout = setTimeout
  const settle = () => new Promise((resolve) => realSetTimeout(resolve, 500))
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  project.$sync.start()
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ data }) => data.isSyncEnabled && data.want > 0
  )

  relay.pause()
  project.$sync.disconnectServers()
  await clock.tickAsync(10_000)
  await settle()
  assert(
    isServerConnected(project, serverDeviceId),
    'still connected 10 s after disconnecting with no progress'
  )

  // Past the idle timeout that bounds how long we wait for a stalled server
  await clock.tickAsync(10_000)
  await settle()
  await waitForServerDisconnected(project, serverDeviceId, 2_000)
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert(serverState.data.want > 0, 'server still wanted blocks when dropped')
})

test('disconnectServers() after stop() finishes the transfer first', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  project.$sync.start()
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ data }) => data.isSyncEnabled && data.want > 0
  )

  // Leaving the Exchange screen while the archive is still downloading
  relay.pause()
  project.$sync.stop()
  project.$sync.disconnectServers()
  assert(project.$sync.getState().data.isStopping, 'finishing with the server')
  assert(
    isServerConnected(project, serverDeviceId),
    'still connected while the server is downloading'
  )

  relay.resume()
  await waitForServerDisconnected(project, serverDeviceId)
  assert.deepEqual(
    project.$sync.getState().data,
    { isSyncEnabled: false, isStopping: false },
    'stopped once the server had everything'
  )
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.data.want,
    0,
    'server had everything before we disconnected'
  )
})

test('disconnectServers() finishes syncing config with the server when data sync is off', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial }) => initial.isSyncEnabled && initial.want > 0
  )

  relay.pause()
  project.$sync.disconnectServers()
  await delay(500)
  assert(
    isServerConnected(project, serverDeviceId),
    'still connected while the server is downloading config'
  )

  relay.resume()
  await waitForServerDisconnected(project, serverDeviceId)
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.initial.want,
    0,
    'server had the config before we disconnected'
  )
})

test('disconnectServers() during presync still syncs the data that start() asked for', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  await seedProjectBlobs(project, t, { photoCount: 5, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)
  const sawDataOpen = trackServerDataSyncOpened(project, serverDeviceId)

  project.$sync.start()
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial }) => initial.isSyncEnabled && initial.want > 0
  )

  // Data namespaces only open once presync has finished
  relay.pause()
  project.$sync.disconnectServers()
  assert(isServerConnected(project, serverDeviceId), 'still connected')
  relay.resume()

  await waitForServerDisconnected(project, serverDeviceId)
  assert(sawDataOpen(), 'data namespaces opened with the server')
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.data.want,
    0,
    'server had all the data before we disconnected'
  )
})

test('disconnectServers() while auth is still syncing finishes the config first', async (t) => {
  const { project, serverDeviceId } = await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  // The first unthrottled state with the server present, before its role is
  // known and config and blobIndex have been enabled
  const syncState = project.$sync[kSyncState]
  const serverAppeared = new Promise((resolve) => {
    const check = () => {
      if (syncState.getState().auth.remoteStates[serverDeviceId]) {
        syncState.off('update', check)
        resolve(undefined)
      }
    }
    syncState.on('update', check)
  })
  project.$sync.connectServers()
  await serverAppeared
  project.$sync.disconnectServers()
  assert(isServerConnected(project, serverDeviceId), 'still connected')

  await waitForServerDisconnected(project, serverDeviceId)
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.initial.want,
    0,
    'server had the config before we disconnected'
  )
})

test('start() while a disconnect is pending syncs the data too', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  await seedProjectBlobs(project, t, { photoCount: 5, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)
  const sawDataOpen = trackServerDataSyncOpened(project, serverDeviceId)

  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial }) => initial.isSyncEnabled && initial.want > 0
  )

  relay.pause()
  project.$sync.disconnectServers()
  project.$sync.start()
  assert(isServerConnected(project, serverDeviceId), 'still connected')
  relay.resume()

  await waitForServerDisconnected(project, serverDeviceId)
  assert(sawDataOpen(), 'data namespaces opened with the server')
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.data.want,
    0,
    'server had all the data before we disconnected'
  )
})

test('autostop while a disconnect is pending', async (t) => {
  const { project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  project.$sync.start({ autostopDataSyncAfter: 500 })
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ data }) => data.isSyncEnabled && data.want > 0
  )

  relay.pause()
  project.$sync.disconnectServers()
  relay.resume()

  await waitForServerDisconnected(project, serverDeviceId)
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.data.want,
    0,
    'server had everything before we disconnected'
  )
  if (project.$sync.getState().data.isSyncEnabled) {
    await pEvent(project.$sync, 'sync-state', {
      filter: ({ data }) => !data.isSyncEnabled,
      timeout: 5_000,
    })
  }
  assert.deepEqual(
    project.$sync.getState().data,
    { isSyncEnabled: false, isStopping: false },
    'autostop stopped data sync after the server disconnected'
  )
})

test('a full stop while a disconnect is pending finishes the transfer first', async (t) => {
  const { manager, project, serverDeviceId, relay } =
    await createRelayedManagerWithServer(t)
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const lastServerState = trackLastServerSyncState(project, serverDeviceId)

  project.$sync.start()
  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ data }) => data.isSyncEnabled && data.want > 0
  )

  // Leaving the screen and then backgrounding the app
  relay.pause()
  project.$sync.disconnectServers()
  manager.onBackgrounded()
  t.after(() => manager.onForegrounded())
  assert(isServerConnected(project, serverDeviceId), 'still connected')
  relay.resume()

  await waitForServerDisconnected(project, serverDeviceId)
  const serverState = lastServerState()
  assert(serverState, 'server sync state was seen')
  assert.equal(
    serverState.data.want,
    0,
    'server had everything before we disconnected'
  )
})

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<LocalTestServer | RemoteTestServer>}
 */
async function createTestServer(t) {
  if (USE_REMOTE_SERVER) {
    return createRemoteTestServer(t)
  } else {
    return createLocalTestServer(t)
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<RemoteTestServer>}
 */
async function createRemoteTestServer(t) {
  const appName = FLY_APP_PREFIX + Math.random().toString(36).slice(8)

  /**
   * @param {string[]} args
   * @param {number} [timeout]
   */
  const flyctl = (args, timeout = 3 * 60_000) => {
    log(t, `flyctl ${args.join(' ')}`)
    return execa('flyctl', args, { stdio: 'inherit', timeout })
  }

  await flyctl([
    'apps',
    'create',
    '--name',
    appName,
    '--org',
    'digidem',
    '--json',
  ])
  if (!CI_FLY_APP_PREFIX) {
    t.after(() => flyctl(['apps', 'destroy', appName, '-y']))
  }
  await flyctl([
    'secrets',
    'set',
    'SERVER_BEARER_TOKEN=ignored',
    '--app',
    appName,
  ])

  // Retry transient Fly failures; a healthy deploy takes well under a minute
  const deployAttempts = 3
  for (let attempt = 1; ; attempt++) {
    try {
      await flyctl(
        [
          'deploy',
          '--app',
          appName,
          '--config',
          FLY_CONFIG_PATH,
          '--image',
          REMOTE_SERVER_IMAGE,
          '--wait-timeout',
          '3m',
          '-e',
          'SERVER_NAME=test server',
          '-e',
          'DEBUG=mapeo:*',
        ],
        4 * 60_000
      )
      break
    } catch (err) {
      if (attempt >= deployAttempts) throw err
      await delay(10_000)
    }
  }

  return { type: 'remote', serverBaseUrl: `https://${appName}.fly.dev/` }
}

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<LocalTestServer>}
 */
async function createLocalTestServer(t) {
  const projectMigrationsFolder = new URL('./drizzle/project', comapeoCoreUrl)
    .pathname
  const clientMigrationsFolder = new URL('./drizzle/client', comapeoCoreUrl)
    .pathname

  const dbFolder = temporaryDirectory()
  const coreStorage = temporaryDirectory()
  const directories = [dbFolder, coreStorage]
  async function closeDirs() {
    await Promise.all(
      directories.map((dir) =>
        fsPromises.rm(dir, {
          recursive: true,
        })
      )
    )
  }
  t.after(closeDirs)

  const server = createFastify()
  server.register(comapeoServer, {
    rootKey: randomBytes(16),
    projectMigrationsFolder,
    clientMigrationsFolder,
    dbFolder,
    coreStorage,
    serverName: 'test server',
    serverBearerToken: 'ignored',
  })
  const serverBaseUrl = await server.listen()
  t.after(() => server.close())
  return { type: 'local', server, serverBaseUrl }
}

/**
 * node:test prints a test's output only once it has finished, so these live
 * lines are the only record of where a hung test stopped.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} message
 */
function log(t, message) {
  process.stderr.write(`${new Date().toISOString()} [${t.name}] ${message}\n`)
}

/**
 * @param {WebSocket} ws
 * @param {number} ms
 * @returns {WebSocket}
 */
function delaySends(ws, ms) {
  const send = /** @type {(...args: unknown[]) => void} */ (ws.send.bind(ws))
  ws.send = (...args) => {
    setTimeout(() => {
      if (ws.readyState === ws.OPEN) send(...args)
    }, ms)
  }
  return ws
}

/**
 * @param {MapeoProject} project
 * @returns {Promise<undefined | MemberInfo>}
 */
async function findServerPeer(project) {
  return (await project.$member.getMany({ includeLeft: true })).find(
    (member) => member.deviceType === 'selfHostedServer'
  )
}

/**
 * @param {MapeoManager} manager
 * @returns {Promise<void>}
 */
function waitForNoPeersToBeConnected(manager) {
  return new Promise((resolve) => {
    const checkIfDone = async () => {
      const isDone = (await manager.listLocalPeers()).every(
        (peer) => peer.status === 'disconnected'
      )
      if (isDone) {
        manager.off('local-peers', checkIfDone)
        resolve()
      }
    }
    manager.on('local-peers', checkIfDone)
    checkIfDone()
  })
}

/**
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 * @returns {Promise<void>}
 */
async function waitForSyncWithServer(project, serverDeviceId) {
  const initialState = project.$sync.getState()
  if (isSyncedWithServer(initialState, serverDeviceId)) return
  await pEvent(project.$sync, 'sync-state', {
    filter: (state) => isSyncedWithServer(state, serverDeviceId),
    timeout: 60_000,
  })
}

/**
 * @param {SyncState} syncState
 * @param {string} serverDeviceId
 * @returns {boolean}
 */
function isSyncedWithServer(syncState, serverDeviceId) {
  const serverSyncState = syncState.remoteDeviceSyncState[serverDeviceId]
  return Boolean(
    serverSyncState &&
      serverSyncState.initial.want === 0 &&
      serverSyncState.initial.wanted === 0 &&
      serverSyncState.data.want === 0 &&
      serverSyncState.data.wanted === 0
  )
}

/** @typedef {SyncState['remoteDeviceSyncState'][string]} RemoteDeviceSyncState */

/**
 * A mobile manager whose server websockets go through a pausable relay, with
 * a project that has a local test server as a peer
 *
 * @param {import('node:test').TestContext} t
 */
async function createRelayedManagerWithServer(t) {
  const relay = await createWebsocketRelay()
  t.after(() => relay.close())
  const manager = createManager('seed', t, {
    makeWebsocket: relay.makeWebsocket,
  })
  await manager.setDeviceInfo({ name: 'manager', deviceType: 'mobile' })
  const { server, serverBaseUrl } = await createLocalTestServer(t)
  const projectId = await manager.createProject({ name: 'foo' })
  const project = await manager.getProject(projectId)
  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })
  const serverPeer = await findServerPeer(project)
  assert(serverPeer, 'test setup: server peer exists')
  return {
    manager,
    project,
    server,
    serverDeviceId: serverPeer.deviceId,
    relay,
  }
}

/**
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 */
function isServerConnected(project, serverDeviceId) {
  return serverDeviceId in project.$sync.getState().remoteDeviceSyncState
}

/**
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 * @param {(state: RemoteDeviceSyncState) => boolean} predicate
 * @param {number} [timeout]
 */
async function waitForServerSyncState(
  project,
  serverDeviceId,
  predicate,
  timeout = 10_000
) {
  const current = project.$sync.getState().remoteDeviceSyncState[serverDeviceId]
  if (current && predicate(current)) return
  await pEvent(project.$sync, 'sync-state', {
    filter: ({ remoteDeviceSyncState }) => {
      const state = remoteDeviceSyncState[serverDeviceId]
      return Boolean(state && predicate(state))
    },
    timeout,
  })
}

/**
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 * @param {number} [timeout]
 */
async function waitForServerDisconnected(
  project,
  serverDeviceId,
  timeout = 20_000
) {
  if (!isServerConnected(project, serverDeviceId)) return
  await pEvent(project.$sync, 'sync-state', {
    filter: ({ remoteDeviceSyncState }) =>
      !(serverDeviceId in remoteDeviceSyncState),
    timeout,
  })
}

/** @param {RemoteDeviceSyncState} state */
function isSyncedState({ initial, data }) {
  return (
    initial.want === 0 &&
    initial.wanted === 0 &&
    data.want === 0 &&
    data.wanted === 0
  )
}

/**
 * The server's sync state as last seen, kept after it disconnects
 *
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 * @returns {() => RemoteDeviceSyncState | undefined}
 */
function trackLastServerSyncState(project, serverDeviceId) {
  let last = project.$sync.getState().remoteDeviceSyncState[serverDeviceId]
  project.$sync.on('sync-state', ({ remoteDeviceSyncState }) => {
    const state = remoteDeviceSyncState[serverDeviceId]
    if (state) last = state
  })
  return () => last
}

/**
 * Whether data sync with the server has been open at any point
 *
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 * @returns {() => boolean}
 */
function trackServerDataSyncOpened(project, serverDeviceId) {
  let opened = false
  project.$sync.on('sync-state', ({ remoteDeviceSyncState }) => {
    if (remoteDeviceSyncState[serverDeviceId]?.data.isSyncEnabled) {
      opened = true
    }
  })
  return () => opened
}

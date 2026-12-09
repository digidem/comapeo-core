import { valueOf } from '@comapeo/schema'
import { generate } from '@mapeo/mock-data'
import createFastify from 'fastify'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import pDefer from 'p-defer'
import { pEvent } from 'p-event'
import pTimeout from 'p-timeout'
import { map } from 'iterpal'
import {
  BLOCKED_ROLE_ID,
  COORDINATOR_ROLE_ID,
  MEMBER_ROLE_ID,
} from '../src/roles.js'
import {
  connectPeers,
  createManager,
  createManagers,
  invite,
  seedProjectBlobs,
  waitForPeers,
  waitForSync,
} from './utils.js'
import {
  MULTI_DEVICE_TEST_TIMEOUT,
  createLocalTestServer,
  createTestServer,
  findServerPeer,
  log,
  waitForNoPeersToBeConnected,
  waitForSyncWithServer,
} from './server-utils.js'
import { createWebsocketRelay } from './controllable-wire.js'
import { defaultConfigPath } from '../test/helpers/default-config.js'
import { waitFor } from '../test/helpers/wait-for.js'
import FakeTimers from '@sinonjs/fake-timers'
import { kSyncState } from '../src/sync/sync-api.js'
import WebSocket from 'ws'

import {
  IncompleteProjectDataError,
  InvalidServerResponseError,
  InvalidUrlError,
  NetworkError,
} from '../src/errors.js'

/** @import { CloudServer } from './server-utils.js' */
/** @import { MapeoManager } from '../src/mapeo-manager.js' */
/** @import { MapeoProject } from '../src/mapeo-project.js' */
/** @import { State as SyncState } from '../src/sync/sync-api.js' */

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

test('a server does not connect to itself when it starts sync', async (t) => {
  /** @type {string[]} */ const dialled = []
  const manager = createManager('server', t, {
    makeWebsocket(url) {
      dialled.push(url)
      return new WebSocket(url)
    },
  })
  await manager.setDeviceInfo({
    name: 'server',
    deviceType: 'selfHostedServer',
    selfHostedServerDetails: { baseUrl: 'https://comapeo.example/' },
  })
  const project = await manager.getProject(await manager.createProject())
  const [self] = await project.$member.getMany()
  assert.equal(self.deviceType, 'selfHostedServer', 'test setup')

  project.$sync.start()
  project.$sync.connectServers()
  await delay(200)
  assert.deepEqual(dialled, [])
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
    // Disconnecting closed every connection, so servers are refused too
    await Promise.all(managers.map((m) => m.allowConnections()))
    managerAProject.$sync.start()
    const observation = await managerAProject.observation.create(
      valueOf(generate('observation')[0])
    )
    const serverDeviceId = await serverDeviceIdPromise
    log(t, 'A waitForSyncWithServer')
    await waitForSyncWithServer(managerAProject, serverDeviceId)
    managerAProject.$sync.stop()
    await assert.rejects(
      () => managerBProject.observation.getByDocId(observation.docId),
      "manager B doesn't see observation yet"
    )

    // Manager B sees observation after syncing
    managerBProject.$sync.start()
    log(t, 'B waitForSyncWithServer')
    await waitForSyncWithServer(managerBProject, serverDeviceId)
    managerBProject.$sync.stop()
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

test('connecting to a server again while it is connecting makes one connection', async (t) => {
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
  project.$sync.connectServers()

  await madeAnyRequestToServer.promise
  await delay(500)

  assert.strictEqual(
    anyRequestHandler.mock.calls.length,
    1,
    'one connection was made to the server'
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

for (const how of ['stop()', 'the idle stop']) {
  test(`${how} finishes uploading to the server, then disconnects`, async (t) => {
    const clock = FakeTimers.install({ shouldAdvanceTime: true })
    t.after(() => clock.uninstall())

    const context = await createRelayedManagerWithServer(t)
    const { project, serverDeviceId, relay } = context
    await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
    const seen = trackServerSyncState(project, serverDeviceId)
    await startSyncAndHoldMidUpload(context, { stopAfterIdleMs: 10_000 })

    if (how === 'stop()') project.$sync.stop()
    else await clock.tickAsync(11_000)
    assert.equal(
      project.$sync.getState().data.status,
      'stopping',
      'finishing with the server before stopping'
    )
    assert(
      isServerConnected(project, serverDeviceId),
      'still connected while the server is downloading'
    )

    relay.resume()
    await waitForServerGone(context)
    assert.equal(project.$sync.getState().data.status, 'stopped')
    assert.equal(
      seen.last?.data.want,
      0,
      'server had everything before we disconnected'
    )
  })
}

test('stopping sync disconnects a server on a dead link 30 s after the last progress', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const context = await createRelayedManagerWithServer(t)
  const { project, serverDeviceId, websockets } = context
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const seen = trackServerSyncState(project, serverDeviceId)
  await startSyncAndHoldMidUpload(context)
  // Nothing more is read, so the closing handshake is never answered either
  websockets[0].pause()

  project.$sync.stop()
  await clock.tickAsync(20_000)
  assert.equal(
    websockets[0].readyState,
    WebSocket.OPEN,
    'still connected 20 s after stopping with no progress'
  )

  await clock.tickAsync(20_000)
  await waitForServerGone(context, { timeout: 5000 })
  assert.equal(project.$sync.getState().data.status, 'stopped')
  assert(
    seen.last && seen.last.data.want > 0,
    'server still wanted blocks when we disconnected'
  )
})

test('servers are not connected to while connections are closed, and are once they are allowed if data sync is on', async (t) => {
  const { manager, project, serverDeviceId, websockets } =
    await createRelayedManagerWithServer(t)

  await manager.closeConnections()
  project.$sync.connectServers()
  project.$sync.start()
  await delay(500)
  assert.equal(websockets.length, 0, 'no connection was made to the server')

  await manager.allowConnections()
  await waitForServerSyncState(project, serverDeviceId, () => true)
  assert.equal(websockets.length, 1, 'connected once connections are allowed')
})

test('a project opened while connections are closed does not connect to servers', async (t) => {
  const { manager, project, projectId, websockets } =
    await createRelayedManagerWithServer(t)

  await project.close()
  await manager.closeConnections()
  const reopened = await manager.getProject(projectId)
  reopened.$sync.connectServers()
  reopened.$sync.start()
  await delay(500)
  assert.equal(websockets.length, 0, 'no connection was made to the server')
})

test('a project created while connections are closed does not connect to servers', async (t) => {
  let websocketCount = 0
  const manager = createManager('seed', t, {
    makeWebsocket(url) {
      websocketCount++
      return new WebSocket(url)
    },
  })
  await manager.setDeviceInfo({ name: 'manager', deviceType: 'mobile' })
  const { serverBaseUrl } = await createLocalTestServer(t)

  await manager.closeConnections()
  const project = await manager.getProject(
    await manager.createProject({ name: 'foo' })
  )
  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })
  websocketCount = 0

  project.$sync.start()
  await delay(500)
  assert.equal(websocketCount, 0, 'no connection was made to the server')
})

test('a project created while connections are being allowed again connects to servers', async (t) => {
  let websocketCount = 0
  const manager = createManager('seed', t, {
    makeWebsocket(url) {
      websocketCount++
      return new WebSocket(url)
    },
  })
  await manager.setDeviceInfo({ name: 'manager', deviceType: 'mobile' })
  const { serverBaseUrl } = await createLocalTestServer(t)

  await manager.closeConnections()
  const creating = manager.createProject({ name: 'foo' })
  await manager.allowConnections()
  const project = await manager.getProject(await creating)
  await project.$member.addServerPeer(serverBaseUrl, {
    dangerouslyAllowInsecureConnections: true,
  })
  websocketCount = 0

  project.$sync.start()
  await waitFor(() => websocketCount === 1, {
    message: 'a connection to the server',
  })
})

test('closeConnections() finishes uploading to a server, then disconnects, and allowConnections() connects again', async (t) => {
  const context = await createRelayedManagerWithServer(t)
  const { manager, project, serverDeviceId, relay, websockets } = context
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const seen = trackServerSyncState(project, serverDeviceId)
  await startSyncAndHoldMidUpload(context)

  const closed = manager.closeConnections()
  await delay(200)
  assert(
    isServerConnected(project, serverDeviceId),
    'still connected while the server is downloading'
  )
  relay.resume()

  await closed
  assert.equal(websockets[0].readyState, WebSocket.CLOSED)
  await waitForServerGone(context)
  assert.equal(
    seen.last?.data.want,
    0,
    'server had everything before we disconnected'
  )
  assert.equal(
    project.$sync.getState().data.status,
    'syncing',
    'data sync is still on'
  )

  await manager.allowConnections()
  await waitFor(() => isServerConnected(project, serverDeviceId), {
    message: 'the server to connect again',
  })
  assert.equal(websockets.length, 2, 'connected to the server again')
})

test('closeConnections() with graceMs disconnects a server that has not finished when the time is up', async (t) => {
  const context = await createRelayedManagerWithServer(t)
  const { manager, project, serverDeviceId, websockets } = context
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  const seen = trackServerSyncState(project, serverDeviceId)
  await startSyncAndHoldMidUpload(context)

  await manager.closeConnections({ graceMs: 100 })
  assert.equal(websockets[0].readyState, WebSocket.CLOSED)
  assert(
    seen.last && seen.last.data.want > 0,
    'server still wanted blocks when we disconnected'
  )
})

test('closeConnections() straight after a server has presynced still uploads data to it', async (t) => {
  const context = await createRelayedManagerWithServer(t)
  const { manager, project, serverDeviceId } = context
  await seedProjectBlobs(project, t, { photoCount: 5, audioCount: 0 })
  const seen = trackServerSyncState(project, serverDeviceId)

  project.$sync.start()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial, data }) =>
      initial.isSyncEnabled &&
      initial.want + initial.wanted === 0 &&
      !data.isSyncEnabled
  )
  await manager.closeConnections()

  assert(seen.hasOpenedData, 'data sync with the server opened')
  assert.equal(
    seen.last?.data.want,
    0,
    'server had everything before we disconnected'
  )
})

test('closing a project settles a closeConnections() that is waiting for its server', async (t) => {
  const context = await createRelayedManagerWithServer(t)
  const { manager, project, websockets } = context
  await seedProjectBlobs(project, t, { photoCount: 20, audioCount: 0 })
  await startSyncAndHoldMidUpload(context)

  let isSettled = false
  manager.closeConnections().then(() => (isSettled = true))
  await project.close()
  await waitFor(() => isSettled, { message: 'closeConnections() to resolve' })
  assert.equal(websockets[0].readyState, WebSocket.CLOSED)
})

test('connectServers() syncs config with the server, then disconnects by itself', async (t) => {
  const { project, projectId, server, serverDeviceId, websockets } =
    await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  const presets = await project.preset.getMany()
  const seen = trackServerSyncState(project, serverDeviceId)

  project.$sync.connectServers()
  await waitForServerGone({ project, serverDeviceId, websockets })

  assert(seen.last, 'server was connected')
  assert(!seen.hasOpenedData, 'data sync with the server never opened')
  assert.equal(project.$sync.getState().data.status, 'stopped')
  assert.equal(websockets.length, 1, 'one connection was made')
  assert.equal(
    await countServerPresets(server, projectId, presets.length),
    presets.length,
    'server has the config'
  )
})

test('connectServers() disconnects a server that never completes the handshake', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const { project, serverDeviceId, relay, websockets } =
    await createRelayedManagerWithServer(t)
  // Sync state has settled, so that only connecting can start the wait
  await waitFor(() => !isServerConnected(project, serverDeviceId))
  await clock.tickAsync(1000)
  const seen = trackServerSyncState(project, serverDeviceId)

  // Holds the server's side of the handshake, so it does not become a peer
  relay.pause()
  project.$sync.connectServers()
  await waitFor(() => websockets.length > 0)
  await clock.tickAsync(20_000)
  assert(
    websockets[0].readyState <= WebSocket.OPEN,
    'still connected 20 s after connecting'
  )

  // Past the 30 s that we wait for a server making no progress
  await clock.tickAsync(20_000)
  await waitForServerGone({ project, serverDeviceId, websockets })
  assert(!seen.last, 'server never appeared as a peer')
})

test('connectServers() disconnects a server that has stalled, and progress restarts the wait', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const { project, serverDeviceId, relay, websockets } =
    await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  const seen = trackServerSyncState(project, serverDeviceId)

  // Holds the server's side of the handshake, so it does not become a peer
  relay.pause()
  project.$sync.connectServers()
  await waitFor(() => websockets.length > 0)
  const [websocket] = websockets
  await clock.tickAsync(20_000)
  assert(
    !isServerConnected(project, serverDeviceId),
    'server has not appeared as a peer'
  )
  assert(
    websocket.readyState <= WebSocket.OPEN,
    'still connected 20 s after connecting with no progress'
  )

  relay.resume()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial }) => initial.want > 0
  )
  relay.pause()
  await clock.tickAsync(20_000)
  assert.equal(
    websocket.readyState,
    WebSocket.OPEN,
    'still connected 40 s after connecting, 20 s after the last progress'
  )

  await clock.tickAsync(20_000)
  await waitForServerGone({ project, serverDeviceId, websockets })
  assert(
    seen.last && seen.last.initial.want > 0,
    'server still wanted the config when we disconnected'
  )
})

test('start() while connectServers() is still syncing keeps the connection and syncs data', async (t) => {
  const { project, serverDeviceId, websockets } =
    await createRelayedManagerWithServer(t)
  await project.$importCategories({ filePath: defaultConfigPath })
  await seedProjectBlobs(project, t, { photoCount: 5, audioCount: 0 })

  project.$sync.connectServers()
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial }) => initial.want > 0
  )
  project.$sync.start()

  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial, data }) =>
      data.isSyncEnabled &&
      initial.want + initial.wanted + data.want + data.wanted === 0
  )
  assert.equal(websockets.length, 1, 'the open connection was used')
  assert.equal(websockets[0].readyState, WebSocket.OPEN, 'still connected')

  project.$sync.stop()
  await waitForServerGone({ project, serverDeviceId, websockets })
})

for (const when of [
  'before the server connects',
  'while the server is presyncing',
]) {
  test(`stop() straight after start(), ${when}, still disconnects the server`, async (t) => {
    const { project, serverDeviceId, websockets } =
      await createRelayedManagerWithServer(t)
    await project.$importCategories({ filePath: defaultConfigPath })
    const seen = trackServerSyncState(project, serverDeviceId)

    project.$sync.start()
    if (when === 'while the server is presyncing') {
      await waitForServerSyncState(project, serverDeviceId, () => true)
    }
    project.$sync.stop()

    await waitForServerGone({ project, serverDeviceId, websockets })
    assert(seen.last, 'server was connected')
    assert.equal(
      seen.last.initial.want,
      0,
      'server had finished presync before we disconnected'
    )
    assert(!seen.hasOpenedData, 'data sync with the server never opened')
    assert.equal(project.$sync.getState().data.status, 'stopped')
    assert.equal(websockets.length, 1, 'one connection was made')
  })
}

test('connecting again while a server connection is closing keeps track of the new connection', async (t) => {
  const { project, serverDeviceId, websockets } =
    await createRelayedManagerWithServer(t)

  project.$sync.connectServers()
  await waitFor(() => websockets.length > 0)
  // Withhold the close event, as when the closing handshake is slow
  const [closing] = websockets
  const emit = closing.emit.bind(closing)
  /** @type {undefined | (() => void)} */
  let emitClose
  closing.emit = (event, ...args) => {
    if (event !== 'close') return emit(event, ...args)
    emitClose = () => emit(event, ...args)
    return true
  }
  await waitFor(() => emitClose)

  project.$sync.start()
  await waitFor(() => websockets.length > 1)
  emitClose?.()
  await waitForSyncWithServer(project, serverDeviceId)

  project.$sync.stop()
  await waitFor(() => websockets[1].readyState === WebSocket.CLOSED, {
    message: 'stop() to close the new connection',
  })
})

test('closing a project closes its server connections', async (t) => {
  const { project, serverDeviceId, websockets } =
    await createRelayedManagerWithServer(t)
  project.$sync.start()
  await waitForServerSyncState(project, serverDeviceId, () => true)

  await project.close()
  await waitFor(() => websockets[0].readyState === WebSocket.CLOSED, {
    message: 'the server connection to close',
  })
})

test('disconnectServers() does nothing', async (t) => {
  const { project, serverDeviceId, websockets } =
    await createRelayedManagerWithServer(t)

  project.$sync.start()
  await waitForSyncWithServer(project, serverDeviceId)
  project.$sync.disconnectServers()
  await delay(500)
  assert.equal(websockets[0].readyState, WebSocket.OPEN, 'still connected')

  project.$sync.stop()
  await waitForServerGone({ project, serverDeviceId, websockets })
})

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

/** @typedef {SyncState['remoteDeviceSyncState'][string]} RemoteDeviceSyncState */

/**
 * A manager whose server websockets go through a relay that can be paused,
 * with a project that has a local test server as a member
 *
 * @param {import('node:test').TestContext} t
 */
async function createRelayedManagerWithServer(t) {
  const relay = await createWebsocketRelay()
  t.after(() => relay.close())
  /** @type {WebSocket[]} */
  const websockets = []
  const manager = createManager('seed', t, {
    makeWebsocket(url) {
      const websocket = relay.makeWebsocket(url)
      websockets.push(websocket)
      return websocket
    },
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
  // Only the websockets that sync makes from here on
  websockets.length = 0
  return {
    manager,
    project,
    projectId,
    server,
    serverDeviceId: serverPeer.deviceId,
    relay,
    websockets,
  }
}

/**
 * Start data sync, and pause the relay once the server is downloading data
 * from us and has nothing left to presync.
 *
 * @param {Awaited<ReturnType<typeof createRelayedManagerWithServer>>} context
 * @param {Parameters<MapeoProject['$sync']['start']>[0]} [startOptions]
 */
async function startSyncAndHoldMidUpload(
  { project, serverDeviceId, relay },
  startOptions
) {
  project.$sync.start(startOptions)
  await waitForServerSyncState(
    project,
    serverDeviceId,
    ({ initial, data }) =>
      data.isSyncEnabled && data.want > 0 && initial.want + initial.wanted === 0
  )
  relay.pause()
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
 * @param {(state: RemoteDeviceSyncState) => boolean} check
 */
async function waitForServerSyncState(project, serverDeviceId, check) {
  const isPassing = () => {
    const state = project.$sync.getState().remoteDeviceSyncState[serverDeviceId]
    return Boolean(state && check(state))
  }
  if (isPassing()) return
  // 'sync-state' is throttled, and a small transfer can finish within one window
  await pEvent(project.$sync[kSyncState], 'update', {
    filter: isPassing,
    timeout: 10_000,
  })
}

/**
 * Wait until the first websocket has been made and has closed, and the server
 * is no longer a peer
 *
 * @param {Pick<Awaited<ReturnType<typeof createRelayedManagerWithServer>>, 'project' | 'serverDeviceId' | 'websockets'>} context
 * @param {{ timeout?: number }} [opts]
 */
async function waitForServerGone(
  { project, serverDeviceId, websockets },
  { timeout = 20_000 } = {}
) {
  await waitFor(
    () =>
      websockets[0]?.readyState === WebSocket.CLOSED &&
      !isServerConnected(project, serverDeviceId),
    { timeout, message: 'the server to disconnect' }
  )
}

/**
 * The server's sync state as last seen, kept after it disconnects, and
 * whether data sync with it has been open at any point
 *
 * @param {MapeoProject} project
 * @param {string} serverDeviceId
 */
function trackServerSyncState(project, serverDeviceId) {
  /** @type {{ last: RemoteDeviceSyncState | undefined, hasOpenedData: boolean }} */
  const seen = { last: undefined, hasOpenedData: false }
  project.$sync.on('sync-state', ({ remoteDeviceSyncState }) => {
    const state = remoteDeviceSyncState[serverDeviceId]
    if (!state) return
    seen.last = state
    seen.hasOpenedData ||= state.data.isSyncEnabled
  })
  return seen
}

/**
 * The number of presets that the server has indexed, once it has `expected`
 * of them or has had 5 seconds to.
 *
 * @param {CloudServer} server
 * @param {string} projectId
 * @param {number} expected
 */
async function countServerPresets(server, projectId, expected) {
  // @ts-expect-error - does not exist on type
  const serverManager = /** @type {MapeoManager} */ (server.comapeo)
  const serverProject = await serverManager.getProject(projectId)
  let count = 0
  for (let attempt = 0; attempt < 50; attempt++) {
    count = (await serverProject.preset.getMany()).length
    if (count >= expected) break
    await delay(100)
  }
  return count
}

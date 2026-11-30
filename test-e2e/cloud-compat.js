import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  connectPeers,
  createManager,
  createOldManager,
  invite,
  waitForPeers,
} from './utils.js'
import {
  MULTI_DEVICE_TEST_TIMEOUT,
  createTestServer,
  findServerPeer,
  log,
  waitForNoPeersToBeConnected,
  waitForSyncWithServer,
} from './server-utils.js'

/** @import { MapeoManager } from '../src/mapeo-manager.js' */
/** @import { MapeoProject } from '../src/mapeo-project.js' */

// Versions of core in app releases that people still use. Each must be a
// devDependency alias and have a `createOldManager` overload.
const SHIPPED_VERSIONS = /** @type {const} */ ([
  '5.2.1',
  '5.4.1',
  '5.5.0',
  '7.1.0',
  '7.4.0',
  '7.5.2',
])

for (const version of /** @type {const} */ ([...SHIPPED_VERSIONS, 'current'])) {
  test(
    `@comapeo/core ${version} can add a server and sync through it`,
    { timeout: MULTI_DEVICE_TEST_TIMEOUT },
    async (t) => {
      const [client, current, { serverBaseUrl }] = await Promise.all([
        createClient(version, t),
        createManager('current', t),
        createTestServer(t),
      ])
      await client.setDeviceInfo({ name: 'client', deviceType: 'mobile' })
      await current.setDeviceInfo({ name: 'current', deviceType: 'mobile' })

      const projectId = await client.createProject({ name: 'compat' })
      const clientProject = await client.getProject(projectId)
      t.after(() => clientProject.$sync.disconnectServers())
      log(t, 'client addServerPeer')
      await clientProject.$member.addServerPeer(serverBaseUrl, {
        dangerouslyAllowInsecureConnections: true,
      })
      const serverPeer = await findServerPeer(clientProject)
      assert(serverPeer, 'client has the server as a member')
      const serverDeviceId = serverPeer.deviceId

      const disconnectPeers = connectPeers([client, current])
      t.after(disconnectPeers)
      await waitForPeers([client, current])
      log(t, 'invite current')
      await invite({ invitor: client, invitees: [current], projectId })
      const currentProject = await current.getProject(projectId)
      t.after(() => currentProject.$sync.disconnectServers())
      await waitUntil(
        async () => Boolean(await findServerPeer(currentProject)),
        'current client learns about the server'
      )

      // From here on, data can only move through the server
      await disconnectPeers()
      await Promise.all([
        waitForNoPeersToBeConnected(client),
        waitForNoPeersToBeConnected(current),
      ])

      // Minimal, so that every schema version accepts it
      const fromClient = await clientProject.observation.create({
        schemaName: 'observation',
        tags: { createdBy: 'client' },
        attachments: [],
      })
      const fromCurrent = await currentProject.observation.create({
        schemaName: 'observation',
        tags: { createdBy: 'current' },
        attachments: [],
      })

      log(t, 'client uploads to server')
      clientProject.$sync.start()
      clientProject.$sync.connectServers()
      await waitForSyncWithServer(clientProject, serverDeviceId)
      clientProject.$sync.disconnectServers()
      clientProject.$sync.stop()

      log(t, 'current syncs with server')
      currentProject.$sync.start()
      currentProject.$sync.connectServers()
      await waitForDoc(currentProject, fromClient.docId)
      await waitForSyncWithServer(currentProject, serverDeviceId)
      currentProject.$sync.disconnectServers()
      currentProject.$sync.stop()

      log(t, 'client downloads from server')
      clientProject.$sync.start()
      clientProject.$sync.connectServers()
      await waitForDoc(clientProject, fromCurrent.docId)
    }
  )
}

/**
 * Older managers are typed as the current one: the test only uses APIs that
 * every shipped version has.
 *
 * @param {typeof SHIPPED_VERSIONS[number] | 'current'} version
 * @param {import('node:test').TestContext} t
 * @returns {Promise<MapeoManager>}
 */
async function createClient(version, t) {
  if (version === 'current') return createManager('client', t)
  const manager = /** @type {MapeoManager} */ (
    /** @type {unknown} */ (
      await createOldManager(/** @type {'5.2.1'} */ (version), t, 'client')
    )
  )
  t.after(() => manager.close())
  return manager
}

/**
 * @param {MapeoProject} project
 * @param {string} docId
 */
function waitForDoc(project, docId) {
  return waitUntil(
    () => project.observation.getByDocId(docId).then(Boolean, () => false),
    `observation ${docId} synced`
  )
}

/**
 * @param {() => Promise<boolean>} check
 * @param {string} description
 */
async function waitUntil(check, description, timeout = 60_000) {
  const deadline = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${description}`)
    await delay(250)
  }
}

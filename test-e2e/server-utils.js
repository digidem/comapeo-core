import { execa, execaSync } from 'execa'
import createFastify from 'fastify'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import fsPromises from 'node:fs/promises'
import { pEvent } from 'p-event'
import * as comapeoCloud from '@comapeo/cloud'
import { fileURLToPath } from 'node:url'
import { temporaryDirectory } from 'tempy'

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
  process.env.REMOTE_SERVER_IMAGE ?? 'ghcr.io/digidem/comapeo-cloud:latest'
const FLY_CONFIG_PATH = fileURLToPath(
  new URL('./fixtures/fly.toml', import.meta.url)
)
// Unused by these tests, but comapeo-cloud 1.0 refuses a token under 32 characters
const SERVER_BEARER_TOKEN = 'unused-by-these-tests-0123456789'
const LOCAL_SERVER_IMAGE = process.env.LOCAL_SERVER_IMAGE

if (USE_REMOTE_SERVER && LOCAL_SERVER_IMAGE) {
  throw new Error('Set only one of REMOTE_TEST_SERVER and LOCAL_SERVER_IMAGE')
}

if (LOCAL_SERVER_IMAGE) {
  // Pulled here so that the download does not count against a test's timeout.
  // Not pulled if present, because the image may only exist on this machine.
  const { failed } = await execa(
    'docker',
    ['image', 'inspect', LOCAL_SERVER_IMAGE],
    { reject: false }
  )
  if (failed) {
    process.stderr.write(`docker pull ${LOCAL_SERVER_IMAGE}\n`)
    await execa('docker', ['pull', LOCAL_SERVER_IMAGE])
  }
}

/** @type {Set<string>} */
const containers = new Set()
// Test hooks do not run when the process is interrupted
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    if (containers.size > 0) {
      execaSync('docker', ['rm', '--force', ...containers], { reject: false })
    }
    process.exit(1)
  })
}

export const MULTI_DEVICE_TEST_TIMEOUT = USE_REMOTE_SERVER
  ? 10 * 60_000
  : LOCAL_SERVER_IMAGE
  ? 2 * 60_000
  : 60_000

const comapeoCoreUrl = new URL('..', import.meta.url)

/**
 * Runs the server in-process, in a local docker container
 * (`LOCAL_SERVER_IMAGE`) or on Fly (`REMOTE_TEST_SERVER`).
 *
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ serverBaseUrl: string }>}
 */
export async function createTestServer(t) {
  if (USE_REMOTE_SERVER) {
    return createRemoteTestServer(t)
  } else if (LOCAL_SERVER_IMAGE) {
    return createDockerTestServer(t, LOCAL_SERVER_IMAGE)
  } else {
    return createLocalTestServer(t)
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ serverBaseUrl: string }>}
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
    `SERVER_BEARER_TOKEN=${SERVER_BEARER_TOKEN}`,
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

  return { serverBaseUrl: `https://${appName}.fly.dev/` }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string} image
 * @returns {Promise<{ serverBaseUrl: string }>}
 */
async function createDockerTestServer(t, image) {
  const name = 'comapeo-core-test-' + randomBytes(4).toString('hex')
  // Registered first, because a failed `docker run` can leave a container
  t.after(async () => {
    // @ts-expect-error `passed` is missing from some versions of @types/node
    if (!t.passed) {
      const { all } = await execa('docker', ['logs', '--tail', '100', name], {
        all: true,
        reject: false,
      })
      log(t, `last server logs of ${name}:\n${all}`)
    }
    await execa('docker', ['rm', '--force', name], { reject: false })
    containers.delete(name)
  })
  containers.add(name)

  log(t, `docker run ${image} as ${name}`)
  // No data volume: a named volume is not writable by the 0.4.0 image's user
  await execa('docker', [
    'run',
    '--detach',
    '--name',
    name,
    '--publish',
    '127.0.0.1::8080',
    '--env',
    `SERVER_BEARER_TOKEN=${SERVER_BEARER_TOKEN}`,
    '--env',
    'SERVER_NAME=test server',
    image,
  ])

  const { stdout } = await execa('docker', ['port', name, '8080/tcp'])
  const { port } = new URL('http://' + stdout.split('\n')[0])
  const serverBaseUrl = `http://127.0.0.1:${port}/`

  // Generous, because an image of another architecture runs under emulation
  const deadline = Date.now() + 60_000
  while (!(await isHealthy(serverBaseUrl))) {
    if (Date.now() > deadline) {
      throw new Error(`Server ${name} did not become healthy`)
    }
    await delay(500)
  }

  return { serverBaseUrl }
}

/** @param {string} serverBaseUrl */
async function isHealthy(serverBaseUrl) {
  try {
    const res = await fetch(new URL('healthcheck', serverBaseUrl), {
      signal: AbortSignal.timeout(5_000),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ serverBaseUrl: string, server: FastifyInstance }>}
 */
export async function createLocalTestServer(t) {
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

  const serverOptions = {
    rootKey: randomBytes(16),
    projectMigrationsFolder,
    clientMigrationsFolder,
    dbFolder,
    coreStorage,
    serverName: 'test server',
    serverBearerToken: SERVER_BEARER_TOKEN,
  }
  // From 1.0, @comapeo/cloud runs on Fastify 5 and creates its own instance.
  // Drop the fallback once the devDependency is on 1.0 or later.
  /** @type {any} */
  const cloud = comapeoCloud
  const server = cloud.createServer
    ? cloud.createServer(serverOptions)
    : createFastify().register(cloud.default, serverOptions)
  const serverBaseUrl = await server.listen()
  t.after(() => server.close())
  return { server, serverBaseUrl }
}

/**
 * node:test prints a test's output only once it has finished, so these live
 * lines are the only record of where a hung test stopped.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} message
 */
export function log(t, message) {
  process.stderr.write(`${new Date().toISOString()} [${t.name}] ${message}\n`)
}

/**
 * @param {MapeoProject} project
 * @returns {Promise<undefined | MemberInfo>}
 */
export async function findServerPeer(project) {
  return (await project.$member.getMany({ includeLeft: true })).find(
    (member) => member.deviceType === 'selfHostedServer'
  )
}

/**
 * @param {MapeoManager} manager
 * @returns {Promise<void>}
 */
export function waitForNoPeersToBeConnected(manager) {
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
export async function waitForSyncWithServer(project, serverDeviceId) {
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

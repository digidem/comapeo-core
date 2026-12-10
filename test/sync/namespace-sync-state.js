import test from 'node:test'
import assert from 'node:assert/strict'
import pDefer from 'p-defer'
import { KeyManager } from '@comapeo/crypto'
import {
  NamespaceSyncState,
  combineStatus,
} from '../../src/sync/namespace-sync-state.js'
import {
  createCoreManager,
  waitForCores,
  getKeys,
  replicate,
} from '../helpers/core-manager.js'
import { randomBytes } from 'crypto'
import { BlobStore } from '../../src/blob-store/index.js'

test('sync cores in a namespace', async (t) => {
  const projectKeyPair = KeyManager.generateProjectKeypair()
  const rootKey1 = randomBytes(16)
  const rootKey2 = randomBytes(16)
  const km1 = new KeyManager(rootKey1)
  const km2 = new KeyManager(rootKey2)

  const cm1 = createCoreManager(t, {
    rootKey: rootKey1,
    projectKey: projectKeyPair.publicKey,
    projectSecretKey: projectKeyPair.secretKey,
  })
  const cm2 = createCoreManager(t, {
    rootKey: rootKey2,
    projectKey: projectKeyPair.publicKey,
  })

  await replicate(cm1, cm2, {
    kp1: km1.getIdentityKeypair(),
    kp2: km2.getIdentityKeypair(),
  })

  await Promise.all([
    waitForCores(cm1, getKeys(cm2, 'auth')),
    waitForCores(cm2, getKeys(cm1, 'auth')),
  ])

  const syncState1Sync = pDefer()
  const syncState2Sync = pDefer()

  const blobStore1 = new BlobStore({ coreManager: cm1 })
  const syncState1 = new NamespaceSyncState({
    coreManager: cm1,
    blobStore: blobStore1,
    namespace: 'auth',
    onUpdate: () => {
      const state = syncState1.getState()
      if (
        state.localState.want === 0 &&
        state.localState.wanted === 0 &&
        state.localState.have === 30
      ) {
        syncState1Sync.resolve(state.remoteStates)
      }
    },
    peerSyncControllers: new Map(),
  })

  const blobStore2 = new BlobStore({ coreManager: cm2 })
  const syncState2 = new NamespaceSyncState({
    coreManager: cm2,
    blobStore: blobStore2,
    namespace: 'auth',
    onUpdate: () => {
      const state = syncState2.getState()
      if (
        state.localState.want === 0 &&
        state.localState.wanted === 0 &&
        state.localState.have === 30
      ) {
        syncState2Sync.resolve(state.remoteStates)
      }
    },
    peerSyncControllers: new Map(),
  })

  const cm1Keys = getKeys(cm1, 'auth')
  const cm2Keys = getKeys(cm2, 'auth')

  const writer1 = cm1.getWriterCore('auth')
  await writer1.core.append(Array(20).fill('block'))
  await writer1.core.clear(0, 10)

  const writer2 = cm2.getWriterCore('auth')
  await writer2.core.append(Array(20).fill('block'))

  for (const key of cm1Keys) {
    if (key.equals(writer1.core.key)) continue
    const core = cm1.getCoreByKey(key)
    core?.download({ start: 0, end: -1 })
  }

  for (const key of cm2Keys) {
    if (key.equals(writer2.core.key)) continue
    const core = cm2.getCoreByKey(key)
    core?.download({ start: 0, end: -1 })
  }

  assert.deepEqual(
    await syncState1Sync.promise,
    {
      [km2.getIdentityKeypair().publicKey.toString('hex')]: {
        want: 0,
        wanted: 0,
        have: 30,
        status: 'started',
      },
    },
    'syncState1 is synced'
  )

  assert.deepEqual(
    await syncState2Sync.promise,
    {
      [km1.getIdentityKeypair().publicKey.toString('hex')]: {
        want: 0,
        wanted: 0,
        have: 30,
        status: 'started',
      },
    },
    'syncState2 is synced'
  )
  // BlobStores must be closed before CoreManagers, otherwise the cores are
  // closed before the BlobStore can clean up the replication streams and close
  // properly, which causes errors.
  await Promise.all([blobStore1.close(), blobStore2.close()])
})

test('replicate with updating data', async function (t) {
  const fillLength = 5000

  const projectKeyPair = KeyManager.generateProjectKeypair()

  const cm1 = createCoreManager(t, {
    projectKey: projectKeyPair.publicKey,
    projectSecretKey: projectKeyPair.secretKey,
  })
  const cm2 = createCoreManager(t, { projectKey: projectKeyPair.publicKey })

  const writer1 = cm1.getWriterCore('auth')
  for (let i = 0; i < fillLength; i = i + 100) {
    const blocks = new Array(100).fill(null).map((b, i) => `block ${i}`)
    writer1.core.append(blocks)
  }

  const writer2 = cm2.getWriterCore('auth')
  for (let i = 0; i < fillLength; i = i + 100) {
    const blocks = new Array(100).fill(null).map((b, i) => `block ${i}`)
    writer2.core.append(blocks)
  }

  await replicate(cm1, cm2)

  await Promise.all([
    waitForCores(cm1, getKeys(cm2, 'auth')),
    waitForCores(cm2, getKeys(cm1, 'auth')),
  ])

  const syncState1Sync = pDefer()
  const syncState2Sync = pDefer()

  const blobStore1 = new BlobStore({ coreManager: cm1 })
  const syncState1 = new NamespaceSyncState({
    coreManager: cm1,
    blobStore: blobStore1,
    namespace: 'auth',
    onUpdate: () => {
      const { localState } = syncState1.getState()
      const synced =
        localState.wanted === 0 && localState.have === fillLength * 2
      if (synced) syncState1Sync.resolve()
    },
    peerSyncControllers: new Map(),
  })

  const blobStore2 = new BlobStore({ coreManager: cm2 })
  const syncState2 = new NamespaceSyncState({
    coreManager: cm2,
    blobStore: blobStore2,
    namespace: 'auth',
    onUpdate: () => {
      const { localState } = syncState2.getState()
      const synced =
        localState.wanted === 0 && localState.have === fillLength * 2
      if (synced) syncState2Sync.resolve()
    },
    peerSyncControllers: new Map(),
  })

  const cm1Keys = getKeys(cm1, 'auth')
  const cm2Keys = getKeys(cm2, 'auth')

  for (const key of cm1Keys) {
    if (key.equals(writer1.core.key)) continue
    const core = cm1.getCoreByKey(key)
    core?.download({ start: 0, end: -1 })
  }

  for (const key of cm2Keys) {
    if (key.equals(writer2.core.key)) continue
    const core = cm2.getCoreByKey(key)
    core?.download({ start: 0, end: -1 })
  }

  await Promise.all([syncState1Sync.promise, syncState2Sync.promise])
  await Promise.all([blobStore1.close(), blobStore2.close()])
})

test('state includes cores added after it was read', async (t) => {
  const cm = createCoreManager(t)
  // Only used by the blob namespace
  const blobStore = /** @type {any} */ ({})
  let updates = 0
  const syncState = new NamespaceSyncState({
    coreManager: cm,
    blobStore,
    namespace: 'config',
    onUpdate: () => updates++,
    peerSyncControllers: new Map(),
  })

  const before = syncState.getState().coreCount
  const updatesBefore = updates
  cm.addCore(randomBytes(32), 'config')
  await new Promise((resolve) => process.nextTick(resolve))

  assert.equal(syncState.getState().coreCount, before + 1)
  assert(updates > updatesBefore, 'onUpdate called for the new core')
})

test("state includes a core's blocks once its bitfield has loaded", async (t) => {
  const cm = createCoreManager(t)
  const { core } = cm.getWriterCore('config')
  await core.ready()
  await core.append(['a', 'b'])

  const syncState = new NamespaceSyncState({
    coreManager: cm,
    // Only used by the blob namespace
    blobStore: /** @type {any} */ ({}),
    namespace: 'config',
    onUpdate: () => {},
    peerSyncControllers: new Map(),
  })

  assert.equal(syncState.getState().localState.have, 0, 'read before load')
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(syncState.getState().localState.have, 2)
})

test("a peer's status for a namespace does not depend on the order of its cores", () => {
  /** @typedef {import('../../src/sync/core-sync-state.js').PeerNamespaceState['status']} Status */
  /** @type {Array<[Status[], Status]>} */
  const cases = [
    [['stopped', 'stopped'], 'stopped'],
    [['started', 'started'], 'started'],
    [['stopped', 'started'], 'started'],
    [['stopped', 'starting'], 'starting'],
    [['started', 'starting'], 'starting'],
    [['stopped', 'started', 'starting'], 'starting'],
  ]
  for (const [statuses, expected] of cases) {
    for (const ordered of [statuses, [...statuses].reverse()]) {
      assert.equal(ordered.reduce(combineStatus), expected, ordered.join(', '))
    }
  }
})

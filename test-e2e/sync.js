import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { pEvent } from 'p-event'
import { setTimeout as delay } from 'timers/promises'
import { request } from 'undici'
import FakeTimers from '@sinonjs/fake-timers'
import { map } from 'iterpal'
import {
  connectPeers,
  createManager,
  createManagers,
  createProjectPair,
  invite,
  isListening,
  seedDatabases,
  seedProjectBlobs,
  seedProjectDatabase,
  waitForPeers,
  waitForSync,
} from './utils.js'
import {
  connectProjectsControllably,
  createTcpRelay,
} from './controllable-wire.js'
import { kCoreManager } from '../src/mapeo-project.js'
import { getKeys } from '../test/helpers/core-manager.js'
import { NAMESPACES, PRESYNC_NAMESPACES } from '../src/constants.js'
import { generate } from '@mapeo/mock-data'
import { valueOf } from '../src/utils.js'
import pTimeout from 'p-timeout'
import { BLOCKED_ROLE_ID, COORDINATOR_ROLE_ID } from '../src/roles.js'
import { kSyncState } from '../src/sync/sync-api.js'
import { PeerDisconnectedError } from '../src/errors.js'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
/** @import { State } from '../src/sync/sync-api.js' */
/** @import { BlobId, BlobVariant } from '../src/types.js' */
/** @import { MapeoProject } from '../src/mapeo-project.js' */
/** @import { MapeoManager } from '../src/mapeo-manager.js' */

const SCHEMAS_INITIAL_SYNC = ['preset', 'field']

test('Create and sync data', { timeout: 100_000 }, async (t) => {
  const COUNT = 10
  const managers = await createManagers(COUNT, t)
  const [invitor, ...invitees] = managers
  const disconnect = connectPeers(managers)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })
  await disconnect()

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )

  const generatedDocs = (await seedDatabases(projects)).flat()
  const generatedSchemaNames = generatedDocs.reduce((acc, cur) => {
    acc.add(cur.schemaName)
    return acc
  }, new Set())

  const disconnectPeers = connectPeers(managers)
  t.after(disconnectPeers)
  await waitForSync(projects, 'initial')

  await Promise.all(
    map(generatedSchemaNames, (schemaName) =>
      Promise.all(
        map(projects, async (project) => {
          const deviceId = project.deviceId.slice(0, 7)
          // @ts-ignore - to complex to narrow `schemaName` to valid values
          const docs = await project[schemaName].getMany()
          const expected = generatedDocs.filter(
            (v) => v.schemaName === schemaName
          )
          if (SCHEMAS_INITIAL_SYNC.includes(schemaName)) {
            assert.deepEqual(
              new Set(docs),
              new Set(expected),
              `All ${schemaName} docs synced to ${deviceId}`
            )
          } else {
            assert.notEqual(
              docs.length,
              expected.length,
              `Not all ${schemaName} docs synced to ${deviceId}`
            )
          }
        })
      )
    )
  )

  for (const project of projects) {
    project.$sync.start()
  }

  await waitForSync(projects, 'full')

  await Promise.all(
    map(generatedSchemaNames, (schemaName) =>
      Promise.all(
        map(projects, async (project) => {
          const deviceId = project.deviceId.slice(0, 7)
          // @ts-ignore - too complex to narrow `schemaName` to valid values
          const docs = await project[schemaName].getMany()
          const expected = generatedDocs.filter(
            (v) => v.schemaName === schemaName
          )
          assert.deepEqual(
            new Set(docs),
            new Set(expected),
            `All ${schemaName} docs synced to ${deviceId}`
          )
        })
      )
    )
  )
})

test('syncing blobs', async (t) => {
  const managers = await createManagers(4, t)
  const [invitor, ...invitees] = managers

  let disconnectPeers = connectPeers(managers)
  t.after(() => disconnectPeers())

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })
  await disconnectPeers()

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const [invitorProject] = projects

  const blobs = await seedProjectBlobs(invitorProject, t, {
    photoCount: 50,
    audioCount: 20,
  })

  disconnectPeers = connectPeers(managers)
  await syncProjects(projects)

  for (const { blobId, hashes } of blobs) {
    for (const project of projects) {
      for (const variant of ['original', 'preview', 'thumbnail']) {
        if (blobId.type !== 'photo' && variant !== 'original') continue
        await assertHasBlob(
          project,
          // @ts-expect-error
          { ...blobId, variant },
          // @ts-expect-error
          hashes[variant]
        )
      }
    }
  }
})

test('non-archive devices only sync a subset of blobs', async (t) => {
  const managers = await createManagers(3, t)
  const [invitor, invitee1, invitee2] = managers

  invitee1.setIsArchiveDevice(false)

  const disconnectPeers = connectPeers(managers)
  t.after(() => disconnectPeers())

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees: [invitee1, invitee2], projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const [invitorProject, invitee1Project, invitee2Project] = projects
  const [invitorBlobs, invitee1Blobs, invitee2Blobs] = await Promise.all(
    projects.map((p) =>
      seedProjectBlobs(p, t, { photoCount: 50, audioCount: 20 })
    )
  )

  await t.test('originals do not sync to non-archive devices', async () => {
    await syncProjects(projects)

    // Invitee1 should not have the original variants
    for (const { blobId } of [invitorBlobs, invitee2Blobs].flat()) {
      await assertDoesNotHaveBlob(invitee1Project, {
        ...blobId,
        variant: 'original',
      })
    }

    // Invitor and invitee2 should have all blobs, invitee1 should only have
    // the preview and thumbnail variants
    for (const { blobId, hashes } of [
      invitorBlobs,
      invitee1Blobs,
      invitee2Blobs,
    ].flat()) {
      await assertHasBlob(
        invitorProject,
        { ...blobId, variant: 'original' },
        hashes.original
      )
      await assertHasBlob(
        invitee2Project,
        { ...blobId, variant: 'original' },
        hashes.original
      )
      if (blobId.type !== 'photo') continue
      for (const variant of /** @type {const} */ (['preview', 'thumbnail'])) {
        for (const project of projects) {
          await assertHasBlob(
            project,
            { ...blobId, variant },
            // @ts-expect-error
            hashes[variant]
          )
        }
      }
    }
  })

  await t.test(
    'originals sync when a device switches to be an archive device',
    async () => {
      invitee1.setIsArchiveDevice(true)
      await syncProjects(projects)

      for (const { blobId, hashes } of [
        invitorBlobs,
        invitee1Blobs,
        invitee2Blobs,
      ].flat()) {
        await assertHasBlob(
          invitee1Project,
          { ...blobId, variant: 'original' },
          hashes.original
        )
      }
    }
  )

  await t.test('device can toggle archive status while syncing', async (t) => {
    projects.map((p) => p.$sync.start())
    await waitForSync(projects, 'full')

    invitee2.setIsArchiveDevice(false)
    const newInvitorBlobs = await seedProjectBlobs(invitorProject, t, {
      photoCount: 10,
      audioCount: 5,
    })
    await waitForSync(projects, 'full')

    for (const { blobId, hashes } of newInvitorBlobs) {
      await assertHasBlob(
        invitorProject,
        { ...blobId, variant: 'original' },
        hashes.original
      )
      await assertHasBlob(
        invitee1Project,
        { ...blobId, variant: 'original' },
        hashes.original
      )
      await assertDoesNotHaveBlob(invitee2Project, {
        ...blobId,
        variant: 'original',
      })
      if (blobId.type !== 'photo') continue
      for (const variant of /** @type {const} */ (['preview', 'thumbnail'])) {
        for (const project of projects) {
          await assertHasBlob(
            project,
            { ...blobId, variant },
            // @ts-expect-error
            hashes[variant]
          )
        }
      }
    }
  })
})

// This test catches a bug where when a peer does not want any blobs from a
// particular core, the sync state thinks the peer still wants all blobs, if
// that core is added via sync after the device has already set themselves as a
// non-archive device. We simulate this scenario by only writing audio blobs to
// seed the database, which do not have any previews or thumbnails, so nothing
// should sync with a non-archive device.
test('non-archive devices sync subset when nothing to downlad', async (t) => {
  const managers = await createManagers(3, t)
  const [invitor, invitee1, invitee2] = managers

  invitee1.setIsArchiveDevice(false)

  const disconnectPeers = connectPeers(managers)
  t.after(() => disconnectPeers())

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees: [invitee1, invitee2], projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const [invitorProject, invitee1Project, invitee2Project] = projects
  const [invitorBlobs, invitee1Blobs, invitee2Blobs] = await Promise.all(
    projects.map((p) =>
      seedProjectBlobs(p, t, { photoCount: 0, audioCount: 50 })
    )
  )

  await syncProjects(projects)

  // Invitee1 should not have the original variants
  for (const { blobId } of [invitorBlobs, invitee2Blobs].flat()) {
    await assertDoesNotHaveBlob(invitee1Project, {
      ...blobId,
      variant: 'original',
    })
  }

  // Invitor and invitee2 should have all blobs, invitee1 should only have
  // the preview and thumbnail variants
  for (const { blobId, hashes } of [
    invitorBlobs,
    invitee1Blobs,
    invitee2Blobs,
  ].flat()) {
    await assertHasBlob(
      invitorProject,
      { ...blobId, variant: 'original' },
      hashes.original
    )
    await assertHasBlob(
      invitee2Project,
      { ...blobId, variant: 'original' },
      hashes.original
    )
    if (blobId.type !== 'photo') continue
    for (const variant of /** @type {const} */ (['preview', 'thumbnail'])) {
      for (const project of projects) {
        await assertHasBlob(
          project,
          { ...blobId, variant },
          // @ts-expect-error
          hashes[variant]
        )
      }
    }
  }
})

test('Can switch to non-archive device after creating or joining project', async (t) => {
  const managers = await createManagers(4, t)
  const [invitor, ...invitees] = managers

  const disconnectPeers = connectPeers(managers)
  t.after(() => disconnectPeers())

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const invitee1Blobs = await seedProjectBlobs(projects[1], t, {
    photoCount: 50,
    audioCount: 20,
  })

  await waitForSync(projects, 'initial')

  invitor.setIsArchiveDevice(false)
  invitees[1].setIsArchiveDevice(false)

  await syncProjects(projects)

  for (const { blobId, hashes } of invitee1Blobs) {
    // Non-archive devices should not have the original variants
    await assertDoesNotHaveBlob(projects[0], {
      ...blobId,
      variant: 'original',
    })
    await assertDoesNotHaveBlob(projects[2], {
      ...blobId,
      variant: 'original',
    })
    // Archive devices should have all blobs
    await assertHasBlob(
      projects[1],
      { ...blobId, variant: 'original' },
      hashes.original
    )
    await assertHasBlob(
      projects[3],
      { ...blobId, variant: 'original' },
      hashes.original
    )
  }
})

test('start and stop sync', async function (t) {
  // Checks that both peers need to start syncing for data to sync, and that
  // $sync.stop() actually stops data syncing
  const COUNT = 2
  const managers = await createManagers(COUNT, t)
  const [invitor, ...invitees] = managers
  const disconnect = connectPeers(managers)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const [invitorProject, inviteeProject] = projects

  const obs1 = await invitorProject.observation.create(
    valueOf(generate('observation')[0])
  )
  await waitForSync(projects, 'initial')
  inviteeProject.$sync.start()

  await assert.rejects(
    () => waitForSync(projects, 'full', { timeout: 1_000 }),
    'wait for sync times out'
  )

  await assert.rejects(
    () => inviteeProject.observation.getByDocId(obs1.docId),
    'before both peers have started sync, doc does not sync'
  )

  invitorProject.$sync.start()

  // Use the same timeout as above, to check that it would have synced given the timeout
  await waitForSync(projects, 'full', { timeout: 1_000 })

  const obs1Synced = await inviteeProject.observation.getByDocId(obs1.docId)

  assert.deepEqual(obs1Synced, obs1, 'observation is synced')

  inviteeProject.$sync.stop()

  const obs2 = await inviteeProject.observation.create(
    valueOf(generate('observation')[0])
  )
  await waitForSync(projects, 'initial')

  await assert.rejects(
    () => waitForSync(projects, 'full', { timeout: 1_000 }),
    'wait for sync times out'
  )

  await assert.rejects(
    () => invitorProject.observation.getByDocId(obs2.docId),
    'after stopping sync, data does not sync'
  )

  inviteeProject.$sync.start()

  await waitForSync(projects, 'full')

  const obs2Synced = await invitorProject.observation.getByDocId(obs2.docId)

  assert.deepEqual(obs2Synced, obs2, 'observation is synced')

  await disconnect()
})

test('sync only happens if both sides are enabled', async (t) => {
  const managers = await createManagers(2, t)
  const [invitor, ...invitees] = managers

  const disconnect = connectPeers(managers)
  t.after(disconnect)

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  t.after(() => Promise.all(projects.map((project) => project.close())))
  const [invitorProject, inviteeProject] = projects

  const generatedObservations = generate('observation', { count: 3 })

  const obs1 = await invitorProject.observation.create(
    valueOf(generatedObservations[0])
  )
  const obs2 = await inviteeProject.observation.create(
    valueOf(generatedObservations[1])
  )

  await waitForSync(projects, 'initial')

  invitorProject.$sync.start()
  inviteeProject.$sync.start()
  await waitForSync(projects, 'full')

  assert(await inviteeProject.observation.getByDocId(obs1.docId))
  assert(await invitorProject.observation.getByDocId(obs2.docId))

  invitorProject.$sync.stop()
  inviteeProject.$sync.stop()

  const obs3 = await invitorProject.observation.create(
    valueOf(generatedObservations[2])
  )

  invitorProject.$sync.start()

  await assert.rejects(
    () => waitForSync(projects, 'full', { timeout: 2_000 }),
    'wait for sync times out'
  )

  await assert.rejects(
    () => inviteeProject.observation.getByDocId(obs3.docId),
    'one side stopping sync should prevent data from syncing'
  )

  inviteeProject.$sync.start()

  // Use the same timeout as above, to check that it would have synced given the timeout
  await waitForSync(projects, 'full', { timeout: 2_000 })

  assert(
    await inviteeProject.observation.getByDocId(obs3.docId),
    'syncs once both sides are enabled'
  )
})

test('stopping sync keeps serving a peer that is still downloading', async (t) => {
  const pair = await createProjectPair(t)
  const { invitorProject, inviteeProject } = pair

  const blobs = await seedProjectBlobs(invitorProject, t, {
    photoCount: 20,
    audioCount: 0,
  })
  const link = await startSyncAndHoldMidTransfer(t, pair, { want: true })

  /** @type {State['data'][]} */ const dataStatesAfterStop = []
  invitorProject.$sync.on('sync-state', ({ data }) => {
    dataStatesAfterStop.push(data)
  })
  invitorProject.$sync.stop()
  assert.deepEqual(
    invitorProject.$sync.getState().data,
    { isSyncEnabled: true, status: 'stopping' },
    'invitor is finishing with the invitee before stopping'
  )
  link.resume()

  await inviteeProject.$sync.waitForSync('full', { timeoutMs: 10_000 })

  for (const { blobId, hashes } of blobs) {
    for (const variant of ['original', 'preview', 'thumbnail']) {
      await assertHasBlob(
        inviteeProject,
        // @ts-expect-error
        { ...blobId, variant },
        // @ts-expect-error
        hashes[variant],
        'invitee received everything the invitor had before it stopped'
      )
    }
  }

  await waitForSyncStopped(invitorProject)
  assert.deepEqual(
    invitorProject.$sync.getState().data,
    { isSyncEnabled: false, status: 'stopped' },
    'invitor has stopped once the invitee has everything'
  )
  for (const data of dataStatesAfterStop) {
    assert.equal(
      data.isSyncEnabled,
      data.status === 'stopping',
      'data sync stays enabled exactly as long as it is stopping'
    )
  }

  const [laterBlob] = await seedProjectBlobs(invitorProject, t, {
    photoCount: 1,
    audioCount: 0,
  })
  await delay(1000)
  await assertDoesNotHaveBlob(
    inviteeProject,
    { ...laterBlob.blobId, variant: 'original' },
    'blob added after stopping does not sync'
  )
})

test('stopping sync finishes downloading from a peer', async (t) => {
  const pair = await createProjectPair(t)
  const { invitorProject, inviteeProject } = pair

  const blobs = await seedProjectBlobs(inviteeProject, t, {
    photoCount: 20,
    audioCount: 0,
  })
  const link = await startSyncAndHoldMidTransfer(t, pair, { wanted: true })

  invitorProject.$sync.stop()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'invitor is finishing with the invitee before stopping'
  )
  link.resume()

  await waitForSyncStopped(invitorProject)
  await assertHasBlobs(
    invitorProject,
    blobs,
    'invitor finished downloading from the invitee after stopping'
  )
})

test('both sides stopping mid-sync finish syncing with each other', async (t) => {
  const pair = await createProjectPair(t)
  const { invitorProject, inviteeProject } = pair

  // Both data namespaces outstanding in both directions when they stop
  const seedOpts = {
    schemas: /** @type {const} */ (['observation']),
    seedCounts: new Map(/** @type {const} */ ([['observation', 300]])),
  }
  const [, , invitorBlobs, inviteeBlobs] = await Promise.all([
    seedProjectDatabase(invitorProject, seedOpts),
    seedProjectDatabase(inviteeProject, seedOpts),
    seedProjectBlobs(invitorProject, t, { photoCount: 10, audioCount: 0 }),
    seedProjectBlobs(inviteeProject, t, { photoCount: 10, audioCount: 0 }),
  ])
  const link = await startSyncAndHoldMidTransfer(t, pair, {
    want: true,
    wanted: true,
  })

  invitorProject.$sync.stop()
  inviteeProject.$sync.stop()
  for (const project of [invitorProject, inviteeProject]) {
    assert.equal(
      project.$sync.getState().data.status,
      'stopping',
      'both sides are finishing with each other'
    )
  }
  link.resume()

  await waitForSync([invitorProject, inviteeProject], 'full')
  await Promise.all([
    waitForSyncStopped(invitorProject),
    waitForSyncStopped(inviteeProject),
  ])
  await assertHasBlobs(
    inviteeProject,
    invitorBlobs,
    'invitee finished downloading from the invitor'
  )
  await assertHasBlobs(
    invitorProject,
    inviteeBlobs,
    'invitor finished downloading from the invitee'
  )
})

test('a peer that connects after stopping sync is not sent data', async (t) => {
  const managers = await createManagers(3, t)
  const [invitor, invitee, latecomer] = managers

  const disconnectAll = connectPeers(managers)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees: [invitee, latecomer], projectId })
  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const [invitorProject, inviteeProject, latecomerProject] = projects
  await waitForSync(projects, 'initial')
  await disconnectAll()

  const blobs = await seedProjectBlobs(invitorProject, t, {
    photoCount: 20,
    audioCount: 0,
  })

  const disconnectInvitee = connectPeers([invitor, invitee])
  t.after(disconnectInvitee)
  const inviteeIsDownloading = waitForPeerData(
    invitorProject,
    invitee.deviceId,
    (data) => data.isSyncEnabled && data.want > 0
  )
  for (const project of projects) project.$sync.start()
  await inviteeIsDownloading

  invitorProject.$sync.stop()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'invitor is stopping'
  )

  const disconnectLatecomer = connectPeers([invitor, latecomer])
  t.after(disconnectLatecomer)
  await waitForSync([invitorProject, latecomerProject], 'initial')

  await inviteeProject.$sync.waitForSync('full', { timeoutMs: 10_000 })
  await waitForSyncStopped(invitorProject)

  await delay(1000)
  assert.deepEqual(
    invitorProject.$sync.getState().remoteDeviceSyncState[latecomer.deviceId]
      ?.data.isSyncEnabled,
    false,
    'invitor never enabled data sync with the latecomer'
  )
  for (const { blobId } of blobs) {
    await assertDoesNotHaveBlob(
      latecomerProject,
      { ...blobId, variant: 'original' },
      'latecomer did not receive any blobs'
    )
  }
})

test('stopping sync drops a peer that stops making progress', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitee, invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  await startSyncAndHoldMidTransfer(t, pair, { want: true })

  invitorProject.$sync.stop()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'invitor is finishing with the invitee before stopping'
  )
  await clock.tickAsync(20_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'still finishing 20 s after stopping with no progress'
  )

  // Past the 30 s that a stopped side waits for a peer making no progress
  await clock.tickAsync(20_000)
  await waitForSyncStopped(invitorProject)
  const { remoteDeviceSyncState } = invitorProject.$sync.getState()
  const inviteeState = remoteDeviceSyncState[invitee.deviceId]
  assert(inviteeState, 'invitee is still connected')
  assert(!inviteeState.data.isSyncEnabled, 'data sync with invitee is closed')
  assert(inviteeState.data.want > 0, 'invitee still wanted blocks when dropped')
})

test('stopping sync keeps waiting for a slow peer that is making progress', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitee, invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const link = await startSyncAndHoldMidTransfer(t, pair, {
    want: true,
    latencyMs: 20,
  })

  const inviteeWant = () =>
    invitorProject.$sync.getState().remoteDeviceSyncState[invitee.deviceId]
      ?.data.want ?? 0

  invitorProject.$sync.stop()
  await clock.tickAsync(20_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'still finishing 20 s after stopping with no progress'
  )

  // Let a little through, so the stall timer restarts
  const wantBefore = inviteeWant()
  const inviteeProgressed = pEvent(invitorProject.$sync, 'sync-state', {
    filter: () => inviteeWant() < wantBefore,
    timeout: 10_000,
  })
  link.resume()
  await inviteeProgressed
  link.pause()
  assert(inviteeWant() > 0, 'invitee still wants blocks')

  await clock.tickAsync(20_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'still finishing 40 s after stopping, 20 s after the last progress'
  )

  await clock.tickAsync(20_000)
  await waitForSyncStopped(invitorProject)
})

test('stopping sync finishes when the peer it is waiting for disconnects', async (t) => {
  const pair = await createProjectPair(t)
  const { invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const link = await startSyncAndHoldMidTransfer(t, pair, { want: true })

  invitorProject.$sync.stop()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'invitor is stopping'
  )

  await link.destroy()
  await waitForSyncStopped(invitorProject)
})

for (const afterStop of [false, true]) {
  const what = afterStop
    ? 'closeConnections() after stop()'
    : 'closeConnections()'
  test(`${what} finishes with a peer that is mid data transfer, then closes the connection`, async (t) => {
    const pair = await createProjectPair(t)
    const { invitor, invitee, invitorProject, inviteeProject } = pair
    const blobs = await seedProjectBlobs(invitorProject, t, {
      photoCount: 20,
      audioCount: 0,
    })
    const { relay, port } = await connectThroughRelay(t, pair)
    await startSyncAndHoldMidTransfer(t, pair, { want: true, link: relay })

    if (afterStop) invitorProject.$sync.stop()
    const closed = invitor.closeConnections()
    await delay(200)
    assert(!(await isListening(port)), 'stopped listening at once')
    assert(
      await isConnected(invitor, invitee),
      'still connected while the invitee is downloading'
    )
    relay.resume()

    await settlesBeforeStall(closed)
    assert(!(await isConnected(invitor, invitee)), 'connection is closed')
    await assertHasBlobs(
      inviteeProject,
      blobs,
      'invitee received everything before the connection closed'
    )
    assert.equal(
      invitorProject.$sync.getState().data.status,
      afterStop ? 'stopped' : 'syncing',
      'closing connections does not change whether data sync is on'
    )
  })
}

test('closeConnections() with graceMs closes a connection that has not finished when the time is up', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const { relay } = await connectThroughRelay(t, pair)
  await startSyncAndHoldMidTransfer(t, pair, { want: true, link: relay })

  const closed = invitor.closeConnections({ graceMs: 5000 })
  await clock.tickAsync(4000)
  assert(
    await isConnected(invitor, invitee),
    'still connected before the time is up'
  )

  await clock.tickAsync(2000)
  await settlesBeforeStall(closed)
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
})

test('the last closeConnections() call sets graceMs, for every pending call', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const { relay } = await connectThroughRelay(t, pair)
  await startSyncAndHoldMidTransfer(t, pair, { want: true, link: relay })

  const closed = [
    invitor.closeConnections({ graceMs: 2000 }),
    invitor.closeConnections(),
  ]
  await clock.tickAsync(4000)
  assert(
    await isConnected(invitor, invitee),
    'still connected after the first time, which the second call cleared'
  )

  closed.push(invitor.closeConnections({ graceMs: 2000 }))
  await clock.tickAsync(3000)
  await settlesBeforeStall(Promise.all(closed))
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
})

test('closeConnections() closes a connection that makes no progress for 30 s', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const { relay } = await connectThroughRelay(t, pair)
  await startSyncAndHoldMidTransfer(t, pair, { want: true, link: relay })

  const closed = invitor.closeConnections()
  await clock.tickAsync(20_000)
  assert(
    await isConnected(invitor, invitee),
    'still connected 20 s after closing with no progress'
  )

  await clock.tickAsync(20_000)
  await settlesBeforeStall(closed)
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
})

test('allowConnections() cancels a closeConnections() that is still finishing', async (t) => {
  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject, inviteeProject } = pair
  const blobs = await seedProjectBlobs(invitorProject, t, {
    photoCount: 20,
    audioCount: 0,
  })
  const { relay, port } = await connectThroughRelay(t, pair)
  await startSyncAndHoldMidTransfer(t, pair, { want: true, link: relay })

  const closed = invitor.closeConnections()
  await invitor.allowConnections()
  await settlesBeforeStall(closed)
  relay.resume()

  await waitForSync([invitorProject, inviteeProject], 'full')
  await assertHasBlobs(inviteeProject, blobs, 'the transfer completed')
  assert(await isConnected(invitor, invitee), 'the connection was kept')
  assert(await isListening(port), 'listening again')
})

test('closeConnections() keeps a connection open until every project has finished with it', async (t) => {
  const managers = await createManagers(2, t)
  const [invitor, invitee] = managers
  const disconnect = connectPeers(managers)
  const [idle, busy] = await Promise.all(
    ['idle', 'busy'].map(async (name) => {
      const projectId = await invitor.createProject({ name })
      await invite({ invitor, invitees: [invitee], projectId })
      const [invitorProject, inviteeProject] = await Promise.all(
        managers.map((m) => m.getProject(projectId))
      )
      return { invitor, invitee, invitorProject, inviteeProject }
    })
  )
  await disconnect()
  const blobs = await seedProjectBlobs(busy.invitorProject, t, {
    photoCount: 20,
    audioCount: 0,
  })

  const { relay } = await connectThroughRelay(t, busy)
  await waitForSync([idle.invitorProject, idle.inviteeProject], 'initial')
  await startSyncAndHoldMidTransfer(t, busy, { want: true, link: relay })

  const closed = invitor.closeConnections()
  await delay(500)
  assert(
    await isConnected(invitor, invitee),
    'still connected, though one of the projects has nothing left to sync'
  )
  relay.resume()

  await settlesBeforeStall(closed)
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
  await assertHasBlobs(
    busy.inviteeProject,
    blobs,
    'invitee received everything before the connection closed'
  )
})

test('closeConnections() finishes pre-sync with a device that has only just connected', async (t) => {
  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject, inviteeProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const blobIndexHave = (/** @type {MapeoProject} */ project) =>
    project.$sync[kSyncState].getState().blobIndex.localState.have

  const connected = connectThroughRelay(t, pair)
  const stateAtClose = await pEvent(invitorProject.$sync, 'sync-state', {
    filter: (state) => invitee.deviceId in state.remoteDeviceSyncState,
  })
  const closed = invitor.closeConnections()
  await connected

  assert(
    !stateAtClose.remoteDeviceSyncState[invitee.deviceId].initial.isSyncEnabled,
    'test setup: pre-sync was not open yet'
  )
  await settlesBeforeStall(closed)
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
  assert.equal(
    blobIndexHave(inviteeProject),
    blobIndexHave(invitorProject),
    'invitee received the pre-sync data before the connection closed'
  )
})

test('closeConnections() closes a connection at once when nothing is left to sync', async (t) => {
  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject, inviteeProject } = pair
  await connectThroughRelay(t, pair)
  await waitForSync([invitorProject, inviteeProject], 'initial')

  await settlesBeforeStall(invitor.closeConnections())
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
})

test('closing a project settles a closeConnections() that is waiting for it', async (t) => {
  const pair = await createProjectPair(t)
  const { invitor, invitee, invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  const { relay } = await connectThroughRelay(t, pair)
  await startSyncAndHoldMidTransfer(t, pair, { want: true, link: relay })

  const closed = invitor.closeConnections()
  await invitorProject.close()
  await settlesBeforeStall(closed)
  assert(!(await isConnected(invitor, invitee)), 'connection is closed')
})

test('data sync is still on after closing and allowing connections, unless it has been idle for too long', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const manager = createManager('test', t)
  const project = await manager.getProject(
    await manager.createProject({ name: 'Mapeo' })
  )

  project.$sync.start({ stopAfterIdleMs: 60_000 })
  await manager.closeConnections()
  await clock.tickAsync(30_000)
  await manager.allowConnections()
  assert.equal(
    project.$sync.getState().data.status,
    'syncing',
    'still on when connections are allowed again within the idle time'
  )

  await manager.closeConnections()
  // As if the device was suspended: the clock moves on and no timer fires
  clock.setSystemTime(Date.now() + 60_000)
  await manager.allowConnections()
  assert.equal(
    project.$sync.getState().data.status,
    'stopped',
    'stopped when the idle time passed while connections were closed'
  )
})

test('stopping again after starting restarts the stall timer', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  await startSyncAndHoldMidTransfer(t, pair, { want: true })

  invitorProject.$sync.stop()
  await clock.tickAsync(20_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'still finishing 20 s after the first stop'
  )

  invitorProject.$sync.start()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'syncing',
    'starting again cancels the stop'
  )
  invitorProject.$sync.stop()

  // 40 s after the first stop: the timer from the first stop would have fired
  await clock.tickAsync(20_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'still finishing 20 s after the second stop'
  )

  await clock.tickAsync(20_000)
  await waitForSyncStopped(invitorProject)
})

test('starting sync again after dropping a stalled peer resumes downloading', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitee, invitorProject, inviteeProject } = pair
  const invitorBlobs = await seedProjectBlobs(invitorProject, t, {
    photoCount: 20,
    audioCount: 0,
  })
  const link = await startSyncAndHoldMidTransfer(t, pair, { want: true })

  invitorProject.$sync.stop()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'invitor is finishing with the invitee before stopping'
  )
  await clock.tickAsync(40_000)
  await waitForSyncStopped(invitorProject)
  const dropped = invitorProject.$sync.getState()
  assert(
    !dropped.remoteDeviceSyncState[invitee.deviceId]?.data.isSyncEnabled,
    'data sync with the stalled invitee is closed'
  )

  invitorProject.$sync.start()
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'syncing',
    'invitor is syncing again'
  )
  link.resume()

  await waitForSync([invitorProject, inviteeProject], 'full')

  await assertHasBlobs(
    inviteeProject,
    invitorBlobs,
    'invitee downloaded the rest of the invitor blobs after starting again'
  )
})

test('the idle timer does not fire after the project is closed', async (t) => {
  const [manager] = await createManagers(1, t)
  const project = await manager.getProject(await manager.createProject())
  project.$sync.start({ stopAfterIdleMs: 200 })

  let statesAfterClose = 0
  await project.close()
  project.$sync.on('sync-state', () => statesAfterClose++)
  await delay(500)
  assert.equal(statesAfterClose, 0)
})

test('data sync stops once it has been idle, and new data restarts the countdown', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const { invitor, invitee, invitorProject, inviteeProject } =
    await createProjectPair(t)
  const projects = [invitorProject, inviteeProject]
  const disconnect = connectPeers([invitor, invitee])
  t.after(disconnect)

  for (const project of projects) {
    project.$sync.start({ stopAfterIdleMs: 10_000 })
  }
  await waitForSync(projects, 'full')
  await clock.tickAsync(9000)

  const observation = await invitorProject.observation.create(
    valueOf(generate('observation')[0])
  )
  await waitForSync(projects, 'full')
  assert(
    await inviteeProject.observation.getByDocId(observation.docId),
    'invitee receives doc'
  )
  await clock.tickAsync(9000)
  for (const project of projects) {
    assert.equal(
      project.$sync.getState().data.status,
      'syncing',
      'still syncing 18 s after starting, 9 s after the new data'
    )
  }

  await clock.tickAsync(2000)
  await Promise.all(projects.map(waitForSyncStopped))

  invitorProject.$sync.start({ stopAfterIdleMs: 20_000 })
  await clock.tickAsync(19_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'syncing',
    'starting again restarts the countdown with the new time'
  )
  await clock.tickAsync(2000)
  await waitForSyncStopped(invitorProject)
})

for (const deviceWithData of /** @type {const} */ (['starter', 'other'])) {
  test(`data sync stops once idle when the other device never starts it (${deviceWithData} device has the data)`, async (t) => {
    const clock = FakeTimers.install({ shouldAdvanceTime: true })
    t.after(() => clock.uninstall())

    const { invitor, invitee, invitorProject, inviteeProject } =
      await createProjectPair(t)
    const projectWithData =
      deviceWithData === 'starter' ? invitorProject : inviteeProject
    await projectWithData.observation.create(
      valueOf(generate('observation')[0])
    )
    const disconnect = connectPeers([invitor, invitee])
    t.after(disconnect)
    await waitForSync([invitorProject, inviteeProject], 'initial')

    /** @param {{ want: number, wanted: number }} data */
    const isOutstanding = (data) =>
      (deviceWithData === 'starter' ? data.want : data.wanted) > 0
    await waitForPeerData(invitorProject, invitee.deviceId, isOutstanding)
    invitorProject.$sync.start({ stopAfterIdleMs: 10_000 })
    await clock.tickAsync(8000)
    assert.equal(
      invitorProject.$sync.getState().data.status,
      'syncing',
      'still syncing before the idle time'
    )

    await clock.tickAsync(4000)
    assert.equal(
      invitorProject.$sync.getState().data.status,
      'stopped',
      'stopped at the idle time, with no data transfer to finish'
    )
    const { data } =
      invitorProject.$sync.getState().remoteDeviceSyncState[invitee.deviceId]
    assert(
      isOutstanding(data),
      'data is still outstanding, so the devices never became synced'
    )
  })
}

test('a peer that creates data but never starts data sync does not keep sync on', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const { invitor, invitee, invitorProject, inviteeProject } =
    await createProjectPair(t)
  const disconnect = connectPeers([invitor, invitee])
  t.after(disconnect)
  await waitForSync([invitorProject, inviteeProject], 'initial')

  invitorProject.$sync.start({ stopAfterIdleMs: 60_000 })
  for (const count of [1, 2]) {
    await clock.tickAsync(25_000)
    await inviteeProject.observation.create(valueOf(generate('observation')[0]))
    await waitForPeerData(
      invitorProject,
      invitee.deviceId,
      (data) => data.wanted >= count
    )
  }
  assert.equal(invitorProject.$sync.getState().data.status, 'syncing')

  await clock.tickAsync(15_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopped',
    'stopped at the idle time, though the invitor learned of new data 15 s before'
  )
})

test('data sync stops after 5 minutes idle by default, with nobody connected', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const project = await createProject(t)

  project.$sync.start()
  await clock.tickAsync(299_000)
  assert.equal(project.$sync.getState().data.status, 'syncing')
  await clock.tickAsync(2000)
  assert.equal(project.$sync.getState().data.status, 'stopped')
})

test('data sync never stops by itself with stopAfterIdleMs: false', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const project = await createProject(t)

  project.$sync.start({ stopAfterIdleMs: false })
  await clock.tickAsync(999_999_999)
  assert.equal(project.$sync.getState().data.status, 'syncing')
})

test('a peer connecting restarts the idle countdown', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const { invitor, invitee, invitorProject, inviteeProject } =
    await createProjectPair(t)
  invitorProject.$sync.start({ stopAfterIdleMs: 60_000 })
  await clock.tickAsync(55_000)

  const disconnect = connectPeers([invitor, invitee])
  t.after(disconnect)
  await waitForSync([invitorProject, inviteeProject], 'initial')
  await clock.tickAsync(10_000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'syncing',
    'still syncing after the idle time counted from start(), with no data moved'
  )

  const observation = await invitorProject.observation.create(
    valueOf(generate('observation')[0])
  )
  inviteeProject.$sync.start({ stopAfterIdleMs: false })
  await waitForSync([invitorProject, inviteeProject], 'full')
  assert(
    await inviteeProject.observation.getByDocId(observation.docId),
    'a peer that connected just before the idle time is served'
  )

  await clock.tickAsync(61_000)
  await waitForSyncStopped(invitorProject)
})

test('idle is measured by the wall clock, and presync activity does not count', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const project = await createProject(t)

  project.$sync.start({ stopAfterIdleMs: 3_600_000 })
  // As if the device was suspended: the clock moves on and no timer fires
  clock.setSystemTime(Date.now() + 3_600_001)
  assert.equal(project.$sync.getState().data.status, 'syncing')

  await project.field.create(valueOf(generate('field')[0]))
  await waitForSyncStopped(project)
})

test('data added once the idle time has passed, before sync has stopped, restarts the countdown', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const project = await createProject(t)

  project.$sync.start({ stopAfterIdleMs: 3_600_000 })
  await clock.tickAsync(1000)
  clock.setSystemTime(Date.now() + 3_600_000)

  const stateUpdated = pEvent(project.$sync, 'sync-state')
  await project.observation.create(valueOf(generate('observation')[0]))
  await stateUpdated
  assert.equal(project.$sync.getState().data.status, 'syncing')
})

test('data sync still stops once idle after the clock is set back', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const project = await createProject(t)

  project.$sync.start({ stopAfterIdleMs: 10_000 })
  clock.setSystemTime(Date.now() - 3_600_000)
  await clock.tickAsync(21_000)
  assert.equal(project.$sync.getState().data.status, 'stopped')
})

test('idle stop finishes with a peer that is mid data transfer', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())

  const pair = await createProjectPair(t)
  const { invitorProject } = pair
  await seedProjectBlobs(invitorProject, t, { photoCount: 20, audioCount: 0 })
  await startSyncAndHoldMidTransfer(t, pair, { want: true })

  invitorProject.$sync.start({ stopAfterIdleMs: 10_000 })
  await clock.tickAsync(8000)
  assert.equal(invitorProject.$sync.getState().data.status, 'syncing')

  await clock.tickAsync(5000)
  assert.equal(
    invitorProject.$sync.getState().data.status,
    'stopping',
    'idle, and finishing with the invitee before stopping'
  )

  // Past the 30 s that a stopped side waits for a peer making no progress
  await clock.tickAsync(40_000)
  await waitForSyncStopped(invitorProject)
})

test('deprecated autostopDataSyncAfter and setAutostopDataSyncTimeout', async (t) => {
  const clock = FakeTimers.install({ shouldAdvanceTime: true })
  t.after(() => clock.uninstall())
  const project = await createProject(t)

  project.$sync.start({ autostopDataSyncAfter: 10_000 })
  await clock.tickAsync(9000)
  assert.equal(project.$sync.getState().data.status, 'syncing')
  await clock.tickAsync(2000)
  assert.equal(
    project.$sync.getState().data.status,
    'stopped',
    'a number is read as stopAfterIdleMs'
  )

  project.$sync.start({ autostopDataSyncAfter: null })
  project.$sync.setAutostopDataSyncTimeout(10_000)
  await clock.tickAsync(999_999_999)
  assert.equal(
    project.$sync.getState().data.status,
    'syncing',
    'null is read as false, and setAutostopDataSyncTimeout() does nothing'
  )

  project.$sync.start({ stopAfterIdleMs: 10_000, autostopDataSyncAfter: null })
  await clock.tickAsync(11_000)
  assert.equal(
    project.$sync.getState().data.status,
    'stopped',
    'stopAfterIdleMs wins when both are given'
  )
})

test('validates stopAfterIdleMs', async (t) => {
  const project = await createProject(t)

  const invalid = [-Infinity, 0, 1.23, 2 ** 31, Infinity]
  for (const ms of invalid) {
    for (const options of [
      { stopAfterIdleMs: ms },
      { autostopDataSyncAfter: ms },
    ]) {
      assert.throws(() => project.$sync.start(options), {
        code: 'AUTO_STOP_TIMEOUT_ERROR',
      })
    }
  }

  assert(!project.$sync.getState().data.isSyncEnabled, 'sync is not enabled')
})

test('shares cores', async function (t) {
  const COUNT = 5
  const managers = await createManagers(COUNT, t)
  const [invitor, ...invitees] = managers
  const disconnectPeers = connectPeers(managers)
  t.after(disconnectPeers)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const coreManagers = projects.map((p) => p[kCoreManager])

  await waitForSync(projects, 'initial')

  for (const ns of PRESYNC_NAMESPACES) {
    for (const cm of coreManagers) {
      const keyCount = getKeys(cm, ns).length
      assert.equal(keyCount, COUNT, 'expected number of cores')
    }
  }

  // Currently need to start syncing to share other keys - this might change if
  // we add keys based on coreOwnership records
  for (const project of projects) {
    project.$sync.start()
  }
  const everyoneEnabledDataSyncPromise = await Promise.all(
    projects.map((project) =>
      pEvent(project.$sync, 'sync-state', (state) => state.data.isSyncEnabled)
    )
  )

  await waitForSync(projects, 'full')
  await everyoneEnabledDataSyncPromise

  for (const ns of NAMESPACES) {
    for (const cm of coreManagers) {
      const keyCount = getKeys(cm, ns).length
      assert.equal(keyCount, COUNT, 'expected number of cores')
    }
  }
})

test('no sync capabilities === no namespaces sync apart from auth', async (t) => {
  const COUNT = 3
  const [invitor, invitee] = await createManagers(2, t)
  // A blocked device never completes initial sync, so joining waits for the
  // full initial-sync timeout.
  const blocked = createManager('device2-device_type_unspecified', t, {
    __testOnlyInitialSyncTimeoutMs: 5_000,
  })
  await blocked.setDeviceInfo({
    name: 'device2-device_type_unspecified',
    deviceType: 'device_type_unspecified',
  })
  const managers = [invitor, invitee, blocked]
  const disconnect1 = connectPeers(managers)

  t.after(() => disconnect1())

  const projectId = await invitor.createProject({ name: 'Mapeo' })

  await invite({
    invitor,
    invitees: [blocked],
    projectId,
    roleId: BLOCKED_ROLE_ID,
  })
  await invite({
    invitor,
    invitees: [invitee],
    projectId,
    roleId: COORDINATOR_ROLE_ID,
  })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )

  t.after(() => Promise.all(projects.map((p) => p.close())))

  const [invitorProject, inviteeProject] = projects

  assert.equal(
    (await invitorProject.$member.getById(blocked.deviceId)).role.roleId,
    BLOCKED_ROLE_ID,
    'invitor sees blocked participant as part of the project'
  )
  assert.equal(
    (await inviteeProject.$member.getById(blocked.deviceId)).role.roleId,
    BLOCKED_ROLE_ID,
    'invitee sees blocked participant as part of the project'
  )

  const generatedDocs = (await seedDatabases([inviteeProject])).flat()
  const configDocsCount = generatedDocs.filter(
    (doc) => doc.schemaName !== 'observation'
  ).length
  const dataDocsCount = generatedDocs.length - configDocsCount

  for (const project of projects) {
    project.$sync.start()
  }

  await waitForSync([inviteeProject, invitorProject], 'full')

  // waitForSync doesn't cover the blocked device, so give it time to learn every
  // core. On timeout, fall through to the assertions below.
  const blockedProject = projects[2]
  const deadline = Date.now() + 10_000
  while (
    Date.now() < deadline &&
    !NAMESPACES.every(
      (ns) =>
        blockedProject.$sync[kSyncState].getState()[ns].coreCount === COUNT
    )
  ) {
    await delay(50)
  }

  // Reaching into internals here, but only to validate the result of the test, so not fully e2e
  const [invitorState, inviteeState, blockedState] = projects.map((p) =>
    p.$sync[kSyncState].getState()
  )

  // Config docs + deviceInfo per member + device info by the invitor
  const expectedConfigs = configDocsCount + COUNT + COUNT - 1
  assert.equal(invitorState.config.localState.have, expectedConfigs) // count device info doc for each invited device
  assert.equal(invitorState.data.localState.have, dataDocsCount)
  assert.equal(blockedState.config.localState.have, 2) // just the device info docs
  assert.equal(blockedState.data.localState.have, 0) // no data docs synced

  for (const ns of NAMESPACES) {
    assert.equal(invitorState[ns].coreCount, 3, `invitor got cores for ${ns}`)
    assert.equal(inviteeState[ns].coreCount, 3, `invitee got cores for ${ns}`)
    assert.equal(blockedState[ns].coreCount, 3, `blocked got cores for ${ns}`)
    assert.deepEqual(
      invitorState[ns].localState,
      inviteeState[ns].localState,
      `invitor/invitee have same local state for ${ns}`
    )
  }
})

test('Sync state emitted when starting and stopping sync', async function (t) {
  const COUNT = 2
  const managers = await createManagers(COUNT, t)
  const [invitor, ...invitees] = managers
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  t.after(() => project.close())

  /** @type {State[]} */ const statesBeforeStart = []

  /** @type {State[]} */ let states = statesBeforeStart
  project.$sync.on('sync-state', (state) => states.push(state))

  const disconnect = connectPeers(managers)
  t.after(disconnect)
  await invite({ invitor, invitees, projectId })
  // Give the invitee something to want. It never starts data sync, so stop()
  // has no one to finish with and must stop at once.
  await project.observation.create(valueOf(generate('observation')[0]))
  const inviteeProject = await invitees[0].getProject(projectId)
  await waitForSync([project, inviteeProject], 'initial')

  /** @type {State[]} */ const statesAfterStart = []
  states = statesAfterStart
  project.$sync.start()
  assert(
    statesAfterStart.length >= 1,
    'Expected at least one event after starting'
  )
  for (const state of statesAfterStart) {
    assert(state.data.isSyncEnabled, 'data namespaces are enabled')
  }

  await delay(500)

  /** @type {State[]} */ const statesAfterStop = []
  states = statesAfterStop
  project.$sync.stop()

  for (const state of statesAfterStart) {
    assert(state.data.isSyncEnabled, 'data namespaces are enabled')
  }

  assert(
    statesAfterStop.length >= 1,
    'Expected at least one event after stopping'
  )
  for (const state of statesAfterStop) {
    assert(!state.data.isSyncEnabled, 'data namespaces are disabled')
  }
})

test('updates sync state when peers are added', async (t) => {
  const managers = await createManagers(2, t)
  const [invitor, ...invitees] = managers
  const [invitee] = invitees

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const invitorProject = await invitor.getProject(projectId)
  t.after(() => invitorProject.close())

  await invitorProject.observation.create(valueOf(generate('observation')[0]))
  assert.deepEqual(
    invitorProject.$sync.getState(),
    {
      initial: { isSyncEnabled: true },
      data: { isSyncEnabled: false, status: 'stopped' },
      remoteDeviceSyncState: {},
    },
    'data sync state is correct at start'
  )

  const disconnectPeers = connectPeers(managers)
  t.after(disconnectPeers)
  await invite({ invitor, invitees, projectId })

  assert.deepEqual(
    invitorProject.$sync.getState(),
    {
      initial: { isSyncEnabled: true },
      data: { isSyncEnabled: false, status: 'stopped' },
      remoteDeviceSyncState: {
        [invitee.deviceId]: {
          initial: { isSyncEnabled: true, want: 0, wanted: 0 },
          data: { isSyncEnabled: false, want: 1, wanted: 0 },
        },
      },
    },
    'there should be something to sync'
  )
})

test('Correct sync state prior to data sync', async function (t) {
  const COUNT = 6
  const managers = await createManagers(COUNT, t)
  const [invitor, ...invitees] = managers
  const projectId = await invitor.createProject({ name: 'Mapeo' })

  const disconnect1 = connectPeers(managers)

  await invite({ invitor, invitees, projectId })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )

  for (const project of projects) {
    const { remoteDeviceSyncState } = project.$sync.getState()
    const otherDeviceCount = Object.keys(remoteDeviceSyncState).length
    assert.equal(otherDeviceCount, COUNT - 1)
  }

  const generated = await seedDatabases(projects, { schemas: ['observation'] })
  await waitForSync(projects, 'initial')

  // Disconnect and reconnect, because currently pre-have messages about data
  // sync state are only shared on first connection
  await disconnect1()
  const disconnect2 = connectPeers(managers)
  await waitForPeers(managers)

  const expected = managers.map((manager, index) => {
    /** @type {State['remoteDeviceSyncState']} */ const remoteDeviceSyncState =
      {}

    const myDocs = generated[index]

    for (const [otherIndex, otherManager] of managers.entries()) {
      if (manager === otherManager) continue

      const otherDocs = generated[otherIndex]
      const wanted = otherDocs.length
      const want = myDocs.length

      remoteDeviceSyncState[otherManager.deviceId] = {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want, wanted },
      }
    }

    return {
      initial: { isSyncEnabled: true },
      data: { isSyncEnabled: false, status: 'stopped' },
      remoteDeviceSyncState,
    }
  })

  await Promise.all(
    projects.map((project, i) =>
      pEvent(project.$sync, 'sync-state', (syncState) =>
        isDeepStrictEqual(syncState, expected[i])
      )
    )
  )

  const syncState = projects.map((p) => p.$sync.getState())
  assert.deepEqual(syncState, expected)

  await disconnect2()
  await Promise.all(projects.map((p) => p.close()))
})

test('pre-haves are updated', async (t) => {
  const managers = await createManagers(2, t)
  const [invitor, ...invitees] = managers
  const [invitee] = invitees

  const disconnect = connectPeers(managers)
  t.after(disconnect)

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees, projectId })
  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  for (const project of projects) t.after(() => project.close())
  const [invitorProject, inviteeProject] = projects
  await waitForSync(projects, 'initial')

  assert.deepEqual(
    invitorProject.$sync.getState().remoteDeviceSyncState[invitee.deviceId]
      .data,
    {
      isSyncEnabled: false,
      want: 0,
      wanted: 0,
    },
    'Invitor project should have nothing to sync at start'
  )
  assert.deepEqual(
    inviteeProject.$sync.getState().remoteDeviceSyncState[invitor.deviceId]
      .data,
    {
      isSyncEnabled: false,
      want: 0,
      wanted: 0,
    },
    'Invitee project should have nothing to sync at start'
  )

  const invitorToSyncPromise = pEvent(
    invitorProject.$sync,
    'sync-state',
    ({ remoteDeviceSyncState }) =>
      remoteDeviceSyncState[invitee.deviceId]?.data.want > 0
  )
  const inviteeToSyncPromise = pEvent(
    inviteeProject.$sync,
    'sync-state',
    ({ remoteDeviceSyncState }) =>
      remoteDeviceSyncState[invitor.deviceId]?.data.wanted > 0
  )

  await invitorProject.observation.create(valueOf(generate('observation')[0]))

  await Promise.all([invitorToSyncPromise, inviteeToSyncPromise])

  assert.deepEqual(
    inviteeProject.$sync.getState().remoteDeviceSyncState[invitor.deviceId]
      .data,
    {
      isSyncEnabled: false,
      want: 0,
      wanted: 1,
    },
    'Invitee project should learn about something to sync'
  )
})

test('data sync state is properly updated as data sync is enabled and disabled', async (t) => {
  const managers = await createManagers(3, t)
  const [invitor, ...invitees] = managers

  const disconnect = connectPeers(managers)
  t.after(disconnect)

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const invitorProject = await invitor.getProject(projectId)
  invitorProject.observation.create(valueOf(generate('observation')[0]))
  await invite({ invitor, invitees, projectId })
  const inviteesProjects = await Promise.all(
    invitees.map((m) => m.getProject(projectId))
  )
  await waitForSync([invitorProject, ...inviteesProjects], 'initial')

  assert.deepEqual(
    invitorProject.$sync.getState().remoteDeviceSyncState,
    {
      [invitees[0].deviceId]: {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want: 1, wanted: 0 },
      },
      [invitees[1].deviceId]: {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want: 1, wanted: 0 },
      },
    },
    "from the invitor's perspective, remote peers want one document and data sync is disabled"
  )
  assert.deepEqual(
    inviteesProjects[0].$sync.getState().remoteDeviceSyncState,
    {
      [invitorProject.deviceId]: {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want: 0, wanted: 1 },
      },
      [invitees[1].deviceId]: {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want: 0, wanted: 0 },
      },
    },
    "from one invitee's perspective, one remote peer has a document and data sync is disabled"
  )

  invitorProject.$sync.start()

  assert.ok(
    invitorProject.$sync.getState().data.isSyncEnabled,
    'after enabled sync, data sync is enabled for local device'
  )
  assert.deepEqual(
    invitorProject.$sync.getState().remoteDeviceSyncState,
    {
      [invitees[0].deviceId]: {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want: 1, wanted: 0 },
      },
      [invitees[1].deviceId]: {
        initial: { isSyncEnabled: true, want: 0, wanted: 0 },
        data: { isSyncEnabled: false, want: 1, wanted: 0 },
      },
    },
    'data sync is still disabled for remote peers'
  )

  const inviteeAppearsEnabledPromise = pEvent(
    invitorProject.$sync,
    'sync-state',
    ({ remoteDeviceSyncState }) =>
      remoteDeviceSyncState[invitees[0].deviceId]?.data.isSyncEnabled
  )
  const invitorProjectSyncedWithFirstInviteePromise = pEvent(
    invitorProject.$sync,
    'sync-state',
    ({ remoteDeviceSyncState }) => {
      const remoteData = remoteDeviceSyncState[invitees[0].deviceId]?.data ?? {}
      return remoteData.want + remoteData.wanted === 0
    }
  )
  const firstInviteeProjectSyncedWithInvitorPromise = pEvent(
    inviteesProjects[0].$sync,
    'sync-state',
    ({ remoteDeviceSyncState }) => {
      const remoteData = remoteDeviceSyncState[invitor.deviceId]?.data ?? {}
      return remoteData.want + remoteData.wanted === 0
    }
  )

  inviteesProjects[0].$sync.start()

  assert.ok(
    inviteesProjects[0].$sync.getState().data.isSyncEnabled,
    'invitee has data sync enabled after starting sync'
  )

  await inviteeAppearsEnabledPromise

  assert(
    invitorProject.$sync.getState().remoteDeviceSyncState[invitees[0].deviceId]
      ?.data.isSyncEnabled,
    'one invitee has enabled data sync'
  )
  assert(
    !invitorProject.$sync.getState().remoteDeviceSyncState[invitees[1].deviceId]
      ?.data.isSyncEnabled,
    'other invitee has not enabled data sync'
  )

  await Promise.all([
    invitorProjectSyncedWithFirstInviteePromise,
    firstInviteeProjectSyncedWithInvitorPromise,
  ])

  const inviteeAppearsDisabledPromise = pEvent(
    invitorProject.$sync,
    'sync-state',
    ({ remoteDeviceSyncState }) =>
      !remoteDeviceSyncState[invitees[0].deviceId]?.data.isSyncEnabled
  )

  inviteesProjects[0].$sync.stop()

  await inviteeAppearsDisabledPromise

  const finalRemoteDeviceSyncState =
    invitorProject.$sync.getState().remoteDeviceSyncState
  assert.deepEqual(
    finalRemoteDeviceSyncState[invitees[0].deviceId],
    {
      initial: { isSyncEnabled: true, want: 0, wanted: 0 },
      data: { isSyncEnabled: false, want: 0, wanted: 0 },
    },
    'one invitee is disabled but settled'
  )
  assert.deepEqual(
    finalRemoteDeviceSyncState[invitees[1].deviceId],
    {
      initial: { isSyncEnabled: true, want: 0, wanted: 0 },
      data: { isSyncEnabled: false, want: 1, wanted: 0 },
    },
    'other invitee is still disabled, still wants something'
  )
})

test(
  'Sync state with disconnected peer (disconnected peer wants)',
  { timeout: 100_000 },
  async (t) => {
    // 1. Connect to a peer, invite it
    // 2. Disconnect from the peer
    // 3. Connect to a new peer, invite it
    // 4. Wait for initial sync with new peer
    // 5. Sync should complete with new peer

    const managers = await createManagers(3, t)
    const [invitor, inviteeA, inviteeB] = managers
    const disconnectA = connectPeers([invitor, inviteeA])
    const projectId = await invitor.createProject({ name: 'Mapeo' })
    await invite({ invitor, invitees: [inviteeA], projectId })

    const [invitorProject, inviteeAProject] = await Promise.all(
      [invitor, inviteeA].map((m) => m.getProject(projectId))
    )

    await Promise.all(
      [invitorProject, inviteeAProject].map((p) =>
        p.$sync.waitForSync('initial')
      )
    )

    await disconnectA()

    const disconnectB = connectPeers([invitor, inviteeB])
    await invite({ invitor, invitees: [inviteeB], projectId })
    await pTimeout(invitorProject.$sync.waitForSync('initial'), {
      milliseconds: 1000,
      message: 'invitor should complete initial sync with inviteeB',
    })

    await disconnectB()
  }
)

test(
  'Sync state with disconnected peer (want data from peer)',
  { timeout: 100_000 },
  async (t) => {
    // 1. Connect to two peers, invite them
    // 2. One peer adds an observation, does not sync it
    // 3. Wait until other two peers "know" about that observation
    // 4. Disconnect peer that added observation
    // 5. Attempt to sync remaining connected peers
    // 6. Sync should complete with remaining connected peer

    const managers = await createManagers(3, t)
    const [invitor, inviteeA, inviteeB] = managers
    const disconnectA = connectPeers([invitor, inviteeA])
    const disconnectB = connectPeers([invitor, inviteeB])
    const projectId = await invitor.createProject({ name: 'Mapeo' })
    await invite({ invitor, invitees: [inviteeA, inviteeB], projectId })

    const [invitorProject, inviteeAProject, inviteeBProject] =
      await Promise.all(
        [invitor, inviteeA, inviteeB].map((m) => m.getProject(projectId))
      )

    await inviteeAProject.observation.create(
      valueOf(generate('observation')[0])
    )

    await Promise.all(
      [invitorProject, inviteeAProject].map((p) =>
        p.$sync.waitForSync('initial')
      )
    )

    // Need to wait for pre-have of inviteeA observation to be received
    await new Promise((res) => {
      invitorProject.$sync[kSyncState].on('state', function onState(state) {
        if (state.data.localState.want === 1) {
          invitorProject.$sync[kSyncState].removeListener('state', onState)
          res(void 0)
        }
      })
    })
    await disconnectA()

    invitorProject.$sync.start()
    inviteeBProject.$sync.start()

    await pTimeout(invitorProject.$sync.waitForSync('full'), {
      milliseconds: 1000,
      message: 'invitor should complete full sync with inviteeB',
    })

    await disconnectB()
  }
)

test(
  'waitForSync rejects when the only peer disconnects before sync completes',
  { timeout: 100_000 },
  async (t) => {
    const managers = await createManagers(2, t)
    const [invitor, invitee] = managers
    const disconnect = connectPeers(managers)
    t.after(disconnect)
    const projectId = await invitor.createProject({ name: 'Mapeo' })
    await invite({ invitor, invitees: [invitee], projectId })

    const projects = await Promise.all(
      managers.map((m) => m.getProject(projectId))
    )
    const [invitorProject, inviteeProject] = projects

    const obs = await invitorProject.observation.create(
      valueOf(generate('observation')[0])
    )
    await waitForSync(projects, 'initial')

    // Only the invitee enables data sync, so the observation can never arrive
    inviteeProject.$sync.start()

    // Need to wait for pre-have of invitor observation to be received
    await pEvent(
      inviteeProject.$sync[kSyncState],
      'state',
      (state) => state.data.localState.want === 1
    )

    await Promise.all([
      assert.rejects(
        inviteeProject.$sync.waitForSync('full'),
        { code: PeerDisconnectedError.code },
        'waitForSync rejects rather than reporting synced with no peers'
      ),
      disconnect(),
    ])

    await assert.rejects(
      () => inviteeProject.observation.getByDocId(obs.docId),
      'observation did not sync'
    )
  }
)

test(
  'sync continues when a peer reconnects while its old connection is still open',
  { timeout: 60_000 },
  async (t) => {
    const { invitorProject: projectA, inviteeProject: projectB } =
      await createProjectPair(t)
    const projects = [projectA, projectB]

    const link1 = connectProjectsControllably(projectA, projectB)
    t.after(() => link1.destroy())
    projectA.$sync.start()
    projectB.$sync.start()
    await waitForSync(projects, 'full')

    // Same device connects again while its first connection is still open
    const peerAdded = projects.map((p) =>
      pEvent(p[kCoreManager].creatorCore, 'peer-add')
    )
    const link2 = connectProjectsControllably(projectA, projectB)
    t.after(() => link2.destroy())
    await Promise.all(peerAdded)
    await waitForSync(projects, 'full')

    await link1.destroy()

    for (const [project, other] of [
      [projectA, projectB],
      [projectB, projectA],
    ]) {
      const label = [project, other]
        .map((p) => p.deviceId.slice(0, 7))
        .join(' -> ')
      const remote = await waitForRemoteDeviceSync(project, other.deviceId)
      assert.equal(
        remote?.initial.isSyncEnabled,
        true,
        `${label}: initial sync still enabled`
      )
      assert.equal(
        remote?.data.isSyncEnabled,
        true,
        `${label}: data sync still enabled`
      )
    }

    const observation = await projectA.observation.create(
      valueOf(generate('observation')[0])
    )
    await waitForSync(projects, 'full', { timeout: 5000 })
    const synced = await projectB.observation.getByDocId(observation.docId)
    assert.equal(synced.docId, observation.docId, 'observation reached B')
  }
)

/**
 * Wait for `project` to report both namespace groups syncing with `deviceId`,
 * returning the last observed remote state (possibly undefined) on timeout.
 *
 * @param {MapeoProject} project
 * @param {string} deviceId
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<State['remoteDeviceSyncState'][string] | undefined>}
 */
async function waitForRemoteDeviceSync(
  project,
  deviceId,
  { timeoutMs = 5000 } = {}
) {
  const deadline = Date.now() + timeoutMs
  /** @type {State['remoteDeviceSyncState'][string] | undefined} */
  let remote
  do {
    remote = project.$sync.getState().remoteDeviceSyncState[deviceId]
    if (remote?.initial.isSyncEnabled && remote.data.isSyncEnabled) {
      return remote
    }
    await delay(100)
  } while (Date.now() < deadline)
  return remote
}

/**
 * @param {MapeoProject[]} projects
 */
async function syncProjects(projects) {
  for (const project of projects) {
    project.$sync.start()
  }
  await waitForSync(projects, 'full')
  for (const project of projects) {
    project.$sync.stop()
  }
}

/**
 * Connect a pair over a link that can be paused, start data sync on both
 * sides, and pause the link once data is outstanding. Returns the paused link.
 *
 * @param {import('node:test').TestContext} t
 * @param {Awaited<ReturnType<typeof createProjectPair>>} pair
 * @param {object} opts
 * @param {boolean} [opts.want] hold while the invitee still wants data from the invitor
 * @param {boolean} [opts.wanted] hold while the invitor still wants data from the invitee
 * @param {number} [opts.latencyMs]
 * @param {Pick<ReturnType<typeof connectProjectsControllably>, 'pause' | 'resume' | 'destroy'>} [opts.link] a link that already connects the pair, in place of a new one
 */
async function startSyncAndHoldMidTransfer(
  t,
  { invitee, invitorProject, inviteeProject },
  {
    want,
    wanted,
    latencyMs,
    link = connectProjectsControllably(invitorProject, inviteeProject, {
      latencyMs,
    }),
  }
) {
  t.after(() => link.destroy())
  await waitForSync([invitorProject, inviteeProject], 'initial')
  const isMidTransfer = waitForPeerData(
    invitorProject,
    invitee.deviceId,
    (data) =>
      data.isSyncEnabled &&
      (!want || data.want > 0) &&
      (!wanted || data.wanted > 0)
  )
  invitorProject.$sync.start()
  inviteeProject.$sync.start()
  await isMidTransfer
  link.pause()
  return link
}

/**
 * Connect a pair's managers, as local peers, through a relay that can be
 * paused. Returns the relay and the port that the invitor is listening on.
 *
 * @param {import('node:test').TestContext} t
 * @param {Pick<Awaited<ReturnType<typeof createProjectPair>>, 'invitor' | 'invitee'>} pair
 */
async function connectThroughRelay(t, { invitor, invitee }) {
  const { name, port: inviteePort } = await invitee.allowConnections()
  const { port } = await invitor.allowConnections()
  const relay = await createTcpRelay(inviteePort)
  t.after(() => relay.destroy())
  invitor.connectLocalPeer({ address: '127.0.0.1', port: relay.port, name })
  await waitForPeers([invitor, invitee])
  return { relay, port }
}

/**
 * A closeConnections() with nothing left to wait for must settle well inside
 * the 30 s after which a connection is closed for making no progress.
 *
 * @param {Promise<unknown>} closed
 */
async function settlesBeforeStall(closed) {
  await pTimeout(closed, {
    milliseconds: 20_000,
    message: 'closeConnections() did not settle within 20 s',
  })
}

/**
 * @param {MapeoManager} manager
 * @param {MapeoManager} peer
 */
async function isConnected(manager, peer) {
  const peers = await manager.listLocalPeers()
  return peers.some(
    ({ deviceId, status }) =>
      deviceId === peer.deviceId && status === 'connected'
  )
}

/**
 * Wait until our state for a peer's data sync passes a check.
 *
 * @param {MapeoProject} project
 * @param {string} peerId
 * @param {(data: { isSyncEnabled: boolean, want: number, wanted: number }) => boolean} check
 */
async function waitForPeerData(project, peerId, check) {
  const isPassing = () => {
    const data = project.$sync.getState().remoteDeviceSyncState[peerId]?.data
    return Boolean(data && check(data))
  }
  if (isPassing()) return
  // 'sync-state' is throttled, and a small transfer can finish within one window
  await pEvent(project.$sync[kSyncState], 'update', {
    filter: isPassing,
    timeout: 10_000,
  })
}

/**
 * A project on a device with no peers
 *
 * @param {import('node:test').TestContext} t
 */
async function createProject(t) {
  const manager = createManager('test', t)
  return manager.getProject(await manager.createProject({ name: 'Mapeo' }))
}

/**
 * Resolves once `project` has finished stopping data sync
 *
 * @param {MapeoProject} project
 */
async function waitForSyncStopped(project) {
  if (project.$sync.getState().data.status === 'stopped') return
  await pEvent(project.$sync, 'sync-state', {
    filter: ({ data }) => data.status === 'stopped',
    timeout: 10_000,
  })
}

/**
 * @param {MapeoProject} project
 * @param {BlobId} blobId
 * @param {Buffer} expectedHash
 * @param {string} [message]
 */
async function assertHasBlob(project, blobId, expectedHash, message) {
  const url = await project.$blobs.getUrl(blobId)
  const response = await request(url, { reset: true })
  assert.equal(response.statusCode, 200)
  const hash = createHash('sha256')
  await pipeline(response.body, hash)
  assert.equal(hash.digest('hex'), expectedHash.toString('hex'), message)
}

/**
 * @param {MapeoProject} project
 * @param {Awaited<ReturnType<typeof seedProjectBlobs>>} blobs
 * @param {string} [message]
 */
async function assertHasBlobs(project, blobs, message) {
  for (const { blobId, hashes } of blobs) {
    await assertHasBlob(
      project,
      { ...blobId, variant: 'original' },
      hashes.original,
      message
    )
  }
}

/**
 * @param {MapeoProject} project
 * @param {BlobId} blobId
 * @param {string} [message]
 */
async function assertDoesNotHaveBlob(project, blobId, message) {
  const url = await project.$blobs.getUrl(blobId)
  const response = await request(url, { reset: true })
  // Drain so a 200 does not leave the connection hanging on failure
  await response.body.dump()
  assert.equal(response.statusCode, 404, message)
}

import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import Protomux from 'protomux'
import FakeTimers from '@sinonjs/fake-timers'
import { createCoreManager, replicate } from './helpers/core-manager.js'
import { randomBytes } from 'crypto'
import Sqlite from 'better-sqlite3'
import { KeyManager } from '@comapeo/crypto'
import {
  CoreManager,
  kCoreManagerReplicate,
} from '../src/core-manager/index.js'
import { unreplicate } from '../src/lib/hypercore-helpers.js'
import RemoteBitfield from '../src/core-manager/remote-bitfield.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Transform } from 'streamx'
import { waitForCores } from './helpers/core-manager.js'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { createCore } from './helpers/create-core.js'
import { temporaryDirectory } from 'tempy'
import fsPromises from 'node:fs/promises'
import { waitFor } from './helpers/wait-for.js'
import pTimeout from 'p-timeout'
/** @import { Namespace } from '../src/types.js' */
/** @import Hypercore from 'hypercore' */

test('project creator auth core has project key', async function (t) {
  const keyManager = new KeyManager(randomBytes(16))
  const { publicKey: projectKey, secretKey: projectSecretKey } =
    keyManager.getHypercoreKeypair('auth', randomBytes(32))

  const cm = createCoreManager(t, {
    keyManager,
    projectKey,
    projectSecretKey,
  })
  const { key: authCoreKey } = cm.getWriterCore('auth')
  assert(authCoreKey.equals(projectKey))
})

test('getCreatorCore()', async (t) => {
  const projectKey = randomBytes(32)
  const cm = createCoreManager(t, { projectKey })
  await cm.creatorCore.ready()
  assert(cm.creatorCore.key.equals(projectKey))
})

test('eagerly updates remote bitfields', async (t) => {
  // Replication progress relies on the peer.remoteBitfield to actually match
  // the bitfield of the peer. By default hypercore only updates the
  // remoteBitfield for the ranges of a hypercore that you try to download. We
  // "hack" hypercore to get the bitfield for the whole core, and this test
  // checks that functionality.

  const projectKey = randomBytes(32)
  const cm1 = createCoreManager(t, { projectKey })
  const cm2 = createCoreManager(t, { projectKey })
  const cm3 = createCoreManager(t, { projectKey })

  const cm1Core = cm1.getWriterCore('auth').core
  await cm1Core.ready()
  await cm1Core.append(['a', 'b', 'c', 'd', 'e'])
  // Hypercore only shares the contiguous length on initial handshake, not the
  // whole bitfield, so we need to test replicating a bitfield with
  // contiguousLength < length
  await cm1Core.clear(2, 3)

  const destroyReplication = (await replicate(cm1, cm2)).destroy

  await pTimeout(waitForCores(cm2, [cm1Core.key]), { milliseconds: 10_000 })
  const cm2Core = cm2.getCoreByKey(cm1Core.key)
  assert(cm2Core, 'writer core has replicated')

  // No event fires when a remote bitfield is updated, so poll for it
  await waitFor(
    () =>
      cm2Core.length === cm1Core.length &&
      cm2Core.peers.length > 0 &&
      !!cm1Core.core &&
      bitfieldEquals(
        cm2Core.peers[0].remoteBitfield,
        cm1Core.core.bitfield,
        cm1Core.length
      ),
    { message: 'remote bitfield on cm2 to match cm1' }
  )

  assert.equal(cm2Core.length, cm1Core.length)
  {
    assert(cm1Core.core)
    // This is testing that the remote bitfield is a duplicate of the bitfield
    // on the core that is being replicated, prior to calling core.download()
    assert(
      bitfieldEquals(
        cm2Core.peers[0].remoteBitfield,
        cm1Core.core.bitfield,
        cm1Core.length
      ),
      'remote bitfield is same as source bitfield'
    )
  }

  // replicate the (sparse) data and then clear data on the writer
  await cm2Core
    .download({ start: 0, end: cm2Core.length, ifAvailable: true })
    .done()
  await destroyReplication()
  await cm1Core.clear(0, 2)
  {
    // This is ensuring that bitfields also get propogated in the other
    // direction, e.g. from the non-writer to the writer
    assert.equal(cm1Core.peers.length, 0, 'previous replication is closed')
    const { destroy } = await replicate(cm1, cm2)
    await waitFor(
      () =>
        cm1Core.peers.length > 0 &&
        !!cm2Core.core &&
        bitfieldEquals(
          cm1Core.peers[0].remoteBitfield,
          cm2Core.core.bitfield,
          cm1Core.length
        ),
      { message: 'remote bitfield on writer to match replica' }
    )
    assert(cm2Core.core)
    assert(
      bitfieldEquals(
        cm1Core.peers[0].remoteBitfield,
        cm2Core.core.bitfield,
        cm1Core.length
      ),
      'remote bitfield on writer matches bitfield from replica'
    )
    await destroy()
  }

  {
    // cm3 is not connected directly to cm1. Important to catch edge case of
    // propertly propagating updates to remoteBitfield between peers that are
    // not directly connected
    replicate(cm1, cm2)
    replicate(cm2, cm3)

    await pTimeout(waitForCores(cm3, [cm1Core.key]), { milliseconds: 10_000 })
    const cm3Core = cm3.getCoreByKey(cm1Core.key)
    assert(cm3Core)
    await waitFor(
      () =>
        cm3Core.length === cm1Core.length &&
        cm3Core.peers.length > 0 &&
        !!cm2Core.core &&
        bitfieldEquals(
          cm3Core.peers[0].remoteBitfield,
          cm2Core.core.bitfield,
          cm2Core.length
        ),
      { message: 'remote bitfield on cm3 to match cm2' }
    )
    assert.deepEqual(cm3Core.length, cm1Core.length)

    assert(
      bitfieldEquals(
        cm3Core.peers[0].remoteBitfield,
        cm2Core.core.bitfield,
        cm2Core.length
      ),
      'remote bitfield updated via indirect replication'
    )

    await cm1Core.append(['f', 'g', 'h', 'i', 'j'])
    await cm1Core.append(['k', 'l', 'm', 'o', 'p'])
    await cm2Core.download({ start: 9, end: 12 }).done()

    await waitFor(
      () =>
        cm3Core.length === cm1Core.length &&
        !!cm2Core.core &&
        bitfieldEquals(
          cm3Core.peers[0].remoteBitfield,
          cm2Core.core.bitfield,
          cm2Core.length
        ),
      { message: 'remote bitfield on cm3 to match cm2 after append' }
    )

    assert.deepEqual(cm3Core.length, cm1Core.length)
    assert(
      bitfieldEquals(
        cm3Core.peers[0].remoteBitfield,
        cm2Core.core.bitfield,
        cm2Core.length
      ),
      'remote bitfield updated via indirect replication'
    )
  }
})

test('createCore helper eagerly shares sparse bitfields', async (t) => {
  // Tests using the createCore helper rely on it mimicking CoreManager's
  // eager bitfield exchange: a peer's non-contiguous bitfield must reach the
  // other side even when nothing is downloaded. Native hypercore replication
  // only shares the contiguous length on connect (bitfields are otherwise
  // only sent in response to wants from a download), so we must not download
  // here — a download would fetch the bitfield anyway and mask a broken
  // helper.
  const writer = await createCore(t)
  await writer.append(['a', 'b', 'c', 'd', 'e'])
  await writer.clear(2, 3)

  const reader = await createCore(t, writer.key)
  replicateCores(writer, reader)
  await reader.update({ wait: true })
  // Need to wait for now, since no event for when a remote bitfield is updated
  await delay(200)

  assert(writer.core)
  assert.equal(reader.peers.length, 1)
  assert(
    bitfieldEquals(
      reader.peers[0].remoteBitfield,
      writer.core.bitfield,
      writer.length
    ),
    'reader learns writer sparse bitfield without downloading'
  )

  // A core whose own data is sparse (from a partial download) must also share
  // its bitfield with a newly connected peer.
  await reader.download({ blocks: [0, 3] }).done()
  const observer = await createCore(t, writer.key)
  replicateCores(reader, observer)
  await observer.update({ wait: true })
  await delay(200)

  assert(reader.core)
  assert.equal(observer.peers.length, 1)
  assert(
    bitfieldEquals(
      observer.peers[0].remoteBitfield,
      reader.core.bitfield,
      reader.length
    ),
    'newly connected peer learns sparse bitfield without downloading'
  )
})

test('cores added to a replication stream at different times still replicate', async (t) => {
  // Mapeo adds cores to a peer's replication stream long after the peer has
  // opened channels for them. This is not explicitly tested in Hypercore.

  // A broken late attach hangs rather than failing
  await t.test(
    'core attached inside the discovery-key handler',
    { timeout: 10_000 },
    async (t) => {
      const { a, b, muxA, muxB } = await setupLateReplication(t)
      const bByDiscoveryKey = new Map(
        b.map((core) => [core.discoveryKey?.toString('hex'), core])
      )
      // Like PeerSyncController#handleDiscoveryKey for a known, enabled core
      muxB.pair({ protocol: 'hypercore/alpha' }, async (discoveryKey) => {
        bByDiscoveryKey.get(discoveryKey.toString('hex'))?.replicate(muxB)
      })
      for (const core of a) core.replicate(muxA)

      await assertLateReplication(a, b)
    }
  )

  await t.test(
    'remote open rejected, core attached later',
    { timeout: 10_000 },
    async (t) => {
      const { a, b, muxA, muxB } = await setupLateReplication(t)
      const discoveryKeysSeen = waitForDiscoveryKeys(muxB, a.length)
      for (const core of a) core.replicate(muxA)
      // Protomux rejects the remote open once the pair handler resolves, so B's
      // later open relies on A's discovery-key pairing staying registered.
      await discoveryKeysSeen
      await new Promise(setImmediate)
      for (const core of b) core.replicate(muxB)

      await assertLateReplication(a, b)
    }
  )

  await t.test(
    'core attached after a long idle gap',
    { timeout: 10_000 },
    async (t) => {
      /** @type {FakeTimers.InstalledClock | undefined} */
      let clock
      t.after(() => clock?.uninstall())
      const { a, b, muxA, muxB } = await setupLateReplication(t, {
        keepAlive: 5000,
        // Installed before the streams exist, so their keep-alive timers are fake
        // and the idle gap below exercises them
        beforeStreams: () => {
          clock = FakeTimers.install({
            toFake: [
              'setTimeout',
              'clearTimeout',
              'setInterval',
              'clearInterval',
            ],
          })
        },
      })
      const discoveryKeysSeen = waitForDiscoveryKeys(muxB, a.length)
      for (const core of a) core.replicate(muxA)
      await discoveryKeysSeen
      await new Promise(setImmediate)

      // Catches any timer-based expiry of the rejected or idle channels
      assert(clock)
      assert(clock.countTimers() > 0, 'keep-alive timers are on the fake clock')
      await clock.tickAsync(10 * 60_000)
      clock.uninstall()
      clock = undefined
      for (const core of b) core.replicate(muxB)

      await assertLateReplication(a, b)
    }
  )
})

/**
 * Two writer cores on peer A and their readers on peer B, connected the way
 * LocalPeers connects peers: one shared Protomux per noise stream.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ keepAlive?: number, beforeStreams?: () => void }} [opts] keepAlive: interval, as on internet connections
 */
async function setupLateReplication(
  t,
  { keepAlive = 0, beforeStreams = () => {} } = {}
) {
  const a = [await createCore(t), await createCore(t)]
  const b = [await createCore(t, a[0].key), await createCore(t, a[1].key)]
  await a[0].append('hi')
  await a[1].append('ho')
  beforeStreams()

  const n1 = new NoiseSecretStream(true)
  const n2 = new NoiseSecretStream(false)
  n1.rawStream.pipe(n2.rawStream).pipe(n1.rawStream)
  if (keepAlive) {
    n1.setKeepAlive(keepAlive)
    n2.setKeepAlive(keepAlive)
  }
  t.after(() => {
    n1.destroy()
    n2.destroy()
  })
  return { a, b, muxA: Protomux.from(n1), muxB: Protomux.from(n2) }
}

/**
 * @param {Protomux} mux
 * @param {number} count
 */
function waitForDiscoveryKeys(mux, count) {
  const seen = new Set()
  return new Promise((resolve) => {
    mux.pair({ protocol: 'hypercore/alpha' }, async (discoveryKey) => {
      seen.add(discoveryKey.toString('hex'))
      if (seen.size === count) resolve(undefined)
    })
  })
}

/**
 * @param {Hypercore[]} a
 * @param {Hypercore[]} b
 */
async function assertLateReplication(a, b) {
  for (const [i, core] of b.entries()) {
    assert.deepEqual(await core.get(0), await a[i].get(0))
  }
}

test('close()', async (t) => {
  const cm = createCoreManager(t)
  await cm.ready()
  for (const namespace of CoreManager.namespaces) {
    cm.addCore(randomBytes(32), namespace)
  }
  await cm.close()
  for (const namespace of CoreManager.namespaces) {
    for (const { core } of cm.getCores(namespace)) {
      assert(core.closed, 'core is closed')
      assert.equal(core.sessions.length, 0, 'no open sessions')
    }
  }
})

test('Added cores are persisted', async (t) => {
  const keyManager = new KeyManager(randomBytes(16))
  const projectKey = randomBytes(32)

  const db = drizzle(new Sqlite(':memory:'))

  const cm1 = createCoreManager(t, {
    db,
    keyManager,
    projectKey,
  })
  const key = randomBytes(32)
  cm1.addCore(key, 'auth')

  await cm1.close()

  const cm2 = createCoreManager(t, {
    db,
    keyManager,
    projectKey,
  })

  assert(cm2.getCoreByKey(key), 'Added core is persisted')
})

test('encryption', async (t) => {
  /** @type {Partial<Record<Namespace, Buffer>>} */
  const encryptionKeys = {}
  for (const ns of CoreManager.namespaces) {
    encryptionKeys[ns] = randomBytes(32)
  }
  const projectKey = randomBytes(32)
  const cm1 = createCoreManager(t, { projectKey, encryptionKeys })
  const cm2 = createCoreManager(t, { projectKey })
  const cm3 = createCoreManager(t, { projectKey, encryptionKeys })

  replicate(cm1, cm2)
  replicate(cm1, cm3)

  for (const ns of CoreManager.namespaces) {
    const { core, key } = cm1.getWriterCore(ns)
    const { core: coreReplica2 } = cm2.addCore(key, ns)
    const { core: coreReplica3 } = cm3.addCore(key, ns)
    const value = Buffer.from(ns)
    await core.append(value)
    assert.notDeepEqual(await coreReplica2.get(0), value)
    assert.deepEqual(await coreReplica3.get(0), value)
  }
})

test('sends "haves" bitfields over project creator core replication stream', async (t) => {
  const projectKey = randomBytes(32)
  const cm1 = createCoreManager(t, { projectKey })
  const cm2 = createCoreManager(t, { projectKey })
  /**
   * For each peer, indexed by peerId, a map of hypercore bitfields, indexed by discoveryId
   * @type {Map<string, Map<Namespace, Map<string, RemoteBitfield>>>}
   */
  const havesByPeer = new Map()
  /** @type {Map<string, Set<number>>} */
  const dataHaveStartsByCore = new Map()

  cm2.on(
    'peer-have',
    (namespace, { coreDiscoveryId, peerId, start, bitfield }) => {
      let havesByNamespace = havesByPeer.get(peerId)
      if (!havesByNamespace) {
        havesByNamespace = new Map()
        havesByPeer.set(peerId, havesByNamespace)
      }
      let havesByCore = havesByNamespace.get(namespace)
      if (!havesByCore) {
        havesByCore = new Map()
        havesByNamespace.set(namespace, havesByCore)
      }
      let remoteBitfield = havesByCore.get(coreDiscoveryId)
      if (!remoteBitfield) {
        remoteBitfield = new RemoteBitfield()
        havesByCore.set(coreDiscoveryId, remoteBitfield)
      }
      if (namespace === 'data') {
        const starts = dataHaveStartsByCore.get(coreDiscoveryId) || new Set()
        starts.add(start)
        dataHaveStartsByCore.set(coreDiscoveryId, starts)
      }
      remoteBitfield.insert(start, bitfield)
    }
  )

  const cm1Core = cm1.getWriterCore('data').core
  await cm1Core.ready()
  // Past one 2^21-bit bitfield segment and into a second 2^15-bit page, so the
  // haves span two messages
  const batchSize = 4096
  const block = new Uint8Array([99])
  const data = Array(batchSize).fill(block)
  for (let i = 0; i < 2 ** 21 + 2 ** 15 + batchSize; i += batchSize) {
    await cm1Core.append(data)
  }

  await cm1Core.clear(500, 30000)
  await cm1Core.clear(700000, 800000)
  await cm1Core.clear(2 ** 21 - 1000, 2 ** 21 + 1000)
  await cm1Core.clear(2 ** 21 + 2 ** 15 - 10, 2 ** 21 + 2 ** 15 + 10)

  const n1 = new NoiseSecretStream(true)
  const n2 = new NoiseSecretStream(false)
  n1.rawStream.pipe(n2.rawStream).pipe(n1.rawStream)

  cm1[kCoreManagerReplicate](n1)
  cm2[kCoreManagerReplicate](n2)

  // Need to wait for now, since no event for when a remote bitfield is updated
  await new Promise((res) => setTimeout(res, 200))

  const peerId = n1.publicKey?.toString('hex') || ''
  const havesByNamespace = havesByPeer.get(peerId)
  const havesByCore = havesByNamespace?.get('data')
  const bitfield = havesByCore?.get(cm1Core.discoveryKey?.toString('hex') || '')
  assert(bitfield)
  assert(cm1Core.core)
  const discoveryId = cm1Core.discoveryKey?.toString('hex') || ''
  assert.deepEqual(
    [...(dataHaveStartsByCore.get(discoveryId) || [])].sort((x, y) => x - y),
    [0, 2 ** 21],
    'haves sent for both bitfield segments'
  )
  /** @type {Array<[number, boolean]>} */
  const expectedBlocks = [
    [499, true],
    [600, false],
    [2 ** 21 - 1, false],
    [2 ** 21 + 999, false],
    [2 ** 21 + 5000, true],
    [2 ** 21 + 2 ** 15, false],
    [2 ** 21 + 2 ** 15 + 100, true],
  ]
  for (const [index, expected] of expectedBlocks) {
    assert.equal(bitfield.get(index), expected, `remote has block ${index}`)
  }

  assert(
    bitfieldEquals(bitfield, cm1Core.core.bitfield, cm1Core.length),
    'remote bitfield is same as source bitfield'
  )

  n1.destroy()
  n2.destroy()
  await Promise.all([once(n1, 'close'), once(n2, 'close')])
})

test('unreplicate', async (t) => {
  const WAIT_TIMEOUT = 200
  const REPLICATION_DELAY = 20
  const scenarios = [
    {
      unreplicate: ['initiator', 'receiver'],
      rereplicate: ['initiator', 'receiver'],
      expectedReadAfterReplicate: true,
    },
    {
      unreplicate: ['initiator'],
      rereplicate: ['initiator'],
      expectedReadAfterReplicate: true,
    },
    {
      unreplicate: ['receiver'],
      rereplicate: ['receiver'],
      expectedReadAfterReplicate: true,
    },
    {
      unreplicate: ['initiator', 'receiver'],
      rereplicate: ['initiator'],
      expectedReadAfterReplicate: false,
    },
    {
      unreplicate: ['initiator', 'receiver'],
      rereplicate: ['receiver'],
      expectedReadAfterReplicate: false,
    },
  ]
  // Add order permutations to scenarios
  for (const scenario of [...scenarios]) {
    if (scenario.unreplicate.length !== 2) continue
    scenarios.push({
      ...scenario,
      unreplicate: [scenario.unreplicate[1], scenario.unreplicate[0]],
    })
  }
  for (const scenario of [...scenarios]) {
    if (scenario.rereplicate.length !== 2) continue
    scenarios.push({
      ...scenario,
      rereplicate: [scenario.rereplicate[1], scenario.rereplicate[0]],
    })
  }

  for (const unreplicateWait of [0, 100]) {
    for (const scenario of scenarios) {
      await t.test(
        `unreplicate: ${scenario.unreplicate.join(
          ', '
        )}; rereplicate: ${scenario.rereplicate.join(
          ', '
        )}; delay: ${unreplicateWait}; expectedReadAfterReplicate: ${
          scenario.expectedReadAfterReplicate
        }`,
        async () => {
          const a = await createCore(t)
          await a.append(['a', 'b'])
          const b = await createCore(t, a.key)
          const c = await createCore(t, a.key)

          const [s1, s2] = await replicateCores(a, b, {
            delay: REPLICATION_DELAY,
          })
          replicateCores(a, c, { delay: REPLICATION_DELAY })

          // Check replication is actually working
          {
            const block1 = await b.get(0, { timeout: WAIT_TIMEOUT })
            assert.equal(block1?.toString(), 'a')
          }
          {
            const block1 = await c.get(0, { timeout: WAIT_TIMEOUT })
            assert.equal(block1?.toString(), 'a')
          }

          // Unreplicate in order with delay
          for (const toUnreplicate of scenario.unreplicate) {
            const coreToUnreplicate = toUnreplicate === 'initiator' ? a : b
            const protomuxToUnreplicate =
              toUnreplicate === 'initiator' ? s1 : s2
            unreplicate(
              coreToUnreplicate,
              protomuxToUnreplicate.noiseStream.userData
            )
            await delay(unreplicateWait)
          }

          // Check that we can't read the next block
          await assert.rejects(
            () => b.get(1, { timeout: WAIT_TIMEOUT }),
            'Throws with timeout error'
          )

          // Re-replicate in order with delay
          for (const toRereplicate of scenario.rereplicate) {
            const coreToRereplicate = toRereplicate === 'initiator' ? a : b
            const protomuxToRereplicate =
              toRereplicate === 'initiator' ? s1 : s2
            coreToRereplicate.replicate(protomuxToRereplicate)
            await delay(unreplicateWait)
          }

          // Check that we can read or not read the next block as expected
          if (scenario.expectedReadAfterReplicate) {
            const block2 = await b.get(1, { timeout: WAIT_TIMEOUT })
            assert.equal(block2?.toString(), 'b')
          } else {
            await assert.rejects(
              () => b.get(1, { timeout: WAIT_TIMEOUT }),
              'Throws with timeout error'
            )
          }

          // Replication with code 'c' should still work
          {
            const block2 = await c.get(1, { timeout: WAIT_TIMEOUT })
            assert.equal(block2?.toString(), 'b')
          }
        }
      )
    }
  }
})

const DEBUG = process.env.DEBUG

/**
 * Compare two bitfields (instance of core.core.bitfield or peer.remoteBitfield)
 * Need to pass len, since bitfields don't know their own length
 *
 * @param {{ get(index: number): unknown }} actual
 * @param {{ get(index: number): unknown }} expected
 * @param {number} len
 * @returns {boolean}
 */
function bitfieldEquals(actual, expected, len) {
  assert(typeof len === 'number')
  let actualStr = ''
  let expectedStr = ''
  for (let i = 0; i < len; i++) {
    const actualBit = actual.get(i)
    const expectedBit = expected.get(i)
    if (DEBUG) {
      // This will cause memory issues for large bitfields, so only do for debug
      actualStr += actualBit ? '1' : '0'
      expectedStr += expectedBit ? '1' : '0'
    } else {
      if (actualBit !== expectedBit) return false
    }
  }
  if (DEBUG) {
    if (actualStr === expectedStr) {
      console.log(`bitfield as expected: '${expectedStr}'`)
      return true
    } else {
      console.error(`expected '${expectedStr}', but got '${actualStr}'`)
      return false
    }
  } else {
    return true
  }
}

/**
 * @param {Hypercore} a
 * @param {Hypercore} b
 * @param {Parameters<typeof Hypercore.prototype.replicate>[1] & { delay?: number }} [opts]
 */
function replicateCores(a, b, { delay = 0, ...opts } = {}) {
  const s1 = a.replicate(true, { keepAlive: false, ...opts })
  const s2 = b.replicate(false, { keepAlive: false, ...opts })
  s1.pipe(latencyStream(delay)).pipe(s2).pipe(latencyStream(delay)).pipe(s1)
  return [s1, s2]
}

/**
 * Randomly delay stream chunks by up to `delay` milliseconds
 * @param {number} delay
 */
function latencyStream(delay = 0) {
  return new Transform({
    transform(data, callback) {
      setTimeout(callback, Math.random() * delay, null, data)
    },
  })
}

test('deleteOthersData leaves purged cores usable after re-opening storage', async function (t) {
  const projectKey = randomBytes(32)
  const cm1 = createCoreManager(t, { projectKey })

  // cm2 gets stable identity, storage and db so it can be re-opened, as
  // happens when a device re-joins a project after leaving
  const rootKey = randomBytes(16)
  const db = drizzle(new Sqlite(':memory:'))
  const storage = temporaryDirectory()
  t.after(() => fsPromises.rm(storage, { recursive: true, force: true }))

  const cm2 = createCoreManager(t, { projectKey, rootKey, db, storage }, false)

  const writer = cm1.getWriterCore('data')
  await writer.core.append(['a', 'b', 'c'])

  cm2.addCore(writer.key, 'data')
  const rep1 = await replicate(cm1, cm2)
  const core2 = cm2.getCoreByKey(writer.key)
  assert(core2, 'core was added')
  await core2.download({ start: 0, end: 3 }).done()
  await rep1.destroy()

  await cm2.deleteOthersData('data')
  await cm2.close()

  const cm2reopened = createCoreManager(t, { projectKey, rootKey, db, storage })
  cm2reopened.addCore(writer.key, 'data')
  const core2reopened = cm2reopened.getCoreByKey(writer.key)
  assert(core2reopened, 'core was re-added')
  await core2reopened.ready()

  const rep2 = await replicate(cm1, cm2reopened)
  t.after(() => rep2.destroy())

  const block = await Promise.race([
    core2reopened.get(0),
    delay(5000).then(() => {
      throw new Error('timed out re-syncing the purged core')
    }),
  ])
  assert.deepEqual(block, Buffer.from('a'), 're-downloaded purged block')
})

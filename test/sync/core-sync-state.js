import test from 'node:test'
import assert from 'node:assert/strict'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import {
  deriveState,
  PeerState,
  CoreSyncState,
  bitCount32,
} from '../../src/sync/core-sync-state.js'
import RemoteBitfield, {
  BITS_PER_PAGE,
} from '../../src/core-manager/remote-bitfield.js'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import pTimeout from 'p-timeout'
import { EventEmitter } from 'node:events'
import Protomux from 'protomux'
import { createCore } from '../helpers/create-core.js'
import { waitFor } from '../helpers/wait-for.js'
import { unreplicate } from '../../src/lib/hypercore-helpers.js'
/** @import { TestContext } from 'node:test' */
/** @import Hypercore from 'hypercore' */
/** @import { HypercorePeer } from '../../src/types.js' */

test('want() and wantWord() agree at contiguousLength boundary', () => {
  // Peer has blocks 0..4 (contiguous), so contiguousLength = 5
  // Block 5 is the first block NOT in the contiguous range - should be wanted.
  const peer = new PeerState({ wantsEverything: true })
  peer.contiguousLength = 5

  // Block at index 4 is inside the contiguous range - not wanted
  assert.strictEqual(
    peer.want(4),
    false,
    'want(4) should be false (in contiguous range)'
  )
  // Block at index 5 is the first block OUTSIDE the contiguous range - wanted
  assert.strictEqual(
    peer.want(5),
    true,
    'want(5) should be true (first block after contiguous range)'
  )
  // Block at index 6 is also outside - wanted
  assert.strictEqual(peer.want(6), true, 'want(6) should be true')

  // wantWord(0) covers blocks 0-31. Block 5 is bit position 5 in this word.
  const wantWord0 = peer.wantWord(0)
  // bit 4 (block 4) should be 0 (in contiguous range)
  assert.strictEqual(
    (wantWord0 >> 4) & 1,
    0,
    'bit 4 should not be set (in contiguous range)'
  )
  // bit 5 (block 5) should be 1 (first block after contiguous range)
  assert.strictEqual(
    (wantWord0 >> 5) & 1,
    1,
    'bit 5 should be set (first block after contiguous range)'
  )
  // bit 6 (block 6) should be 1
  assert.strictEqual((wantWord0 >> 6) & 1, 1, 'bit 6 should be set')

  // CRITICAL: want(index) must agree with the corresponding bit in wantWord(index)
  for (let i = 0; i < 32; i++) {
    const wantResult = peer.want(i)
    const wantWordBit = (wantWord0 >> i) & 1
    assert.strictEqual(
      wantResult === true,
      wantWordBit === 1,
      `want(${i})=${wantResult} disagrees with wantWord(0) bit ${i}=${wantWordBit}`
    )
  }
})

test('want() and wantWord() agree when contiguousLength is a multiple of 32', () => {
  // When contiguousLength = 32, blocks 0-31 are contiguous.
  const peer = new PeerState({ wantsEverything: true })
  peer.contiguousLength = 32

  assert.strictEqual(
    peer.want(31),
    false,
    'want(31) should be false (last block in contiguous range)'
  )
  assert.strictEqual(
    peer.want(32),
    true,
    'want(32) should be true (first block after contiguous range)'
  )

  assert.strictEqual(
    peer.wantWord(0),
    0,
    'wantWord(0) should be 0 (all in contiguous range)'
  )
  const WANT_FULL = 2 ** 32 - 1
  assert.strictEqual(
    peer.wantWord(32),
    WANT_FULL,
    'wantWord(32) should be WANT_FULL'
  )

  // Verify consistency at the boundary
  const wantWord0 = peer.wantWord(0)
  for (let i = 0; i < 32; i++) {
    const wantResult = peer.want(i)
    const wantWordBit = (wantWord0 >> i) & 1
    assert.strictEqual(
      wantResult === true,
      wantWordBit === 1,
      `want(${i})=${wantResult} disagrees with wantWord(0) bit ${i}=${wantWordBit}`
    )
  }
})

test('deriveState correctly counts want at contiguousLength boundary', () => {
  const localState = new PeerState({ wantsEverything: true })
  localState.contiguousLength = 0
  const localHaveBitfield = new RemoteBitfield()
  localHaveBitfield.set(5, true)
  localHaveBitfield.set(6, true)
  localHaveBitfield.set(7, true)
  localState.setHavesBitfield(localHaveBitfield)

  const remoteState = new PeerState({ wantsEverything: true })
  remoteState.contiguousLength = 5 // has blocks 0..4 contiguously

  const state = {
    length: 8,
    localState,
    remoteStates: new Map([['peer0', remoteState]]),
    peerSyncControllers: new Map(),
    namespace: /** @type {const} */ ('auth'),
  }

  const result = deriveState(state)

  assert.strictEqual(
    result.remoteStates['peer0'].want,
    3,
    'remote peer should want 3 blocks from local (5,6,7 - all outside contiguous range)'
  )

  assert.strictEqual(
    result.localState.wanted,
    3,
    'local should have 3 blocks wanted by peers'
  )
})

/**
 * @type {Array<{
 *   message: string,
 *   state: {
 *     length: number,
 *     localState: Parameters<createState>[0],
 *     remoteStates: Array<Parameters<createState>[0]>
 *   },
 *   expected: import('../../src/sync/core-sync-state.js').DerivedState
 * }>}
 */
const scenarios = [
  {
    message: '3 peers, start with haves, test want, have, and wanted',
    state: {
      length: 4,
      localState: { have: 0b0111 },
      remoteStates: [{ have: 0b0011 }, { have: 0b0101 }, { have: 0b0001 }],
    },
    expected: {
      coreLength: 4,
      localState: { want: 0, have: 3, wanted: 2 },
      remoteStates: {
        peer0: {
          want: 1,
          have: 2,
          wanted: 0,
          status: 'stopped',
        },
        peer1: {
          want: 1,
          have: 2,
          wanted: 0,
          status: 'stopped',
        },
        peer2: {
          want: 2,
          have: 1,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
  {
    message: 'No bitfields',
    state: {
      length: 4,
      localState: { have: 0 }, // always have a bitfield for this
      remoteStates: [{}, {}],
    },
    expected: {
      coreLength: 4,
      localState: { want: 0, have: 0, wanted: 0 },
      remoteStates: {
        peer0: {
          want: 0,
          have: 0,
          wanted: 0,
          status: 'stopped',
        },
        peer1: {
          want: 0,
          have: 0,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
  {
    message: 'started',
    state: {
      length: 3,
      localState: { have: 0b111 },
      remoteStates: [{ have: 0b001, want: 0b011, status: 'started' }],
    },
    expected: {
      coreLength: 3,
      localState: { want: 0, have: 3, wanted: 1 },
      remoteStates: {
        peer0: { want: 1, have: 1, wanted: 0, status: 'started' },
      },
    },
  },
  {
    message: 'test starting with wants',
    state: {
      length: 3,
      localState: { have: 0b111 },
      remoteStates: [{ have: 0b001, want: 0b011 }],
    },
    expected: {
      coreLength: 3,
      localState: { want: 0, have: 3, wanted: 1 },
      remoteStates: {
        peer0: {
          want: 1,
          have: 1,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
  {
    message: 'test starting with prehaves',
    state: {
      length: 3,
      localState: { have: 0b111 },
      remoteStates: [{ prehave: 0b011 }],
    },
    expected: {
      coreLength: 3,
      localState: { want: 0, have: 3, wanted: 1 },
      remoteStates: {
        peer0: {
          want: 1,
          have: 2,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
  {
    message: 'test starting with prehaves, then haves',
    state: {
      length: 3,
      localState: { have: 0b111 },
      remoteStates: [{ prehave: 0b011, have: 0b111 }],
    },
    expected: {
      coreLength: 3,
      localState: { want: 0, have: 3, wanted: 0 },
      remoteStates: {
        peer0: {
          want: 0,
          have: 3,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
  {
    message: 'test length > 32',
    state: {
      length: 72,
      localState: { have: 2 ** 50 - 1 },
      remoteStates: [
        { have: 2 ** 40 - 1 },
        { have: BigInt(2 ** 40 - 1) << BigInt(10), want: (2 ** 10 - 1) << 5 },
        { have: BigInt(2 ** 40 - 1) << BigInt(10), want: (2 ** 10 - 1) << 5 },
      ],
    },
    expected: {
      coreLength: 72,
      localState: { want: 0, have: 50, wanted: 15 },
      remoteStates: {
        peer0: {
          want: 10,
          have: 40,
          wanted: 0,
          status: 'stopped',
        },
        peer1: {
          want: 5,
          have: 40,
          wanted: 0,
          status: 'stopped',
        },
        peer2: {
          want: 5,
          have: 40,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
  {
    message: 'haves and wants beyond length',
    state: {
      length: 2,
      localState: { have: 0b1111 },
      remoteStates: [{ have: 0, want: 0b1110 }, { have: 0 }],
    },
    expected: {
      coreLength: 2,
      localState: { want: 0, have: 2, wanted: 2 },
      remoteStates: {
        peer0: {
          want: 1,
          have: 0,
          wanted: 0,
          status: 'stopped',
        },
        peer1: {
          want: 2,
          have: 0,
          wanted: 0,
          status: 'stopped',
        },
      },
    },
  },
]

test('deriveState() scenarios', () => {
  for (const { state, expected, message } of scenarios) {
    const derivedState = deriveState({
      length: state.length,
      localState: createState(state.localState),
      remoteStates: new Map(
        state.remoteStates.map((s, i) => ['peer' + i, createState(s)])
      ),
      peerSyncControllers: new Map(),
      namespace: 'auth',
    })
    assert.deepEqual(derivedState, expected, message)
  }
})

test('deriveState() have at index beyond bitfield page size', () => {
  const localState = createState({ have: 2 ** 10 - 1 })
  const remoteState = new PeerState()
  const remoteHaveBitfield = new RemoteBitfield()
  remoteHaveBitfield.set(BITS_PER_PAGE - 1 + 10, true)
  remoteState.setHavesBitfield(remoteHaveBitfield)
  const state = {
    length: BITS_PER_PAGE + 10,
    localState,
    remoteStates: new Map([['peer0', remoteState]]),
    peerSyncControllers: new Map(),
    namespace: /** @type {const} */ ('auth'),
  }
  const expected = {
    coreLength: BITS_PER_PAGE + 10,
    localState: {
      want: 1,
      have: 10,
      wanted: 10,
    },
    remoteStates: {
      peer0: {
        want: 10,
        have: 1,
        wanted: 1,
        status: 'stopped',
      },
    },
  }
  assert.deepEqual(deriveState(state), expected)
})

test('CoreReplicationState', async (t) => {
  for (const { state, expected, message } of scenarios) {
    const localCore = await createCore(t)
    await localCore.ready()
    const emitter = new EventEmitter()
    const crs = new CoreSyncState({
      onUpdate: () => emitter.emit('update'),
      peerSyncControllers: new Map(),
      namespace: 'auth',
      deviceId: '',
      hasDownloadFilter: () => false,
    })
    crs.attachCore(localCore)
    const blocks = new Array(state.length).fill('block')
    await localCore.append(blocks)
    const downloadPromises = []
    const seed = Buffer.alloc(32)
    seed.write('local')
    const kp1 = NoiseSecretStream.keyPair(seed)
    const peerIds = new Map()
    /** @type {Map<string, 'started' | 'stopped'>} */
    const statusesByPeer = new Map()
    for (const [
      index,
      { have, want, prehave },
    ] of state.remoteStates.entries()) {
      const seed = Buffer.allocUnsafe(32).fill(index)
      const kp2 = NoiseSecretStream.keyPair(seed)
      const peerId = kp2.publicKey.toString('hex')
      peerIds.set('peer' + index, peerId)
      statusesByPeer.set(peerId, 'stopped')

      // We unit test deriveState with no bitfields, but we need something here
      // for things to work
      crs.insertPreHaves(peerId, 0, createUint32Array(prehave || 0))
      if (typeof have !== 'number' && typeof want !== 'number') continue
      statusesByPeer.set(peerId, 'started')
      const core = await createCore(t, localCore.key)
      setPeerWants(crs, peerId, want)
      replicate(localCore, core, { kp1, kp2 })
      await core.update({ wait: true })
      downloadPromises.push(downloadCore(core, have))
    }
    await Promise.all(downloadPromises)
    await clearCore(localCore, state.localState.have)
    const expectedRemoteStates = Object.fromEntries(
      Object.entries(expected.remoteStates).map(([key, value]) => {
        const peerId = peerIds.get(key)
        return [
          peerId,
          {
            ...value,
            status: statusesByPeer.get(peerId),
          },
        ]
      })
    )
    await updateWithTimeout(emitter, 100)
    assert.deepEqual(
      crs.getState(),
      { ...expected, remoteStates: expectedRemoteStates },
      message
    )
  }
})

test('peer status follows what that peer has told us', async (t) => {
  await t.test('writable core: starting until the peer syncs', async (t) => {
    const local = await createCore(t)
    await local.append(['a', 'b', 'c'])
    const css = createCoreSyncState(local)
    const remote = await createCore(t, local.key)
    const releaseSync = withholdSync(remote)

    const { peerId } = connect(t, local, remote)
    await once(local, 'peer-add')
    await settle()
    assert.equal(css.getState().remoteStates[peerId].status, 'starting')

    releaseSync()
    await waitForStatus(css, peerId, 'started')
  })

  await t.test('not started by another peer upgrading the core', async (t) => {
    const writer = await createCore(t)
    await writer.append(['a', 'b', 'c'])
    const local = await createCore(t, writer.key)
    const css = createCoreSyncState(local)
    const silent = await createCore(t, writer.key)
    const releaseSync = withholdSync(silent)

    const { peerId: silentId } = connect(t, local, silent)
    await once(local, 'peer-add')
    const { peerId: writerId } = connect(t, local, writer)
    await waitFor(() => local.length === 3, WAIT)
    await settle()

    const { remoteStates } = css.getState()
    assert.equal(remoteStates[writerId].status, 'started')
    assert.equal(remoteStates[silentId].status, 'starting')

    releaseSync()
    await waitForStatus(css, silentId, 'started')
  })

  await t.test('not started when it is the fourth peer', async (t) => {
    const writer = await createCore(t)
    const local = await createCore(t, writer.key)
    const css = createCoreSyncState(local)
    for (let i = 0; i < 3; i++) {
      const { peerId } = connect(t, local, await createCore(t, writer.key))
      await waitForStatus(css, peerId, 'started')
    }
    const fourth = await createCore(t, writer.key)
    const releaseSync = withholdSync(fourth)

    const { peerId, localMux } = connect(t, local, fourth)
    await waitFor(() => local.peers.length === 4, WAIT)
    // Hypercore consults three peers, in an order it shuffles
    const replicator = /** @type {any} */ (local.core).replicator
    const fourthPeer = findPeer(local, localMux)
    replicator.peers.sort(
      (/** @type {unknown} */ a, /** @type {unknown} */ b) =>
        Number(a === fourthPeer) - Number(b === fourthPeer)
    )
    replicator._checkUpgradeIfAvailable()
    await settle()
    assert.equal(css.getState().remoteStates[peerId].status, 'starting')

    releaseSync()
    await waitForStatus(css, peerId, 'started')
  })

  await t.test('not held back by another peer that is silent', async (t) => {
    const writer = await createCore(t)
    const local = await createCore(t, writer.key)
    const css = createCoreSyncState(local)
    const silent = await createCore(t, writer.key)
    withholdSync(silent)

    const { peerId: silentId } = connect(t, local, silent)
    await once(local, 'peer-add')
    const { peerId: writerId } = connect(t, local, writer)
    await waitFor(
      () => local.peers.some((peer) => peer.remoteSynced === true),
      WAIT
    )
    await settle()

    const { remoteStates } = css.getState()
    assert.equal(remoteStates[writerId].status, 'started')
    assert.equal(remoteStates[silentId].status, 'starting')
  })

  await t.test('not started after it has disconnected', async (t) => {
    const writer = await createCore(t)
    const local = await createCore(t, writer.key)
    const css = createCoreSyncState(local)
    const silent = await createCore(t, writer.key)
    withholdSync(silent)

    const { peerId, destroy } = connect(t, local, silent)
    await once(local, 'peer-add')
    await destroy()
    await waitFor(() => local.peers.length === 0, WAIT)
    const { peerId: writerId } = connect(t, local, writer)
    await waitForStatus(css, writerId, 'started')
    await settle()

    assert.equal(css.getState().remoteStates[peerId].status, 'stopped')
  })

  await t.test(
    'a longer peer has data to sync before the local core upgrades',
    async (t) => {
      const writer = await createCore(t)
      await writer.append(['a', 'b', 'c'])
      const local = await createCore(t, writer.key)
      const css = createCoreSyncState(local)
      const releaseSync = withholdSync(writer)

      const { peerId } = connect(t, local, writer)
      await once(local, 'peer-add')
      releaseSync()
      // Back in repair mode it never answers the upgrade request
      withholdSync(writer)
      await waitForStatus(css, peerId, 'started')

      assert.equal(local.length, 0, 'local core has not upgraded')
      const state = css.getState()
      assert.equal(state.coreLength, 3)
      assert.equal(state.localState.want, 3)
      assert.deepEqual(state.remoteStates[peerId], {
        have: 3,
        want: 0,
        wanted: 3,
        status: 'started',
      })
    }
  )

  await t.test('haves received before the sync message are kept', async (t) => {
    const writer = await createCore(t)
    await writer.append(['a', 'b', 'c'])
    const local = await createCore(t, writer.key)
    const css = createCoreSyncState(local)
    const releaseSync = withholdSync(writer)

    const { peerId } = connect(t, local, writer)
    await waitFor(() => local.peers[0]?.remoteContiguousLength === 3, WAIT)
    assert.equal(css.getState().remoteStates[peerId].status, 'starting')

    releaseSync()
    await waitForStatus(css, peerId, 'started')
    assert.equal(css.getState().remoteStates[peerId].have, 3)
  })
})

test('two connections from one device', async (t) => {
  /**
   * The first connection has all 3 blocks and the second none, so `have` shows which backs the state
   *
   * @param {TestContext} t
   * @param {{ secondSyncs: boolean }} opts
   */
  async function setup(t, { secondSyncs }) {
    const local = await createCore(t)
    await local.append(['a', 'b', 'c'])
    const css = createCoreSyncState(local)
    const keyPair = NoiseSecretStream.keyPair()

    const first = await createCore(t, local.key)
    const older = connect(t, local, first, { remoteKeyPair: keyPair })
    const { peerId } = older
    await first.download({ start: 0, end: 3 }).done()
    await waitFor(() => peerState(css, peerId)?.have === 3, WAIT)

    const second = await createCore(t, local.key)
    const releaseSync = withholdSync(second)
    const newer = connect(t, local, second, { remoteKeyPair: keyPair })
    await waitFor(() => local.peers.length === 2, WAIT)
    if (secondSyncs) {
      releaseSync()
      await waitFor(() => findPeer(local, newer.localMux)?.remoteSynced, WAIT)
    }
    await settle()
    return { local, css, peerId, older, newer, releaseSync }
  }

  await t.test('a second connection does not restart the device', async (t) => {
    const { css, peerId } = await setup(t, { secondSyncs: false })
    assert.deepEqual(peerState(css, peerId), {
      have: 3,
      want: 0,
      wanted: 0,
      status: 'started',
    })
  })

  await t.test('newer closes before it has synced', async (t) => {
    const { local, css, peerId, newer } = await setup(t, {
      secondSyncs: false,
    })
    await newer.destroy()
    await waitFor(() => local.peers.length === 1, WAIT)
    await settle()
    assert.equal(peerState(css, peerId)?.status, 'started')
    assert.equal(peerState(css, peerId)?.have, 3)
  })

  await t.test('older closes before the newer has synced', async (t) => {
    const { local, css, peerId, older, releaseSync } = await setup(t, {
      secondSyncs: false,
    })
    await older.destroy()
    await waitFor(() => local.peers.length === 1, WAIT)
    await settle()
    assert.equal(peerState(css, peerId)?.status, 'starting')
    assert.equal(peerState(css, peerId)?.have, 3, 'last known state is kept')

    releaseSync()
    await waitForStatus(css, peerId, 'started')
    assert.equal(peerState(css, peerId)?.have, 0, 'state is from the newer')
  })

  await t.test('older closes after the newer has synced', async (t) => {
    const { local, css, peerId, older } = await setup(t, { secondSyncs: true })
    assert.equal(peerState(css, peerId)?.have, 0, 'state is from the newer')
    await older.destroy()
    await waitFor(() => local.peers.length === 1, WAIT)
    await settle()
    assert.equal(peerState(css, peerId)?.status, 'started')
    assert.equal(peerState(css, peerId)?.have, 0)
  })

  await t.test('newer closes after it has synced', async (t) => {
    const { local, css, peerId, newer } = await setup(t, { secondSyncs: true })
    await newer.destroy()
    await waitFor(() => local.peers.length === 1, WAIT)
    await settle()
    assert.equal(peerState(css, peerId)?.status, 'started')
    assert.equal(peerState(css, peerId)?.have, 3, 'state is from the older')
  })

  await t.test('a closed connection no longer changes state', async (t) => {
    const { local, css, peerId, older } = await setup(t, { secondSyncs: true })
    const olderPeer = findPeer(local, older.localMux)
    assert(olderPeer)
    await older.destroy()
    await waitFor(() => local.peers.length === 1, WAIT)
    olderPeer.onrange({ drop: false, start: 0, length: 3 })
    olderPeer.onsync({
      fork: 0,
      length: 3,
      remoteLength: 3,
      canUpgrade: false,
      uploading: true,
      downloading: true,
      hasManifest: true,
      allowPush: false,
    })
    await settle()
    assert.equal(peerState(css, peerId)?.have, 0)
  })

  await t.test('stopped once both have closed', async (t) => {
    const { local, css, peerId, older, newer } = await setup(t, {
      secondSyncs: false,
    })
    await older.destroy()
    await newer.destroy()
    await waitFor(() => local.peers.length === 0, WAIT)
    await settle()
    assert.equal(peerState(css, peerId)?.status, 'stopped')
  })
})

test('channel closed and re-opened on a live connection', async (t) => {
  /** @param {TestContext} t */
  async function setup(t) {
    const local = await createCore(t)
    await local.append(['a', 'b', 'c'])
    const css = createCoreSyncState(local)
    const remote = await createCore(t, local.key)
    const connection = connect(t, local, remote)
    await waitForStatus(css, connection.peerId, 'started')
    // Like LocalPeers, so that a core that is not attached can be re-attached
    connection.localMux.pair({ protocol: 'hypercore/alpha' }, async () => {})
    connection.remoteMux.pair({ protocol: 'hypercore/alpha' }, async () => {})
    return { local, remote, css, ...connection }
  }

  await t.test('closed and re-opened locally', async (t) => {
    const { local, css, peerId, localMux } = await setup(t)
    unreplicate(local, localMux)
    assert.equal(peerState(css, peerId)?.status, 'stopped')
    local.replicate(localMux)
    await waitForStatus(css, peerId, 'started')
  })

  await t.test('closed and re-opened by the peer', async (t) => {
    const { local, remote, css, peerId, remoteMux } = await setup(t)
    const peerRemoved = once(local, 'peer-remove')
    unreplicate(remote, remoteMux)
    remote.replicate(remoteMux)
    await peerRemoved
    assert.notEqual(peerState(css, peerId)?.status, 'started')
    await waitForStatus(css, peerId, 'started')
  })

  await t.test('closed and re-opened by both sides at once', async (t) => {
    const { local, remote, css, peerId, localMux, remoteMux } = await setup(t)
    unreplicate(local, localMux)
    unreplicate(remote, remoteMux)
    local.replicate(localMux)
    remote.replicate(remoteMux)
    await waitFor(() => local.peers.length === 1, WAIT)
    await waitForStatus(css, peerId, 'started')
  })

  await t.test(
    'closed by both sides, re-opened one after the other',
    async (t) => {
      const { local, remote, css, peerId, localMux, remoteMux } = await setup(t)
      unreplicate(local, localMux)
      unreplicate(remote, remoteMux)
      remote.replicate(remoteMux)
      await settle()
      local.replicate(localMux)
      await waitForStatus(css, peerId, 'started')
    }
  )
})

test('a connected peer that never syncs', async (t) => {
  await t.test('is treated as started after a timeout', async (t) => {
    const local = await createCore(t)
    await local.append(['a', 'b', 'c'])
    const css = createCoreSyncState(local, { peerSyncTimeoutMs: 50 })
    const remote = await createCore(t, local.key)
    const releaseSync = withholdSync(remote)

    const { peerId } = connect(t, local, remote)
    await once(local, 'peer-add')
    assert.equal(peerState(css, peerId)?.status, 'starting')
    await waitForStatus(css, peerId, 'started')
    assert.equal(local.peers.length, 1, 'still connected')
    releaseSync()
  })

  await t.test('its blocks still count after the timeout', async (t) => {
    const remote = await createCore(t)
    await remote.append(['a', 'b', 'c'])
    const local = await createCore(t, remote.key)
    const css = createCoreSyncState(local, { peerSyncTimeoutMs: 50 })
    withholdSync(remote)

    const { peerId } = connect(t, local, remote)
    await waitForStatus(css, peerId, 'started')
    assert.equal(peerState(css, peerId)?.wanted, 3)
  })

  await t.test(
    'channel opened against one the peer already closed',
    async (t) => {
      const remote = await createCore(t)
      const local = await createCore(t, remote.key)
      const css = createCoreSyncState(local, { peerSyncTimeoutMs: 50 })
      const { peerId, localMux, remoteMux } = connect(t, local, remote, {
        replicate: false,
      })
      // Like LocalPeers: the core is attached a microtask after the remote open
      localMux.pair({ protocol: 'hypercore/alpha' }, async () => {
        local.replicate(localMux)
      })
      await remoteMux.stream.opened

      // The open and the close arrive in one batch
      remoteMux.cork()
      remote.replicate(remoteMux)
      await settle()
      unreplicate(remote, remoteMux)
      remoteMux.uncork()

      await once(local, 'peer-add')
      assert.equal(remote.peers.length, 0)
      assert.equal(peerState(css, peerId)?.status, 'starting')
      await waitForStatus(css, peerId, 'started')
    }
  )
})

test('core closing while a peer is attached', async (t) => {
  /** @type {unknown[]} */
  const unhandled = []
  /** @param {unknown} reason */
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const writer = await createCore(t)
  const local = await createCore(t, writer.key)
  let updates = 0
  const css = createCoreSyncState(local, {
    peerSyncTimeoutMs: 500,
    onUpdate: () => updates++,
  })
  withholdSync(writer)
  const { peerId } = connect(t, local, writer)
  await once(local, 'peer-add')
  await settle()
  assert.equal(peerState(css, peerId)?.status, 'starting')

  await local.close()
  await settle()
  const updatesAfterClose = updates
  await delay(600)

  assert.deepEqual(unhandled, [])
  assert.equal(updates, updatesAfterClose, 'the sync timeout was cleared')
  assert.equal(peerState(css, peerId)?.status, 'starting')
})

test('bitCount32', () => {
  const testCases = new Set([0, 2 ** 32 - 1])
  for (let i = 0; i < 32; i++) {
    testCases.add(2 ** i)
    testCases.add(2 ** i - 1)
  }
  for (let i = 0; i < 100; i++) {
    testCases.add(Math.floor(Math.random() * 2 ** 32))
  }

  for (const n of testCases) {
    const actual = bitCount32(n)
    const expected = slowBitCount(n)
    assert.equal(
      actual,
      expected,
      `${n.toString(2)} has ${expected} bit(s) set`
    )
  }
})

// This takes several hours to run on my M2 Macbook Pro (it's the slowBitCount
// that takes a long time - bitCount32 takes about 23 seconds), so not running
// this by default. The test did pass when I ran it though.
test.skip('bitCount32 (full test)', () => {
  for (let n = 0; n < 2 ** 32; n++) {
    if (n % 2 ** 28 === 0) console.log(n)
    const bitCount = bitCount32(n)
    const expected = slowBitCount(n)
    if (bitCount !== expected) assert.fail('bitcount is correct ' + n)
  }
})

/**
 * Slow but understandable implementation to compare with fast obscure implementation
 * @param {number} n
 */
function slowBitCount(n) {
  let result = 0
  for (let i = 0, mask = 1; i < 32; i++) {
    if (n & mask) result++
    mask <<= 1
  }
  return result
}

/**
 *
 * @param {{ have?: number | bigint, prehave?: number, want?: number | bigint, status?: import('../../src/sync/core-sync-state.js').PeerNamespaceState['status'] }} param0
 */
function createState({ have, prehave, want, status }) {
  const peerState = new PeerState()
  if (prehave) {
    const bitfield = createUint32Array(prehave)
    peerState.insertPreHaves(0, bitfield)
  }
  if (have) {
    const bitfield = createBitfield(have)
    peerState.setHavesBitfield(bitfield)
  }
  if (want) {
    const bigInt = BigInt(want)
    // 53 because the max safe integer in JS is 53 bits
    for (let i = 0; i < 53; i++) {
      if ((bigInt >> BigInt(i)) & BigInt(1)) {
        peerState.addWantRange(i, 1)
      }
    }
  }
  if (typeof status === 'string') peerState.status = status
  return peerState
}

/**
 * Create a bitfield from a number, e.g. `createBitfield(0b1011)` will create a
 * bitfield with the 1st, 2nd and 4th bits set.
 * @param {number | bigint} bits
 */
function createBitfield(bits) {
  if (bits > Number.MAX_SAFE_INTEGER) throw new Error()
  const bitfield = new RemoteBitfield()
  const bigInt = BigInt(bits)
  // 53 because the max safe integer in JS is 53 bits
  for (let i = 0; i < 53; i++) {
    bitfield.set(i, !!((bigInt >> BigInt(i)) & BigInt(1)))
  }
  return bitfield
}

/**
 *
 * @param {import('hypercore')} core
 * @param {number | bigint} [bits]
 */
async function clearCore(core, bits) {
  if (typeof bits === 'undefined') return
  if (bits > Number.MAX_SAFE_INTEGER) throw new Error()
  await core.ready()
  const bigInt = BigInt(bits)
  const promises = []
  // 53 because the max safe integer in JS is 53 bits
  for (let i = 0; i < core.length; i++) {
    if ((bigInt >> BigInt(i)) & BigInt(1)) continue
    promises.push(core.clear(i))
  }
  await Promise.all(promises)
}

/**
 *
 * @param {import('hypercore')} core
 * @param {number | bigint} [bits]
 */
async function downloadCore(core, bits) {
  if (typeof bits === 'undefined') return
  if (bits > Number.MAX_SAFE_INTEGER) throw new Error()
  await core.ready()
  const bigInt = BigInt(bits)
  const blocks = []
  // 53 because the max safe integer in JS is 53 bits
  for (let i = 0; i < core.length; i++) {
    if ((bigInt >> BigInt(i)) & BigInt(1)) {
      blocks.push(i)
    }
  }
  await core.download({ blocks }).done()
}

/**
 *
 * @param {CoreSyncState} state
 * @param {string} peerId
 * @param {number | bigint} [bits]
 */
function setPeerWants(state, peerId, bits) {
  if (typeof bits === 'undefined') return
  if (bits > Number.MAX_SAFE_INTEGER) throw new Error()
  state.setWantsEverything(peerId, false)
  const bigInt = BigInt(bits)
  // 53 because the max safe integer in JS is 53 bits
  for (let i = 0; i < 53; i++) {
    if ((bigInt >> BigInt(i)) & BigInt(1)) {
      state.addWantRange(peerId, i, 1)
    }
  }
}

/**
 * Wait for update event with a timeout
 * @param {EventEmitter} updateEmitter
 * @param {number} milliseconds
 */
async function updateWithTimeout(updateEmitter, milliseconds) {
  return pTimeout(once(updateEmitter, 'update'), {
    milliseconds,
    message: false,
  })
}

const WAIT = { interval: 5 }

/** Let anything already queued run, without waiting on a clock */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise(setImmediate)
}

/**
 * @param {Parameters<CoreSyncState['attachCore']>[0]} core
 * @param {Partial<ConstructorParameters<typeof CoreSyncState>[0]>} [opts]
 */
function createCoreSyncState(core, opts) {
  const css = new CoreSyncState({
    onUpdate: () => {},
    peerSyncControllers: new Map(),
    namespace: 'auth',
    deviceId: '',
    hasDownloadFilter: () => false,
    ...opts,
  })
  css.attachCore(core)
  return css
}

/**
 * @param {CoreSyncState} css
 * @param {string} peerId
 */
function peerState(css, peerId) {
  return css.getState().remoteStates[peerId]
}

/**
 * @param {CoreSyncState} css
 * @param {string} peerId
 * @param {import('../../src/sync/core-sync-state.js').PeerNamespaceState['status']} status
 */
function waitForStatus(css, peerId, status) {
  return waitFor(() => peerState(css, peerId)?.status === status, {
    ...WAIT,
    message: `peer to be ${status}`,
  })
}

/**
 * @param {Hypercore} core
 * @param {Protomux} protomux
 * @returns {HypercorePeer | undefined}
 */
function findPeer(core, protomux) {
  return core.peers.find((peer) => peer.protomux === protomux)
}

/**
 * Repair mode makes `core` open channels without sending sync messages
 *
 * @param {Hypercore} core
 * @returns {() => void} Send the withheld sync messages
 */
function withholdSync(core) {
  const internalCore = /** @type {any} */ (core.core)
  internalCore._repairMode = true
  return () => {
    internalCore._repairMode = false
    for (const peer of core.peers) peer.sendSync()
  }
}

/**
 * @param {TestContext} t
 * @param {Hypercore} local
 * @param {Hypercore} remote
 * @param {{ remoteKeyPair?: KeyPair, replicate?: boolean }} [opts]
 */
function connect(
  t,
  local,
  remote,
  { remoteKeyPair = NoiseSecretStream.keyPair(), replicate = true } = {}
) {
  const n1 = new NoiseSecretStream(true)
  const n2 = new NoiseSecretStream(false, undefined, { keyPair: remoteKeyPair })
  const n1RawStream = /** @type {import('streamx').Duplex} */ (n1.rawStream)
  const n2RawStream = /** @type {import('streamx').Duplex} */ (n2.rawStream)
  n1RawStream.pipe(n2RawStream).pipe(n1RawStream)
  const localMux = Protomux.from(n1)
  const remoteMux = Protomux.from(n2)
  if (replicate) {
    local.replicate(localMux)
    remote.replicate(remoteMux)
  }
  let destroyed = false
  async function destroy() {
    if (destroyed) return
    destroyed = true
    const closed = Promise.all([once(n1, 'close'), once(n2, 'close')])
    n1.destroy()
    n2.destroy()
    await closed
  }
  t.after(destroy)
  return {
    peerId: remoteKeyPair.publicKey.toString('hex'),
    localMux,
    remoteMux,
    destroy,
  }
}

/**
 * @typedef {ReturnType<import('@hyperswarm/secret-stream').keyPair>} KeyPair
 */

/**
 * @param {import('hypercore')} core1
 * @param {import('hypercore')} core2
 * @param { {kp1?: KeyPair, kp2?: KeyPair} } [keyPairs]
 * @returns {() => Promise<[void, void]>}
 */
export function replicate(
  core1,
  core2,
  {
    // Keep keypairs deterministic for tests, since we use peer.publicKey as an identifier.
    kp1 = NoiseSecretStream.keyPair(Buffer.allocUnsafe(32).fill(0)),
    kp2 = NoiseSecretStream.keyPair(Buffer.allocUnsafe(32).fill(1)),
  } = {}
) {
  const n1 = new NoiseSecretStream(true, undefined, {
    keyPair: kp1,
  })
  const n2 = new NoiseSecretStream(false, undefined, {
    keyPair: kp2,
  })

  const n1RawStream = /** @type {import('streamx').Duplex} */ (n1.rawStream)
  const n2RawStream = /** @type {import('streamx').Duplex} */ (n2.rawStream)
  n1RawStream.pipe(n2RawStream).pipe(n1RawStream)

  core1.replicate(n1)
  core2.replicate(n2)

  return async function destroy() {
    return Promise.all([
      /** @type {Promise<void>} */
      (
        new Promise((res) => {
          n1.on('close', res)
          n1.destroy()
        })
      ),
      /** @type {Promise<void>} */
      (
        new Promise((res) => {
          n2.on('close', res)
          n2.destroy()
        })
      ),
    ])
  }
}

/**
 *
 * @param {number} n
 */
function createUint32Array(n) {
  if (n > 2 ** 32 - 1) {
    throw new Error('Currently can only make array from 32-bit number')
  }
  return new Uint32Array([n])
}

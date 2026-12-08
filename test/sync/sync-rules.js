import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DATA_NAMESPACES,
  NAMESPACES,
  PRESYNC_NAMESPACES,
} from '../../src/constants.js'
import {
  getDataSyncActivity,
  getPeerSyncActivity,
  getSyncEnabledState,
  isPeerFinished,
  isSynced,
  isSyncedWithPeer,
} from '../../src/sync/sync-rules.js'
import { createMap } from '../../src/utils.js'

/** @import { PeerNamespaceState } from '../../src/sync/core-sync-state.js' */
/** @import { SyncCapability } from '../../src/sync/peer-sync-controller.js' */
/** @import { SyncEnabledState } from '../../src/sync/sync-api.js' */
/** @import { State } from '../../src/sync/sync-state.js' */
/** @import { Namespace } from '../../src/types.js' */

/** @type {PeerNamespaceState} */
const started = { have: 1, want: 0, wanted: 0, status: 'started' }

/** @type {PeerNamespaceState} */
const starting = { ...started, status: 'starting' }

/**
 * A state with nothing to sync and the same remote states in every namespace
 *
 * @param {Record<string, PeerNamespaceState>} [remoteStates]
 * @returns {State}
 */
function createState(remoteStates = {}) {
  return createMap(NAMESPACES, () => ({
    localState: { have: 1, want: 0, wanted: 0 },
    remoteStates: { ...remoteStates },
    dataToSync: false,
    coreCount: 1,
  }))
}

const allowed = createMap(NAMESPACES, /** @type {SyncCapability} */ ('allowed'))

/**
 * @param {string} peerId
 * @param {Partial<Record<Namespace, SyncCapability>>} [syncCapability]
 */
function createPeer(peerId, syncCapability) {
  return { peerId, syncCapability: { ...allowed, ...syncCapability } }
}

const peerA = createPeer('a')

test('getSyncEnabledState for every combination of inputs', () => {
  const no = false
  const yes = true
  /** @type {Array<[boolean, boolean, boolean, SyncEnabledState, SyncEnabledState]>} */
  const table = [
    // wants data, full stop, synced, previous, expected
    [no, no, no, 'none', 'presync'],
    [no, no, no, 'presync', 'presync'],
    [no, no, no, 'all', 'presync'],
    [no, no, yes, 'none', 'presync'],
    [no, no, yes, 'presync', 'presync'],
    [no, no, yes, 'all', 'presync'],
    [no, yes, no, 'none', 'none'],
    [no, yes, no, 'presync', 'presync'],
    [no, yes, no, 'all', 'presync'],
    [no, yes, yes, 'none', 'none'],
    [no, yes, yes, 'presync', 'none'],
    [no, yes, yes, 'all', 'none'],
    [yes, no, no, 'none', 'all'],
    [yes, no, no, 'presync', 'all'],
    [yes, no, no, 'all', 'all'],
    [yes, no, yes, 'none', 'all'],
    [yes, no, yes, 'presync', 'all'],
    [yes, no, yes, 'all', 'all'],
    [yes, yes, no, 'none', 'none'],
    [yes, yes, no, 'presync', 'all'],
    [yes, yes, no, 'all', 'all'],
    [yes, yes, yes, 'none', 'none'],
    [yes, yes, yes, 'presync', 'none'],
    [yes, yes, yes, 'all', 'none'],
  ]
  for (const [wants, fullStop, synced, previous, expected] of table) {
    const input = {
      wantsToSyncData: wants,
      hasRequestedFullStop: fullStop,
      synced,
      previousSyncEnabledState: previous,
    }
    assert.equal(getSyncEnabledState(input), expected, JSON.stringify(input))
  }
})

test('with no peers, isSynced is true and isSyncedWithPeer is false', () => {
  const state = createState()
  assert.equal(isSynced(state, [], PRESYNC_NAMESPACES), true)
  assert.equal(isSynced(state, [], NAMESPACES), true)
  assert.equal(isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES), false)
})

test('a peer with nothing wanted is synced, whether started or stopped', () => {
  for (const status of /** @type {const} */ (['started', 'stopped'])) {
    const state = createState({ a: { ...started, status } })
    assert.equal(isSynced(state, [peerA], NAMESPACES), true, status)
    assert.equal(
      isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES),
      true,
      status
    )
  }
})

test('a peer is not synced while a namespace has no remote state for it', () => {
  const state = createState({ a: started })
  delete state.blob.remoteStates.a
  assert.equal(isSynced(state, [peerA], NAMESPACES), false)
  assert.equal(isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES), false)
})

test('a peer is not synced while it is starting in a namespace', () => {
  const state = createState({ a: started })
  state.blob.remoteStates.a = starting
  assert.equal(isSynced(state, [peerA], NAMESPACES), false)
  assert.equal(isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES), false)
})

test('only the requested namespaces are checked', () => {
  const state = createState({ a: started })
  state.data.remoteStates.a = starting
  assert.equal(isSynced(state, [peerA], PRESYNC_NAMESPACES), true)
  assert.equal(isSynced(state, [peerA], NAMESPACES), false)
  assert.equal(
    isSyncedWithPeer(state, { peerId: 'a' }, PRESYNC_NAMESPACES),
    true
  )
  assert.equal(isSyncedWithPeer(state, { peerId: 'a' }, ['data']), false)
})

test('dataToSync is read by isSynced and not by isSyncedWithPeer', () => {
  const state = createState({ a: started })
  state.data.dataToSync = true
  assert.equal(isSynced(state, [peerA], NAMESPACES), false)
  assert.equal(isSynced(state, [], NAMESPACES), false, 'even with no peers')
  assert.equal(isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES), true)
})

test('want and wanted of a peer are read by isSyncedWithPeer and not by isSynced', () => {
  for (const status of /** @type {const} */ (['started', 'stopped'])) {
    for (const wantOrWanted of [{ want: 1 }, { wanted: 1 }]) {
      const peerState = { ...started, status, ...wantOrWanted }
      const state = createState({ a: peerState })
      const message = JSON.stringify(peerState)
      assert.equal(isSynced(state, [peerA], NAMESPACES), true, message)
      assert.equal(
        isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES),
        false,
        message
      )
    }
  }
})

test('a blocked namespace is skipped by isSynced and not by isSyncedWithPeer', () => {
  const state = createState({ a: started })
  delete state.data.remoteStates.a
  state.blob.remoteStates.a = starting
  const blockedPeer = createPeer('a', { data: 'blocked', blob: 'blocked' })
  assert.equal(isSynced(state, [peerA], NAMESPACES), false)
  assert.equal(isSynced(state, [blockedPeer], NAMESPACES), true)
  assert.equal(isSyncedWithPeer(state, { peerId: 'a' }, NAMESPACES), false)
})

test('a namespace of unknown capability is not skipped by isSynced', () => {
  const unknownPeer = createPeer(
    'a',
    createMap(NAMESPACES, /** @type {SyncCapability} */ ('unknown'))
  )
  assert.equal(
    isSynced(createState(), [unknownPeer], PRESYNC_NAMESPACES),
    false
  )
  const state = createState({ a: started })
  assert.equal(isSynced(state, [unknownPeer], PRESYNC_NAMESPACES), true)
  state.auth.remoteStates.a = starting
  assert.equal(isSynced(state, [unknownPeer], PRESYNC_NAMESPACES), false)
})

test('isSynced ignores remote states of peers it was not given', () => {
  const state = createState({ a: started, b: starting })
  assert.equal(isSynced(state, [peerA], NAMESPACES), true)
  assert.equal(isSyncedWithPeer(state, { peerId: 'b' }, NAMESPACES), false)
})

test('isPeerFinished when nothing can move in the given namespaces', () => {
  /** @type {Array<[Partial<PeerNamespaceState> | null, boolean, boolean]>} */
  const table = [
    // blob state, finished, finished with requireOpen
    [null, true, false],
    [{ status: 'stopped' }, true, false],
    [{ status: 'stopped', want: 1, wanted: 1 }, true, false],
    [{ status: 'starting' }, false, false],
    [{ status: 'started' }, true, true],
    [{ status: 'started', want: 1 }, false, false],
    [{ status: 'started', wanted: 1 }, false, false],
  ]
  for (const [blobState, expected, expectedIfOpen] of table) {
    const state = createState({ a: started })
    if (blobState) {
      state.blob.remoteStates.a = { ...started, ...blobState }
    } else {
      delete state.blob.remoteStates.a
    }
    const message = JSON.stringify(blobState)
    assert.equal(
      isPeerFinished(state, peerA, DATA_NAMESPACES),
      expected,
      message
    )
    assert.equal(
      isPeerFinished(state, peerA, DATA_NAMESPACES, { requireOpen: true }),
      expectedIfOpen,
      `${message} with requireOpen`
    )
  }
})

test('isPeerFinished skips blocked namespaces and those it was not given', () => {
  const state = createState({ a: started })
  state.blob.remoteStates.a = { ...started, want: 1 }
  state.config.remoteStates.a = starting
  assert.equal(isPeerFinished(state, peerA, DATA_NAMESPACES), false)
  assert.equal(isPeerFinished(state, peerA, ['data']), true)
  const blockedPeer = createPeer('a', { blob: 'blocked' })
  assert.equal(isPeerFinished(state, blockedPeer, DATA_NAMESPACES), true)
  assert.equal(isPeerFinished(state, blockedPeer, NAMESPACES), false)
})

test('isPeerFinished with requireOpen skips the same namespaces', () => {
  const requireOpen = { requireOpen: true }
  const state = createState({ a: started })
  delete state.blob.remoteStates.a
  assert.equal(isPeerFinished(state, peerA, NAMESPACES, requireOpen), false)
  assert.equal(isPeerFinished(state, peerA, ['data'], requireOpen), true)
  const blockedPeer = createPeer('a', { blob: 'blocked' })
  assert.equal(
    isPeerFinished(state, blockedPeer, NAMESPACES, requireOpen),
    true
  )
  assert.equal(
    isPeerFinished(createState(), peerA, [], requireOpen),
    true,
    'no namespaces to wait for'
  )
  assert.equal(
    isPeerFinished(createState(), peerA, PRESYNC_NAMESPACES, requireOpen),
    false,
    'a peer with no remote state has not opened anything'
  )
})

test('getDataSyncActivity changes with our have and peers want, in data namespaces only', () => {
  const peers = { a: started, b: started }
  const before = getDataSyncActivity(createState(peers))
  for (const ns of NAMESPACES) {
    const isData = DATA_NAMESPACES.includes(ns)
    /** @type {Array<[string, (nsState: State[Namespace]) => void, boolean]>} */
    const table = [
      ['our have', (s) => (s.localState.have = 2), isData],
      [
        'peer want',
        (s) => (s.remoteStates.a = { ...started, want: 1 }),
        isData,
      ],
      [
        'peer wanted',
        (s) => (s.remoteStates.b = { ...started, wanted: 1 }),
        false,
      ],
      ['our want', (s) => (s.localState.want = 1), false],
      ['our wanted', (s) => (s.localState.wanted = 1), false],
      ['peer have', (s) => (s.remoteStates.a = { ...started, have: 2 }), false],
      ['peer status', (s) => (s.remoteStates.a = starting), false],
    ]
    for (const [what, change, expected] of table) {
      const state = createState(peers)
      change(state[ns])
      assert.equal(
        getDataSyncActivity(state) !== before,
        expected,
        `${what} in ${ns}`
      )
    }
  }
})

test('getDataSyncActivity tells peers apart', () => {
  const wanting = { ...started, want: 1 }
  const aWants = getDataSyncActivity(createState({ a: wanting, b: started }))
  const bWants = getDataSyncActivity(createState({ a: started, b: wanting }))
  assert.notEqual(aWants, bWants)
  const onlyA = getDataSyncActivity(createState({ a: wanting }))
  assert.notEqual(aWants, onlyA, 'changes when a peer disconnects')
})

test("getPeerSyncActivity changes with one peer's have, want and wanted, in the given namespaces only", () => {
  const peers = { a: started, b: started }
  for (const namespaces of [DATA_NAMESPACES, PRESYNC_NAMESPACES]) {
    const before = getPeerSyncActivity(createState(peers), 'a', namespaces)
    for (const ns of NAMESPACES) {
      const isGiven = namespaces.includes(ns)
      /** @type {Array<[string, (nsState: State[Namespace]) => void, boolean]>} */
      const table = [
        ['want', (s) => (s.remoteStates.a = { ...started, want: 1 }), isGiven],
        [
          'wanted',
          (s) => (s.remoteStates.a = { ...started, wanted: 1 }),
          isGiven,
        ],
        ['have', (s) => (s.remoteStates.a = { ...started, have: 2 }), isGiven],
        ['no state', (s) => delete s.remoteStates.a, isGiven],
        ['our have', (s) => (s.localState.have = 2), false],
        [
          'another peer want',
          (s) => (s.remoteStates.b = { ...started, want: 1 }),
          false,
        ],
      ]
      for (const [what, change, expected] of table) {
        const state = createState(peers)
        change(state[ns])
        assert.equal(
          getPeerSyncActivity(state, 'a', namespaces) !== before,
          expected,
          `${what} in ${ns}`
        )
      }
    }
  }
})

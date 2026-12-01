import RemoteBitfield, {
  BITS_PER_PAGE,
} from '../core-manager/remote-bitfield.js'
import { Logger } from '../logger.js'
import { InvalidBitfieldIndexError } from '../errors.js'
import { peerIdFromNoise } from '../lib/noise-secret-stream-helpers.js'
/** @import { HypercorePeer, HypercoreRemoteBitfield, Namespace } from '../types.js' */

/**
 * @typedef {RemoteBitfield} Bitfield
 */
/**
 * @typedef {string} PeerId
 */
/**
 * @typedef {Object} InternalState
 * @property {number | undefined} length Core length, e.g. how many blocks in the core (including blocks that are not downloaded)
 * @property {PeerState} localState
 * @property {Map<PeerId, PeerState>} remoteStates
 * @property {Map<string, import('./peer-sync-controller.js').PeerSyncController>} peerSyncControllers
 * @property {Namespace} namespace
 */
/**
 * @typedef {object} LocalCoreState
 * @property {number} have blocks we have
 * @property {number} want unique blocks we want from any other peer
 * @property {number} wanted unique blocks any other peer wants from us
 */
/**
 * @typedef {object} PeerNamespaceState
 * @property {number} have blocks the peer has locally
 * @property {number} want blocks this peer wants from us
 * @property {number} wanted blocks we want from this peer
 * @property {'stopped' | 'starting' | 'started'} status
 */
/**
 * @typedef {object} DerivedState
 * @property {number} coreLength known (sparse) length of the core
 * @property {LocalCoreState} localState local state
 * @property {{ [peerId in PeerId]: PeerNamespaceState }} remoteStates map of state of all known peers
 */

const PEER_SYNC_TIMEOUT_MS = 5_000

// This is a 32-bit number with all bits set
const WANT_FULL = 2 ** 32 - 1

/**
 * Track sync state for a core identified by `discoveryId`. Can start tracking
 * state before the core instance exists locally, via the "preHave" messages
 * received over the project creator core.
 *
 * Because deriving the state is expensive (it iterates through the bitfields of
 * all peers), this is designed to be pull-based: the onUpdate event signals
 * that the state is updated, but does not pass the state. The consumer can
 * "pull" the state when it wants it via `coreSyncState.getState()`.
 *
 * Each peer (including the local peer) has a state of:
 *
 * 1. `have` - number of blocks the peer has locally
 *
 * 2. `want` - number of blocks this peer wants. For local state, this is the
 *    number of unique blocks we want from anyone else. For remote peers, it is
 *    the number of blocks this peer wants from us.
 *
 * 3. `wanted` - number of blocks this peer has that's wanted by others. For
 *    local state, this is the number of unique blocks any of our peers want.
 *    For remote peers, it is the number of blocks we want from them.
 */
export class CoreSyncState {
  /** @type {import('hypercore')<'binary', Buffer> | undefined} */
  #core
  /** @type {InternalState['remoteStates']} */
  #remoteStates = new Map()
  /** @type {Map<PeerId, HypercorePeer>} Synced connection backing each device's state */
  #sources = new Map()
  /** @type {Map<HypercorePeer, NodeJS.Timeout>} Connections not yet heard from */
  #syncTimeouts = new Map()
  #peerSyncTimeoutMs
  /** @type {InternalState['localState']} */
  #localState
  #preHavesLength = 0
  #update
  #peerSyncControllers
  #namespace
  #deviceId
  #l
  #hasDownloadFilter

  /**
   * @param {object} opts
   * @param {() => void} opts.onUpdate Called when a state update is available (via getState())
   * @param {Map<string, import('./peer-sync-controller.js').PeerSyncController>} opts.peerSyncControllers
   * @param {Namespace} opts.namespace
   * @param {string} opts.deviceId
   * @param {(peerId: string) => boolean} opts.hasDownloadFilter
   * @param {number} [opts.peerSyncTimeoutMs] How long to wait for a connected peer's first sync message before treating it as started
   * @param {Logger} [opts.logger]
   */
  constructor({
    onUpdate,
    peerSyncControllers,
    namespace,
    deviceId,
    hasDownloadFilter,
    peerSyncTimeoutMs = PEER_SYNC_TIMEOUT_MS,
    logger,
  }) {
    // The logger parameter is already namespaced by NamespaceSyncState
    this.#l = logger || Logger.create('css')
    this.#peerSyncControllers = peerSyncControllers
    this.#namespace = namespace
    this.#deviceId = deviceId
    this.#hasDownloadFilter = hasDownloadFilter
    this.#peerSyncTimeoutMs = peerSyncTimeoutMs
    this.#localState = new PeerState({
      wantsEverything: !hasDownloadFilter(deviceId),
    })
    // Called whenever the state changes, so we clear the cache because next
    // call to getState() will need to re-derive the state
    this.#update = () => {
      process.nextTick(onUpdate)
    }
  }

  /** @type {() => DerivedState} */
  getState() {
    // No way to listen on all contiguousLength changes (like clear)
    //.We need to fetch it fresh each time
    if (this.#core) {
      this.#localState.contiguousLength = this.#core.contiguousLength
    }
    let length = Math.max(this.#core?.length || 0, this.#preHavesLength)
    for (const peerState of this.#remoteStates.values()) {
      length = Math.max(length, peerState.length)
    }
    return deriveState({
      length,
      localState: this.#localState,
      remoteStates: this.#remoteStates,
      peerSyncControllers: this.#peerSyncControllers,
      namespace: this.#namespace,
    })
  }

  /**
   * Attach a core. The sync state can be initialized without a core instance,
   * because we could receive peer want and have states via extension messages
   * before we have the core key that allows us to create a core instance.
   *
   * @param {import('hypercore')<'binary', Buffer>} core
   */
  attachCore(core) {
    if (this.#core) return

    this.#core = core

    this.#core.ready().then(() => {
      this.#localState.setHavesBitfield(
        // @ts-ignore - internal property
        core?.core?.bitfield
      )
      this.#localState.contiguousLength = core.contiguousLength
      this.#update()
    })

    for (const peer of this.#core.peers) {
      this.#onPeerAdd(peer)
    }

    this.#core.on('peer-add', this.#onPeerAdd)

    this.#core.on('peer-remove', this.#onPeerRemove)

    // A closing session can stop getting peer-remove events
    this.#core.once('close', () => {
      for (const timeout of this.#syncTimeouts.values()) clearTimeout(timeout)
      this.#syncTimeouts.clear()
    })

    // These events happen when the local bitfield changes, so we want to emit
    // state because it will have changed
    this.#core.on('download', () => {
      this.#update()
    })

    this.#core.on('append', () => {
      this.#update()
    })
  }

  /**
   * Add a pre-emptive "have" bitfield for a peer. This is used when we receive
   * a peer "have" via extension message - it allows us to have a state for the
   * peer before the peer actually starts syncing this core
   *
   * @param {PeerId} peerId
   * @param {number} start
   * @param {Uint32Array} bitfield
   */
  insertPreHaves(peerId, start, bitfield) {
    const peerState = this.#getOrCreatePeerState(peerId)
    peerState.insertPreHaves(start, bitfield)
    const previousLength = Math.max(
      this.#preHavesLength,
      this.#core?.length || 0
    )
    this.#preHavesLength = Math.max(
      this.#preHavesLength,
      peerState.preHavesBitfield.lastSet(start + bitfield.length * 32) + 1
    )
    if (this.#preHavesLength > previousLength) {
      this.#l.log(
        'Updated peer %S pre-haves length from %d to %d',
        peerId,
        previousLength,
        this.#preHavesLength
      )
    }
    this.#update()
  }

  /**
   * Add a ranges of wanted blocks for a peer. By default a peer wants all
   * blocks in a core - calling this will change the peer to only want the
   * blocks/ranges that are added here
   *
   * @param {PeerId} peerId
   * @param {number} start
   * @param {number} length
   * @returns {void}
   */
  addWantRange(peerId, start, length) {
    this.#l.log('Peer %S wants range %d-%d', peerId, start, start + length)
    const peerState = this.#getOrCreatePeerState(peerId)
    peerState.addWantRange(start, length)
    this.#update()
  }

  /**
   * Set whether a peer wants everything or only blocks specified by addWantRange()
   * @param {PeerId} peerId
   * @param {boolean} wantsEverything
   */
  setWantsEverything(peerId, wantsEverything) {
    this.#l.log('Peer %S wants everything: %s', peerId, wantsEverything)
    const peerState = this.#getOrCreatePeerState(peerId)
    peerState.setWantsEverything(wantsEverything)
    this.#update()
  }

  /**
   * @param {PeerId} peerId
   */
  addPeer(peerId) {
    this.#getOrCreatePeerState(peerId)
    this.#update()
  }

  /**
   * @param {PeerId} peerId
   */
  disconnectPeer(peerId) {
    this.#sources.delete(peerId)
    for (const peer of this.#connections(peerId)) this.#stopWaitingForSync(peer)
    const wasRemoved = this.#remoteStates.delete(peerId)
    if (wasRemoved) {
      this.#update()
    }
  }

  /**
   * @param {PeerId} peerId
   */
  #getOrCreatePeerState(peerId) {
    if (peerId === this.#deviceId) return this.#localState
    let peerState = this.#remoteStates.get(peerId)
    if (!peerState) {
      peerState = new PeerState({
        wantsEverything: !this.#hasDownloadFilter(peerId),
      })
      this.#remoteStates.set(peerId, peerState)
    }
    return peerState
  }

  /**
   * Handle a peer being added to the core - updates state and adds listeners to
   * emit state updates whenever the peer remote bitfield changes
   *
   * (defined as class field to bind to `this`)
   * @param {HypercorePeer} peer
   */
  #onPeerAdd = (peer) => {
    const peerId = peerIdFromNoise(peer.protomux.stream)

    // Update state to ensure this peer is in the state correctly
    const peerState = this.#getOrCreatePeerState(peerId)

    const originalOnSync = peer.onsync
    const originalOnBitfield = peer.onbitfield
    const originalOnRange = peer.onrange
    peer.onsync = (...args) => {
      const isFirstSync = !peer.remoteSynced
      const result = originalOnSync.apply(peer, args)
      this.#onPeerSync(peer, isFirstSync)
      return result
    }
    peer.onbitfield = (...args) => {
      const result = originalOnBitfield.apply(peer, args)
      this.#onPeerHaves(peer)
      return result
    }
    peer.onrange = (...args) => {
      const result = originalOnRange.apply(peer, args)
      this.#onPeerHaves(peer)
      return result
    }

    if (peer.remoteSynced) {
      this.#onPeerSync(peer, true)
      return
    }
    const timeout = setTimeout(() => {
      this.#syncTimeouts.delete(peer)
      // Hypercore never re-sends a sync lost to a crossed channel close and re-open
      if (!this.#sources.has(peerId)) {
        this.#setSource(peerId, peerState, peer)
        this.#update()
      }
    }, this.#peerSyncTimeoutMs)
    timeout.unref()
    this.#syncTimeouts.set(peer, timeout)
    if (peerState.status === 'stopped') peerState.status = 'starting'
    this.#update()
  }

  /**
   * Handle a peer being removed - keeps it in state, but marks it stopped
   *
   * (defined as class field to bind to `this`)
   * @param {HypercorePeer} peer
   */
  #onPeerRemove = (peer) => {
    const peerId = peerIdFromNoise(peer.protomux.stream)
    this.#stopWaitingForSync(peer)
    const peerState = this.#remoteStates.get(peerId)
    if (!peerState) return
    if (this.#sources.get(peerId) === peer) {
      const others = this.#connections(peerId)
      const nextSource =
        others.find((other) => other.remoteSynced) ||
        others.find((other) => !this.#syncTimeouts.has(other))
      if (nextSource) {
        this.#setSource(peerId, peerState, nextSource)
      } else {
        this.#sources.delete(peerId)
        peerState.length = 0
      }
    }
    this.#updateStatus(peerId)
  }

  /**
   * @param {PeerId} peerId
   * @returns {HypercorePeer[]}
   */
  #connections(peerId) {
    const peers = /** @type {HypercorePeer[]} */ (this.#core?.peers || [])
    return peers.filter(
      (peer) => peerIdFromNoise(peer.protomux.stream) === peerId
    )
  }

  /**
   * @param {HypercorePeer} peer
   */
  #stopWaitingForSync(peer) {
    clearTimeout(this.#syncTimeouts.get(peer))
    this.#syncTimeouts.delete(peer)
  }

  /**
   * @param {PeerId} peerId
   */
  #updateStatus(peerId) {
    const peerState = this.#remoteStates.get(peerId)
    if (!peerState) return
    if (this.#sources.has(peerId)) {
      peerState.status = 'started'
    } else if (
      this.#connections(peerId).some((peer) => this.#syncTimeouts.has(peer))
    ) {
      peerState.status = 'starting'
    } else {
      peerState.status = 'stopped'
    }
    this.#update()
  }

  /**
   * @param {HypercorePeer} peer
   * @param {boolean} isFirstSync
   */
  #onPeerSync(peer, isFirstSync) {
    // Handling the sync message can close the channel (hypercore's closeIfIdle)
    if (!this.#core?.peers.includes(peer)) return
    this.#stopWaitingForSync(peer)
    const peerId = peerIdFromNoise(peer.protomux.stream)
    const peerState = this.#remoteStates.get(peerId)
    if (!peerState) return
    const source = this.#sources.get(peerId)
    if (!isFirstSync && source !== peer) return
    this.#setSource(peerId, peerState, peer)
    this.#update()
  }

  /**
   * @param {HypercorePeer} peer
   */
  #onPeerHaves(peer) {
    const peerId = peerIdFromNoise(peer.protomux.stream)
    if (this.#sources.get(peerId) !== peer) return
    const peerState = this.#remoteStates.get(peerId)
    if (!peerState) return
    peerState.contiguousLength = peer.remoteContiguousLength
    this.#update()
  }

  /**
   * @param {PeerId} peerId
   * @param {PeerState} peerState
   * @param {HypercorePeer} peer
   */
  #setSource(peerId, peerState, peer) {
    this.#sources.set(peerId, peer)
    peerState.status = 'started'
    peerState.setHavesBitfield(peer.remoteBitfield)
    peerState.contiguousLength = peer.remoteContiguousLength
    if (!peer.remoteSynced) {
      peerState.length = peer.remoteContiguousLength
    } else if (peer.remoteFork === this.#core?.fork) {
      peerState.length = peer.remoteLength
    } else {
      peerState.length = 0
    }
  }
}

/**
 * Sync state for a core for a peer. Uses an internal bitfield from Hypercore to
 * track which blocks the peer has. Default is that a peer wants all blocks, but
 * can set ranges of "wants". Setting a want range changes all other blocks to
 * "not wanted"
 *
 * @private
 * Only exported for testing
 */
export class PeerState {
  /** @type {Bitfield} */
  #preHaves = new RemoteBitfield()
  /** @type {HypercoreRemoteBitfield | undefined} */
  #haves
  /**
   * What blocks do we want? If `null`, we want everything.
   * @type {null | Bitfield}
   */
  #wants

  /**
   * This is how many consecutive blocks the peer has
   * This length is excluded from the usual have bitfield
   * @type {number}
   */
  contiguousLength = 0
  /** Length the peer last advertised, which can be ahead of the local core */
  length = 0
  /** @type {PeerNamespaceState['status']} */
  status = 'stopped'

  constructor({ wantsEverything = true } = {}) {
    this.#wants = wantsEverything ? null : new RemoteBitfield()
  }

  get preHavesBitfield() {
    return this.#preHaves
  }
  /**
   * @param {number} start
   * @param {Uint32Array} bitfield
   */
  insertPreHaves(start, bitfield) {
    return this.#preHaves.insert(start, bitfield)
  }
  /**
   * @param {HypercoreRemoteBitfield} bitfield
   */
  setHavesBitfield(bitfield) {
    this.#haves = bitfield
  }

  /**
   * Add a range of blocks that a peer wants. This is not part of the Hypercore
   * protocol, so we need our own extension messages that a peer can use to
   * inform us which blocks they are interested in. For most cores peers always
   * want all blocks, but for blob cores peers may only want preview or
   * thumbnail versions of media
   *
   * @param {number} start
   * @param {number} length
   * @returns {void}
   */
  addWantRange(start, length) {
    this.#wants ??= new RemoteBitfield()
    this.#wants.setRange(start, length, true)
  }
  /**
   * Set whether this peer wants everything or only blocks specified by addWantRange()
   * @param {boolean} wantsEverything
   */
  setWantsEverything(wantsEverything) {
    this.#wants = wantsEverything ? null : new RemoteBitfield()
  }
  /**
   * Returns whether the peer has the block at `index`. If a pre-have bitfield
   * has been passed, this is used if no connected peer bitfield is available.
   * If neither bitfield is available then this defaults to `false`
   * @param {number} index
   */
  have(index) {
    return (
      index < this.contiguousLength ||
      this.#haves?.get(index) ||
      this.#preHaves.get(index)
    )
  }
  /**
   * Return the "haves" for the 32 blocks from `index`, as a 32-bit integer
   *
   * @param {number} index
   * @returns {number} 32-bit number representing whether the peer has or not
   * the 32 blocks from `index`
   */
  haveWord(index) {
    const preHaveWord = getBitfieldWord(this.#preHaves, index)
    let haveWord = preHaveWord
    if (this.#haves) {
      haveWord |= getBitfieldWord(this.#haves, index)
    }
    // Add bits for the contiguous range
    if (index < this.contiguousLength) {
      const contiguousEnd = index + 32
      if (contiguousEnd <= this.contiguousLength) {
        // All 32 bits are within contiguous range
        haveWord |= WANT_FULL
      } else {
        // Partial overlap: only some bits are within contiguous range
        const bitsInsideContiguous = this.contiguousLength - index
        haveWord |= (1 << bitsInsideContiguous) - 1
      }
    }
    return haveWord
  }
  /**
   * Returns whether this peer wants block at `index`. Defaults to `true` for
   * all blocks
   * @param {number} index
   */
  want(index) {
    return this.#wants ? this.#wants.get(index) : index >= this.contiguousLength
  }
  /**
   * Return the "wants" for the 32 blocks from `index`, as a 32-bit integer
   *
   * @param {number} index
   * @returns {number} 32-bit number representing whether the peer wants or not
   * the 32 blocks from `index`
   */
  wantWord(index) {
    // If #wants is null, peer wants everything except what's in contiguous range
    if (this.#wants === null) {
      // Create a mask of bits that are outside the contiguous range
      if (index >= this.contiguousLength) {
        // All 32 bits in this word are outside contiguous range
        return WANT_FULL
      }
      if (index + 32 <= this.contiguousLength) {
        // All 32 bits are within contiguous range, so peer doesn't want them
        return 0
      }
      // Partial overlap: some bits are within contiguous range
      const bitsInsideContiguous = this.contiguousLength - index
      // Mask out the bits that are inside the contiguous range
      return ((1 << bitsInsideContiguous) - 1) ^ WANT_FULL
    }
    // Peer has specific want ranges - get those bits
    const wantWord = getBitfieldWord(this.#wants, index)
    // But still exclude bits within contiguous range
    if (index >= this.contiguousLength) {
      return wantWord
    }
    if (index + 32 <= this.contiguousLength) {
      return 0
    }
    const bitsInsideContiguous = this.contiguousLength - index
    const mask = ((1 << bitsInsideContiguous) - 1) ^ WANT_FULL
    return wantWord & mask
  }
}

/**
 * Derive count for each peer: "want"; "have"; "wanted".
 *
 * @param {InternalState} coreState
 *
 * @private
 * Only exporteed for testing
 */
export function deriveState(coreState) {
  const length = coreState.length || 0
  /** @type {LocalCoreState} */
  const localState = { have: 0, want: 0, wanted: 0 }
  /** @type {Record<PeerId, PeerNamespaceState>} */
  const remoteStates = {}

  /** @type {Map<PeerId, PeerState>} */
  const peers = new Map()
  for (const [peerId, peerState] of coreState.remoteStates.entries()) {
    const psc = coreState.peerSyncControllers.get(peerId)
    const isBlocked = psc?.syncCapability[coreState.namespace] === 'blocked'
    // Currently we do not include blocked peers in sync state - it's unclear
    // how to expose this state in a meaningful way for considering sync
    // completion, because blocked peers do not sync.
    if (isBlocked) continue
    peers.set(peerId, peerState)
    remoteStates[peerId] = {
      have: 0,
      want: 0,
      wanted: 0,
      status: peerState.status,
    }
  }

  for (let i = 0; i < length; i += 32) {
    const truncate = 2 ** Math.min(32, length - i) - 1

    const localHaves = coreState.localState.haveWord(i) & truncate
    const localWants = coreState.localState.wantWord(i) & truncate
    localState.have += bitCount32(localHaves)

    let someoneElseWantsFromMe = 0
    let iWantFromSomeoneElse = 0

    for (const [peerId, peer] of peers.entries()) {
      const peerHaves = peer.haveWord(i) & truncate
      remoteStates[peerId].have += bitCount32(peerHaves)

      const theyWantFromMe = peer.wantWord(i) & ~peerHaves & localHaves
      remoteStates[peerId].want += bitCount32(theyWantFromMe)
      someoneElseWantsFromMe |= theyWantFromMe

      const iWantFromThem = peerHaves & ~localHaves & localWants
      remoteStates[peerId].wanted += bitCount32(iWantFromThem)
      iWantFromSomeoneElse |= iWantFromThem
    }

    localState.wanted += bitCount32(someoneElseWantsFromMe)
    localState.want += bitCount32(iWantFromSomeoneElse)
  }

  return {
    coreLength: length,
    localState,
    remoteStates,
  }
}

/**
 * Apologies for the obscure code. From
 * https://stackoverflow.com/a/109025/903300
 * @param {number} n
 */
export function bitCount32(n) {
  n = n - ((n >> 1) & 0x55555555)
  n = (n & 0x33333333) + ((n >> 2) & 0x33333333)
  return (((n + (n >> 4)) & 0xf0f0f0f) * 0x1010101) >> 24
}

/**
 * Get a 32-bit "chunk" (word) of the bitfield.
 *
 * @param {Bitfield | HypercoreRemoteBitfield} bitfield
 * @param {number} index
 */
function getBitfieldWord(bitfield, index) {
  if (index % 32 !== 0) throw new InvalidBitfieldIndexError()
  const j = index & (BITS_PER_PAGE - 1)
  const i = (index - j) / BITS_PER_PAGE

  const p = bitfield._pages.get(i)

  return p ? p.bitfield[j / 32] : 0
}

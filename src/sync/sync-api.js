import { TypedEmitter } from 'tiny-typed-emitter'
import WebSocket from 'ws'
import { SyncState } from './sync-state.js'
import { PeerSyncController } from './peer-sync-controller.js'
import {
  getDataSyncActivity,
  getPeerSyncActivity,
  isPeerFinished,
  isSynced,
  isSyncedWithPeer,
} from './sync-rules.js'
import { Logger } from '../logger.js'
import {
  DATA_NAMESPACES,
  NAMESPACES,
  PRESYNC_NAMESPACES,
} from '../constants.js'
import { wsCoreReplicator } from '../lib/ws-core-replicator.js'
import { NO_ROLE_ID } from '../roles.js'
import {
  AutoStopTimeoutError,
  ExhaustivenessError,
  SyncTimeoutError,
  NoPeersForInitialSyncError,
  InvalidSyncTimeoutsError,
  PeerDisconnectedError,
} from '../errors.js'
import { peerIdFromNoise } from '../lib/noise-secret-stream-helpers.js'
import { noop } from '../utils.js'
import { defaultMakeWebsocket } from '../lib/server-request.js'

/** @import { CoreOwnership as CoreOwnershipDoc } from '@comapeo/schema' */
/** @import * as http from 'node:http' */
/** @import { CoreOwnership } from '../core-ownership.js' */
/** @import { HypercorePeer, Namespace, ReplicationStream } from '../types.js' */

export const kHandleDiscoveryKey = Symbol('handle discovery key')
export const kSyncState = Symbol('sync state')
export const kSetConnectionsAllowed = Symbol('set connections allowed')
export const kCanClose = Symbol('can close')
export const kHasServerConnections = Symbol('has server connections')
export const kClose = Symbol('close')
export const kTerminateServerConnections = Symbol(
  'terminate server connections'
)
export const kWaitForSyncWithPeer = Symbol('wait for sync with peer')

const DEFAULT_INITIAL_PEER_WAIT_MS = 2000
const DEFAULT_STOP_AFTER_IDLE_MS = 300_000
/** Stop waiting for a peer whose sync has made no progress for this long */
const FINISHING_STALL_TIMEOUT_MS = 30_000

/**
 * @typedef {'initial' | 'full'} SyncType
 */

/**
 * @typedef {'presync' | 'all'} SyncEnabledState
 */

/**
 * @internal
 * @typedef {object} BlobWantRange
 * @property {number} start
 * @property {number} length
 * @property {string} blobCoreId
 * @property {string} peerId
 */

/**
 * @internal
 * @typedef {object} RemoteDeviceNamespaceGroupSyncState
 * @property {boolean} isSyncEnabled do we want to sync this namespace group?
 * @property {number} want number of blocks this device wants from us
 * @property {number} wanted number of blocks we want from this device
 */

/**
 * @internal
 * @typedef {object} RemoteDeviceSyncState state of sync for a remote peer
 * @property {RemoteDeviceNamespaceGroupSyncState} initial state of initial namespaces (auth, config, and blob index)
 * @property {RemoteDeviceNamespaceGroupSyncState} data state of data namespaces (data and blob)
 */

/**
 * @typedef {object} State
 * @property {{ isSyncEnabled: boolean }} initial `isSyncEnabled` is always true, kept for compatibility: initial namespaces (auth, config, and blob index) always sync
 * @property {{ isSyncEnabled: boolean, status: 'stopped' | 'syncing' | 'stopping' }} data state of data namespace syncing (data and blob) for local device. `status` is `'stopping'` after {@link SyncApi.stop} while peers that were mid data transfer finish. `isSyncEnabled` is true unless `status` is `'stopped'`.
 * @property {Record<string, RemoteDeviceSyncState>} remoteDeviceSyncState sync states for remote peers
 */

/**
 * @typedef {object} SyncEvents
 * @property {(syncState: State) => void} sync-state
 */

/**
 * @extends {TypedEmitter<SyncEvents>}
 */
export class SyncApi extends TypedEmitter {
  #coreManager
  #coreOwnership
  #roles
  /** @type {Map<import('protomux'), PeerSyncController>} */
  #peerSyncControllers = new Map()
  /** @type {Map<string, PeerSyncController>} */
  #pscByPeerId = new Map()
  #wantsToSyncData = false
  /**
   * What we are waiting on to finish, each with one timer that fires when it
   * has stalled: peers still syncing data after {@link stop}, server
   * connections to close once the server is finished, and, while connections
   * are not allowed, the connection (protomux) of each peer.
   * @type {Map<PeerSyncController | WebSocket | import('protomux'), { progress: string, isStalled: boolean, stallTimer: ReturnType<typeof setTimeout> }>}
   */
  #finishing = new Map()
  #connectionsAllowed = true
  /** @type {number | false} */
  #stopAfterIdleMs = DEFAULT_STOP_AFTER_IDLE_MS
  #dataSyncActivity = ''
  /** Wall clock, because timers do not run while a phone is suspended */
  #lastActivityAt = 0
  /** @type {undefined | ReturnType<typeof setTimeout>} */
  #idleTimer
  #isClosed = false
  /** @type {Map<import('protomux'), Set<Buffer>>} */
  #pendingDiscoveryKeys = new Map()
  #l
  #getServerWebsocketUrls
  #getReplicationStream
  /** @type {Map<string, { websocket: WebSocket, protomux: import('protomux') }>} */
  #serverConnections = new Map()
  #makeWebsocket

  /**
   * @param {object} opts
   * @param {import('../core-manager/index.js').CoreManager} opts.coreManager
   * @param {CoreOwnership} opts.coreOwnership
   * @param {import('../roles.js').Roles} opts.roles
   * @param {(url: string) => WebSocket} [opts.makeWebsocket]
   * @param {() => Promise<Iterable<string>>} opts.getServerWebsocketUrls
   * @param {() => ReplicationStream} opts.getReplicationStream
   * @param {import('../blob-store/index.js').BlobStore} opts.blobStore
   * @param {number} [opts.throttleMs]
   * @param {Logger} [opts.logger]
   */
  constructor({
    coreManager,
    throttleMs = 200,
    roles,
    makeWebsocket = defaultMakeWebsocket,
    getServerWebsocketUrls,
    getReplicationStream,
    logger,
    coreOwnership,
    blobStore,
  }) {
    super()
    this.#l = Logger.create('syncApi', logger)
    this.#coreManager = coreManager
    this.#coreOwnership = coreOwnership
    this.#roles = roles
    this.#makeWebsocket = makeWebsocket
    this.#getServerWebsocketUrls = getServerWebsocketUrls
    this.#getReplicationStream = getReplicationStream
    this[kSyncState] = new SyncState({
      coreManager,
      throttleMs,
      peerSyncControllers: this.#pscByPeerId,
      blobStore,
      logger,
    })
    this[kSyncState].setMaxListeners(0)
    this[kSyncState].on('state', (namespaceSyncState) => {
      this.#updateState(namespaceSyncState)
    })

    this.#coreManager.creatorCore.on('peer-add', this.#handlePeerAdd)
    this.#coreManager.creatorCore.on('peer-remove', this.#handlePeerDisconnect)

    roles.on('update', this.#handleRoleUpdate)
    coreOwnership.on('update', this.#handleCoreOwnershipUpdate)

    this.#coreOwnership
      .getAll()
      .then((coreOwnerships) =>
        Promise.allSettled(
          coreOwnerships.map(async (coreOwnership) => {
            if (coreOwnership.docId === this.#coreManager.deviceId) return
            await this.#validateRoleAndAddCoresForPeer(coreOwnership)
          })
        )
      )
      .catch(noop)
  }

  /** @type {import('../local-peers.js').LocalPeersEvents['discovery-key']} */
  [kHandleDiscoveryKey](discoveryKey, protomux) {
    const peerSyncController = this.#peerSyncControllers.get(protomux)
    if (peerSyncController) {
      peerSyncController.handleDiscoveryKey(discoveryKey)
      return
    }
    // We will reach here if we are not part of the project, so we can ignore
    // these keys. However it's also possible to reach here when we are part of
    // a project, but the creator core `peer-add` event has not yet fired, so we
    // queue this to be handled in `#handlePeerAdd`
    const peerQueue = this.#pendingDiscoveryKeys.get(protomux) || new Set()
    peerQueue.add(discoveryKey)
    this.#pendingDiscoveryKeys.set(protomux, peerQueue)

    // If we _are_ part of the project, the `peer-add` should happen very soon
    // after we get a discovery-key event, so we cleanup our queue to avoid
    // memory leaks for any discovery keys that have not been handled.
    setTimeout(() => {
      const peerQueue = this.#pendingDiscoveryKeys.get(protomux)
      if (!peerQueue) return
      peerQueue.delete(discoveryKey)
      if (peerQueue.size === 0) {
        this.#pendingDiscoveryKeys.delete(protomux)
      }
    }, 500)
  }

  /**
   * Get the current sync state (initial and full). Also emitted via the 'sync-state' event
   * @returns {State}
   */
  getState() {
    return this.#getState(this[kSyncState].getState())
  }

  /**
   * @param {import('./sync-state.js').State} namespaceSyncState
   * @returns {State}
   */
  #getState(namespaceSyncState) {
    /** @type {State['data']['status']} */
    let status = 'stopped'
    if (this.#isStopping()) status = 'stopping'
    else if (this.#wantsToSyncData) status = 'syncing'
    return {
      initial: { isSyncEnabled: true },
      data: { isSyncEnabled: status !== 'stopped', status },
      remoteDeviceSyncState: getRemoteDevicesSyncState(
        namespaceSyncState,
        this.#peerSyncControllers.values()
      ),
    }
  }

  /**
   * Update which namespaces are synced, and stop data sync if it has been idle.
   */
  #updateState(namespaceSyncState = this[kSyncState].getState()) {
    if (this.#isClosed) return
    this.#updateIdle(namespaceSyncState)

    for (const [protomux, psc] of this.#peerSyncControllers) {
      const isFinishing = this.#updateFinishing(psc, namespaceSyncState)
      psc.setSyncEnabledState(
        this.#wantsToSyncData || isFinishing ? 'all' : 'presync'
      )
      this.#updateClosing(protomux, psc, namespaceSyncState)
    }

    for (const server of this.#serverConnections.values()) {
      this.#updateServer(server, namespaceSyncState)
    }

    this.emit('sync-state', this.#getState(namespaceSyncState))
  }

  /**
   * Record data sync activity, and stop wanting to sync data once there has
   * been none for `stopAfterIdleMs`.
   *
   * @param {import('./sync-state.js').State} namespaceSyncState
   */
  #updateIdle(namespaceSyncState) {
    const now = Date.now()
    const activity = getDataSyncActivity(namespaceSyncState)
    // Last activity in the future means the clock was set back
    if (activity !== this.#dataSyncActivity || this.#lastActivityAt > now) {
      this.#dataSyncActivity = activity
      this.#lastActivityAt = now
    }
    clearTimeout(this.#idleTimer)
    if (!this.#wantsToSyncData || this.#stopAfterIdleMs === false) return
    const remainingMs = this.#lastActivityAt + this.#stopAfterIdleMs - now
    if (remainingMs <= 0) {
      this.#wantsToSyncData = false
    } else {
      this.#idleTimer = setTimeout(() => this.#updateState(), remainingMs)
      this.#idleTimer.unref()
    }
  }

  /**
   * After {@link stop}, a peer that is mid data transfer keeps syncing data
   * until it is finished, it disconnects, or its data want and wanted have not
   * changed for {@link FINISHING_STALL_TIMEOUT_MS}.
   *
   * @param {PeerSyncController} psc
   * @param {import('./sync-state.js').State} namespaceSyncState
   * @returns {boolean} whether the peer keeps syncing data
   */
  #updateFinishing(psc, namespaceSyncState) {
    if (
      this.#wantsToSyncData ||
      !psc.isReplicatingData ||
      isPeerFinished(namespaceSyncState, psc, DATA_NAMESPACES)
    ) {
      this.#setStallTimer(psc, undefined)
      return false
    }
    const progress = getPeerSyncActivity(
      namespaceSyncState,
      psc.peerId,
      DATA_NAMESPACES
    )
    this.#setStallTimer(psc, progress, () => {
      this.#l.log('No data sync progress with %S, stopping', psc.peerId)
      // Closes its data namespaces, so the update releases it
      psc.setSyncEnabledState('presync')
      this.#updateState()
    })
    return true
  }

  /**
   * While connections are not allowed, wait for a peer to finish before
   * {@link kCanClose} lets its connection be closed. Servers are left to
   * {@link #updateServer}.
   *
   * @param {import('protomux')} protomux
   * @param {PeerSyncController} psc
   * @param {import('./sync-state.js').State} namespaceSyncState
   */
  #updateClosing(protomux, psc, namespaceSyncState) {
    const isWaiting =
      !this.#connectionsAllowed &&
      !this.#isFinishedWith(psc, namespaceSyncState) &&
      ![...this.#serverConnections.values()].some(
        (server) => server.protomux === protomux
      )
    this.#setStallTimer(
      protomux,
      isWaiting
        ? getPeerSyncActivity(namespaceSyncState, psc.peerId, NAMESPACES)
        : undefined,
      () => this.#updateState()
    )
  }

  /**
   * Whether nothing is left to sync with a peer in the namespaces we sync
   * with it now. The pre-sync namespaces must be open, so a peer that has only
   * just connected is not finished.
   *
   * @param {PeerSyncController} psc
   * @param {import('./sync-state.js').State} namespaceSyncState
   * @param {object} [opts]
   * @param {boolean} [opts.requireDataOpen] If we sync data with the peer, the
   * data namespaces must be open too
   */
  #isFinishedWith(psc, namespaceSyncState, { requireDataOpen = false } = {}) {
    const syncsData = this.#wantsToSyncData || this.#finishing.has(psc)
    return (
      isPeerFinished(namespaceSyncState, psc, PRESYNC_NAMESPACES, {
        requireOpen: true,
      }) &&
      (!syncsData ||
        isPeerFinished(namespaceSyncState, psc, DATA_NAMESPACES, {
          requireOpen: requireDataOpen,
        }))
    )
  }

  /**
   * A server connection is wanted while data sync is on and connections are
   * allowed. Otherwise it is closed once the server is finished, or cut
   * off when its want and wanted have not changed for
   * {@link FINISHING_STALL_TIMEOUT_MS}.
   *
   * @param {{ websocket: WebSocket, protomux: import('protomux') }} server
   * @param {import('./sync-state.js').State} namespaceSyncState
   */
  #updateServer({ websocket, protomux }, namespaceSyncState) {
    const psc = this.#peerSyncControllers.get(protomux)
    if (this.#wantsToSyncData && this.#connectionsAllowed) {
      this.#setStallTimer(websocket, undefined)
    } else if (
      // A connection with no peer yet has not synced anything
      psc &&
      this.#isFinishedWith(psc, namespaceSyncState, { requireDataOpen: true })
    ) {
      // The stall timer is left running: a dead link never answers the close
      websocket.close()
    } else {
      const progress = psc
        ? getPeerSyncActivity(namespaceSyncState, psc.peerId, NAMESPACES)
        : 'connecting'
      this.#setStallTimer(websocket, progress, () => {
        this.#l.log('No sync progress with server, disconnecting')
        websocket.terminate()
      })
    }
  }

  /**
   * Keep one timer for something we are waiting on, restarted whenever
   * `progress` changes, that calls `onStall` when it has not changed for
   * {@link FINISHING_STALL_TIMEOUT_MS}.
   *
   * @param {PeerSyncController | WebSocket | import('protomux')} key
   * @param {string | undefined} progress `undefined` if we are not waiting
   * @param {() => void} [onStall]
   */
  #setStallTimer(key, progress, onStall = noop) {
    const finishing = this.#finishing.get(key)
    if (finishing?.progress === progress) return
    clearTimeout(finishing?.stallTimer)
    if (progress === undefined) {
      this.#finishing.delete(key)
      return
    }
    const stallTimer = setTimeout(() => {
      waiting.isStalled = true
      onStall()
    }, FINISHING_STALL_TIMEOUT_MS)
    stallTimer.unref()
    const waiting = { progress, isStalled: false, stallTimer }
    this.#finishing.set(key, waiting)
  }

  /** Whether any peer is still syncing data after {@link stop} */
  #isStopping() {
    for (const psc of this.#peerSyncControllers.values()) {
      if (this.#finishing.has(psc)) return true
    }
    return false
  }

  /**
   * Connect to the project's servers for long enough to sync the pre-sync
   * cores with them. A connection closes by itself once the server is
   * finished, or after 30 seconds without progress. If data sync is on, or
   * {@link start} is called while it is open, it stays open until data sync
   * has stopped. Does nothing for a server that is already connected, or
   * after `manager.closeConnections()`. A connection that drops is not
   * connected again until the next call.
   *
   * @returns {void}
   */
  connectServers() {
    this.#getServerWebsocketUrls()
      .then((urls) => {
        if (!this.#connectionsAllowed) return
        for (const url of urls) {
          const existingWebsocket = this.#serverConnections.get(url)?.websocket
          if (
            existingWebsocket &&
            (existingWebsocket.readyState === WebSocket.OPEN ||
              existingWebsocket.readyState === WebSocket.CONNECTING)
          ) {
            continue
          }

          const websocket = this.#makeWebsocket(url)

          /** @param {Error} err */
          const onWebsocketError = (err) => {
            this.#l.log('Ignoring WebSocket error to %s: %o', url, err)
          }
          websocket.on('error', onWebsocketError)

          /**
           * @param {unknown} _req
           * @param {http.IncomingMessage} res
           */
          const onWebsocketUnexpectedResponse = (_req, res) => {
            this.#l.log(
              'Ignoring unexpected %d WebSocket response to %s',
              res.statusCode,
              url
            )
          }
          websocket.on('unexpected-response', onWebsocketUnexpectedResponse)

          const replicationStream = this.#getReplicationStream()
          wsCoreReplicator(websocket, replicationStream).catch(noop)
          const protomux = replicationStream.noiseStream.userData

          this.#serverConnections.set(url, { websocket, protomux })
          websocket.once('close', () => {
            websocket.off('error', onWebsocketError)
            websocket.off('unexpected-response', onWebsocketUnexpectedResponse)
            this.#setStallTimer(websocket, undefined)
            // A new connection may already have replaced this one
            if (this.#serverConnections.get(url)?.websocket === websocket) {
              this.#serverConnections.delete(url)
            }
            this.#updateState()
          })
        }
        // Starts the stall timer of a connection that is not wanted
        this.#updateState()
      })
      .catch(noop)
  }

  /**
   * @deprecated Does nothing. Server connections close by themselves: see
   * {@link connectServers} and {@link stop}.
   * @returns {void}
   */
  disconnectServers() {}

  /**
   * Start syncing data cores, and connect to the project's servers. Data sync
   * stops by itself, as if {@link stop} was called, once there has been no
   * data sync activity for `stopAfterIdleMs`. Activity is this method being
   * called, a peer connecting, our data changing (created here or received),
   * or a peer receiving data. A connected peer that never starts data sync
   * does not keep it on.
   *
   * After `manager.closeConnections()` servers are not connected to until
   * `manager.allowConnections()`, which connects to them if data sync is
   * still on. If a server connection drops, call this again to connect.
   *
   * @param {object} [options]
   * @param {number | false} [options.stopAfterIdleMs] Milliseconds without
   * data sync activity before data sync stops, or `false` to never stop.
   * Defaults to 5 minutes, and is set by every call.
   * @param {null | number} [options.autostopDataSyncAfter] Deprecated: use
   * `stopAfterIdleMs`, with `false` in place of `null`.
   */
  start({ stopAfterIdleMs, autostopDataSyncAfter } = {}) {
    if (stopAfterIdleMs === undefined) {
      stopAfterIdleMs =
        autostopDataSyncAfter === undefined
          ? DEFAULT_STOP_AFTER_IDLE_MS
          : autostopDataSyncAfter ?? false
    }
    assertStopAfterIdleMsIsValid(stopAfterIdleMs)
    this.#stopAfterIdleMs = stopAfterIdleMs
    this.#lastActivityAt = Date.now()
    this.#wantsToSyncData = true
    this.#updateState()
    this.connectServers()
  }

  /**
   * Stop syncing data cores. Peers that are mid data transfer with us finish
   * first, and `getState().data.status` is `'stopping'` until they have. Peers
   * that connect after this get no data.
   *
   * Pre-sync cores will continue syncing. A server is disconnected once it
   * has also finished syncing those, or after 30 seconds without progress.
   */
  stop() {
    this.#wantsToSyncData = false
    this.#updateState()
  }

  /**
   * While connections are not allowed no server is connected to, a server
   * connection is closed once the server is finished, and {@link kCanClose}
   * says when a peer's connection can be closed. Allowing them connects to
   * servers again if data sync is on.
   *
   * @param {boolean} allowed
   */
  [kSetConnectionsAllowed](allowed) {
    this.#connectionsAllowed = allowed
    this.#updateState()
    if (allowed && this.#wantsToSyncData) this.connectServers()
  }

  /**
   * Whether a peer's connection can be closed: connections are not allowed,
   * and nothing is left to sync with the peer or nothing has moved for
   * {@link FINISHING_STALL_TIMEOUT_MS}.
   *
   * @param {import('protomux')} protomux
   */
  [kCanClose](protomux) {
    const waiting = this.#finishing.get(protomux)
    return !this.#connectionsAllowed && (!waiting || waiting.isStalled)
  }

  /** Whether any server connection is open, connecting or closing */
  [kHasServerConnections]() {
    return this.#serverConnections.size > 0
  }

  /** Stop every timer and close server connections, as the project closes */
  [kClose]() {
    this.#isClosed = true
    clearTimeout(this.#idleTimer)
    for (const { stallTimer } of this.#finishing.values()) {
      clearTimeout(stallTimer)
    }
    this.#finishing.clear()
    this[kTerminateServerConnections]()
  }

  /** Close every server connection, without waiting for it to finish */
  [kTerminateServerConnections]() {
    for (const { websocket } of this.#serverConnections.values()) {
      websocket.terminate()
    }
  }

  /**
   * @deprecated Does nothing. Pass `stopAfterIdleMs` to {@link start}.
   * @param {null | number} _autostopDataSyncAfter
   * @returns {void}
   */
  setAutostopDataSyncTimeout(_autostopDataSyncAfter) {}

  /**
   * Wait until nothing is left to sync with the connected peers. Rejects with
   * `PeerDisconnectedError` if all peers disconnect while waiting.
   *
   * @param {SyncType} type
   * @param {object} [options]
   * @param {number} [options.timeoutMs] Timeout in milliseconds for max time
   * to wait between sync state updates before giving up. As long as syncing is
   * happening, this will never timeout, but if more than timeoutMs passes
   * without any sync activity, then this will reject.
   * @param {boolean} [options.errorOnNoPeers] Whether to quickly exit when no
   * remote states for peers are detected.
   * @param {number} [options.initialPeerWaitMs] How long to wait for at least
   * one peer to appear before giving up when `errorOnNoPeers` is true.
   * @returns {Promise<void>}
   */
  async waitForSync(
    type,
    { timeoutMs, errorOnNoPeers = false, initialPeerWaitMs } = {}
  ) {
    if (
      errorOnNoPeers &&
      typeof initialPeerWaitMs === 'number' &&
      typeof timeoutMs === 'number' &&
      initialPeerWaitMs > timeoutMs
    ) {
      throw new InvalidSyncTimeoutsError({ initialPeerWaitMs, timeoutMs })
    }
    const namespaces = type === 'initial' ? PRESYNC_NAMESPACES : NAMESPACES

    return new Promise((resolve, reject) => {
      /** @type {NodeJS.Timeout | null} */
      let timeoutId = null
      /** @type {NodeJS.Timeout | null} */
      let initialPeersTimeoutId = null
      let hasHadPeers = false

      if (errorOnNoPeers) {
        const waitMs = initialPeerWaitMs ?? DEFAULT_INITIAL_PEER_WAIT_MS
        initialPeersTimeoutId = setTimeout(() => {
          this[kSyncState].off('state', onState)
          reject(new NoPeersForInitialSyncError())
        }, waitMs)
      }

      const onTimeout = () => {
        if (initialPeersTimeoutId) clearTimeout(initialPeersTimeoutId)
        this[kSyncState].off('state', onState)
        reject(new SyncTimeoutError())
      }

      /** @param {import('./sync-state.js').State} state */
      const onState = (state) => {
        if (timeoutId) clearTimeout(timeoutId)
        if (initialPeersTimeoutId) {
          if (hasRemoteStates(state)) {
            if (initialPeersTimeoutId) clearTimeout(initialPeersTimeoutId)
            initialPeersTimeoutId = null
          } else {
            return
          }
        }
        // isSynced() is vacuously true with no peers, so losing them all
        // mid-wait must not resolve as synced
        if (this.#peerSyncControllers.size > 0) {
          hasHadPeers = true
        } else if (hasHadPeers) {
          this[kSyncState].off('state', onState)
          reject(new PeerDisconnectedError())
          return
        }
        if (isSynced(state, this.#peerSyncControllers.values(), namespaces)) {
          this[kSyncState].off('state', onState)
          if (initialPeersTimeoutId) clearTimeout(initialPeersTimeoutId)
          resolve()
          return
        }
        if (typeof timeoutMs === 'number') {
          timeoutId = setTimeout(onTimeout, timeoutMs)
        }
      }
      this[kSyncState].on('state', onState)
      onState(this[kSyncState].getState())
    })
  }

  /**
   * Wait until one peer has synced the given namespaces with us. Unlike
   * {@link waitForSync}, this waits for a single peer.
   *
   * @param {string} deviceId
   * @param {ReadonlyArray<Namespace>} namespaces
   * @param {AbortSignal} abortSignal
   * @returns {Promise<void>}
   */
  async [kWaitForSyncWithPeer](deviceId, namespaces, abortSignal) {
    abortSignal.throwIfAborted()

    const isPeerSynced = () =>
      isSyncedWithPeer(
        this[kSyncState].getState(),
        { peerId: deviceId },
        namespaces
      )
    if (isPeerSynced()) return

    return new Promise((resolve, reject) => {
      const check = () => {
        if (isPeerSynced()) {
          cleanup()
          resolve()
        }
      }
      const onAbort = () => {
        cleanup()
        // 'state' events are throttled, so check the live state. Relies on the
        // mapeo/rpc channel closing before hypercore channels delete remote state
        if (isPeerSynced()) {
          resolve()
        } else {
          reject(abortSignal.reason)
        }
      }

      const cleanup = () => {
        this[kSyncState].off('update', check)
        abortSignal.removeEventListener('abort', onAbort)
      }

      // Subscribe to the unthrottled 'update' event rather than the throttled
      // 'state' event. The initial-sync state can be transient: a peer can
      // reach a fully-synced state and then disconnect before the throttled
      // 'state' emission fires, in which case the throttled event would only
      // ever report the post-disconnect (non-synced) state and this wait would
      // incorrectly time out. Re-checking on every real state change avoids
      // missing that window.
      this[kSyncState].on('update', check)
      abortSignal.addEventListener('abort', onAbort)
      check()
    })
  }

  /**
   * Bound to `this`
   *
   * This will be called whenever a peer is successfully added to the creator
   * core, which means that the peer has the project key. The PeerSyncController
   * will then handle validation of role records to ensure that the peer is
   * actually still part of the project.
   *
   * @param {import('../types.js').HypercorePeer} peer
   */
  #handlePeerAdd = (peer) => {
    const { protomux } = peer
    if (this.#peerSyncControllers.has(protomux)) {
      this.#l.log(
        'Unexpected existing peer sync controller for peer %S',
        peerIdFromNoise(protomux.stream)
      )
      return
    }
    const peerSyncController = new PeerSyncController({
      protomux,
      coreManager: this.#coreManager,
      syncState: this[kSyncState],
      roles: this.#roles,
      logger: this.#l,
    })
    this.#peerSyncControllers.set(protomux, peerSyncController)
    this.#pscByPeerId.set(peerSyncController.peerId, peerSyncController)

    // Add peer to all core states (via namespace sync states)
    this[kSyncState].addPeer(peerSyncController.peerId)

    this.#updateState()

    const peerQueue = this.#pendingDiscoveryKeys.get(protomux)
    if (peerQueue) {
      for (const discoveryKey of peerQueue) {
        peerSyncController.handleDiscoveryKey(discoveryKey)
      }
      this.#pendingDiscoveryKeys.delete(protomux)
    }
  }

  /**
   * Bound to `this`
   *
   * Called when a peer is removed from the creator core, e.g. when the
   * connection is terminated.
   *
   * @param {Pick<HypercorePeer, 'protomux' >} peer
   */
  #handlePeerDisconnect = (peer) => {
    const { protomux } = peer
    const peerId = peerIdFromNoise(protomux.stream)
    const psc = this.#peerSyncControllers.get(protomux)
    if (!psc) {
      this.#l.log(
        'Unexpected no existing peer sync controller for peer %S',
        peerId
      )
      return
    }
    psc.dispose()
    this.#setStallTimer(psc, undefined)
    this.#setStallTimer(protomux, undefined)
    this.#peerSyncControllers.delete(protomux)
    this.#pendingDiscoveryKeys.delete(protomux)
    // State is per device, so keep it while another connection to it is open
    /** @type {PeerSyncController | undefined} */
    let survivor
    for (const other of this.#peerSyncControllers.values()) {
      if (other.peerId === peerId) survivor = other
    }
    if (survivor) {
      this.#pscByPeerId.set(peerId, survivor)
    } else {
      this.#pscByPeerId.delete(peerId)
      this[kSyncState].disconnectPeer(peerId)
    }
    this.#updateState()
  }

  /**
   * @param {Set<string>} roleDocIds
   * @returns {Promise<void>}
   */
  #handleRoleUpdate = async (roleDocIds) => {
    /** @type {Promise<CoreOwnershipDoc>[]} */ const coreOwnershipPromises = []
    for (const roleDocId of roleDocIds) {
      // Ignore docs about ourselves
      if (roleDocId === this.#coreManager.deviceId) continue
      coreOwnershipPromises.push(this.#coreOwnership.get(roleDocId))
    }

    const ownershipResults = await Promise.allSettled(coreOwnershipPromises)

    for (const result of ownershipResults) {
      if (result.status === 'rejected') continue
      await this.#validateRoleAndAddCoresForPeer(result.value)
    }
  }

  /**
   * @param {Set<string>} coreOwnershipDocIds
   * @returns {Promise<void>}
   */
  #handleCoreOwnershipUpdate = async (coreOwnershipDocIds) => {
    /** @type {Promise<void>[]} */ const promises = []

    for (const coreOwnershipDocId of coreOwnershipDocIds) {
      // Ignore our own ownership doc - we don't need to add cores for ourselves
      if (coreOwnershipDocId === this.#coreManager.deviceId) continue

      promises.push(
        (async () => {
          try {
            const coreOwnershipDoc = await this.#coreOwnership.get(
              coreOwnershipDocId
            )
            await this.#validateRoleAndAddCoresForPeer(coreOwnershipDoc)
          } catch {
            // Ignore, we'll add these when the role is added
          }
        })()
      )
    }

    await Promise.all(promises)
  }

  /**
   * @param {CoreOwnershipDoc} coreOwnership
   * @returns {Promise<void>}
   */
  async #validateRoleAndAddCoresForPeer(coreOwnership) {
    const peerDeviceId = coreOwnership.docId
    const role = await this.#roles.getRole(peerDeviceId)
    // We only add cores for peers that have been explicitly written into the
    // project. If in the future we allow syncing from blocked peers, we can
    // drop the role check here, and just add cores.
    if (role.roleId === NO_ROLE_ID) return
    for (const ns of NAMESPACES) {
      if (ns === 'auth') continue
      const coreKey = Buffer.from(coreOwnership[`${ns}CoreId`], 'hex')
      this.#coreManager.addCore(coreKey, ns)
    }
    this.#l.log('Added non-auth cores for peer %S', peerDeviceId)
  }
}

/**
 * @param {number | false} ms
 * @returns {void}
 */
function assertStopAfterIdleMsIsValid(ms) {
  if (ms === false) return
  if (!(ms > 0 && ms <= 2 ** 31 - 1 && Number.isSafeInteger(ms))) {
    throw new AutoStopTimeoutError()
  }
}

/**
 * Check if there are any remote states present
 * Use this to see if we're lacking any peers to sync with
 * @param {import('./sync-state.js').State} state
 * @returns
 */
function hasRemoteStates(state) {
  for (const { remoteStates } of Object.values(state)) {
    if (Object.keys(remoteStates).length) return true
  }
  return false
}

/**
 * @param {import('./sync-state.js').State} namespaceSyncState
 * @param {Iterable<PeerSyncController>} peerSyncControllers
 * @returns {State['remoteDeviceSyncState']}
 */
function getRemoteDevicesSyncState(namespaceSyncState, peerSyncControllers) {
  /** @type {State['remoteDeviceSyncState']} */ const result = {}

  for (const psc of peerSyncControllers) {
    const { peerId } = psc

    /** @type {undefined | boolean} */ let isInitialEnabled
    /** @type {undefined | boolean} */ let isDataEnabled

    for (const namespace of NAMESPACES) {
      const isBlocked = psc.syncCapability[namespace] === 'blocked'
      if (isBlocked) continue

      const peerNamespaceState =
        namespaceSyncState[namespace].remoteStates[peerId]
      if (!peerNamespaceState) continue

      /** @type {boolean} */
      let isSyncEnabled
      switch (peerNamespaceState.status) {
        case 'stopped':
        case 'starting':
          isSyncEnabled = false
          break
        case 'started':
          isSyncEnabled = true
          break
        default:
          throw new ExhaustivenessError({ value: peerNamespaceState.status })
      }

      if (!Object.hasOwn(result, peerId)) {
        result[peerId] = {
          initial: { isSyncEnabled: false, want: 0, wanted: 0 },
          data: { isSyncEnabled: false, want: 0, wanted: 0 },
        }
      }

      /** @type {'initial' | 'data'} */ let namespaceGroup
      const isPresyncNamespace = PRESYNC_NAMESPACES.includes(namespace)
      if (isPresyncNamespace) {
        namespaceGroup = 'initial'
        isInitialEnabled = (isInitialEnabled ?? true) && isSyncEnabled
      } else {
        namespaceGroup = 'data'
        isDataEnabled = (isDataEnabled ?? true) && isSyncEnabled
      }

      result[peerId][namespaceGroup].want += peerNamespaceState.want
      result[peerId][namespaceGroup].wanted += peerNamespaceState.wanted
    }

    if (Object.hasOwn(result, peerId)) {
      result[peerId].initial.isSyncEnabled = Boolean(isInitialEnabled)
      result[peerId].data.isSyncEnabled = Boolean(isDataEnabled)
    }
  }

  return result
}

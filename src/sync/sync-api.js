import { TypedEmitter } from 'tiny-typed-emitter'
import WebSocket from 'ws'
import { SyncState } from './sync-state.js'
import { PeerSyncController } from './peer-sync-controller.js'
import { Logger } from '../logger.js'
import {
  DATA_NAMESPACES,
  NAMESPACES,
  PRESYNC_NAMESPACES,
} from '../constants.js'
import { getOwn } from '../lib/get-own.js'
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

/** @import { CoreOwnership as CoreOwnershipDoc } from '@comapeo/schema' */
/** @import * as http from 'node:http' */
/** @import { CoreOwnership } from '../core-ownership.js' */
/** @import { HypercorePeer, Namespace, ReplicationStream } from '../types.js' */

export const kHandleDiscoveryKey = Symbol('handle discovery key')
export const kSyncState = Symbol('sync state')
export const kRequestFullStop = Symbol('background')
export const kRescindFullStopRequest = Symbol('foreground')
export const kWaitForSyncWithPeer = Symbol('wait for sync with peer')

const DEFAULT_INITIAL_PEER_WAIT_MS = 2000
/**
 * After stop() or disconnectServers(), give up on a peer whose sync makes no
 * progress for this long
 */
const FINISHING_IDLE_TIMEOUT_MS = 15_000

/**
 * @typedef {'initial' | 'full'} SyncType
 */

/**
 * @typedef {'none' | 'presync' | 'all'} SyncEnabledState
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
 * @property {{ isSyncEnabled: boolean }} initial state of initial namespace syncing (auth, config, and blob index) for local device
 * @property {{ isSyncEnabled: boolean, isStopping: boolean }} data state of data namespace syncing (data and blob) for local device. After {@link SyncApi.stop} is called, `isStopping` is true while peers that were already syncing data finish, and `isSyncEnabled` stays true until they have.
 * @property {Record<string, RemoteDeviceSyncState>} remoteDeviceSyncState sync states for remote peers
 */

/**
 * @internal
 * @typedef {object} FinishingPeer
 * @property {string} progress data want and wanted when the idle timer was last reset
 * @property {ReturnType<typeof setTimeout>} idleTimer
 * @property {boolean} isIdle
 */

/**
 * @internal
 * @typedef {object} ServerConnection
 * @property {WebSocket} websocket
 * @property {import('protomux')} protomux
 */

/**
 * @internal
 * @typedef {object} DisconnectingServer
 * @property {string | null} progress want and wanted when the idle timer was last reset
 * @property {ReturnType<typeof setTimeout> | null} idleTimer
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
   * Peers that were syncing data when {@link stop} was called and have not
   * finished yet
   * @type {Map<PeerSyncController, FinishingPeer>}
   */
  #finishing = new Map()
  #wantsToConnectToServers = false
  #hasRequestedFullStop = false
  /** @type {SyncEnabledState} */
  #previousSyncEnabledState = 'none'
  /** @type {null | number} */
  #previousDataHave = null
  /** @type {null | number} */
  #autostopDataSyncAfter = null
  /** @type {null | ReturnType<typeof setTimeout>} */
  #autostopDataSyncTimeout = null
  /** @type {Map<import('protomux'), Set<Buffer>>} */
  #pendingDiscoveryKeys = new Map()
  #l
  #getServerWebsocketUrls
  #getReplicationStream
  /** @type {Map<string, ServerConnection>} */
  #serverConnections = new Map()
  /**
   * Server connections that {@link disconnectServers} closes once sync with
   * the server has finished
   * @type {Map<WebSocket, DisconnectingServer>}
   */
  #disconnecting = new Map()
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
    makeWebsocket = (url) => new WebSocket(url),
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
    const remoteDeviceSyncState = getRemoteDevicesSyncState(
      namespaceSyncState,
      this.#peerSyncControllers.values()
    )

    /** @type {boolean} */ let isInitialEnabled
    /** @type {boolean} */ let isDataEnabled
    switch (this.#previousSyncEnabledState) {
      case 'none':
        isInitialEnabled = isDataEnabled = false
        break
      case 'presync':
        isInitialEnabled = true
        isDataEnabled = false
        break
      case 'all':
        isInitialEnabled = isDataEnabled = true
        break
      default:
        throw new ExhaustivenessError({ value: this.#previousSyncEnabledState })
    }
    // Peers still finishing after stop() keep all namespaces enabled
    const isStopping = this.#finishing.size > 0
    return {
      initial: { isSyncEnabled: isInitialEnabled || isStopping },
      data: { isSyncEnabled: isDataEnabled || isStopping, isStopping },
      remoteDeviceSyncState,
    }
  }

  /**
   * Update which namespaces are synced and the autostop timeout.
   *
   * The following table describes the expected behavior based on inputs.
   *
   * | Want to sync data? | Full stop requested? | Synced? | Enabled | Timeout |
   * |--------------------|----------------------|---------|---------|---------|
   * | no                 | no                   | no      | presync | off     |
   * | no                 | no                   | yes     | presync | off     |
   * | no                 | yes                  | no      | presync | off     |
   * | no                 | yes                  | yes     | none    | off     |
   * | yes                | no                   | no      | all     | off     |
   * | yes                | no                   | yes     | all     | on      |
   * | yes                | yes                  | no      | all     | off     |
   * | yes                | yes                  | yes     | none    | off     |
   *
   * Exception: a peer that was syncing data when we stopped wanting to stays
   * at `all` until it has finished (see {@link #updateFinishing}).
   */
  #updateState(namespaceSyncState = this[kSyncState].getState()) {
    const dataHave = DATA_NAMESPACES.reduce(
      (total, namespace) =>
        total + namespaceSyncState[namespace].localState.have,
      0
    )
    const hasReceivedNewData = dataHave !== this.#previousDataHave
    if (hasReceivedNewData) {
      this.#clearAutostopDataSyncTimeoutIfExists()
    }
    this.#previousDataHave = dataHave

    /** @type {SyncEnabledState} */ let syncEnabledState
    if (this.#hasRequestedFullStop) {
      this.#clearAutostopDataSyncTimeoutIfExists()
      if (this.#previousSyncEnabledState === 'none') {
        syncEnabledState = 'none'
      } else if (
        isSynced(
          namespaceSyncState,
          this.#wantsToSyncData ? 'full' : 'initial',
          this.#peerSyncControllers
        )
      ) {
        syncEnabledState = 'none'
      } else if (this.#wantsToSyncData) {
        syncEnabledState = 'all'
      } else {
        syncEnabledState = 'presync'
      }
    } else if (this.#wantsToSyncData) {
      if (
        isSynced(
          namespaceSyncState,
          this.#wantsToSyncData ? 'full' : 'initial',
          this.#peerSyncControllers
        )
      ) {
        if (typeof this.#autostopDataSyncAfter === 'number') {
          this.#autostopDataSyncTimeout ??= setTimeout(() => {
            this.#wantsToSyncData = false
            this.#updateState()
          }, this.#autostopDataSyncAfter)
        }
      } else {
        this.#clearAutostopDataSyncTimeoutIfExists()
      }
      syncEnabledState = 'all'
    } else {
      this.#clearAutostopDataSyncTimeoutIfExists()
      syncEnabledState = 'presync'
    }

    if (syncEnabledState !== this.#previousSyncEnabledState) {
      this.#l.log(`Setting sync enabled state to "${syncEnabledState}"`)
    }
    for (const peerSyncController of this.#peerSyncControllers.values()) {
      const isFinishing = this.#updateFinishing(
        peerSyncController,
        namespaceSyncState
      )
      peerSyncController.setSyncEnabledState(
        isFinishing ? 'all' : syncEnabledState
      )
    }

    this.#previousSyncEnabledState = syncEnabledState
    this.#closeDisconnectingServers(namespaceSyncState)

    this.emit('sync-state', this.#getState(namespaceSyncState))
  }

  /**
   * After {@link stop}, a peer that was already syncing data keeps doing so
   * until it is synced with us in both directions, its data want and wanted
   * have not changed for {@link FINISHING_IDLE_TIMEOUT_MS}, or it disconnects.
   *
   * @param {PeerSyncController} psc
   * @param {import('./sync-state.js').State} namespaceSyncState
   * @returns {boolean} Whether the peer should keep syncing data
   */
  #updateFinishing(psc, namespaceSyncState) {
    const finishing = this.#finishing.get(psc)
    const shouldFinish =
      !this.#wantsToSyncData &&
      psc.isDataSyncEnabled &&
      !finishing?.isIdle &&
      !isSyncedWithPeer(namespaceSyncState, psc, DATA_NAMESPACES)
    if (!shouldFinish) {
      this.#endFinishing(psc)
      return false
    }
    const progress = getSyncProgress(
      namespaceSyncState,
      psc.peerId,
      DATA_NAMESPACES
    )
    if (finishing?.progress === progress) return true
    if (finishing) {
      clearTimeout(finishing.idleTimer)
    } else {
      this.#l.log('Finishing data sync with %S before stopping', psc.peerId)
    }
    const idleTimer = setTimeout(() => {
      const finishing = this.#finishing.get(psc)
      if (!finishing) return
      this.#l.log('No data sync progress with %S, stopping', psc.peerId)
      finishing.isIdle = true
      this.#updateState()
    }, FINISHING_IDLE_TIMEOUT_MS)
    idleTimer.unref()
    this.#finishing.set(psc, { progress, idleTimer, isIdle: false })
    return true
  }

  /** @param {PeerSyncController} psc */
  #endFinishing(psc) {
    const finishing = this.#finishing.get(psc)
    if (!finishing) return
    clearTimeout(finishing.idleTimer)
    this.#finishing.delete(psc)
  }

  /**
   * After {@link disconnectServers}, close each server connection once sync
   * with the server has finished in both directions for every namespace at
   * the peer's sync level, its want and wanted have not changed for
   * {@link FINISHING_IDLE_TIMEOUT_MS}, or it disconnects. The level is what
   * {@link #updateState} has just set, so this does not depend on the peer
   * sync controller having opened those namespaces yet.
   *
   * @param {import('./sync-state.js').State} namespaceSyncState
   */
  #closeDisconnectingServers(namespaceSyncState) {
    for (const { websocket, protomux } of this.#serverConnections.values()) {
      const disconnecting = this.#disconnecting.get(websocket)
      if (!disconnecting) continue
      const psc = this.#peerSyncControllers.get(protomux)
      // No peer yet means nothing has started syncing
      if (!psc || isSyncFinishedWithPeer(namespaceSyncState, psc)) {
        this.#endDisconnecting(websocket)
        websocket.close()
        continue
      }
      const progress = getSyncProgress(
        namespaceSyncState,
        psc.peerId,
        namespacesAtLevel(psc.syncEnabledState)
      )
      if (disconnecting.progress === progress) continue
      if (disconnecting.idleTimer) {
        clearTimeout(disconnecting.idleTimer)
      } else {
        this.#l.log(
          'Finishing sync with server %S before disconnecting',
          psc.peerId
        )
      }
      disconnecting.progress = progress
      disconnecting.idleTimer = setTimeout(() => {
        this.#l.log(
          'No sync progress with server %S, disconnecting',
          psc.peerId
        )
        this.#endDisconnecting(websocket)
        websocket.close()
      }, FINISHING_IDLE_TIMEOUT_MS)
      disconnecting.idleTimer.unref()
    }
  }

  /** @param {WebSocket} websocket */
  #endDisconnecting(websocket) {
    const disconnecting = this.#disconnecting.get(websocket)
    if (!disconnecting) return
    if (disconnecting.idleTimer) clearTimeout(disconnecting.idleTimer)
    this.#disconnecting.delete(websocket)
  }

  /**
   * Connect to servers. Cancels a pending {@link disconnectServers}, keeping
   * any connection that is still open.
   *
   * @returns {void}
   */
  connectServers() {
    this.#wantsToConnectToServers = true
    for (const websocket of this.#disconnecting.keys()) {
      this.#endDisconnecting(websocket)
    }

    this.#getServerWebsocketUrls()
      .then((urls) => {
        const hasDisconnectedSinceWebsocketUrlsRequestFinished =
          !this.#wantsToConnectToServers
        if (hasDisconnectedSinceWebsocketUrlsRequestFinished) return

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
          const protomux = /** @type {import('protomux')} */ (
            replicationStream.noiseStream.userData
          )

          this.#serverConnections.set(url, { websocket, protomux })
          websocket.once('close', () => {
            websocket.off('error', onWebsocketError)
            websocket.off('unexpected-response', onWebsocketUnexpectedResponse)
            this.#endDisconnecting(websocket)
            // A reconnect may already have replaced this socket for the url
            if (this.#serverConnections.get(url)?.websocket === websocket) {
              this.#serverConnections.delete(url)
            }
          })
        }
      })
      .catch(noop)
  }

  /**
   * Disconnect from servers once sync with them has finished. While data sync
   * is enabled that means every namespace, otherwise the presync namespaces
   * (auth, config and blob index). A server that makes no sync progress for
   * 15 seconds is disconnected anyway, and one that has not finished its
   * handshake is disconnected straight away. The server stays in
   * `remoteDeviceSyncState` until it is disconnected. {@link connectServers}
   * cancels this.
   *
   * @returns {void}
   */
  disconnectServers() {
    this.#wantsToConnectToServers = false
    for (const { websocket } of this.#serverConnections.values()) {
      if (!this.#disconnecting.has(websocket)) {
        this.#disconnecting.set(websocket, { progress: null, idleTimer: null })
      }
    }
    this.#closeDisconnectingServers(this[kSyncState].getState())
  }

  /**
   * Start syncing data cores.
   *
   * If the app is backgrounded and sync has already completed, this will do
   * nothing until the app is foregrounded.
   *
   * @param {object} [options]
   * @param {null | number} [options.autostopDataSyncAfter] If no data sync
   * happens after this duration in milliseconds, sync will be automatically
   * stopped as if {@link stop} was called.
   */
  start({ autostopDataSyncAfter } = {}) {
    this.#wantsToSyncData = true
    if (autostopDataSyncAfter === undefined) {
      this.#updateState()
    } else {
      this.setAutostopDataSyncTimeout(autostopDataSyncAfter)
    }
  }

  /**
   * Stop syncing data cores with new peers. Peers that are already syncing
   * data with us finish first (see {@link State} `data.isStopping`).
   *
   * Pre-sync cores will continue syncing unless the app is backgrounded.
   */
  stop() {
    this.#wantsToSyncData = false
    this.#updateState()
  }

  /**
   * Request a graceful stop to all sync.
   */
  [kRequestFullStop]() {
    this.#hasRequestedFullStop = true
    this.#updateState()
  }

  /**
   * Rescind any requests for a full stop.
   */
  [kRescindFullStopRequest]() {
    this.#hasRequestedFullStop = false
    this.#updateState()
  }

  /**
   * @param {null | number} autostopDataSyncAfter
   * @returns {void}
   */
  setAutostopDataSyncTimeout(autostopDataSyncAfter) {
    assertAutostopDataSyncAfterIsValid(autostopDataSyncAfter)
    this.#clearAutostopDataSyncTimeoutIfExists()
    this.#autostopDataSyncAfter = autostopDataSyncAfter
    this.#updateState()
  }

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
        if (isSynced(state, type, this.#peerSyncControllers)) {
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

    const isSynced = () =>
      isSyncedWithPeer(this[kSyncState].getState(), deviceId, namespaces)
    if (isSynced()) return

    return new Promise((resolve, reject) => {
      const check = () => {
        if (isSynced()) {
          cleanup()
          resolve()
        }
      }
      const onAbort = () => {
        cleanup()
        // 'state' events are throttled, so check the live state. Relies on the
        // mapeo/rpc channel closing before hypercore channels delete remote state
        if (isSynced()) {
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

  #clearAutostopDataSyncTimeoutIfExists() {
    if (this.#autostopDataSyncTimeout) {
      clearTimeout(this.#autostopDataSyncTimeout)
      this.#autostopDataSyncTimeout = null
    }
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
    this.#endFinishing(psc)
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
 * @param {null | number} ms
 * @returns {void}
 */
function assertAutostopDataSyncAfterIsValid(ms) {
  if (ms === null) return
  if (!(ms > 0 && ms <= 2 ** 31 - 1 && Number.isSafeInteger(ms))) {
    throw new AutoStopTimeoutError()
  }
}

/**
 * Is the sync state "synced", e.g. is there nothing left to sync
 *
 * @param {import('./sync-state.js').State} state
 * @param {SyncType} type
 * @param {Map<import('protomux'), PeerSyncController>} peerSyncControllers
 */
function isSynced(state, type, peerSyncControllers) {
  const namespaces = type === 'initial' ? PRESYNC_NAMESPACES : NAMESPACES
  for (const ns of namespaces) {
    if (state[ns].dataToSync) return false
    for (const psc of peerSyncControllers.values()) {
      const { peerId } = psc
      if (psc.syncCapability[ns] === 'blocked') continue
      if (!(peerId in state[ns].remoteStates)) return false
      if (state[ns].remoteStates[peerId].status === 'starting') return false
    }
  }
  return true
}

/**
 * Is sync with this peer finished in both directions for these namespaces? A
 * namespace the peer is not replicating with us ('stopped') counts as
 * finished: nothing can move on it either way.
 *
 * @param {import('./sync-state.js').State} state
 * @param {PeerSyncController} psc
 * @param {ReadonlyArray<import('../types.js').Namespace>} namespaces
 */
function isSyncedWithPeer(state, psc, namespaces) {
  for (const ns of namespaces) {
    if (psc.syncCapability[ns] === 'blocked') continue
    const remoteState = getOwn(state[ns].remoteStates, psc.peerId)
    if (!remoteState) continue
    switch (remoteState.status) {
      case 'starting':
        return false
      case 'started':
        if (remoteState.want || remoteState.wanted) return false
        break
      case 'stopped':
        break
      default:
        throw new ExhaustivenessError({ value: remoteState.status })
    }
  }
  return true
}

/**
 * Is sync with this peer finished for every namespace it should be
 * replicating at its sync level? Unlike {@link isSyncedWithPeer}, a namespace
 * that is not open yet ('stopped') is not finished: the peer has been set to
 * a level that includes it, so it is still opening.
 *
 * @param {import('./sync-state.js').State} state
 * @param {PeerSyncController} psc
 */
function isSyncFinishedWithPeer(state, psc) {
  for (const ns of namespacesAtLevel(psc.syncEnabledState)) {
    if (psc.syncCapability[ns] === 'blocked') continue
    const remoteState = getOwn(state[ns].remoteStates, psc.peerId)
    if (!remoteState) return false
    if (remoteState.status !== 'started') return false
    if (remoteState.want || remoteState.wanted) return false
  }
  return true
}

/**
 * @param {SyncEnabledState} level
 * @returns {ReadonlyArray<import('../types.js').Namespace>}
 */
function namespacesAtLevel(level) {
  switch (level) {
    case 'none':
      return []
    case 'presync':
      return PRESYNC_NAMESPACES
    case 'all':
      return NAMESPACES
    default:
      throw new ExhaustivenessError({ value: level })
  }
}

/**
 * @param {import('./sync-state.js').State} state
 * @param {string} peerId
 * @param {ReadonlyArray<import('../types.js').Namespace>} namespaces
 * @returns {string} Changes whenever the peer's want or wanted changes
 */
function getSyncProgress(state, peerId, namespaces) {
  return namespaces
    .map((ns) => {
      const remoteState = getOwn(state[ns].remoteStates, peerId)
      return remoteState ? `${remoteState.want}/${remoteState.wanted}` : ''
    })
    .join(',')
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
 * @param {import('./sync-state.js').State} state
 * @param {string} peerId
 * @param {ReadonlyArray<Namespace>} namespaces
 */
function isSyncedWithPeer(state, peerId, namespaces) {
  for (const ns of namespaces) {
    const remoteDeviceSyncState = getOwn(state[ns].remoteStates, peerId)
    if (!remoteDeviceSyncState) return false

    switch (remoteDeviceSyncState.status) {
      case 'starting':
        return false
      case 'started':
      case 'stopped': {
        const { want, wanted } = remoteDeviceSyncState
        if (want || wanted) return false
        break
      }
      default:
        throw new ExhaustivenessError({ value: remoteDeviceSyncState.status })
    }
  }
  return true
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

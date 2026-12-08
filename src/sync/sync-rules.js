import { NAMESPACES, PRESYNC_NAMESPACES } from '../constants.js'
import { ExhaustivenessError } from '../errors.js'
import { getOwn } from '../lib/get-own.js'

/** @import { Namespace } from '../types.js' */
/** @import { PeerSyncController } from './peer-sync-controller.js' */
/** @import { SyncType } from './sync-api.js' */
/** @import { State } from './sync-state.js' */

/**
 * Is the sync state "synced", e.g. is there nothing left to sync
 *
 * @param {State} state
 * @param {SyncType} type
 * @param {{ values(): Iterable<Pick<PeerSyncController, 'peerId' | 'syncCapability'>> }} peerSyncControllers
 */
export function isSynced(state, type, peerSyncControllers) {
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
 * @param {State} state
 * @param {string} peerId
 * @param {ReadonlyArray<Namespace>} namespaces
 */
export function isSyncedWithPeer(state, peerId, namespaces) {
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

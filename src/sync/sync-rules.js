import { NAMESPACES, PRESYNC_NAMESPACES } from '../constants.js'
import { ExhaustivenessError } from '../errors.js'
import { getOwn } from '../lib/get-own.js'

/** @import { Namespace } from '../types.js' */
/** @import { PeerSyncController } from './peer-sync-controller.js' */
/** @import { SyncEnabledState, SyncType } from './sync-api.js' */
/** @import { State } from './sync-state.js' */

/**
 * Decide which namespaces to sync.
 *
 * | Want to sync data? | Full stop requested? | Synced? | Enabled |
 * |--------------------|----------------------|---------|---------|
 * | no                 | no                   | no      | presync |
 * | no                 | no                   | yes     | presync |
 * | no                 | yes                  | no      | presync |
 * | no                 | yes                  | yes     | none    |
 * | yes                | no                   | no      | all     |
 * | yes                | no                   | yes     | all     |
 * | yes                | yes                  | no      | all     |
 * | yes                | yes                  | yes     | none    |
 *
 * The table holds while the previous state is not "none". Under a full stop
 * "none" is kept whatever is left to sync, so new peers or data don't undo it.
 *
 * @param {object} opts
 * @param {boolean} opts.wantsToSyncData
 * @param {boolean} opts.hasRequestedFullStop
 * @param {boolean} opts.synced {@link isSynced} for the namespaces we want to sync
 * @param {SyncEnabledState} opts.previousSyncEnabledState
 * @returns {SyncEnabledState}
 */
export function getSyncEnabledState({
  wantsToSyncData,
  hasRequestedFullStop,
  synced,
  previousSyncEnabledState,
}) {
  if (hasRequestedFullStop && (synced || previousSyncEnabledState === 'none')) {
    return 'none'
  }
  return wantsToSyncData ? 'all' : 'presync'
}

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

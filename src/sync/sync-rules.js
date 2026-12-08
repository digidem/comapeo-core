import { DATA_NAMESPACES } from '../constants.js'
import { ExhaustivenessError } from '../errors.js'
import { getOwn } from '../lib/get-own.js'

/** @import { Namespace } from '../types.js' */
/** @import { PeerSyncController } from './peer-sync-controller.js' */
/** @import { SyncEnabledState } from './sync-api.js' */
/** @import { State } from './sync-state.js' */

/**
 * The sync level for the project as a whole.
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
 * Once a full stop has reached "none" it stays there until the full stop is
 * rescinded, so new peers or data don't restart sync.
 *
 * SyncApi can hold a single peer above this level while it finishes after
 * stop().
 *
 * Temporary: goes when closeConnections() replaces the full stop (#1421).
 *
 * @param {object} opts
 * @param {boolean} opts.wantsToSyncData
 * @param {boolean} opts.hasRequestedFullStop
 * @param {boolean} opts.synced `isSynced()` for all namespaces if `wantsToSyncData`, else the presync ones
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
 * Nothing left to sync with the connected peers: no local dataToSync, and
 * every peer has a remote state past "starting" in each namespace it is not
 * blocked in. Ignores want/wanted. Used by waitForSync and
 * {@link getSyncEnabledState}.
 *
 * @param {State} state
 * @param {Iterable<Pick<PeerSyncController, 'peerId' | 'syncCapability'>>} peers
 * @param {ReadonlyArray<Namespace>} namespaces
 */
export function isSynced(state, peers, namespaces) {
  for (const ns of namespaces) {
    if (state[ns].dataToSync) return false
  }
  for (const { peerId, syncCapability } of peers) {
    for (const ns of namespaces) {
      if (syncCapability[ns] === 'blocked') continue
      if (!(peerId in state[ns].remoteStates)) return false
      if (state[ns].remoteStates[peerId].status === 'starting') return false
    }
  }
  return true
}

/**
 * One peer has a remote state in every given namespace with nothing wanted
 * either way. Ignores dataToSync and capability. Used by kWaitForSyncWithPeer.
 *
 * @param {State} state
 * @param {Pick<PeerSyncController, 'peerId'>} peer
 * @param {ReadonlyArray<Namespace>} namespaces
 */
export function isSyncedWithPeer(state, { peerId }, namespaces) {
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
 * Is it safe to stop syncing these namespaces with this peer? True when
 * nothing can still move between us: each namespace is either not replicating
 * with the peer, or is replicating with nothing wanted either way.
 *
 * {@link isSyncedWithPeer} asks a different question: does each side have
 * everything? They differ for a namespace that is not replicating (the peer
 * has not started it, or we have no state for it). This ignores what is still
 * wanted there, because it cannot be sent. isSyncedWithPeer does not.
 *
 * Namespaces the peer is blocked in are skipped.
 *
 * With `requireOpen`, a namespace that is not replicating with the peer is
 * not finished. Used before closing a server connection, which must not be
 * closed in the time before its namespaces have opened.
 *
 * @param {State} state
 * @param {Pick<PeerSyncController, 'peerId' | 'syncCapability'>} peer
 * @param {ReadonlyArray<Namespace>} namespaces
 * @param {object} [opts]
 * @param {boolean} [opts.requireOpen]
 */
export function isPeerFinished(
  state,
  { peerId, syncCapability },
  namespaces,
  { requireOpen = false } = {}
) {
  for (const ns of namespaces) {
    if (syncCapability[ns] === 'blocked') continue
    const remoteState = getOwn(state[ns].remoteStates, peerId)
    if (!remoteState || remoteState.status === 'stopped') {
      if (requireOpen) return false
      continue
    }
    if (remoteState.status === 'starting') return false
    if (remoteState.want || remoteState.wanted) return false
  }
  return true
}

/**
 * Changes whenever our data changes (created or received), a peer receives
 * data, or a peer connects or disconnects. Data sync stops after this has not
 * changed for `stopAfterIdleMs`. Leaves out what we want from a peer, so a
 * peer that gains data but never sends it does not count.
 *
 * @param {State} state
 * @returns {string}
 */
export function getDataSyncActivity(state) {
  let activity = ''
  for (const ns of DATA_NAMESPACES) {
    const { localState, remoteStates } = state[ns]
    activity += `${ns}:${localState.have} `
    for (const peerId in remoteStates) {
      activity += `${peerId}:${remoteStates[peerId].want} `
    }
  }
  return activity
}

/**
 * Changes whenever data moves between us and one peer in the given
 * namespaces, in either direction. Used to tell whether a peer or server we
 * are waiting on to finish has stalled.
 *
 * @param {State} state
 * @param {string} peerId
 * @param {ReadonlyArray<Namespace>} namespaces
 * @returns {string}
 */
export function getPeerSyncActivity(state, peerId, namespaces) {
  let activity = ''
  for (const ns of namespaces) {
    const remoteState = getOwn(state[ns].remoteStates, peerId)
    if (!remoteState) continue
    // `have` only goes up, so a block sent while another becomes wanted still
    // shows as activity
    const { have, want, wanted } = remoteState
    activity += `${ns}:${have}/${want}/${wanted} `
  }
  return activity
}

# Sync and peer connections

A peer connection is a Noise-encrypted stream (`@hyperswarm/secret-stream`) with a Protomux multiplexer on it; everything else is a channel on that multiplexer. The mental model:

- A connection becomes a sync peer for a project when both ends open a hypercore channel for the project's **creator core** (the `auth` core whose key is the project key). `SyncApi` (`project.$sync`) then creates one `PeerSyncController` (**PSC**) for that connection.
- The PSC opens and closes hypercore channels one **namespace** at a time (`auth`, `config`, `blobIndex`, `data`, `blob`; see [architecture.md](architecture.md)). Two inputs decide: a project-wide enabled state (`none`, `presync`, `all`) and the remote device's role.
- A channel exists only while both ends have opened it, so a namespace replicates only when both devices have it enabled.
- Sync state (`have`, `want`, `wanted`) is derived from bitfields per core and summed per namespace. `have` counts every block a device holds; `want` and `wanted` count only blocks that a peer currently in the state has or wants.
- The peer ID used by `LocalPeers` and everything in `src/sync/` is `peerIdFromNoise(protomux.stream)` (`src/lib/noise-secret-stream-helpers.js`): the hex of `authenticatedPublicKey` when the stream has one, otherwise of the Noise `remotePublicKey`. It equals the device ID.

## Transports

|                             | Local TCP                                      | Hyperswarm                                                              | WebSocket to a server                               |
| --------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------- |
| Entry point                 | `LocalDiscovery`, `manager.connectLocalPeer()` | `RemoteDiscovery`                                                       | `$sync.connectServers()`, `$member.addServerPeer()` |
| Noise keypair               | device identity                                | derived swarm identity                                                  | device identity                                     |
| Device ID comes from        | Noise `remotePublicKey`                        | signed `IdentityProof` on the `comapeo/auth` channel                    | Noise `remotePublicKey`                             |
| Channels                    | `mapeo/rpc`, hypercore                         | `comapeo/auth`, `comapeo/invite`; `mapeo/rpc` and hypercore after ready | hypercore                                           |
| Projects that replicate     | every open project                             | every open project, after ready                                         | one project                                         |
| Shown by `listLocalPeers()` | yes                                            | after ready                                                             | no                                                  |

**Local TCP** (`src/discovery/local-discovery.js`)

- Finding devices on the local network is not done in this repository; there is no mDNS or DNS-SD code or dependency. `manager.startLocalPeerDiscoveryServer()` starts a TCP server and returns `{ name, port }`, and `manager.connectLocalPeer({ address, port, name })` dials an address it is given. Nothing here advertises the server or browses for other devices (the JSDoc on `LocalDiscovery.stop` still mentions multicast). `name` is 8 random bytes in hex, fixed per `LocalDiscovery` instance; it is not the device ID.
- The server listens on IPv4 only (`0.0.0.0`), and `#handleTcpConnection` destroys a socket in either direction whose remote address is not private (`isPrivate` from `bogon`).
- `#handleNoiseStreamConnection` keeps one connection per remote public key. If two connections run in the same direction the existing one stays; if the two devices dialled each other, both ends compare the two public keys and keep the same connection, the one dialled by the device with the smaller key. The other is destroyed with `Error(ERR_DUPLICATE)`.
- `connectPeer` returns early when `name` is its own. Its "already connected" check looks `name` up in a map keyed by public ID, so it does not match and a repeat call for a connected peer dials again. One of the two connections is then destroyed as a duplicate: the new one, unless the other device dialled the existing one and this device has the smaller public key, in which case the new connection replaces the existing one.
- A connection whose handshake completes while this instance's server is not listening is destroyed, including an outbound one from `connectPeer`. `stop()` without `force` resolves only once every inbound connection has closed, and leaves outbound ones open; `stop({ force: true })` destroys both kinds.

**Hyperswarm** (`src/discovery/remote-discovery.js`)

- The swarm keypair comes from `keyManager.deriveSwarmIdentity()` (`MapeoManager` `#swarmIdentity`), so the Noise key is not a device ID. Before `connection` is emitted, both sides exchange `Hello` and a signed `IdentityProof` on the `comapeo/auth` channel (`proto/auth.proto`), and the verified key is stored as `authenticatedPublicKey`.
- `MapeoManager` passes these connections to `InviteLinkRPC.handleConnection`, not to `LocalPeers`. They reach `LocalPeers` when `InviteLinkRPC.markReady(deviceId)` is called, which `InviteLinkJoiner` and `MemberApi.acceptInviteLinkRequest` do.
- In `src/`, two things start the swarm: the invite-link store (`InviteLinksApi`), through the `setShouldListenOverInternet` callback `MapeoManager` gives it, calls `start()` when it holds an invite link (on open and on each create) and `stop()` when the last one is removed, and `connectPeer()`, which only `InviteLinkJoiner` calls, starts it itself. `connectPeer(publicKey)` takes a swarm public key; `disconnectPeer(publicKey)` matches either the swarm key or the device ID. See [roles-and-invites.md](roles-and-invites.md).

**WebSocket** (`src/lib/ws-core-replicator.js`)

- `MapeoProject[kProjectReplicate](true)` makes a new Noise stream with the device identity keypair, and `wsCoreReplicator` pipes it through the websocket. `replicateProject()` in `src/index.js` is the same function, exported for the other end. `LocalPeers` is not involved: there is no `mapeo/rpc` channel, so no invites or device info, the server is not in `listLocalPeers()`, and only this project replicates.

## LocalPeers and the `mapeo/rpc` channel

`MapeoManager.#replicate` passes a connection to `LocalPeers.connect` (`src/local-peers.js`), which reuses the Protomux stored on `noiseStream.userData` or creates one, and opens the `mapeo/rpc` channel.

- A peer is `connected`, and `peer-add` fires, when the `mapeo/rpc` channel has opened on both sides. "Local peer" means "has this channel", which includes Hyperswarm connections that were marked ready.
- `LocalPeers.peers`, `manager.listLocalPeers()` and the `local-peers` event give one entry per device, including disconnected devices, which are kept for the life of the process. While a device has more than one connection and one of them is still connecting, `chooseDevicePeer` leaves the device out; with several connected it picks the oldest.
- Message bodies are the protobuf types in `proto/rpc.proto`, and the Protomux message type is the number in `MESSAGE_TYPES`, so those numbers are wire format. `Invite`, `InviteCancel`, `InviteResponse` and `ProjectJoinDetails` have acks, used only with a remote that listed the `ack` feature in its `DeviceInfo` message: the sender waits for the ack only then, and the receiver sends one only then. The wait has no timeout: it ends on the ack or on disconnect (`RPCDisconnectBeforeAckError`). The receiver emits the event after the ack send resolves, and not at all if that send fails. A message that fails validation emits `failed-to-handle-message` and is not acked.
- `MapeoManager.#replicate` sends `DeviceInfo` (name, device type, features) when the stream opens, unless the device has no saved name. `setDeviceInfo` sends it again to connected peers, unless the new `deviceType` is `selfHostedServer`. `supportsAck()` and `supportsMapShare()` are false for a peer until its `DeviceInfo` arrives.

## From connection to project sync

1. Each open `MapeoProject` calls `creatorCore.replicate(peer.protomux)` for every connected local peer, at construction and on each `LocalPeers` `peer-add`, whether or not the peer is a member. A project that is not open replicates nothing (see [manager-and-projects.md](manager-and-projects.md)).
2. Once both ends have opened the creator-core channel, which needs both to hold the project key, hypercore emits `peer-add` on the creator core. `SyncApi.#handlePeerAdd` creates the PSC and adds the peer to sync state; `CoreManager` sends the `mapeo/project` (the `auth` core keys it knows) and `mapeo/have` (pre-haves, below) extension messages; `BlobStore` sends `mapeo/download-intent`.
3. Creator-core `peer-remove` disposes the PSC and deletes the peer from sync state, so its haves and wants stop counting at once.

- The PSC does not unreplicate the creator core in any enabled state or for any capability, so extension messages keep arriving while every namespace is off.
- Core keys arrive two ways here. `auth` core keys come from any peer's `mapeo/project` message. A device's other four cores are added by `SyncApi.#validateRoleAndAddCoresForPeer` from that device's `coreOwnership` doc, unless `Roles.getRole` returns `NO_ROLE` for it. That runs for every known ownership doc at construction and on `update` events from `Roles` and `CoreOwnership`. [cores-and-storage.md](cores-and-storage.md) covers a third route for `blob` cores.
- `LocalPeers` emits `discovery-key` when the remote opens a hypercore channel that this side has not opened on that connection. `SyncApi[kHandleDiscoveryKey]` holds it for up to 500 ms if there is no PSC yet. `PeerSyncController.handleDiscoveryKey` replicates the core if it is known and its namespace is enabled, and otherwise logs.
- PSCs are keyed by connection (Protomux), while `#pscByPeerId` and all sync state are keyed by device ID. When one device has two connections replicating a project (reproducible with local TCP plus a `kProjectReplicate` stream) and one closes, the device's sync state is deleted although the other connection is still open. `waitForSync` then stays pending at least until that device has state again in every namespace of the group; state comes back per core, on a pre-have message or a hypercore `peer-add`.

## Initial and data sync

`PRESYNC_NAMESPACES` (`auth`, `config`, `blobIndex`) are "initial" in the public API. `DATA_NAMESPACES` are `data` and `blob`. `SyncApi.#updateState` computes one enabled state per project and gives it to every PSC:

| State     | Namespaces enabled | When                                                    |
| --------- | ------------------ | ------------------------------------------------------- |
| `presync` | initial            | the default                                             |
| `all`     | initial and data   | after `$sync.start()`, until `stop()` or autostop       |
| `none`    | none               | after `manager.onBackgrounded()`, once sync is complete |

The JSDoc table on `#updateState` lists all eight input combinations. What it does not show:

- No `$sync` method turns initial sync off; backgrounding is the only route to `none`. The `'full'` that `waitForSync` accepts means all five namespaces, not the two data ones.
- `#updateState` runs on each throttled `state` event from `SyncState`, on peer add and remove, and from `start`, `stop`, `setAutostopDataSyncTimeout`, the autostop timer, `onBackgrounded` and `onForegrounded`. It emits `sync-state` every time, including when nothing changed.

**Autostop**

- `start({ autostopDataSyncAfter })` and `setAutostopDataSyncTimeout()` accept `null` (off) or an integer from 1 to 2^31 - 1, and otherwise throw `AutoStopTimeoutError`. The value persists across `stop()` and `start()`; `start()` without the option keeps it.
- The timer runs only while data sync is wanted, no full stop is requested and `isSynced` holds for `'full'`. It is cleared whenever sync is not complete, and restarted whenever the local `have` count of the data namespaces changes. When it fires the effect is the same as `stop()`. It therefore does not count down while a connected peer still has blocks to exchange, including a peer that has not started data sync.
- `start()` sets its "want data" flag before the option is validated, so after an invalid option throws, data sync turns on at the next state update.

**Backgrounding**

- `manager.onBackgrounded()` calls `$sync[kRequestFullStop]()` on each project open at that moment, and `onForegrounded()` calls `$sync[kRescindFullStopRequest]()`. While a full stop is requested, the state is still `all` or `presync` (following `start()` and `stop()`) until `isSynced` is true (for `'full'` if data sync is wanted, otherwise `'initial'`), and then becomes `none`. Once `none` it stays `none` until foregrounding, even when a peer has new data. A `start()` made in that time takes effect on foregrounding.
- In `none` the connection, the `mapeo/rpc` channel and the creator-core channel stay open, so the peer stays `connected` in `listLocalPeers()` and pre-haves still update sync state.

## Sync capability by role

Each PSC holds a capability per namespace: `allowed`, `blocked` or `unknown`. All five start as `unknown`.

- The value is `Roles.getRole(peerId).sync`; see `ROLES` in `src/roles.js`. Creator, coordinator and member allow all five. `NO_ROLE` (a `coreOwnership` doc but no role doc, and not the creator) and left allow `auth` only. Blocked allows none. `getRole` throws for a device with neither doc, and the PSC then sets all five to `unknown`.
- It is read at two points. `#handleStateChange` reads it, replacing all five, when `auth` goes from not synced to synced with this peer: the first time, and afterwards only if the local `auth` `have` count has changed since the last read. `#handleRolesUpdate` reads it when a role doc for this peer is indexed; that path keeps the previous `auth` capability and replaces the other four (the JSDoc on `#refreshSyncCapability` gives the reason).

`#updateEnabledNamespaces` combines capability and enabled state:

| Capability                   | `none` | `presync`   | `all`                                                          |
| ---------------------------- | ------ | ----------- | -------------------------------------------------------------- |
| `blocked`                    | off    | off         | off                                                            |
| `unknown`                    | off    | `auth` only | `auth` only                                                    |
| `allowed`, initial namespace | off    | on          | on                                                             |
| `allowed`, data namespace    | off    | off         | on once all three initial namespaces are synced with this peer |

- "Synced with this peer" (`getSyncStatus`) means the peer's status for the namespace is `started` and the local `want` for the namespace, which counts blocks from any peer, is 0. What the peer still wants from us is not considered. A data namespace that is on stays on if an initial namespace later stops being synced; a change of state or capability turns it off.
- Enabling a namespace calls `core.replicate(protomux)` for each of its cores and for cores added later (`add-core`). Disabling calls `unreplicate` (`src/lib/hypercore-helpers.js`).
- On a new connection the order is: creator core; `auth` with capability unknown; the role is read once `auth` is synced; `config` and `blobIndex` if allowed; `data` and `blob` if the state is `all` and the initial namespaces are synced.

## Sync state: `have`, `want`, `wanted`

`SyncState` (one per project, at `project.$sync[kSyncState]`) holds a `NamespaceSyncState` per namespace, which holds a `CoreSyncState` per core, keyed by discovery key. Each `CoreSyncState` has a `PeerState` for the local device and one per remote peer. `deriveState` (`src/sync/core-sync-state.js`) counts blocks per core:

|          | On the local entry                                    | On a remote peer's entry                                         |
| -------- | ----------------------------------------------------- | ---------------------------------------------------------------- |
| `have`   | blocks we have                                        | blocks the peer has                                              |
| `want`   | blocks we want and lack that at least one peer has    | blocks the peer wants and lacks that we have (they want from us) |
| `wanted` | blocks we have that at least one peer wants and lacks | blocks we want and lack that the peer has (we want from them)    |

- Each entry is named from its owner's point of view, so on a remote entry `want` is theirs and `wanted` is ours. The local `want` and `wanted` count unique blocks across peers; they are not sums of the remote entries. A block we lack that no peer in the state has is counted nowhere, so local `want` means "missing and available from a connected peer".
- **Pre-haves** are bitfields received in `mapeo/have` messages on the creator core. `CoreManager` sends them for every core when the creator-core channel opens, and for a writer core 1 s (debounced) after an append or clear. They give state for cores that are not replicating with that peer and for cores not yet known locally (a `CoreSyncState` can exist before its core). A peer's haves are its pre-haves ORed with its live bitfield, and the core length used is the larger of the local length and the highest pre-have.
- A device wants everything unless it has a download filter (our own, or one a peer sent as a download intent), which narrows its wants in the `blob` namespace only (see [blobs-and-http.md](blobs-and-http.md)).
- A peer with no known haves counts as wanting every block we have, so in a namespace where we have blocks `dataToSync` is true from the moment a peer is added until its haves arrive. A peer whose capability for the namespace is `blocked` is left out of `deriveState`; peers with `unknown` capability are included.
- Each remote entry has a per-core `status`: `stopped` (the default, and after hypercore `peer-remove` on that core), `starting` (on hypercore `peer-add`) and `started`. For a namespace, `mutatingAddPeerState` takes the status of the first core it iterates and changes it only from `started` to `starting`, when a later core is `starting`.
- `NamespaceSyncState.getState()` sums its cores, sets `dataToSync` to "local `want` or local `wanted` is above 0", and caches the result. A change clears the cache on the next tick (`process.nextTick`) and reaches `SyncState` one tick after that, so `getState()` in the same tick as a change returns the previous value.
- `SyncState` emits `update` (no payload) on every change and `state` (the full state) throttled to `throttleMs`, 200 ms by default. A state that lasts less than the throttle window can be absent from the `state` events.

## `getState()` and `waitForSync`

`$sync.getState()`, also the payload of `sync-state`, is `{ initial, data, remoteDeviceSyncState }`.

- The local `initial.isSyncEnabled` and `data.isSyncEnabled` report the enabled state from the last `#updateState`, not whether anything is connected. The stored state starts as `none`, so a re-opened project with no peers and no writes reports `initial.isSyncEnabled: false`.
- `remoteDeviceSyncState[deviceId]` exists for a peer that has a PSC and state in at least one namespace that is not blocked. `want` and `wanted` are sums over the group's namespaces, with the remote-entry meanings above.
- A remote entry's `isSyncEnabled` is true when the peer has state in at least one non-blocked namespace of the group and every such namespace has status `started`. It reports replication being open, which needs both sides enabled; the typedef comment in `src/sync/sync-api.js` reads "do we want to sync this namespace group?".
- `isSynced` is false if a namespace in the group has `dataToSync`, or if a connected peer that is not blocked for the namespace has no state in it or has status `starting`. Status `stopped` passes.

`waitForSync(type, { timeoutMs, errorOnNoPeers, initialPeerWaitMs })`:

- It resolves when `isSynced` is true, checked at once and then on each throttled `state` event. With no peers connected, and without `errorOnNoPeers`, it resolves immediately. It does not start data sync: `waitForSync('full')` stays pending while either side has data blocks the other wants and data sync is not enabled on both.
- `timeoutMs` is an inactivity limit, re-armed on every `state` event, and rejects with `SyncTimeoutError`. Without it the wait has no limit.
- `errorOnNoPeers: true` rejects with `NoPeersForInitialSyncError` if no namespace has any remote state within `initialPeerWaitMs` (2000 by default). With that option, the promise rejects with `InvalidSyncTimeoutsError` when `initialPeerWaitMs` and `timeoutMs` are both passed and the first is larger.
- `MapeoManager.addProject` waits for `'initial'` with a 45 s `timeoutMs` and `errorOnNoPeers`; `leaveProject` waits for `'initial'` with the same timeout and ignores failure.
- `$sync[kWaitForInitialSyncWithPeer](deviceId, signal)` is a separate wait used by `MemberApi` for invites and for adding or removing a server. It needs that one peer to have state in all three initial namespaces, with status not `starting` and `want` and `wanted` both 0. It listens to the unthrottled `update` event and re-reads state, and on abort it checks once more before rejecting.

## Servers (`connectServers`)

- `$sync.connectServers()` takes the active members with `deviceType` `'selfHostedServer'` and a `selfHostedServerDetails.baseUrl`, maps each to `ws(s)://<host>/sync/<projectPublicId>` (`baseUrlToWS` in `src/mapeo-project.js`), and opens a websocket with a new replication stream for every URL that has no open or connecting one.
- It makes one pass. A websocket that closes is forgotten and not reopened; websocket errors and unexpected HTTP responses are logged and ignored. Once connected, the server is an ordinary sync peer with a PSC: initial sync runs, and data sync needs `$sync.start()`.
- `disconnectServers()` closes every websocket, and a `connectServers()` whose member lookup is still pending at that point opens nothing. `SyncApi` has no close method, and `MapeoProject._close()` does not call `disconnectServers()`.
- `$member.addServerPeer()` and `removeServerPeer()` do not go through `connectServers()`. `MemberApi.#waitForInitialSyncWithServer` opens its own websocket, waits with `kWaitForInitialSyncWithPeer` and closes it. It builds the URL itself: `wss:` unless `dangerouslyAllowInsecureConnections` is set and the base URL is `http:`, whereas `baseUrlToWS` maps `http:` to `ws:` without a flag.

## Events

| Emitter                                   | Event                     | Payload and timing                                                                 |
| ----------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------- |
| `SyncApi` (`project.$sync`)               | `sync-state`              | public state, on every `#updateState`                                              |
| `SyncState` (`project.$sync[kSyncState]`) | `update`, `state`         | no payload on every change; per-namespace state, throttled                         |
| `LocalPeers`                              | `peers`                   | `PeerInfo[]`, one per device, connected or disconnected                            |
| `LocalPeers`                              | `peer-add`, `peer-remove` | `PeerInfo`, when the `mapeo/rpc` channel opens (once no duplicate connection is still connecting) or closes                           |
| `MapeoManager`                            | `local-peers`             | the `peers` payload without `protomux`                                             |
| `LocalDiscovery`, `RemoteDiscovery`       | `connection`              | a Noise stream with `authenticatedPublicKey`; `RemoteDiscovery` also emits `error` |

The events that drive sync internally are covered above: `peer-add` and `peer-remove` on the creator core, `discovery-key` from `LocalPeers`, and `add-core`, `peer-have` and `peer-download-intent` from `CoreManager`. `LocalPeers` also emits events for rpc messages: `invite`, `invite-cancel`, `invite-response` and `got-project-details`, each with an `-ack` variant, and `map-share`. A `DeviceInfo` message has no event of its own and triggers `peers`. See [roles-and-invites.md](roles-and-invites.md).

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- Sync state is computed from bitfields alone. `CoreSyncState` reads the local one from `core.core.bitfield` and a peer's from `peer.remoteBitfield`, and `getBitfieldWord` reads 32-bit words through the `_pages` property of both. To learn of remote bitfield changes it wraps `peer.onbitfield` and `peer.onrange`. `src/types.ts` declares only the subset of hypercore's `Peer` and `RemoteBitfield` that is used.
- Pre-have and want bitfields use `src/core-manager/remote-bitfield.js`, a copy of hypercore's `lib/remote-bitfield.js`. `getBitfieldWord` reads all of these the same way, so it relies on them sharing one page layout.
- A peer's status becomes `started` when `core.update({ wait: true })` resolves after hypercore's `peer-add`.
- `CoreManager` calls the internal `peer._maybeWant(0, core.length)` on `peer-add` when the core's length is above 0, and on the first `append` of a core it does not write, so that the peer sends its whole bitfield. `#sendHaves` builds pre-haves from `core.core.bitfield.want(0, core.length)`. Hypercore emits nothing when a core is cleared, so `core.clear` is wrapped on writer cores.
- `kProjectReplicate` relies on `creatorCore.replicate(isInitiator, { keyPair, ondiscoverykey })` creating the Noise stream and the Protomux, and on the Protomux being at `noiseStream.userData`.
- The protocol name `'hypercore/alpha'` is written out in `LocalPeers.connect` and in `unreplicate`, which works by `protomux.unpair` and closing the matching channels.
- The extension messages use `core.registerExtension` and `extension.send(message, peer)`; the PSC lifecycle uses the core's `peer-add` and `peer-remove` events. The PSC's teardown method is `dispose()`.

## Tests

Run one file with `node --test test/sync/core-sync-state.js`; see [testing.md](testing.md).

- Unit: `test/sync/core-sync-state.js` (the `scenarios` array at the top is a worked reference for `have`, `want` and `wanted`), `test/sync/namespace-sync-state.js`, `test/sync/sync-state.js` (`update` against throttled `state`), `test/local-peers.js` (rpc messages, acks with and without the feature, device info, reconnects), `test/discovery/local-discovery.js` (de-duplication), `test/discovery/remote-discovery.js` (a local `hyperdht` testnet; identity handshake success and failure).
- No file under `test/` imports `SyncApi` or `PeerSyncController`; they are covered end to end: `test-e2e/sync.js` (initial and full sync, archive devices, start and stop, both-sides rule, autostop, backgrounding, blocked peers, state shape, pre-haves, disconnected peers), `test-e2e/sync-fuzz.js`, `test-e2e/role-update-sync-capability.js`, `test-e2e/sync-leave-regression.js` (about 45 s), `test-e2e/server.js`, `test-e2e/local-peers.js`, `test-e2e/cross-version-sync.js`.
- `test-e2e/utils.js`: `connectPeers(managers)` starts every discovery server and connects every pair over `127.0.0.1`, returning a disconnect function; `waitForPeers(managers)`; `waitForSync(projects, type)`, which unlike `$sync.waitForSync` first waits until each project has the other projects' device IDs in its `auth` remote states.
- Other helpers: `connectProjectsControllably(projectA, projectB)` in `test-e2e/controllable-wire.js` joins two projects with `kProjectReplicate` over a stream that can be paused or delayed; `replicate(rpc1, rpc2)` in `test/helpers/local-peers.js` connects two `LocalPeers`; `replicate(cm1, cm2)` in `test/helpers/core-manager.js` connects two `CoreManager`s without `SyncApi`.

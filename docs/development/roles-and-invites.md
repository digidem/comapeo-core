# Roles, membership and invites

A role is a `role` document in the `auth` namespace whose `docId` is the device ID (hex identity public key) of the device it applies to. It is written to the `auth` core of the device that assigns it and names a role by `roleId`; what each role allows is a constant in `src/roles.js`.
`Roles.getRole` resolves a device's role from the local SQLite index, so two devices can disagree until they have synced. The project creator starts with no role document: it is recognised by owning the creator core (the `auth` core whose key is the project key).
Roles are checked when a device writes a role (`Roles.assignRole`) and when a device decides what to replicate with a connected peer (`PeerSyncController`, `SyncApi`). They are not checked when documents are indexed.
An invite sends the project key and encryption keys to another device over the `mapeo/rpc` channel of `LocalPeers`, then writes a role document for it. An invite link puts a Hyperswarm connection and a redeem/accept exchange in front of that same invite.
Removing a member writes the blocked role for it. Leaving writes the left role for this device and clears the project's local data outside the `auth` namespace (this device's own writer cores are closed, not purged).

Terms: the **invitor** sends an invite and the **invitee** receives it. A device's `coreOwnership` document (`docId` = device ID, written to its own `auth` core when it first opens the project) lists its five core IDs, one per namespace. **Initial sync** covers the `auth`, `config` and `blobIndex` namespaces.

## Role definitions

| Role `name`     | Constant in `src/role-ids.js` | `roleAssignment` (roles it may assign) | `sync` namespaces allowed |
| --------------- | ----------------------------- | -------------------------------------- | ------------------------- |
| Project Creator | `CREATOR_ROLE_ID`             | coordinator, member, blocked           | all five                  |
| Coordinator     | `COORDINATOR_ROLE_ID`         | coordinator, member, blocked           | all five                  |
| Member          | `MEMBER_ROLE_ID`              | none                                   | all five                  |
| Blocked         | `BLOCKED_ROLE_ID`             | none                                   | none, `auth` included     |
| Left            | `LEFT_ROLE_ID`                | none                                   | `auth` only               |
| No Role         | `NO_ROLE_ID`                  | none                                   | `auth` only               |

- `src/role-ids.js` has no imports. `src/invite/invite-urls.js` (the `@comapeo/core/invite-urls.js` entry point) takes role IDs from it instead of from `src/roles.js`. The package root exports `roles` with the creator, coordinator and member IDs only.
- Each role also has a `docs` map of `readOwn` / `writeOwn` / `readOthers` / `writeOthers` flags per schema. Nothing in `src/` reads it.
- `NO_ROLE.sync` allows `auth` only; the JSDoc above it also names the config store.
- "Active" means creator, coordinator or member (`ACTIVE_ROLE_IDS` in `src/member-api.js`).
- A role document (`@comapeo/schema` `Role`) has `roleId`, `fromIndex` and an optional `reason`. `fromIndex` is written by `assignRole` and read nowhere in `src/`.

## Resolving a role: `Roles.getRole` and `Roles.getAll`

`getRole(deviceId)` reads the `role` row with that `docId`. With no row it calls `CoreOwnership.getCoreId(deviceId, 'auth')` and returns the creator role if that core ID is the project key, otherwise `NO_ROLE`.

| Local index has                                                          | `getRole`               | `getAll`                              |
| ------------------------------------------------------------------------ | ----------------------- | ------------------------------------- |
| no `role` row; `coreOwnership` row whose `auth` core is the creator core | `CREATOR_ROLE`          | listed as creator                     |
| no `role` row; any other `coreOwnership` row                             | `NO_ROLE`               | not listed, except this device itself |
| no `role` row and no `coreOwnership` row                                 | rejects `NotFoundError` | not listed                            |
| `role` row whose `roleId` is not one of the six                          | `BLOCKED_ROLE`          | skipped, with a `console.error`       |
| `role` row with the creator `roleId`                                     | `CREATOR_ROLE`          | skipped, with a `console.error`       |
| `role` row with another known `roleId`                                   | that role               | listed                                |

- A device with no `role` row therefore gets one of three results. `MemberApi[kHandleRedeemInviteOverInternet]` relies on the `NotFoundError` case to recognise a device it has not seen before.
- The creator role is a fallback, not a stored value. Once any `role` row exists for the creator's device, that row decides its role. `test-e2e/members.js` ("remove creator from project, add them back") ends with the creator as a member.
- `getAll()` returns a `Map` of device ID to role built from the `role` rows, plus the creator (found with `CoreOwnership.getOwner` on the project key) and this device (creator or `NO_ROLE`) when they have no row or their row was skipped.
- Conflicts: there is no role-specific rule. `role` documents get the same winner rule as every document type except `coreOwnership` (see [data-model.md](data-model.md)): one row per `docId`, the head with the later `updatedAt` wins, and a tie goes to the greater `versionId` string. `updatedAt` is the writing device's clock. When two devices assign different roles to one device while apart, the later write takes effect on both after sync, whichever role it is. The next `assignRole` for that device links the head and all forks.
- `Roles` emits `update` with a `Set` of the `docId`s just indexed. Listeners: `MapeoProject` emits `own-role-change` with `{ role }` (the resolved role plus `reason`) when the set holds this device; `SyncApi` adds cores (below); each `PeerSyncController` refreshes its peer's capability (below).

## Assigning a role: `Roles.assignRole(deviceId, roleId, opts)`

`MemberApi.assignRole`, `invite`, `remove`, `addServerPeer`, `removeServerPeer` and `MapeoProject[kProjectLeave]` all write roles through this method. In order:

1. A `roleId` other than coordinator, member, blocked or left throws `RoleAssignError`.
2. Left can be assigned only to this device, and that is the only check on that path.
3. For the other three, this device's own role (`getRole` on the local index, at call time) has to list `roleId` in its `roleAssignment`, otherwise `RoleAssignError`.
4. If the target has a `role` row, the method writes an update that links the row's `versionId` and all its `forks`, with `opts.reason`.
5. If it has none, the method creates the document, without `reason`. On this path only, it throws when the target is the creator, the caller is another device, and the role is not blocked.

- The target's current role is not compared with the caller's. A coordinator can block or demote another coordinator, and can demote itself (`test-e2e/members.js`, "invitee updates own role to member"), although the JSDoc says only the creator can assign its own role.
- A creator that assigns itself member then holds the member role, and its later `assignRole` calls are checked against that.
- `MemberApi.assignRole` passes no `opts`, so a `reason` reaches a role document only through `remove()`, and only when the target already has a `role` row.

## Where role checks run, and where they do not

| Stage                                         | What is checked                                             | Where                                        |
| --------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------- |
| Write time, on the device writing a role      | its own role's `roleAssignment`, read from the local index  | `Roles.assignRole`                           |
| Sync time, per connected peer                 | that peer's role, per namespace (`Role.sync`)               | `PeerSyncController` (`src/sync/`)           |
| Sync time, adding a device's non-`auth` cores | the cores are added unless the device resolves to `NO_ROLE` | `SyncApi` `#validateRoleAndAddCoresForPeer`  |
| Invite-link redeem, on the invitor            | a device with an active role is denied (`already_joined`)   | `MemberApi[kHandleRedeemInviteOverInternet]` |

Not checked:

- **Index time.** The `mapDoc` that `MapeoProject` gives its `IndexWriter` validates `coreOwnership` documents only (`mapAndValidateCoreOwnership` in `src/core-ownership.js`). A `role` document is indexed whichever device wrote it and whatever that device's role, and `getRole` then returns it.
- **Write time, for other documents.** `DataType` and `DataStore` do not look up a role. A member can update an observation created by another device, and the update syncs.
- **Before an invite is sent.** `MemberApi.invite` and `createInviteLink` do not look at the caller's role. `assignRole` runs after the project keys have been sent; when it throws, `invite` rejects with `RoleAssignError`, and the invitee still adds the project: its `accept` resolves once `addProject`'s initial-sync wait times out (45 seconds), the project is listed as `'joining'`, and the device has no role document.
- **Adding `auth` cores.** `CoreManager` adds every `auth` core key it receives in a `mapeo/project` extension message, with no role lookup.

Two checks that look like role checks use a local flag instead. The `ProjectLeftError` proxies on a left project depend on `MapeoProject` `#hasLeft`. The invitee's automatic `ALREADY` answer depends on `projectKeys.hasLeftProject`, so a device that was blocked and has not called `leaveProject` answers `ALREADY` to a new invite.

## Roles and sync

`SyncApi` creates one `PeerSyncController` for each connected peer that replicates the creator core. It caches that peer's capability per namespace as `'allowed'`, `'blocked'` or `'unknown'`, starting with `'unknown'` for all five. A device does not consult its own role here: each side applies the role it has resolved for the other. [sync.md](sync.md) ("Sync capability by role") has the full table.

- While sync is enabled at all: `'unknown'` enables `auth` only, `'blocked'` disables the namespace, and `'allowed'` enables it, except that `data` and `blob` also wait for data sync to be on and for all three initial-sync namespaces to count as synced. A namespace counts as synced here when that peer's replication of it has started and this device wants no more of its blocks from any peer. The creator core is replicated with every such peer.
- The capability is read with `getRole(peerId)` at two moments. When `auth` goes from not synced to synced (as defined above), and this is the first such read or this device's `auth` block count has changed since the last one, all five values are replaced; if `getRole` rejects they all become `'unknown'`. When a `role` document about that peer is indexed, the values are replaced except `auth`, which keeps its previous value (the comment on `#refreshSyncCapability` gives the reason).
- So a peer blocked during a session loses the other namespaces at once (`test-e2e/role-update-sync-capability.js`) and keeps `auth` until the next read of the first kind. On a new connection a blocked peer has `auth` until the first read, and nothing after it. `test-e2e/members.js` ("remove member from project while disconnected and reconnect") asserts that such a device still learns its new role.
- `#validateRoleAndAddCoresForPeer` runs at start-up for every known `coreOwnership` row, and on each `role` or `coreOwnership` update about another device whose `coreOwnership` row is indexed. It skips only `NO_ROLE`, so the cores of blocked and left devices are added.

## `MemberApi` (`project.$member`, `src/member-api.js`)

- `getById(deviceId)` is `getRole` plus the device's `deviceInfo`. It rejects with `NotFoundError` for an unknown device and with `MissingOwnDeviceInfoError` when this device has no `deviceInfo`. For another device a missing `deviceInfo` leaves `name`, `deviceType` and `joinedAt` undefined.
- `getMany()` lists active members only. `getMany({ includeLeft: true })` returns every entry of `Roles.getAll()`, which adds blocked and left devices, and this device when it resolves to `NO_ROLE`. It does not throw when this device's `deviceInfo` is missing.
- The `deviceInfo` lookup tries `docId` = device ID, then `docId` = that device's `config` core ID. `joinedAt` is the `deviceInfo` document's `createdAt`.
- On a left project `$member` is a proxy whose methods reject with `ProjectLeftError`.

## Local invite

The invitor calls `project.$member.invite(deviceId, opts)`. The invitee side is `manager.invite` (`InviteApi`, `src/invite/invite-api.js`), which runs one xstate machine per received invite (`src/invite/invite-state-machine.js`). Messages are defined in `proto/rpc.proto`.

1. Invitor: `invite` throws for a `roleId` other than coordinator, member or blocked (`InvalidRoleIDForNewInviteError`), for a second invite to a device with one in flight (`AlreadyInvitingError`), and when the device name or project name is missing. It sends `Invite` with a random 32-byte `inviteId`, the `projectInviteId`, display names, `invitorWroteDeviceInfo` and `leaveOnFail`. The message has a `roleName` but no role ID.
2. Invitee: a repeated `inviteId` is ignored. If `projectKeys` has a row for the `projectInviteId` that is not marked left, `InviteApi` answers `ALREADY` and the app sees nothing. Otherwise it emits `invite-received`.
3. Invitee: `accept({ inviteId })` sends `InviteResponse` `ACCEPT`, answers `ALREADY` to any other pending invite for the same project, and waits up to 45 seconds for the project details. If this device is by then joining or in that project, the invite is answered `ALREADY` instead and `accept` rejects with `AlreadyJoinedError`. `reject` sends `REJECT`.
4. Invitor: `REJECT` and `ALREADY` are returned to the caller, and an unrecognised decision is returned as `REJECT`. From this point `requestCancelInvite` has no effect. On `ACCEPT`, in this order: send `ProjectJoinDetails` (project key and all five encryption keys; a failure throws `ProjectDetailsSendFailError` and no role is written); `assignRole(deviceId, roleId)`; if `opts.peerInfo` was given, write a `deviceInfo` document for the invitee; wait for initial sync with the invitee until it completes, the peer disconnects, or `initialSyncTimeoutMs` (default 5 seconds) passes.
5. Invitee: project details are accepted only from the peer that sent the invite. The machine then calls `MapeoManager.addProject` (see [manager-and-projects.md](manager-and-projects.md)), which waits for initial sync, and `accept` resolves with the project public ID.
6. The two initial-sync waits are independent. Without `leaveOnFail` a failed wait is logged: `invite` still returns `ACCEPT` and `accept` still resolves. With `leaveOnFail`, an invitor whose wait fails calls `remove(deviceId, { reason: 'failed initial sync' })` and `invite` rejects with `InitialSyncFailedError`; an invitee whose wait fails clears the project and `accept` rejects with the same error.

- The public `state` of an invite is the top-level machine state: `pending`, `responding`, `joining`, `joined`, `canceled`, `rejected`, `respondedAlready` or `error`. `InviteApi` keeps every invite in memory in whatever state it reached, and `getMany()` returns them all.
- `InviteApi` does not react to a peer disconnecting. A pending invite from a peer that has gone stays `pending`; `accept` then rejects with `PeerDisconnectedError` and the invite moves to `error`.
- Each of the four invite messages (`Invite`, `InviteCancel`, `InviteResponse`, `ProjectJoinDetails`) has an `*Ack`. A sender waits for the ack only when the peer advertised the `ack` feature in its `DeviceInfo` message; a receiver sends the ack before emitting the event, and does not emit it when sending the ack fails.

## Invite links (invite over internet)

App-facing usage is in [../guides/invite-over-internet.md](../guides/invite-over-internet.md). The pieces:

- **URL** (`src/invite/invite-urls.js`): `https://a.comapeo.app/invite#...` with fragment parameters `i` (invite ID) and `d` (swarm public key), both Crockford base32, `n` (invitor name), `p` (project name), `e` (expiry, in seconds), `r` (role: `c`, `m` or `b`) and `v` (version).
- **Store** (`InviteLinksApi`, `src/invite/invite-links-api.js`): the `inviteLinks` table in the client DB, shared by all projects; its `projectId` column holds the project public ID. Rows expire after 24 hours. While any row exists the manager keeps `RemoteDiscovery` listening on Hyperswarm, including after a restart.
- **Swarm key**: the Hyperswarm keypair is `keyManager.deriveSwarmIdentity(date)`, where the date is the `seedTime` of the oldest link row, or now when there are none. The key therefore stays the same while any link exists.
- **Identity**: on these connections the Noise `remotePublicKey` is the swarm key, not the device ID. `RemoteDiscovery` has each side sign the handshake hash with its identity key on a `comapeo/auth` channel and sets `authenticatedPublicKey` on the stream. `peerIdFromNoise` (`src/lib/noise-secret-stream-helpers.js`) returns that key when it is present.
- **RPC** (`InviteLinkRPC`, `src/invite/invite-link-rpc.js`): the `comapeo/invite` protomux channel with redeem, accept and deny messages and their acks (5 second ack timeout). A connection reaches `LocalPeers`, and so the `mapeo/rpc` channel and sync, only when `markReady` is called for it.

Steps:

1. Invitor: `$member.createInviteLink({ roleId, roleName, roleDescription })` stores a row and returns the URL.
2. Invitee: `manager.inviteLinks.createJoinRequest(url)` (`InviteLinkJoiner`) throws `InviteExpiredError` when the URL's `e` has passed and `ExistingJoinRequestError` when a request for the same invite ID is in flight; otherwise it returns at once and reports progress through `join-request-update` (`connecting`, `connected`, `accepted`, `completed` or `failed`). It connects to the swarm key, sends the redeem message with the invite ID and its device name, waits for the ack, and calls `markReady` on its own side.
3. Invitor: `MapeoManager` `#handleRedeemInviteOverInternet` denies an unknown invite ID. `MemberApi[kHandleRedeemInviteOverInternet]` denies a device that has already redeemed this link on a live connection, and a device with an active role. Otherwise it records the redeem in memory and acks, and the manager emits `invite-link-join-request`.
4. Invitor app: `$member.acceptInviteLinkRequest(inviteId, deviceId)` calls `markReady`, sends accept, then calls the ordinary `invite()` with the role from the stored row, `leaveOnFail: true` and `initialSyncTimeoutMs: 180_000`. `denyInviteLinkRequest` sends deny and disconnects.
5. Invitee: after accept, `InviteLinkJoiner` waits for an `invite-received` whose `invitorDeviceId` is the authenticated identity key and calls `InviteApi.accept` itself.

|                             | Local invite                    | Invite link                                                         |
| --------------------------- | ------------------------------- | ------------------------------------------------------------------- |
| Started by                  | invitor, to a connected peer    | invitee, from a URL                                                 |
| Person who confirms         | invitee                         | invitor; the invitee side accepts the `Invite` automatically        |
| `leaveOnFail`               | `false` unless passed           | `true`                                                              |
| Invitor's initial-sync wait | 5 seconds                       | 180 seconds                                                         |
| Role comes from             | `opts.roleId`                   | the stored row                                                      |
| State                       | in memory                       | link row in SQLite; redeems and join requests in memory             |
| Reuse                       | one invite per device at a time | one link, any number of devices, until expiry or `cancelInviteLink` |

- An inbound invite-link connection is destroyed after `UNTRUSTED_TIMEOUT` (16 seconds, `src/mapeo-manager.js`) unless a redeem for a known invite ID arrives first.
- `cancelInviteLink()` with no argument deletes all of the project's links.
- `leaveProject` does not delete the project's invite links. A later redeem makes the invitor's manager emit `invite-link-join-request-error` with a `ProjectLeftError`, and the invitee's join request fails.

## Removing a member

`remove(deviceId, { reason })` throws `CannotBlockSelfError` for this device, `NotFoundError` for an unknown device (from `getById`) and `AlreadyBlockedError` when the target is blocked or left; otherwise it assigns the blocked role. That role write is all `remove` does. The removed device receives the role document through `auth` sync and its project emits `own-role-change`; core does not call `leaveProject` for it. A left device can still be given the blocked role through `assignRole`. Inviting a removed device again works once it has left, and the new role replaces the old row (`test-e2e/members.js`, "remove member from project, add them back").

## Leaving a project

`MapeoManager.leaveProject` is described step by step in [manager-and-projects.md](manager-and-projects.md). The role part is `MapeoProject[kProjectLeave]`: it assigns the left role to this device unless its role is already blocked or left.

- Any device can assign itself the left role, whatever its current role. There is no check for the creator or the last coordinator (`test-e2e/project-leave.js`).
- After leaving, `$getOwnRole()` still resolves. Other devices see the left role through `getById` and `getMany({ includeLeft: true })`.
- Rejoining goes through a new invite. `addProject` keeps the stored `projectSecretKey`, so a former creator writes to the creator core again, while its role is whatever its `role` row says.

## Server peers

A server peer is a self-hosted server (`@comapeo/cloud`) that holds the member role.

- `addServerPeer(baseUrl)` validates the URL (`https:`, no credentials, query, hash or path), sends `PUT <baseUrl>/projects` with the project name, project key and all five encryption keys, reads the server's device ID from the response, assigns it the member role, then opens a WebSocket to `<baseUrl>/sync/<projectPublicId>` and waits for initial sync with it.
- `removeServerPeer(serverDeviceId)` throws `DeviceIdNotForServerError` when the member's `deviceInfo` has no `selfHostedServerDetails`, and `AlreadyBlockedError` when it is blocked. It writes the blocked role first and then connects to the server and waits for initial sync, so a failed connection rejects after the role document is written.
- `$sync.connectServers()` takes its URLs from `getMany()`, which lists active members only.

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- The creator fallback in `getRole` compares a device's `authCoreId` with the project key. `CoreManager` opens the creator's `auth` writer core with `corestore.get({ keyPair, encryptionKey })`, passing the project keypair, which gives that core the project key as its key.
- Leaving deletes other devices' data with `core.purge()` (`CoreManager.deleteOthersData`, called from `MapeoProject[kClearData]`).

## Tests

- Unit (`test/`): `core-ownership.js`, `invite-api.js` (the state machine, through `InviteApi`), `invite-link-joiner.js`, `invite-links-api.js`, `invite-links-rpc.js` (covers `src/invite/invite-link-rpc.js`), `member-api.js` (invite URLs and link listing, with `MockRoles` and `MockLocalPeers`). `Roles` has no unit test file; it is covered by the e2e tests.
- E2E (`test-e2e/`): `members.js` (listing, `assignRole`, forks, remove, re-invite), `manager-invite.js` (local invite states, cancel, disconnects), `invite-over-internet.js` (invite links on a `hyperdht` testnet), `project-leave.js`, `role-update-sync-capability.js`, `core-ownership.js`, `server.js` (server peers, against an in-process `@comapeo/cloud`).
- `test-e2e/manager-invite.js` "member can't invite" is skipped, with a TODO about checking the role before sending an invite.
- Helpers in `test-e2e/utils.js`: `createManagers(count, t, deviceType, { useTestnet })`, `connectPeers(managers)` (returns a disconnect function), `waitForPeers`, `waitForSync(projects, 'initial' | 'full')`, and `invite({ invitor, invitees, projectId, roleId, roleName, reject, peerInfo })`. `invite` wraps its work in `Promise.allSettled`, so it resolves even when an invite fails.
- `test/helpers/invite-link-rpc.js` has `MockInviteLinkRPC`. Internals are reached in e2e tests through `project[kDataTypes].role` (`src/mapeo-project.js`).

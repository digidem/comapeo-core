# Architecture

`@comapeo/core` is the storage, sync and API layer behind the CoMapeo apps. It has no UI. The mental model:

- One `MapeoManager` per device holds the identity keys, a **client DB** and the peer connections. It hands out one `MapeoProject` per open project.
- A project's data lives in append-only hypercores ("cores"), grouped into five **namespaces**. Each device has one writer core per namespace per project.
- The cores are the source of truth. Each project also has a SQLite **project DB**, an index built from the cores. Reads by `docId` and list reads come from the index.
- Sync replicates cores between devices. It is gated per namespace by the remote device's role and by whether the app has started data sync.

Detail lives in the sibling docs: [manager-and-projects.md](manager-and-projects.md), [cores-and-storage.md](cores-and-storage.md), [data-model.md](data-model.md), [sync.md](sync.md), [roles-and-invites.md](roles-and-invites.md), [blobs-and-http.md](blobs-and-http.md), [events.md](events.md), [setup.md](setup.md), [testing.md](testing.md), [hypercore11.md](hypercore11.md).

## How it is consumed

- `package.json` `exports` lists four entry points. The JS ships as source from `src/`; `dist/` holds type declarations only.
- `src/index.js` exports five values: `MapeoManager`, `FastifyController`, `CoMapeoMapsFastifyPlugin`, `replicateProject` and `roles` (three role IDs). `MapeoProject` is exported as a type only; an instance comes from `manager.getProject()`.
- The `MapeoManager` constructor takes the paths of the two migration folders (`clientMigrationsFolder`, `projectMigrationsFolder`). They ship in the package under `drizzle/` but are not in `exports`.
- `@comapeo/ipc` (a devDependency here, exercised by `test-e2e/ipc-basic.js`) serves the real `MapeoManager` and each `MapeoProject` over a `MessagePort` using `rpc-reflector`, which resolves a call by walking string property names. So every string-keyed method on those classes and on objects reachable from them (`project.observation.create`, `project.$sync.start`, `manager.invite.accept`) is callable by the client. Members keyed by exported symbols (`kProjectReplicate`, `kCoreManager`, `kSetOwnDeviceInfo`, ...) are not addressable over IPC; they are used inside `src/` and by tests.
- The manager registers blob, icon and map routes on a Fastify instance passed in by the caller. It does not call `listen()`; the caller starts the server (`FastifyController` is an optional helper).

## MapeoManager and MapeoProject

`MapeoManager` (`src/mapeo-manager.js`) is constructed synchronously. It owns the `KeyManager` (from `rootKey`), the client DB, core storage, `LocalPeers`, `LocalDiscovery`, `RemoteDiscovery`, the invite APIs and a cache of open projects keyed by public ID.

`MapeoProject` (`src/mapeo-project.js`) is created only by the manager (`createProject`, `getProject`, `addProject`). It owns the project DB, a `CoreManager`, three `DataStore`s, an `IndexWriter`, eleven `DataType`s, `CoreOwnership`, `Roles`, a `BlobStore` and the `$member`, `$sync`, `$blobs`, `$icons` and `$translation` APIs. Five of the `DataType`s have public getters (`project.observation`, `track`, `preset`, `field`, `remoteDetectionAlert`); the other six (`projectSettings`, `coreOwnership`, `role`, `deviceInfo`, `icon`, `translation`) have no getter and are used through the other APIs (tests reach them with the `kDataTypes` symbol). It borrows the key manager, the client DB handle, a shared `IndexWriter`, `LocalPeers` and the invite-link store and RPC from the manager.

- A project that is not open does not sync. Replication is wired up in the `MapeoProject` constructor, and the manager opens projects lazily: `createProject` and `getProject` construct one; `addProject`, `leaveProject`, the blob and icon HTTP routes and an invite-link redemption go through `getProject`; `setDeviceInfo` opens every project that `listProjects()` returns.
- `getProject` returns the cached instance, and concurrent calls for the same project share one in-flight promise. It does not wait for `project.ready()`. When it constructs an instance for a project marked as left, it runs `kProjectLeave` on it before returning, in case an earlier leave did not finish clearing data.
- `listProjects` reads only the client DB and opens nothing. For each `projectKeys` row the checks run in this order: `status` is `'left'` when `hasLeftProject` is set and `includeLeft` was passed; otherwise `'joined'` when a `projectSettings` row exists; otherwise `'joining'` when `hasLeftProject` is not set. Left projects stay out of the default list because `leaveProject` deletes their `projectSettings` row.
- A left project keeps its `projectKeys` row (with the `auth` encryption key only) and can still be opened. Once `kProjectLeave` has run on an instance, the data accessors (`observation`, `$member`, `$blobs`, ...) return proxies whose methods reject with `ProjectLeftError`, and `$setProjectSettings` and the export methods reject the same way; `$sync`, `$getProjectSettings` and `$getOwnRole` are not gated.

## Client DB and project DBs

|                     | Client DB                                                                      | Project DB                                          |
| ------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- |
| File                | `<dbFolder>/client.db`                                                         | `<dbFolder>/<projectId hex>.db`                     |
| Opened and migrated | `MapeoManager` constructor                                                     | `MapeoProject` constructor (each time it is opened) |
| Schema, migrations  | `src/schema/client.js`, `drizzle/client`                                       | `src/schema/project.js`, `drizzle/project`          |
| Tables              | `projectKeys`, `projectSettings` (+ backlink), `deviceSettings`, `inviteLinks` | ten doc tables (+ a backlink table each), `cores`   |

- `projectKeys` is the list of projects on the device and the only store of each project's keys (encrypted, in `keysCipher`).
- The `projectSettings` doc is written to the project's `config` core but indexed into the **client DB**, in one `projectSettings` table shared by all projects (row `docId` = internal project ID), by an `IndexWriter` the manager owns. This is what lets `listProjects` return names without opening projects. `DataStore` emits no update events for `projectSettings`.
- When a project DB migration reports `'migrated'`, the constructor empties the doc tables (and the project's `projectSettings` row) and re-indexes from the cores. The result of a client DB migration is discarded, so it does not trigger a re-index.
- `cores` holds the keys of other devices' cores. The device's own writer cores and the creator core are not stored; `CoreManager` opens them from derived keypairs and the project key on every start.

## Namespaces

The five names are `NAMESPACES` in `src/constants.js`.

| Namespace   | Holds                                                                                            | Sync group |
| ----------- | ------------------------------------------------------------------------------------------------ | ---------- |
| `auth`      | `coreOwnership` and `role` docs                                                                  | initial    |
| `config`    | `projectSettings`, `preset`, `field`, `icon` (docs and image bytes), `translation`, `deviceInfo` | initial    |
| `blobIndex` | the file index (Hyperbee) of the device's Hyperdrive                                             | initial    |
| `data`      | `observation`, `track`, `remoteDetectionAlert` docs                                              | data       |
| `blob`      | attachment bytes (the Hyperdrive blobs core)                                                     | data       |

- The namespace strings are inputs to key derivation (`keyManager.getHypercoreKeypair(namespace, projectKey)`), values of the `cores.namespace` column, and an enum on the wire (`proto/extensions.proto` `HaveExtension.Namespace`).
- Each namespace has its own random encryption key, generated in `createProject`. An invitee receives the keys in the `ProjectJoinDetails` message, sent after they accept; the `Invite` message carries none.
- The **creator core** is the `auth` core whose public key is the project key. On the creator's device it is the `auth` writer core; on other devices it is an extra read-only core. Every open project offers it on each peer connection, and it carries the extension messages `mapeo/project`, `mapeo/have` and `mapeo/download-intent`.
- Only `auth`, `config` and `data` have a `DataStore`. `blobIndex` and `blob` are read and written by `BlobStore` through Hyperdrive.
- `NAMESPACE_SCHEMAS` (which doc type belongs in which namespace) is checked by `DataStore.write` for local writes. `IndexWriter.batch` does not check it.

## Path of a document: write, index, read

`project.observation.create(value)` generates a random `docId` and calls `DataType[kCreateWithDocId]`, which validates the value against `@comapeo/schema`, adds timestamps, `deleted: false` and `links: []`, and calls `DataStore.write`. That encodes the doc, appends it as one block to this device's writer core for the namespace, and waits until the indexer has processed that block. Each `DataStore` runs one `MultiCoreIndexer` over all cores in its namespace (local and remote) and passes batches of blocks to `IndexWriter.batch` (for `config`, `projectSettings` blocks are split off to the manager's `IndexWriter`), which decodes each block, derives its `versionId` as `<core discovery key hex>/<block index>` (it is not stored in the block) and writes it to SQLite through `@mapeo/sqlite-indexer`. The indexer keeps one winning row per `docId` and records other heads in the row's `forks` column; with two heads the later `updatedAt` wins, and a tie goes to the greater `versionId` string (for `coreOwnership`, the lower block index wins). `create` then returns `getByDocId(docId)`, so the returned doc is the row read back from SQLite. Docs from other devices enter at the indexer step once their blocks are downloaded. `getByDocId` and `getMany` first await `indexer.idle()` for the whole namespace; `getByVersionId` reads the block from the core instead. An update is a new block whose `links` name the versions it replaces; a delete is a new block with `deleted: true`. Blocks that fail to decode, and `coreOwnership` docs that fail validation, are skipped. See [data-model.md](data-model.md).

## How peers connect and what syncs when

`@comapeo/core` does not discover peers on the local network. `startLocalPeerDiscoveryServer()` opens a TCP server and returns `{ name, port }`; the app advertises that and calls `connectLocalPeer({ address, port, name })` for peers it finds. Each connection is a Noise stream with a Protomux multiplexer, and `LocalPeers` opens a `mapeo/rpc` channel on it for invites, device info and map shares. Every open project offers its creator core on each such connection; when both sides have the project key the channel opens and `SyncApi` creates a `PeerSyncController` for that peer. **Initial** sync (`auth`, `config`, `blobIndex`) then runs without the app asking: `auth` straight away, `config` and `blobIndex` once the peer's role allows them (next section). **Data** sync (`data`, `blob`) runs only while both devices have called `project.$sync.start()`, and for a given peer it starts only after the initial namespaces are synced with it. `manager.onBackgrounded()` is the one call that turns initial sync off: in each project that is open at that moment, all sync stops once it is complete, until `onForegrounded()`. A device learns other devices' `auth` core keys from the `mapeo/project` extension message, and their other core keys from each device's `coreOwnership` doc once that device has a role (the blob store can also add a `blob` core key it reads from a Hyperdrive header, without that check). There are two other transports: Hyperswarm (`RemoteDiscovery`), which is started for invite links and whose connections reach `LocalPeers` only after the invite-link flow marks them ready; and a WebSocket to a self-hosted server (`$sync.connectServers()`), which replicates one project and has no `mapeo/rpc` channel. See [sync.md](sync.md).

## Where roles are and are not enforced

A role is a `role` doc in the `auth` namespace whose `docId` is the device ID; `Roles.getRole` resolves it, and falls back to the creator role when a device has no role doc and its `auth` core is the creator core. A `roleId` that is not recognised resolves to the blocked role. Roles are enforced in three places. On the writing device, `Roles.assignRole` checks the local device's `roleAssignment` list before writing (the exception is the left role, which a device can assign only to itself). On every device, the `PeerSyncController` for a connection enables replication per namespace, in both directions, from the role it has indexed for the remote peer (`Role.sync`); until the controller has read a role for that peer (it reads each time `auth` becomes synced with the peer after receiving blocks, and when a `role` doc for the peer is indexed), and for a peer with no role, only `auth` is enabled. `SyncApi` adds a device's non-`auth` cores only when that device resolves to something other than `NO_ROLE` (so blocked and left devices count). Elsewhere roles are read for listing and membership checks (`MemberApi.getMany`, `MemberApi.remove`, the invite-link redeem path), not to gate reads or writes of data. Roles are not checked when indexing: `IndexWriter` validates `coreOwnership` docs only (`mapAndValidateCoreOwnership`), and a `role` doc, like any other doc, is indexed whichever device wrote it. The per-doc-type flags in `Role.docs` (`readOwn`, `writeOthers`, ...) are defined for every role and are read nowhere in `src/`. See [roles-and-invites.md](roles-and-invites.md).

## Map of `src/`

| Path                                        | Responsibility                                                                                             |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `index.js`                                  | Public value exports and type re-exports                                                                   |
| `mapeo-manager.js`                          | `MapeoManager`: keys, client DB, project lifecycle, peer connections, invites, map shares                  |
| `mapeo-project.js`                          | `MapeoProject`: wires up everything below for one project                                                  |
| `constants.js`                              | `NAMESPACES`, `PRESYNC_NAMESPACES`, `DATA_NAMESPACES`, `NAMESPACE_SCHEMAS`                                 |
| `core-manager/`                             | `CoreManager`: opens cores per namespace, stores other devices' core keys, creator-core extension messages |
| `core-ownership.js`                         | `CoreOwnership`: writes and validates the signed doc that maps a device ID to its five cores               |
| `datastore/`                                | `DataStore`: one per namespace; appends to the writer core and runs the `MultiCoreIndexer`                 |
| `index-writer/`                             | `IndexWriter`: decodes blocks and writes them to SQLite                                                    |
| `datatype/`                                 | `DataType`: create, read, update, delete for one doc type                                                  |
| `schema/`, `schema.js`                      | Drizzle tables generated from `@comapeo/schema` JSON Schemas; re-export of `@comapeo/schema`               |
| `lib/drizzle-helpers.js`                    | `migrate`: runs migrations and reports whether one happened                                                |
| `roles.js`, `role-ids.js`                   | Role definitions and `Roles` (`getRole`, `assignRole`)                                                     |
| `member-api.js`                             | `project.$member`: invite, list members, assign roles, remove, server peers, invite links                  |
| `invite/`                                   | `InviteApi` (`manager.invite`, the invitee side) and the invite-link store, RPC, joiner and URL helpers    |
| `local-peers.js`                            | `LocalPeers`: the `mapeo/rpc` channel (invite messages, device info, map share)                            |
| `discovery/`                                | `LocalDiscovery` (TCP server and dial), `RemoteDiscovery` (Hyperswarm and identity handshake)              |
| `sync/`                                     | `SyncApi` (`project.$sync`), `PeerSyncController`, and sync state at project, namespace and core level     |
| `blob-store/`, `blob-api.js`                | Attachments on Hyperdrive, download filter, `project.$blobs`                                               |
| `icon-api.js`, `translation-api.js`         | `project.$icons`, `project.$translation`                                                                   |
| `fastify-plugins/`, `fastify-controller.js` | HTTP routes for blobs, icons and maps; optional start/stop helper                                          |
| `import-categories.js`, `data-exporter.js`  | Categories file import; GeoJSON and zip export                                                             |
| `errors.js`                                 | Error classes and helpers (the Fastify plugins define two HTTP errors of their own)                        |
| `generated/`                                | Protobuf code generated from `proto/` by `npm run protobuf`                                                |
| `lib/`, `utils.js`, `types.ts`, `logger.js` | Helpers (`peerIdFromNoise`, `unreplicate`, `wsCoreReplicator`), ID helpers, shared types, debug logging    |

## Glossary: terms with more than one meaning

| Term                           | Meanings                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectId`                    | Inside the manager and project: the project key as hex (`projectKeyToId`). Used for `projectKeys.projectId`, `projectSettings.docId`, the project DB file name and the core storage folder. In the public API (`createProject` result, `getProject` argument, `listProjects()[].projectId`) and in the `inviteLinks.projectId` column: the public ID, a z-base-32 encoded hash of the project key (`projectKeyToPublicId`). |
| `deviceId`                     | Hex of the identity public key (`getDeviceId`). Also the `docId` of that device's `coreOwnership` and `role` docs, and the `peerId` used in sync state. It is not the `name` returned by `startLocalPeerDiscoveryServer()` (random per `LocalDiscovery` instance) nor the Hyperswarm public key (a separate derived keypair).                                                                                               |
| core, namespace                | A core is one hypercore. A namespace is a group of cores, one per device. The "writer core" is this device's core in a namespace; the "creator core" is defined above.                                                                                                                                                                                                                                                      |
| initial, presync, data, full   | "Initial" (public API) and "presync" (`PRESYNC_NAMESPACES`) are the same three namespaces. `waitForSync` takes `'initial'` or `'full'`, where `'full'` is all five. The state from `$sync.getState()` has keys `initial`, `data` and `remoteDeviceSyncState`. Internally `SyncApi` uses `'none'`, `'presync'`, `'all'`.                                                                                                     |
| `want`, `wanted`               | On a remote device's entry in sync state, `want` is the number of blocks that device wants from us and `wanted` is the number we want from it.                                                                                                                                                                                                                                                                              |
| device info                    | Three things: the `deviceSettings.deviceInfo` column in the client DB, the `DeviceInfo` message on the `mapeo/rpc` channel, and the `deviceInfo` doc in each project's `config` namespace.                                                                                                                                                                                                                                  |
| config                         | The `config` namespace, or a categories file (`defaultConfigPath`, the deprecated `importConfig`, `$importCategories`).                                                                                                                                                                                                                                                                                                     |
| blob                           | The `blob` namespace (one core per device), or one attachment file addressed by a `BlobId`.                                                                                                                                                                                                                                                                                                                                 |
| project settings, project info | `projectSettings` is the synced doc. `projectKeys.projectInfo` is a copy of name, colour, description and `sendStats` saved from the invite by `addProject` and not updated afterwards; `$getProjectSettings()` returns it when the doc cannot be read, for example before initial sync.                                                                                                                                    |
| local peer                     | A peer that has opened a `mapeo/rpc` channel in `LocalPeers`; `listLocalPeers()` keeps it with status `'disconnected'` after the connection closes. This includes Hyperswarm connections once they are marked ready, not only peers on the local network.                                                                                                                                                                   |
| server                         | The `LocalDiscovery` TCP server, the caller's Fastify HTTP server, or a self-hosted server that is a project member (`$member.addServerPeer`, `$sync.connectServers`).                                                                                                                                                                                                                                                      |

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- `package.json` pins `hypercore` 10.19.0 and `corestore` 6.8.4.
- When `coreStorage` is a string, the manager builds storage with `Hypercore.defaultStorage(coreStorage, { pool })` and a `RandomAccessFilePool` of 768 file descriptors; each core's `oplog` file is opened with a lock and stays outside the pool. Each core is up to four files: `<coreStorage>/<projectId hex>/corestore/cores/<aa>/<bb>/<discovery key hex>/{oplog,tree,bitfield,data}`; `oplog` exists as soon as the core is opened, the other three once it holds blocks. The indexer keeps one bitfield file per core at `<coreStorage>/<projectId hex>/indexer/<aa>/<bb>/<discovery key hex>`, which may not be on disk until the project is closed.
- `CoreManager` calls the hypercore-internal `peer._maybeWant` so that peers send their whole bitfield, and reads `core.core.bitfield` to build `mapeo/have` messages. `CoreSyncState` also reads `core.core.bitfield`, reads `peer.remoteBitfield` and wraps `peer.onbitfield` and `peer.onrange`.
- `CoreManager.deleteOthersData` (called from `kClearData` when leaving a project, for every namespace except `auth`) removes other devices' cores with `core.purge()` and deletes their rows from `cores`.

## Tests

Run one file with `node --test test-e2e/sync.js`; see [testing.md](testing.md).

- Manager and project lifecycle: `test-e2e/manager-basic.js` (includes a snapshot hash of the storage names for a fixed root key), `project-crud.js`, `project-settings.js`, `project-leave.js`, `migration.js`, `ipc-basic.js`.
- Sync and roles end to end: `test-e2e/sync.js`, `members.js`, `manager-invite.js`, `role-update-sync-capability.js`.
- Units: `test/core-manager.js`, `test/datastore.js`, `test/data-type.js`, `test/schema.js`, `test/local-peers.js`, `test/sync/`, `test/discovery/`.
- Helpers in `test-e2e/utils.js`: `createManager(seed, t)` (temp folders, root key derived from the seed, cleanup through `t.after`), `createManagers(count, t)`, `connectPeers(managers)` (connects over 127.0.0.1 and returns a disconnect function), `waitForPeers`, `invite({ invitor, projectId, invitees })`, `waitForSync(projects, 'initial' | 'full')`, `createIpcManager`.
- Helpers in `test/helpers/core-manager.js`: `createCoreManager`, `replicate`, `waitForCores`.

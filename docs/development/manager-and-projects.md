# MapeoManager and MapeoProject

`MapeoManager` (`src/mapeo-manager.js`) is the per-device object. It holds the device keys, one SQLite "client" database shared by all projects, and the networking that is not tied to one project, and it hands out `MapeoProject` instances.
`MapeoProject` (`src/mapeo-project.js`) is one open project: its own SQLite "project" database, its hypercores (append-only logs, grouped into five namespaces and managed by `CoreManager`), and the indexing and API objects built on them.
The `projectKeys` table in the client database is the list of projects on the device and the only local copy of each project's keys. The document tables in a project database, and the `projectSettings` table in the client database, are indexes that can be rebuilt from the hypercores.
Projects are opened lazily by `getProject()`; constructing the manager opens none. [architecture.md](architecture.md) has the wider picture.

## Identifiers

| Name in code          | Value                                                                         | Where it appears                                                                                          |
| --------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| project key           | 32-byte public key of the project keypair                                     | invites, key derivation                                                                                   |
| `projectId` (private) | the project key as hex (`projectKeyToId` in `src/utils.js`)                   | `projectKeys.projectId`, `projectSettings.docId`, the `<projectId>.db` file name, the core storage folder |
| `projectPublicId`     | z-base-32 of a hash of the project key (`keyToPublicId` in `@comapeo/crypto`) | every public method argument and return value, media URLs, the `/sync/<publicId>` server URL              |
| `projectInviteId`     | a different 32-byte hash of the project key (`projectKeyToProjectInviteId`)   | `projectKeys.projectInviteId`; `InviteApi` uses it to find an existing project for an incoming invite     |
| `deviceId`            | hex of the device's identity public key (`getDeviceId`)                       | `manager.deviceId`, `project.deviceId`, `deviceSettings.deviceId`                                         |

The word `projectId` means two things. In `MapeoProject`'s private `#projectId` getter and in `projectKeys.projectId` it is the hex ID. In the public API it is the public ID: the `projectId` field returned by `listProjects()`, the first argument of the `invite-link-join-request` event, and the `inviteLinks.projectId` column (with `InviteLinksApiForProject`'s `#projectId`) all hold the public ID. Local variables named `projectId` in `src/mapeo-manager.js` are the hex ID in most methods and the public ID in `setDeviceInfo` and `#handleRedeemInviteOverInternet`.

## What each object owns

`MapeoManager` (the constructor is synchronous):

- A `KeyManager` built from the `rootKey` option (16 bytes, supplied by the app), and the `deviceId` derived from it.
- The client DB, `<dbFolder>/client.db`, or in memory when `dbFolder` is `':memory:'`. Tables are in `src/schema/client.js`: `projectKeys`, `projectSettings` (plus its backlink table), `deviceSettings` (one row), `inviteLinks`. One `IndexWriter` over its `projectSettings` table is shared by all projects.
- `#activeProjects` (public ID to instance) and `#pendingProjects` (public ID to in-flight `getProject()` promise).
- `LocalPeers`, `LocalDiscovery`, `RemoteDiscovery`, `InviteLinkRPC`, `InviteApi` (`manager.invite`), `InviteLinkJoiner` (`manager.inviteLinks`) and `InviteLinksApi` (the private store of invite links, passed to each project).
- Registration of the blob, icon and map plugins on the caller's Fastify instance under the prefixes `blobs`, `icons`, `maps`. The manager does not call `listen()` or close the instance.

`MapeoProject` (extends `ReadyResource`):

- The project DB, `<dbFolder>/<projectId>.db`. Tables are in `src/schema/project.js`: ten document tables, each with a backlink table, plus `cores`.
- `CoreManager`, an `IndexWriter` over the ten document tables, three `DataStore`s (`auth`, `config`, `data`), eleven `DataType`s, and `CoreOwnership`, `Roles`, `MemberApi`, `BlobStore`, `BlobApi`, `IconApi`, `SyncApi`, `TranslationApi`, `DataExporter`.
- Borrowed from the manager through constructor options: `keyManager`, `sharedDb` (the client DB), `sharedIndexWriter`, `localPeers`, the invite-link objects, and `getFallbackProjectInfo` (reads `projectKeys.projectInfo`).

The eleventh `DataType`, `projectSettings`, is built with `db: sharedDb` and the client schema's table. `MapeoProject` `#handleConfigEntries` sends `projectSettings` blocks to the shared index writer and every other config block to the project's own (blocks that fail to decode there are dropped). So project settings are indexed in the client DB, not the project DB.

## Keys and the `projectKeys` table

- The project keypair is random (`KeyManager.generateProjectKeypair()` in `createProject`). Its secret key exists only in the creating device's `projectKeys` row. The five namespace encryption keys (`auth`, `config`, `data`, `blobIndex`, `blob`) are random 32-byte values made in `createProject`. Invitees receive the project key and encryption keys from the invitor.
- Core keypairs are derived per device: `keyManager.getHypercoreKeypair(namespace, projectKey)` (`getCoreKeypairs` in `src/mapeo-project.js`, and the `CoreManager` constructor). The creator's `auth` core uses the project keypair itself. Namespace names are therefore inputs to key derivation, as the comment on `NAMESPACES` in `src/constants.js` says.
- `#saveToProjectKeysTable` encodes a `ProjectKeys` message (`proto/keys.proto`), encrypts it with `keyManager.encryptLocalMessage` using the first 24 bytes of the project key as nonce, and upserts on `projectId`. A manager built with a different `rootKey` over the same `dbFolder` can still `listProjects()` (which decrypts nothing), but `getProject()` rejects.
- `projectInfo` is a JSON column (`name`, `projectColor`, `projectDescription`, `sendStats`). `addProject` fills it from the invite. `createProject` does not set it, so it stays at the default `{ sendStats: false }`. `hasLeftProject` marks a left project; the row is kept after leaving.

## Opening a project: `getProject`

`getProject(publicId)` returns the cached instance, or the pending promise, or starts `#getProjectInternal`: look up the row by public ID (`NotFoundError` if absent), decrypt the keys, construct the project (`EncryptionKeysNotFoundError` if the keys message has no `encryptionKeys`), cache it, and evict it on its `close` event if it is still the cached instance.

- The two maps exist so that one process has one instance per project; a second instance would open the same SQLite file and core storage. `createProject` does not use `#pendingProjects`, and its instance enters `#activeProjects` after the settings and device-info writes, while its `projectKeys` row exists from the start.
- If the row has `hasLeftProject`, `#getProjectInternal` awaits `project[kProjectLeave]()` before caching, which completes a leave that was interrupted.
- `getProject` does not await `project.ready()`. The project constructor calls `this.ready()` itself.
- The archive-device flag (`getIsArchiveDevice()` / `setIsArchiveDevice()`, both synchronous; default from the `defaultIsArchiveDevice` constructor option, `true`) is read when the instance is constructed. `setIsArchiveDevice`, `onBackgrounded` and `onForegrounded` act on instances in `#activeProjects` only.
- Callers inside the manager that open projects as a side effect: the blob and icon HTTP routes, `setDeviceInfo`, `addProject`, `leaveProject`, and invite-link redemption.

## Creating a project: `createProject`

In order: generate keys and upsert the `projectKeys` row; construct the instance; `$setProjectSettings({ name, projectColor, projectDescription })`, which creates the settings document; `project[kSetOwnDeviceInfo]` if the device has a saved name; cache the instance; `project.importConfig({ configPath })` if `configPath` is set (default: the constructor's `defaultConfigPath`).

`importConfig` returns errors as an array and `createProject` does not use the result, so `createProject` resolves when the file is missing or invalid. `listProjects()` reports the new project as `'joined'` as soon as `createProject` resolves. Nothing removes the `projectKeys` row if a later step rejects.

## Adding a project: `addProject`

`addProject` is an arrow-function class field handed to `InviteApi`, which is its only caller outside tests.

1. If a row exists and is not marked left, throw `ProjectExistsError`. If an instance is cached (a left project still in memory), close it. If a row existed, keep its `projectSecretKey`.
2. Upsert the row with the new encryption keys, `projectInfo` from the invite, and `hasLeftProject: false`.
3. `getProject()`. If that rejects, delete the row and rethrow. Unless `invitorWroteDeviceInfo`, write this device's info into the project; errors are logged and ignored.
4. Unless `waitForSync` is `false`, await `$sync.waitForSync('initial', …)` with `errorOnNoPeers`. It rejects after 2 seconds (`DEFAULT_INITIAL_PEER_WAIT_MS` in `src/sync/sync-api.js`) if no peer's sync state has appeared, and otherwise after 45 seconds without a sync state update.

If step 4 fails and `leaveOnFail` is false (the default), the error is logged and `addProject` resolves with the public ID; the project is listed as `'joining'`. If `leaveOnFail` is true, the row is rewritten with only the `auth` encryption key and `hasLeftProject: true`, the `projectSettings` row is deleted, `project[kClearData]()` runs, and `addProject` rejects with `InitialSyncFailedError`. `leaveOnFail` and `invitorWroteDeviceInfo` are chosen by the invitor (`MemberApi.invite` in `src/member-api.js`) and arrive in the invite message. `addProject` does not import categories.

## Leaving a project: `leaveProject`

1. Rewrite the `projectKeys` row: keep only the `auth` encryption key, keep `projectSecretKey` and `projectInfo`, set `hasLeftProject: true`.
2. Delete the project's row from the client DB's `projectSettings` table.
3. `getProject()`, then `project[kProjectLeave]()`: assign the LEFT role to this device unless its role is already BLOCKED or LEFT, set `#hasLeft`, run `kClearData`. If the project was not open, `getProject()` has already run `kProjectLeave` (the row is marked left by then), so `kProjectLeave` and `kClearData` run twice on that instance.
4. Await initial sync (same 45 second inactivity timeout, but without `errorOnNoPeers`, so having no connected peer is not an error) so the role change reaches peers. A failure here is swallowed.

State afterwards:

- The `projectKeys` row and the project DB file remain. The `role` and `coreOwnership` tables keep their rows; the other document tables are emptied, and `cores` rows for the non-auth namespaces are removed.
- The instance stays in `#activeProjects` and `getProject()` keeps returning it. Rejoining goes through `addProject`, which closes it first.
- With `#hasLeft` set, the getters `observation`, `track`, `preset`, `field`, `remoteDetectionAlert`, `$blobs`, `$member`, `$translation` and `$icons` return a Proxy (`createProjectLeftMock`) in which every function-valued property is replaced by a function returning a promise rejected with `ProjectLeftError`. `$setProjectSettings`, `exportGeoJSONFile` and `exportZipFile` check `#hasLeft` themselves and reject with it. `$sync`, `$getProjectSettings` (which now returns the fallback described below), `$hasSyncedProjectSettings`, `$getOwnRole`, `$getStats` and `close` are not gated; `$importCategories` fails only because it goes through the gated getters. `#hasLeft` is set only by `kProjectLeave`. The `leaveOnFail` path in `addProject` calls `kClearData` on its own, so that cached instance is not gated: until it is closed, calls that reach the closed `config` and `data` `DataStore`s fail with those stores' own errors.

## Closing

- `project.close()` runs `_close` (MemberApi, the DataStores, BlobStore, CoreManager, then SQLite). The `close` event removes the project's `LocalPeers` listeners and evicts it from `#activeProjects`; the next `getProject()` builds a new instance.
- `manager.close()` clears invite timers, closes the invite-link store and `RemoteDiscovery`, closes every project in `#activeProjects`, then closes the client SQLite handle. It does not stop local discovery (`stopLocalPeerDiscoveryServer()` does that). A new manager can then be constructed over the same folders in the same process.

## `listProjects` and project settings

`listProjects({ includeLeft })` reads the `projectKeys` and `projectSettings` tables and opens no project. For each `projectKeys` row, in this order:

1. `hasLeftProject` and `includeLeft`: status `'left'`, with the fields of `projectInfo`.
2. Otherwise, a `projectSettings` row exists: status `'joined'`, with `createdAt`, `updatedAt`, `name`, `projectColor`, `projectDescription`, `sendStats` from the indexed document.
3. Otherwise, not left: status `'joining'`, with the fields of `projectInfo`.

- Branch 2 does not look at `hasLeftProject`. A left project is omitted from the default listing because `leaveProject` deleted its `projectSettings` row. A project created on this device and then left is listed (with `includeLeft`) without a name, because its `projectInfo` was not filled.
- `'joining'` means "no indexed settings row yet". That covers an added project whose config has not synced, and also any project for a moment after a re-index (see Database migrations).

Settings are one `projectSettings` document per project in the `config` namespace, with `docId` equal to the private project ID. `$setProjectSettings(partial)` merges the partial into the existing value and links the new version to the existing version and all its forks.
`$getProjectSettings()` does not reject: on any read error it returns `getFallbackProjectInfo()` or `{ sendStats: false }`. `$hasSyncedProjectSettings()` tells the two cases apart.
There is no update event for project settings: `DataStore` `#handleEntries` skips `projectSettings` when collecting document IDs to emit.

## Device info

- `setDeviceInfo` upserts the single `deviceSettings` row, then calls `getProject()` and `project[kSetOwnDeviceInfo]` for every project returned by `listProjects()` (joined and joining, not left), then sends the info to connected local peers unless `deviceType` is `'selfHostedServer'`. It therefore opens every non-left project, and it rejects if any of those writes rejects, after the row has been saved.
- `kSetOwnDeviceInfo` writes two `deviceInfo` documents, one with `docId` equal to the device ID and one with `docId` equal to this device's config core ID. The `getDeviceInfo` callback given to `MemberApi` reads the first and falls back to the second.
- `getDeviceInfo()` is synchronous and returns `{ deviceId, deviceType: 'device_type_unspecified' }` until a value has been saved. While there is no saved `name`, device info is not written into created or added projects and is not sent to peers on connection.

## Default categories import

The path is: constructor option `defaultConfigPath`, to the `configPath` default of `createProject`, to `project.importConfig` (deprecated; returns an error array), to `project.$importCategories({ filePath })`, to `importCategories` in `src/import-categories.js`. `$importCategories` rejects a second concurrent call with `MultipleCategoryImportsError` and maps `ENOENT` to `CategoryFileNotFoundError`.

`importCategories` works through the project's public getters, in this order: record the IDs of existing presets and fields; `reader.validate()` before any write; create the icons referenced by categories; create the referenced fields; create presets (`appliesTo` becomes `geometry`: `observation` to `point`, `track` to `line`); create translations; `$setProjectSettings({ defaultPresets, configMetadata })`; delete the presets and fields recorded at the start. Icons and translations from earlier imports are not deleted. The writes are not in a transaction, so a failure after validation leaves the documents created up to that point.

## Public API and symbol-keyed members

The package entry points and how `@comapeo/ipc` exposes the manager and projects are in [architecture.md](architecture.md) ("How it is consumed"). `MapeoProject` is exported as a type only; instances come from `manager.getProject()`. On `MapeoProject`, string-keyed members are what client code uses: the data type accessors (`observation`, `track`, `preset`, `field`, `remoteDetectionAlert`), the `$`-prefixed members (`$blobs`, `$member`, `$sync`, `$translation`, `$icons`, `$setProjectSettings`, `$getProjectSettings`, `$hasSyncedProjectSettings`, `$getOwnRole`, `$getStats`, `$importCategories`, `$originalVersionIdToDeviceId`), and the unprefixed `exportGeoJSONFile`, `exportZipFile`, `importConfig`, `deviceId`, `ready()`, `close()`. `MapeoManager` has no `$`-prefixed members.

Members that other modules or tests call, but clients do not, are keyed by exported symbols. With the `@comapeo/ipc` version installed as a devDependency, reading a symbol property on the IPC client's project object throws. The manager also calls symbol-keyed members of other modules on a project: `project.$sync[kRequestFullStop]` / `[kRescindFullStopRequest]` (`src/sync/sync-api.js`) and `project.$member[kHandleRedeemInviteOverInternet]` (`src/member-api.js`).

| Symbol (exported from)                                             | Used by                                                                                  |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `kProjectLeave` (`mapeo-project.js`)                               | manager: `leaveProject`, `#getProjectInternal`                                           |
| `kClearData`                                                       | `kProjectLeave`; manager: `addProject` with `leaveOnFail`; tests                         |
| `kSetOwnDeviceInfo`                                                | manager: `createProject`, `addProject`, `setDeviceInfo`                                  |
| `kSetIsArchiveDevice`                                              | manager: `setIsArchiveDevice`                                                            |
| `kBlobStore`                                                       | manager: the blob HTTP plugin's `getBlobStore`                                           |
| `kProjectReplicate`                                                | `replicateProject` in `src/index.js`; the project's own `MemberApi` and `SyncApi`; tests |
| `kCoreManager`, `kCoreOwnership`, `kDataTypes`, `kIsArchiveDevice` | tests only                                                                               |
| `kForceAddProjectFail` (`mapeo-manager.js`)                        | `test-e2e/invite-over-internet.js`: makes the initial sync in `addProject` fail          |

## Database migrations

`migrate()` in `src/lib/drizzle-helpers.js` wraps drizzle's SQLite migrator. It returns `'initialized database'` (no `__drizzle_migrations` table before the call), `'migrated'`, or `'no migration'`, and wraps any failure in `MigrationError`. The migration folders are constructor options (`clientMigrationsFolder`, `projectMigrationsFolder`); the repository's are `drizzle/client` and `drizzle/project`, published with the package.

- Client DB: migrated synchronously in the `MapeoManager` constructor. A failure throws out of `new MapeoManager()`. The return value is not used.
- Project DB: migrated in the `MapeoProject` constructor, so on the first `getProject()` for that project after an upgrade, not when the manager starts.

What triggers re-indexing:

- Only a project DB result of `'migrated'`. The project constructor then deletes every row of the ten document tables, deletes this project's row from the client DB's `projectSettings` table, and passes `reindex: true` to all three `DataStore`s, which index every block they hold of the `auth`, `config` and `data` cores again. The backlink tables are not cleared. Until the settings document is indexed again, `listProjects()` reports the project as `'joining'`.
- `cores`, and the client DB's `projectKeys`, `deviceSettings` and `inviteLinks`, are not touched or rebuilt.
- `'initialized database'` does not re-index: a project whose `.db` file is deleted while its core storage is kept opens with empty document tables. A client DB migration re-indexes nothing, including when it changes the `projectSettings` table.

How pending migrations are chosen and run:

- `migrate()` reads `<folder>/meta/_journal.json`, and `assertValidJournal` throws unless the top-level `version` is `'5'` and every entry has a string `tag` and a number `when`.
- The migrator applies the journal entries whose `when` is greater than the newest `created_at` in the `__drizzle_migrations` table, in one transaction. An entry whose `when` is lower than one already applied is skipped on existing databases without an error, and applied on new ones.
- `migrationFns` maps a journal `tag` to a JavaScript function. The functions for all newly applied tags run after all the SQL has been committed, not interleaved with it. On a new database every tag's function runs, against empty tables. If a function throws, `migrate()` throws, the SQL stays recorded as applied, and the function is not called on the next start. The one function in use is `'0004_glorious_shape': #migrateLeftProjects` in the manager. It runs inside the constructor before `#sqlite`, `#activeProjects`, `#localPeers` and later fields are assigned, and uses only `#db` and `#keyManager`. The project `migrate()` call passes no functions.

Adding a migration:

- Document tables are generated from `@comapeo/schema` JSON Schemas by `comapeoSchemaToDrizzleTable` (`src/schema/comapeo-to-drizzle.js`), so a new version of that package can change tables as well as an edit to `src/schema/client.js` or `src/schema/project.js`. Each document table has a `<name>_backlink` table made by `backlinkTable`.
- Each existing migration is an SQL file, a `meta/<number>_snapshot.json` and an entry in `meta/_journal.json`. `npm run db:generate:client` and `npm run db:generate:project` run `drizzle-kit generate` to produce them. Run under Node 24.22.2 on 2026-11-28, `drizzle-kit generate` stopped with `ERR_PACKAGE_PATH_NOT_EXPORTED` for both schemas while loading the schema file, without producing a migration; see [setup.md](setup.md). `drizzle/client/0001_chubby_cargill.sql` is an example of hand-written SQL. A JavaScript step is attached by adding its tag to the `migrationFns` object in the `migrate()` call.

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- The `coreStorage` constructor option is a folder path or a `(name) => RandomAccessStorage` function (`CoreStorage` in `src/types.ts`). A path becomes `Hypercore.defaultStorage(path, { pool })` with a `RandomAccessFilePool` of 768 file descriptors. The pool covers each core's `tree`, `bitfield` and `data` files and the indexer's state files; each core's `oplog` file is opened locked and outside the pool.
- Storage names are `<projectId>/corestore/…` for `CoreManager` and `<projectId>/indexer/…` for the `DataStore`s, where `<projectId>` is the private hex ID. `test-e2e/manager-basic.js` ("Consistent storage folders") asserts a hash of them.
- `kClearData` closes the `config` and `data` `DataStore`s; for `config`, `data`, `blob` and `blobIndex` it closes this device's writer core and calls `CoreManager.deleteOthersData(namespace)`, which calls `core.purge()` on every other core of the namespace and removes them from `cores`; it then calls `DataStore.unlink()` to remove indexer state and `IndexWriter.deleteSchema()` for every non-auth schema. Auth cores and this device's own writer cores are not purged.
- On construction the project calls `creatorCore.replicate(peer.protomux)` for each connected local peer and on each `peer-add`. `kProjectReplicate` calls `creatorCore.replicate(isInitiatorOrStream, { keyPair, ondiscoverykey })` and reads `noiseStream.userData` as the protomux. `_open` awaits `coreManager.ready()` and `blobStore.ready()`. The project's `BlobStore` error listener ignores errors whose message contains `REQUEST_CANCELLED`.

## Tests

- `test-e2e/manager-basic.js`, `test-e2e/project-crud.js`: create, add, list, storage names, default config, `getProject()` de-duplication.
- `test-e2e/manager-restart.js`, `test-e2e/manager-master-key.js`: restart over the same storage, the `masterKey` option.
- `test-e2e/project-leave.js`: leave, rejoin, interrupted leave, the left-flag migration.
- `test/lib/drizzle-helpers.js`, `test-e2e/migration.js`: `migrate()` results, re-index after a project DB migration.
- `test-e2e/project-settings.js`, `test-e2e/device-info.js`, `test-e2e/manager-archive-device.js`, `test-e2e/config-import.js`: settings, device info, archive flag, categories import.
- `test-e2e/ipc-basic.js`: the API over `@comapeo/ipc`. `test-e2e/worker-process.js` holds no tests; it is the worker entry that `createIpcManager` starts.

Helpers in `test-e2e/utils.js` ([testing.md](testing.md) describes them in full):

- `createManager(seed, t, overrides)`: temporary folders, a root key derived from `seed`, and a `t.after` that closes Fastify and the manager and removes the folders. `createManagers(count, t, deviceType, overrides)` also calls `setDeviceInfo` on each. `connectPeers(managers)`, `waitForPeers(managers)` and `invite({ invitor, invitees, projectId, … })` connect managers and run the invite flow that ends in `addProject`.
- `createOldManager(version, t, seed, overrides)`: a manager from an older published `@comapeo/core` (`'2.0.1'` or `'4.1.4'`, installed as aliased devDependencies) with that version's own migration folders, for upgrade tests.
- `ManagerCustodian#withManagerInSeparateProcess(fn, ...args)` runs `fn` against a manager in a child process over the custodian's storage, to test a restart. `createIpcManager(seed, t)` gives a manager in a worker thread behind a `@comapeo/ipc` client.

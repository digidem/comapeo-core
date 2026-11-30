# Cores and storage

A project's data lives in hypercores ("cores"): append-only logs, each identified by a public key and writable by one device. `CoreManager` (`src/core-manager/index.js`), one per open project, opens every core the device knows about through one Corestore and answers "which cores exist in this namespace".

- Each device has five **writer cores** per project, one per **namespace** (`auth`, `config`, `data`, `blobIndex`, `blob`). Their keypairs are derived on every start and not stored; the one exception is the project creator's `auth` writer.
- The **creator core** is the `auth` core whose public key is the project key. Every device opens it, and it doubles as the project's control channel for three extension messages.
- Other devices' cores are learnt in two steps: their `auth` core keys from an extension message, then their other four keys from each device's signed **core ownership** doc once that device has a role. Those keys are the only core keys `CoreManager` stores (the `cores` table in the project DB).
- `CoreManager` decides which cores are open. Which of them replicate with a given peer is decided by `PeerSyncController`; see [sync.md](sync.md).

## Namespaces

The five names are `NAMESPACES` in `src/constants.js`; [architecture.md](architecture.md) has the table of what each holds. The same strings are also used in:

- key derivation: `keyManager.getHypercoreKeypair(namespace, projectKey)`, so a different string gives a different writer keypair;
- the `cores.namespace` column (`coresTable` in `src/schema/project.js`);
- the enum `HaveExtension.Namespace` in `proto/extensions.proto` (a number on the wire; the generated code exposes the names as strings);
- the `coreOwnership` doc fields `<namespace>CoreId` and `coreSignatures[<namespace>]`;
- the keys of `encryptionKeys` (`EncryptionKeys` in `proto/keys.proto`) and of each role's `sync` record in `src/roles.js`.

## Writer cores and key derivation

- `keyManager.getHypercoreKeypair(namespace, projectKey)` derives an ed25519 keypair from the key manager's secret, the project key and the namespace string. A device's writer keys for a project are therefore the same on every start, and they are not written to any table.
- In `@comapeo/crypto` the signature is `getHypercoreKeypair(name, namespace)`: the parameter called `namespace` receives the project key, and `name` receives the CoMapeo namespace string.
- The exception is the device that created the project. Its `auth` writer uses the project keypair itself (`projectKey`, `projectSecretKey`), which is random and kept in that device's `projectKeys` row; see [manager-and-projects.md](manager-and-projects.md).
- `projectSecretKey` is the 64-byte ed25519 secret key. The constructor throws `InvalidProjectSecretKeyError` for any other length, and `InvalidProjectKeyError` unless `projectKey` is 32 bytes. The JSDoc on the `CoreManager` and `MapeoProject` constructors describes the secret key as 32-byte.
- The derivation is written twice: in the `CoreManager` constructor, to open the cores, and in `getCoreKeypairs` in `src/mapeo-project.js`, to give `CoreOwnership` the secret keys to sign with. No runtime check compares the two; `test-e2e/core-ownership.js` compares the `config` and `data` IDs in the ownership doc with the cores that new documents are written to.
- The Corestore is constructed with a `primaryKey` (`keyManager.getDerivedKey('primaryKey', projectKey)`), but no code in `src/` asks it for a core by name, so no core key is derived from it. Hyperdrive is given `PretendCorestore` (`src/blob-store/hyperdrive-index.js`) instead. Every drive is constructed with its `blobIndex` core key, so that core is looked up by key; the writer drive's by-name request for a blobs core gets the `blob` writer core.

## The creator core

- On the creator's device, `coreManager.creatorCore` is the `auth` writer core (the same object). On every other device it is a sixth, read-only core in the `auth` namespace, opened from the project key alone, and the device's own `auth` writer is a separate derived core. A new project therefore opens five cores on the creator and six elsewhere.
- No doc names the creator. `Roles.getRole` returns the creator role for a device that has no `role` doc and whose ownership doc has `authCoreId` equal to the project key.
- Its `'peer-add'` event is what the rest of the project treats as "this peer has the project key". Three listeners use it that way: `CoreManager` (sends pre-haves and `auth` core keys), `SyncApi` (creates the `PeerSyncController` for the peer) and `BlobStore` (sends download intents).
- `MapeoProject` attaches the creator core to each peer connection (`creatorCore.replicate(peer.protomux)` for local peers, and `kProjectReplicate`). A `PeerSyncController` exists only after that channel has opened; its constructor calls `replicate` on the creator core again, and its `#unreplicateCoreRecord` returns early for it.

## `CoreIndex`, the `cores` table and `add-core`

- `CoreIndex` (`src/core-manager/core-index.js`) is in memory only: a map from discovery-key hex to `CoreRecord` (`{ core, key, namespace }`) and a map from namespace to the writer's record. A core's **discovery key** is a hash of its public key (`discoveryKey` in `hypercore-crypto`). `CoreIndex` has no remove method.
- The `cores` table (`publicKey`, `namespace`) holds only keys added through the public `addCore(key, namespace)`, which in practice means other devices' cores. Writer cores and the creator core are not rows. The constructor reads the table synchronously; `MapeoProject` runs the project DB migrations before it constructs `CoreManager`.
- The table has no primary key or unique constraint, so the `onConflictDoNothing()` on the insert has nothing to conflict with. Duplicate rows are avoided by `#addCore` returning the existing record when the key is already in the index.
- That early return also means the first `addCore` for a key fixes its namespace. A later call with another namespace returns the first record and writes nothing.
- Records stay in the index after `close()` and after `deleteOthersData()`, so `getCores()` can return closed cores (`PeerSyncController` checks `core.closed` before replicating). Within the same `CoreManager` instance, `addCore` for a purged key returns the closed record, emits no event and writes no row.
- `'add-core'` is emitted synchronously inside `addCore`, and the cores opened in the constructor emit before a listener can exist. Each consumer therefore reads `getCores(namespace)` as well as subscribing: `DataStore` (adds the core to its indexer), `HyperdriveIndexImpl` (one Hyperdrive per `blobIndex` core), `NamespaceSyncState`, and every `PeerSyncController` (each time it enables a namespace for its peer).
- `CoreRecord.key` is usable as soon as the record exists. `coreManager.ready()` waits for the cores that were in the index when it opened, not for cores added later.
- With `autoDownload` (default `true`; `MapeoProject` does not set it), `#addCore` calls `core.download({ start: 0, end: -1 })` on every core except `blob` cores, whose downloads `BlobStore` manages. Blocks arrive only once the core is replicating with a peer, which for every core except the creator core is `PeerSyncController`'s decision.
- The lookups return different shapes: `getCoreByKey` returns the hypercore or `undefined`; `getWriterCore`, `getCores` and `getCoreByDiscoveryKey` return `CoreRecord`s.

## How other devices' cores are added

Three code paths call `addCore`.

1. **`auth` cores, from the `mapeo/project` extension message.** On each creator-core `'peer-add'`, `#sendAuthCoreKeys` sends the key of every core currently in the `auth` namespace: the creator core, the device's own writer and every key learnt so far. The receiver adds and persists each key it does not already have; this path has no role or ownership check. `'peer-add'` is the only trigger, so a key learnt while a connection is open is not forwarded over that connection.
2. **`config`, `data`, `blobIndex` and `blob` cores, from `coreOwnership` docs.** `SyncApi` `#validateRoleAndAddCoresForPeer` adds the four keys named in a device's ownership doc when `Roles.getRole` for that device returns anything other than the `NO_ROLE_ID` role (a blocked or left device passes this check). It runs for every indexed ownership doc when `SyncApi` is constructed, and again on each `coreOwnership` and `role` update. The device's own doc is skipped. All four keys are added together, so another device's `data` and `blob` cores are open and persisted whether or not data sync has been enabled.
3. **`blob` cores, from Hyperdrive.** `PretendCorestore.get` returns `getCoreByKey(key)`, or else `addCore(key, 'blob').core`. Hyperdrive calls it with the blob core key it reads from a drive's header, so a key that is not in the index at that moment is added and persisted as a `blob` core, with no role check.

There is no message for asking a peer for a core key. `PeerSyncController.handleDiscoveryKey` replicates a core that is already in the index if its namespace is enabled for that peer; otherwise it only logs (the namespace is disabled, or "Received unknown discovery key").

## Core ownership docs

- A `coreOwnership` doc lives in the `auth` namespace. Its `docId` is the device ID (the device's identity public key as hex) and it names that device's five writer cores (`authCoreId`, `configCoreId`, `dataCoreId`, `blobIndexCoreId`, `blobCoreId`, as hex public keys). This is how a core is mapped to a device: `CoreOwnership.getOwner(coreId)` serves `Roles.getAll` and `project.$originalVersionIdToDeviceId`, and `getCoreId(deviceId, namespace)` goes the other way.
- `CoreOwnership` (`src/core-ownership.js`) writes the device's own doc from its constructor when the `auth` writer core is empty, so the doc is block 0 of each device's `auth` writer core. `getOwner`, `getCoreId`, `get` and `getAll` all wait for that write first.
- The block also carries `identitySignature` and `coreSignatures[namespace]`. Each is a detached signature made with one secret key over that key's own public key.
- Every `coreOwnership` block goes through `mapAndValidateCoreOwnership` (the `mapDoc` option of the project's `IndexWriter`) before it is indexed. It requires that the block came from the core named by the doc's own `authCoreId`, checks key and signature lengths, verifies the six signatures, then removes the signatures and sets `links` to `[]`. A doc that fails throws, and `IndexWriter.batch` logs "Could not decode entry" and skips it.
- Because `links` is emptied, the indexer treats two ownership docs with the same `docId` as forks and calls `getWinner` (`src/core-ownership.js`), which keeps the one with the lower block index. It compares the indexes only, on the assumption (stated in its comment) that both docs are in the same core: only the first record written to the core is trusted.

## Encryption

- Each namespace has one 32-byte encryption key, random at project creation and shared by every device's cores in that namespace. `#addCore` passes `encryptionKeys[namespace]` to `corestore.get`.
- `encryptionKeys` is a partial record that defaults to `{}`. A core in a namespace with no key is opened unencrypted and nothing reports it. A left project is opened with the `auth` key only; see [manager-and-projects.md](manager-and-projects.md).
- A device without the key can still replicate a core; `core.get()` then returns bytes that differ from what was appended (the "encryption" test in `test/core-manager.js`).

## Extension messages on the creator core

All three are registered on the creator core in the `CoreManager` constructor. The messages are in `proto/extensions.proto`.

| Name                    | Sent                                                                                                      | On receipt                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `mapeo/project`         | by `CoreManager`, on creator-core `'peer-add'`                                                            | `addCore(key, 'auth')` for each key                                               |
| `mapeo/have`            | by `CoreManager`, on creator-core `'peer-add'` and after this device's writer cores change (next section) | emits `'peer-have'` (`namespace`, `{ coreDiscoveryId, peerId, start, bitfield }`) |
| `mapeo/download-intent` | by `BlobStore` through `sendDownloadIntents`, on creator-core `'peer-add'` and from `setIsArchiveDevice`  | emits `'peer-download-intent'` (`filter` or `null`, `peerId`)                     |

- `peerId` in both events is `peerIdFromNoise(peer.protomux.stream)`.
- `mapeo/have`: a namespace number that the receiving build does not know decodes to `'UNRECOGNIZED'` and the message is dropped. The bitfield is run-length encoded; if that decoding throws, the codec logs with `console.error` and delivers an empty bitfield.
- `mapeo/download-intent`: a `null` filter means "everything" and is sent as `everything: true`, which on decode takes precedence over the map.

## Pre-haves and `RemoteBitfield`

A **pre-have** is a `mapeo/have` message: part of one core's bitfield, labelled with the core's discovery key and namespace, sent over the creator core. It lets sync state count what a peer holds in cores that are not being replicated with that peer, including cores whose key this device does not have yet.

- Sending (`#sendHaves`): on creator-core `'peer-add'`, for every core in the index. After that, only for this device's own writer cores, on `'append'` and after `core.clear()`, debounced by 1000 ms per core and sent to every creator-core peer. Blocks downloaded into other devices' cores do not produce a new message.
- `CoreManager` keeps none of this; it emits `'peer-have'`. `NamespaceSyncState` routes the event to `CoreSyncState.insertPreHaves`, creating the per-core state from the discovery ID when the core is not known yet. `PeerState` keeps pre-haves in a `RemoteBitfield` and ORs them with the peer's live bitfield once the core is replicating with that peer.
- `src/core-manager/remote-bitfield.js` is a copy of hypercore's remote bitfield class, taken from the upstream commit named at the top of the file (not the installed version, which lacks some of its methods), with JSDoc types added. In `src/` only `PeerState` uses it, for pre-haves and for wants; it is not the object behind `peer.remoteBitfield`. `insert(start, bitfield)` returns `false` and inserts nothing when `start` is not a multiple of 32.
- `src/core-manager/bitfield-rle.js` is a copy of the `bitfield-rle` package changed to take and return `Uint32Array`s: decoded output is padded to a multiple of 4 bytes and trailing zeros are not trimmed on encode.

## Storage folders and lifecycle

- A project's core storage is under `<projectId hex>/` (`MapeoManager` `#projectStorage`). `MapeoProject` splits it into `corestore/` for `CoreManager` and `indexer/` for the three `DataStore`s.
- The `CoreManager` constructor is synchronous and does all the setup, in this order: Corestore, the five writers in `NAMESPACES` order, the creator core, the cores from the `cores` table, the three extensions, the creator-core `'peer-add'` listener.
- `close()` closes every core in the index and then the Corestore. In `MapeoProject._close` it comes after the member API, the `DataStore`s and the `BlobStore`, and before SQLite.
- `deleteOthersData(namespace)` (its JSDoc type excludes `auth`; nothing checks at runtime) purges every core in the namespace except this device's writer, then deletes all `cores` rows for the namespace. Its one caller is `MapeoProject[kClearData]`, which runs from `kProjectLeave` and from `MapeoManager.addProject` when initial sync fails with `leaveOnFail`; see [manager-and-projects.md](manager-and-projects.md).

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- **Storage type.** `CoreManager`'s `storage` option goes straight to `new Corestore(storage, { primaryKey })`. `MapeoProject` passes a `(name) => RandomAccessStorage` function (`CoreStorage` in `src/types.ts`).
- **Files on disk**, when `MapeoManager`'s `coreStorage` is a path: `<coreStorage>/<projectId hex>/corestore/primary-key` (the 32-byte `primaryKey`) and `…/corestore/cores/<d[0:2]>/<d[2:4]>/<d>/{oplog,tree,bitfield,data}`, where `d` is the core's discovery key in hex. The files are created lazily: a core that has been opened and holds no blocks has only `oplog`.
- **File-descriptor pool.** With a path, `MapeoManager` builds storage once with `Hypercore.defaultStorage(coreStorage, { pool })`, where `pool` is a `RandomAccessFilePool` (`src/core-manager/random-access-file-pool.js`) of 768 (`MAX_FILE_DESCRIPTORS`). The one pool covers all projects and the indexer's files. When it is full, opening a file suspends the file that has been open longest, not the least recently used; a suspended file's descriptor is closed and reopened on next use.
- **`oplog` is outside the pool.** `Hypercore.defaultStorage` locks files named `oplog` and creates locked files without the pool, so every open core holds one `oplog` descriptor in addition to the pooled ones. When `coreStorage` is a function it is used as given and no pool applies.
- **Unit-test storage differs.** `createCoreManager` hands a folder path straight to Corestore, which applies its own `defaultStorage` options, and the pool test in `test/core-manager.js` builds unlocked `RandomAccessFile`s by hand. Neither goes through the wrapper `MapeoManager` builds.
- **Eager want.** Sync state reads `peer.remoteBitfield` for each replicating core. On connect a hypercore peer announces only its contiguous run from block 0; the rest of its bitfield is sent in answer to a "want" (a peer holding blocks 2 and 5 of 10 shows as holding none until one is sent). `#addCore` therefore calls the internal `peer._maybeWant(0, core.length)` on each core's `'peer-add'` (skipped while the length is 0) and, for non-writer cores, on the first `'append'`.
- **Shape of `mapeo/have`.** `#sendHaves` iterates the internal `core.core.bitfield.want(0, core.length)`, which yields one `{ start, bitfield }` per existing 2,097,152-block segment, each at least 1024 words (4 KiB). A core with no blocks yields nothing, so no message is sent for it.
- **Shared page layout.** `getBitfieldWord` in `src/sync/core-sync-state.js` reads `bitfield._pages.get(i).bitfield` using `BITS_PER_PAGE` (32,768) from the vendored `RemoteBitfield`. It is applied to that class, to hypercore's `peer.remoteBitfield` and to hypercore's local `core.core.bitfield`, and relies on all three having the same page layout.
- **`core.clear` wrapper.** Hypercore emits no event on `clear()`, so `#addCore` replaces `clear` on each writer core object in the index with a wrapper that schedules the pre-have update. Hyperdrive receives those same objects from `PretendCorestore`.
- **`core.key` before ready.** `#addCore` assigns `core.key = key` (under a `@ts-ignore`), which is why `core.key` can be read before `core.ready()`. `core.discoveryKey` is `null` until then.
- **Purge.** `deleteOthersData` calls `core.purge()`, which closes all sessions of the core and unlinks its four files.
- **Block keys.** Hypercore derives each core's block encryption key from the namespace key and the core's public key.
- **Test-only replication.** `[kCoreManagerReplicate](stream)` calls `corestore.replicate(stream)`, which replicates every open core and every core opened afterwards. Nothing in `src/` calls it: `MapeoProject` attaches the creator core and `PeerSyncController` attaches the other cores one at a time with `core.replicate(protomux)` and detaches them with `unreplicate` (`src/lib/hypercore-helpers.js`), which closes that core's `hypercore/alpha` channel.

## Tests

Run one file with `node --test test/core-manager.js`; see [testing.md](testing.md). That file takes about a minute, most of it in the pre-haves test, which appends 2^22 blocks.

- `test/core-manager.js`: creator core and project key, eager remote bitfields, replication when the two ends of a stream attach their cores seconds apart (bare hypercores, no `CoreManager`), `close()`, persistence of added cores, encryption, the file-descriptor pool (counts descriptors with `lsof`), pre-haves over the creator core, `unreplicate`, `deleteOthersData()`.
- `test/core-ownership.js`: `mapAndValidateCoreOwnership` and `getWinner` as pure functions. `test-e2e/core-ownership.js`: `getCoreId` and `getOwner` on a real project.
- `test/bitfield-rle.js`, `test/remote-bitfield.js`: the two vendored modules. `test/sync/core-sync-state.js`: pre-haves in sync state (`insertPreHaves`). `test/sync/namespace-sync-state.js`: `NamespaceSyncState` over two real `CoreManager`s joined with the `replicate` helper below.
- `test-e2e/sync.js` ("shares cores"): every device ends up with every other device's cores in all five namespaces. `test-e2e/manager-basic.js` ("Consistent storage folders"): a hash of the storage names produced for a fixed root key and fixed project keys.
- `test/helpers/core-manager.js`: `createCoreManager(t, opts)` builds a `CoreManager` over in-memory SQLite with the project migrations applied, a temporary folder, random root and project keys and `autoDownload: false`, and cleans up through `t.after`.
- `replicate(cm1, cm2)` in the same file connects two managers with `kCoreManagerReplicate` and adds each side's non-`auth` writer keys to the other by hand, standing in for the ownership-doc path. `waitForCores(cm, keys)`, `getKeys(cm, namespace)`, `getAllKeys(cm)` and `hasKeys(someKeys, allKeys)` are the other exports; `createCore(t, key)` in `test/helpers/create-core.js` makes a bare hypercore.

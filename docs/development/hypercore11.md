# Hypercore 11: what to revisit when it lands

`main` runs on hypercore 10.19.0 and corestore 6.8.4. A hypercore 11 release is in preparation on
the branch `upstream/release-staging/hypercore11` (head `37f769d4`, committed 2026-09-10, package
version `8.0.0-next.3`). **This file describes that branch, not how `main` works today.** It is
a maintenance checklist: the statements in the other docs in this folder that are likely to go
out of date when that work lands.

## How to read this file

- "The branch" means `release-staging/hypercore11` in digidem/comapeo-core (`upstream/...` where
  that repository is the remote `upstream`) at `37f769d4`, read on 2026-11-28 with
  `git diff main...<branch>` and `git show <branch>:<path>`. Its oldest commit not on `main`
  dates from 2026-02-16. `main` was last merged into it on 2026-07-13, at `543d3402`
  (2026-07-08), so it lacks the 20 commits `main` has gained since, including invite over
  internet (#1254). A two-dot diff shows that newer work as deletions; the three-dot diff does
  not.
- The three-dot diff touches 30 files. 20 of them have also changed on `main` since `543d3402`,
  among them `package.json`, `src/mapeo-manager.js`, `src/core-manager/index.js` and
  `src/fastify-plugins/blobs.js`. What finally lands is not knowable from either side alone, so
  every item below is "expected", not "will".
- **(inferred)** marks statements about what hypercore 11, corestore 7 or `hypercore-storage` do
  internally. They rest on comments, tests and commit messages on the branch. The branch was not
  run for this file and those versions are not installed on `main`.
- `main`'s `package.json` version is `8.0.0-next.0`. That comes from a version-only commit
  (`bfd4f600`, #1369); `main` contains no hypercore 11 code. The tag `v8.0.0-next.0` is a
  different commit (`7abf9b9a`, on neither `main` nor the branch) whose `package.json` depends on
  hypercore 11. Tags `v8.0.0-next.1` to `.3` point at commits on the branch.
- "No diff" means the same source on both sides, not the same behaviour on top of hypercore 11.

## Expected changes at a glance

- **Versions.** hypercore 10.19.0 → 11.30.2, corestore 6.8.4 → 7.9.2, hyperdrive 11.5.3 → 13.3.2,
  hyperblobs 2.3.0 → `^2.12.1`, hypercore-crypto 3.4.2 → 3.7.0, plus a new direct dependency
  hypercore-storage 2.9.0.
- **Core storage.** A folder path or a `(name) => RandomAccessStorage` function becomes a folder
  path only, handed to `CorestoreStorage` from `hypercore-storage` (RocksDB-backed: inferred).
- **Existing data.** New module `src/migration.js`, exported as `@comapeo/core/migration.js`.
- **Bitfield exchange.** `peer._maybeWant` becomes want, bitfield and range messages sent
  directly by `forceBitfieldExchange` and `patchCoreReplicator` in `src/utils.js`.
- **Sync state.** Each peer gains a `contiguousLength`, counted as haves and (with one exception,
  under sync.md below) excluded from wants.
- **Deleting on leave.** `core.purge()` becomes a local `purgeCore` plus `compact()` on the storage.
- **Missing-block error.** In the blob route's read-stream check, the matched text
  `'Block not available'` becomes `BLOCK_NOT_AVAILABLE`.

No diff on the branch: `.nvmrc` (18), the CI Node matrix (18.x, 20.x), npm scripts, sqlite schemas
and drizzle migrations, protobuf messages, `src/roles.js`, `src/core-ownership.js`,
`src/member-api.js`, `src/invite/`, `src/local-peers.js`, `src/lib/hypercore-helpers.js`,
`src/sync/sync-state.js`, `src/core-manager/remote-bitfield.js`, `src/blob-store/index.js`.

## Checklist by doc

### architecture.md

- [ ] Version numbers for the hypercore family. On the branch five of the six dependencies listed
      under "Versions" above are exact pins; `hyperblobs` is a caret range.
- [ ] Any statement that storage is one mechanism. On the branch core data goes through
      `hypercore-storage`, while `DataStore` still hands its storage to `multi-core-indexer` 1.0.0
      (same version on both sides), which opens one `random-access-file` per indexed core under
      `<coreStorage>/<projectId>/indexer/`.
- [ ] Package entry points: the branch adds `./migration.js` (`main` has since added
      `./invite-urls.js`).
- [ ] Any list of private hypercore members in use. The branch adds more, in
      `forceBitfieldExchange` and `patchCoreReplicator` (`src/utils.js`) and in `purgeCore`
      (`src/core-manager/index.js`).

### manager-and-projects.md

- [ ] `MapeoManager` option `coreStorage`: `string | CoreStorage` becomes `string`.
      `Hypercore.defaultStorage(path, { pool })`, `RandomAccessFilePool` and
      `MAX_FILE_DESCRIPTORS = 768` leave `src/mapeo-manager.js`.
- [ ] Per-project storage: function wrappers in `src/mapeo-manager.js` and
      `src/mapeo-project.js` become `path.join` calls. The folder names (`<projectId>`,
      `corestore`, `indexer`) are unchanged. With a path, the pool on `main` covers each core's
      tree, bitfield and data files and the indexer files, but not the oplog files, which are
      opened locked and unpooled; on the branch nothing pools the indexer's files.
- [ ] Data migration, a new topic. Nothing else in `src/` imports `src/migration.js`. It exports
      `checkShouldMigrate`, `migrateStorage`, `needsMigration`, `listProjectsFromStorage`,
      `storageForProject`, `makeDefaultCorestoreStorage`, `AVAILABLE_SPACE_MULTIPLIER` and three
      `MIGRATION_REASON_*` constants. The first two take the folder given to `MapeoManager` as
      `coreStorage`. A project counts as needing migration when `<project>/corestore/cores`
      exists. `checkShouldMigrate` compares caller-supplied free space with 1.5 times the
      largest single core of each such project. `migrateStorage` reports progress per core and
      returns a result for each project that needed migrating, with failures captured as
      `{ migrated: false, error }`.
- [ ] Whether a host app has to call `migrateStorage` before constructing `MapeoManager` on old
      data is not settled by the code. `MapeoManager` does not call it, and the branch's
      `test-e2e/migration.js` test "migrations pick up values that were not previously understood"
      opens storage written by `@comapeo/core@2.0.1` without calling it.
- [ ] Leaving a project: `MapeoProject[kClearData]` has no diff, but
      `CoreManager.deleteOthersData` beneath it changes (see cores-and-storage.md).

### cores-and-storage.md

- [ ] Constructor: `new Corestore(storage, { primaryKey })` becomes
      `new Corestore(new CorestoreStorage(path), { primaryKey, unsafe: true })`. `CoreManager`
      keeps the `CorestoreStorage` handle. No comment on the branch explains `unsafe`.
- [ ] Opening a core: `corestore.get({ keyPair, encryptionKey })` becomes
      `get({ key, keyPair, encryption: { key } })`, with a comment that `keyPair` alone does not
      produce the right core key. The `core.key = key` assignment before ready is removed.
- [ ] `main`'s on-disk layout `cores/<aa>/<bb>/<discoveryKey>/` with four files per core (oplog,
      tree, bitfield, data). No test on the branch asserts the new layout.
- [ ] Eager bitfield request: both `peer._maybeWant` call sites become
      `forceBitfieldExchange(core, peer)`, which sends a want per 128 × 1024 blocks up to
      `core.length`, then the whole local bitfield, then a range for the local contiguous length.
      `patchCoreReplicator(core)` is applied to every core `CoreManager` opens; it wraps
      `core.replicator.onhave` and re-sends each non-drop "have" as a range to all peers.
- [ ] `deleteOthersData`: `purgeCore` deletes tree nodes, blocks and the head record, clears the
      bitfield, then closes all sessions and the core; `compact()` runs afterwards. Its docstring
      says it is pending holepunchto/hypercore#788. Purged core objects end up closed; the
      branch's test re-creates the `CoreManager` to use them again.
- [ ] `src/core-manager/random-access-file-pool.js` has no importer on the branch, and the
      `CoreStorage` type in `src/types.ts` is named only in two `@import` comments (the
      `CoreStorage` in `types/hypercore-storage.d.ts` is an unrelated type).
- [ ] Untouched in `src/core-manager/index.js`: the `core.clear` wrapper, `#sendHaves` reading
      `core.core.bitfield.want`, the three `mapeo/*` extensions, the sqlite `cores` table.

### data-model.md

- [ ] The indexer storage `MapeoProject` passes to `DataStore`: a function on `main`, a directory
      string on the branch. `DataStore` accepts either on both sides.
- [ ] Two changes ride on the branch without being about hypercore. `DataStore.write` and
      `writeRaw` throw `DataStoreClosedError` (`DATA_STORE_CLOSED_ERROR`, status 503) after
      `close()`, and a second `close()` returns early. `DataType[kCreateOrUpdateWithDocId]`
      returns the existing doc without writing when none of the supplied fields differ.

### sync.md

- [ ] Any statement that sync state is computed from bitfields alone. On the branch
      `PeerState.contiguousLength` is ORed into `have()` / `haveWord()` and masked out of
      `wantWord()`. `want()` applies it only while the peer state "wants everything" (no wants
      bitfield); with a wants bitfield it returns that bit unmasked. Local state re-reads
      `core.contiguousLength` when the core becomes ready and on each `getState()`; remote state
      copies `peer.remoteContiguousLength` on peer-add, after `core.update({ wait: true })`, and
      inside the `onbitfield` / `onrange` wrappers. A test comment on the branch gives the
      reason: native replication shares only the contiguous length on connect and sends
      bitfields only in response to wants (inferred).
- [ ] `PeerSyncController.dispose()` is named `close()` on the branch. Next to its call in
      `src/sync/sync-api.js`, `main` derives the peer ID with `peerIdFromNoise(protomux.stream)`
      where the branch, lacking that later `main` change, has `keyToId(peer.remotePublicKey)`.
- [ ] Cross-version sync: `test-e2e/cross-version-sync.js` has no diff, so on the branch it pairs
      the hypercore 11 code with `@comapeo/core@2.0.1`.

### roles-and-invites.md

- [ ] No role, ownership, member or invite source file is in the diff. The branch does not
      include invite over internet: it has no `src/invite/invite-link*.js`,
      `src/invite/invite-urls.js` or `src/role-ids.js`.
- [ ] Any mention of `core.purge()` in the leave flow.

### blobs-and-http.md

- [ ] `PretendCorestore.get` in `src/blob-store/hyperdrive-index.js` gains a `keyPair` option
      shape, null guards on `key`, `keyPair` and `publicKey`, and `in` checks on `name`.
- [ ] `Downloader` ignores errors whose `code` is `REQUEST_CANCELLED`.
- [ ] `src/fastify-plugins/blobs.js`: the exact-message check on the blob read stream becomes
      `.message.includes('BLOCK_NOT_AVAILABLE')`. `main` still has the exact check there, and
      has since added `isBlockNotAvailableError` for the entry lookup in the same file, which
      accepts either that error code or a message starting `Block not available`.

### testing.md

- [ ] `test/core-manager.js` loses "poolSize limits number of open file descriptors" and the
      file-counting "deleteOthersData()", and gains "createCore helper eagerly shares sparse
      bitfields" and "deleteOthersData leaves purged cores usable after re-opening storage".
- [ ] "Consistent storage folders" in `test-e2e/manager-basic.js` is `test.skip` on the branch.
      Added: three contiguous-length tests in `test/sync/core-sync-state.js`, and five storage
      migration tests in `test-e2e/migration.js` that write old-format data with
      `createOldManagerOnVersion2_0_1`.
- [ ] `createCore` in `test/helpers/create-core.js` gains peer-add and first-append hooks that
      send the local bitfield from the contiguous length upwards, and applies
      `patchCoreReplicator`.
- [ ] In-memory storage: `test-types/data-types.ts` switches from `new RAM()` to a temporary
      directory. `DataStore` unit tests still pass `() => new RAM()` on the branch.

### setup.md

- [ ] Node version statements are unaffected by the diff. `hypercore-storage` brings in
      `rocksdb-native` 3.17.0 (inferred: a native addon).
- [ ] `sodium-universal` goes from `^4.0.0` to `^5.0.1`; `@digidem/types` goes from
      `dependencies` `^2.3.0` to `devDependencies` `^2.4.1`.
- [ ] Types: new `types/hypercore-storage.d.ts` and `types/hypercore-storage-migrations.d.ts`.
      The branch adds `protomux`, `streamx` and `ready-resource` entries to `paths` in
      `tsconfig.json`; the `protomux` and `ready-resource` targets are not in the branch's tree.
- [ ] Package version and release line (see "How to read this file").
      `.github/workflows/release.yml` has changed on both sides: the branch has no job-level
      `if:` and names the release action by tag; `main` has an `if:` and pins a commit.

### AGENTS.md

This checklist was written without reading `AGENTS.md`. Things to look for there:

- [ ] Hypercore-family version numbers, the package version, and mentions of the `coreStorage`
      option, in-memory storage in tests or the file-descriptor pool.
- [ ] Links to this file and to "Hypercore 10 specifics" sections in the other docs.

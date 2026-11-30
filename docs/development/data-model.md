# Data model: DataStore, DataType, IndexWriter and the SQLite index

Every create, update and delete appends a new block (one encoded document version) to a hypercore
(an append-only log, "core" below); nothing is edited or removed. SQLite holds a derived index with
one row per `docId`: the version that currently wins. `DataStore` (one per namespace, a named group
of cores) appends to this device's writer core and feeds blocks from every core in the namespace to
an `IndexWriter`, which decodes them and writes rows. `DataType` (one per schema) is the CRUD API:
writes go to the `DataStore`, reads come from SQLite.

## Pieces and wiring

`DataStore` (`src/datastore/index.js`) wraps a `MultiCoreIndexer` (package `multi-core-indexer`);
`IndexWriter` (`src/index-writer/index.js`) wraps one `SqliteIndexer` (`@mapeo/sqlite-indexer`) per
table. The `MapeoProject` constructor builds three `DataStore`s, one `IndexWriter` and eleven
`DataType`s (`src/datatype/index.js`). The `blobIndex` and `blob` namespaces have no `DataStore`.

| Namespace | Schemas (`NAMESPACE_SCHEMAS` in `src/constants.js`)    | Indexed into          |
| --------- | ------------------------------------------------------ | --------------------- |
| `auth`    | `coreOwnership`, `role`                                | project DB            |
| `config`  | `preset`, `field`, `icon`, `deviceInfo`, `translation` | project DB            |
| `config`  | `projectSettings`                                      | client DB (see below) |
| `data`    | `observation`, `track`, `remoteDetectionAlert`         | project DB            |

- Project DB: one SQLite file per project. One `IndexWriter` covers its ten doc tables and serves
  all three `DataStore`s; `getWinner` and its `mapDoc` check are in `src/core-ownership.js`.
- Client DB: one per device. Its `projectSettings` table has a row per project whose settings doc
  is indexed, `docId` being the projectId; `MapeoManager.listProjects` reads it without opening
  projects. `MapeoManager` creates a second `IndexWriter` for it, and `MapeoProject`
  `#handleConfigEntries` sends `projectSettings` blocks there. `getMany()` on the `projectSettings`
  `DataType` selects every project's row, and rejects with `NotFoundError` once another project
  on the device has a row (the `createdBy` lookup below fails for the other project's core).
- Tables (`src/schema/project.js`, `src/schema/client.js`) are generated from the `@comapeo/schema`
  JSON schemas: a column per top-level property (objects and arrays as JSON text), an extra `forks`
  column, and a `<name>_backlink` table. `new IndexWriter` throws if the tables do not exist.

## Document identity and versions

- `versionId` is `<hex discovery key of the core>/<block index>`. It is not stored in the block;
  `decode()` derives it from where the block lives. Indexer entries carry the core public key, so
  `IndexWriter.batch` and `DataStore` apply `discoveryKey()` first. `#handleConfigEntries` does
  not: the translation docs it decodes for `TranslationApi.index` have a wrong `versionId`, which
  `index` does not read.
- `docId` is constant across versions and is encoded as hex. `create()` uses 32 random bytes.
  Fixed docIds: `coreOwnership` and `role` use the deviceId; `deviceInfo` uses the deviceId and, as
  a second doc, the device's config core key; `projectSettings` uses the projectId; `translation`
  uses `hashObject` (`src/utils.js`) of the value without `message`.
- `links`: the versionIds this version replaces; `[]` for a create. A head is a version that no
  indexed version links to. `forks` is not part of the document: it exists only on the SQLite row
  and lists other heads of the docId, which lost to the row's version. It can omit heads and
  depends on indexing order (see the index path below).
- `originalVersionId`: the first version's versionId. A create stores none: decode sets it to the
  block's own versionId when the block has none and `links` is empty, and throws when it has none
  and `links` is not empty. `update()` copies it and `createdAt` from the first linked version.
- `createdBy` / `updatedBy`: not stored. `DataType` adds them on read by mapping the core in
  `originalVersionId` / `versionId` to a deviceId (`MapeoProject.$originalVersionIdToDeviceId`,
  which reads the `coreOwnership` index); the `coreOwnership`, `role` and `deviceInfo` DataTypes
  are built without that lookup. When the core named by a row's `originalVersionId` or `versionId`
  is not in this project's `CoreManager`, or has no indexed `coreOwnership` doc, `getByDocId` for
  that doc and `getMany` for the DataType reject with `NotFoundError`: the `try`/`catch` around
  the lookup in the constructor returns the promise without `await`, so it catches nothing.

## Write path, deletion and read-after-write

`create(value)` → `[kCreateWithDocId]`: validate, build the doc, `DataStore.write`, then return
`getByDocId(docId)`; called with a fixed docId it first rejects with `DocAlreadyExistsError` if a
row exists. `update(versionId | versionId[], value)` writes a version whose `links` are the ids
passed. `delete(docId)` writes a copy of the current row with `deleted: true` and
`links: [versionId, ...forks]`; no block or row is removed.

`DataStore.write(doc)`: check the schema belongs to the namespace, `encode`, append to the writer
core, then wait until the indexer has processed that block, so the SQLite row is written before
`write()` resolves (read-after-write). `writeRaw` (icon image bytes, `src/icon-api.js`) appends to
the config writer core without waiting for the indexer; `#handleConfigEntries` drops, without a
log, blocks whose schema prefix it cannot read and `translation` blocks that fail to decode.

- `create`, `update` and `delete` return the index's current winner for the docId, which can
  differ from the version just written (for example when another head has a later `updatedAt`).
- Updating from a versionId that is not a current head creates a fork. Passing
  `[versionId, ...forks]` merges the listed forks, as `delete()`, `Roles.assignRole` and
  `$setProjectSettings` do; `[kCreateOrUpdateWithDocId]` and `TranslationApi.put` link one version.
- `update()` does not set `deleted`, so updating a deleted doc produces a non-deleted version.

## What is validated where

- JSON schema (`validate`): `[kCreateWithDocId]` only, so not on `update()` or `delete()`.
- Schema belongs to the namespace: `DataStore.write` only (`InvalidDocSchemaError`).
- Links exist locally with the same schema and docId: `#validateLinks`, on `update()` only.
- `coreOwnership` signatures and core: `mapAndValidateCoreOwnership`, as `mapDoc` at index time.

At index time a block that fails to decode, or for which `mapDoc` throws, is logged and skipped; a
schema with no table in that `IndexWriter` is skipped without a log. The index path (decode,
`mapDoc`, `SqliteIndexer`) consults neither roles nor the namespace map: a `role` block in a `data`
core is indexed into the `role` table. `encode` drops properties the schema does not define.

## Index path and how the winner is chosen

`MultiCoreIndexer` reads blocks that are present locally and calls `batch` with arrays of entries
`{ key, index, block }`, at most 100 each (its default `maxBatch`) and often fewer: a scratch run
saw one per call. `IndexWriter.batch` groups docs by schema and calls `SqliteIndexer.batch` once
per schema, each a synchronous SQLite transaction. Per doc, `SqliteIndexer`:

1. records each of `doc.links` in the backlink table, and removes them from the row's `forks`;
2. skips the doc if its own versionId is in the backlink table (something already replaces it);
3. writes it with `forks: []` if there is no row, or if the row's version is now replaced;
4. otherwise calls `getWinner(existing, doc)`; the loser's versionId is appended to `forks`.

`defaultGetWinner`: later `updatedAt` wins (string comparison of ISO timestamps, so device clocks
decide); on a tie the greater `versionId` string wins. `mapAndValidateCoreOwnership` sets `links`
to `[]`, so every `coreOwnership` doc for a docId is a head. `getWinner` in `src/core-ownership.js`
picks the lower block index when both arguments have `schemaName: 'coreOwnership'`, but
`SqliteIndexer` passes the existing row with only `docId`, `versionId`, `links`, `forks` and
`updatedAt`, so calls from the indexer fall through to `defaultGetWinner`.

- Because of step 2, a linear history gives the same row in any indexing order.
- Step 3 writes `forks: []`. A version that links only the winner therefore empties `forks` while
  the other heads are still unreplaced in their cores; such a head is listed again when a later
  version of it is indexed.
- Indexing a head whose row already holds that version adds the row's own versionId to `forks`.

## Reading

- `getByDocId`, `getMany`, `update`, `delete`, `[kCreateOrUpdateWithDocId]` and `[kSelect]` first
  await `indexer.idle()`, so they wait for all pending indexing in the DataType's namespace. After
  `DataStore.close()` they reject with a plain `Error` ("Cannot await idle after closing").
- `getByDocId` and `[kSelect]` include deleted docs; `getMany` omits them unless `includeDeleted`.
- `getByVersionId` reads the block from the core, not SQLite: it does not wait for the indexer,
  works for any locally present version, and its result has no `forks` property.
- `valueOf` in `src/utils.js` strips `createdBy`/`updatedBy`; the `@comapeo/schema` one keeps
  them, and `validate` rejects its result for a doc read through a `DataType`.

## Events

- `DataStore` emits `<schemaName>` with a non-empty `Set<docId>` each time its indexer becomes
  idle, for schemas of its namespace that have a listener at that moment; docIds collected for
  other schemas are discarded. The set holds every doc the `IndexWriter` accepted since the
  previous idle, whether or not it became the winner.
- `DataType` emits `updated-docs` with the current rows for those docIds (deleted docs included,
  no translations). Once a second listener has been added to a `DataType`, each listener is called
  twice per change, also after all are removed and one is added again. If a `createdBy` lookup
  rejects (see above), nothing is emitted and the rejection is unhandled.
- `projectSettings` has no events: `#handleConfigEntries`, `DataStore` and `DataType` each skip it.
- `CoreOwnership` and `Roles` re-emit their schema's `DataStore` event as `update`.

## Translations

`translation` docs refer to a target with `docRef: { docId, versionId }`. `TranslationApi`
(`src/translation-api.js`) keeps an in-memory map of language code → translated schema names,
filled at construction and by `#handleConfigEntries` as blocks are indexed; `get()` returns `[]`
without querying when the map has no entry, and does not filter on `deleted`, so a deleted
translation is still applied. `lang` on `getByDocId` / `getMany` / `getByVersionId` applies
translations only on DataTypes built with `getTranslations` (`preset` and `field`). The lookup uses
the doc's own `versionId`, so translations written for an earlier version of it no longer apply.

## Reindexing and adding a data type

When the project DB migration reports `'migrated'`, the `MapeoProject` constructor deletes all rows
of the ten doc tables and the project's `projectSettings` row, and passes `reindex: true` to each
`DataStore`, which discards the indexer's record of processed blocks. Backlink tables are kept. A
client DB migration reindexes nothing; see [manager-and-projects.md](manager-and-projects.md).

Places that name each data type (found by following `remoteDetectionAlert`):

1. `@comapeo/schema`: JSON schema, protobuf, `encode`/`decode`/`validate`.
2. `src/constants.js` `NAMESPACE_SCHEMAS`: which namespace it is written to.
3. `src/schema/project.js`: the table, exported as `<schemaName>Table` (the name pattern the
   `MapeoDocTables` type in `src/datatype/index.js` selects on), and its backlink table;
   `test/schema.js` fails if a `@comapeo/schema` doc type lacks either.
4. `drizzle/project/`: a migration; `npm run db:generate:project` is the script for generating
   one, and currently fails with `ERR_PACKAGE_PATH_NOT_EXPORTED` (see [setup.md](setup.md)). A new
   field on an existing project DB type touches 1 and 4; the migration triggers the reindex.
5. `src/mapeo-project.js`: the table import, `indexedTables`, the `#dataTypes` entry, and a public
   getter wrapped in `createProjectLeftMock`; `src/types.ts`: the `…DataType` alias.

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- `DataStore.read` / `readRaw` and `multi-core-indexer` use `core.get(index, { wait: false })` and
  treat a `null` result as "not downloaded"; the indexer also relies on the core's `append` and
  `download` events. `DataStore.write` takes the block index from `append()`'s `{ length }`.
- The indexer's record of processed blocks is one bitfield file per core, created through the same
  `coreStorage` random-access-storage factory as the cores, under `indexer/` beside `corestore/`.
- A `DataStore.write` started after `DataStore.close()` appends its block and does not settle, so
  neither do `create` and `[kCreateWithDocId]`. `[kCreateOrUpdateWithDocId]` writes a new version
  on every call, changed or not. Neither depends on hypercore; both differ on the release branch.

## Tests

- Unit: `test/data-type.js` (its local `testenv(t)` wires `DataStore`, `IndexWriter`, `DataType`
  and `TranslationApi` by hand over real cores and in-memory SQLite), `test/datastore.js`,
  `test/core-ownership.js` (`getWinner` called directly), `test/schema.js`,
  `test/translation-api.js`. No `IndexWriter` file.
- E2E, all under `test-e2e/`: `project-crud.js` (CRUD, `updated-docs`, "delete forks"),
  `members.js` ("assignRole() with forked role"), `migration.js` (reindex), `translation-api.js`.
- Helpers: `createCoreManager`, `replicate` (`test/helpers/core-manager.js`); e2e: [testing.md](testing.md).

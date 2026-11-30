# CoMapeo Core

`@comapeo/core` is the storage, sync and API library behind the CoMapeo apps: offline-first, peer-to-peer, no UI. It is JavaScript ES modules with JSDoc types checked by `tsc`. Nothing is compiled; the package ships `src/` as-is, type declarations in `dist/`, and the SQL migrations in `drizzle/`.

This file is the short version. The detail is in `docs/development/`; the table at the end says which doc to open for which change. Open the matching doc before changing code in that area: several parts of this codebase do not work the way their names suggest.

## Commands

```sh
npm ci                                   # better-sqlite3 is native: re-run after switching Node major
npm run lint                             # eslint, about 1 s
npm run type                             # tsc over src, test, test-e2e; no emit
node --test test/core-ownership.js       # one unit test file
node --test test-e2e/project-crud.js     # one end-to-end file
node --test --test-name-pattern="getWinner" test/core-ownership.js
npx prettier --check src/roles.js        # the files you changed
npm test                                 # everything; several minutes
```

- CI runs `npm test` on Node 18 and 20, so code in `src/` has to run on Node 18.
- On macOS use Node 20 or later, whatever `.nvmrc` says: on Node 18 `sodium-native` fails to load with `conditions.with is not a function`.
- The pre-commit hook runs eslint and `prettier --check` on staged files. It does not type-check or run tests.
- `docs/` is ignored by Prettier and ESLint.
- Generated and checked in; edit the source, not the output: `src/generated/` (from `proto/*.proto` with `npm run protobuf`, which deletes `src/generated/` before regenerating), `drizzle/` (from `src/schema/` with `npm run db:generate:project` or `:client`, which fail today; see `docs/development/setup.md`), `src/intl/iso639.js`.

## Mental model

- One `MapeoManager` per device owns the identity keys, a **client DB** (`client.db`) and peer connections. It creates one `MapeoProject` per open project.
- A project's data lives in append-only hypercores ("cores") in five **namespaces**: `auth`, `config`, `blobIndex`, `data`, `blob`. Each device has one writer core per namespace per project.
- The cores are the source of truth. Each project has a SQLite **project DB** that is an index built from the cores. Documents are written by appending to a core and reach SQLite only through the indexer; list reads and reads by `docId` come from SQLite.
- Sync replicates cores between devices, per namespace. **Initial** sync (`auth`, `config`, `blobIndex`) runs with every connected peer unless the app has called `onBackgrounded()`; until a peer's role is known only `auth` syncs. **Data** sync (`data`, `blob`) runs only while both devices have called `project.$sync.start()`, and only after initial sync with that peer has finished.
- The apps use `MapeoManager` and `MapeoProject` over IPC (`@comapeo/ipc`). Every string-named method on them, and on objects they expose, is callable by the app. Members keyed by exported `kSomething` symbols are internal to `src/` and tests.

## Things that are easy to get wrong

- **`projectId` has two meanings.** Inside `src/` it is usually the project key as hex (used for the DB file name and storage folder). In the public API (`createProject`, `getProject`, `listProjects`) it is the public ID, a hash of the key. In `src/mapeo-manager.js` the public one is named `projectPublicId`.
- **`projectSettings` is not in the project DB.** It is a document in the project's `config` core, indexed into one table in the client DB shared by all projects.
- **A project syncs only while a `MapeoProject` instance for it exists**, that is, after `getProject()` has been called for it. Replication is set up in the constructor.
- **Core does not discover peers.** There is no mDNS here. The app finds peers and calls `connectLocalPeer()`. Hyperswarm is used for invite links only.
- **Roles gate only two things: assigning a role (`Roles.assignRole`, checked on the device doing the assigning) and which namespaces sync with a peer.** No role is checked when any other document is written or when a document is indexed. The per-document-type flags in `src/roles.js` (`Role.docs`) are not read anywhere.
- **A create, update or delete returns the document as re-read from SQLite**, which is the current winning version, not necessarily the version just written.
- **`update()` does not run schema validation; `create()` does.** An invalid value passed to `update()` is either stored as given or fails in the encoder with a plain `TypeError`.
- **`waitForSync()` resolves immediately when no peers are connected** (with `errorOnNoPeers: true` it rejects instead), and it never starts data sync.
- **Sync state `want` and `wanted`:** on a remote device's entry, `want` is what that device wants from us, `wanted` is what we want from it.
- **A left project still exists.** Its `projectKeys` row and `auth` data are kept and it can still be opened; most accessors then reject with `ProjectLeftError`. `listProjects()` omits it unless `includeLeft: true` is passed.
- **The Fastify server is not started by core.** The manager registers routes; the caller calls `listen()`.
- **A peer's device ID is not always its Noise public key.** Hyperswarm connections use a separate keypair and prove the device identity in a handshake. `peerIdFromNoise(stream)` in `src/lib/noise-secret-stream-helpers.js` returns the device ID for either kind of connection.
- **Only `MapeoManager` constructs a `MapeoProject`.** `getProject()` caches instances so that one instance owns a project's storage.

## Compatibility with deployed devices

Devices in the field run older versions and must keep syncing with newer ones, and data on disk must keep opening. These are fixed for that reason:

- Namespace names (`src/constants.js`) are inputs to key derivation. Renaming one changes that namespace's writer core key on every device.
- Protocol and extension name strings (`mapeo/rpc`, `mapeo/project`, `mapeo/have`, `mapeo/download-intent`, `comapeo/auth`, `comapeo/invite`) are wire identifiers. The ones that say `mapeo/` are not leftover branding to tidy up.
- Protobuf messages in `proto/` change by adding fields; existing field numbers, field types and enum values stay.
- Migrations already released under `drizzle/` are not edited; a schema change adds a new migration.

## Hypercore 11 is coming

`main` is on hypercore 10 and corestore 6. A release based on hypercore 11 is being prepared on another branch and changes storage and parts of sync. Sections headed "Hypercore 10 specifics" in the docs describe `main` today. `docs/development/hypercore11.md` lists what is expected to change; it does not describe how `main` works.

## Where to read more

All paths are under `docs/development/`.

| Before changing...                                                                                                        | Read                      |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| something and unsure which area it belongs to (overall shape, map of `src/`, glossary)                                    | `architecture.md`         |
| `MapeoManager`, `MapeoProject`, creating, joining or leaving projects, project settings, categories import, DB migrations | `manager-and-projects.md` |
| `CoreManager`, namespaces, key derivation, core ownership, storage on disk                                                | `cores-and-storage.md`    |
| data types, `src/schema/` and tables, indexing, forks, translations, how documents are written and read                   | `data-model.md`           |
| peer connections, `LocalPeers`, messages in `proto/rpc.proto`, sync state, replication                                    | `sync.md`                 |
| roles (`src/roles.js`), members, invites, invite links, server peers                                                      | `roles-and-invites.md`    |
| blobs and which blobs get downloaded, icons, the HTTP routes, maps, data export                                           | `blobs-and-http.md`       |
| adding an event emitter or a new event (conventions only; events are listed in each area's doc)                           | `events.md`               |
| tooling, generated code, protobuf generation, CI, releases                                                                | `setup.md`                |
| tests: layout, helpers, running one test                                                                                  | `testing.md`              |

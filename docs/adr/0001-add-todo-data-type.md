# 1. Add `todo` as a first-class data type

## Status

Proposed. Not yet implemented.

## Context

This is a personal fork (branch `todo-type`) used by [`core-to-do`](https://github.com/ErikSin/core-to-do), a personal, offline-first, p2p-synced to-do app. It depends on [`comapeo-schema`](https://github.com/ErikSin/comapeo-schema) (also forked, branch `todo-type`, already merged there — see its `adr/0001-add-todo-data-type.md`), which now defines a `Todo_1` proto message and `todo` JSON schema alongside the existing types.

`DataType` in this package is a generic class parameterized by a Drizzle table schema (`new DataType({ table, db, dataStore, ... })`) — `observation`, `track`, `preset`, etc. are just existing instances of it, hardcoded into `MapeoProject`'s constructor (`src/mapeo-project.js:350`). There's no public extension point for a third-party consumer to add a new one, but this is a personal fork of a repo we maintain, not a third-party workaround — adding `todo` here follows the exact same pattern as every other type already does.

This is distributed to `core-to-do` as a git dependency, not published to npm.

## Decision

Add `todo` as a new `DataType` instance, in the `data` namespace (alongside `observation`/`track`/`remoteDetectionAlert` — it's user-generated content that accumulates and syncs during normal sync, not deployment config or identity/auth data).

### Changes

1. **`package.json`** — repoint the `@comapeo/schema` dependency at `github:ErikSin/comapeo-schema#todo-type` (currently pinned to the real npm `2.3.0`).
2. **`src/constants.js:21-30`** — add `'todo'` to the `data` array in `NAMESPACE_SCHEMAS`.
3. **`src/schema/project.js`** — add `todoTable` / `todoBacklinkTable`, mirroring the existing `observationTable`/`trackTable` definitions.
4. **Drizzle migration** — run `npm run db:generate:project`; commit the generated `drizzle/project/000N_*.sql` and its `drizzle/project/meta/*` entry together (this repo's own `AGENTS.md` requires both be committed together).
5. **`src/types.ts`** — import `Todo`/`TodoValue` from `@comapeo/schema` and `todoTable` from `./schema/project.js`; add a `TodoDataType` type alias mirroring `ObservationDataType`.
6. **`src/mapeo-project.js`** — four edits in one file:
   - import `todoTable` alongside the other table imports,
   - add it to the `indexedTables` array (`src/mapeo-project.js:249`) — **easy to silently miss**: skipping this causes no error, `todo` docs still replicate and decode fine, they just never get written to SQLite, so nothing shows up in queries,
   - add `todo: new DataType({ dataStore: this.#dataStores.data, table: todoTable, db, getDeviceIdForVersionId })` to `this.#dataTypes` (`src/mapeo-project.js:350`),
   - add a `get todo()` getter (`src/mapeo-project.js:717`), mirroring `get observation()`/`get track()`.

### Not required

- No changes to `@comapeo/ipc` — it's a generic, reflection-based RPC proxy (`rpc-reflector`) with no hardcoded type list; `get todo()` is picked up automatically once it exists on `MapeoProject`.
- No `dist/` commit needed here (unlike the `comapeo-schema` fork) — this package's runtime entry (`src/index.js`) is plain source JS, not a build artifact. Only its `.d.ts` type declarations would be missing without a build, which is an acceptable gap for this fork.
- No RPC/wire protocol version bump — unknown `dataTypeId`s are silently skipped by `IndexWriter.batch()` on older peers that haven't upgraded yet (verified in `src/index-writer/index.js`), and sync replicates per-namespace, not per-doc-type. An old peer just won't index `todo` docs until it upgrades; it won't break.

### Deferred / optional

- `src/data-exporter.js` and the `dataTypeToGeometry` map in `src/import-categories.js` only matter if `todo` should be exportable or needs default-preset/geometry handling — not needed for `todo` to exist and sync.
- `@mapeo/mock-data` (used by `test-e2e/project-crud.js` and `project-leave.js` for fixture generation) likely doesn't know how to generate `todo` fixtures. Hand-written e2e fixtures work without it; full e2e mock-data coverage may need a separate update to that package. Not resolved yet.

## Consequences

- `core-to-do` gets a real `todo` `DataType`, synced the same way `observation`/`track` are — not a workaround modeling todos as tagged observations.
- This fork now carries a small, additive diff against `digidem/comapeo-core` (`upstream` remote already configured) to keep in mind when pulling in future upstream changes.
- `package.json`'s `@comapeo/schema` dependency points at a fork, not the real npm package — anyone building this app needs both forks, not just this one.

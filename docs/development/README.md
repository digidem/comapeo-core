# Developing CoMapeo Core

One line per document: open the one that matches what you are about to change.

- [architecture.md](architecture.md): read first for the overall shape of the library and how the main classes fit together.
- [manager-and-projects.md](manager-and-projects.md): read when changing `MapeoManager`, `MapeoProject`, project creation, joining or leaving, the construction and close order, or when database migrations run.
- [cores-and-storage.md](cores-and-storage.md): read when changing `CoreManager`, core namespaces, key derivation or how core storage is laid out on disk.
- [data-model.md](data-model.md): read when changing datatypes, the schema and SQLite tables, indexing and reindexing, or how documents are written and read.
- [sync.md](sync.md): read when changing how peers connect, sync state, replication or anything that decides what is downloaded.
- [roles-and-invites.md](roles-and-invites.md): read when changing roles, permissions, member records, invites or invite links.
- [blobs-and-http.md](blobs-and-http.md): read when changing the blob store, blob and icon APIs, the Fastify plugins, map serving or data export.
- [events.md](events.md): read when adding or changing a `TypedEmitter` or its event map.
- [setup.md](setup.md): read for Node versions, npm scripts, the pre-commit hook, generated code, CI workflows and releases.
- [testing.md](testing.md): read before running or writing tests, for the test layout, the end-to-end helpers and how to run one file or one test.
- [hypercore11.md](hypercore11.md): read to see what is expected to change when the hypercore 11 release lands, and which sections of the other documents describe hypercore 10 behaviour.

See also [CONTRIBUTING.md](../../CONTRIBUTING.md).

# Testing

The suite uses Node's built-in runner (`node:test`) and `node:assert/strict`; there is no other test framework. `test/` holds module-level tests that build a `CoreManager`, `BlobStore` or similar directly. `test-e2e/` holds tests that build real `MapeoManager` instances, mostly in the test process, connect them over loopback and sync. `test-types/` holds compile-time type assertions. Most helpers register their own cleanup on the test context `t`, so a test usually creates what it needs with a helper and leaves teardown to it; the exceptions are noted below.

## Running tests

Run these from the repository root with the Node that `npm ci` was run under (see [setup.md](setup.md)).

```sh
node --test test/core-ownership.js                              # one file, about 2 s
node --test --test-name-pattern="getWinner" test/core-ownership.js   # tests whose name matches
node --test test-e2e/project-crud.js test-e2e/members.js        # several files, about 15 s
npm run build:types && npm run test:types                        # type tests
```

- `--test-name-pattern` is a regular expression matched against test titles. A `t.test` subtest runs only if its parent test matches, and when a parent matches all of its subtests run; tests inside `describe` are filtered one by one, unless the `describe` title itself matches, in which case all of them run. Non-matching tests are not failures: Node 24 leaves them out of the report and Node 18 and 20 report them as skipped.
- Measured on Node 24.22.2: `test/core-manager.js` took about 70 s, `test-e2e/manager-basic.js` about 6 s.
- `--test-force-exit` ends the process when tests finish even with handles still open. The repository passes it only for `test-e2e/server.js` in CI, on Node 20; Node 18.20.8 rejects the flag as a `bad option`. Without it, a test that leaves a handle open (a timer, a listening server) keeps the run alive.
- `npm run test:unit` is bare `node --test` and `npm run test:e2e` is a file glob; both are described in [setup.md](setup.md), including which helper files get run as if they were tests.
- `DEBUG=mapeo:*` turns on the `debug` logging. In CI, `node.yml` sets it only when the runner is in debug mode and `server-test.yml` always sets it.
- Env vars read by tests: `DEBUG` (besides the logging above, `test/core-manager.js` prints the bitfields it compares when it is set), `REMOTE_TEST_SERVER` (any non-empty value: `test-e2e/server.js` deploys real servers to Fly.io with `flyctl` instead of using the in-process `@comapeo/cloud`; app names get the prefix `comapeo-cloud-test-local-` unless `FLY_APP_PREFIX` is set, and when it is set the test leaves destroying the apps to the caller) and `COMAPEO_SYNC_FUZZ_TEST_COUNT`, `..._MIN_MANAGER_COUNT`, `..._MAX_MANAGER_COUNT`, `..._MIN_ACTION_COUNT`, `..._MAX_ACTION_COUNT` for `test-e2e/sync-fuzz.js`, which also runs in the normal suite.

## Layout

- `test/*.js` mostly mirror `src/` file names, with subfolders `blob-store/`, `sync/`, `discovery/`, `fastify-plugins/`, `lib/`, `schema/`. Names do not always match: `test/data-type.js` covers `src/datatype/`, `test/data-export.js` covers `src/data-exporter.js`, `test/invite-links-rpc.js` covers `src/invite/invite-link-rpc.js`, and both `test/errors.js` and `test/lib/error.js` cover `src/errors.js`. No file under `test/` constructs a `MapeoManager`, `MapeoProject` or `SyncApi` or imports the `Roles` class; those are exercised through `test-e2e/`.
- `test-e2e/*.js` are named by feature (`sync.js`, `members.js`, `manager-invite.js`, `invite-over-internet.js`, `project-leave.js`, `sync-fuzz.js`, `server.js`, ...). `ipc-basic.js` talks to a manager in a worker thread through `@comapeo/ipc`, and `manager-archive-device.js`, `manager-restart.js`, `project-leave.js` and `translation-api.js` use `ManagerCustodian`, which runs managers in child processes. `cross-version-sync.js` and `migration.js` use `@comapeo/core2.0.1`, and `project-leave.js` uses `@comapeo/core4.1.4`.
- `test/fixtures/` holds images, an `.smp` map, SQL migration sets in `schema/1` and `schema/2` and `blob-api` files; `test-e2e/fixtures/` holds `translations.js` and category-config fixtures under `config/`. Both are ignored by Prettier. `test/helpers/default-config.js` resolves the `@mapeo/default-config` package.
- `test-types/data-types.ts` imports from `../dist/`, so it fails to compile if `dist/` is missing and checks whatever `dist/` was last built from; it uses the `Expect<Equal<A, B>>` helper in `test-types/utils.ts`. `test-types/schema.ts` imports from `../src/` and checks by assignment to typed constants.
- Four tests are skipped with `{ skip: true }` or `test.skip`, with a TODO comment where one exists: `test-e2e/manager-basic.js` (subtest "initial settings from project instances"), `test-e2e/manager-invite.js` ("member can't invite"), `test/icon-api.js` ("getBestVariant - multiple exact matches return deterministic result") and `test/sync/core-sync-state.js` ("bitCount32 (full test)", which its comment says takes hours).

## End-to-end helpers (`test-e2e/utils.js`)

- `createManager(seed, t, overrides)` is synchronous. It makes two temp directories (database folder and core storage), a Fastify instance listening on a random port, and a `MapeoManager` with the repo's `drizzle/project` and `drizzle/client` migration folders. `seed` is hashed into a 16-byte root key, so the same seed gives the same device ID across runs; an empty seed gives a random one. `t.after` closes Fastify, calls `manager.close()` and deletes the folders. `overrides` replace constructor options.
- `createManagers(count, t, deviceType, { useTestnet, ...overrides })` is async. It calls `createManager` with seeds `device0-<deviceType>`, `device1-...` (`deviceType` defaults to `device_type_unspecified`) and then `setDeviceInfo`. With `useTestnet` it starts a local `hyperdht/testnet.js` and passes its first node to every manager as the `swarm.dht` option.
- `connectPeers(managers)` starts each manager's local peer discovery server and calls `connectLocalPeer({ address: '127.0.0.1', name, port })` on every other manager; core has no mDNS code of its own. It returns immediately, before any connection exists, with an async `disconnect` function that the caller registers (`t.after(disconnect)`).
- `waitForPeers(managers, { waitForDeviceInfo })` resolves when every manager lists every other as `connected` (and, with `waitForDeviceInfo`, with a name), using the `local-peers` event.
- `invite({ invitor, invitees, projectId, roleId, reject, ... })` waits for peers, sends invites with a random `__testOnlyInviteId`, and accepts or rejects on the invitee side. It uses `Promise.allSettled`, so a failed invite or accept does not make it reject.
- `waitForSync(projects, type = 'initial', { timeout = 30_000 })` waits 100 ms for download intents to propagate, then waits until each project's `kSyncState` has seen every other project's device ID in its auth state and `$sync.waitForSync(type)` resolves; it rejects after `timeout`. `utils.js` depends on three internal symbols: `kSyncState` here, and `kDataTypes` and `kGetIconBlob` in `assertProjectHasImportedCategories`.
- Data helpers: `seedDatabases(projects)` and `seedProjectDatabase` create random `observation`, `preset` and `field` docs from `@mapeo/mock-data`; `createBlobFixture` writes temp files of random bytes carrying photo, audio or video magic bytes, and `seedProjectBlobs` adds photo and audio fixtures to a project with `$blobs.create`; `categoriesArchiveFromFolder` and `assertProjectHasImportedCategories` support category import tests; `sortById`, `randomNum`, `sample` and similar are small utilities.
- `makeManagerStorage(t)` makes the two temp directories and registers their removal. `createOldManager(version, t, seed)` builds a manager from `@comapeo/core2.0.1` or `@comapeo/core4.1.4`, using the `drizzle` folders of that package; it removes the storage folders after the test but does not close the manager. `createIpcManager(seed, t)` starts `worker-process.js` in a worker thread and returns an `@comapeo/ipc` client. `ManagerCustodian` runs a serialised function against a new manager in a separate process. Its doc comment says a manager cannot be closed in-process, while `createManager` does call `manager.close()`.

A typical e2e test looks like this:

```js
test('name', { timeout: 100_000 }, async (t) => {
  const [invitor, invitee] = await createManagers(2, t)
  const disconnect = connectPeers([invitor, invitee])
  t.after(disconnect)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  await invite({ invitor, invitees: [invitee], projectId })
  const projects = await Promise.all(
    [invitor, invitee].map((m) => m.getProject(projectId))
  )
  await waitForSync(projects, 'initial')
})
```

## Observed conventions

- All 68 test files that define tests import `test` from `node:test`; 70 files import `node:assert/strict`. ESLint's `no-restricted-imports` rejects `assert` and `node:assert`, so the strict form is enforced.
- No test file uses `before`, `after`, `beforeEach` or `afterEach` hooks or `it(`. `describe` appears in four files. Cleanup is `t.after(...)` in 35 files.
- Per-test timeouts are passed as `{ timeout: ms }` in the second argument, at eight `test` or `t.test` call sites in four e2e files (`server.js`, `sync.js`, `sync-fuzz.js`, `sync-leave-regression.js`); the other tests set none.
- Fake timers (`@sinonjs/fake-timers`) are used in `test/invite-api.js` and four e2e files (`manager-fastify-server.js`, `manager-invite.js`, `project-stats.js`, `sync.js`), each uninstalled in `t.after`. `mock` from `node:test` is used in `test-e2e/server.js` and `test/datastore.js`.
- Temporary storage comes from `tempy`'s `temporaryDirectory()` and `:memory:` SQLite databases; `random-access-memory` still appears in `test/data-type.js`, `test/icon-api.js`, `test/datastore.js`, `test/translation-api.js`, `test-e2e/manager-basic.js` and `test-types/data-types.ts`.

## Unit helpers (`test/helpers`)

- `test/helpers/core-manager.js`: `createCoreManager(t, opts, cleanup)` builds a `CoreManager` over an in-memory SQLite database with `drizzle/project` migrated, a temp storage directory and `autoDownload: false`. `replicate(cm1, cm2)` is async: it connects two core managers over a pair of in-process Noise streams, adds each one's non-auth writer cores to the other, and resolves to `{ destroy }`. `waitForCores`, `getKeys`, `getAllKeys` and `hasKeys` compare core keys.
- `test/helpers/blob-store.js`: `createBlobStore(t, opts)` returns `{ blobStore, coreManager }`; `concat(stream)` collects a stream into a buffer. The file starts with `// @ts-nocheck`.
- `test/helpers/create-core.js`: `createCore(t, key)` resolves to a ready `Hypercore`.
- `test/helpers/local-peers.js`: `replicate(rpc1, rpc2)` connects two `LocalPeers` with fixed default key pairs and returns a destroy function.
- `test/helpers/events.js`: `onTimes(emitter, event, count)` collects the arguments of the first `count` events. `test/helpers/invite-link-rpc.js`: `MockInviteLinkRPC`.

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- `test/helpers/create-core.js` constructs `new Hypercore(storage, key)` on a temp directory, and `test/helpers/core-manager.js` and `test/core-manager.js` drive `CoreManager` and its replication streams directly.
- The cross-version e2e tests (`cross-version-sync.js`, `migration.js`, `project-leave.js`) run this branch against `@comapeo/core2.0.1`, which pins hypercore 10.17.0, and `@comapeo/core4.1.4`, which pins 10.19.0 like this branch; both pin corestore 6.8.4.

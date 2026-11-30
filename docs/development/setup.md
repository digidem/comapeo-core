# Setup, tooling and CI

CoMapeo Core is JavaScript (ES modules) with JSDoc types checked by `tsc`; the hand-written TypeScript in `src/` is type-only (`src/types.ts`, `src/schema/types.ts`, `src/utils_types.d.ts`). Nothing is compiled: `package.json` `main` and the `default` condition of `exports` point at `src/`, and the only build output is declaration files (`.d.ts` and `.d.ts.map`) under `dist/` for consumers' types. `better-sqlite3` is a native addon installed for the Node that ran `npm ci`. Generated code (protobuf, SQL migrations, ISO 639 table) is checked in, and each generator is a manual script that no CI job re-runs.

## Node and install

- `.nvmrc` says `18`. `package.json` has no `engines` field. `@types/node` is `^18.19.54`.
- CI (`.github/workflows/node.yml`) runs Node 18.x and 20.x; `server-test.yml` runs 20.x. Node 22 and later are not in CI.
- On macOS, Node 18 cannot load `sodium-native`: importing it fails with `conditions.with is not a function` (checked with 18.20.8; Node 20.20.2 loads it). Node 18 on Linux passes in CI.
- On Node 24 (checked with 24.22.2 after a fresh `npm ci`), `lint`, `type`, `build:types`, `test:types`, `protobuf` and the individual unit and e2e files that were tried all pass.
- `better-sqlite3` is a compiled addon. Loading it under a different Node major from the one that installed it fails with `ERR_DLOPEN_FAILED ... compiled against a different Node.js version using NODE_MODULE_VERSION` (checked: installed under 24, loaded under 20). The error message itself suggests re-installing; a fresh `npm ci` under the Node in use does that.
- The `prepare` script (`husky install`) sets `core.hooksPath` to `.husky` on install. `.husky/post-checkout` and `post-merge` only print a reminder when `package-lock.json` changed.
- `hyperdht/testnet.js` is imported by `test-e2e/utils.js`, `test-e2e/invite-over-internet.js` and `test/discovery/remote-discovery.js`, but `hyperdht` is not in `package.json`; it arrives through `hyperswarm`.
- The devDependencies `@comapeo/core2.0.1` and `@comapeo/core4.1.4` are older releases of this package (2.0.1 and 4.1.4 in the lockfile) under alias names, used by cross-version e2e tests.

## npm scripts

| Script                            | What it does                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `npm test`                        | `npm-run-all lint test:prettier build:types type test:unit test:e2e test:types`, in that order                      |
| `lint`                            | `eslint --cache .` (config is `eslintConfig` in `package.json`), about 1 s                                          |
| `test:prettier`                   | `prettier --check .`                                                                                                |
| `type`                            | `tsc`: checks `src`, `types`, `test`, `test-e2e` (not `scripts/`, `benchmarks/`, `test-types/`); no emit, about 5 s |
| `build:types`                     | `tsc -p tsconfig.npm.json && cpy 'src/**/*.d.ts' dist`, about 5 s                                                   |
| `test:unit`                       | `node --test` with no arguments                                                                                     |
| `test:e2e`                        | `node --test test-e2e/*.js test-e2e/**/*.js`                                                                        |
| `test:types`                      | `tsc -p test-types/tsconfig.json`, about 4 s; reads `dist/`, so it fails unless `build:types` ran first             |
| `format`                          | `prettier . --write`                                                                                                |
| `protobuf`                        | regenerates `src/generated` (below)                                                                                 |
| `db:generate:project` / `:client` | `drizzle-kit generate` (below)                                                                                      |
| `bench`                           | `nanobench benchmarks/*.js`; fails with `ERR_MODULE_NOT_FOUND`, both files import modules that are missing          |

Details that are not visible from the script names:

- `test:unit` uses Node's default test discovery. On the tracked tree that picks up every `.js` file under `test/` (48 files; checked on Node 18, 20 and 24 with a scratch tree of empty files), including `test/helpers/*` and `test/fixtures/schema/*/schema.js`, and nothing under `test-e2e/`. Discovery is not limited to tracked files: with extra files added to that scratch tree, the run also picked up files in another directory named `test` and files named `*.test.js` or `test-*.js` in other directories; Node 18 and 20 looked inside dot-directories as well and Node 24 did not.
- In `test:e2e` the shell expands `**` like `*` (npm runs scripts with `sh` on macOS and Linux), so the second glob matches only `test-e2e/fixtures/translations.js`. The first glob also matches `utils.js`, `controllable-wire.js` and `worker-process.js`, so those helper modules run as test files too. `worker-process.js` returns early when it is not started as a worker with valid `workerData`.
- `prettier --check .` passes on the tracked tree. It scans every file not covered by `.prettierignore`, including untracked files and dot-directories such as `.claude/`, so in a working checkout it can exit 1 because of files that are not part of the repo. `.prettierignore` skips `dist`, `drizzle/*/meta`, `src/generated`, both fixtures directories, `docs`, `coverage` and `proto/build`; Prettier skips those paths even when a file in them is named on the command line.
- ESLint has `ignorePatterns: ["docs/*"]` and no `.eslintignore`. Rules beyond `eslint:recommended`: `curly` (multi-line), `eqeqeq`, `default-case`, `default-case-last`, `prefer-const`, `no-var`, `no-unused-vars` (names starting `_` exempt), and `no-restricted-imports` for `assert` and `node:assert`. Prettier config is `semi: false`, `singleQuote: true`.
- `tsconfig.json` sets seven strict-family flags by name rather than `"strict": true`; `alwaysStrict` and `strictBuiltinIteratorReturn` are not among them. Its `include` lists `scripts/build-iso6393.mjs`, but the file is `scripts/build-iso639.mjs`, so neither script in `scripts/` is type-checked.
- `types/*.d.ts` are hand-written `declare module` files for dependencies that ship no types. `paths` in `tsconfig.json` redirects `sodium-universal`, `@hyperswarm/secret-stream` and `streamx` to specific declaration files, and a `*` entry falls back to `node_modules/@digidem/types/vendor/*/index.d.ts`, which is where the `hypercore` types come from.

## Pre-commit hook

`.husky/pre-commit` runs `npx lint-staged`: `eslint --cache` on staged `*.js`, and `prettier --check` on every staged file. It reports problems and does not rewrite files. It does not run `tsc` or tests. For `.proto` and `.sql` files Prettier prints `No parser could be inferred` and the command still exits 0. There is no commit-msg hook.

## Generated code

All of it is committed. `dist/` is gitignored.

**Protobuf.** `proto/*.proto` (`auth`, `extensions`, `invite`, `keys`, `rpc`) produce `src/generated/{name}.ts`, `.js` and `.d.ts`. `npm run protobuf` (`scripts/build-messages.js`) deletes `proto/build` and `src/generated/*.{js,ts}` first, then runs `npx buf generate .` in `proto/` (the `ts-proto` plugin, options in `proto/buf.gen.yaml`), compiles the output with `tsc`, and copies it into `src/generated`. If a later step throws, the checked-in files stay deleted until restored from git. Run in a scratch copy of the repo on Node 24.22.2, it succeeded and reproduced all 15 checked-in files byte for byte.

**Drizzle migrations.** Schemas are `src/schema/project.js` and `src/schema/client.js`; SQL and snapshots live in `drizzle/project` (0000 to 0003) and `drizzle/client` (0000 to 0005). `MapeoManager` takes `clientMigrationsFolder` and `projectMigrationsFolder` as constructor options. `migrate()` in `src/lib/drizzle-helpers.js` wraps drizzle's `migrate` and also reads `meta/_journal.json` from the folder; the `MapeoManager` constructor calls it for the client DB and each `MapeoProject` constructor calls it for that project's DB (see [manager-and-projects.md](manager-and-projects.md)). `package.json` `files` publishes `drizzle`. Test helpers point at the same folders. `npm run db:generate:project` and `db:generate:client` fail (checked on Node 20.20.2 and 24.22.2) with `ERR_PACKAGE_PATH_NOT_EXPORTED: No "exports" main defined in .../node_modules/custom-error-creator/package.json`. The schema files reach `src/errors.js` through `src/schema/json-schema-to-drizzle.js`; `errors.js` imports `custom-error-creator`, whose `exports` has only an `import` condition, and `drizzle-kit` loads schema files through CommonJS `require`. Nothing in CI compares `drizzle/` against the schema.

**ISO 639.** `src/intl/iso639.js` is written by `node scripts/build-iso639.mjs`, which downloads the SIL ISO 639-3 table (network required) and is not wired to an npm script. The script's output is not Prettier-formatted and `src/intl` is not in `.prettierignore`, so `prettier --check` fails on the raw output until `npx prettier --write src/intl/iso639.js` has been run. The upstream table changes over time: a run in November 2026 differed from the checked-in file by 9 added and 4 removed three-letter codes. The header comment in the generated file names `build-iso6393.mjs`, a file that does not exist.

## Types for consumers

`tsconfig.npm.json` extends `tsconfig.json` with declaration-only emit (plus declaration maps) into `dist/`, starting from `src/index.js`, `src/schema.js` and `types/**/*.d.ts`; other entry points (`errors.js`, `invite/invite-urls.js`) are emitted because they are imported transitively. `cpy` then copies `src/**/*.d.ts` into `dist`: that adds `utils_types.d.ts`, which `tsc` does not emit, and overwrites the `generated/*.d.ts` that `tsc` emitted from `src/generated/*.ts` with the checked-in copies. `exports` in `package.json` map `types` to `dist/` and `default` to `src/`. `prepack` runs `npm run build`, which is `build:types`.

## CI workflows (`.github/workflows`)

- `node.yml`: push to `main` and every pull request. `npm ci`, `npm run build --if-present`, `npm test`, so types are built twice. The matrix lists macOS, Ubuntu and Windows but `runs-on` is `ubuntu-latest`, so all six jobs run on Ubuntu. `DEBUG=mapeo:*` is set only when the runner is in debug mode.
- `server-test.yml`: push to `main`, every pull request and manual dispatch. Runs `node --test --test-force-exit ./test-e2e/server.js` with `REMOTE_TEST_SERVER=true` and `DEBUG=mapeo:*`, deploying `@comapeo/cloud` servers to Fly.io under the `digidem` organisation, then destroys the Fly apps for that run in a separate step. The job id is `build` to match a branch-protection check name. Needs the `FLY_API_TOKEN` secret.
- `fly-cleanup.yml`: daily at 05:00 UTC or by manual dispatch. Destroys `comapeo-cloud-test-*` Fly apps whose name carries the id of a completed workflow run, and those with no run id in the name, which includes apps created by local runs.
- `lockfile.yml`: on pull requests, checks `package-lock.json` stays at `lockfileVersion` 3 and comments the lockfile diff.
- `release.yml`: see below. `update-apps.yml`: on a published release, sends an `update-core` dispatch to `digidem/comapeo-mobile`.
- No workflow runs coverage, `npm audit`, `buf lint`, or a check that generated files match their sources.

## Releases

`release.yml` is started by hand (`workflow_dispatch`) with a `semver` choice (`auto`, `patch`, `minor`, `major`, or a `pre*` variant) and passes it to `nearform-actions/optic-release-automation-action` with commit message `Release {version}`. Release commits on `main` carry the pull request title `[OPTIC-RELEASE-AUTOMATION] release/vX.Y.Z`. The same workflow also runs when a pull request authored by `optic-release-automation[bot]` is closed; what the action does at each stage is defined in the action, not in this repo. The workflow configures it with `publish-mode: oidc`, `access: public` and `npm ci` as the build command. `prerelease-prefix` is `next` (versions like `8.0.0-next.0`), and the npm dist-tag input is `next` when the chosen `semver` starts with `pre`, otherwise `latest`.

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- `package.json` pins exact versions of `hypercore` (10.19.0), `corestore` (6.8.4), `hyperdrive`, `hyperblobs` and `hypercore-crypto`.
- Most of the hand-written `types/*.d.ts` files (`corestore`, `hyperbee`, `hyperblobs`, `hyperdrive`, `hyperswarm`, `protomux`, `hypercore-crypto`, `quickbit-universal`, `big-sparse-array`) describe these libraries and their relatives, and `random-access-file` and `random-access-memory` remain devDependencies.

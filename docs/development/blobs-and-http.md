# Blobs, icons, the HTTP server and data export

Media files ("blobs") live in two hypercores per device: a `blobIndex` core that lists file paths
and a `blob` core that holds the bytes. `BlobStore` (`src/blob-store/index.js`) wraps them as one
Hyperdrive per device and decides which blob contents to download. Icons are not blobs: they are
raw blocks in the `config` core. The embedding application creates and starts the Fastify server;
`MapeoManager` registers three plugins on it and builds URLs from the address it is listening on at
that moment. API examples are in the [HTTP server guide](../guides/mapeo-http-server.md).

## Blob storage

- A **drive** is a `Hyperdrive` for one device: its `blobIndex` core is a Hyperbee mapping a file
  path to a value with `blob: { byteOffset, blockOffset, blockLength, byteLength }` and `metadata`,
  and its `blob` core holds the bytes. The Downloader, the "is it downloaded" check and sync state
  all work from `blockOffset` and `blockLength`, which are block positions in the `blob` core.
- `HyperdriveIndexImpl` (`src/blob-store/hyperdrive-index.js`) holds one drive per `blobIndex` core
  in CoreManager and adds one on each `add-core` for that namespace (emitting `add-drive`). All
  writes go to the drive over this device's own core.
- The **drive ID** is the hex discovery key of the `blobIndex` core's public key, not the key
  itself. It is the value of `BlobId.driveId` and of an attachment's `driveDiscoveryId`.
- Paths are `/<type>/<variant>/<name>`. `SUPPORTED_BLOB_VARIANTS` allows three variants for `photo`
  (`original`, `preview`, `thumbnail`) and only `original` for `audio` and `video`. `BlobStore`
  stores any type and variant strings; only the HTTP route checks the pair.
- `createReadStream`, `createReadStreamFromEntry` and `entry` default their whole options object
  (`{ wait: false }`, plus `follow: false` for `entry`), so a call that passes options without
  `wait` loses that default and waits for blocks that are not local.
- `BlobApi.create` (`src/blob-api.js`, `project.$blobs`) returns `{ driveId, name, type, hash }`:
  `name` is 8 random bytes in hex shared by all variants, and `hash` is the SHA-256 of the original
  only. Every variant gets the same `{ mimeType }` metadata. `buildBlobId` (`src/utils.js`) turns an
  attachment plus variant back into a `BlobId`, forcing `original` for audio and video.

## Archive devices and the download filter

- An **archive device** downloads every blob. The setting is the `isArchiveDevice` column of this
  device's row in `deviceSettingsTable` in the client database (`setDeviceInfo` writes the same
  row); while the column is unset, `MapeoManager.getIsArchiveDevice()` returns the constructor
  option `defaultIsArchiveDevice` (default `true`). `setIsArchiveDevice` writes the column and
  updates active projects; a project opened later reads the value once, at construction.
- `getBlobDownloadFilter` returns `null` (everything) for an archive device and otherwise
  `{ photo: ['preview', 'thumbnail'] }`: no photo originals and no audio or video at all.
- Changing the setting replaces the Downloader. Blobs already downloaded stay on disk
  (`BlobStore.clear()` has no caller in `src/`).

## Downloader

- `CoreManager.#addCore` starts a full download of every core except those in the `blob` namespace
  (none when its `autoDownload` option is `false`). Blob contents are downloaded only by
  `Downloader` (`src/blob-store/downloader.js`).
- Each `BlobStore` has one. It reads a live stream of entries from all drives
  (`createEntriesStream` in `src/blob-store/entries-stream.js`) and requests the block range of
  each entry that matches the filter and is not fully local. There is no stored position: each new
  Downloader reads every drive from the start.
- A failure while processing one entry is logged and the entry is skipped. A stream error, an end
  of the live stream or a rejected block download emits `error` once and aborts the Downloader.
  `BlobStore` re-emits it, and creates a Downloader only in its constructor and in
  `setIsArchiveDevice`, so after an `error` background downloads stop until the archive setting
  changes or the project is reopened.

## Download intents

- A **download intent** is the filter a device announces to its peers with the
  `mapeo/download-intent` extension on the project creator core (`null` is encoded as
  `everything: true`). `BlobStore` sends it on each `peer-add` of the creator core and again when
  the archive setting changes. A peer that has sent none is counted as wanting everything.
- `BlobStore.#handleDownloadIntent` runs for each peer's intent and for the local device's own
  filter: it emits `blob-filter`, then stores the filter, and for a non-null filter emits
  `want-blob-range` per matching entry. The only consumer is `src/sync/namespace-sync-state.js`;
  `BlobStore` and `Downloader` do not use a peer's filter to decide what to send or request.
- A non-archive `BlobStore` emits its own `blob-filter` in the constructor, before any listener
  exists. Sync state reads `getBlobFilter()` when it creates state for a core or for a peer.

## Icons

- `IconApi.create` (`src/icon-api.js`, `project.$icons`) appends each variant's bytes as a raw
  block to the `config` writer core (`DataStore.writeRaw`) and stores the returned `blobVersionId`
  in the `icon` document. Icons replicate with the `config` namespace and do not use `BlobStore`.
- URLs are `<base>/icons/<projectPublicId>/<iconId>/<size>[@<density>x].<png|svg>`. `getIconUrl`
  omits the density suffix for SVG and for density 1; the route reads a missing suffix as 1.
- The route (`src/fastify-plugins/icons.js`) calls the symbol-keyed `IconApi[kGetIconBlob]`, which
  picks a variant with `getBestVariant`. Pixel density is compared only between variants of the
  requested size; among variants that share another size the result depends on their order.
- The route calls `res.code(404)` before rethrowing an error from `kGetIconBlob`, but the response
  status is the error's own `status` (see Blob route): 404 when the icon document, a variant of
  that mime type or its block is missing, 500 for an error without a `status`. `getProject()` and
  the size and density parsing run outside the `try`.

## HTTP server: who starts it, and URLs

- The embedding application creates the Fastify instance and passes it to
  `new MapeoManager({ fastify })`, whose constructor registers `src/fastify-plugins/blobs.js`,
  `icons.js` and `maps.js` under the prefixes `blobs`, `icons` and `maps`. No code in
  `MapeoManager` calls `listen()`, and `manager.close()` does not close Fastify.
- Fastify throws `AVV_ERR_ROOT_PLG_BOOTED` when `register` runs after the instance has booted.
  `createManager` in `test-e2e/utils.js` constructs the manager in the same tick as `listen()`.
- `FastifyController` (`src/fastify-controller.js`) is an optional start/stop helper. Its first
  `start()` calls `fastify.listen()` and later ones call `listen()` on the Node server, because a
  second `fastify.listen()` throws `FST_ERR_REOPENED_SERVER`. `stop()` closes the Node server, not
  Fastify, so `onClose` hooks (the map readers' `close()`) run only on `fastify.close()`.
- The default port is 0 (assigned by the OS), so stop then start usually gives a different port
  and URLs built earlier point at the old one. After a `start()` that rejected (port in use), later
  `start()` and `stop()` calls on that controller reject with the same error.
- `MapeoManager.#getMediaBaseUrl` returns the server address plus the prefix, and `MapeoProject`
  appends the project public ID. `getFastifyServerAddress` (`src/fastify-plugins/utils.js`) waits
  for `listening` when the server has no address, so while the server is not listening
  `$blobs.getUrl()` and `$icons.getIconUrl()` wait up to 5 seconds and then reject with Node's
  `AbortError`.

## Blob route

`GET /blobs/:projectPublicId/:driveId/:type/:variant/:name` (`src/fastify-plugins/blobs.js`):

- A blob is served only when its index entry and every one of its blocks are local
  (`entry(blobId, { wait: false })`, then `hasDownloadedBlobEntry`); otherwise the response is 404.
  A type and variant pair not in `SUPPORTED_BLOB_VARIANTS` gives 400. The lookup goes through
  `manager.getProject()`, which opens the project when it is not active.
- The route calls `reply.code(404)` and then throws `ensureKnownError(e)`, but Fastify 4's default
  error handler replaces that code with the thrown error's `status` when it is 400 or more. So the
  404s come from the `status` of the errors in `src/errors.js`, and an error without `status` and
  `code` becomes `UnknownError`: 500 with code `UNKNOWN_ERROR`. The JSON body has the error's
  `code`.
- `range-parser` runs with `combine: true`. One `bytes` range, or several that overlap or touch,
  gives 206; an unsatisfiable one 416; a malformed header, another unit or ranges that stay
  separate give 200 with the full body. For a range that starts at byte 0 and has an end
  (`bytes=0-99`) the route sends 206 and the range's `Content-Length` but creates the stream
  without `start` or `length`, so the body is the whole blob. No test sends a `Range` header.

## Maps plugin

- `/maps/style.json` tries the custom map (when `customMapPath` is set), then
  `defaultOnlineStyleUrl`, then the fallback map, with an HTTP `HEAD` request to each (no timeout
  is set), and answers with a 302 redirect to the first that returns 200, or 404. The server
  requests its own `/maps/custom/style.json` and `/maps/fallback/style.json` over HTTP via
  `fastify.listeningOrigin`. `manager.getMapStyleJsonUrl()` awaits `fastify.ready()` (1 second
  timeout) and returns the URL of this route.
- `/maps/fallback/*` is `createServer` from `styled-map-package` over a `ReaderWatch`, which
  reopens the file after it changes; the file can be absent at startup. `/maps/custom/*` is
  registered the same way, with `/maps/custom/info` beside it, only when `customMapPath` is set.

## Data export

- `project.exportGeoJSONFile` and `project.exportZipFile` call `DataExporter`
  (`src/data-exporter.js`). A failure while writing either file, zip included, is wrapped in
  `GeoJSONExportError`; `ProjectLeftError` and a rejected `getProjectName` are thrown unwrapped.
- The GeoJSON is streamed as hand-built string chunks: each track, followed by the observations it
  references, then the remaining observations. Each feature has flat `properties` (strings, or
  `null` for an `attachment_<n>` with no exportable variant) and a non-standard top-level
  `$comapeo` member holding the whole document. With tracks present, `observations: true` and no
  observation left to write after them, the output ends `,]}`, which is not valid JSON.
- Observations referenced by a track are loaded with `getByDocId` and written even with
  `observations: false`: a deleted one is exported, and a docId missing from the local index
  rejects the whole export. Other observations come from `getMany`, which leaves out deleted ones.
- `#tryGetAttachmentBlob` takes the first of `original`, `preview`, `thumbnail` whose entry exists,
  has object metadata and is fully downloaded, so a device exports the preview of a photo whose
  original it has not downloaded. It also runs for a GeoJSON-only export, to fill the
  `attachment_<n>` file-name properties.
- In the zip, media sits in a `CoMapeo_<project>_Media_<date>/` folder, with a `missing.ndjson`
  when some attachments had no exportable variant. Attachments are collected by `hash` but entries
  are named by attachment `name`, so two attachments with the same hash and different names produce
  one entry.

## Hypercore 10 specifics

This section describes main today and is expected to change when the hypercore 11 release lands; see [hypercore11.md](hypercore11.md).

- Hyperdrive expects a Corestore. `PretendCorestore` (`src/blob-store/hyperdrive-index.js`) has
  only `get()` and a no-op `close()`, for the option shapes the installed hyperdrive passes. A
  `{ key }` call returns `coreManager.getCoreByKey(key)`, or `addCore(key, 'blob')` for a blob core
  key read from a Hyperbee header before CoreManager knows it; `{ name: '<id>/blobs' }` returns the
  `blob` writer core and `{ name: 'db' }` the `blobIndex` writer core.
- `get()` returns CoreManager's own core objects, not sessions, so `BlobStore.close()` closes the
  `blobIndex` and `blob` cores that CoreManager holds.
- The entries stream is each drive's `drive.db.createHistoryStream({ live, keyEncoding })` with a
  `files` sub-encoder, which depends on how Hyperdrive lays out keys in its Hyperbee. History
  includes old versions; code comments note that editing and deleting blobs are not supported.
- "Is it local" is `core.has(start, end)`, which returns `false` for an empty range, so a zero-byte
  blob reads as not downloaded: the blob route answers 404 and export skips that variant.
- `Hyperdrive.createReadStream(path, opts)` looks up the entry without passing `opts`, so
  `wait: false` covers the blob blocks and not the index lookup. The blob route calls
  `entry(blobId, { wait: false })` and then `createReadStreamFromEntry` instead.
- `blobs.js` recognises missing blocks by the message `'Block not available'` (Hyperblobs streams)
  and by a message starting `Block not available` or the code `BLOCK_NOT_AVAILABLE` (index lookup).
  `MapeoProject` does not log `BlobStore` errors whose message contains `REQUEST_CANCELLED`.

## Tests

- Unit: `test/blob-store/*.js`, `test/blob-api.js`, `test/icon-api.js`,
  `test/fastify-controller.js`, `test/fastify-plugins/{blobs,icons,maps}.js` (the maps file
  replaces the global undici dispatcher with a `MockAgent`), `test/data-export.js`.
- End to end: `test-e2e/manager-fastify-server.js`, `manager-archive-device.js`,
  `observation-attachments.js`, `project-export.js`, and the blob and archive cases in `sync.js`.
- Helpers: `createBlobStore`, `concat` (`test/helpers/blob-store.js`); `createCoreManager` (sets
  `autoDownload: false`), `replicate`, `waitForCores` (`test/helpers/core-manager.js`);
  `createManager`, `seedProjectBlobs`, `createBlobFixture` (`test-e2e/utils.js`).

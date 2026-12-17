import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'fs'
import { readFile, rm } from 'fs/promises'
import path from 'path'
import { setTimeout as delay } from 'node:timers/promises'
import fastify from 'fastify'
import Sqlite from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { temporaryDirectory } from 'tempy'

import BlobServerPlugin from '../../src/fastify-plugins/blobs.js'
import { BlobStore } from '../../src/blob-store/index.js'
import { projectKeyToPublicId } from '../../src/utils.js'
import { createBlobStore } from '../helpers/blob-store.js'
import {
  createCoreManager,
  waitForCores,
  replicate,
} from '../helpers/core-manager.js'
import { NotFoundError } from '../../src/errors.js'

const BLOCK_SIZE = 64 * 1024

test('Plugin throws error if missing getBlobStore option', async () => {
  const server = fastify()
  await assert.rejects(async () => {
    await server.register(BlobServerPlugin)
  })
})

test('Plugin handles prefix option properly', async (t) => {
  const prefix = '/blobs'
  const { data, server, projectPublicId } = await setup(t, { prefix })

  for (const { blobId } of data) {
    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        prefix,
        projectPublicId,
      }),
    })

    assert.equal(res.statusCode, 200, 'request successful')
  }
})

test('Unsupported blob type and variant params are handled properly', async (t) => {
  const { data, server, projectPublicId } = await setup(t)

  for (const { blobId } of data) {
    const unsupportedVariantRes = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
        variant: 'foo',
      }),
    })

    assert.equal(unsupportedVariantRes.statusCode, 400)
    assert.equal(unsupportedVariantRes.json().code, 'FST_ERR_VALIDATION')

    const unsupportedTypeRes = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
        type: 'foo',
      }),
    })

    assert.equal(unsupportedTypeRes.statusCode, 400)
    assert.equal(unsupportedTypeRes.json().code, 'FST_ERR_VALIDATION')
  }
})

test('Invalid variant-type combination returns error', async (t) => {
  const { server, projectPublicId } = await setup(t)

  const url = buildRouteUrl({
    projectPublicId,
    driveId: Buffer.alloc(32).toString('hex'),
    name: 'foo',
    type: 'video',
    variant: 'thumbnail',
  })

  const response = await server.inject({ method: 'GET', url })

  assert.equal(response.statusCode, 400)
  assert(response.json().message.startsWith('Unsupported variant'))
})

test('Incorrect project public id returns 404', async (t) => {
  const { data, server } = await setup(t)

  const incorrectProjectPublicId = projectKeyToPublicId(randomBytes(32))

  for (const { blobId } of data) {
    const incorrectProjectPublicIdRes = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId: incorrectProjectPublicId,
      }),
    })

    assert.equal(incorrectProjectPublicIdRes.statusCode, 404)
  }
})

test('Incorrectly formatted project public id returns 400', async (t) => {
  const { data, server } = await setup(t)

  const hexString = randomBytes(32).toString('hex')

  for (const { blobId } of data) {
    const incorrectProjectPublicIdRes = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId: hexString,
      }),
    })

    assert.equal(incorrectProjectPublicIdRes.statusCode, 400)
  }
})

test('Missing blob name or variant returns 404', async (t) => {
  const { data, server, projectPublicId } = await setup(t)

  for (const { blobId } of data) {
    const nameMismatchRes = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
        name: 'foo',
      }),
    })

    assert.equal(nameMismatchRes.statusCode, 404)

    const variantMismatchRes = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
        variant: 'thumbnail',
      }),
    })

    assert.equal(variantMismatchRes.statusCode, 404)
  }
})

test('GET photo returns correct blob payload', async (t) => {
  const { data, server, projectPublicId } = await setup(t)

  for (const { blobId, image } of data) {
    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
      }),
    })

    assert.deepEqual(res.rawPayload, image.data, 'should be equal')
    assert.equal(res.headers['content-length'], String(image.data.byteLength))
  }
})

test('GET photo returns inferred content header if metadata is not found', async (t) => {
  const { data, server, projectPublicId } = await setup(t)

  for (const { blobId, image } of data) {
    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
      }),
    })

    const expectedContentHeader =
      getImageMimeType(image.ext) || 'application/octet-stream'

    assert.equal(
      res.headers['content-type'],
      expectedContentHeader,
      'should be equal'
    )
  }
})

test('GET photo uses mime type from metadata if found', async (t) => {
  const { data, server, projectPublicId, blobStore } = await setup(t)

  for (const { blobId, image } of data) {
    const imageMimeType = getImageMimeType(image.ext)
    const metadata = imageMimeType ? { mimeType: imageMimeType } : undefined

    const driveId = await blobStore.put(blobId, image.data, {
      metadata: imageMimeType ? { mimeType: imageMimeType } : undefined,
    })

    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
        driveId,
      }),
    })

    const expectedContentHeader = metadata
      ? metadata.mimeType
      : 'application/octet-stream'

    assert.equal(
      res.headers['content-type'],
      expectedContentHeader,
      'should be equal'
    )
  }
})

test('GET photo returns 404 when the blob is indexed but not downloaded', async (t) => {
  const projectKey = randomBytes(32)

  const {
    data,
    projectPublicId,
    coreManager: cm1,
  } = await setup(t, { projectKey })

  // Not an archive device, so its downloader never fetches the original and
  // cannot race the teardown below
  const { blobStore: bs2, coreManager: cm2 } = createBlobStore(t, {
    projectKey,
    isArchiveDevice: false,
  })

  const [{ blobId }] = data

  const { destroy } = await replicate(cm1, cm2)

  await waitForCores(cm2, [cm1.getWriterCore('blobIndex').key])

  /** @type {any}*/
  const { core: replicatedCore } = cm2.getCoreByDiscoveryKey(
    Buffer.from(blobId.driveId, 'hex')
  )
  await replicatedCore.update({ wait: true })
  await replicatedCore.download({ end: replicatedCore.length }).done()
  await destroy()

  const server = createServer({ blobStore: bs2, projectKey })

  const res = await server.inject({
    method: 'GET',
    url: buildRouteUrl({ ...blobId, projectPublicId }),
  })

  assert.equal(res.statusCode, 404)
})

test('GET photo returns 404 when trying to get non-existent blob', async (t) => {
  const projectKey = randomBytes(32)

  const { projectPublicId, blobStore } = await setup(t, { projectKey })

  const expected = await readFile(new URL(import.meta.url))

  const blobId = /** @type {const} */ ({
    type: 'photo',
    variant: 'original',
    name: 'test-file',
  })

  const server = createServer({ blobStore, projectKey })

  // Test that the blob does not exist
  {
    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId,
        driveId: blobStore.writerDriveId,
      }),
    })

    assert.equal(res.statusCode, 404)
  }

  const driveId = await blobStore.put(blobId, expected)
  await blobStore.clear({ ...blobId, driveId: blobStore.writerDriveId })

  // Test that the entry exists but blob does not
  {
    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({ ...blobId, projectPublicId, driveId }),
    })

    assert.equal(res.statusCode, 404)
  }
})

test('GET photo returns 404 when later blocks of the blob are not downloaded', async (t) => {
  const { server, projectPublicId, blobStore, coreManager } = await setup(t)

  const blobId = /** @type {const} */ ({
    type: 'photo',
    variant: 'original',
    name: 'partial',
  })
  const driveId = await blobStore.put(blobId, randomBytes(3 * BLOCK_SIZE))
  const entry = await blobStore.entry({ ...blobId, driveId })
  assert(entry)
  const { blockOffset, blockLength } = entry.value.blob
  const blobCore = coreManager.getWriterCore('blob').core
  await blobCore.clear(blockOffset + 2, blockOffset + blockLength)

  // A real request rather than `inject`, so a truncated 200 is observed as
  // a client would see it instead of as a rejected promise.
  const address = await server.listen({ port: 0, host: '127.0.0.1' })
  t.after(() => server.close())

  const res = await fetch(
    address + buildRouteUrl({ ...blobId, projectPublicId, driveId })
  )

  assert.equal(res.status, 404)
  const body = /** @type {{ code: string }} */ (await res.json())
  assert.equal(body.code, 'BLOB_NOT_AVAILABLE_ERROR')
})

test(
  'GET photo returns 404 when the blob index is not fully downloaded',
  { timeout: 10_000 },
  async (t) => {
    const projectKey = randomBytes(32)
    const peer2 = {
      projectKey,
      rootKey: randomBytes(16),
      storage: temporaryDirectory(),
      db: drizzle(new Sqlite(':memory:')),
    }
    const { blobStore: bs1, coreManager: cm1 } = createBlobStore(t, {
      projectKey,
    })
    const [{ blobId }] = await populateStore(bs1)
    const indexKey = cm1.getWriterCore('blobIndex').key
    const blobKey = cm1.getWriterCore('blob').key

    const cm2 = createCoreManager(t, peer2, false)
    const bs2 = new BlobStore({ coreManager: cm2 })
    const { destroy } = await replicate(cm1, cm2)
    await waitForCores(cm2, [indexKey, blobKey])
    const remoteIndex = cm2.getCoreByKey(indexKey)
    assert(remoteIndex)
    const remoteBlobs = cm2.getCoreByKey(blobKey)
    assert(remoteBlobs)
    const localIndex = cm1.getWriterCore('blobIndex').core
    const localBlobs = cm1.getWriterCore('blob').core
    while (
      remoteIndex.contiguousLength < localIndex.length ||
      remoteBlobs.contiguousLength < localBlobs.length
    ) {
      await delay(20)
    }
    await destroy()

    // The new length is known but the last index block never arrived. A
    // restart drops hyperbee's in-memory cache, which would otherwise serve it.
    await remoteIndex.clear(remoteIndex.length - 1, remoteIndex.length)
    await bs2.close()
    await cm2.close()

    const cm2b = createCoreManager(t, peer2, false)
    cm2b.addCore(indexKey, 'blobIndex')
    cm2b.addCore(blobKey, 'blob')
    const bs2b = new BlobStore({ coreManager: cm2b })
    t.after(async () => {
      await bs2b.close()
      await cm2b.close()
      await rm(peer2.storage, { recursive: true, force: true })
    })
    const server = createServer({ blobStore: bs2b, projectKey })

    const res = await server.inject({
      method: 'GET',
      url: buildRouteUrl({
        ...blobId,
        projectPublicId: projectKeyToPublicId(projectKey),
      }),
    })

    assert.equal(res.statusCode, 404)
    assert.equal(res.json().code, 'BLOB_NOT_AVAILABLE_ERROR')
  }
)

/**
 * @param {object} opts
 * @param {string} [opts.prefix]
 * @param {import('../../src/blob-store/index.js').BlobStore} opts.blobStore
 * @param {Buffer} opts.projectKey
 */
function createServer(opts) {
  return fastify().register(BlobServerPlugin, {
    prefix: opts.prefix,
    getBlobStore: async (projectPublicId) => {
      if (projectPublicId !== projectKeyToPublicId(opts.projectKey)) {
        throw new NotFoundError(
          `Could not get blobStore for project id ${projectPublicId}`
        )
      }
      return opts.blobStore
    },
  })
}

/**
 * @param {import('node:test').TestContext} t
 * @param {object} [opts]
 * @param {string} [opts.prefix]
 * @param {Buffer} [opts.projectKey]
 */
async function setup(t, { prefix, projectKey = randomBytes(32) } = {}) {
  const { blobStore, coreManager } = createBlobStore(t, { projectKey })
  const data = await populateStore(blobStore)

  const server = createServer({ prefix, blobStore, projectKey })

  const projectPublicId = projectKeyToPublicId(projectKey)

  return { data, server, projectPublicId, coreManager, blobStore }
}

const IMAGE_FIXTURES_PATH = fileURLToPath(
  new URL('../fixtures/images', import.meta.url)
)

const IMAGE_FIXTURES = readdirSync(IMAGE_FIXTURES_PATH)

/**
 * @param {import('../../src/blob-store/index.js').BlobStore} blobStore
 */
async function populateStore(blobStore) {
  /** @type {{blobId: import('../../src/types.js').BlobId, image: {data: Buffer, ext: string}}[]} */
  const data = []

  for (const fixture of IMAGE_FIXTURES) {
    const imagePath = path.resolve(IMAGE_FIXTURES_PATH, fixture)
    const parsedFixture = path.parse(fixture)
    const diskBuffer = await readFile(imagePath)

    const blobIdBase = /** @type {const} */ ({
      type: 'photo',
      variant: 'original',
      name: parsedFixture.name,
    })

    const driveId = await blobStore.put(blobIdBase, diskBuffer)

    data.push({
      blobId: { ...blobIdBase, driveId },
      image: { data: diskBuffer, ext: parsedFixture.ext },
    })
  }

  return data
}

/**
 * @param {string} extension
 * @returns {null | string}
 */
function getImageMimeType(extension) {
  if (extension.startsWith('.')) extension = extension.substring(1)

  if (!['png', 'jpg', 'jpeg'].includes(extension)) {
    return null
  }

  return `image/${extension === 'jpg' ? 'jpeg' : extension}`
}

/**
 *
 * @param {object} opts
 * @param {string} [opts.prefix]
 * @param {string} opts.projectPublicId
 * @param {string} opts.driveId
 * @param {string} opts.type
 * @param {string} opts.variant
 * @param {string} opts.name
 *
 * @returns {string}
 */
function buildRouteUrl({
  prefix = '',
  projectPublicId,
  driveId,
  type,
  variant,
  name,
}) {
  return `${prefix}/${projectPublicId}/${driveId}/${type}/${variant}/${name}`
}

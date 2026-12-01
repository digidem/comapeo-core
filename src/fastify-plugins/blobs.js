import fp from 'fastify-plugin'
import { filetypemime } from 'magic-bytes.js'
import { pEvent } from 'p-event'
import parseRange from 'range-parser'
import { Type as T } from '@sinclair/typebox'

import { SUPPORTED_BLOB_VARIANTS } from '../blob-store/index.js'
import { HEX_REGEX_32_BYTES, Z_BASE_32_REGEX_32_BYTES } from './constants.js'
import { ensureKnownError, getErrorCode } from '../errors.js'
import {
  BlobNotAvailableError,
  BlobNotFoundError,
  BlobStoreEntryNotFoundError,
  UnsupportedVariantError,
} from '../errors.js'
import ensureError from 'ensure-error'

/** @import { BlobId } from '../types.js' */

export default fp(blobServerPlugin, {
  fastify: '4.x',
  name: 'mapeo-blobs',
})

/**
 * @typedef {Object} BlobServerPluginOpts
 *
 * @property {(projectPublicId: string) => Promise<import('../blob-store/index.js').BlobStore>} getBlobStore
 */

const BLOB_TYPES = /** @type {BlobId['type'][]} */ (
  Object.keys(SUPPORTED_BLOB_VARIANTS)
)
const BLOB_VARIANTS = [
  ...new Set(Object.values(SUPPORTED_BLOB_VARIANTS).flat()),
]

const PARAMS_JSON_SCHEMA = T.Object({
  projectPublicId: T.String({ pattern: Z_BASE_32_REGEX_32_BYTES }),
  driveId: T.String({ pattern: HEX_REGEX_32_BYTES }),
  type: T.Union(
    BLOB_TYPES.map((type) => {
      return T.Literal(type)
    })
  ),
  variant: T.Union(
    BLOB_VARIANTS.map((variant) => {
      return T.Literal(variant)
    })
  ),
  name: T.String(),
})

/** @type {import('fastify').FastifyPluginAsync<import('fastify').RegisterOptions & BlobServerPluginOpts>} */
async function blobServerPlugin(fastify, options) {
  if (!options.getBlobStore) throw new TypeError('Missing getBlobStore')

  // We call register here so that the `prefix` option can work if desired
  // https://fastify.dev/docs/latest/Reference/Routes#route-prefixing-and-fastify-plugin
  fastify.register(routes, options)
}

/** @type {import('fastify').FastifyPluginAsync<Omit<BlobServerPluginOpts, 'prefix'>, import('fastify').RawServerDefault, import('@fastify/type-provider-typebox').TypeBoxTypeProvider>} */
async function routes(fastify, options) {
  const { getBlobStore } = options

  fastify.get(
    '/:projectPublicId/:driveId/:type/:variant/:name',
    { schema: { params: PARAMS_JSON_SCHEMA } },
    async (request, reply) => {
      const { projectPublicId, ...blobId } = request.params

      if (!isValidBlobId(blobId)) {
        reply.code(400)
        throw new UnsupportedVariantError({
          variant: blobId.variant,
          type: blobId.type,
        })
      }
      const { driveId } = blobId

      let blobStore
      try {
        blobStore = await getBlobStore(projectPublicId)
      } catch (e) {
        reply.code(404)
        throw ensureKnownError(e)
      }

      let entry
      try {
        entry = await blobStore.entry(blobId, { wait: false })
      } catch (e) {
        reply.code(404)
        if (isBlockNotAvailableError(e)) throw new BlobNotAvailableError()
        throw ensureKnownError(e)
      }

      if (!entry) {
        reply.code(404)
        throw new BlobStoreEntryNotFoundError()
      }

      if (!(await blobStore.hasDownloadedBlobEntry(driveId, entry))) {
        reply.code(404)
        throw new BlobNotAvailableError()
      }

      const { metadata } = entry.value
      const totalLength = entry.value.blob.byteLength

      const rangeHeader = request.headers.range

      let rangeStart
      let rangeLength

      if (rangeHeader && totalLength > 0) {
        const range = parseRange(totalLength, rangeHeader, { combine: true })

        // -1 signals an unsatisfiable range which is a 416 response
        // https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/416
        if (range === -1) {
          reply.code(416)
          reply.header('Content-Range', `bytes */${totalLength}`)
          return reply.send()
        }

        // -2 signals a malformed header string but does not necessarily mean there is an error in the file
        if (range !== -2 && range?.type === 'bytes' && range.length === 1) {
          rangeStart = range[0].start
          // end is inclusive, so +1 accounts for that.
          rangeLength = range[0].end - rangeStart + 1
          reply.code(206)
          reply.header(
            'Content-Range',
            `bytes ${rangeStart}-${range[0].end}/${totalLength}`
          )
        }
      }

      reply.header('Content-Length', rangeLength ?? totalLength)

      let blobStream
      try {
        blobStream = await blobStore.createReadStreamFromEntry(
          driveId,
          entry,
          rangeStart && rangeLength
            ? { wait: false, start: rangeStart, length: rangeLength }
            : { wait: false }
        )
      } catch (e) {
        reply.code(404)
        throw ensureKnownError(e)
      }

      try {
        await pEvent(blobStream, 'readable', { rejectionEvents: ['error'] })
      } catch (e) {
        // This matches [how Hyperblobs checks if a blob is unavailable][0].
        // [0]: https://github.com/holepunchto/hyperblobs/blob/518088d2b828082fd70a276fa2c8848a2cf2a56b/index.js#L49
        if (ensureError(e).message.includes('BLOCK_NOT_AVAILABLE')) {
          reply.code(404)
          throw new BlobNotAvailableError()
        } else {
          throw ensureKnownError(e)
        }
      }

      // Extract the 'mimeType' property of the metadata and use it for the response header if found
      if (
        metadata &&
        typeof metadata === 'object' &&
        'mimeType' in metadata &&
        typeof metadata.mimeType === 'string'
      ) {
        reply.header('Content-Type', metadata.mimeType)
      } else {
        // Attempt to guess the MIME type based on the blob contents
        const blobSlice = await blobStore.getEntryBlob(driveId, entry, {
          length: 20,
        })

        if (!blobSlice) {
          reply.code(404)
          throw new BlobNotFoundError()
        }

        const [guessedMime] = filetypemime(blobSlice)

        reply.header('Content-Type', guessedMime || 'application/octet-stream')
      }

      return reply.send(blobStream)
    }
  )
}

/**
 * Hyperbee throws a plain 'Block not available locally' Error for a missing
 * index block; newer versions throw a coded BLOCK_NOT_AVAILABLE error instead.
 * @param {unknown} e
 */
function isBlockNotAvailableError(e) {
  return (
    getErrorCode(e) === 'BLOCK_NOT_AVAILABLE' ||
    ensureError(e).message.startsWith('Block not available')
  )
}

/**
 * @param {Omit<BlobId, 'variant'> & { variant: BlobId['variant'] }} maybeBlobId
 * @returns {maybeBlobId is BlobId}
 */
function isValidBlobId(maybeBlobId) {
  const { type, variant } = maybeBlobId
  /** @type {readonly BlobId['variant'][]} */
  const validVariants = SUPPORTED_BLOB_VARIANTS[type]
  return validVariants.includes(variant)
}

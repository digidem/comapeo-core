import ReadyResource from 'ready-resource'
import { createEntriesStream } from './entries-stream.js'
import { filePathMatchesFilter } from './utils.js'
import { DriveNotFoundError, UnexpectedEndOfStreamError } from '../errors.js'
import { noop } from '../utils.js'
import { Logger } from '../logger.js'

/** @import { BlobFilter } from '../types.js' */
/** @import { HyperdriveEntry } from 'hyperdrive' */
/** @import { THyperdriveIndex } from './hyperdrive-index.js' */
/** @import { TypedEmitter } from 'tiny-typed-emitter' */

/**
 * Like hyperdrive.download() but 'live', and for multiple drives.
 *
 * Errors processing a single entry (e.g. a drive referenced in an entry is not
 * found, or core.has() throws) are logged and the entry is skipped, so that one
 * bad entry does not stop downloads for the whole project.
 *
 * Will emit an 'error' event for any unexpected errors. A consumer must attach
 * an error listener to avoid uncaught errors. Sources of errors include:
 *
 * - If the entries stream emits an error
 * - If core.download().done() throws, which should not happen according to
 *   current hypercore code.
 * - If the entries stream ends unexpectedly (it should be live and not end)
 *
 * NB: unlike hyperdrive.download(), this will also download deleted and
 * previous versions of blobs - we don't currently support editing or deleting
 * of blobs, so this should not be an issue, and if we do in the future,
 * downloading deleted and previous versions may be desirable behavior anyway
 *
 * @type {ReadyResource & TypedEmitter<{ error: (error: Error) => void }>}
 */
export class Downloader extends ReadyResource {
  /** @type {THyperdriveIndex} */
  #driveIndex
  /** @type {Set<{ done(): Promise<void>, destroy(): void }>} */
  #queuedDownloads = new Set()
  #entriesStream
  #processEntriesPromise
  #ac = new AbortController()
  #shouldDownloadFile
  #l

  /**
   * @param {THyperdriveIndex} driveIndex
   * @param {object} [options]
   * @param {BlobFilter | null} [options.filter] Filter blobs of specific types and/or sizes to download
   * @param {Logger} [options.logger]
   */
  constructor(driveIndex, { filter, logger } = {}) {
    super()
    this.#driveIndex = driveIndex
    this.#l = Logger.create('downloader', logger)

    this.#shouldDownloadFile = filter
      ? filePathMatchesFilter.bind(null, filter)
      : () => true

    this.#entriesStream = createEntriesStream(driveIndex, { live: true })
    this.#entriesStream.once('error', this.#handleError)

    this.#ac.signal.addEventListener('abort', this.#handleAbort, { once: true })

    this.#processEntriesPromise = this.#processEntries()
    this.#processEntriesPromise.catch(this.#handleError)
    // Not necessary, because _open() is currently a no-op, but leaving this
    // here defensively in case we add additional resources to _open() in the
    // future
    this.ready().catch(noop)
  }

  /**
   * Start processing entries from the entries stream - if an entry matches the
   * filter, and we don't already have it, queue it for download. If the
   * Downloader is live, this method will never resolve, otherwise it will
   * resolve when all the entries have been processed and downloaded.
   */
  async #processEntries() {
    for await (const entry of this.#entriesStream) {
      this.#ac.signal.throwIfAborted()
      try {
        await this.#processEntry(entry)
      } catch (e) {
        this.#ac.signal.throwIfAborted()
        this.#l.log(
          'Skipping entry %s in drive %s: %o',
          entry.key,
          entry.driveId,
          e
        )
      }
    }
    throw new UnexpectedEndOfStreamError()
  }

  /**
   * Update state and queue missing entries for download
   *
   * @param {HyperdriveEntry & { driveId: string }} entry
   */
  async #processEntry(entry) {
    const {
      driveId,
      key: filePath,
      value: { blob },
    } = entry
    if (!this.#shouldDownloadFile(filePath)) return
    const drive = this.#driveIndex.get(driveId)
    if (!drive) throw new DriveNotFoundError({ driveId })
    const { core: blobsCore } = await drive.getBlobs()
    this.#ac.signal.throwIfAborted()
    const { blockOffset: start, blockLength: length } = blob
    const end = start + length
    const have = await blobsCore.has(start, end)
    this.#ac.signal.throwIfAborted()
    if (have) return
    const download = blobsCore.download({ start, end })
    this.#queuedDownloads.add(download)
    download
      .done()
      // According to the code, this should never throw.
      .catch(this.#handleError)
      .finally(() => {
        this.#queuedDownloads.delete(download)
      })
  }

  /**
   * Cancel the downloads and clean up resources.
   */
  async _close() {
    this.#ac.abort()
    // Error is handled in #handleError() attached in the constructor
    await this.#processEntriesPromise.catch(noop)
  }

  /** @param {Error} err */
  #handleError = (err) => {
    if (this.#ac.signal.aborted) return
    // Ignore request cancelled errors since they are false positives
    if ('code' in err && err.code === 'REQUEST_CANCELLED') return
    this.emit('error', err)
    this.#ac.abort(err)
  }

  #handleAbort = () => {
    for (const download of this.#queuedDownloads) download.destroy()
    this.#ac.signal.removeEventListener('abort', this.#handleAbort)
    this.#entriesStream.removeListener('error', this.#ac.abort)
    // queuedDownloads is likely to be empty here anyway, but clear just in case.
    this.#queuedDownloads.clear()
    this.#entriesStream.destroy()
  }
}

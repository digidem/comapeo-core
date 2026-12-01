import Corestore from 'corestore'
import { debounce } from 'throttle-debounce'
import { sql, eq } from 'drizzle-orm'

import {
  HaveExtension,
  ProjectExtension,
  DownloadIntentExtension,
} from '../generated/extensions.js'
import { Logger } from '../logger.js'
import { NAMESPACES } from '../constants.js'
import { forceBitfieldExchange, noop, patchCoreReplicator } from '../utils.js'
import { coresTable } from '../schema/project.js'
import * as rle from './bitfield-rle.js'
import { CoreIndex } from './core-index.js'
import mapObject from 'map-obj'
import ReadyResource from 'ready-resource'
import CorestoreStorage from 'hypercore-storage'
import {
  InvalidProjectKeyError,
  InvalidProjectSecretKeyError,
  UnexpectedError,
} from '../errors.js'
import { peerIdFromNoise } from '../lib/noise-secret-stream-helpers.js'

/** @import Hypercore from 'hypercore' */
/** @import { BlobFilter, GenericBlobFilter, HypercorePeer, Namespace } from '../types.js' */
/** @import { TypedEmitter } from 'tiny-typed-emitter' */

const WRITER_CORE_PREHAVES_DEBOUNCE_DELAY = 1000

export const kCoreManagerReplicate = Symbol('replicate core manager')

/** @typedef {Hypercore<'binary', Buffer>} Core */
/** @typedef {{ core: Core, key: Buffer, namespace: Namespace }} CoreRecord */
/**
 * @typedef {Object} Events
 * @property {(coreRecord: CoreRecord) => void} add-core
 * @property {(namespace: Namespace, msg: { coreDiscoveryId: string, peerId: string, start: number, bitfield: Uint32Array }) => void} peer-have
 * @property {(blobFilter: GenericBlobFilter | null, peerId: string) => void} peer-download-intent
 */

/**
 * @type {ReadyResource & TypedEmitter<Events>}
 */
export class CoreManager extends ReadyResource {
  #corestore
  #coreIndex
  #storage
  /** @type {CoreRecord} */
  #creatorCoreRecord
  #queries
  #encryptionKeys
  #projectExtension
  /** @type {'opened' | 'closing' | 'closed'} */
  // @ts-ignore
  #state = 'opened'
  #haveExtension
  #deviceId
  #l
  #autoDownload
  #downloadIntentExtension

  static get namespaces() {
    return NAMESPACES
  }

  /**
   * @param {Object} options
   * @param {import('drizzle-orm/better-sqlite3').BetterSQLite3Database} options.db Drizzle better-sqlite3 database instance
   * @param {import('@comapeo/crypto').KeyManager} options.keyManager mapeo/crypto KeyManager instance
   * @param {Buffer} options.projectKey 32-byte public key of the project creator core
   * @param {Buffer} [options.projectSecretKey] 32-byte secret key of the project creator core
   * @param {Partial<Record<Namespace, Buffer>>} [options.encryptionKeys] Encryption keys for each namespace
   * @param {string} options.storage Folder to store all hypercore data
   * @param {boolean} [options.autoDownload=true] Immediately start downloading cores - should only be set to false for tests
   * @param {Logger} [options.logger]
   */
  constructor({
    db,
    keyManager,
    projectKey,
    projectSecretKey,
    encryptionKeys = {},
    storage,
    autoDownload = true,
    logger,
  }) {
    super()
    if (projectKey.length !== 32) throw new InvalidProjectKeyError()
    if (projectSecretKey && projectSecretKey.length !== 64) {
      throw new InvalidProjectSecretKeyError()
    }
    // Each peer will attach a listener, so max listeners is max attached peers
    this.setMaxListeners(0)
    this.#l = Logger.create('coreManager', logger)
    const primaryKey = keyManager.getDerivedKey('primaryKey', projectKey)
    this.#deviceId = keyManager.getIdentityKeypair().publicKey.toString('hex')
    this.#encryptionKeys = encryptionKeys
    this.#autoDownload = autoDownload

    // Pre-prepare SQL statement for better performance
    this.#queries = {
      addCore: db
        .insert(coresTable)
        .values({
          publicKey: sql.placeholder('publicKey'),
          namespace: sql.placeholder('namespace'),
        })
        .onConflictDoNothing()
        .prepare(),
      removeCores: db
        .delete(coresTable)
        .where(eq(coresTable.namespace, sql.placeholder('namespace')))
        .prepare(),
    }

    this.#storage = new CorestoreStorage(storage)

    // Note: the primary key here should not be used, because we do not rely on
    // corestore for key storage (i.e. we do not get cores from corestore via a
    // name, which would derive the keypair from the primary key), but setting
    // this just in case a dependency does (e.g. hyperdrive) and we miss it.
    this.#corestore = new Corestore(this.#storage, { primaryKey, unsafe: true })
    // Persistent index of core keys and namespaces in the project
    this.#coreIndex = new CoreIndex()

    // Writer cores and root core, keys and namespaces are not persisted because
    // we derive the keys here.
    for (const namespace of NAMESPACES) {
      let keyPair
      if (namespace === 'auth' && projectSecretKey) {
        // For the project creator, the creatorCore is the same as the writer
        // core for the 'auth' namespace
        keyPair = { publicKey: projectKey, secretKey: projectSecretKey }
      } else {
        // Deterministic keypair, based on rootKey, namespace & projectKey
        keyPair = keyManager.getHypercoreKeypair(namespace, projectKey)
      }
      const writer = this.#addCore(keyPair, namespace)
      if (namespace === 'auth' && projectSecretKey) {
        this.#creatorCoreRecord = writer
      }
    }

    // For anyone other than the project creator, creatorCore is readonly
    this.#creatorCoreRecord ??= this.#addCore({ publicKey: projectKey }, 'auth')

    // Load persisted cores
    const rows = db.select().from(coresTable).all()
    for (const { publicKey, namespace } of rows) {
      this.#addCore({ publicKey }, namespace)
    }

    this.#projectExtension = this.creatorCore.registerExtension(
      'mapeo/project',
      {
        encoding: ProjectExtensionCodec,
        onmessage: (msg) => {
          this.#handleProjectMessage(msg)
        },
      }
    )

    this.#haveExtension = this.creatorCore.registerExtension('mapeo/have', {
      encoding: HaveExtensionCodec,
      onmessage: (msg, peer) => {
        this.#handleHaveMessage(msg, peer)
      },
    })

    this.#downloadIntentExtension = this.creatorCore.registerExtension(
      'mapeo/download-intent',
      {
        encoding: DownloadIntentCodec,
        onmessage: (msg, peer) => {
          this.#handleDownloadIntentMessage(msg, peer)
        },
      }
    )

    this.creatorCore.on('peer-add', (peer) => {
      this.#sendHaves(peer, this.#coreIndex).catch(() => {
        this.#l.log('Failed to send pre-haves to newly-connected peer')
      })
      this.#sendAuthCoreKeys(peer)
    })
    // Not necessary, because coreStore and hypercores "auto-open", but leaving
    // this here defensively in case we add additional resources to _open() in
    // the future
    this.ready().catch(noop)
  }

  async _open() {
    await this.#corestore.ready()

    await Promise.all([...this.#coreIndex].map(({ core }) => core.ready()))

    this.#l.log('ready')
  }

  get deviceId() {
    return this.#deviceId
  }

  get creatorCore() {
    return this.#creatorCoreRecord.core
  }

  get creatorCoreRecord() {
    return this.#creatorCoreRecord
  }

  /**
   * Get the writer core for the given namespace
   *
   * @param {Namespace} namespace
   */
  getWriterCore(namespace) {
    return this.#coreIndex.getWriter(namespace)
  }

  /**
   * Get an array of all cores in the given namespace
   *
   * @param {Namespace} namespace
   */
  getCores(namespace) {
    return this.#coreIndex.getByNamespace(namespace)
  }

  /**
   * Get a core by its public key
   *
   * @param {Buffer} key
   * @returns {Core | undefined}
   */
  getCoreByKey(key) {
    const coreRecord = this.#coreIndex.getByCoreKey(key)
    return coreRecord && coreRecord.core
  }

  /**
   * Get a core by its discovery key
   *
   * @param {Buffer} discoveryKey
   * @returns {CoreRecord | undefined}
   */
  getCoreByDiscoveryKey(discoveryKey) {
    const coreRecord = this.#coreIndex.getByDiscoveryId(
      discoveryKey.toString('hex')
    )
    return coreRecord
  }

  /**
   * Close all open cores and end any replication streams
   * TODO: gracefully close replication streams
   */
  async _close() {
    this.#state = 'closing'

    // Closes all cores in the index
    const promises = []
    for (const { core } of this.#coreIndex) {
      promises.push(core.close())
    }
    await Promise.all(promises)

    // Closes sessions in the corestore
    await this.#corestore.close()

    this.#state = 'closed'
  }

  /**
   * Add a core to the manager (will be persisted across restarts)
   *
   * @param {Buffer} key 32-byte public key of core to add
   * @param {Namespace} namespace
   * @returns {CoreRecord}
   */
  addCore(key, namespace) {
    return this.#addCore({ publicKey: key }, namespace, true)
  }

  /**
   * Add a core to the manager (writer cores and project creator core not persisted)
   *
   * @param {{ publicKey: Buffer, secretKey?: Buffer }} keyPair
   * @param {Namespace} namespace
   * @param {boolean} [persist=false]
   * @returns {CoreRecord}
   */
  #addCore(keyPair, namespace, persist = false) {
    // No-op if core is already managed
    const existingCore = this.#coreIndex.getByCoreKey(keyPair.publicKey)
    if (existingCore) return existingCore

    const encryptionKey = this.#encryptionKeys[namespace]
    const { publicKey: key, secretKey } = keyPair
    const writer = !!secretKey
    // Pass both key and keyPair to work around corestore bug where keyPair alone
    // doesn't result in the correct core key
    const core = this.#corestore.get({
      key,
      keyPair,
      encryption: encryptionKey ? { key: encryptionKey } : undefined,
    })
    if (this.#autoDownload && namespace !== 'blob') {
      // Blob downloads are managed by BlobStore
      core.download({ start: 0, end: -1 })
    }
    // Every peer adds a listener, so could have many peers
    core.setMaxListeners(0)

    this.#coreIndex.add({ core, key, namespace, writer })

    // **Hack** As soon as a peer is added, eagerly send a "want" for the entire
    // core. This ensures that the peer sends back its entire bitfield.
    // Otherwise this would only happen once we call core.download()
    core.on('peer-add', (/** @type {HypercorePeer} */ peer) => {
      if (core.length === 0) return
      forceBitfieldExchange(core, peer)
    })

    patchCoreReplicator(core)
    if (writer) {
      const sendHaves = debounce(WRITER_CORE_PREHAVES_DEBOUNCE_DELAY, () => {
        for (const peer of this.creatorCore.peers) {
          this.#sendHaves(peer, [{ core, namespace }]).catch(() => {
            this.#l.log('Failed to send new pre-haves to other peers')
          })
        }
      })

      // Tell connected peers, who we aren't necessarily syncing with, about
      // what we just added or cleared. Hypercore doesn't emit anything when
      // clearing, so we patch it in.
      core.on('append', sendHaves)
      const originalClear = core.clear
      core.clear = function clear() {
        const result = originalClear.apply(this, /** @type {any} */ (arguments))
        result.then(sendHaves).catch(noop)
        return result
      }
    } else {
      // A non-writer core will emit 'append' when its length is updated from
      // the initial sync with a peer, and we will not have sent a "maybe want"
      // for this range, so we need to do it now. Subsequent appends are
      // propagated (more efficiently) via range broadcasts, so we only need to
      // listen to the first append.
      core.once('append', () => {
        for (const peer of core.peers) {
          // TODO: It would be more efficient (in terms of network traffic) to
          // send a want with start = length of previous want. Need to track
          // "last want length" sent by peer.
          forceBitfieldExchange(core, peer)
        }
      })
    }

    if (persist) {
      this.#queries.addCore.run({ publicKey: key, namespace })
    }

    this.#l.log(
      'Added %s %s core %k',
      persist ? 'remote' : writer ? 'local' : 'creator',
      namespace,
      key
    )
    this.emit('add-core', { core, key, namespace })

    return { core, key, namespace }
  }

  /**
   * We only add auth cores from the project extension messages. Cores in other
   * namespaces are added by the sync API from the core ownership docs
   *
   * @param {ProjectExtension} msg
   */
  #handleProjectMessage({ authCoreKeys }) {
    for (const authCoreKey of authCoreKeys) {
      // Use public method - these must be persisted (private method defaults to persisted=false)
      this.addCore(authCoreKey, 'auth')
    }
  }

  /**
   * Sends auth core keys to the given peer, skipping any keys that we know the
   * peer has already (depends on the peer having already replicated the auth
   * cores it has)
   *
   * @param {HypercorePeer} peer
   */
  #sendAuthCoreKeys(peer) {
    const message = ProjectExtension.create()
    for (const { key } of this.getCores('auth')) {
      message.authCoreKeys.push(key)
    }
    this.#projectExtension.send(message, peer)
  }

  /**
   * @param {Omit<HaveMsg, 'namespace'> & { namespace: Namespace | 'UNRECOGNIZED' }} msg
   * @param {HypercorePeer} peer
   */
  #handleHaveMessage(msg, peer) {
    const { start, discoveryKey, bitfield, namespace } = msg
    if (namespace === 'UNRECOGNIZED') return
    /** @type {string} */
    const peerId = peerIdFromNoise(peer.protomux.stream)
    const coreDiscoveryId = discoveryKey.toString('hex')
    this.emit('peer-have', namespace, {
      coreDiscoveryId,
      peerId,
      start,
      bitfield,
    })
  }

  /**
   * @param {GenericBlobFilter | null} blobFilter
   * @param {HypercorePeer} peer
   */
  #handleDownloadIntentMessage(blobFilter, peer) {
    const peerId = peerIdFromNoise(peer.protomux.stream)
    this.emit('peer-download-intent', blobFilter, peerId)
  }

  /**
   * @param {BlobFilter | null} blobFilter
   * @param {HypercorePeer} peer
   */
  sendDownloadIntents(blobFilter, peer) {
    this.#downloadIntentExtension.send(blobFilter, peer)
  }

  /**
   *
   * @param {HypercorePeer} peer
   * @param {Iterable<{ core: Hypercore<Hypercore.ValueEncoding, Buffer>, namespace: Namespace }>} cores
   */
  async #sendHaves(peer, cores) {
    if (!peer) {
      console.error('Called #sendHaves with no peer')
      // TODO: How to handle this and when does it happen?
      return
    }

    peer.protomux.cork()

    for (const { core, namespace } of cores) {
      // We want ready() rather than update() because we are only interested in local data
      await core.ready()
      const { discoveryKey } = core
      // This will always be defined after ready(), but need to let TS know
      if (!discoveryKey) continue
      /** @type {Iterable<{ start: number, bitfield: Uint32Array }>} */
      // @ts-ignore - accessing internal property
      const bitfieldIterator = core.core.bitfield.want(0, core.length)
      for (const { start, bitfield } of bitfieldIterator) {
        const message = { start, bitfield, discoveryKey, namespace }
        this.#haveExtension.send(message, peer)
      }
    }

    peer.protomux.uncork()
  }

  /**
   * ONLY FOR TESTING
   * Replicate all cores in core manager
   *
   * NB: Remote peers need to be manually added when unit testing core manager
   * without the Sync API
   *
   * @param {Parameters<Corestore['replicate']>[0]} stream
   */
  [kCoreManagerReplicate](stream) {
    const protocolStream = this.#corestore.replicate(stream)
    return protocolStream
  }

  /**
   * @param {Exclude<Namespace, 'auth'>} namespace
   * @returns {Promise<void>}
   */
  async deleteOthersData(namespace) {
    const coreRecords = this.getCores(namespace)
    const ownWriterCore = this.getWriterCore(namespace)

    const deletionPromises = []

    for (const { core, key } of coreRecords) {
      if (key.equals(ownWriterCore.key)) continue
      deletionPromises.push(purgeCore(core))
    }

    await Promise.all(deletionPromises)

    this.#queries.removeCores.run({ namespace })

    // This actually clears out the data
    await this.#storage.compact()
  }
}

/**
 * Purge data inside a hypercore.
 * Pending on this PR being merged into hypercore11
 * https://github.com/holepunchto/hypercore/pull/788
 * @param {Hypercore<Hypercore.ValueEncoding, Buffer>} core
 */
async function purgeCore(core) {
  const privateCore = core.core
  // Should never happen
  if (!privateCore) throw new UnexpectedError('Core not initialized')
  if (privateCore.opened === false) await privateCore.opening
  // @ts-ignore Private methods on storage
  const tx = privateCore.storage.write()
  tx.deleteTreeNodeRange(0, -1)
  tx.deleteBlockRange(0, -1)
  // Also delete the head record (fork, length, root hash): a header claiming
  // length > 0 with no merkle roots in storage puts the core in hypercore's
  // repair mode on next open, in which it never sends a Synchronize and so
  // never syncs again
  tx.deleteHead()
  // @ts-ignore Private methods on storage
  privateCore.bitfield.clear(tx)
  await tx.flush()
  await privateCore.closeAllSessions()
  await privateCore.close()
}

/**
 * @typedef {object} HaveMsg
 * @property {Buffer} discoveryKey
 * @property {number} start
 * @property {Uint32Array} bitfield
 * @property {Namespace} namespace
 */

const ProjectExtensionCodec = {
  /** @param {Parameters<typeof ProjectExtension.encode>[0]} msg */
  encode(msg) {
    return ProjectExtension.encode(msg).finish()
  },
  /** @param {Buffer | Uint8Array} buf */
  decode(buf) {
    return ProjectExtension.decode(buf)
  },
}

const HaveExtensionCodec = {
  /** @param {HaveMsg} msg */
  encode({ start, discoveryKey, bitfield, namespace }) {
    const encodedBitfield = rle.encode(bitfield)
    const msg = { start, discoveryKey, encodedBitfield, namespace }
    return HaveExtension.encode(msg).finish()
  },
  /**
   * @param {Buffer | Uint8Array} buf
   * @returns {Omit<HaveMsg, 'namespace'> & { namespace: HaveMsg['namespace'] | 'UNRECOGNIZED' }}
   */
  decode(buf) {
    const { start, discoveryKey, encodedBitfield, namespace } =
      HaveExtension.decode(buf)
    try {
      const bitfield = rle.decode(encodedBitfield)
      return { start, discoveryKey, bitfield, namespace }
    } catch (e) {
      // TODO: Log error
      console.error(e)
      return { start, discoveryKey, bitfield: new Uint32Array(), namespace }
    }
  },
}

const DownloadIntentCodec = {
  /** @param {BlobFilter | null} filter */
  encode(filter) {
    const downloadIntents = mapObject(filter || {}, (key, value) => [
      key,
      { variants: value || [] },
    ])
    // If filter is null, we want to download everything
    const everything = !filter
    return DownloadIntentExtension.encode({
      downloadIntents,
      everything,
    }).finish()
  },
  /**
   * @param {Buffer | Uint8Array} buf
   * @returns {GenericBlobFilter | null}
   */
  decode(buf) {
    const msg = DownloadIntentExtension.decode(buf)
    // If everything is true, we ignore the downloadIntents and return null, which means download everything
    if (msg.everything) return null
    return mapObject(msg.downloadIntents, (key, value) => [
      key + '', // keep TS happy
      value.variants,
    ])
  },
}

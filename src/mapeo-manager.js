import { randomBytes } from 'crypto'
import path from 'path'
import { KeyManager } from '@comapeo/crypto'
import Database from 'better-sqlite3'
import { eq, and } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import Hypercore from 'hypercore'
import { TypedEmitter } from 'tiny-typed-emitter'
import { createRequire } from 'module'
import ensureError from 'ensure-error'
import pDefer from 'p-defer'

import { IndexWriter } from './index-writer/index.js'
import {
  MapeoProject,
  kBlobStore,
  kProjectLeave,
  kSetIsArchiveDevice,
  kSetOwnDeviceInfo,
  kClearData,
} from './mapeo-project.js'
import {
  deviceSettingsTable,
  projectKeysTable,
  projectSettingsTable,
} from './schema/client.js'
import { ProjectKeys } from './generated/keys.js'
import {
  DeviceInfo_RPCFeatures,
  DeviceInfo_DeviceType,
} from './generated/rpc.js'
import {
  deNullify,
  getDeviceId,
  keyToId,
  projectIdToNonce,
  projectKeyToId,
  projectKeyToProjectInviteId,
  projectKeyToPublicId,
  timeoutPromise,
  validateMapShareExtension,
} from './utils.js'
import { openedNoiseSecretStream } from './lib/noise-secret-stream-helpers.js'
/** @import {AuthedNoiseStream} from './lib/noise-secret-stream-helpers.js' */
import { omit } from './lib/omit.js'
import { RandomAccessFilePool } from './core-manager/random-access-file-pool.js'
import BlobServerPlugin from './fastify-plugins/blobs.js'
import IconServerPlugin from './fastify-plugins/icons.js'
import { plugin as MapServerPlugin } from './fastify-plugins/maps.js'
import { getFastifyServerAddress } from './fastify-plugins/utils.js'
import { LocalPeers } from './local-peers.js'
import { peerIdFromNoise } from './lib/noise-secret-stream-helpers.js'
import { InviteApi } from './invite/invite-api.js'
import { LocalDiscovery } from './discovery/local-discovery.js'
import { Logger } from './logger.js'
import {
  kTerminateServerConnections,
  kHasServerConnections,
  kCanClose,
  kSetConnectionsAllowed,
} from './sync/sync-api.js'
import {
  EncryptionKeysNotFoundError,
  ensureKnownError,
  ExhaustivenessError,
  FailedToSetIsArchiveDeviceError,
  NotFoundError,
  ProjectExistsError,
  InvalidMapShareReceiverError,
  InitialSyncFailedError,
  InviteConnectionError,
  UnknownInviteIDRedeemAttemptError,
  RPCDisconnectBeforeAckError,
  SyncTimeoutError,
} from './errors.js'
import {
  buildUserAgent,
  createMakeWebsocket,
  isValidAppInfo,
} from './lib/server-request.js'
import { excludeKeys } from 'filter-obj'
import { migrate } from './lib/drizzle-helpers.js'
import { RemoteDiscovery } from './discovery/remote-discovery.js'
import { InviteLinksApi } from './invite/invite-links-api.js'
import { InviteLinkJoiner } from './invite/invite-link-joiner.js'
import { kHandleRedeemInviteOverInternet } from './member-api.js'
import { InviteLinkRPC } from './invite/invite-link-rpc.js'

/** @import { DenyInviteOverInternet } from './generated/invite.js' */
/** @import { MapShareExtension } from './generated/rpc.js' */
/** @import { SetNonNullable } from 'type-fest' */
/** @import { ProjectJoinDetails, } from './generated/rpc.js' */
/** @import { CoreStorage, KeyPair, Namespace } from './types.js' */
/** @import { DeviceInfoParam, ProjectInfo } from './schema/client.js' */
/** @import { ProjectSettings} from '@comapeo/schema' */

/** @typedef {SetNonNullable<ProjectKeys, 'encryptionKeys'>} ValidatedProjectKeys */
/** @typedef {Pick<ProjectJoinDetails, 'projectKey' | 'encryptionKeys'> & { projectName: string, projectColor?: string, projectDescription?: string, sendStats?: boolean, invitorWroteDeviceInfo? : boolean, leaveOnFail?: boolean }} ProjectToAddDetails */
/** @typedef {Pick<ProjectSettings, 'createdAt' | 'updatedAt' | 'name' | 'projectColor' | 'projectDescription' | 'sendStats'>} ListedProjectSettings */
/** @typedef {ListedProjectSettings & { status: 'joined', projectId: string } | ProjectInfo & { status: 'joining' | 'left', projectId: string }} ListedProject */

/**
 * @typedef {object} AugmentedMapShareProperties
 * @property {readonly [number, number, number, number]} bounds - Bounding box of the shared map [W, S, E, N].
 * @property {readonly [string, ...string[]]} mapShareUrls - URLs associated with the map share.
 * @property {number} mapShareReceivedAt - Timestamp when the map share was received.
 * @property {string} senderDeviceId - The ID of the device that sent the map share.
 * @property {string} [senderDeviceName] - The name of the device that sent the map share.
 * @property {string} receiverDeviceId - The deviceId of the peer the map share was sent to
 */

/**
 * @typedef {Omit<MapShareExtension, 'bounds' | 'mapShareUrls' | 'receiverDeviceKey'> & AugmentedMapShareProperties} MapShare
 */

/**
 * @typedef {Omit<MapShare, 'mapShareReceivedAt' | 'senderDeviceId' | 'senderDeviceName'>} MapShareSend
 */

const CLIENT_SQLITE_FILE_NAME = 'client.db'

// Max file descriptors that RandomAccessFile should use for hypercore storage
// and index bitfield persistence (used by MultiCoreIndexer). Android has a
// limit of 1024 per process, so choosing 768 to leave 256 descriptors free for
// other things e.g. SQLite and other parts of the app.
const MAX_FILE_DESCRIPTORS = 768

// This is the timeout for waiting for sync state updates during initial sync (when adding a project or leaving a project)
const INITIAL_SYNC_TIMEOUT_MS = 45_000 // 45 seconds

// how long to wait for a remote peer to be trusted before disconnecting
export const UNTRUSTED_TIMEOUT = 16000

// Prefix names for routes registered with http server
const BLOBS_PREFIX = 'blobs'
const ICONS_PREFIX = 'icons'
const MAPS_PREFIX = 'maps'

const require = createRequire(import.meta.url)
export const DEFAULT_FALLBACK_MAP_FILE_PATH = require.resolve(
  '@comapeo/fallback-smp'
)

export const DEFAULT_ONLINE_STYLE_URL =
  'https://demotiles.maplibre.org/style.json'

export const DEFAULT_IS_ARCHIVE_DEVICE = true
const RPC_FEATURES = [
  DeviceInfo_RPCFeatures.ack,
  DeviceInfo_RPCFeatures.map_share,
]

/**
 * Symbol-gated method to force `addProject` to fail during initial sync.
 * Used exclusively in tests.
 *
 * @type {unique symbol}
 */
export const kForceAddProjectFail = Symbol('kForceAddProjectFail')

/**
 * @typedef {Omit<import('./local-peers.js').PeerInfo, 'protomux'>} PublicPeerInfo
 */

/**
 * @typedef {object} MapeoManagerEvents
 * @property {(peers: PublicPeerInfo[]) => void} local-peers Emitted when the list of connected peers changes (new ones added, or connection status changes)
 * @property {(mapShare: MapShare) => void} map-share Emitted when a project has recieved a map share request
 * @property {(e: Error, mapShare: MapShareExtension) => void} map-share-error - Emitted when an incoming map share fails to be recieved due to formatting issues
 * @property {(projectId: string, deviceId: string, inviteId: string, name: string) => void} invite-link-join-request Emitted when an invite over the internet link has been redeemed, accept the deviceId to add them, name is the invitee's device name
 * @property {(err: Error, deviceId: string, inviteId: string) => void} invite-link-join-request-error Emitted when an invite over the internet has failed to be redeemed
 */

/**
 * @extends {TypedEmitter<MapeoManagerEvents>}
 */
export class MapeoManager extends TypedEmitter {
  #keyManager
  #projectSettingsIndexWriter
  #db
  #sqlite
  // Maps project public id -> project instance
  /** @type {Map<string, MapeoProject>} */
  #activeProjects
  // Maps project public id -> in-flight getProject() promise. Prevents
  // concurrent calls for the same not-yet-cached project from constructing
  // multiple MapeoProject instances over the same storage.
  /** @type {Map<string, Promise<MapeoProject>>} */
  #pendingProjects
  /** @type {CoreStorage} */
  #coreStorage
  #dbFolder
  /** @type {string} */
  #projectMigrationsFolder
  #deviceId
  #localPeers
  #inviteLinkStore
  #inviteLinks
  #inviteLinkRPC
  #invite
  #fastify
  #localDiscovery
  #remoteDiscovery
  #loggerBase
  #l
  #defaultConfigPath
  #makeWebsocket
  #userAgent
  #defaultIsArchiveDevice
  #untrustedTimeout
  #initialSyncTimeoutMs
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  #pendingInviteTimers = new Map()
  /** @type {boolean} */
  #testOnlyForceSyncFail = false
  /** False from {@link closeConnections} until {@link allowConnections} */
  #connectionsAllowed = true
  /** What InviteLinksApi last asked for */
  #listenForInviteLinks = false
  /** @type {undefined | import('p-defer').DeferredPromise<void>} */
  #pendingClose
  /** @type {undefined | ReturnType<typeof setTimeout>} */
  #graceTimer

  /**
   * @param {Object} opts
   * @param {Buffer} opts.rootKey 16-bytes of random data that uniquely identify the device, used to derive a 32-byte master key, which is used to derive all the keypairs used for Mapeo
   * @param {Buffer} [opts.masterKey] Previously derived 32-byte master key for `opts.rootKey`; skips the expensive derivation. See `@comapeo/crypto`
   * @param {string} opts.dbFolder Folder for sqlite Dbs. Folder must exist. Use ':memory:' to store everything in-memory
   * @param {string} opts.projectMigrationsFolder path for drizzle migrations folder for project database
   * @param {string} opts.clientMigrationsFolder path for drizzle migrations folder for client database
   * @param {string | CoreStorage} opts.coreStorage Folder for hypercore storage or a function that returns a RandomAccessStorage instance
   * @param {import('fastify').FastifyInstance} opts.fastify Fastify server instance
   * @param {String} [opts.defaultConfigPath]
   * @param {string} [opts.customMapPath] File path to a locally stored Styled Map Package (SMP).
   * @param {string} [opts.fallbackMapPath] File path to a locally stored Styled Map Package (SMP)
   * @param {string} [opts.defaultOnlineStyleUrl] URL for an online-hosted StyleJSON asset.
   * @param {boolean} [opts.defaultIsArchiveDevice] Whether the node is an archive device by default
   * @param {number} [opts.untrustedTimeout] How long to wait before disconnecting an untrusted peer
   * @param {number} [opts.__testOnlyInitialSyncTimeoutMs] Warning: Do not use! Overrides how long initial sync after joining or leaving a project may go without progress before giving up
   * @param {(url: string) => import('ws').WebSocket} [opts.makeWebsocket]
   * @param {import('./lib/server-request.js').AppInfo} [opts.appInfo] Name, version and platform of the app. Added to the `User-Agent` header of requests to servers, so a server can tell which app versions sync with it. Invalid values are ignored.
   * @param {import('hyperswarm').SwarmOpts} [opts.swarm]
   */
  constructor({
    rootKey,
    masterKey,
    dbFolder,
    projectMigrationsFolder,
    clientMigrationsFolder,
    coreStorage,
    fastify,
    swarm,
    defaultConfigPath,
    customMapPath,
    fallbackMapPath = DEFAULT_FALLBACK_MAP_FILE_PATH,
    defaultOnlineStyleUrl = DEFAULT_ONLINE_STYLE_URL,
    defaultIsArchiveDevice = DEFAULT_IS_ARCHIVE_DEVICE,
    untrustedTimeout = UNTRUSTED_TIMEOUT,
    __testOnlyInitialSyncTimeoutMs = INITIAL_SYNC_TIMEOUT_MS,
    makeWebsocket,
    appInfo,
  }) {
    super()
    this.#keyManager = new KeyManager(rootKey, { masterKey })
    this.#deviceId = getDeviceId(this.#keyManager)
    this.#defaultConfigPath = defaultConfigPath
    this.#defaultIsArchiveDevice = defaultIsArchiveDevice
    this.#untrustedTimeout = untrustedTimeout
    this.#initialSyncTimeoutMs = __testOnlyInitialSyncTimeoutMs
    const logger = (this.#loggerBase = new Logger({ deviceId: this.#deviceId }))
    this.#l = Logger.create('manager', logger)
    if (appInfo !== undefined && !isValidAppInfo(appInfo)) {
      this.#l.log('Ignoring invalid appInfo: %o', appInfo)
    }
    this.#userAgent = buildUserAgent(appInfo)
    this.#makeWebsocket = makeWebsocket ?? createMakeWebsocket(this.#userAgent)
    this.#dbFolder = dbFolder
    this.#projectMigrationsFolder = projectMigrationsFolder
    const sqlite = new Database(
      dbFolder === ':memory:'
        ? ':memory:'
        : path.join(dbFolder, CLIENT_SQLITE_FILE_NAME)
    )
    sqlite.pragma('journal_mode=WAL')
    this.#db = drizzle(sqlite)
    migrate(this.#db, {
      migrationsFolder: clientMigrationsFolder,
      migrationFns: {
        '0004_glorious_shape': this.#migrateLeftProjects.bind(this),
      },
    })

    this.#sqlite = sqlite

    this.#inviteLinkRPC = new InviteLinkRPC()
    this.#inviteLinkRPC.on('connection-ready', this.#replicate.bind(this))
    this.#inviteLinkRPC.on('connection', (stream, deviceId) => {
      // Only inbound peers are unknown to us. We dialled outbound ones
      // ourselves, and the invitor may take a long time to accept.
      if (stream.isInitiator) return
      const timer = setTimeout(() => {
        this.#pendingInviteTimers.delete(deviceId)
        this.#inviteLinkRPC.disconnect(deviceId)
      }, this.#untrustedTimeout)
      this.#pendingInviteTimers.set(deviceId, timer)
    })
    this.#inviteLinkRPC.on('disconnected', (deviceId) => {
      const timer = this.#pendingInviteTimers.get(deviceId)
      if (timer) {
        clearTimeout(timer)
        this.#pendingInviteTimers.delete(deviceId)
      }
    })
    this.#inviteLinkRPC.on('redeemed', ({ inviteId, name }, deviceId) => {
      this.#handleRedeemInviteOverInternet(deviceId, inviteId, name).catch(
        (e) => {
          this.emit(
            'invite-link-join-request-error',
            e,
            deviceId,
            inviteId.toString('hex')
          )
        }
      )
    })

    this.#localPeers = new LocalPeers({ logger })
    this.#localPeers.on('peers', (peers) => {
      this.emit('local-peers', omitPeerProtomux(peers))
    })
    this.#localPeers.on('discovery-key', (dk) => {
      if (this.#activeProjects.size === 0) {
        this.#l.log('Received dk %h but no active projects', dk)
      }
    })
    this.#localPeers.on('map-share', (deviceId, mapShareBase) =>
      this.#handleMapShare(deviceId, mapShareBase).catch((e) => {
        this.emit('map-share-error', e, mapShareBase)
        this.#l.log(
          'Error: Unable to handle incoming Map Share',
          ensureError(e)
        )
      })
    )

    this.#projectSettingsIndexWriter = new IndexWriter({
      tables: [projectSettingsTable],
      sqlite,
      logger,
    })
    this.#activeProjects = new Map()
    this.#pendingProjects = new Map()

    this.#invite = new InviteApi({
      rpc: this.#localPeers,
      queries: {
        getProjectByInviteId: (projectInviteId) =>
          this.#db
            .select()
            .from(projectKeysTable)
            .where(eq(projectKeysTable.projectInviteId, projectInviteId))
            .get(),
        addProject: this.addProject,
      },
      logger,
    })

    if (typeof coreStorage === 'string') {
      const pool = new RandomAccessFilePool(MAX_FILE_DESCRIPTORS)
      // @ts-expect-error
      this.#coreStorage = Hypercore.defaultStorage(coreStorage, { pool })
    } else {
      this.#coreStorage = coreStorage
    }

    this.#fastify = fastify
    this.#fastify.register(BlobServerPlugin, {
      prefix: BLOBS_PREFIX,
      getBlobStore: async (projectPublicId) => {
        const project = await this.getProject(projectPublicId)
        return project[kBlobStore]
      },
    })
    this.#fastify.register(IconServerPlugin, {
      prefix: ICONS_PREFIX,
      getProject: this.getProject.bind(this),
    })
    this.#fastify.register(MapServerPlugin, {
      prefix: MAPS_PREFIX,
      customMapPath,
      defaultOnlineStyleUrl,
      fallbackMapPath,
    })

    this.#localDiscovery = new LocalDiscovery({
      identityKeypair: this.#keyManager.getIdentityKeypair(),
      logger,
    })
    this.#localDiscovery.on('connection', this.#replicate.bind(this))
    this.#remoteDiscovery = new RemoteDiscovery({
      identityKeypair: this.#keyManager.getIdentityKeypair(),
      deriveSwarmIdentityKeypair: () => this.#swarmIdentity,
      swarm,
      logger,
    })
    this.#remoteDiscovery.on('connection', this.#replicateRemote.bind(this))
    this.#remoteDiscovery.on('error', (e) => {
      this.#l.log('Error: remote peer connection failed', ensureError(e))
    })

    this.#inviteLinkStore = new InviteLinksApi(
      this.#db,
      async (shouldListen) => {
        this.#listenForInviteLinks = shouldListen
        if (shouldListen) await this.#listenForInviteLinksIfAllowed()
        else await this.#remoteDiscovery.stop()
      }
    )
    // Resume listening for pending invite links from a previous session
    this.#inviteLinkStore.ready().catch((e) => {
      this.#l.log('Error: could not open invite link store', ensureError(e))
    })

    this.#inviteLinks = new InviteLinkJoiner({
      connectPeer: async (publicKey, opts) => {
        if (!this.#connectionsAllowed) throw new InviteConnectionError()
        return this.#remoteDiscovery.connectPeer(publicKey, opts)
      },
      inviteLinkRPC: this.#inviteLinkRPC,
      inviteApi: this.#invite,
      getDeviceInfo: async () => this.getDeviceInfo(),
    })
  }

  get deviceId() {
    return this.#deviceId
  }

  /**
   * @returns {import('./invite/invite-link-joiner.js').InviteLinkJoiner}
   */
  get inviteLinks() {
    return this.#inviteLinks
  }

  /**
   * @returns {KeyPair}
   */
  get #swarmIdentity() {
    return this.#keyManager.deriveSwarmIdentity(
      new Date(this.#inviteLinkStore.getSeedTime())
    )
  }

  /**
   * @param {'blobs' | 'icons' | 'maps'} mediaType
   * @returns {Promise<string>}
   */
  async #getMediaBaseUrl(mediaType) {
    /** @type {string | null} */
    let prefix = null

    switch (mediaType) {
      case 'blobs': {
        prefix = BLOBS_PREFIX
        break
      }
      case 'icons': {
        prefix = ICONS_PREFIX
        break
      }
      case 'maps': {
        prefix = MAPS_PREFIX
        break
      }
      default: {
        throw new ExhaustivenessError({ value: mediaType })
      }
    }

    const base = await getFastifyServerAddress(this.#fastify.server, {
      timeout: 5000,
    })

    return base + '/' + prefix
  }

  /**
   * @param {AuthedNoiseStream} noiseStream
   */
  #replicateRemote(noiseStream) {
    this.#inviteLinkRPC.handleConnection(noiseStream)
  }

  /**
   * @param {AuthedNoiseStream} noiseStream
   */
  #replicate(noiseStream) {
    const replicationStream = this.#localPeers.connect(noiseStream)
    noiseStream.once('close', this.#closeFinishedConnections)

    noiseStream.resume()

    openedNoiseSecretStream(noiseStream)
      .then((openedNoiseStream) => {
        if (openedNoiseStream.destroyed) return

        const deviceInfo = this.getDeviceInfo()
        if (!hasSavedDeviceInfo(deviceInfo)) return

        const deviceInfoToSend = {
          ...deviceInfo,
          features: RPC_FEATURES,
        }

        const peerId = peerIdFromNoise(
          /** @type {AuthedNoiseStream} */ (openedNoiseStream)
        )

        return this.#localPeers.sendDeviceInfo(peerId, deviceInfoToSend)
      })
      .catch((e) => {
        // Ignore error but log
        this.#l.log(
          'Failed to send device info to peer %h, error: %s',
          noiseStream.remotePublicKey,
          e.message
        )
      })

    return replicationStream
  }

  /**
   * @param {Buffer} keysCipher
   * @param {string} projectId
   * @returns {ProjectKeys}
   */
  #decodeProjectKeysCipher(keysCipher, projectId) {
    const nonce = projectIdToNonce(projectId)
    return ProjectKeys.decode(
      this.#keyManager.decryptLocalMessage(keysCipher, nonce)
    )
  }

  /**
   * @param {string} projectId
   * @returns {Pick<ConstructorParameters<typeof MapeoProject>[0], 'dbPath' | 'coreStorage'>}
   */
  #projectStorage(projectId) {
    return {
      dbPath:
        this.#dbFolder === ':memory:'
          ? ':memory:'
          : path.join(this.#dbFolder, projectId + '.db'),
      coreStorage: (name) => this.#coreStorage(path.join(projectId, name)),
    }
  }

  /**
   * The migration in file `0005_military_paper_doll.sql` adds a new
   * `hasLeftProject` that is used to track if a user has left a project.
   * Previously we did not have a way to track if a user had left a project,
   * other than checking their own role within a project. However, we can also
   * use the presence of an encryption key for the data cores as an indication
   * of whether a user has left, because we delete this as part of the leave
   * process, and we do not, prior to this migration, have any code which
   * deletes that for other reasons.
   */
  #migrateLeftProjects() {
    const existingProjectKeys = this.#db
      .select({
        projectId: projectKeysTable.projectId,
        hasLeftProject: projectKeysTable.hasLeftProject,
        keysCipher: projectKeysTable.keysCipher,
      })
      .from(projectKeysTable)
      .all()
    /** @type {{ projectId: string, hasLeftProject: boolean }[]} */
    const toMigrate = []
    for (const {
      projectId,
      hasLeftProject,
      keysCipher,
    } of existingProjectKeys) {
      if (hasLeftProject) continue
      const projectKeys = this.#decodeProjectKeysCipher(keysCipher, projectId)
      if (projectKeys.encryptionKeys && !projectKeys.encryptionKeys.data) {
        toMigrate.push({ projectId, hasLeftProject: true })
      }
    }
    if (toMigrate.length === 0) return
    this.#db.transaction((tx) => {
      for (const { projectId, hasLeftProject } of toMigrate) {
        tx.update(projectKeysTable)
          .set({ hasLeftProject })
          .where(eq(projectKeysTable.projectId, projectId))
          .run()
      }
    })
  }

  /**
   * Helper to encrypt project keys when saving to the projectKeys table
   * @param {Omit<typeof projectKeysTable.$inferInsert, 'keysCipher'> & { projectKeys: ProjectKeys }} opts
   */
  #saveToProjectKeysTable({ projectKeys, ...values }) {
    const encoded = ProjectKeys.encode(projectKeys).finish()
    const nonce = projectIdToNonce(values.projectId)

    const keysCipher = this.#keyManager.encryptLocalMessage(
      Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength),
      nonce
    )

    this.#db
      .insert(projectKeysTable)
      .values({
        keysCipher,
        ...values,
      })
      .onConflictDoUpdate({
        target: projectKeysTable.projectId,
        set: { keysCipher, ...values },
      })
      .run()
  }

  /**
   * Create a new project.
   *
   * @param {{ name?: string, configPath?: string, projectColor?: string, projectDescription?: string }} [options]
   * @returns {Promise<string>} Project public id
   */
  async createProject({
    name,
    configPath = this.#defaultConfigPath,
    projectColor,
    projectDescription,
  } = {}) {
    // 1. Create project keypair
    const projectKeypair = KeyManager.generateProjectKeypair()

    // 2. Create namespace encryption keys
    /** @type {Record<Namespace, Buffer>} */
    const encryptionKeys = {
      auth: randomBytes(32),
      blob: randomBytes(32),
      blobIndex: randomBytes(32),
      config: randomBytes(32),
      data: randomBytes(32),
    }

    // 3. Save keys to client db  projectKeys table
    /** @type {ProjectKeys} */
    const keys = {
      projectKey: projectKeypair.publicKey,
      projectSecretKey: projectKeypair.secretKey,
      encryptionKeys,
    }

    const projectId = projectKeyToId(keys.projectKey)
    const projectPublicId = projectKeyToPublicId(keys.projectKey)
    const projectInviteId = projectKeyToProjectInviteId(keys.projectKey)

    this.#saveToProjectKeysTable({
      projectId,
      projectPublicId,
      projectInviteId,
      projectKeys: keys,
    })

    // 4. Create MapeoProject instance
    const project = await this.#createProjectInstance({
      encryptionKeys,
      projectKey: projectKeypair.publicKey,
      projectSecretKey: projectKeypair.secretKey,
    })

    // 5. Write project settings to project instance
    await project.$setProjectSettings({
      name,
      projectColor,
      projectDescription,
    })

    // 6. Write device info into project
    const deviceInfo = this.getDeviceInfo()
    if (hasSavedDeviceInfo(deviceInfo)) {
      await project[kSetOwnDeviceInfo](deviceInfo)
    }

    // TODO: Close the project instance instead of keeping it around
    this.#activeProjects.set(projectPublicId, project)
    project.$sync[kSetConnectionsAllowed](this.#connectionsAllowed)

    // Make sure to clean up when closed, but only if this instance is still
    // the cached one (a stale instance closing must not evict the live one).
    project.once('close', () => {
      if (this.#activeProjects.get(projectPublicId) === project) {
        this.#activeProjects.delete(projectPublicId)
      }
      // A closed project emits no more sync state
      this.#closeFinishedConnections()
    })

    // 7. Load config, if relevant
    // TODO: see how to expose warnings to frontend
    // eslint-disable-next-line no-unused-vars
    let warnings
    if (configPath) {
      // eslint-disable-next-line no-unused-vars
      warnings = await project.importConfig({ configPath })
    }

    this.#l.log(
      'created project %h, public id: %S',
      projectKeypair.publicKey,
      projectPublicId
    )

    // 7. Return project public id
    return projectPublicId
  }

  /**
   * @param {string} projectPublicId
   * @returns {Promise<MapeoProject>}
   */
  async getProject(projectPublicId) {
    // 1. Check for existing active project
    const activeProject = this.#activeProjects.get(projectPublicId)

    if (activeProject) return activeProject

    // If a getProject() for this project is already in flight, return the same
    // promise so we don't construct a second MapeoProject instance over the
    // same SQLite file / corestore directory.
    const pendingProject = this.#pendingProjects.get(projectPublicId)
    if (pendingProject) return pendingProject

    const pending = this.#getProjectInternal(projectPublicId)
    this.#pendingProjects.set(projectPublicId, pending)
    try {
      return await pending
    } finally {
      this.#pendingProjects.delete(projectPublicId)
    }
  }

  /** @param {string} projectPublicId */
  async #getProjectInternal(projectPublicId) {
    // 2. Create project instance
    const projectKeysTableResult = this.#db
      .select({
        projectId: projectKeysTable.projectId,
        keysCipher: projectKeysTable.keysCipher,
        hasLeftProject: projectKeysTable.hasLeftProject,
      })
      .from(projectKeysTable)
      .where(eq(projectKeysTable.projectPublicId, projectPublicId))
      .get()

    if (!projectKeysTableResult) {
      throw new NotFoundError(`Project ID ${projectPublicId} not found`)
    }

    const { projectId } = projectKeysTableResult

    const projectKeys = this.#decodeProjectKeysCipher(
      projectKeysTableResult.keysCipher,
      projectId
    )

    const project = await this.#createProjectInstance(projectKeys)
    // The leaveProject action could fail before completing, which would mean
    // that data would not be cleared. To be safe, attempt to clear data when
    // trying to create a project instance if we have marked the project as
    // "left".
    if (projectKeysTableResult.hasLeftProject) {
      await project[kProjectLeave]()
    }

    // 3. Keep track of project instance as we know it's a properly existing project
    this.#activeProjects.set(projectPublicId, project)
    project.$sync[kSetConnectionsAllowed](this.#connectionsAllowed)

    // Make sure to clean up when closed, but only if this instance is still
    // the cached one (a stale instance closing must not evict the live one).
    project.once('close', () => {
      if (this.#activeProjects.get(projectPublicId) === project) {
        this.#activeProjects.delete(projectPublicId)
      }
      // A closed project emits no more sync state
      this.#closeFinishedConnections()
    })

    return project
  }

  /** @param {ProjectKeys} projectKeys */
  async #createProjectInstance(projectKeys) {
    validateProjectKeys(projectKeys)
    const projectId = keyToId(projectKeys.projectKey)
    const isArchiveDevice = this.getIsArchiveDevice()
    const project = new MapeoProject({
      ...this.#projectStorage(projectId),
      ...projectKeys,
      projectMigrationsFolder: this.#projectMigrationsFolder,
      keyManager: this.#keyManager,
      getSwarmPublicKey: () => this.#swarmIdentity.publicKey,
      sharedDb: this.#db,
      sharedIndexWriter: this.#projectSettingsIndexWriter,
      localPeers: this.#localPeers,
      inviteLinkRPC: this.#inviteLinkRPC,
      inviteLinks: this.#inviteLinkStore,
      logger: this.#loggerBase,
      getMediaBaseUrl: this.#getMediaBaseUrl.bind(this),
      isArchiveDevice,
      makeWebsocket: this.#makeWebsocket,
      userAgent: this.#userAgent,
      getFallbackProjectInfo: () => {
        return this.#db
          .select({ projectInfo: projectKeysTable.projectInfo })
          .from(projectKeysTable)
          .where(eq(projectKeysTable.projectId, projectId))
          .get()?.projectInfo
      },
    })
    project.$sync.on('sync-state', this.#closeFinishedConnections)

    return project
  }

  /**
   * @param {{ includeLeft?: boolean }} [opts]
   * @returns {Promise<Array<ListedProject>>}
   */
  async listProjects({ includeLeft = false } = {}) {
    // We use the project keys table as the source of truth for projects that exist
    // because we will always update this table when doing a create or add
    // whereas the project table will only have projects that have been created, or added + synced
    const allProjectKeysResult = this.#db
      .select({
        projectId: projectKeysTable.projectId,
        projectPublicId: projectKeysTable.projectPublicId,
        projectInfo: projectKeysTable.projectInfo,
        hasLeftProject: projectKeysTable.hasLeftProject,
      })
      .from(projectKeysTable)
      .all()

    const allProjectSettingsResult =
      /** @satisfies {Array<ListedProjectSettings>} */ (
        this.#db
          .select({
            docId: projectSettingsTable.docId,
            createdAt: projectSettingsTable.createdAt,
            updatedAt: projectSettingsTable.updatedAt,
            name: projectSettingsTable.name,
            projectColor: projectSettingsTable.projectColor,
            projectDescription: projectSettingsTable.projectDescription,
            sendStats: projectSettingsTable.sendStats,
          })
          .from(projectSettingsTable)
          .all()
          .map((p) => deNullify(p))
      )

    /** @type {Array<ListedProject>} */
    const result = []

    for (const {
      projectId,
      projectPublicId,
      projectInfo,
      hasLeftProject,
    } of allProjectKeysResult) {
      const projectSettings = allProjectSettingsResult.find(
        (p) => p.docId === projectId
      )

      if (hasLeftProject && includeLeft) {
        result.push({
          ...projectInfo,
          projectId: projectPublicId,
          status: 'left',
        })
      } else if (projectSettings) {
        result.push({
          ...excludeKeys(projectSettings, ['docId']),
          projectId: projectPublicId,
          status: 'joined',
        })
      } else if (!hasLeftProject) {
        result.push({
          ...projectInfo,
          projectId: projectPublicId,
          status: 'joining',
        })
      }
    }

    return result
  }

  /**
   * Add a project to this device. After adding a project the client should
   * await `project.$waitForInitialSync()` to ensure that the device has
   * downloaded their proof of project membership and the project config.
   *
   * @param {ProjectToAddDetails} projectToAddDetails
   * @param {{ waitForSync?: boolean }} [opts] Set opts.waitForSync = false to not wait for sync during addProject()
   * @returns {Promise<string>}
   */
  addProject = async (
    {
      projectKey,
      encryptionKeys,
      projectName,
      projectColor,
      projectDescription,
      sendStats = false,
      invitorWroteDeviceInfo = false,
      leaveOnFail = false,
    },
    { waitForSync = true } = {}
  ) => {
    const projectPublicId = projectKeyToPublicId(projectKey)

    // 1. Check if the project exists in the project keys table
    // If it does, that means the project has already been either created or added before
    const projectId = projectKeyToId(projectKey)
    const projectInviteId = projectKeyToProjectInviteId(projectKey)
    /** @type {ProjectKeys['projectSecretKey']} */
    let projectSecretKey = undefined

    const existingProject = this.#db
      .select()
      .from(projectKeysTable)
      .where(and(eq(projectKeysTable.projectId, projectId)))
      .get()

    if (existingProject && existingProject.hasLeftProject !== true) {
      throw new ProjectExistsError({ projectPublicId })
    }

    // 2. Check for an active project
    const activeProject = this.#activeProjects.get(projectPublicId)

    // If the project keys don't exist or have left and we have an active project
    // It means we must have left the project and it's still loaded in memory but cleared
    // We should close it so we can open a fresh copy
    if (activeProject) {
      await activeProject.close()
    }

    if (existingProject) {
      const projectKeys = this.#decodeProjectKeysCipher(
        existingProject.keysCipher,
        projectId
      )
      projectSecretKey = projectKeys.projectSecretKey
    }

    // No awaits here - need to update table in same tick as the projectExists check

    // 3. Update the project keys table
    this.#saveToProjectKeysTable({
      projectId,
      projectPublicId,
      projectInviteId,
      projectKeys: {
        projectKey,
        projectSecretKey,
        encryptionKeys,
      },
      projectInfo: {
        name: projectName,
        projectColor,
        projectDescription,
        sendStats,
      },
      hasLeftProject: false,
    })

    // Any errors from here we need to remove project from db because it has not
    // been fully added and synced
    let project = null
    try {
      project = await this.getProject(projectPublicId)
      this.#activeProjects.set(projectPublicId, project)
    } catch (e) {
      // Only happens if getProject or the the DB insert fails
      this.#l.log('ERROR: could not add project', e)
      this.#db
        .delete(projectKeysTable)
        .where(eq(projectKeysTable.projectId, projectId))
        .run()
      throw ensureKnownError(e)
    }

    // Only write info on invite if configured
    if (!invitorWroteDeviceInfo) {
      try {
        const deviceInfo = this.getDeviceInfo()
        if (hasSavedDeviceInfo(deviceInfo)) {
          await project[kSetOwnDeviceInfo](deviceInfo)
        }
      } catch (e) {
        // Can ignore an error trying to write device info
        this.#l.log(
          'ERROR: failed to write project %h deviceInfo %o',
          projectKey,
          e
        )
      }
    }

    // 5. Wait for initial project sync
    if (waitForSync) {
      try {
        if (this.#testOnlyForceSyncFail) throw new SyncTimeoutError()
        await project.$sync.waitForSync('initial', {
          timeoutMs: this.#initialSyncTimeoutMs,
          errorOnNoPeers: true,
        })
      } catch (e) {
        this.#l.log(
          'ERROR: could not do initial project sync, leaving %b',
          e,
          leaveOnFail
        )
        if (leaveOnFail) {
          // Delete keys and mark as left
          this.#saveToProjectKeysTable({
            projectId,
            projectPublicId,
            projectInviteId,
            projectInfo: {
              name: projectName,
              projectColor,
              projectDescription,
              sendStats,
            },
            projectKeys: {
              projectKey,
              projectSecretKey,
              encryptionKeys: encryptionKeys
                ? { auth: encryptionKeys.auth }
                : undefined,
            },
            hasLeftProject: true,
          })

          this.#db
            .delete(projectSettingsTable)
            .where(eq(projectSettingsTable.docId, projectId))
            .run()

          // We'll just clear the data without assigning the left role
          // since the invitor will add the blocked role already
          await project[kClearData]()
          throw new InitialSyncFailedError()
        }
      }
    }
    this.#l.log('Added project %h, public ID: %S', projectKey, projectPublicId)
    return projectPublicId
  }

  /**
   * @typedef {import('./schema/client.js').DeviceInfoParam['deviceType']} RPCDeviceType
   */

  /**
   * @template {import('type-fest').Exact<
   * import('./schema/client.js').DeviceInfoParam & {deviceType?: RPCDeviceType}, T>} T
   * @param {T} deviceInfo
   */
  async setDeviceInfo(deviceInfo) {
    const values = {
      deviceId: this.#deviceId,
      deviceInfo,
    }
    this.#db
      .insert(deviceSettingsTable)
      .values(values)
      .onConflictDoUpdate({
        target: deviceSettingsTable.deviceId,
        set: values,
      })
      .run()

    const listedProjects = await this.listProjects()
    await Promise.all(
      listedProjects.map(async ({ projectId }) => {
        const project = await this.getProject(projectId)
        await project[kSetOwnDeviceInfo](deviceInfo)
      })
    )

    if (deviceInfo.deviceType !== 'selfHostedServer') {
      /** @type {RPCDeviceType} */
      const deviceType = deviceInfo.deviceType
      // We have to make a copy of this because TypeScript can't guarantee that
      // `deviceInfo` won't be mutated by the time it gets to the
      // `sendDeviceInfo` call below.
      const deviceInfoToSend = {
        ...deviceInfo,
        deviceType,
        features: RPC_FEATURES,
      }
      await Promise.all(
        this.#localPeers.peers
          .filter(({ status }) => status === 'connected')
          .map((peer) =>
            this.#localPeers.sendDeviceInfo(peer.deviceId, deviceInfoToSend)
          )
      )
    }

    this.#l.log('set device info %o', deviceInfo)
  }

  /**
   * @returns {(
   *   {
   *     deviceId: string;
   *     deviceType: DeviceInfoParam['deviceType'];
   *   } & Partial<DeviceInfoParam>
   * )}
   */
  getDeviceInfo() {
    const row = this.#db
      .select()
      .from(deviceSettingsTable)
      .where(eq(deviceSettingsTable.deviceId, this.#deviceId))
      .get()
    return {
      deviceId: this.#deviceId,
      deviceType: DeviceInfo_DeviceType.device_type_unspecified,
      ...row?.deviceInfo,
    }
  }

  /**
   * Set whether this device is an archive device. Archive devices will download
   * all media during sync, where-as non-archive devices will not download media
   * original variants, and only download preview and thumbnail variants.
   * @param {boolean} isArchiveDevice
   * @returns {void}
   */
  setIsArchiveDevice(isArchiveDevice) {
    const values = { deviceId: this.#deviceId, isArchiveDevice }
    const result = this.#db
      .insert(deviceSettingsTable)
      .values(values)
      .onConflictDoUpdate({
        target: deviceSettingsTable.deviceId,
        set: values,
      })
      .run()
    if (!result || result.changes === 0) {
      throw new FailedToSetIsArchiveDeviceError()
    }
    for (const project of this.#activeProjects.values()) {
      project[kSetIsArchiveDevice](isArchiveDevice)
    }
  }

  /**
   * Get whether this device is an archive device. Archive devices will download
   * all media during sync, where-as non-archive devices will not download media
   * original variants, and only download preview and thumbnail variants.
   * @returns {boolean} isArchiveDevice
   */
  getIsArchiveDevice() {
    const row = this.#db
      .select()
      .from(deviceSettingsTable)
      .where(eq(deviceSettingsTable.deviceId, this.#deviceId))
      .get()
    if (typeof row?.isArchiveDevice === 'boolean') {
      return row.isArchiveDevice
    } else {
      return this.#defaultIsArchiveDevice
    }
  }

  /**
   * @returns {InviteApi}
   */
  get invite() {
    return this.#invite
  }

  /**
   * Toggle whether the next `addProject` call fails during initial sync.
   * Test-only.
   * @param {boolean} shouldFail
   * @returns {void}
   */
  [kForceAddProjectFail](shouldFail) {
    this.#testOnlyForceSyncFail = shouldFail
  }

  /**
   * Listen for connections from devices on the local network, and permit
   * connections to local devices ({@link connectLocalPeer}), to servers and,
   * for invite links, over the internet. Cancels a {@link closeConnections}
   * that is still finishing, and connects to the servers of every open project
   * that has data sync on. Can be called repeatedly.
   *
   * @returns {Promise<{ name: string, port: number }>} What to advertise to
   * local devices. The port is the one used before if it is still free.
   */
  async allowConnections() {
    this.#connectionsAllowed = true
    this.#settleClose()
    for (const project of this.#activeProjects.values()) {
      project.$sync[kSetConnectionsAllowed](true)
    }
    const listening = await this.#localDiscovery.startListening()
    try {
      await this.#listenForInviteLinksIfAllowed()
    } catch (e) {
      this.#l.log('Error: could not listen for invite links', ensureError(e))
    }
    return listening
  }

  async #listenForInviteLinksIfAllowed() {
    if (this.#listenForInviteLinks && this.#connectionsAllowed) {
      await this.#remoteDiscovery.start()
    }
  }

  /**
   * Stop listening at once, accept and make no new connections, and close
   * each open connection once nothing is left to sync over it, or nothing has
   * moved for 30 seconds. A connection to a local device is closed when that
   * holds in every open project. Whether data sync is on does not change, so
   * it carries on after {@link allowConnections}. Connections over the
   * internet are closed at once, and so is a connection to a device that has
   * only just connected, if no project has started to sync with it or data
   * sync has yet to start with it.
   *
   * @param {object} [opts]
   * @param {number} [opts.graceMs] Close whatever is still open after this
   * many milliseconds. By default there is no limit. The last call sets it.
   * @returns {Promise<void>} Resolves once every connection is closed, or
   * when {@link allowConnections} is called.
   */
  async closeConnections({ graceMs } = {}) {
    this.#connectionsAllowed = false
    const listenerClosed = this.#localDiscovery.stopListening()
    const internetClosed = this.#remoteDiscovery.stop().catch((e) => {
      this.#l.log('Error: could not close internet connections', ensureError(e))
    })
    for (const project of this.#activeProjects.values()) {
      project.$sync[kSetConnectionsAllowed](false)
    }
    const { promise } = (this.#pendingClose ??= pDefer())
    clearTimeout(this.#graceTimer)
    if (graceMs !== undefined) {
      this.#graceTimer = setTimeout(() => {
        for (const connection of this.#localDiscovery.connections) {
          connection.destroy()
        }
        for (const project of this.#activeProjects.values()) {
          project.$sync[kTerminateServerConnections]()
        }
      }, graceMs)
    }
    this.#closeFinishedConnections()
    await Promise.all([promise, listenerClosed, internetClosed])
  }

  /**
   * While {@link closeConnections} is pending, close each connection that
   * every open project is finished with, and resolve once none is left.
   */
  #closeFinishedConnections = () => {
    if (!this.#pendingClose) return
    const projects = [...this.#activeProjects.values()]
    let isClosed = !projects.some((p) => p.$sync[kHasServerConnections]())
    for (const connection of this.#localDiscovery.connections) {
      isClosed = false
      if (projects.every((p) => p.$sync[kCanClose](connection.userData))) {
        connection.destroy()
      }
    }
    if (isClosed) this.#settleClose()
  }

  #settleClose() {
    clearTimeout(this.#graceTimer)
    this.#pendingClose?.resolve()
    this.#pendingClose = undefined
  }

  /**
   * @deprecated Use {@link allowConnections}.
   * @returns {Promise<{ name: string, port: number }>}
   */
  startLocalPeerDiscoveryServer() {
    return this.allowConnections()
  }

  /**
   * @deprecated Use {@link closeConnections}, with `graceMs` in place of
   * `force` and `timeout`.
   * @param {object} [opts]
   * @param {boolean} [opts.force=false]
   * @param {number} [opts.timeout=0]
   * @returns {Promise<void>}
   */
  stopLocalPeerDiscoveryServer({ force = false, timeout = 0 } = {}) {
    return this.closeConnections({ graceMs: force ? timeout : undefined })
  }

  /**
   * Connect to a device on the local network. Does nothing after
   * {@link closeConnections}, until {@link allowConnections}.
   *
   * @type {LocalDiscovery['connectPeer']}
   */
  connectLocalPeer(peer) {
    if (!this.#connectionsAllowed) return
    this.#localDiscovery.connectPeer(peer)
  }

  /**
   * @returns {Promise<PublicPeerInfo[]>}
   */
  async listLocalPeers() {
    return omitPeerProtomux(this.#localPeers.peers)
  }

  /**
   * @deprecated Use {@link closeConnections}.
   * @returns {void}
   */
  onBackgrounded() {
    this.closeConnections().catch((e) => {
      this.#l.log('Error: could not close connections', ensureError(e))
    })
  }

  /**
   * @deprecated Use {@link allowConnections}.
   * @returns {void}
   */
  onForegrounded() {
    this.allowConnections().catch((e) => {
      this.#l.log('Error: could not allow connections', ensureError(e))
    })
  }

  /**
   * @param {string} projectPublicId
   */
  async leaveProject(projectPublicId) {
    const row = this.#db
      .select({
        keysCipher: projectKeysTable.keysCipher,
        projectId: projectKeysTable.projectId,
        projectInfo: projectKeysTable.projectInfo,
      })
      .from(projectKeysTable)
      .where(eq(projectKeysTable.projectPublicId, projectPublicId))
      .get()

    if (!row) {
      throw new NotFoundError(`Project ID ${projectPublicId} not found`)
    }

    const { keysCipher, projectId, projectInfo } = row

    const projectKeys = this.#decodeProjectKeysCipher(keysCipher, projectId)
    const projectInviteId = projectKeyToProjectInviteId(projectKeys.projectKey)

    const updatedEncryptionKeys = projectKeys.encryptionKeys
      ? // Delete all encryption keys except for auth
        { auth: projectKeys.encryptionKeys.auth }
      : undefined

    this.#saveToProjectKeysTable({
      projectId,
      projectPublicId,
      projectInviteId,
      projectInfo,
      projectKeys: {
        ...projectKeys,
        encryptionKeys: updatedEncryptionKeys,
      },
      hasLeftProject: true,
    })

    this.#db
      .delete(projectSettingsTable)
      .where(eq(projectSettingsTable.docId, projectId))
      .run()

    const project = await this.getProject(projectPublicId)

    await project[kProjectLeave]()

    // Failure to sync the leave action (e.g. due to poor connectivity with a
    // peer) should not throw this `leaveProject()` action, because an API
    // consumer reads the error as a failure to leave, but leave has already
    // happened. This is a "best effort" attempt to sync the leave state. If it
    // fails, it will sync on the next connection.
    try {
      await project.$sync.waitForSync('initial', {
        timeoutMs: this.#initialSyncTimeoutMs,
      })
    } catch {
      // Ignore — propagation is opportunistic.
    }
  }

  /**
   * Send a map share offer to the peer with device ID `mapShare.receiverDeviceId`
   *
   * @param {MapShareSend} mapShare
   * @param {object} [options]
   * @param {boolean} [options.__testOnlyBypassValidation=false] Warning: Do not use!
   */
  async sendMapShare(mapShare, { __testOnlyBypassValidation = false } = {}) {
    const { receiverDeviceId, ...mapShareData } = mapShare
    const receiverDeviceKey = Buffer.from(receiverDeviceId, 'hex')

    /** @type {MapShareExtension} */
    // @ts-expect-error readonly fields being assigned as mutable
    const shareExtension = {
      ...mapShareData,
      receiverDeviceKey,
    }
    if (!__testOnlyBypassValidation) {
      validateMapShareExtension(shareExtension)
    }
    await this.#localPeers.sendMapShare(receiverDeviceId, shareExtension)
  }

  /**
   * @param {import('./local-peers.js').PeerInfo} sender
   * @param {MapShareExtension} mapShareBase
   */
  async #handleMapShare(sender, mapShareBase) {
    const mapShareReceivedAt = Date.now()

    validateMapShareExtension(mapShareBase)

    const { receiverDeviceKey, ...mapShareData } = mapShareBase

    const receiverDeviceId = receiverDeviceKey.toString('hex')

    if (receiverDeviceId !== this.#deviceId) {
      throw new InvalidMapShareReceiverError()
    }

    /** @type {MapShare} */
    const mapShare = {
      ...mapShareData,
      senderDeviceId: sender.deviceId,
      senderDeviceName: sender.name,
      mapShareReceivedAt,
      receiverDeviceId,
    }

    this.emit('map-share', mapShare)
  }

  /**
   *
   * @param {string} peerId
   * @param {Buffer} inviteId
   * @param {string} name Invitee's device name
   */
  async #handleRedeemInviteOverInternet(peerId, inviteId, name) {
    const inviteIdString = inviteId.toString('hex')
    const invite = await this.#inviteLinkStore.getById(inviteIdString)

    if (!invite) {
      try {
        await this.#inviteLinkRPC.redeemAck(inviteId, peerId)
        await this.#inviteLinkRPC.deny(inviteId, peerId, 'unknown_invite_id')
      } catch (e) {
        // This error happens sometimes since both sides break the conn on deny
        if (ensureKnownError(e).code !== RPCDisconnectBeforeAckError.code) {
          throw e
        }
      }
      await this.#remoteDiscovery.disconnectPeer(peerId)
      throw new UnknownInviteIDRedeemAttemptError()
    }

    const timer = this.#pendingInviteTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this.#pendingInviteTimers.delete(peerId)
    }

    const { projectId } = invite

    const project = await this.getProject(projectId)

    await project.$member[kHandleRedeemInviteOverInternet](peerId, invite)

    this.emit(
      'invite-link-join-request',
      projectId,
      peerId,
      inviteIdString,
      name
    )
  }

  async getMapStyleJsonUrl() {
    await timeoutPromise(Promise.resolve(this.#fastify.ready()), {
      milliseconds: 1000,
    })
    return (await this.#getMediaBaseUrl('maps')) + '/style.json'
  }

  /**
   * Cleans up open resorces and closes open projects
   * @returns {Promise<void>}
   */
  async close() {
    for (const timer of this.#pendingInviteTimers.values()) {
      clearTimeout(timer)
    }
    this.#pendingInviteTimers.clear()
    await this.#inviteLinkStore.close()
    await this.#remoteDiscovery.close()
    // This added for workers PR
    // await this.#projectSettingsIndexWriter.close()
    await Promise.all(
      [...this.#activeProjects.values()].map((project) => project.close())
    )
    this.#sqlite.close()
  }
}

// We use the `protomux` property of connected peers internally, but we don't
// expose it to the API. I have avoided using a private symbol for this for fear
// that we could accidentally keep references around of protomux instances,
// which could cause a memory leak (it shouldn't, but just to eliminate the
// possibility)

/**
 * Remove the protomux property of connected peers
 *
 * @param {import('./local-peers.js').PeerInfo[]} peers
 * @returns {PublicPeerInfo[]}
 */
function omitPeerProtomux(peers) {
  return peers.map((peer) =>
    'protomux' in peer ? omit(peer, ['protomux']) : peer
  )
}

/**
 * @param {ProjectKeys} projectKeys
 * @returns {asserts projectKeys is ValidatedProjectKeys}
 */
function validateProjectKeys(projectKeys) {
  if (!projectKeys.encryptionKeys) {
    throw new EncryptionKeysNotFoundError()
  }
}

/**
 * @param {Awaited<ReturnType<typeof MapeoManager.prototype.getDeviceInfo>>} partialDeviceInfo
 * @returns {partialDeviceInfo is import('./generated/rpc.js').DeviceInfo}
 */
function hasSavedDeviceInfo(partialDeviceInfo) {
  return Boolean(partialDeviceInfo.name)
}

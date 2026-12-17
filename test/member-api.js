import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { KeyManager } from '@comapeo/crypto'

import {
  MemberApi,
  kHandleRedeemInviteOverInternet,
} from '../src/member-api.js'
import { LocalPeers } from '../src/local-peers.js'
import { MEMBER_ROLE_ID, BLOCKED_ROLE_ID, ROLES } from '../src/roles.js'
import {
  DeviceInfo_DeviceType,
  InviteResponse_Decision,
} from '../src/generated/rpc.js'
import {
  makeInviteURL,
  parseInviteURL,
  URL_VERSION,
} from '../src/invite/invite-urls.js'
import { MockInviteLinkRPC } from './helpers/invite-link-rpc.js'
/** @import { InviteLinkParams } from '../src/invite/invite-urls.js' */
import {
  NotFoundError,
  InvalidInviteURLKeyParameterError,
  InvalidInviteURLRoleError,
  InvalidInviteURLVersion,
  MissingInviteURLParameter,
  ensureKnownError,
  InviteCancelledByJoinerError,
} from '../src/errors.js'
import { CrockfordBase32 } from 'crockford-base32'
import pDefer from 'p-defer'
import { pEvent } from 'p-event'

/** @import { ProjectJoinDetails } from '../src/generated/rpc.js' */
/** @import WebSocket from 'ws' */
/** @import { InviteLinkCreate, InviteLinkRecord } from '../src/invite/invite-links-api.js' */

const MAX_URL_LENGTH = 256

test('serialize and parse invite URLs', () => {
  const testSwarmPublicKey = randomBytes(32).toString('hex')
  const testInviteId = randomBytes(32).toString('hex')
  // Timestamp gets rounded to seconds anyway
  const expiresAt = Math.round(Date.now() / 1000) * 1000
  /** @type {InviteLinkParams} */
  const params = {
    inviteIdString: testInviteId,
    swarmPublicKey: testSwarmPublicKey,
    invitorName: 'some name here',
    projectName: 'my cool project',
    expiresAt,
    roleId: MEMBER_ROLE_ID,
    version: URL_VERSION,
  }
  const url = makeInviteURL(params)

  assert(url.length < MAX_URL_LENGTH, 'URL smaller than the max')

  const parsedParams = parseInviteURL(url)

  assert.deepEqual(parsedParams, params, 'got same params that got passed in')
})

test('parseInviteURL throws on non-32-byte invite id', () => {
  // Encode only 16 bytes instead of 32
  const shortKey = CrockfordBase32.encode(randomBytes(16))
  const url = `https://i.comapeo.app/invite/#i=${shortKey}&d=${CrockfordBase32.encode(
    randomBytes(32)
  )}&n=test&p=test&e=${Math.floor(Date.now() / 1000)}&r=m&v=${URL_VERSION}`

  assert.throws(
    () => parseInviteURL(url),
    {
      code: InvalidInviteURLKeyParameterError.code,
    },
    'should throw InvalidInviteURLKeyParameterError for short invite id'
  )
})

test('parseInviteURL throws on non-32-byte swarm public key', () => {
  // Encode only 16 bytes instead of 32
  const shortKey = CrockfordBase32.encode(randomBytes(16))
  const url = `https://i.comapeo.app/invite/#i=${CrockfordBase32.encode(
    randomBytes(32)
  )}&d=${shortKey}&n=test&p=test&e=${Math.floor(
    Date.now() / 1000
  )}&r=m&v=${URL_VERSION}`

  assert.throws(
    () => parseInviteURL(url),
    {
      code: InvalidInviteURLKeyParameterError.code,
    },
    'should throw InvalidInviteURLKeyParameterError for short swarm public key'
  )
})

test('parseInviteURL throws on missing role param', () => {
  const url = `https://i.comapeo.app/invite/#i=${CrockfordBase32.encode(
    randomBytes(32)
  )}&d=${CrockfordBase32.encode(randomBytes(32))}&n=test&p=test&e=${Math.floor(
    Date.now() / 1000
  )}&v=${URL_VERSION}`

  assert.throws(
    () => parseInviteURL(url),
    {
      code: MissingInviteURLParameter.code,
      message: /missing the r parameter/,
    },
    'should throw MissingInviteURLParameter when r is missing'
  )
})

test('parseInviteURL throws on invalid role value', () => {
  const url = `https://i.comapeo.app/invite/#i=${CrockfordBase32.encode(
    randomBytes(32)
  )}&d=${CrockfordBase32.encode(randomBytes(32))}&n=test&p=test&e=${Math.floor(
    Date.now() / 1000
  )}&r=x&v=${URL_VERSION}`

  assert.throws(
    () => parseInviteURL(url),
    {
      code: InvalidInviteURLRoleError.code,
    },
    'should throw InvalidInviteURLRoleError for unknown role value'
  )
})

test('parseInviteURL throws on missing version param', () => {
  const url = `https://i.comapeo.app/invite/#i=${CrockfordBase32.encode(
    randomBytes(32)
  )}&d=${CrockfordBase32.encode(randomBytes(32))}&n=test&p=test&e=${Math.floor(
    Date.now() / 1000
  )}&r=m`

  assert.throws(
    () => parseInviteURL(url),
    {
      code: MissingInviteURLParameter.code,
      message: /missing the v parameter/,
    },
    'should throw MissingInviteURLParameter when v is missing'
  )
})

test('parseInviteURL checks the version before other params', async (t) => {
  const otherVersion = String(Number(URL_VERSION) + 1)
  const key = (byteLength = 32) =>
    CrockfordBase32.encode(randomBytes(byteLength))
  const expiry = Math.floor(Date.now() / 1000)

  const linksWithoutVersion = {
    'otherwise valid link': `i=${key()}&d=${key()}&n=test&p=test&e=${expiry}&r=m`,
    'missing params': `i=${key()}`,
    'unknown role value': `i=${key()}&d=${key()}&n=test&p=test&e=${expiry}&r=x`,
    'wrong-length invite id': `i=${key(
      16
    )}&d=${key()}&n=test&p=test&e=${expiry}&r=m`,
    'wrong-length swarm public key': `i=${key()}&d=${key(
      48
    )}&n=test&p=test&e=${expiry}&r=m`,
  }

  for (const [name, params] of Object.entries(linksWithoutVersion)) {
    await t.test(name, () => {
      for (const hash of [
        `${params}&v=${otherVersion}`,
        `v=${otherVersion}&${params}`,
      ]) {
        assert.throws(
          () => parseInviteURL(`https://i.comapeo.app/invite/#${hash}`),
          { code: InvalidInviteURLVersion.code },
          'should throw InvalidInviteURLVersion whatever else the link contains'
        )
      }
    })
  }
})

test('List pending invites over internet', async () => {
  const { member, inviteLinks } = setup({})

  const url1 = await member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const url2 = await member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const pending = await member.listInviteLinks()

  assert.deepEqual(
    pending.map((p) => p.url).sort(),
    [url1, url2].sort(),
    'Both pending URLs returned'
  )

  // Verify persistence
  const persisted = await inviteLinks.getAll()
  assert.equal(persisted.length, 2, 'Two invites persisted')
  const persistedUrls = persisted.map((p) => p.url)
  assert.ok(persistedUrls.includes(url1), 'url1 is persisted')
  assert.ok(persistedUrls.includes(url2), 'url2 is persisted')
})

test('Cancel invite over internet requests', async () => {
  const { member, inviteLinks } = setup({})

  const url1 = await member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const url2 = await member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  // Verify both invites are persisted
  let persisted = await inviteLinks.getAll()
  assert.equal(persisted.length, 2, 'Two invites persisted initially')

  await member.cancelInviteLink(parseInviteURL(url1).inviteIdString)

  assert.deepEqual(
    await member.listInviteLinks().then((r) => r.map((p) => p.url)),
    [url2],
    'One URL left'
  )

  // Verify only url2 remains in persistence
  persisted = await inviteLinks.getAll()
  assert.equal(persisted.length, 1, 'One invite remains after cancel')
  assert.equal(persisted[0].url, url2, 'url2 is still persisted')

  await member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  await member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  // Verify 3 invites now persisted
  persisted = await inviteLinks.getAll()
  assert.equal(
    persisted.length,
    3,
    'Three invites persisted after adding two more'
  )

  await member.cancelInviteLink()

  assert.deepEqual(
    await member.listInviteLinks().then((r) => r.map((p) => p.url)),
    [],
    'No URLs left'
  )

  // Verify persistence is cleared
  persisted = await inviteLinks.getAll()
  assert.equal(persisted.length, 0, 'All invites removed from persistence')
})

test('Pending invites are loaded from persistence on ready', async () => {
  const inviteLinks = new MockInviteLinksApiForProject()
  const inviteId = randomBytes(32)
  const inviteIdString = inviteId.toString('hex')
  const swarmPublicKey = randomBytes(32).toString('hex')
  const url = makeInviteURL({
    inviteIdString,
    swarmPublicKey,
    invitorName: 'hello',
    projectName: 'world',
    expiresAt: Date.now(),
    roleId: MEMBER_ROLE_ID,
  })

  // Pre-populate the mock with a pending invite
  await inviteLinks.create({
    inviteId: inviteIdString,
    inviteIdBuffer: inviteId,
    url,
    opts: {
      roleId: MEMBER_ROLE_ID,
      roleName: 'Member',
    },
  })

  const { member } = setup({
    inviteLinks,
  })

  const pending = await member.listInviteLinks()
  assert.deepEqual(
    pending.map((p) => p.url),
    [url],
    'Pending invite loaded from persistence'
  )
})

class MockLocalPeers extends LocalPeers {
  /**
   * @param {string} deviceId
   * @param {ProjectJoinDetails} details
   */
  async sendProjectJoinDetails(deviceId, details) {
    this.emit('got-project-details', deviceId, details)
  }
  /**
   * @param {string} deviceId
   * @param {import('../src/generated/rpc.js').Invite} invite
   */
  async sendInvite(deviceId, invite) {
    this.emit('invite-response', deviceId, {
      inviteId: invite.inviteId,
      decision: InviteResponse_Decision.ACCEPT,
    })
  }
}

/** @extends {Roles} */
class MockRoles {
  /** @type {Map<string, import('../src/roles.js').Role>} */
  #roles = new Map()

  /**
   * @param {string} deviceId
   * @returns {Promise<import('../src/roles.js').Role>}
   */
  async getRole(deviceId) {
    const role = this.#roles.get(deviceId)
    if (!role) throw new NotFoundError()
    return role
  }
  /**
   * @returns {Promise<Map<string, import('../src/roles.js').Role>>} Map of deviceId to Role
   */
  async getAll() {
    return new Map(this.#roles)
  }
  /**
   * @param {string} deviceId
   * @param {import('../src/roles.js').RoleIdAssignableToAnyone} roleId
   */
  async assignRole(deviceId, roleId) {
    this.#roles.set(deviceId, ROLES[roleId])
  }
}

/**
 * In-memory mock of InviteLinksApi for testing
 */
class MockInviteLinksApiForProject {
  /** @type {Map<string, InviteLinkRecord>} */
  #invites = new Map()
  #projectId

  constructor(projectId = 'example') {
    this.#projectId = projectId
  }

  /**
   * Create a new pending invite record
   * @param {Omit<InviteLinkCreate, 'projectId'>} data
   * @returns {Promise<void>}
   */
  async create(data) {
    this.#invites.set(data.inviteId, {
      inviteId: data.inviteId,
      projectId: this.#projectId,
      inviteIdBuffer: data.inviteIdBuffer,
      url: data.url,
      roleId: data.opts.roleId,
      roleName: data.opts.roleName,
      roleDescription: data.opts.roleDescription,
      createdAt: Date.now(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    })
  }

  /**
   * Get a pending invite by invite ID
   * @param {string} inviteId
   * @returns {Promise<InviteLinkRecord | undefined>}
   */
  async getById(inviteId) {
    return this.#invites.get(inviteId)
  }

  /**
   * Get all pending invites
   * @returns {Promise<InviteLinkRecord[]>}
   */
  async getAll() {
    return [...this.#invites.values()]
  }

  /**
   * @param {string} inviteId
   * @returns {Promise<void>}
   */
  async delete(inviteId) {
    this.#invites.delete(inviteId)
  }

  /**
   * @returns {Promise<void>}
   */
  async deleteAll() {
    this.#invites.clear()
  }
}

/**
 *
 * @param {Object} [opts]
 * @param {Buffer} [opts.rootKey]
 * @param {(url: string) => WebSocket} [opts.makeWebsocket]
 * @param {() => import('../src/types.js').ReplicationStream} [opts.getReplicationStream]
 * @param {(deviceId: string, namespaces: ReadonlyArray<import('../src/types.js').Namespace>, abortSignal: AbortSignal) => Promise<void>} [opts.waitForSyncWithPeer]
 * @param {() => Promise<import('../src/mapeo-project.js').EditableProjectSettings>} [opts.getProjectSettings]
 * @param {(deviceId: string) => Promise<import('../src/member-api.js').MemberDeviceInfo>} [opts.getDeviceInfo]
 * @param {(deviceId: string, deviceInfo: import('../src/member-api.js').NewDeviceInfo) => Promise<void>} [opts.setDeviceInfo]
 * @param {MockInviteLinksApiForProject} [opts.inviteLinks]
 * @param {MockInviteLinkRPC} [opts.inviteLinkRPC]
 * @returns
 */
function setup({
  rootKey = Buffer.alloc(16, 1),
  getProjectSettings = () =>
    Promise.resolve({ name: 'example', sendStats: false }),
  getDeviceInfo = () =>
    Promise.resolve({
      name: 'Test Device',
      deviceType: DeviceInfo_DeviceType.desktop,
      createdAt: new Date().toString(),
    }),
  setDeviceInfo = () => Promise.reject(new Error('Not implemented')),
  waitForSyncWithPeer = () => Promise.resolve(),
  makeWebsocket = () => {
    throw new Error('Not implemented')
  },
  getReplicationStream = () => {
    throw new Error('Not implemented')
  },
  inviteLinks,
  inviteLinkRPC = new MockInviteLinkRPC(),
} = {}) {
  const keyManager = new KeyManager(rootKey)

  const identityKeypair = keyManager.getIdentityKeypair()
  const encryptionKeys = { auth: randomBytes(32) }
  const projectKey = KeyManager.generateProjectKeypair().publicKey

  const deviceId = identityKeypair.publicKey.toString('hex')

  const rpc = new MockLocalPeers()
  const roles = new MockRoles()
  void roles.assignRole(deviceId, MEMBER_ROLE_ID)

  const finalInviteLinks =
    inviteLinks ?? new MockInviteLinksApiForProject(projectKey.toString('hex'))

  const member = new MemberApi({
    deviceId,
    rpc,
    roles,
    encryptionKeys,
    projectKey,
    inviteLinks: finalInviteLinks,
    inviteLinkRPC: /** @type {any} */ (inviteLinkRPC),
    makeWebsocket,
    getReplicationStream,
    waitForSyncWithPeer,
    getProjectSettings,
    getDeviceInfo,
    setDeviceInfo,
    getSwarmPublicKey: () => identityKeypair.publicKey,
  })

  return {
    rpc,
    roles,
    member,
    projectKey,
    inviteLinks: finalInviteLinks,
    inviteLinkRPC,
  }
}

/**
 * Set up a member with an internet invite that `peerId` has already redeemed.
 * @param {Parameters<typeof setup>[0] & { peerId?: string }} [setupOptions]
 */
async function setupRedeemedInvite({
  peerId = randomBytes(32).toString('hex'),
  ...setupOptions
} = {}) {
  const ctx = setup(setupOptions)
  const url = await ctx.member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const inviteId = parseInviteURL(url).inviteIdString
  const invite = /** @type {InviteLinkRecord} */ (
    await ctx.inviteLinks.getById(inviteId)
  )
  await ctx.member[kHandleRedeemInviteOverInternet](peerId, invite)
  return { ...ctx, inviteId, invite, peerId }
}

/**
 * @param {string} inviteId
 * @param {string} deviceId
 * @param {MockInviteLinkRPC} rpc
 */
function emitCancel(rpc, inviteId, deviceId) {
  rpc.emit('cancelled', { inviteId: Buffer.from(inviteId, 'hex') }, deviceId)
}

test('emits invite-link-join-request-cancelled when the joiner cancels', async () => {
  const { member, inviteLinkRPC, peerId, inviteId } =
    await setupRedeemedInvite()

  const onCancelled = pEvent(member, 'invite-link-join-request-cancelled', {
    multiArgs: true,
  })

  emitCancel(inviteLinkRPC, inviteId, peerId)

  assert.deepEqual(await onCancelled, [peerId, inviteId])
})

test('acceptInviteLinkRequest fails with the cancellation error once the joiner has cancelled', async () => {
  const { member, inviteLinkRPC, peerId, inviteId } =
    await setupRedeemedInvite()

  emitCancel(inviteLinkRPC, inviteId, peerId)

  await assert.rejects(
    () => member.acceptInviteLinkRequest(inviteId, peerId),
    (err) => ensureKnownError(err).code === InviteCancelledByJoinerError.code
  )
})

test('joiner cancellation aborts an in-flight invite send with the cancellation error', async () => {
  const { member, inviteLinkRPC, rpc, peerId, inviteId } =
    await setupRedeemedInvite()

  // Hang in sendInvite so the cancellation lands while the invite is in flight
  const sendGate = pDefer()
  rpc.sendInvite = /** @type {typeof rpc.sendInvite} */ (
    /** @type {unknown} */ (
      async () => {
        await sendGate.promise
      }
    )
  )

  const onAccept = member.acceptInviteLinkRequest(inviteId, peerId)

  await delay(10)
  emitCancel(inviteLinkRPC, inviteId, peerId)

  await assert.rejects(
    onAccept,
    (err) => ensureKnownError(err).code === InviteCancelledByJoinerError.code
  )

  sendGate.resolve()
})

test('joiner cancellation during initial sync fails with the cancellation error and removes the member', async () => {
  const { member, inviteLinkRPC, roles, peerId, inviteId } =
    await setupRedeemedInvite({
      waitForSyncWithPeer: (_deviceId, _namespaces, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          })
        }),
    })

  const onAccept = member.acceptInviteLinkRequest(inviteId, peerId)

  await delay(10)
  emitCancel(inviteLinkRPC, inviteId, peerId)

  await assert.rejects(
    onAccept,
    (err) => ensureKnownError(err).code === InviteCancelledByJoinerError.code
  )

  // leaveOnFail: the member that failed to sync is removed
  const role = await roles.getRole(peerId)
  assert.equal(role.roleId, BLOCKED_ROLE_ID)
})

test('a new connection clears a stale joiner cancellation', async () => {
  const { member, inviteLinkRPC, peerId, inviteId, invite } =
    await setupRedeemedInvite()

  // The joiner cancels and goes away. No accept was in flight, so the
  // cancellation marker lingers.
  emitCancel(inviteLinkRPC, inviteId, peerId)
  inviteLinkRPC.emit('disconnected', peerId)

  // The peer reconnects and re-redeems, starting a fresh join attempt
  inviteLinkRPC.emit('connection', null, peerId)
  await member[kHandleRedeemInviteOverInternet](peerId, invite)

  const decision = await member.acceptInviteLinkRequest(inviteId, peerId)
  assert.equal(decision, InviteResponse_Decision.ACCEPT)
})

test('a cancellation for an invite we did not issue is acked but ignored', async () => {
  const { member, inviteLinkRPC, peerId, inviteId } =
    await setupRedeemedInvite()

  let cancelledEmitted = false
  member.on('invite-link-join-request-cancelled', () => {
    cancelledEmitted = true
  })

  const unknownInviteId = randomBytes(32).toString('hex')
  emitCancel(inviteLinkRPC, unknownInviteId, peerId)

  // We ack so the joiner doesn't wait out the ack timeout
  assert.deepEqual(
    inviteLinkRPC.cancelJoinAckCalls.map(({ inviteId }) =>
      inviteId.toString('hex')
    ),
    [unknownInviteId]
  )

  // But the unknown invite does not cancel this project's pending join,
  // and no cancellation event is emitted for it
  assert.equal(cancelledEmitted, false)
  const decision = await member.acceptInviteLinkRequest(inviteId, peerId)
  assert.equal(decision, InviteResponse_Decision.ACCEPT)
})

test("a joiner cancellation for another project's invite does not affect this project's in-flight invite", async () => {
  const inviteLinkRPC = new MockInviteLinkRPC()
  const peerId = randomBytes(32).toString('hex')

  // Two projects on one device share the invite-link RPC, as in production
  // where MapeoManager owns a single InviteLinkRPC
  const otherProject = await setupRedeemedInvite({ inviteLinkRPC, peerId })
  const syncGate = pDefer()
  const syncStarted = pDefer()
  const thisProject = await setupRedeemedInvite({
    inviteLinkRPC,
    peerId,
    waitForSyncWithPeer: (_deviceId, _namespaces, signal) => {
      syncStarted.resolve()
      return new Promise((resolve, reject) => {
        syncGate.promise.then(resolve)
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
      })
    },
  })

  // This project is mid-invite, hanging in the initial sync
  const onAccept = thisProject.member.acceptInviteLinkRequest(
    thisProject.inviteId,
    peerId
  )

  // Wait until the invite is in the initial sync before cancelling
  await syncStarted.promise

  // The joiner cancels the join for the other project
  emitCancel(inviteLinkRPC, otherProject.inviteId, peerId)

  // Both projects ack the cancellation...
  assert.equal(inviteLinkRPC.cancelJoinAckCalls.length, 2)
  // ...but this project's in-flight invite is unaffected
  syncGate.resolve()
  const decision = await onAccept
  assert.equal(decision, InviteResponse_Decision.ACCEPT)
})

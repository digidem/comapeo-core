import test from 'node:test'
import fsPromises from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createManager, createManagers } from './utils.js'
import { MEMBER_ROLE_ID } from '../src/roles.js'
import createTestnet from 'hyperdht/testnet.js'
import { KeyManager } from '@comapeo/crypto'
import { RemoteDiscovery } from '../src/discovery/remote-discovery.js'
import assert from 'node:assert/strict'
import { pEvent } from 'p-event'
import { InviteResponse_Decision } from '../src/generated/rpc.js'
import {
  AlreadyJoinedError,
  UnknownInviteIDRedeemAttemptError,
  TimeoutError,
  ConnectionLostError,
  ensureKnownError,
  InviteNotYetRedeemedError,
  InviteDeniedByInviterError,
  UnknownInviteIDError,
  JoinProjectCancelledError,
  InviteCancelledByJoinerError,
  InviteConnectionError,
  AlreadyInvitingError,
} from '../src/errors.js'
import { makeInviteURL, parseInviteURL } from '../src/invite/invite-urls.js'
import { temporaryDirectory } from 'tempy'
import { kForceAddProjectFail } from '../src/mapeo-manager.js'
import { InviteLinkRPC } from '../src/invite/invite-link-rpc.js'
import { LocalPeers } from '../src/local-peers.js'

/**
 * Await a join request update for a given inviteId until it reaches a terminal
 * state. Resolves with the update on 'completed', rejects on 'failed'.
 *
 * @param {import('../src/invite/invite-link-joiner.js').InviteLinkJoiner} joiner
 * @param {string} inviteId
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<Extract<import('../src/invite/invite-link-joiner.js').JoinRequest, { status: 'completed' }>>}
 */
function awaitJoinComplete(joiner, inviteId, opts = {}) {
  const { timeout } = opts
  const onCompleted = pEvent(joiner, 'join-request-update', {
    timeout,
    filter: (update) =>
      update.inviteId === inviteId && update.status === 'completed',
  })
  const onError = pEvent(joiner, 'join-request-error', {
    timeout,
    filter: (error) => error.inviteId === inviteId,
  }).then((error) => {
    throw error
  })
  // Only one of these fires for a given inviteId; swallow the loser's timeout.
  onCompleted.catch(() => {})
  onError.catch(() => {})
  return Promise.race([onCompleted, onError]).then((result) => {
    if (result.status !== 'completed') {
      throw new Error('expected completed update')
    }
    return result
  })
}

test('invite over internet and join from URL', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })

  const abortOnFailedJoin = new AbortController()

  const onConnected = pEvent(invitee.inviteLinks, 'join-request-update', {
    signal: abortOnFailedJoin.signal,
    timeout: 5000,
    filter: (update) =>
      update.inviteId === inviteId && update.status === 'connected',
  })

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })
  onJoinComplete.catch((e) => abortOnFailedJoin.abort(e))

  await invitee.setDeviceInfo({ name: 'invitee', deviceType: 'desktop' })

  invitee.inviteLinks.createJoinRequest(url)

  const [
    connectedUpdate,
    [invitedProjectId, deviceId, redeemInviteId, inviteeName],
  ] = await Promise.all([
    onConnected,
    /** @type {[string, string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    ),
  ])

  assert.equal(connectedUpdate.inviteId, inviteId)
  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)
  assert.equal(inviteeName, 'invitee')

  const onAccepted = pEvent(invitee.inviteLinks, 'join-request-update', {
    signal: abortOnFailedJoin.signal,
    timeout: 5000,
    filter: (update) =>
      update.inviteId === inviteId && update.status === 'accepted',
  })

  // Show the user the device ID and their name and have them verify the invitee sees the same device ID
  // We should either take the first 4-8 bytes from the deviceID or derive something visual like emoji
  const [acceptedUpdate, reason] = await Promise.all([
    onAccepted,
    project.$member.acceptInviteLinkRequest(redeemInviteId, deviceId),
  ])

  assert.equal(acceptedUpdate.inviteId, inviteId)
  assert.equal(reason, InviteResponse_Decision.ACCEPT)

  const { projectId: gotProjectId } = await onJoinComplete

  assert.equal(gotProjectId, projectId, 'joined expected project')

  // Test that initial sync happened by seeing if the auth cores got exchanged
  const inviteeProject = await invitee.getProject(gotProjectId)

  const members = await inviteeProject.$member.getMany()

  assert.equal(members.length, 2, 'Seeing both members after initial sync')
})

test('invite over internet, close, reopen, and join from URL', async (t) => {
  const testnet = await createTestnet(2)
  t.after(() => testnet.destroy())

  const dbFolder = temporaryDirectory()
  const coreStorage = temporaryDirectory()
  const directories = [dbFolder, coreStorage]
  async function closeDirs() {
    await Promise.all(
      directories.map((dir) =>
        fsPromises.rm(dir, {
          recursive: true,
        })
      )
    )
  }

  t.after(closeDirs)
  let invitor = createManager('invitor', t, {
    coreStorage,
    dbFolder,
    swarm: { dht: testnet.createNode() },
  })
  const invitee = createManager('invitee', t, {
    swarm: { dht: testnet.nodes[0] },
  })

  await invitor.setDeviceInfo({ name: 'invitor', deviceType: 'desktop' })
  await invitee.setDeviceInfo({ name: 'invitee', deviceType: 'desktop' })

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  let project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  await invitor.close()
  invitor = createManager('invitor', t, {
    coreStorage,
    dbFolder,
    swarm: { dht: testnet.nodes[0] },
  })

  project = await invitor.getProject(projectId)

  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [invitedProjectId, deviceId, redeemInviteId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    )

  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)

  // Show the user the device ID and their name and have them verify the invitee sees the same device ID
  // We should either take the first 4-8 bytes from the deviceID or derive something visual like emoji
  const reason = await project.$member.acceptInviteLinkRequest(
    redeemInviteId,
    deviceId
  )

  assert.equal(reason, InviteResponse_Decision.ACCEPT)

  const { projectId: gotProjectId } = await onJoinComplete

  assert.equal(gotProjectId, projectId, 'joined expected project')

  const pending = await project.$member.listInviteLinks()

  assert.deepEqual(
    pending.map((p) => p.url),
    [url],
    'Pending internet invites loaded on reload'
  )
})

test('invite over internet can be redeemed by multiple peers', async (t) => {
  const managers = await createManagers(3, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee1, invitee2] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  // First invitee joins
  const onFirstInviteRedeemAttempt = pEvent(
    invitor,
    'invite-link-join-request',
    { multiArgs: true, timeout: 5000 }
  )
  const onFirstJoinComplete = awaitJoinComplete(
    invitee1.inviteLinks,
    inviteId,
    {
      timeout: 5000,
    }
  )

  invitee1.inviteLinks.createJoinRequest(url)

  const [firstProjectId, firstDeviceId, firstInviteId] =
    /** @type {[String, string, string]} */ (
      /**@type unknown*/ (await onFirstInviteRedeemAttempt)
    )
  assert.equal(firstProjectId, projectId)
  assert.equal(firstDeviceId, invitee1.deviceId)
  const firstReason = await project.$member.acceptInviteLinkRequest(
    firstInviteId,
    firstDeviceId
  )
  assert.equal(firstReason, InviteResponse_Decision.ACCEPT)
  await onFirstJoinComplete

  // Second invitee joins via the same URL
  const onSecondInviteRedeemAttempt = pEvent(
    invitor,
    'invite-link-join-request',
    { multiArgs: true, timeout: 5000 }
  )
  const onSecondJoinComplete = awaitJoinComplete(
    invitee2.inviteLinks,
    inviteId,
    {
      timeout: 5000,
    }
  )

  invitee2.inviteLinks.createJoinRequest(url)

  const [secondProjectId, secondDeviceId, secondInviteId] =
    /** @type {[String, string, string]} */ (
      /**@type unknown*/ (await onSecondInviteRedeemAttempt)
    )
  assert.equal(secondProjectId, projectId)
  assert.equal(
    secondDeviceId,
    invitee2.deviceId,
    'Second invitee redeemed successfully'
  )
  assert.equal(secondInviteId, firstInviteId, 'Invite ID is the same for both')
  const secondReason = await project.$member.acceptInviteLinkRequest(
    secondInviteId,
    secondDeviceId
  )
  assert.equal(secondReason, InviteResponse_Decision.ACCEPT)
  await onSecondJoinComplete

  // Verify invite is still pending for future redeemers
  const pending = await project.$member.listInviteLinks()
  assert.deepEqual(
    pending.map((p) => p.url),
    [url],
    'Invite still pending after two redeems'
  )
})

test('invite over internet auto-denies a peer that is already a member', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  // First join: invitee connects and becomes a member
  const onFirstRedeem = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })
  const onFirstJoin = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })
  await invitee.setDeviceInfo({ name: 'invitee', deviceType: 'desktop' })
  invitee.inviteLinks.createJoinRequest(url)

  const [, firstDeviceId, firstRedeemId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onFirstRedeem)
    )
  assert.equal(firstDeviceId, invitee.deviceId)
  await project.$member.acceptInviteLinkRequest(firstRedeemId, firstDeviceId)
  const { projectId: gotProjectId } = await onFirstJoin
  assert.equal(gotProjectId, projectId, 'joined expected project')

  // Second join: a fresh link (a same-link re-redeem would instead trip
  // InviteAlreadyRedeemedError). The invitee is already a member, so this
  // redeem is auto-denied with the already_joined reason.
  const url2 = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId2 } = parseInviteURL(url2)

  const onSecondJoin = awaitJoinComplete(invitee.inviteLinks, inviteId2, {
    timeout: 5000,
  })
  invitee.inviteLinks.createJoinRequest(url2)
  await assert.rejects(
    onSecondJoin,
    (err) => ensureKnownError(err).code === AlreadyJoinedError.code
  )
})

test('invite over internet is refused while connections are closed, and works once they are allowed again', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)
  await invitor.closeConnections()
  await invitor.allowConnections()

  await invitee.closeConnections()
  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId)
  invitee.inviteLinks.createJoinRequest(url)
  await assert.rejects(
    onJoinComplete,
    (err) => err instanceof InviteConnectionError && !err.cause,
    'an invitee that has closed connections does not connect'
  )

  await invitee.allowConnections()
  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 10_000,
  })
  invitee.inviteLinks.createJoinRequest(url)
  await onInviteRedeemAttempt
})

test('closeConnections() closes an invite over internet that is in progress', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 10_000,
  })
  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId)
  invitee.inviteLinks.createJoinRequest(url)
  await onInviteRedeemAttempt

  await Promise.all([
    // Which error depends on whether the redeem had been acknowledged
    assert.rejects(
      onJoinComplete,
      (err) => {
        const { code } = ensureKnownError(err)
        return (
          code === ConnectionLostError.code ||
          code === InviteConnectionError.code
        )
      },
      'the invitee lost its connection to the invitor'
    ),
    invitor.closeConnections(),
  ])
})

test('invite over internet errors if invitor deviceID is invalid', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const parsed = parseInviteURL(url)
  const modifiedUrl = makeInviteURL({
    ...parsed,
    swarmPublicKey: randomBytes(32).toString('hex'),
  })
  const { inviteIdString: inviteId } = parsed

  // Try to join with invalid device ID - should fail immediately
  // The invitee won't be able to connect to the non-existent device
  invitee.inviteLinks.createJoinRequest(modifiedUrl, { timeout: 1000 })
  await assert.rejects(
    awaitJoinComplete(invitee.inviteLinks, inviteId, { timeout: 2000 }),
    (err) =>
      err instanceof InviteConnectionError &&
      ensureKnownError(err.cause).code === TimeoutError.code
  )
})

test('invite over internet errors if inviter closes before accepting', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 50000,
  })

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 50000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [invitedProjectId, deviceId, attemptedRedeemId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    )

  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)

  await Promise.all([
    // The invitee's join should fail because the invitor disconnected
    assert.rejects(
      onJoinComplete,
      (err) => ensureKnownError(err).code === ConnectionLostError.code
    ),
    // Close the invitor before accepting
    invitor.close(),
  ])

  await assert.rejects(
    () =>
      project.$member.acceptInviteLinkRequest(
        attemptedRedeemId,
        invitee.deviceId
      ),
    (err) => ensureKnownError(err).code === InviteNotYetRedeemedError.code,
    'Accepting after a disconnect causes an error'
  )
})

test('invite over internet can be denied by inviter', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [invitedProjectId, deviceId, redeemInviteId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    )

  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)

  // Deny the invite and wait for invitee's join to fail simultaneously
  await Promise.all([
    assert.rejects(
      onJoinComplete,
      (err) => ensureKnownError(err).code === InviteDeniedByInviterError.code
    ),
    project.$member.denyInviteLinkRequest(redeemInviteId, deviceId),
  ])
})

test('invite over internet can be cancelled by invitee', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [invitedProjectId, deviceId, redeemInviteId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    )

  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)
  assert.equal(
    redeemInviteId,
    inviteId,
    'Redeem invite ID matches URL invite ID'
  )

  // The invitor is notified on the project's member API when the invitee
  // cancels, whether the request is pending or a join is in progress
  const onRequestCancelled = pEvent(
    project.$member,
    'invite-link-join-request-cancelled',
    { multiArgs: true, timeout: 5000 }
  )

  // Cancel the join and wait for invitee's join to fail simultaneously
  await Promise.all([
    assert.rejects(
      onJoinComplete,
      (err) => ensureKnownError(err).code === JoinProjectCancelledError.code
    ),
    invitee.inviteLinks.cancelJoinRequest(inviteId),
    (async () => {
      const [cancelledDeviceId, cancelledInviteId] =
        /** @type {[string, string]} */ (
          /** @type unknown */ (await onRequestCancelled)
        )
      assert.equal(cancelledDeviceId, deviceId)
      assert.equal(cancelledInviteId, inviteId)
    })(),
  ])

  // Accepting after the invitee cancelled should fail with the
  // cancellation error, not a network error.
  await assert.rejects(
    () => project.$member.acceptInviteLinkRequest(inviteId, deviceId),
    (err) => ensureKnownError(err).code === InviteCancelledByJoinerError.code,
    'Accepting after cancel causes an error'
  )
})

test('invite over internet errors on inviter when invitee cancels after accept', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })
  const onAccepted = pEvent(invitee.inviteLinks, 'join-request-update', {
    timeout: 5000,
    filter: (update) =>
      update.inviteId === inviteId && update.status === 'accepted',
  })
  const onJoinError = pEvent(invitee.inviteLinks, 'join-request-error', {
    timeout: 5000,
    filter: (error) => error.inviteId === inviteId,
  }).then((error) => {
    throw error
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [invitedProjectId, deviceId, redeemInviteId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    )

  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)

  // Start the accept, then cancel from the invitee side while the invitor
  // is joining them (invite + initial sync in flight)
  const onAcceptResult = project.$member.acceptInviteLinkRequest(
    redeemInviteId,
    deviceId
  )
  await onAccepted

  // Cancel while the invitor is joining us, awaiting the cancellation
  // together with the inviter's and invitee's error outcomes so nothing is
  // left unhandled in between
  await Promise.all([
    invitee.inviteLinks.cancelJoinRequest(inviteId),
    assert.rejects(
      onAcceptResult,
      (err) => ensureKnownError(err).code === InviteCancelledByJoinerError.code,
      'Inviter gets a cancellation error, not a network error'
    ),
    assert.rejects(
      onJoinError,
      (err) => ensureKnownError(err).code === JoinProjectCancelledError.code,
      'Invitee gets a cancellation error'
    ),
  ])
})

test('invite over internet errors if invitee uses invalid inviteId', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const parsed = parseInviteURL(url)
  const modifiedUrl = makeInviteURL({
    ...parsed,
    inviteIdString: randomBytes(32).toString('hex'),
  })
  const { inviteIdString: modifiedInviteId } = parseInviteURL(modifiedUrl)

  // Expect the invitor to emit an error when the invalid invite is attempted
  const onError = /** @type {Promise<[Error, string, string]>} */ (
    /**@type unknown*/ (
      pEvent(invitor, 'invite-link-join-request-error', {
        timeout: 5000,
        multiArgs: true,
      })
    )
  )

  const onJoinComplete = awaitJoinComplete(
    invitee.inviteLinks,
    modifiedInviteId,
    {
      timeout: 5000,
    }
  )

  invitee.inviteLinks.createJoinRequest(modifiedUrl)

  // We need to listen to both promises at the same time to avoid warnings
  await Promise.all([
    onError.then(([error, peerId]) => {
      // The invitor should receive the redeem attempt with an error
      assert.equal(
        ensureKnownError(error).code,
        UnknownInviteIDRedeemAttemptError.code,
        'Expected UnknownInviteIDRedeemAttemptError'
      )
      assert.equal(peerId, invitee.deviceId, 'Error from expected peer ID')
    }),
    assert.rejects(
      // Try to join with invalid invite ID
      onJoinComplete,
      (err) => ensureKnownError(err).code === UnknownInviteIDError.code
    ),
  ])
})

test('invite over internet can be cancelled before connection to non-existing peer', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  // Modify the URL to point to a non-existing peer
  const parsed = parseInviteURL(url)
  const modifiedUrl = makeInviteURL({
    ...parsed,
    swarmPublicKey: randomBytes(32).toString('hex'),
  })
  const { inviteIdString: inviteId } = parsed

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  // Start join — it will try to connect to the non-existing peer
  invitee.inviteLinks.createJoinRequest(modifiedUrl)

  // Give the connection attempt a moment to start, then cancel
  await new Promise((resolve) => setTimeout(resolve, 200))

  await Promise.all([
    assert.rejects(
      onJoinComplete,
      (err) => ensureKnownError(err).code === JoinProjectCancelledError.code
    ),
    invitee.inviteLinks.cancelJoinRequest(inviteId),
  ])
})

test('invite over the internet removes project and removes member when failing to sync', async (t) => {
  const managers = await createManagers(2, t, 'device_type_unspecified', {
    useTestnet: true,
  })
  const [invitor, invitee] = managers

  const projectId = await invitor.createProject({
    name: 'Mapeo',
    projectColor: '#123456',
    projectDescription: 'fun project',
  })
  const project = await invitor.getProject(projectId)

  // Force the invitee's addProject to fail during initial sync
  invitee[kForceAddProjectFail](true)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })

  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [invitedProjectId, deviceId, redeemInviteId] =
    /** @type {[string, string, string]} */ (
      /**@type unknown*/ (await onInviteRedeemAttempt)
    )

  assert.equal(invitedProjectId, projectId)
  assert.equal(deviceId, invitee.deviceId)

  const onInviteeAccepted = project.$member.acceptInviteLinkRequest(
    redeemInviteId,
    deviceId
  )

  await Promise.all([
    assert.rejects(onJoinComplete),
    assert.rejects(onInviteeAccepted),
  ])

  const members = await project.$member.getMany()

  assert.equal(members.length, 1, 'only invitor exists')

  const projects = await invitee.listProjects()

  assert.equal(projects.length, 0, 'invitee no longer in a project')

  // Turn off the forced failure and retry the join
  invitee[kForceAddProjectFail](false)

  const onInvited = /** @type {Promise<[string, string, string]>} */ (
    /** @type {unknown} */ (
      pEvent(invitor, 'invite-link-join-request', {
        multiArgs: true,
      })
    )
  ).then(([_projectId, deviceId, inviteId]) => {
    return project.$member.acceptInviteLinkRequest(inviteId, deviceId)
  })

  invitee.inviteLinks.createJoinRequest(url)
  const [{ projectId: gotProjectId }] = await Promise.all([
    awaitJoinComplete(invitee.inviteLinks, inviteId, { timeout: 5000 }),
    onInvited,
  ])

  assert.equal(gotProjectId, projectId, 'Invited to project')
})

test('untrusted peer is disconnected after untrustedTimeout', async (t) => {
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason)
  })
  const testnet = await createTestnet(2)
  t.after(() => testnet.destroy())

  const UNTRUSTED_TIMEOUT = 1000

  const manager = createManager('invitor', t, {
    swarm: { dht: testnet.nodes[0] },
    untrustedTimeout: UNTRUSTED_TIMEOUT,
  })

  await manager.setDeviceInfo({ name: 'invitor', deviceType: 'desktop' })

  const projectId = await manager.createProject({
    name: 'Test Project',
  })
  const project = await manager.getProject(projectId)

  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })

  const { swarmPublicKey } = parseInviteURL(url)

  // Create a separate RemoteDiscovery to connect as an untrusted peer
  const identityKeypair = new KeyManager(
    Buffer.alloc(16, 99)
  ).getIdentityKeypair()
  const swarmKeypair = new KeyManager(
    Buffer.alloc(16, 100)
  ).getIdentityKeypair()

  const remoteDiscovery = new RemoteDiscovery({
    identityKeypair,
    deriveSwarmIdentityKeypair: () => swarmKeypair,
    swarm: { dht: testnet.nodes[0] },
  })
  t.after(() => remoteDiscovery.close())

  const inviteLinkRPC = new InviteLinkRPC()

  await remoteDiscovery.start()

  // Connect to the manager's swarm key (inbound on manager side → isTrusted = false)
  const connection = await remoteDiscovery.connectPeer(swarmPublicKey, {
    timeout: 10000,
  })

  // Set up protomux connection
  inviteLinkRPC.handleConnection(connection)

  // Connection should close (or reset) within untrustedTimeout + small buffer
  await pEvent(connection, 'close', {
    timeout: UNTRUSTED_TIMEOUT + 2000,
    rejectionEvents: [],
  })
})

test('invite over internet completes when accept takes longer than untrustedTimeout', async (t) => {
  const testnet = await createTestnet(2)
  t.after(() => testnet.destroy())

  const UNTRUSTED_TIMEOUT = 1000

  const invitor = createManager('invitor', t, {
    swarm: { dht: testnet.nodes[0] },
  })
  const invitee = createManager('invitee', t, {
    swarm: { dht: testnet.nodes[0] },
    untrustedTimeout: UNTRUSTED_TIMEOUT,
  })
  await invitor.setDeviceInfo({ name: 'invitor', deviceType: 'desktop' })
  await invitee.setDeviceInfo({ name: 'invitee', deviceType: 'desktop' })

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })
  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 10_000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [, deviceId, redeemInviteId] = /** @type {[string, string, string]} */ (
    /**@type unknown*/ (await onInviteRedeemAttempt)
  )

  // The inviter is a human and takes a while to tap accept
  const [{ projectId: gotProjectId }, reason] = await Promise.all([
    onJoinComplete,
    delay(UNTRUSTED_TIMEOUT * 2).then(() =>
      project.$member.acceptInviteLinkRequest(redeemInviteId, deviceId)
    ),
  ])

  assert.equal(reason, InviteResponse_Decision.ACCEPT)
  assert.equal(gotProjectId, projectId, 'joined expected project')
})

test('invite over internet survives a second accept while the first is in progress', async (t) => {
  const [invitor, invitee] = await createManagers(
    2,
    t,
    'device_type_unspecified',
    { useTestnet: true }
  )

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })
  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [, deviceId, redeemInviteId] = /** @type {[string, string, string]} */ (
    /**@type unknown*/ (await onInviteRedeemAttempt)
  )

  // e.g. a double tap on "accept" in the UI
  const first = project.$member.acceptInviteLinkRequest(
    redeemInviteId,
    deviceId
  )
  const second = project.$member.acceptInviteLinkRequest(
    redeemInviteId,
    deviceId
  )
  const outcome = Promise.all([onJoinComplete, first])

  await assert.rejects(second, { code: AlreadyInvitingError.code })

  const [{ projectId: gotProjectId }, reason] = await outcome
  assert.equal(reason, InviteResponse_Decision.ACCEPT)
  assert.equal(gotProjectId, projectId, 'joined expected project')
})

test('denied peer reconnecting with the same identity is not replicated with', async (t) => {
  const testnet = await createTestnet(2)
  t.after(() => testnet.destroy())

  const UNTRUSTED_TIMEOUT = 1000
  const inviteeRootKey = Buffer.alloc(16, 2)

  const invitor = createManager('invitor', t, {
    swarm: { dht: testnet.nodes[0] },
    untrustedTimeout: UNTRUSTED_TIMEOUT,
  })
  const invitee = createManager('invitee', t, {
    swarm: { dht: testnet.nodes[0] },
    rootKey: inviteeRootKey,
  })
  await invitor.setDeviceInfo({ name: 'invitor', deviceType: 'desktop' })
  await invitee.setDeviceInfo({ name: 'invitee', deviceType: 'desktop' })

  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  const url = await project.$member.createInviteLink({
    roleId: MEMBER_ROLE_ID,
  })
  const { inviteIdString: inviteId, swarmPublicKey } = parseInviteURL(url)

  const onInviteRedeemAttempt = pEvent(invitor, 'invite-link-join-request', {
    multiArgs: true,
    rejectionEvents: ['invite-link-join-request-error'],
    timeout: 5000,
  })
  const onJoinComplete = awaitJoinComplete(invitee.inviteLinks, inviteId, {
    timeout: 5000,
  })

  invitee.inviteLinks.createJoinRequest(url)

  const [, deviceId, redeemInviteId] = /** @type {[string, string, string]} */ (
    /**@type unknown*/ (await onInviteRedeemAttempt)
  )

  await Promise.all([
    assert.rejects(
      onJoinComplete,
      (err) => ensureKnownError(err).code === InviteDeniedByInviterError.code
    ),
    project.$member.denyInviteLinkRequest(redeemInviteId, deviceId),
  ])

  // Reconnect with the invitee's identity key, but never redeem the invite
  const remoteDiscovery = new RemoteDiscovery({
    identityKeypair: new KeyManager(inviteeRootKey).getIdentityKeypair(),
    deriveSwarmIdentityKeypair: () =>
      new KeyManager(Buffer.alloc(16, 100)).getIdentityKeypair(),
    swarm: { dht: testnet.nodes[0] },
  })
  t.after(() => remoteDiscovery.close())
  await remoteDiscovery.start()

  const connection = await remoteDiscovery.connectPeer(swarmPublicKey, {
    timeout: 10000,
  })
  const onClose = pEvent(connection, 'close', {
    timeout: UNTRUSTED_TIMEOUT + 2000,
    rejectionEvents: [],
  })
  new InviteLinkRPC().handleConnection(connection)
  new LocalPeers().connect(connection)

  await onClose
  assert.deepEqual(
    await invitor.listLocalPeers(),
    [],
    'unaccepted peer never reached local peers'
  )
})

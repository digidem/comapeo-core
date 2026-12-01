import test from 'node:test'
import assert from 'node:assert/strict'
import { keyToId, projectKeyToProjectInviteId } from '../src/utils.js'
import { LocalPeers, kTestOnlySendRawInvite } from '../src/local-peers.js'
import { EventEmitter, on, once } from 'events'
import { replicate } from './helpers/local-peers.js'
import { randomBytes } from 'node:crypto'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { KeyManager } from '@comapeo/crypto'
import Protomux from 'protomux'
import cenc from 'compact-encoding'
import {
  DeviceInfo,
  DeviceInfo_RPCFeatures,
  Invite,
  InviteResponse_Decision,
} from '../src/generated/rpc.js'
import { pEvent } from 'p-event'
import pTimeout from 'p-timeout'
import FakeTimers from '@sinonjs/fake-timers'
import { setImmediate } from 'node:timers/promises'
import {
  RPCAckTimeoutError,
  RPCDisconnectBeforeSendingError,
  UnknownPeerError,
} from '../src/errors.js'

test('sending and receiving invites', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  /** @type {import('../src/generated/rpc.js').Invite} */
  const validInvite = {
    inviteId: testInviteId(),
    projectInviteId: testProjectInviteId(),
    projectName: 'Mapeo Project',
    invitorName: 'device0',
    sendStats: false,
    leaveOnFail: false,
    invitorWroteDeviceInfo: false,
  }
  const invalidInvites = [
    { ...validInvite, inviteId: testInviteId().slice(0, 31) },
    { ...validInvite, projectPublicId: '' },
    { ...validInvite, projectName: '' },
  ]

  const r1PeersPromise = once(r1, 'peers')
  const r2InvitePromise = once(r2, 'invite')

  replicate(r1, r2)

  const [peers] = await r1PeersPromise
  assert.equal(peers.length, 1)
  await Promise.all(
    invalidInvites.map((i) => r1.sendInvite(peers[0].deviceId, i))
  )
  await r1.sendInvite(peers[0].deviceId, validInvite)

  const [_, receivedInvite] = await r2InvitePromise
  assert.deepEqual(receivedInvite, validInvite, 'received invite')
})

test('sending and receiving invite responses', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  const validInviteResponse = {
    inviteId: testInviteId(),
    decision: InviteResponse_Decision.ACCEPT,
  }
  const invalidInviteResponse = {
    ...validInviteResponse,
    inviteId: testInviteId().slice(0, 31),
  }

  const r1PeersPromise = once(r1, 'peers')
  const r2InviteResponsePromise = once(r2, 'invite-response')

  replicate(r1, r2)

  const [peers] = await r1PeersPromise
  assert.equal(peers.length, 1)
  await r1.sendInviteResponse(peers[0].deviceId, invalidInviteResponse)
  await r1.sendInviteResponse(peers[0].deviceId, validInviteResponse)

  const [_, receivedResponse] = await r2InviteResponsePromise
  assert.deepEqual(
    receivedResponse,
    validInviteResponse,
    'received invite response'
  )
})

test('sending and receiving project join details', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  const validProjectJoinDetails = {
    inviteId: testInviteId(),
    projectKey: testProjectKey(),
    encryptionKeys: { auth: randomBytes(16) },
  }
  const invalidProjectJoinDetails = [
    { ...validProjectJoinDetails, inviteId: testInviteId().slice(0, 31) },
    { ...validProjectJoinDetails, projectKey: Buffer.alloc(0) },
    { ...validProjectJoinDetails, encryptionKeys: { auth: Buffer.alloc(0) } },
  ]

  const r1PeersPromise = once(r1, 'peers')
  const r2GotProjectDetailsPromise = once(r2, 'got-project-details')

  replicate(r1, r2)

  const [peers] = await r1PeersPromise
  assert.equal(peers.length, 1)
  await Promise.all(
    invalidProjectJoinDetails.map((d) =>
      r1.sendProjectJoinDetails(peers[0].deviceId, d)
    )
  )
  await r1.sendProjectJoinDetails(peers[0].deviceId, validProjectJoinDetails)

  const [_, details] = await r2GotProjectDetailsPromise
  assert.deepEqual(
    details,
    validProjectJoinDetails,
    'received project join details'
  )
})

test('messages to unknown peers', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  const unknownPeerId = keyToId(randomBytes(16))

  const oncePeersPromise = once(r1, 'peers')

  replicate(r1, r2)

  await oncePeersPromise

  await assert.rejects(
    r1.sendInvite(unknownPeerId, {
      inviteId: testInviteId(),
      projectInviteId: testProjectInviteId(),
      projectName: 'Mapeo Project',
      invitorName: 'device0',
      sendStats: false,
      leaveOnFail: false,
      invitorWroteDeviceInfo: false,
    }),
    UnknownPeerError
  )
  await assert.rejects(
    r1.sendInviteResponse(unknownPeerId, {
      inviteId: testInviteId(),
      decision: InviteResponse_Decision.ACCEPT,
    }),
    UnknownPeerError
  )
  await assert.rejects(
    r1.sendProjectJoinDetails(unknownPeerId, {
      inviteId: testInviteId(),
      projectKey: testProjectKey(),
      encryptionKeys: { auth: randomBytes(16) },
    }),
    UnknownPeerError
  )
  await assert.rejects(
    r1.sendDeviceInfo(unknownPeerId, {
      name: 'mapeo',
      deviceType: 'mobile',
      features: [],
    }),
    UnknownPeerError
  )
})

test('handles invalid invites', async (t) => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  r1.once('peers', async ([peer]) => {
    await r1[kTestOnlySendRawInvite](peer.deviceId, Buffer.from([1, 2, 3]))
  })

  r2.on('invite', () => {
    assert.fail('should not receive invite')
  })

  const r2FailedToHandleMessagePromise = once(r2, 'failed-to-handle-message')

  const destroy = replicate(r1, r2)
  t.after(() => {
    destroy()
  })

  const [messageType] = await r2FailedToHandleMessagePromise
  assert.equal(messageType, 'Invite')
})

test('Disconnected peer shows in state', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()
  let peerStateUpdates = 0

  const destroy = replicate(r1, r2)

  for await (const [peers] of on(r1, 'peers')) {
    assert.equal(peers.length, 1, 'one peer in state')
    if (peers[0].status === 'connected') {
      assert.equal(++peerStateUpdates, 1)
      destroy(new Error())
      break
    } else {
      assert.equal(++peerStateUpdates, 2)
    }
  }
})

test('next tick disconnect does not throw', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  const destroy = replicate(r1, r2)
  await Promise.resolve()
  destroy(new Error())
})

test('Send device info', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  /** @type {import('../src/generated/rpc.js').DeviceInfo} */
  const expectedDeviceInfo = {
    name: 'mapeo',
    deviceType: 'mobile',
    features: [DeviceInfo_RPCFeatures.ack],
  }

  r1.on('peers', async (peers) => {
    assert.equal(peers.length, 1)
    r1.sendDeviceInfo(peers[0].deviceId, expectedDeviceInfo)
  })

  replicate(r1, r2)

  await new Promise((res) => {
    r2.on('peers', (peers) => {
      if (!(peers.length === 1 && peers[0].name)) return
      assert.equal(peers[0].name, expectedDeviceInfo.name)
      assert.equal(peers[0].deviceType, expectedDeviceInfo.deviceType)
      res(true)
    })
  })
})

test('Send device info immediately', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  /** @type {import('../src/generated/rpc.js').DeviceInfo} */
  const expectedDeviceInfo = {
    name: 'mapeo',
    deviceType: 'mobile',
    features: [],
  }

  const kp1 = NoiseSecretStream.keyPair()
  const kp2 = NoiseSecretStream.keyPair()

  replicate(r1, r2, { kp1, kp2 })

  r1.sendDeviceInfo(kp2.publicKey.toString('hex'), expectedDeviceInfo)

  await new Promise((res) => {
    r2.on('peers', (peers) => {
      if (!(peers.length === 1 && peers[0].name)) return
      assert.equal(peers[0].name, expectedDeviceInfo.name)
      assert.equal(peers[0].deviceType, expectedDeviceInfo.deviceType)
      res(true)
    })
  })
})

test('Reconnect peer and send device info', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()

  /** @type {import('../src/generated/rpc.js').DeviceInfo} */
  const expectedDeviceInfo = {
    name: 'mapeo',
    deviceType: 'mobile',
    features: [],
  }

  const destroy = replicate(r1, r2)
  await once(r1, 'peers')
  await destroy()

  assert.equal(r1.peers.length, 1)
  assert.equal(r1.peers[0].status, 'disconnected')

  replicate(r1, r2)

  const [r1peers] = await once(r1, 'peers')
  assert.equal(r1.peers.length, 1)
  assert.equal(r1peers[0].status, 'connected')

  await r1.sendDeviceInfo(r1peers[0].deviceId, expectedDeviceInfo)

  const [r2Peers] = await once(r2, 'peers')
  assert.equal(r2Peers[0].name, expectedDeviceInfo.name)
  assert.equal(r2Peers[0].deviceType, expectedDeviceInfo.deviceType)
})

test('connected peer has protomux instance', async () => {
  const r1 = new LocalPeers()
  const r2 = new LocalPeers()
  replicate(r1, r2)
  const [[peer]] = await once(r1, 'peers')
  assert.equal(peer.status, 'connected')
  assert(Protomux.isProtomux(peer.protomux))
})

test('Acks are sent to a peer whose device info has not arrived', async (t) => {
  const { r1, destroy } = await connectR1ToAckingPeer()
  t.after(() => destroy())

  const { deviceId } = r1.peers[0]
  const invite = testInvite()
  const { inviteId } = invite

  // r1 knows r2 supports acks, so each send resolves only once r2 acks it
  await pTimeout(
    Promise.all([
      r1.sendInvite(deviceId, invite),
      r1.sendInviteCancel(deviceId, { inviteId }),
      r1.sendInviteResponse(deviceId, {
        inviteId,
        decision: InviteResponse_Decision.DECISION_UNSPECIFIED,
      }),
      r1.sendProjectJoinDetails(deviceId, {
        inviteId,
        projectKey: testProjectKey(),
        encryptionKeys: { auth: randomBytes(16) },
      }),
    ]),
    { milliseconds: 1000, message: 'Timed out waiting for acks from r2' }
  )
})

test('Peers from before acks existed ignore acks and are not waited on', async (t) => {
  const r1 = new LocalPeers()
  const n1 = new NoiseSecretStream(true)
  const n2 = new NoiseSecretStream(false)
  n1.rawStream.pipe(n2.rawStream).pipe(n1.rawStream)
  t.after(() => {
    n1.destroy()
    n2.destroy()
  })
  r1.connect(n1)

  // Peers before #1015 register only message types 0 (Invite) to 4 (DeviceInfo)
  const oldPeer = new EventEmitter()
  const channel = Protomux.from(n2).createChannel({
    protocol: 'mapeo/rpc',
    messages: Array.from({ length: 5 }, (_, type) => ({
      encoding: cenc.raw,
      onmessage: () => oldPeer.emit('message', type),
    })),
  })
  channel.open()

  const r1GotDeviceInfo = pEvent(r1, 'peers', (peers) => !!peers[0]?.name)
  channel.messages[4].send(
    Buffer.from(
      DeviceInfo.encode({
        name: 'old',
        deviceType: 'mobile',
        features: [],
      }).finish()
    )
  )
  const [peer] = await r1GotDeviceInfo

  const r1GotInvite = pEvent(r1, 'invite')
  channel.messages[0].send(Buffer.from(Invite.encode(testInvite()).finish()))
  await r1GotInvite

  // The old peer is still connected after receiving r1's ack, and r1 does not
  // wait for an ack from it
  const oldPeerGotInvite = pEvent(oldPeer, 'message', (type) => type === 0)
  await pTimeout(r1.sendInvite(peer.deviceId, testInvite()), {
    milliseconds: 1000,
    message: 'sendInvite waited for an ack from an old peer',
  })
  await pTimeout(oldPeerGotInvite, { milliseconds: 1000 })
})

/**
 * Connect two LocalPeers where r1 knows its peer supports acks, but r2 has no
 * device info from r1
 * @param {ConstructorParameters<typeof LocalPeers>[0]} [r1Opts]
 */
async function connectR1ToAckingPeer(r1Opts) {
  const r1 = new LocalPeers(r1Opts)
  const r2 = new LocalPeers()
  const destroy = replicate(r1, r2)

  const [, r2Peers] = await Promise.all([
    pEvent(r1, 'peers'),
    pEvent(r2, 'peers'),
  ])

  const r1GotDeviceInfo = pEvent(r1, 'peers')
  await r2.sendDeviceInfo(r2Peers[0].deviceId, {
    name: 'mapeo',
    deviceType: 'mobile',
    features: [DeviceInfo_RPCFeatures.ack],
  })
  await r1GotDeviceInfo

  return { r1, r2, destroy }
}

/** @returns {import('../src/generated/rpc.js').Invite} */
function testInvite() {
  return {
    inviteId: testInviteId(),
    projectInviteId: testProjectInviteId(),
    projectName: 'Mapeo Project',
    invitorName: 'device0',
    sendStats: false,
    leaveOnFail: false,
    invitorWroteDeviceInfo: false,
  }
}

test('Ack received while waiting for drain resolves send', async (t) => {
  const { r1, destroy } = await connectR1ToAckingPeer()
  t.after(() => destroy())

  const peer = r1.peers[0]
  assert(peer.status === 'connected')
  const stream = peer.protomux.stream
  const restoreWrite = reportBackpressure(stream)

  const onInviteAck = pEvent(r1, 'invite-ack')
  let settled = false
  const sendPromise = r1.sendInvite(peer.deviceId, testInvite())
  sendPromise.then(
    () => (settled = true),
    () => (settled = true)
  )

  await onInviteAck
  await setImmediate()
  assert.equal(settled, false, 'still waiting for drain when ack arrives')
  restoreWrite()
  stream.emit('drain')

  await pTimeout(sendPromise, { milliseconds: 1000 })
})

test('Disconnect while waiting for drain rejects with the before-sending error', async () => {
  const { r1, r2, destroy } = await connectR1ToAckingPeer()

  const peer = r1.peers[0]
  assert(peer.status === 'connected')
  reportBackpressure(peer.protomux.stream)

  // An invalid invite is never acked, so the ack wait is still pending too
  const r2FailedToHandle = pEvent(r2, 'failed-to-handle-message')
  const sendPromise = r1.sendInvite(peer.deviceId, {
    ...testInvite(),
    projectName: '',
  })
  await r2FailedToHandle

  await destroy()

  await assert.rejects(
    pTimeout(sendPromise, { milliseconds: 1000 }),
    RPCDisconnectBeforeSendingError
  )
  // Surface an unhandled rejection from the ack waiter in this test
  await setImmediate()
})

test('Send rejects if the peer never acks', async (t) => {
  const { r1, r2, destroy } = await connectR1ToAckingPeer({ ackTimeoutMs: 50 })
  t.after(() => destroy())

  const peer = r1.peers[0]
  // The receiver fails to parse an invalid invite, so it never acks
  const r2FailedToHandle = pEvent(r2, 'failed-to-handle-message')
  const sendPromise = r1.sendInvite(peer.deviceId, {
    ...testInvite(),
    projectName: '',
  })

  await assert.rejects(
    pTimeout(sendPromise, { milliseconds: 1000 }),
    RPCAckTimeoutError
  )
  await r2FailedToHandle
})

test('Ack timeout starts after the message has drained', async (t) => {
  const ackTimeoutMs = 30_000
  const { r1, r2, destroy } = await connectR1ToAckingPeer({ ackTimeoutMs })
  t.after(() => destroy())
  const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout'] })
  t.after(() => clock.uninstall())

  const peer = r1.peers[0]
  assert(peer.status === 'connected')
  const stream = peer.protomux.stream
  const restoreWrite = reportBackpressure(stream)

  // The receiver fails to parse an invalid invite, so it never acks
  const r2FailedToHandle = pEvent(r2, 'failed-to-handle-message')
  let settled = false
  const sendPromise = r1.sendInvite(peer.deviceId, {
    ...testInvite(),
    projectName: '',
  })
  sendPromise.then(
    () => (settled = true),
    () => (settled = true)
  )
  await r2FailedToHandle

  await clock.tickAsync(ackTimeoutMs * 2)
  assert.equal(settled, false, 'no timeout while waiting for drain')

  restoreWrite()
  stream.emit('drain')
  await clock.tickAsync(ackTimeoutMs - 1)
  assert.equal(settled, false, 'timeout is measured from drain')

  await clock.tickAsync(1)
  await assert.rejects(sendPromise, RPCAckTimeoutError)
})

test('Ack timer is cleared when the ack arrives', async (t) => {
  const { r1, destroy } = await connectR1ToAckingPeer()
  t.after(() => destroy())
  const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout'] })
  t.after(() => clock.uninstall())

  await r1.sendInvite(r1.peers[0].deviceId, testInvite())

  assert.equal(clock.countTimers(), 0)
})

/**
 * Make writes to the stream report backpressure while still writing the data,
 * so senders wait for a 'drain' event that only the test emits. A real backed-up
 * stream drains before the ack can return, so it cannot force this ordering.
 * @param {{ write: (...args: any[]) => boolean }} stream
 * @returns {() => void} restores the original write method
 */
function reportBackpressure(stream) {
  const originalWrite = stream.write
  stream.write = (...args) => {
    originalWrite.apply(stream, args)
    return false
  }
  return () => {
    stream.write = originalWrite
  }
}

function testInviteId() {
  return randomBytes(32)
}

function testProjectKey() {
  return KeyManager.generateProjectKeypair().publicKey
}

function testProjectInviteId() {
  const projectKey = testProjectKey()
  return projectKeyToProjectInviteId(projectKey)
}

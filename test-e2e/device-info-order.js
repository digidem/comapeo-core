import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { KeyManager } from '@comapeo/crypto'
import pTimeout from 'p-timeout'
import { createManagers, waitForPeers } from './utils.js'
import { MEMBER_ROLE_ID } from '../src/roles.js'

test('an invite is acknowledged when another device was slow to open its connection', async (t) => {
  const [invitor, invitee] = await createManagers(2, t)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  invitee.invite.on('invite-received', ({ inviteId }) => {
    invitee.invite.accept({ inviteId }).catch(() => {})
  })

  // A third device that completes the Noise handshake with the invitor and
  // then never opens the RPC channel
  t.after(() =>
    Promise.all(
      [invitor, invitee].map((manager) =>
        manager.stopLocalPeerDiscoveryServer({ force: true })
      )
    )
  )
  const invitorAddress = await invitor.startLocalPeerDiscoveryServer()
  const stuck = new NoiseSecretStream(
    true,
    net.connect(invitorAddress.port, '127.0.0.1'),
    { keyPair: new KeyManager(randomBytes(16)).getIdentityKeypair() }
  )
  stuck.on('error', () => {})
  await once(stuck, 'open')

  const { name, port } = await invitee.startLocalPeerDiscoveryServer()
  invitor.connectLocalPeer({ address: '127.0.0.1', name, port })
  await waitForPeers([invitor, invitee])
  // Longer than the 1 s that a send waits for connections that are opening
  await delay(1500)
  stuck.destroy()
  await delay(200)

  const response = await pTimeout(
    project.$member.invite(invitee.deviceId, { roleId: MEMBER_ROLE_ID }),
    { milliseconds: 10_000, message: 'invite got no response within 10 s' }
  )
  assert.equal(response, 'ACCEPT')
})

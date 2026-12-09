import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { KeyManager } from '@comapeo/crypto'
import pTimeout from 'p-timeout'
import { connectPeers, createManagers, waitForPeers } from './utils.js'
import { MEMBER_ROLE_ID } from '../src/roles.js'

test('Local peers discovery each other and share device info', async (t) => {
  const mobileManagers = await createManagers(5, t, 'mobile')
  const desktopManagers = await createManagers(5, t, 'desktop')
  const managers = [...mobileManagers, ...desktopManagers]
  const disconnectPeers = connectPeers(managers)
  t.after(disconnectPeers)
  await waitForPeers(managers, { waitForDeviceInfo: true })
  const deviceInfos = [...mobileManagers, ...desktopManagers].map((m) =>
    m.getDeviceInfo()
  )
  const mPeers = await Promise.all(managers.map((m) => m.listLocalPeers()))
  for (const [i, peers] of mPeers.entries()) {
    const expectedDeviceInfos = removeElementAt(deviceInfos, i)
    const actualDeviceInfos = peers.map((p) => ({
      name: p.name,
      deviceId: p.deviceId,
      deviceType: p.deviceType,
    }))
    assert.deepEqual(
      new Set(actualDeviceInfos),
      new Set(expectedDeviceInfos),
      `manager ${i} has correct peers`
    )
  }
})

test('an invite is sent while another device is still opening its connection', async (t) => {
  const [invitor, invitee] = await createManagers(2, t)
  const projectId = await invitor.createProject({ name: 'Mapeo' })
  const project = await invitor.getProject(projectId)
  invitee.invite.on('invite-received', ({ inviteId }) => {
    invitee.invite.accept({ inviteId }).catch(() => {})
  })

  t.after(() =>
    Promise.all(
      [invitor, invitee].map((manager) =>
        manager.stopLocalPeerDiscoveryServer({ force: true })
      )
    )
  )
  const invitorAddress = await invitor.startLocalPeerDiscoveryServer()
  const { name, port } = await invitee.startLocalPeerDiscoveryServer()
  invitor.connectLocalPeer({ address: '127.0.0.1', name, port })
  await waitForPeers([invitor, invitee], { waitForDeviceInfo: true })

  // A third device that completes the Noise handshake with the invitor and
  // then never opens the RPC channel
  const stuck = new NoiseSecretStream(
    true,
    net.connect(invitorAddress.port, '127.0.0.1'),
    { keyPair: new KeyManager(randomBytes(16)).getIdentityKeypair() }
  )
  stuck.on('error', () => {})
  t.after(() => stuck.destroy())
  await once(stuck, 'open')

  const response = await pTimeout(
    project.$member.invite(invitee.deviceId, { roleId: MEMBER_ROLE_ID }),
    { milliseconds: 10_000, message: 'invite got no response within 10 s' }
  )
  assert.equal(response, 'ACCEPT')
})

/**
 * @template T
 * @param {ReadonlyArray<T>} array
 * @param {number} i
 * @returns {Array<T>}
 */
function removeElementAt(array, i) {
  return array.slice(0, i).concat(array.slice(i + 1))
}

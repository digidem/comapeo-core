import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { every } from 'iterpal'
import { KeyManager } from '@comapeo/crypto'
import { setTimeout as delay } from 'node:timers/promises'
import pDefer from 'p-defer'
import { once } from 'node:events'
import { isListening } from '../helpers/is-listening.js'
import { keyToPublicId } from '@comapeo/crypto'
import {
  ERR_DUPLICATE,
  LocalDiscovery,
} from '../../src/discovery/local-discovery.js'
import NoiseSecretStream from '@hyperswarm/secret-stream'
/** @import { OpenedNoiseStream } from '../../src/lib/noise-secret-stream-helpers.js' */

test('peer discovery - discovery and sharing of data', async (t) => {
  const deferred = pDefer()
  const identityKeypair1 = new KeyManager(randomBytes(16)).getIdentityKeypair()
  const identityKeypair2 = new KeyManager(randomBytes(16)).getIdentityKeypair()

  const localDiscovery1 = new LocalDiscovery({
    identityKeypair: identityKeypair1,
  })
  const localDiscovery2 = new LocalDiscovery({
    identityKeypair: identityKeypair2,
  })
  const str = 'hi'

  localDiscovery1.on('connection', (stream) => {
    stream.on('error', handleConnectionError)
    stream.write(str)
  })

  localDiscovery2.on('connection', (stream) => {
    stream.on('error', handleConnectionError)
    stream.on('data', (d) => {
      assert.equal(d.toString(), str, 'expected data written')
      deferred.resolve()
    })
  })

  t.after(() =>
    Promise.all([
      stopDiscovery(localDiscovery1),
      stopDiscovery(localDiscovery2),
    ])
  )
  const [server1, server2] = await Promise.all([
    localDiscovery1.startListening(),
    localDiscovery2.startListening(),
  ])

  localDiscovery1.connectPeer({ address: '127.0.0.1', ...server2 })
  localDiscovery2.connectPeer({ address: '127.0.0.1', ...server1 })

  return deferred.promise
})

test('deduplicate incoming connections', async () => {
  const localConnections = new Set()
  const remoteConnections = new Set()

  const localKp = new KeyManager(randomBytes(16)).getIdentityKeypair()
  const remoteKp = new KeyManager(randomBytes(16)).getIdentityKeypair()
  const discovery = new LocalDiscovery({ identityKeypair: localKp })
  const { port } = await discovery.startListening()

  discovery.on('connection', (conn) => {
    conn.on('error', handleConnectionError)
    localConnections.add(conn)
    conn.on('close', () => localConnections.delete(conn))
  })

  for (let i = 0; i < 20; i++) {
    noiseConnect(port, '127.0.0.1', remoteKp).then((conn) => {
      conn.on('error', handleConnectionError)
      conn.on('connect', () => remoteConnections.add(conn))
      conn.on('close', () => remoteConnections.delete(conn))
    })
  }

  await delay(1000)
  assert.equal(localConnections.size, 1)
  assert.equal(remoteConnections.size, 1)
  assert.deepEqual(
    localConnections.values().next().value.handshakeHash,
    remoteConnections.values().next().value.handshakeHash
  )
  await stopDiscovery(discovery)
})

test(`peer discovery of 30 peers with random connection times`, async (t) => {
  await testMultiple(t, { period: 2000, nPeers: 30 })
})

test(`peer discovery of 30 peers connected at the same time`, async (t) => {
  await testMultiple(t, { period: 0, nPeers: 30 })
})

test('stopListening() frees the port at once, and startListening() listens on it again', async (t) => {
  const discovery = await startDiscovery(t)
  const { name, port } = await discovery.startListening()

  await discovery.stopListening()
  assert(!(await isListening(port)))

  assert.deepEqual(await discovery.startListening(), { name, port })
  const connected = once(discovery, 'connection')
  const conn = await noiseConnect(port, '127.0.0.1', randomKeypair())
  conn.on('error', handleConnectionError)
  const [incoming] = await connected
  incoming.on('error', handleConnectionError)
  conn.destroy()
})

test('open connections survive stopListening() and startListening()', async (t) => {
  const discovery1 = await startDiscovery(t)
  const discovery2 = await startDiscovery(t)
  const server2 = await discovery2.startListening()

  const conns = Promise.all([
    once(discovery1, 'connection'),
    once(discovery2, 'connection'),
  ])
  discovery1.connectPeer({ address: '127.0.0.1', ...server2 })
  const [[outgoing], [incoming]] = await conns
  outgoing.on('error', handleConnectionError)
  incoming.on('error', handleConnectionError)

  await discovery2.stopListening()
  assert(!(await isListening(server2.port)))
  assert.deepEqual([...discovery2.connections], [incoming])
  await assertDataFlows(outgoing, incoming, 'while not listening')

  await discovery2.startListening()
  await assertDataFlows(incoming, outgoing, 'after listening again')
  assert(!incoming.destroyed && !outgoing.destroyed)
})

test('a connection still handshaking when stopListening() is called is refused', async (t) => {
  const discovery = await startDiscovery(t)
  const { port } = await discovery.startListening()
  let connections = 0
  discovery.on('connection', () => connections++)

  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  // Time for the listener to accept the socket
  await delay(50)
  await discovery.stopListening()
  const remote = new NoiseSecretStream(true, socket, {
    keyPair: randomKeypair(),
  })
  remote.on('error', handleConnectionError)
  // Not once(), which rejects when the refusal arrives as an ECONNRESET
  await new Promise((res) => remote.once('close', () => res(undefined)))
  assert.equal(connections, 0)
})

test('startListening() falls back to a random port if the old one was taken', async (t) => {
  const discovery = await startDiscovery(t)
  const { name, port } = await discovery.startListening()

  await discovery.stopListening()
  const blocker = net.createServer()
  blocker.listen(port, '0.0.0.0')
  await once(blocker, 'listening')
  t.after(() => blocker.close())

  const restarted = await discovery.startListening()
  assert.equal(restarted.name, name)
  assert.notEqual(restarted.port, port)
  assert(await isListening(restarted.port))
  assert.deepEqual(await discovery.startListening(), restarted)
})

test('startListening() and stopListening() can be repeated, and the last call wins', async (t) => {
  const discovery = await startDiscovery(t)
  const started = await discovery.startListening()

  await Promise.all([discovery.stopListening(), discovery.stopListening()])
  await discovery.stopListening()
  assert(!(await isListening(started.port)))

  assert.deepEqual(
    await Promise.all([discovery.startListening(), discovery.startListening()]),
    [started, started]
  )
  assert(await isListening(started.port))

  await Promise.all([
    discovery.stopListening(),
    discovery.startListening(),
    discovery.stopListening(),
  ])
  assert(!(await isListening(started.port)))

  await Promise.all([discovery.startListening(), discovery.stopListening()])
  await discovery.startListening()
  assert(await isListening(started.port))
})

test('stopListening() while starting stops once started', async (t) => {
  const discovery = new LocalDiscovery({ identityKeypair: randomKeypair() })
  t.after(() => stopDiscovery(discovery))
  const starting = discovery.startListening()
  await discovery.stopListening()
  const { port } = await starting
  assert(!(await isListening(port)))
})

test('stopListening() does nothing when not listening', async () => {
  const discovery = new LocalDiscovery({ identityKeypair: randomKeypair() })
  await discovery.stopListening()
  const { port } = await discovery.startListening()
  assert(await isListening(port))
  await discovery.stopListening()
})

/**
 * @param {import('node:test').TestContext} t
 */
async function startDiscovery(t) {
  const discovery = new LocalDiscovery({ identityKeypair: randomKeypair() })
  t.after(() => stopDiscovery(discovery))
  await discovery.startListening()
  return discovery
}

/** @param {LocalDiscovery} discovery */
async function stopDiscovery(discovery) {
  await discovery.stopListening()
  for (const conn of discovery.connections) conn.destroy()
}

function randomKeypair() {
  return new KeyManager(randomBytes(16)).getIdentityKeypair()
}

/**
 * @param {OpenedNoiseStream} from
 * @param {OpenedNoiseStream} to
 * @param {string} message
 */
async function assertDataFlows(from, to, message) {
  const received = once(to, 'data')
  from.write(message)
  const [data] = await received
  assert.equal(data.toString(), message)
}

/**
 * @param {number} port
 * @param {string} host
 * @param {{ publicKey: Buffer, secretKey: Buffer }} keyPair
 */
async function noiseConnect(port, host, keyPair) {
  const socket = net.connect(port, host)
  return new NoiseSecretStream(true, socket, { keyPair })
}

/**
 * @param {import('node:test').TestContext} t
 * @param {object} opts
 * @param {number} opts.period Randomly spawn peers within this period
 * @param {number} [opts.nPeers] Number of peers to spawn (default 20)
 */
async function testMultiple(t, { period, nPeers = 20 }) {
  /** @type {Map<string, LocalDiscovery>} */
  const peersById = new Map()
  /** @type {Map<string, OpenedNoiseStream[]>} */
  const connsById = new Map()

  const { promise: fullyConnectedPromise, resolve: onFullyConnected } = pDefer()

  const onConnection = () => {
    const isFullyConnected = every(
      connsById.values(),
      (conns) => conns.length >= nPeers - 1
    )
    if (isFullyConnected) onFullyConnected()
  }

  /** @type {LocalDiscovery[]} */
  const peers = []
  for (let i = 0; i < nPeers; i++) {
    const identityKeypair = new KeyManager(randomBytes(16)).getIdentityKeypair()
    const discovery = new LocalDiscovery({ identityKeypair })
    const peerId = keyToPublicId(identityKeypair.publicKey)
    peersById.set(peerId, discovery)
    /** @type {OpenedNoiseStream[]} */
    const conns = []
    connsById.set(peerId, conns)
    discovery.on('connection', (conn) => {
      conn.on('error', handleConnectionError)
      conns.push(conn)
      onConnection()
    })
    peers.push(discovery)
  }

  const servers = await Promise.all(
    peers.map(async (peer) => {
      const result = await peer.startListening()
      t.after(() => stopDiscovery(peer))
      return result
    })
  )

  for (const [peerIndex, peer] of peers.entries()) {
    for (const [serverIndex, server] of servers.entries()) {
      if (peerIndex === serverIndex) continue
      delay(Math.floor(Math.random() * period)).then(() => {
        peer.connectPeer({ address: '127.0.0.1', ...server })
      })
    }
  }

  // Wait for all peers to connect to at least nPeers - 1 peers (every other peer)
  await fullyConnectedPromise
  // Wait another 1000ms for any deduplication
  await delay(1000)

  const peerIds = [...peersById.keys()]

  for (const peerId of peerIds) {
    const expected = peerIds.filter((id) => id !== peerId).sort()
    const conns = connsById.get(peerId)
    if (!conns) throw new Error('Expected connections for peer ID ' + peerId)
    const actual = conns
      .filter((conn) => !conn.destroyed)
      .map((conn) => keyToPublicId(conn.remotePublicKey))
      .sort()
    assert.deepEqual(
      actual,
      expected,
      `peer ${peerId.slice(0, 7)} connected to all ${
        expected.length
      } other peers`
    )
  }
}

/**
 * @param {Error} e
 */
function handleConnectionError(e) {
  // We expected connections to be closed when duplicates happen. On the
  // closing side the error will be ERR_DUPLICATE, but on the other side
  // the error will be an ECONNRESET - the error is not sent over the
  // connection
  const expectedError =
    e.message === ERR_DUPLICATE || ('code' in e && e.code === 'ECONNRESET')
  assert(expectedError, 'connection closed with expected error')
}

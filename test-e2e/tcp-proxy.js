import net from 'node:net'
import { once } from 'node:events'
import pDefer from 'p-defer'

/**
 * @typedef {object} ProxyConnection
 * @property {Promise<Buffer>} firstResponseChunk First data from the target
 * @property {Promise<void>} closed
 */

/**
 * Forwards TCP connections to the host and port of `targetUrl`, so a test can
 * slow down or break a client's connections without hooks in the client.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} targetUrl
 * @param {object} [opts]
 * @param {number} [opts.uploadDelayMs] Delay for each chunk sent to the target
 */
export async function createTcpProxy(t, targetUrl, { uploadDelayMs = 0 } = {}) {
  const target = new URL(targetUrl)
  const targetHost = target.hostname.replace(/^\[(.*)\]$/, '$1')
  const targetPort = Number(target.port)
  if (!targetPort) throw new Error(`${targetUrl} has no explicit port`)

  /** @type {Set<net.Socket>} */
  const sockets = new Set()
  /** @type {undefined | import('p-defer').DeferredPromise<void>} */
  let failNext
  /** @type {undefined | import('p-defer').DeferredPromise<ProxyConnection>} */
  let nextConnection

  /** @param {net.Socket} socket */
  const track = (socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
  }

  const server = net.createServer((client) => {
    track(client)

    if (failNext) {
      const failed = failNext
      failNext = undefined
      // Ended rather than destroyed, so 'close' waits for the client to close
      client.resume()
      client.end()
      client.once('close', () => failed.resolve())
      return
    }

    const upstream = net.connect(targetPort, targetHost)
    track(upstream)
    forward(client, upstream, uploadDelayMs)
    forward(upstream, client, 0)

    if (nextConnection) {
      nextConnection.resolve({
        firstResponseChunk: new Promise((resolve) =>
          upstream.once('data', resolve)
        ),
        closed: new Promise((resolve) => client.once('close', resolve)),
      })
      nextConnection = undefined
    }
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = /** @type {net.AddressInfo} */ (server.address())

  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    server.close()
    await once(server, 'close')
  })

  const url = new URL(targetUrl)
  url.hostname = '127.0.0.1'
  url.port = String(port)

  return {
    url: url.href,
    /**
     * Close the next connection before it reaches the target.
     *
     * @returns {Promise<void>} Resolves once the client has closed it too
     */
    failNextConnection() {
      failNext = pDefer()
      return failNext.promise
    },
    /** @returns {Promise<ProxyConnection>} */
    nextConnection() {
      nextConnection = pDefer()
      return nextConnection.promise
    },
  }
}

/**
 * @param {net.Socket} from
 * @param {net.Socket} to
 * @param {number} delayMs
 */
function forward(from, to, delayMs) {
  /** @param {() => void} fn */
  const later = (fn) => {
    // Timers with the same delay fire in the order they were set
    if (delayMs) setTimeout(fn, delayMs)
    else fn()
  }
  from.on('data', (chunk) =>
    later(() => {
      if (!to.destroyed) to.write(chunk)
    })
  )
  from.on('end', () => later(() => to.end()))
  from.on('error', () => later(() => to.destroy()))
}

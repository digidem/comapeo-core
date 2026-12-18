import { TypedEmitter } from 'tiny-typed-emitter'
import { PeerNotFoundError } from '../../src/errors.js'

/**
 * @typedef {object} MockInviteLinkRPCOptions
 * @property {TypedEmitter} [inviteApi] If set, redeem emits invite-received on this emitter
 * @property {string} [denyReason] If set, redeem triggers a deny instead of accept
 * @property {string} [denyProjectId] If set, included in the deny payload (simulates the optional projectId field on DenyInviteOverInternet)
 * @property {boolean} [noResponse] If true, redeem does not emit any response events
 * @property {boolean} [throwOnMarkReady] If true, markReady throws PeerNotFoundError
 * @property {Promise<unknown>} [waitForPeerGate] If set, waitForPeer awaits this before resolving
 */

/**
 * @typedef {{
 *   'wait-for-peer': (deviceId: string) => void,
 *   accepted: (payload: { inviteId: Buffer }, deviceId: string) => void,
 *   denied: (payload: { inviteId: Buffer, reason: string, projectId?: string }, deviceId: string) => void,
 *   cancelled: (payload: { inviteId: Buffer }, deviceId: string) => void,
 *   disconnected: (deviceId: string) => void,
 *   connection: (stream: unknown, deviceId: string) => void
 * }} MockInviteLinkRPCEvents
 */

/**
 * Shared mock of InviteLinkRPC for use in both joiner and member-api tests.
 * Records all method calls for assertions.
 *
 * @extends {TypedEmitter<MockInviteLinkRPCEvents>}
 */
export class MockInviteLinkRPC extends TypedEmitter {
  /** @type {TypedEmitter|undefined} */
  #inviteApi
  /** @type {string|undefined} */
  #denyReason
  /** @type {string|undefined} */
  #denyProjectId
  /** @type {boolean} */
  #noResponse
  /** @type {boolean} */
  #throwOnMarkReady
  /** @type {Promise<unknown>|undefined} */
  #waitForPeerGate

  /** @type {string[]} */
  waitForPeerCalls = []
  /** @type {{name: string, inviteId: Buffer, deviceId: string}[]} */
  redeemCalls = []
  /** @type {{inviteId: Buffer, deviceId: string}[]} */
  redeemAckCalls = []
  /** @type {{inviteId: Buffer, deviceId: string}[]} */
  acceptCalls = []
  /** @type {{inviteId: Buffer, deviceId: string}[]} */
  acceptAckCalls = []
  /** @type {{inviteId: Buffer, deviceId: string, reason?: string}[]} */
  denyCalls = []
  /** @type {{inviteId: Buffer, deviceId: string}[]} */
  denyAckCalls = []
  /** @type {{inviteId: Buffer, deviceId: string}[]} */
  cancelJoinCalls = []
  /** @type {{inviteId: Buffer, deviceId: string}[]} */
  cancelJoinAckCalls = []
  /** @type {string[]} */
  disconnectCalls = []
  /** @type {string[]} */
  markReadyCalls = []

  /**
   * @param {MockInviteLinkRPCOptions} [opts]
   */
  constructor({
    inviteApi,
    denyReason,
    denyProjectId,
    noResponse = false,
    throwOnMarkReady = false,
    waitForPeerGate,
  } = {}) {
    super()
    this.#inviteApi = inviteApi
    this.#denyReason = denyReason
    this.#denyProjectId = denyProjectId
    this.#noResponse = noResponse
    this.#throwOnMarkReady = throwOnMarkReady
    this.#waitForPeerGate = waitForPeerGate
  }

  /** @param {string} deviceId */
  async waitForPeer(deviceId) {
    this.waitForPeerCalls.push(deviceId)
    this.emit('wait-for-peer', deviceId)
    if (this.#waitForPeerGate) await this.#waitForPeerGate
  }

  /**
   * @param {string} name
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async redeem(name, inviteId, deviceId) {
    this.redeemCalls.push({ name, inviteId, deviceId })
    if (this.#noResponse) return
    if (this.#inviteApi) {
      this.#inviteApi.emit('invite-received', {
        invitorDeviceId: deviceId,
        inviteId: inviteId.toString('hex'),
      })
    }
    if (!this.#denyReason) {
      this.emit('accepted', { inviteId }, deviceId)
    } else {
      /** @type {{ inviteId: Buffer, reason: string, projectId?: string }} */
      const payload = { inviteId, reason: this.#denyReason }
      if (this.#denyProjectId) payload.projectId = this.#denyProjectId
      this.emit('denied', payload, deviceId)
    }
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async redeemAck(inviteId, deviceId) {
    this.redeemAckCalls.push({ inviteId, deviceId })
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async accept(inviteId, deviceId) {
    this.acceptCalls.push({ inviteId, deviceId })
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async acceptAck(inviteId, deviceId) {
    this.acceptAckCalls.push({ inviteId, deviceId })
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   * @param {string} [reason]
   */
  async deny(inviteId, deviceId, reason) {
    this.denyCalls.push({ inviteId, deviceId, reason })
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async denyAck(inviteId, deviceId) {
    this.denyAckCalls.push({ inviteId, deviceId })
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async cancelJoin(inviteId, deviceId) {
    this.cancelJoinCalls.push({ inviteId, deviceId })
  }

  /**
   * @param {Buffer} inviteId
   * @param {string} deviceId
   */
  async cancelJoinAck(inviteId, deviceId) {
    this.cancelJoinAckCalls.push({ inviteId, deviceId })
  }

  /** @param {string} deviceId */
  async disconnect(deviceId) {
    this.disconnectCalls.push(deviceId)
  }

  /** @param {string} deviceId */
  markReady(deviceId) {
    if (this.#throwOnMarkReady) {
      throw new PeerNotFoundError()
    }
    this.markReadyCalls.push(deviceId)
  }
}

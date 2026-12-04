import { createRequire } from 'node:module'
import WebSocket from 'ws'

const require = createRequire(import.meta.url)
const { version: CORE_VERSION } = require('../../package.json')

export const CORE_USER_AGENT = `comapeo-core/${CORE_VERSION}`

const APP_NAME_REGEX = /^[A-Za-z][A-Za-z0-9-]{0,31}$/
const APP_VERSION_REGEX = /^[0-9A-Za-z.+-]{1,32}$/
export const APP_PLATFORMS = /** @type {const} */ ([
  'android',
  'ios',
  'windows',
  'macos',
  'linux',
])

/**
 * @typedef {object} AppInfo
 * @property {string} name App name, letters, digits and hyphens, starting with a letter (max 32 characters)
 * @property {string} version App version, letters, digits and `.+-` (max 32 characters)
 * @property {'android' | 'ios' | 'windows' | 'macos' | 'linux'} platform
 */

/**
 * @param {unknown} appInfo
 * @returns {appInfo is AppInfo}
 */
export function isValidAppInfo(appInfo) {
  if (typeof appInfo !== 'object' || appInfo === null) return false
  const { name, version, platform } = /** @type {Record<string, unknown>} */ (
    appInfo
  )
  return (
    typeof name === 'string' &&
    APP_NAME_REGEX.test(name) &&
    typeof version === 'string' &&
    APP_VERSION_REGEX.test(version) &&
    typeof platform === 'string' &&
    /** @type {readonly string[]} */ (APP_PLATFORMS).includes(platform)
  )
}

/**
 * `<name>/<version> (<platform>) comapeo-core/<core version>` for valid app
 * info, otherwise `comapeo-core/<core version>`.
 *
 * @param {unknown} [appInfo]
 * @returns {string}
 */
export function buildUserAgent(appInfo) {
  if (!isValidAppInfo(appInfo)) return CORE_USER_AGENT
  return `${appInfo.name}/${appInfo.version} (${appInfo.platform}) ${CORE_USER_AGENT}`
}

/**
 * @param {string} userAgent
 * @returns {(url: string) => WebSocket}
 */
export function createMakeWebsocket(userAgent) {
  return (url) => new WebSocket(url, { headers: { 'User-Agent': userAgent } })
}

export const defaultMakeWebsocket = createMakeWebsocket(CORE_USER_AGENT)

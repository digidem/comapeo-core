import test from 'node:test'
import assert from 'node:assert/strict'
import { KeyManager } from '@comapeo/crypto'
import { generate } from '@mapeo/mock-data'
import { parseVersionId, valueOf } from '@comapeo/schema'
import { discoveryKey } from 'hypercore-crypto'

import {
  kCoreManager,
  kCoreOwnership,
  kDataTypes,
} from '../src/mapeo-project.js'
import { CoreOwnership } from '../src/core-ownership.js'
import { kDataStore, kSelect } from '../src/datatype/index.js'
import { NAMESPACES } from '../src/constants.js'
import { NotFoundError } from '../src/errors.js'
import { createManager } from './utils.js'
/** @import { KeyPair, Namespace } from '../src/types.js' */

test('CoreOwnership', async (t) => {
  const rootKey = KeyManager.generateRootKey()
  const km = new KeyManager(rootKey)
  const manager = createManager('test', t, {
    rootKey,
  })

  const projectId = await manager.createProject()
  const project = await manager.getProject(projectId)
  const coreOwnership = project[kCoreOwnership]

  const identityKeypair = km.getIdentityKeypair()
  const deviceId = identityKeypair.publicKey.toString('hex')
  const authCoreId = await coreOwnership.getCoreId(deviceId, 'auth')
  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)

  const preset = await project.preset.create(valueOf(generate('preset')[0]))
  assert.equal(
    discoveryId(await coreOwnership.getCoreId(deviceId, 'config')),
    parseVersionId(preset.versionId).coreDiscoveryKey.toString('hex')
  )

  const observation = await project.observation.create(
    valueOf(generate('observation')[0])
  )
  assert.equal(
    discoveryId(await coreOwnership.getCoreId(deviceId, 'data')),
    parseVersionId(observation.versionId).coreDiscoveryKey.toString('hex')
  )
})

test('getOwner runs one query for concurrent lookups of one core', async (t) => {
  const { deviceId, authCoreId, createCoreOwnership } =
    await setupCoreOwnership(t)
  const { coreOwnership, selectCount } = createCoreOwnership()

  const owners = await Promise.all(
    Array.from({ length: 10 }, () => coreOwnership.getOwner(authCoreId))
  )
  assert.deepEqual(owners, Array(10).fill(deviceId))
  assert.equal(selectCount(), 1, 'one query for ten concurrent lookups')

  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)
  assert.equal(selectCount(), 1, 'later lookups use the cache')

  const dataCoreId = await coreOwnership.getCoreId(deviceId, 'data')
  assert.equal(await coreOwnership.getOwner(dataCoreId), deviceId)
  assert.equal(selectCount(), 2, 'another core runs its own query')
})

test('getOwner does not cache a lookup that fails', async (t) => {
  const { deviceId, authCoreId, createCoreOwnership } =
    await setupCoreOwnership(t)
  const { coreOwnership, selectCount } = createCoreOwnership({
    findNothingOnFirstQuery: true,
  })

  await assert.rejects(coreOwnership.getOwner(authCoreId), NotFoundError)
  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)
  assert.equal(selectCount(), 2, 'the failed lookup is run again')
  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)
  assert.equal(selectCount(), 2, 'the successful lookup is cached')
})

test('getOwner looks up again after coreOwnership records are indexed', async (t) => {
  const { deviceId, authCoreId, dataStore, createCoreOwnership } =
    await setupCoreOwnership(t)
  const { coreOwnership, selectCount } = createCoreOwnership()

  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)
  assert.equal(selectCount(), 1)

  // The event the DataStore emits when it has indexed coreOwnership records
  dataStore.emit('coreOwnership', new Set([deviceId]))

  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)
  assert.equal(selectCount(), 2, 'the lookup after indexing runs a new query')
  assert.equal(await coreOwnership.getOwner(authCoreId), deviceId)
  assert.equal(selectCount(), 2, 'the new result is cached')
})

/** @param {import('node:test').TestContext} t */
async function setupCoreOwnership(t) {
  const rootKey = KeyManager.generateRootKey()
  const km = new KeyManager(rootKey)
  const manager = createManager('test', t, { rootKey })
  const projectId = await manager.createProject()
  const project = await manager.getProject(projectId)
  const identityKeypair = km.getIdentityKeypair()
  const deviceId = identityKeypair.publicKey.toString('hex')
  const authCoreId = await project[kCoreOwnership].getCoreId(deviceId, 'auth')
  const dataType = project[kDataTypes].coreOwnership
  const coreManager = project[kCoreManager]
  const coreKeypairs = /** @type {Record<Namespace, KeyPair>} */ (
    Object.fromEntries(
      NAMESPACES.map((namespace) => [
        namespace,
        coreManager.getWriterCore(namespace).core.keyPair,
      ])
    )
  )

  /** @param {{ findNothingOnFirstQuery?: boolean }} [opts] */
  function createCoreOwnership({ findNothingOnFirstQuery = false } = {}) {
    let count = 0
    // DataType reads #private fields, so its members must run on the real instance
    const countingDataType = new Proxy(dataType, {
      get(target, prop) {
        if (prop === kSelect) {
          return async () => {
            count++
            if (findNothingOnFirstQuery && count === 1) {
              return { where: () => ({ get: () => undefined }) }
            }
            return target[kSelect]()
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const coreOwnership = new CoreOwnership({
      dataType: countingDataType,
      coreKeypairs,
      identityKeypair,
    })
    return { coreOwnership, selectCount: () => count }
  }

  return {
    deviceId,
    authCoreId,
    dataStore: dataType[kDataStore],
    createCoreOwnership,
  }
}

/** @param {string} id */
function discoveryId(id) {
  return discoveryKey(Buffer.from(id, 'hex')).toString('hex')
}

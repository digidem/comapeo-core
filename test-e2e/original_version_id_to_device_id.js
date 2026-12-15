import { generate } from '@mapeo/mock-data'
import { valueOf } from '@comapeo/schema'
import assert from 'node:assert/strict'
import test from 'node:test'
import { pEvent } from 'p-event'
import { connectPeers, createManagers, invite, waitForSync } from './utils.js'
import { kCoreManager, kCoreOwnership } from '../src/mapeo-project.js'
import { kDataStore } from '../src/datatype/index.js'

test('$originalVersionIdToDeviceId', async (t) => {
  const managers = await createManagers(2, t)

  const disconnectPeers = connectPeers(managers)
  t.after(disconnectPeers)

  const [creator, member] = managers
  const projectId = await creator.createProject({ name: 'mapeo' })

  await invite({
    invitor: creator,
    invitees: [member],
    projectId,
  })

  const projects = await Promise.all(
    managers.map((m) => m.getProject(projectId))
  )
  const [creatorProject, memberProject] = projects

  creatorProject.$sync.start()
  memberProject.$sync.start()

  const observation = await creatorProject.observation.create(
    valueOf(generate('observation')[0])
  )

  await waitForSync(projects, 'full')

  assert.equal(
    await creatorProject.$originalVersionIdToDeviceId(
      observation.originalVersionId
    ),
    creator.deviceId
  )
  assert.equal(
    await memberProject.$originalVersionIdToDeviceId(
      observation.originalVersionId
    ),
    creator.deviceId
  )
})

test('createdBy and updatedBy are undefined while the owner of a core is not known', async (t) => {
  const [creator, reader, writer] = await createManagers(3, t)
  const projectId = await creator.createProject({ name: 'mapeo' })

  // The reader and writer never connect, so the reader never receives the
  // writer's auth core or its coreOwnership record.
  const disconnectReader = connectPeers([creator, reader])
  await invite({ invitor: creator, invitees: [reader], projectId })
  await disconnectReader()
  const disconnectWriter = connectPeers([creator, writer])
  t.after(disconnectWriter)
  await invite({ invitor: creator, invitees: [writer], projectId })

  const readerProject = await reader.getProject(projectId)
  const writerProject = await writer.getProject(projectId)

  const observation = await writerProject.observation.create(
    valueOf(generate('observation')[0])
  )

  // Replicate only the writer's data core to the reader, as when data arrives
  // before the writer's auth core during a partial sync.
  const writerDataCore = writerProject[kCoreManager].getWriterCore('data')
  const { core: readerCopy } = readerProject[kCoreManager].addCore(
    writerDataCore.key,
    'data'
  )
  const indexed = pEvent(
    readerProject.observation[kDataStore],
    'observation',
    (docIds) => docIds.has(observation.docId)
  )
  const writerStream = writerDataCore.core.replicate(true)
  const readerStream = readerCopy.replicate(false)
  writerStream.pipe(readerStream).pipe(writerStream)
  t.after(() => {
    writerStream.destroy()
    readerStream.destroy()
  })
  await indexed

  await assert.rejects(
    readerProject[kCoreOwnership].get(writer.deviceId),
    { code: 'NOT_FOUND_ERROR' },
    'reader does not have the writer coreOwnership record'
  )

  const read = await readerProject.observation.getByDocId(observation.docId)
  assert.equal(read.versionId, observation.versionId)
  assert.equal(read.createdBy, undefined)
  assert.equal(read.updatedBy, undefined)

  const many = await readerProject.observation.getMany()
  assert.deepEqual(
    many.map(({ docId, createdBy, updatedBy }) => ({
      docId,
      createdBy,
      updatedBy,
    })),
    [{ docId: observation.docId, createdBy: undefined, updatedBy: undefined }]
  )

  const updated = await readerProject.observation.update(
    observation.versionId,
    valueOf(observation)
  )
  assert.equal(updated.createdBy, undefined)
  assert.equal(updated.updatedBy, reader.deviceId)
})

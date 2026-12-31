import { generate } from '@mapeo/mock-data'
import { valueOf } from '@comapeo/schema'

/**
 * Build a valid observation from the mock-data generator plus the stored-doc
 * fields that export row/feature builders read.
 * @param {object} [overrides]
 * @returns {import('@comapeo/schema').Observation & import('../../src/datatype/index.js').DerivedDocFields}
 */
export function makeObservation(overrides = {}) {
  const generated = valueOf(generate('observation')[0])
  return {
    ...generated,
    docId: 'obs-1',
    versionId: 'v-1',
    originalVersionId: 'v-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    links: [],
    forks: [],
    deleted: false,
    ...overrides,
  }
}

/**
 * Build a valid track from the mock-data generator plus the stored-doc
 * fields that export row/feature builders read.
 * @param {object} [overrides]
 * @returns {import('@comapeo/schema').Track & import('../../src/datatype/index.js').DerivedDocFields}
 */
export function makeTrack(overrides = {}) {
  const generated = valueOf(generate('track')[0])
  return {
    ...generated,
    docId: 'track-1',
    versionId: 'v-1',
    originalVersionId: 'v-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    links: [],
    forks: [],
    deleted: false,
    ...overrides,
  }
}

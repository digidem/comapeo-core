import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BOM,
  OBS_CSV_CORE_COLUMNS,
  OBS_CSV_LAST_COLUMNS,
  TRACK_CSV_CORE_COLUMNS,
  TRACK_CSV_LAST_COLUMNS,
  csvColumns,
  csvStream,
  makeObservationCSVRow,
  makeTrackCSVRow,
  serializeCsvValue,
} from '../../src/lib/csv.js'

/**
 * @param {AsyncIterable<string>} stream
 * @returns {Promise<string>}
 */
async function collect(stream) {
  let out = ''
  for await (const chunk of stream) out += chunk
  return out
}

test('csvStream writes BOM and header first', async () => {
  const csv = await collect(csvStream([], ['a', 'b']))

  assert.equal(csv, BOM + 'a,b')
})

test('csvStream separates rows with CRLF and has no trailing line break', async () => {
  const rows = [
    { a: '1', b: 'x' },
    { a: '2', b: 'y' },
    { a: '3', b: 'z' },
  ]

  const csv = await collect(csvStream(rows, ['a', 'b']))

  assert.equal(csv, BOM + 'a,b\r\n1,x\r\n2,y\r\n3,z')
})

test('csvStream works with an async generator of rows', async () => {
  const rows = (async function* () {
    yield { a: '1', b: 'x' }
    yield { a: '2', b: 'y' }
  })()

  const csv = await collect(csvStream(rows, ['a', 'b']))

  assert.equal(csv, BOM + 'a,b\r\n1,x\r\n2,y')
})

test('csvStream emits only the header for empty rows', async () => {
  const rows = (async function* () {
    // no rows
  })()

  assert.equal(await collect(csvStream(rows, ['a'])), BOM + 'a')
})

test('csvStream quotes cells containing commas, quotes, and newlines', async () => {
  const rows = [
    {
      a: 'x,y',
      b: 'say "hi"',
      c: 'line1\nline2',
      d: 'line1\r\nline2',
      e: '',
      f: 'café ☕',
    },
  ]

  const csv = await collect(csvStream(rows, ['a', 'b', 'c', 'd', 'e', 'f']))

  assert.equal(
    csv,
    BOM +
      'a,b,c,d,e,f\r\n' +
      '"x,y","say ""hi""","line1\nline2","line1\r\nline2",,café ☕'
  )
})

test('csvStream leaves missing keys as empty cells', async () => {
  const rows = [{ a: '1' }]

  const csv = await collect(csvStream(rows, ['a', 'b']))

  assert.equal(csv, BOM + 'a,b\r\n1,')
})

test('csvStream respects the given column order', async () => {
  const rows = [{ a: '1', b: '2' }]

  const csv = await collect(csvStream(rows, ['b', 'a']))

  assert.equal(csv, BOM + 'b,a\r\n2,1')
})

test('serializeCsvValue converts raw values to string cells', () => {
  assert.equal(serializeCsvValue(null), '')
  assert.equal(serializeCsvValue(undefined), '')
  assert.equal(serializeCsvValue('text'), 'text')
  assert.equal(serializeCsvValue(42), '42')
  assert.equal(serializeCsvValue(true), 'true')
  assert.equal(serializeCsvValue(['a,b', 1]), '["a,b",1]')
})

test('csvColumns sorts the union of extra tag columns between core and last', () => {
  const columns = csvColumns(
    [{ zebra: '1' }, { apple: '2', zebra: '3' }, { 'mango tag': '4' }],
    ['core1', 'core2'],
    ['last1']
  )

  assert.deepEqual(columns, [
    'core1',
    'core2',
    'apple',
    'mango tag',
    'zebra',
    'last1',
  ])
})

test('observation rows stream to a parseable CSV document', async () => {
  const rows = [
    makeObservationCSVRow({
      docId: 'obs-1',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
      presetRef: { docId: 'cat-a', versionId: 'v-1' },
      createdBy: 'device-1',
      updatedBy: undefined,
      lat: 10.5,
      lon: 20.3,
      tags: { notes: 'a "quoted", note', extra: 1 },
    }),
    makeObservationCSVRow({
      docId: 'obs-2',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
      presetRef: undefined,
      createdBy: undefined,
      updatedBy: undefined,
      lat: 11,
      lon: 21,
      tags: {},
    }),
  ].filter((row) => row !== null)

  const csv = await collect(
    csvStream(
      rows,
      csvColumns(rows, OBS_CSV_CORE_COLUMNS, OBS_CSV_LAST_COLUMNS)
    )
  )

  const lines = csv.slice(BOM.length).split('\r\n')
  assert.equal(
    lines[0],
    'docId,createdAt,updatedAt,lat,lon,categoryId,category,authorId,author,updateAuthorId,updateAuthor,notes,extra,attachment_count,wkt'
  )
  assert.equal(lines.length, 3)
  assert.ok(lines[1].includes('"a ""quoted"", note"'))
  assert.ok(lines[1].endsWith('POINT(20.3 10.5)'))
})

test('csvColumns keeps core column order with no extra tags', () => {
  const row = makeObservationCSVRow({
    docId: 'obs-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    lat: 1,
    lon: 2,
    tags: {},
  })
  assert.ok(row)

  const columns = csvColumns([row], OBS_CSV_CORE_COLUMNS, OBS_CSV_LAST_COLUMNS)
  assert.deepEqual(columns, [...OBS_CSV_CORE_COLUMNS, ...OBS_CSV_LAST_COLUMNS])
})

test('csvColumns includes track count columns last', () => {
  const row = makeTrackCSVRow({
    docId: 'track-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    locations: [{ coords: { latitude: 1, longitude: 2 } }],
    tags: {},
  })
  assert.ok(row)

  const columns = csvColumns(
    [row],
    TRACK_CSV_CORE_COLUMNS,
    TRACK_CSV_LAST_COLUMNS
  )
  assert.deepEqual(columns, [
    ...TRACK_CSV_CORE_COLUMNS,
    'attachment_count',
    'location_count',
    'obs_count',
    'wkt',
  ])
})

test('makeObservationCSVRow flattens core columns, tags, and names', () => {
  const observation = {
    docId: 'obs-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    presetRef: { docId: 'cat-a', versionId: 'v-1' },
    createdBy: 'device-1',
    lat: 10.5,
    lon: 20.3,
    tags: { notes: 'hello', zeta: 'z', alpha: 1, categoryId: 'ignored' },
    attachments: [
      { name: 'a', hash: 'h1' },
      { name: 'b', hash: 'h2' },
    ],
  }

  const row = makeObservationCSVRow(observation, {
    categoryName: 'Water Pumps',
    authorName: 'TestDevice',
  })
  assert.ok(row)

  assert.equal(row.docId, 'obs-1')
  assert.equal(row.createdAt, '2024-01-01T00:00:00Z')
  assert.equal(row.updatedAt, '2024-01-01T00:00:00Z')
  assert.equal(row.lat, '10.5')
  assert.equal(row.lon, '20.3')
  assert.equal(row.categoryId, 'cat-a')
  assert.equal(row.category, 'Water Pumps')
  assert.equal(row.authorId, 'device-1')
  assert.equal(row.author, 'TestDevice')
  assert.equal(row.updateAuthorId, '')
  assert.equal(row.updateAuthor, '')
  assert.equal(row.notes, 'hello')
  assert.equal(row.zeta, 'z')
  assert.equal(row.alpha, '1')
  assert.equal(row.attachment_count, '2')
  assert.equal(row.wkt, 'POINT(20.3 10.5)')
})

test('makeObservationCSVRow includes altitude in wkt', () => {
  const observation = {
    docId: 'obs-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    lat: 10.5,
    lon: 20.3,
    metadata: {
      position: {
        coords: { latitude: 10.5, longitude: 20.3, altitude: 42 },
      },
    },
    tags: {},
  }

  assert.equal(makeObservationCSVRow(observation)?.wkt, 'POINT Z(20.3 10.5 42)')
})

test('makeObservationCSVRow falls back to metadata coordinates', () => {
  const observation = {
    docId: 'obs-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    metadata: { position: { coords: { latitude: 33, longitude: 44 } } },
    tags: {},
  }

  const row = makeObservationCSVRow(observation)
  assert.ok(row)
  assert.equal(row.lat, '33')
  assert.equal(row.lon, '44')
  assert.equal(row.wkt, 'POINT(44 33)')
})

test('makeObservationCSVRow returns null without coordinates', () => {
  const observation = {
    docId: 'obs-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    tags: {},
  }

  assert.equal(makeObservationCSVRow(observation), null)
})

test('makeTrackCSVRow flattens core columns, tags, and names', () => {
  const track = {
    docId: 'track-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    presetRef: { docId: 'cat-b', versionId: 'v-1' },
    createdBy: 'device-2',
    updatedBy: 'device-3',
    tags: { notes: 'walked', stops: 2 },
    locations: [
      { coords: { latitude: 10.5, longitude: 20.3 } },
      { coords: { latitude: 11, longitude: 21 } },
    ],
    observationRefs: [{ docId: 'obs-1', versionId: 'v-1' }],
  }

  const row = makeTrackCSVRow(track, {
    categoryName: 'Walking Routes',
    authorName: 'TrackDevice',
    updateAuthorName: 'Updater',
  })
  assert.ok(row)

  assert.equal(row.docId, 'track-1')
  assert.equal(row.updatedAt, '2024-01-01T00:00:00Z')
  assert.equal(row.lat, '10.5')
  assert.equal(row.lon, '20.3')
  assert.equal(row.categoryId, 'cat-b')
  assert.equal(row.category, 'Walking Routes')
  assert.equal(row.authorId, 'device-2')
  assert.equal(row.author, 'TrackDevice')
  assert.equal(row.updateAuthor, 'Updater')
  assert.equal(row.notes, 'walked')
  assert.equal(row.stops, '2')
  assert.equal(row.attachment_count, '0')
  assert.equal(row.location_count, '2')
  assert.equal(row.obs_count, '1')
  assert.equal(row.wkt, 'LINESTRING(20.3 10.5, 21 11)')
})

test('makeTrackCSVRow includes Z when all locations have altitude', () => {
  const track = {
    docId: 'track-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    tags: {},
    locations: [
      { coords: { latitude: 0, longitude: 0, altitude: 5 } },
      { coords: { latitude: 1, longitude: 1, altitude: 6 } },
    ],
    observationRefs: [],
  }

  assert.equal(makeTrackCSVRow(track)?.wkt, 'LINESTRING Z(0 0 5, 1 1 6)')
})

test('makeTrackCSVRow omits Z when some locations lack altitude', () => {
  const track = {
    docId: 'track-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    tags: {},
    locations: [
      { coords: { latitude: 0, longitude: 0, altitude: 5 } },
      { coords: { latitude: 1, longitude: 1 } },
    ],
    observationRefs: [],
  }

  assert.equal(makeTrackCSVRow(track)?.wkt, 'LINESTRING(0 0, 1 1)')
})

test('makeTrackCSVRow returns null without valid locations', () => {
  const track = {
    docId: 'track-1',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    tags: {},
    locations: [],
    observationRefs: [],
  }

  assert.equal(makeTrackCSVRow(track), null)
})

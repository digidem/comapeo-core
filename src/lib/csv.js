/**
 * Pure CSV generation helpers for data export.
 *
 * Docs are flattened into {@link CsvRow} objects (column name to string
 * cell) and serialized to a text stream with {@link csvStream}, which adds
 * the UTF-8 BOM so spreadsheet apps (Excel) and QGIS detect the encoding.
 * Line endings are CRLF (RFC 4180) and rows carry a `wkt` geometry column,
 * so QGIS can load the files as delimited text layers with geometry type WKT.
 */

/**
 * The fields the CSV row builders read from a doc. Intentionally narrower
 * than the full schema types so tests can use plain example objects.
 * @typedef {object} CsvSourceDoc
 * @property {string} docId
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {{ docId: string, versionId: string }} [presetRef]
 * @property {string} [createdBy]
 * @property {string} [updatedBy]
 * @property {Record<string, string | number | boolean | (string | number | boolean | null)[] | null>} tags
 */

/**
 * The fields {@link makeObservationCSVRow} reads from an observation.
 * @typedef {CsvSourceDoc & {
 *  lat?: number
 *  lon?: number
 *  metadata?: { position?: { coords?: { latitude?: number, longitude?: number, altitude?: number } } }
 *  attachments?: { name: string, hash: string }[]
 * }} ObservationCsvDoc
 */

/**
 * The fields {@link makeTrackCSVRow} reads from a track.
 * @typedef {CsvSourceDoc & {
 *  locations: { coords: { latitude: number, longitude: number, altitude?: number } }[]
 *  observationRefs?: { docId: string, versionId: string }[]
 * }} TrackCsvDoc
 */

/**
 * A raw (unserialized) cell value: a tag value or doc field.
 * @typedef {string | number | boolean | (string | number | boolean | null)[] | null | undefined} CsvCellValue
 */

/**
 * A row of raw cell values, as built by the row builders before
 * serialization.
 * @typedef {Record<string, CsvCellValue>} RawCsvRow
 */

/**
 * A single CSV row: column name to string cell. Values are pre-serialized
 * with {@link serializeCsvValue}; {@link csvStream} only handles quoting.
 * @typedef {Record<string, string>} CsvRow
 */

/** @type {string} UTF-8 byte order mark, so spreadsheet apps detect the encoding */
export const BOM = '\uFEFF'

/**
 * Serialize a raw cell value to its string form: `null`/`undefined` become
 * empty cells, arrays (and other objects) become JSON, everything else is
 * stringified.
 * @param {CsvCellValue} value
 * @returns {string}
 */
export function serializeCsvValue(value) {
  if (value === null || value === undefined) return ''
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/**
 * Convert a row of raw values into a {@link CsvRow} of string cells.
 * @param {RawCsvRow} raw
 * @returns {CsvRow}
 */
function toCsvRow(raw) {
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, serializeCsvValue(value)])
  )
}

/**
 * Columns that always appear first, in this order. All other (tag) columns
 * are inserted between the core and last columns, sorted alphabetically.
 * @type {string[]}
 */
export const OBS_CSV_CORE_COLUMNS = [
  'docId',
  'createdAt',
  'updatedAt',
  'lat',
  'lon',
  'categoryId',
  'category',
  'authorId',
  'author',
  'updateAuthorId',
  'updateAuthor',
  'notes',
]

/** @type {string[]} */
export const OBS_CSV_LAST_COLUMNS = ['attachment_count', 'wkt']

/** @type {string[]} */
export const TRACK_CSV_CORE_COLUMNS = [
  'docId',
  'createdAt',
  'updatedAt',
  'lat',
  'lon',
  'categoryId',
  'category',
  'authorId',
  'author',
  'updateAuthorId',
  'updateAuthor',
  'notes',
]

/** @type {string[]} */
export const TRACK_CSV_LAST_COLUMNS = [
  'attachment_count',
  'location_count',
  'obs_count',
  'wkt',
]

/**
 * Get the point coordinates of an observation. Prefers the top-level
 * `lat`/`lon` fields and falls back to the GPS metadata. Shared with the
 * GeoJSON export, which must never show a point the CSV misses.
 * @param {ObservationCsvDoc} observation
 * @returns {{ lat: number, lon: number, altitude?: number } | null}
 */
export function getObservationCoordinates(observation) {
  const { lat, lon } = observation
  const metadataCoords = observation.metadata?.position?.coords
  const altitude = metadataCoords?.altitude

  if (typeof lat === 'number' && typeof lon === 'number') {
    return {
      lat,
      lon,
      ...(typeof altitude === 'number' && { altitude }),
    }
  }

  if (
    typeof metadataCoords?.latitude === 'number' &&
    typeof metadataCoords?.longitude === 'number'
  ) {
    return {
      lat: metadataCoords.latitude,
      lon: metadataCoords.longitude,
      ...(typeof altitude === 'number' && { altitude }),
    }
  }

  return null
}

/**
 * @param {{ lat: number, lon: number, altitude?: number }} coordinates
 * @returns {string} WKT point, with Z when an altitude is available
 */
function makePointWKT(coordinates) {
  const { lat, lon, altitude } = coordinates
  return typeof altitude === 'number'
    ? `POINT Z(${lon} ${lat} ${altitude})`
    : `POINT(${lon} ${lat})`
}

/**
 * Identity fields shared by every exported row, unprefixed. GeoJSON features
 * add a `$` prefix, CSV rows use these names as-is.
 * @param {CsvSourceDoc} doc
 * @returns {{ docId: string, createdAt: string, updatedAt: string, categoryId?: string, authorId?: string, updateAuthorId?: string }}
 */
export function makeBaseDocFields(doc) {
  return {
    docId: doc.docId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    categoryId: doc.presetRef?.docId,
    authorId: doc.createdBy,
    updateAuthorId: doc.updatedBy,
  }
}

/**
 * Resolved (human-readable) name fields shared by every exported row.
 * @param {object} opts
 * @param {string} [opts.categoryName] Resolved preset (category) name
 * @param {string} [opts.authorName] Resolved creator device name
 * @param {string} [opts.updateAuthorName] Resolved last-updater device name
 * @returns {{ category?: string, author?: string, updateAuthor?: string }}
 */
export function makeDerivedNameFields({
  categoryName,
  authorName,
  updateAuthorName,
}) {
  return {
    category: categoryName,
    author: authorName,
    updateAuthor: updateAuthorName,
  }
}

/**
 * Flatten an observation into a CSV row.
 * @param {ObservationCsvDoc} observation
 * @param {object} [opts]
 * @param {string} [opts.categoryName] Resolved preset (category) name
 * @param {string} [opts.authorName] Resolved creator device name
 * @param {string} [opts.updateAuthorName] Resolved last-updater device name
 * @returns {CsvRow | null} `null` if the observation has no valid point coordinates
 */
export function makeObservationCSVRow(observation, opts = {}) {
  const coordinates = getObservationCoordinates(observation)
  if (coordinates === null) return null

  /** @type {RawCsvRow} */
  const raw = {
    ...makeBaseDocFields(observation),
    lat: coordinates.lat,
    lon: coordinates.lon,
    ...makeDerivedNameFields(opts),
    notes: observation.tags.notes,
  }

  for (const [key, value] of Object.entries(observation.tags)) {
    if (key === 'categoryId' || key === 'notes') continue
    raw[key] = value
  }

  raw.attachment_count = observation.attachments?.length ?? 0
  raw.wkt = makePointWKT(coordinates)
  return toCsvRow(raw)
}

/**
 * Flatten a track into a CSV row. `lat`/`lon` are the first location's
 * coordinates, the full line is available in the `wkt` column.
 * @param {TrackCsvDoc} track
 * @param {object} [opts]
 * @param {string} [opts.categoryName] Resolved preset (category) name
 * @param {string} [opts.authorName] Resolved creator device name
 * @param {string} [opts.updateAuthorName] Resolved last-updater device name
 * @returns {CsvRow | null} `null` if the track has no valid locations
 */
export function makeTrackCSVRow(track, opts = {}) {
  const locations = track.locations.filter(
    ({ coords }) =>
      typeof coords.latitude === 'number' &&
      typeof coords.longitude === 'number'
  )
  if (locations.length === 0) return null

  const allHaveAltitude = locations.every(
    ({ coords }) => typeof coords.altitude === 'number'
  )
  const points = locations
    .map(({ coords }) =>
      allHaveAltitude && typeof coords.altitude === 'number'
        ? `${coords.longitude} ${coords.latitude} ${coords.altitude}`
        : `${coords.longitude} ${coords.latitude}`
    )
    .join(', ')

  /** @type {RawCsvRow} */
  const raw = {
    ...makeBaseDocFields(track),
    lat: locations[0].coords.latitude,
    lon: locations[0].coords.longitude,
    ...makeDerivedNameFields(opts),
    notes: track.tags.notes,
  }

  for (const [key, value] of Object.entries(track.tags)) {
    if (key === 'categoryId' || key === 'notes') continue
    raw[key] = value
  }

  // Tracks do not have attachments in the schema
  raw.attachment_count = 0
  raw.location_count = locations.length
  raw.obs_count = track.observationRefs?.length ?? 0
  raw.wkt = `LINESTRING${allHaveAltitude ? ' Z' : ''}(${points})`
  return toCsvRow(raw)
}

/**
 * Combine the core columns, the sorted union of all other (tag) columns
 * found in the rows, and the last columns.
 * @param {CsvRow[]} rows
 * @param {string[]} coreColumns
 * @param {string[]} lastColumns
 * @returns {string[]}
 */
export function csvColumns(rows, coreColumns, lastColumns) {
  const fixed = new Set([...coreColumns, ...lastColumns])
  /** @type {Set<string>} */
  const extras = new Set()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!fixed.has(key)) extras.add(key)
    }
  }
  const sortedExtras = [...extras].sort((a, b) => a.localeCompare(b))
  return [...coreColumns, ...sortedExtras, ...lastColumns]
}

/**
 * Serialize rows to a stream of CSV text: a UTF-8 BOM and the header row
 * first, then one row per input, separated by CRLF. The stream does not end
 * with a trailing line break.
 * @param {Iterable<CsvRow> | AsyncIterable<CsvRow>} rows
 * @param {string[]} columns
 * @returns {AsyncIterable<string>}
 */
export async function* csvStream(rows, columns) {
  yield BOM + columns.map(escapeCsvCell).join(',')
  for await (const row of rows) {
    const line = columns.map((column) => escapeCsvCell(row[column])).join(',')
    yield `\r\n${line}`
  }
}

/**
 * Escape a single CSV cell. Quotes the cell when it contains a quote,
 * comma, or line break, doubling inner quotes.
 * @param {string | null | undefined} value
 * @returns {string}
 */
function escapeCsvCell(value) {
  if (value === null || value === undefined) return ''
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`
  }
  return value
}

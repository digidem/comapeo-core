import path from 'path'
import fs from 'node:fs'
import * as b4a from 'b4a'
import ZipArchive from 'zip-stream-promise'
import mime from 'mime/lite'
// @ts-expect-error
import { Readable, pipelinePromise } from 'streamx'

import { buildBlobId } from './utils.js'
import { CSVExportError, GeoJSONExportError, ZipExportError } from './errors.js'
import { Logger } from './logger.js'
import {
  OBS_CSV_CORE_COLUMNS,
  OBS_CSV_LAST_COLUMNS,
  TRACK_CSV_CORE_COLUMNS,
  TRACK_CSV_LAST_COLUMNS,
  csvColumns,
  csvStream,
  getObservationCoordinates,
  makeBaseDocFields,
  makeDerivedNameFields,
  makeObservationCSVRow,
  makeTrackCSVRow,
} from './lib/csv.js'
import ensureError from 'ensure-error'

/** @import { Observation, Track } from '@comapeo/schema' */
/** @import { Attachment, BlobId, DeviceInfoDataType, ObservationDataType, PresetDataType, TrackDataType } from './types.js' */
/** @import {Feature, Point, LineString} from 'geojson'*/

/** @import {DerivedDocFields} from './datatype/index.js' */

/** @typedef {Map<string, Attachment>} SeenAttachments */

/**
 * @typedef {object} BlobRef
 * @prop {string|undefined} mimeType
 * @prop {BlobId} blobId
 */

/** @typedef {object} ExportOptions
 * @prop {boolean} [observations] Whether observations should be exported
 * @prop {boolean} [tracks] Whether tracks should be exported
 * @prop {string} [lang] Language tag for localized export
 */

/** @typedef {ExportOptions & { attachments?: boolean }} ExportWithAttachmentsOptions */

/**
 * @typedef {object} DataExporterDependencies
 * @prop {ObservationDataType} observations DataType for observations
 * @prop {TrackDataType} tracks DataType for tracks
 * @prop {PresetDataType} presets DataType for presets (categories)
 * @prop {DeviceInfoDataType} deviceInfo DataType for device info (author names)
 * @prop {() => Promise<string | undefined>} getProjectName Async function to get the project name
 * @prop {import('./blob-store/index.js').BlobStore} blobStore BlobStore instance for attachment access
 * @prop {Logger} logger Logger instance
 */

/**
 * @typedef {object} FeatureKnownFields
 * @prop {string} $id
 * @prop {string} $createdAt
 * @prop {string} $updatedAt
 * @prop {string} [$categoryId]
 * @prop {string} [$category]
 * @prop {string} [$authorId]
 * @prop {string} [$author]
 * @prop {string} [$updateAuthorId]
 * @prop {string} [$updateAuthor]
 */

/**
 * @typedef {Record<string, string | null> & FeatureKnownFields} FeatureProperties
 */

/** @typedef {Feature<Point | null> & {properties: FeatureProperties, $comapeo: Observation}} ObservationFeature */
/** @typedef {Feature<LineString> & {properties: FeatureProperties & {$observations?: string}, $comapeo: Track}} TrackFeature */

/** @type {import('./types.js').BlobId['variant'][]} */
const VARIANT_EXPORT_ORDER = ['original', 'preview', 'thumbnail']

export class DataExporter {
  /** @type {ObservationDataType} */
  #observations
  /** @type {TrackDataType} */
  #tracks
  /** @type {PresetDataType} */
  #presets
  /** @type {DeviceInfoDataType} */
  #deviceInfo
  /** @type {() => Promise<string | undefined>} */
  #getProjectName
  /** @type {import('./blob-store/index.js').BlobStore} */
  #blobStore
  /** @type {Logger} */
  #l

  /**
   * Resolve a preset (category) name from its docId.
   * @param {string} presetDocId
   * @returns {Promise<string | undefined>} The preset name, or undefined if not found.
   */
  async #getPresetName(presetDocId) {
    try {
      const preset = await this.#presets.getByDocId(presetDocId)
      return preset.name || undefined
    } catch {
      return undefined
    }
  }

  /**
   * Resolve a device name from a device ID.
   * @param {string} deviceId
   * @returns {Promise<string | undefined>} The device name, or undefined if not found.
   */
  async #getDeviceName(deviceId) {
    try {
      const deviceInfo = await this.#deviceInfo.getByDocId(deviceId)
      return deviceInfo.name || undefined
    } catch {
      return undefined
    }
  }

  /**
   * Resolve the human-readable name fields for a doc: the preset (category)
   * name and the creator/updater device names.
   * @param {{ presetRef?: { docId: string }, createdBy?: string, updatedBy?: string }} doc
   * @returns {Promise<{ categoryName?: string, authorName?: string, updateAuthorName?: string }>}
   */
  async #resolveDocNames({ presetRef, createdBy, updatedBy }) {
    return {
      categoryName: presetRef
        ? await this.#getPresetName(presetRef.docId)
        : undefined,
      authorName: createdBy ? await this.#getDeviceName(createdBy) : undefined,
      updateAuthorName: updatedBy
        ? await this.#getDeviceName(updatedBy)
        : undefined,
    }
  }

  /**
   * @param {DataExporterDependencies} deps
   */
  constructor({
    observations,
    tracks,
    presets,
    deviceInfo,
    getProjectName,
    blobStore,
    logger,
  }) {
    this.#observations = observations
    this.#tracks = tracks
    this.#presets = presets
    this.#deviceInfo = deviceInfo
    this.#getProjectName = getProjectName
    this.#blobStore = blobStore
    this.#l = Logger.create('dataExporter', logger)
  }

  /**
   * @param {Iterable<Observation & DerivedDocFields>} observations
   * @param {Object} options
   * @param {Set<string>} [options.seenObservations]
   * @param {SeenAttachments} [options.seenAttachments]
   * @returns {AsyncIterable<Buffer | Uint8Array>}
   */
  async *#exportObservations(
    observations,
    { seenObservations = new Set(), seenAttachments = new Map() }
  ) {
    let first = true
    for (const observation of observations) {
      const { docId } = observation
      if (seenObservations.has(docId)) continue
      seenObservations.add(docId)
      for (const attachment of observation.attachments) {
        const { hash } = attachment
        if (!seenAttachments.has(hash)) {
          seenAttachments.set(hash, attachment)
        }
      }
      const attachmentNames = await Promise.all(
        observation.attachments.map(async (attachment) => {
          const ref = await this.#tryGetAttachmentBlob(attachment)
          if (!ref) return null
          return getAttachmentFileName(attachment, ref.blobId, ref.mimeType)
        })
      )

      const feature = makeObservationFeature(observation, {
        attachmentNames,
        ...(await this.#resolveDocNames(observation)),
      })
      const comma = first ? '' : ','
      first = false
      yield b4a.from(`${comma}\n      ` + JSON.stringify(feature))
    }
  }

  /**
   * @param {Iterable<Track & DerivedDocFields>} tracks
   * @param {Object} options
   * @param {Set<string>} [options.seenObservations]
   * @param {SeenAttachments} [options.seenAttachments]
   * @param {string} [options.lang]
   * @returns {AsyncIterable<Buffer | Uint8Array>}
   */
  async *#exportTracks(
    tracks,
    { lang, seenObservations = new Set(), seenAttachments = new Map() } = {}
  ) {
    let first = true
    for (const track of tracks) {
      const { observationRefs } = track

      const observations = await Promise.all(
        observationRefs.map(({ docId }) =>
          this.#observations.getByDocId(docId, { lang })
        )
      )

      const feature = makeTrackFeature(
        track,
        await this.#resolveDocNames(track)
      )
      const comma = first ? '' : ','
      first = false
      yield b4a.from(`${comma}\n      ` + JSON.stringify(feature) + '\n')

      let firstObs = true
      for await (const chunk of this.#exportObservations(observations, {
        seenObservations,
        seenAttachments,
      })) {
        if (firstObs) {
          yield b4a.from(',')
          firstObs = false
        }
        yield chunk
      }
    }
  }

  /**
   * @param {Object} [options]
   * @param {boolean} [options.observations]
   * @param {boolean} [options.tracks]
   * @param {SeenAttachments} [options.seenAttachments]
   * @param {string} [options.lang]
   * @returns {AsyncIterable<Buffer | Uint8Array>}
   */
  async *#exportGeoJSONIterator({
    observations = true,
    tracks = true,
    lang,
    seenAttachments = new Map(),
  } = {}) {
    yield b4a.from(`{"type": "FeatureCollection","features": [
`)

    const seenObservations = new Set()

    let hadTracks = false
    if (tracks) {
      const rows = await this.#tracks.getMany({ lang })
      for await (const chunk of this.#exportTracks(rows, {
        lang,
        seenObservations,
        seenAttachments,
      })) {
        hadTracks = true
        yield chunk
      }
    }

    if (observations) {
      if (hadTracks) yield b4a.from(',')
      const rows = await this.#observations.getMany({ lang })
      yield* this.#exportObservations(rows, {
        seenObservations,
        seenAttachments,
      })
    }

    yield b4a.from(`]}`)
  }

  /**
   * @param {Object} [options]
   * @param {boolean} [options.observations]
   * @param {boolean} [options.tracks]
   * @param {SeenAttachments} [options.seenAttachments]
   * @param {string} [options.lang]
   * @returns {Readable<Buffer | Uint8Array>}
   */
  #exportGeoJSONStream({
    observations = true,
    tracks = true,
    lang,
    seenAttachments = new Map(),
  } = {}) {
    return Readable.from(
      this.#exportGeoJSONIterator({
        observations,
        tracks,
        lang,
        seenAttachments,
      })
    )
  }

  /**
   * @param {string} type
   * @returns {Promise<string>}
   */
  async #exportPrefix(type = '') {
    const name = await this.#getProjectName()
    const date = new Date()
    const yyyy = date.getFullYear()
    const mm = `${date.getMonth() + 1}`.padStart(2, '0')
    const dd = `${date.getDate()}`.padStart(2, '0')
    return `CoMapeo_${name}_${type}_${yyyy}_${mm}_${dd}`
  }

  /**
   * @param {string} ext
   * @param {boolean} observations
   * @param {boolean} tracks
   * @returns {Promise<string>}
   */
  async #exportFileName(ext, observations, tracks) {
    let exportType = ''
    if (observations) exportType += 'Obsvns'
    if (tracks) {
      if (observations) exportType += '_'
      exportType += 'Tracks'
    }
    return (await this.#exportPrefix(exportType)) + ext
  }

  /**
   * Export observations and/or tracks as a GeoJSON file.
   * @param {string} exportFolder
   * @param {ExportOptions} [options]
   * @returns {Promise<string>} Full path of the exported file
   */
  async exportGeoJSONFile(
    exportFolder,
    { observations = true, tracks = true, lang } = {}
  ) {
    const fileName = await this.#exportFileName(
      '.geojson',
      observations,
      tracks
    )
    const filePath = path.join(exportFolder, fileName)
    const source = this.#exportGeoJSONStream({ observations, tracks, lang })
    const sink = fs.createWriteStream(filePath)

    try {
      await pipelinePromise(source, sink)
      return filePath
    } catch (e) {
      throw new GeoJSONExportError({ cause: e })
    }
  }

  /**
   * @param {Attachment} attachment
   * @returns {Promise<null | BlobRef>}
   */
  async #tryGetAttachmentBlob(attachment) {
    for (const variant of VARIANT_EXPORT_ORDER) {
      try {
        const blobId = buildBlobId(attachment, variant)
        const entry = await this.#blobStore.entry(blobId)
        if (!entry) continue
        const metadata = entry.value.metadata
        if (!metadata || typeof metadata !== 'object') continue
        let mimeType = undefined
        if ('mimeType' in metadata) {
          if (typeof metadata.mimeType === 'string') {
            mimeType = metadata.mimeType
          } else {
            this.#l.log('Invalid type for mimeType in blob', blobId, entry)
            continue
          }
        }
        const hasDownloaded = await this.#blobStore.hasDownloadedBlobEntry(
          blobId.driveId,
          entry
        )
        if (!hasDownloaded) continue
        return { blobId, mimeType }
      } catch (e) {
        this.#l.log(
          'Error loading blob id for attachment',
          attachment,
          variant,
          ensureError(e).message
        )
        continue
      }
    }
    return null
  }

  /**
   * @param {ZipArchive} archive
   * @param {ExportWithAttachmentsOptions} [options]
   * @returns {Promise<void>}
   */
  async #exportToArchive(
    archive,
    { observations = true, tracks = true, attachments = true, lang } = {}
  ) {
    const geoJSONFileName = await this.#exportFileName(
      '.geojson',
      observations,
      tracks
    )
    const seenAttachments = new Map()
    const geoJSONStream = this.#exportGeoJSONStream({
      observations,
      tracks,
      lang,
      seenAttachments,
    })

    // @ts-expect-error
    await archive.entry(geoJSONStream, { name: geoJSONFileName })

    const missingAttachments = []
    if (attachments) {
      const mediaFolder = (await this.#exportPrefix('Media')) + '/'
      for (const attachment of seenAttachments.values()) {
        const ref = await this.#tryGetAttachmentBlob(attachment)
        if (ref === null) {
          missingAttachments.push(attachment)
          continue
        }

        const { blobId, mimeType } = ref

        if (mimeType && !mime.getExtension(mimeType)) {
          this.#l.log('Got unknown mime type in attachment blob', attachment)
        }

        const stream = this.#blobStore.createReadStream(blobId)
        const name = path.posix.join(
          mediaFolder,
          getAttachmentFileName(attachment, blobId, mimeType)
        )
        // @ts-expect-error
        await archive.entry(stream, { name })
      }

      if (missingAttachments.length) {
        this.#l.log('Found missing attachments during export')
        const missingContent = missingAttachments
          .map((a) => JSON.stringify(a))
          .join('\n')

        await archive.entry(missingContent, {
          name: mediaFolder + 'missing.ndjson',
        })
      }
    }
    archive.finalize()
  }

  /**
   * @param {ExportWithAttachmentsOptions} [options]
   * @returns {Readable<Buffer | Uint8Array>}
   */
  #exportZipStream({
    observations = true,
    tracks = true,
    attachments = true,
    lang,
  } = {}) {
    const archive = new ZipArchive()

    this.#exportToArchive(archive, {
      observations,
      tracks,
      attachments,
      lang,
    }).catch((e) => archive.emit('error', ensureError(e)))

    // @ts-expect-error
    return archive
  }

  /**
   * Export observations, tracks, and/or attachments as a zip file.
   * @param {string} exportFolder
   * @param {ExportWithAttachmentsOptions} [options]
   * @returns {Promise<string>} Full path of the exported file
   */
  async exportZipFile(
    exportFolder,
    { observations = true, tracks = true, attachments = true, lang } = {}
  ) {
    const fileName = await this.#exportFileName('.zip', observations, tracks)
    const filePath = path.join(exportFolder, fileName)
    const source = this.#exportZipStream({
      observations,
      tracks,
      attachments,
      lang,
    })
    const sink = fs.createWriteStream(filePath)
    try {
      await pipelinePromise(source, sink)
      return filePath
    } catch (e) {
      throw new ZipExportError({ cause: e })
    }
  }

  /**
   * Export observations and/or tracks as QGIS-compatible CSV files. One file
   * is written per selected type. Files use CRLF line endings, a UTF-8 BOM and
   * a `wkt` geometry column, so QGIS can load them as delimited text layers
   * with geometry type WKT.
   * @param {string} exportFolder Path to save the files. The file names are auto-generated
   * @param {ExportOptions} [options]
   * @returns {Promise<string[]>} Full paths of the exported files
   */
  async exportCSVFile(
    exportFolder,
    { observations = true, tracks = true, lang } = {}
  ) {
    /** @type {string[]} */
    const filePaths = []

    if (observations) {
      filePaths.push(
        await this.#exportCsvTable(exportFolder, {
          prefix: 'Obsvns',
          docs: await this.#observations.getMany({ lang }),
          makeRow: makeObservationCSVRow,
          coreColumns: OBS_CSV_CORE_COLUMNS,
          lastColumns: OBS_CSV_LAST_COLUMNS,
          skippedLabel: 'observations without valid point coordinates',
        })
      )
    }

    if (tracks) {
      filePaths.push(
        await this.#exportCsvTable(exportFolder, {
          prefix: 'Tracks',
          docs: await this.#tracks.getMany({ lang }),
          makeRow: makeTrackCSVRow,
          coreColumns: TRACK_CSV_CORE_COLUMNS,
          lastColumns: TRACK_CSV_LAST_COLUMNS,
          skippedLabel: 'tracks without valid locations',
        })
      )
    }

    return filePaths
  }

  /**
   * Build CSV rows from docs, logging how many were skipped, and write a
   * single CSV file for them.
   * @template TDoc
   * @param {string} exportFolder
   * @param {object} options
   * @param {string} options.prefix The export type part of the file name
   * @param {(TDoc & { presetRef?: { docId: string }, createdBy?: string, updatedBy?: string })[]} options.docs The docs to export
   * @param {(doc: TDoc, names: {categoryName?: string, authorName?: string, updateAuthorName?: string}) => import('./lib/csv.js').CsvRow | null} options.makeRow Build a row from a doc and resolved names
   * @param {string[]} options.coreColumns
   * @param {string[]} options.lastColumns
   * @param {string} options.skippedLabel What to call skipped docs in log messages
   * @returns {Promise<string>} Full path of the written file
   */
  async #exportCsvTable(
    exportFolder,
    { prefix, docs, makeRow, coreColumns, lastColumns, skippedLabel }
  ) {
    /** @type {import('./lib/csv.js').CsvRow[]} */
    const rows = []
    let skipped = 0
    for (const doc of docs) {
      const row = makeRow(doc, await this.#resolveDocNames(doc))
      if (row === null) {
        skipped += 1
        continue
      }
      rows.push(row)
    }
    if (skipped) {
      this.#l.log(`Skipped ${skipped} ${skippedLabel} during CSV export`)
    }
    const base = await this.#exportPrefix(prefix)
    return this.#writeCsvFile(
      exportFolder,
      base + '.csv',
      rows,
      coreColumns,
      lastColumns
    )
  }

  /**
   * @param {string} exportFolder
   * @param {string} fileName
   * @param {import('./lib/csv.js').CsvRow[]} rows
   * @param {string[]} coreColumns
   * @param {string[]} lastColumns
   * @returns {Promise<string>} Full path of the written file
   */
  async #writeCsvFile(exportFolder, fileName, rows, coreColumns, lastColumns) {
    const columns = csvColumns(rows, coreColumns, lastColumns)
    const filePath = path.join(exportFolder, fileName)
    const source = Readable.from(csvStream(rows, columns))
    const sink = fs.createWriteStream(filePath)
    try {
      await pipelinePromise(source, sink)
      return filePath
    } catch (e) {
      throw new CSVExportError({ cause: e })
    }
  }
}

/**
 * @param {{name: string}} attachment
 * @param {{variant: string}} blobId
 * @param {string | undefined} mimeType
 * @returns {string}
 */
export function getAttachmentFileName(attachment, blobId, mimeType) {
  let extension = ''
  if (mimeType) {
    const ext = mime.getExtension(mimeType)
    if (ext) extension = `.${ext}`
  }
  return `${attachment.name}_${blobId.variant}${extension}`
}

/**
 * @param {Observation & DerivedDocFields} observation
 * @param {object} [opts]
 * @param {(string | null)[]} [opts.attachmentNames]
 * @param {string} [opts.categoryName]
 * @param {string} [opts.authorName]
 * @param {string} [opts.updateAuthorName]
 * @return {ObservationFeature}
 */
export function makeObservationFeature(
  observation,
  { attachmentNames, authorName, categoryName, updateAuthorName } = {}
) {
  const coordinates = getObservationCoordinates(observation)

  /** @type {[number, number] | [number, number, number] | null} */
  const geometryCoordinates = coordinates
    ? typeof coordinates.altitude === 'number'
      ? [coordinates.lon, coordinates.lat, coordinates.altitude]
      : [coordinates.lon, coordinates.lat]
    : null

  const properties = extractFeatureProperties(observation)

  if (attachmentNames) {
    attachmentNames.forEach((name, i) => {
      properties[`attachment_${i + 1}`] = name ?? null
    })
  }

  const names = makeDerivedNameFields({
    categoryName,
    authorName,
    updateAuthorName,
  })
  if (names.category) {
    properties.$category = names.category
  }

  if (names.author) {
    properties.$author = names.author
  }

  if (names.updateAuthor) {
    properties.$updateAuthor = names.updateAuthor
  }

  /** @type {ObservationFeature} */
  const feature = {
    type: 'Feature',
    properties,
    $comapeo: observation,
    geometry: geometryCoordinates
      ? { type: 'Point', coordinates: geometryCoordinates }
      : null,
  }

  return feature
}

/**
 * @param {Track & DerivedDocFields} track
 * @param {object} [opts]
 * @param {string} [opts.categoryName]
 * @param {string} [opts.authorName]
 * @param {string} [opts.updateAuthorName]
 * @returns {TrackFeature}
 */
export function makeTrackFeature(
  track,
  { authorName, categoryName, updateAuthorName } = {}
) {
  /** @type {([number, number] | [number, number, number])[]} */
  const coordinates = track.locations.map(
    ({ coords: { longitude, latitude, altitude } }) =>
      typeof altitude === 'number'
        ? [longitude, latitude, altitude]
        : [longitude, latitude]
  )

  /** @type {FeatureProperties} */
  const properties = extractFeatureProperties(track)

  if (track.observationRefs) {
    properties.$observations = track.observationRefs
      .map(({ docId }) => docId)
      .join(',')
  }

  const names = makeDerivedNameFields({
    categoryName,
    authorName,
    updateAuthorName,
  })
  if (names.category) {
    properties.$category = names.category
  }

  if (names.author) {
    properties.$author = names.author
  }

  if (names.updateAuthor) {
    properties.$updateAuthor = names.updateAuthor
  }

  return {
    type: 'Feature',
    $comapeo: track,
    properties,
    geometry: { type: 'LineString', coordinates },
  }
}

/**
 * @param {(Track|Observation)  & DerivedDocFields} doc
 * @returns {FeatureProperties}
 */
function extractFeatureProperties(doc) {
  const base = makeBaseDocFields(doc)

  /** @type {FeatureProperties} */
  const properties = {
    $id: base.docId,
    $createdAt: base.createdAt,
    $updatedAt: base.updatedAt,
  }

  if (base.categoryId) {
    properties.$categoryId = base.categoryId
  }

  if (base.authorId) {
    properties.$authorId = base.authorId
  }

  if (base.updateAuthorId) {
    properties.$updateAuthorId = base.updateAuthorId
  }

  for (const [key, value] of Object.entries(doc.tags)) {
    if (value === null) continue
    properties[key] = value.toString()
  }

  return properties
}

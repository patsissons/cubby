import { CubbyError, toCubbyError } from '#core'
import { createUploader } from './uploads.js'

/** Minimal extension to mime map for string writes. */
const MIME = {
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  csv: 'text/csv',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
}

/**
 * Normalize a storage path: strip leading slashes and ./, collapse
 * duplicate slashes, reject traversal and backslashes.
 * @param {string} path
 * @returns {string}
 */
export function normalizePath(path) {
  if (typeof path !== 'string' || !path.trim()) {
    throw new CubbyError('bad_path', 'path required')
  }
  const clean = path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^(\.\/|\/)+/, '')
  if (!clean || clean.endsWith('/')) {
    throw new CubbyError('bad_path', `"${path}" does not name a file`)
  }
  if (clean.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new CubbyError('bad_path', `"${path}" contains traversal segments`)
  }
  return clean
}

/**
 * File storage facade over the shared root-level files collection.
 * Paths are always relative to the current app. Cross-app reads pass
 * { app: 'otherapp' } in options (every read method accepts it).
 *
 * @param {{app: string, baseUrl: string}} state
 * @param {import('pocketbase').default} pb
 * @param {object} [deps] test seams for the uploader (fetch, sleep, now)
 */
export function createFs(state, pb, deps) {
  const files = () => pb.collection('files')
  const uploader = createUploader(state, pb, deps)

  /** @param {{app?: string}} [opts] */
  function appOf(opts) {
    return opts?.app ? String(opts.app) : state.app
  }

  /**
   * @param {string} app
   * @param {string} path normalized path
   * @returns {Promise<object | null>} files record or null
   */
  async function find(app, path) {
    try {
      // requestKey: null disables the SDK's auto-cancellation, which would
      // otherwise abort one of two concurrent fs calls (e.g. two pasted
      // images uploading at once) because they share a collection+method.
      return await files().getFirstListItem(
        pb.filter('app = {:app} && path = {:path}', { app, path }),
        { requestKey: null }
      )
    } catch (err) {
      if (err && err.status === 404) return null
      throw toCubbyError(err)
    }
  }

  async function findOrThrow(app, path) {
    const record = await find(app, path)
    if (!record) throw new CubbyError('not_found', `${app}/${path} does not exist`)
    return record
  }

  /** @param {object} record @returns {string} direct PB file URL */
  function fileUrl(record) {
    return pb.files.getURL(record, record.file)
  }

  async function fetchFile(record) {
    const res = await fetch(fileUrl(record))
    if (!res.ok) throw new CubbyError('not_found', `file fetch failed with ${res.status}`, { status: res.status })
    return res
  }

  return {
    /**
     * Create or replace the file at path (upsert on (app, path)).
     * Pass { resumable: true } to send it in chunks (see upload): slower on a
     * good connection, but a dropped one costs a chunk, not the file.
     * @param {string} path
     * @param {string | Blob | File} content
     * @param {{resumable?: boolean, onProgress?: (p: {sent: number, total: number}) => void, signal?: AbortSignal}} [opts]
     * @returns {Promise<{path: string, size: number, updated: string, url: string}>}
     */
    async write(path, content, opts = {}) {
      const app = state.app
      const clean = normalizePath(path)
      const name = clean.split('/').pop()
      let blob
      if (typeof content === 'string') {
        const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : ''
        blob = new Blob([content], { type: MIME[ext] || 'text/plain' })
      } else {
        blob = content
      }
      const file = new File([blob], name, { type: blob.type || 'application/octet-stream' })

      if (opts.resumable) {
        await uploader({ app, path: clean }, file, { name, onProgress: opts.onProgress, signal: opts.signal })
        const record = await findOrThrow(app, clean)
        return { path: clean, size: file.size, updated: record.updated, url: fileUrl(record) }
      }

      try {
        const existing = await find(app, clean)
        const record = existing
          ? await files().update(existing.id, { file, size: file.size }, { requestKey: null })
          : await files().create({ app, path: clean, file, size: file.size }, { requestKey: null })
        // url comes for free here (the record is in hand) and saves the
        // caller a fs.url() round trip — pasted-image flows use it.
        return { path: clean, size: file.size, updated: record.updated, url: fileUrl(record) }
      } catch (err) {
        throw toCubbyError(err)
      }
    },

    /**
     * Send a file into a file field of an existing record, in chunks, so a
     * slow or dropping connection cannot lose the whole upload. Works for any
     * collection whose update rule lets the signed-in user change the record
     * (an app's own collection, not only cubby.fs paths); the field's size
     * and MIME limits still apply. A single-file field is replaced, a
     * multi-file field gets the file appended.
     *
     * Each chunk is retried on its own (5 times by default, with a growing
     * wait). If the connection gives out anyway this throws
     * `upload_interrupted` (with .sent and .total); calling upload again
     * with the same bytes and target carries on from the chunks the server
     * already has, for up to 24 hours and across reloads. Fetch the record
     * afterwards to see the stored file name.
     *
     * @param {{collection: string, id: string, field: string}} target
     * @param {Blob | File} content
     * @param {{name?: string, chunkSize?: number, retries?: number, signal?: AbortSignal,
     *   onProgress?: (p: {sent: number, total: number}) => void}} [opts]
     *   name defaults to the File's; chunkSize defaults to 256 KiB (more for big files)
     * @returns {Promise<{collection: string, id: string, field: string, file: string, size: number}>}
     */
    async upload(target, content, opts = {}) {
      const collection = String(target?.collection || '')
      const id = String(target?.id || '')
      const field = String(target?.field || '')
      if (!collection || !id || !field) {
        throw new CubbyError('bad_request', 'upload target needs { collection, id, field }')
      }
      return uploader({ collection, id, field }, content, opts)
    },

    /**
     * Read a file as a utf-8 string.
     * @param {string} path
     * @param {{app?: string}} [opts] cross-app read: { app: 'otherapp' }
     * @returns {Promise<string>}
     */
    async read(path, opts) {
      const record = await findOrThrow(appOf(opts), normalizePath(path))
      return (await fetchFile(record)).text()
    },

    /**
     * Read a file as a Blob.
     * @param {string} path
     * @param {{app?: string}} [opts]
     * @returns {Promise<Blob>}
     */
    async readBlob(path, opts) {
      const record = await findOrThrow(appOf(opts), normalizePath(path))
      return (await fetchFile(record)).blob()
    },

    /**
     * Direct PB file URL (usable in img src etc).
     * @param {string} path
     * @param {{app?: string}} [opts]
     * @returns {Promise<string>}
     */
    async url(path, opts) {
      const record = await findOrThrow(appOf(opts), normalizePath(path))
      return fileUrl(record)
    },

    /**
     * List files under a prefix.
     * @param {string} [prefix] e.g. 'notes/' (empty lists everything)
     * @param {{app?: string}} [opts]
     * @returns {Promise<Array<{path: string, size: number, updated: string}>>}
     */
    async list(prefix = '', opts) {
      const app = appOf(opts)
      let filter = pb.filter('app = {:app}', { app })
      if (prefix) {
        const clean = prefix.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '')
        filter += ' && ' + pb.filter('path ~ {:prefix}', { prefix: `${clean}%` })
      }
      try {
        const records = await files().getFullList({ filter, sort: 'path', requestKey: null })
        return records.map((r) => ({ path: r.path, size: r.size || 0, updated: r.updated }))
      } catch (err) {
        throw toCubbyError(err)
      }
    },

    /**
     * Delete the file at path.
     * @param {string} path
     * @returns {Promise<void>}
     */
    async remove(path) {
      const record = await findOrThrow(state.app, normalizePath(path))
      try {
        await files().delete(record.id, { requestKey: null })
      } catch (err) {
        throw toCubbyError(err)
      }
    },
  }
}

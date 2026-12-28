// Resumable uploads: a file sent in chunks to /_cubby/uploads and joined into
// a file field once every chunk has arrived, so a dropped connection costs
// one chunk instead of the whole file. The routes are in uploads.pb.js; the
// client is cubby.fs.upload (foundation/src/platform/uploads.js).
//
// The top half of this file is pure (sizes, names, request shape) so Node
// tests can call it; the bottom half needs the JSVM (records, storage, $os).
//
// A target is where the finished file goes:
//   { kind: 'record', collection, id, field }  a file field of a record the
//       caller may update (checked against the collection's update rule)
//   { kind: 'path', app, path }                a cubby.fs path, created or
//       replaced in the shared files collection (any signed-in user)

const KIB = 1024
const MIB = 1024 * KIB
const DEFAULT_CHUNK = 256 * KIB
const MIN_CHUNK = 64 * KIB
const MAX_CHUNK = 8 * MIB // the upload_chunks.data field and the chunk route's body limit agree
const MAX_CHUNKS = 1000
const TARGET_CHUNKS = 48 // big files get bigger chunks, to stay near this many requests
const MAX_OPEN = 16 // unfinished uploads kept per person; the oldest go first
const TTL_MS = 24 * 60 * 60 * 1000
const SWEEP_BATCH = 100
const DEFAULT_FIELD_MAX = 5 * MIB // PocketBase's limit for a file field with maxSize 0

const fail = (status, code, message, extra) => ({
  error: { status, body: Object.assign({ code, message }, extra || {}) },
})

// --- pure -------------------------------------------------------------------

/**
 * Chunk size and count for a file. The caller may ask for a chunk size;
 * otherwise small files use 256 KiB and big ones grow the chunk to keep the
 * request count down (PocketHost rate-limits by request).
 * @param {number} size bytes
 * @param {number} [asked] chunk size the client would like
 * @returns {{error: object} | {chunkSize: number, chunks: number}}
 */
function plan(size, asked) {
  if (!Number.isInteger(size) || size <= 0) {
    return fail(400, 'bad_request', 'size must be a positive whole number of bytes')
  }
  let chunk = DEFAULT_CHUNK
  if (Number.isInteger(asked) && asked > 0) {
    chunk = asked
  } else if (size > DEFAULT_CHUNK * TARGET_CHUNKS) {
    chunk = Math.ceil(size / TARGET_CHUNKS / MIN_CHUNK) * MIN_CHUNK
  }
  chunk = Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, chunk))
  const chunks = Math.ceil(size / chunk)
  if (chunks > MAX_CHUNKS) {
    return fail(413, 'file_too_large', `a resumable upload is at most ${MAX_CHUNKS * MAX_CHUNK} bytes`)
  }
  return { chunkSize: chunk, chunks }
}

/** Bytes chunk number seq must carry: chunkSize, or the remainder for the last one. */
function chunkLength(upload, seq) {
  return seq === upload.chunks - 1 ? upload.size - upload.chunkSize * (upload.chunks - 1) : upload.chunkSize
}

/** Chunk numbers not yet received, in order. */
function missing(received, chunks) {
  const have = {}
  for (const seq of received) have[seq] = true
  const out = []
  for (let seq = 0; seq < chunks; seq++) {
    if (!have[seq]) out.push(seq)
  }
  return out
}

/** A plain, safe file name: no directories, no odd characters, never empty. */
function cleanName(name) {
  const base = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
  if (!base) return 'upload.bin'
  if (base.length <= 100) return base
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 && base.length - dot <= 12 ? base.slice(dot) : ''
  return base.slice(0, 100 - ext.length) + ext
}

/** The same path rules as cubby.fs (foundation/src/platform/fs.js); '' when invalid. */
function cleanPath(path) {
  if (typeof path !== 'string' || !path.trim() || path.length > 500) return ''
  const clean = path
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^(\.\/|\/)+/, '')
  if (!clean || clean.endsWith('/')) return ''
  if (clean.split('/').some((seg) => seg === '..' || seg === '.')) return ''
  return clean
}

/**
 * Validate the body of POST /_cubby/uploads.
 * @param {unknown} body { collection, id, field } or { app, path }, plus name, size, chunkSize?, fingerprint?
 * @returns {{error: object} | {target: object, name: string, size: number, chunkSize: number | undefined, fingerprint: string}}
 */
function parseStart(body) {
  const b = body && typeof body === 'object' ? body : {}
  const word = (value) => (typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : '')
  let target
  if (b.path !== undefined) {
    const app = word(b.app)
    const path = cleanPath(b.path)
    if (!app || !path) return fail(400, 'bad_request', 'a path upload needs app and a valid path')
    target = { kind: 'path', app, path }
  } else {
    const collection = word(b.collection)
    const id = word(b.id)
    const field = word(b.field)
    if (!collection || !id || !field) {
      return fail(400, 'bad_request', 'an upload needs { collection, id, field } or { app, path }')
    }
    target = { kind: 'record', collection, id, field }
  }
  if (!Number.isInteger(b.size) || b.size <= 0) {
    return fail(400, 'bad_request', 'size must be a positive whole number of bytes')
  }
  const fingerprint = typeof b.fingerprint === 'string' && /^[A-Za-z0-9:_-]{8,200}$/.test(b.fingerprint) ? b.fingerprint : ''
  return {
    target,
    name: cleanName(b.name || (target.kind === 'path' ? target.path : '')),
    size: b.size,
    chunkSize: Number.isInteger(b.chunkSize) && b.chunkSize > 0 ? b.chunkSize : undefined,
    fingerprint,
  }
}

// --- JSVM ---------------------------------------------------------------------

/** PB's stored UTC date format (space separator). */
function stamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ')
}

/** The signed-in user, or the error to answer with. Uploads are never anonymous. */
function caller(e) {
  if (!e.auth) return fail(401, 'auth_required', 'sign in to upload')
  if (e.auth.collection().name !== 'users') return fail(403, 'forbidden', 'uploads belong to user accounts')
  return { id: e.auth.id }
}

function targetOf(upload) {
  if (!upload.getString('target_record') && upload.getString('target_path')) {
    return { kind: 'path', app: upload.getString('target_app'), path: upload.getString('target_path') }
  }
  return {
    kind: 'record',
    collection: upload.getString('target_collection'),
    id: upload.getString('target_record'),
    field: upload.getString('target_field'),
  }
}

/**
 * Find where a file is headed and check the caller may put it there.
 * A record target is checked against its collection's update rule, with the
 * file field present in the request body so a rule that guards that field
 * sees the change. A path target mirrors the files collection's own rules:
 * any signed-in user may create or replace a path.
 * @returns {{error: object} | {collection: object, record: object | null, field: string, multi: boolean, maxSize: number}}
 */
function resolveTarget(e, target, name) {
  if (target.kind === 'path') {
    const collection = e.app.findCollectionByNameOrId('files')
    let record = null
    try {
      record = e.app.findFirstRecordByFilter('files', 'app = {:app} && path = {:path}', {
        app: target.app,
        path: target.path,
      })
    } catch (err) {
      record = null
    }
    const max = collection.fields.getByName('file').maxSize
    return { collection, record, field: 'file', multi: false, maxSize: max > 0 ? max : DEFAULT_FIELD_MAX }
  }

  const gone = fail(404, 'target_not_found', 'no such record, or you may not change it')
  let collection
  let record
  try {
    collection = e.app.findCollectionByNameOrId(target.collection)
    record = e.app.findRecordById(collection, target.id)
  } catch (err) {
    return gone
  }
  const field = collection.fields.getByName(target.field)
  if (!field || field.type() !== 'file') {
    return fail(400, 'bad_target', `"${target.field}" is not a file field of ${collection.name}`)
  }
  const info = e.requestInfo()
  const body = {}
  body[target.field] = name
  info.body = body
  let allowed = false
  try {
    allowed = e.app.canAccessRecord(record, info, collection.updateRule)
  } catch (err) {
    allowed = false
  }
  if (!allowed) return gone
  return {
    collection,
    record,
    field: target.field,
    multi: field.maxSelect > 1,
    maxSize: field.maxSize > 0 ? field.maxSize : DEFAULT_FIELD_MAX,
  }
}

/** Chunk rows received so far, in order. */
function chunkRows(app, uploadId) {
  return app.findRecordsByFilter('upload_chunks', 'upload = {:upload}', 'seq', MAX_CHUNKS + 1, 0, { upload: uploadId })
}

/** The stored answer of a finished upload, or null while it is still open. */
function resultOf(upload) {
  const raw = upload.getString('result')
  if (!raw || raw === 'null') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && parsed.id ? parsed : null
  } catch (err) {
    return null
  }
}

/** What the client needs to carry on: sizes and which chunks have arrived. */
function describe(app, upload) {
  const out = {
    id: upload.id,
    size: upload.getInt('size'),
    chunkSize: upload.getInt('chunk_size'),
    chunks: upload.getInt('chunks'),
    received: chunkRows(app, upload.id).map((row) => row.getInt('seq')),
  }
  const result = resultOf(upload)
  if (result) out.result = result
  return out
}

/** The caller's own upload by id, or a 404 (someone else's looks the same). */
function findOwned(e, id) {
  const gone = fail(404, 'upload_not_found', 'no such upload (finished, expired, or not yours)')
  if (!/^[a-z0-9]{1,40}$/.test(String(id || ''))) return gone
  let upload
  try {
    upload = e.app.findRecordById('uploads', id)
  } catch (err) {
    return gone
  }
  if (upload.getString('owner') !== e.auth.id) return gone
  return { upload }
}

/** Delete uploads a day after they started, finished or not. Returns how many went. */
function sweep(app, now) {
  let deleted = 0
  const stale = app.findRecordsByFilter('uploads', 'created < {:cutoff}', 'created', SWEEP_BATCH, 0, {
    cutoff: stamp(now - TTL_MS),
  })
  for (const upload of stale) {
    try {
      app.delete(upload)
      deleted++
    } catch (err) {
      console.log(`[cubby] uploads sweep: could not delete ${upload.id}:`, err)
    }
  }
  return deleted
}

/**
 * Start an upload, or pick up an unfinished one of the same file (same
 * person, same target, same size and fingerprint) where it stopped.
 * @returns {{error: object} | {upload: object}}
 */
function start(e, input) {
  const planned = plan(input.size, input.chunkSize)
  if (planned.error) return planned
  const resolved = resolveTarget(e, input.target, input.name)
  if (resolved.error) return resolved
  if (input.size > resolved.maxSize) {
    return fail(413, 'file_too_large', `this field takes files of at most ${resolved.maxSize} bytes`)
  }

  // A hibernating PocketHost instance misses cron ticks, so starts sweep too.
  sweep(e.app, Date.now())

  const t = input.target
  const mine = e.app.findRecordsByFilter('uploads', 'owner = {:owner}', '-created', 200, 0, { owner: e.auth.id })
  let upload = null
  let kept = 0
  for (const row of mine) {
    const same =
      !upload &&
      input.fingerprint &&
      !resultOf(row) &&
      row.getString('fingerprint') === input.fingerprint &&
      row.getInt('size') === input.size &&
      JSON.stringify(targetOf(row)) === JSON.stringify(t)
    if (same) {
      upload = row
      kept++
    } else if (kept >= MAX_OPEN - 1) {
      e.app.delete(row)
    } else {
      kept++
    }
  }

  if (!upload) {
    upload = new Record(e.app.findCollectionByNameOrId('uploads'))
    upload.set('owner', e.auth.id)
    upload.set('target_collection', resolved.collection.name)
    upload.set('target_record', t.kind === 'record' ? t.id : '')
    upload.set('target_field', resolved.field)
    upload.set('target_app', t.kind === 'path' ? t.app : '')
    upload.set('target_path', t.kind === 'path' ? t.path : '')
    upload.set('name', input.name)
    upload.set('size', input.size)
    upload.set('chunk_size', planned.chunkSize)
    upload.set('chunks', planned.chunks)
    upload.set('fingerprint', input.fingerprint)
    e.app.save(upload)
  }
  return { upload: describe(e.app, upload) }
}

/**
 * Store one chunk from the raw request body. Sending a chunk that is already
 * there is not an error: the client may not have heard the first answer.
 * @returns {{error: object} | {seq: number, received: number}}
 */
function putChunk(e, upload, seq) {
  const shape = { size: upload.getInt('size'), chunkSize: upload.getInt('chunk_size'), chunks: upload.getInt('chunks') }
  if (resultOf(upload)) return fail(409, 'upload_finished', 'this upload is already finished')
  if (!Number.isInteger(seq) || seq < 0 || seq >= shape.chunks) {
    return fail(400, 'bad_chunk', `chunk numbers run from 0 to ${shape.chunks - 1}`)
  }
  const want = chunkLength(shape, seq)
  const bytes = toBytes(e.request.body, MAX_CHUNK + 1)
  if (bytes.length !== want) {
    return fail(400, 'bad_chunk', `chunk ${seq} must be ${want} bytes, got ${bytes.length}`)
  }
  const exists = () => {
    try {
      e.app.findFirstRecordByFilter('upload_chunks', 'upload = {:upload} && seq = {:seq}', { upload: upload.id, seq })
      return true
    } catch (err) {
      return false
    }
  }
  if (!exists()) {
    const row = new Record(e.app.findCollectionByNameOrId('upload_chunks'))
    row.set('upload', upload.id)
    row.set('seq', seq)
    row.set('data', $filesystem.fileFromBytes(bytes, `chunk-${seq}.bin`))
    try {
      e.app.save(row)
    } catch (err) {
      // The unique index refuses a second copy when the same chunk raced in.
      if (!exists()) throw err
    }
  }
  return { seq, received: chunkRows(e.app, upload.id).length }
}

/** A writable directory for the joined file: the OS temp dir, else pb_data. */
function workDir(app, id) {
  const roots = [$os.tempDir(), `${app.dataDir()}/.cubby-tmp`]
  let last = null
  for (const root of roots) {
    const dir = `${root}/cubby-upload-${id}`
    try {
      $os.mkdirAll(dir, 448) // 0700
      return dir
    } catch (err) {
      last = err
    }
  }
  throw last
}

/** Stream every chunk, in order, into dir/name. Nothing passes through JS. */
function join(app, rows, dir, name) {
  const root = $os.openRoot(dir)
  const fsys = app.newFilesystem()
  let out = null
  try {
    out = root.create(name)
    for (const row of rows) {
      const reader = fsys.getReader(`${row.baseFilesPath()}/${row.getString('data')}`)
      try {
        out.readFrom(reader)
      } finally {
        reader.close()
      }
    }
  } finally {
    if (out) out.close()
    fsys.close()
    root.close()
  }
}

/**
 * Join the chunks and save the file on its target. The target's own field
 * rules (size, MIME types) are enforced by the save. Once the file is in
 * place the chunks are deleted and the answer is kept on the upload, so
 * asking again (the first answer may never have arrived) gets the same one.
 * @returns {{error: object} | {result: object}}
 */
function complete(e, upload) {
  const before = resultOf(upload)
  if (before) return { result: before }
  const size = upload.getInt('size')
  const chunks = upload.getInt('chunks')
  const name = upload.getString('name')
  const rows = chunkRows(e.app, upload.id)
  const gaps = missing(rows.map((row) => row.getInt('seq')), chunks)
  if (gaps.length) {
    return fail(409, 'upload_incomplete', `${gaps.length} of ${chunks} chunks have not arrived`, {
      missing: gaps.slice(0, 200),
    })
  }

  const target = targetOf(upload)
  const resolved = resolveTarget(e, target, name)
  if (resolved.error) return resolved

  const dir = workDir(e.app, upload.id)
  let record = resolved.record
  try {
    join(e.app, rows, dir, name)
    const file = $filesystem.fileFromPath(`${dir}/${name}`)
    if (file.size !== size) {
      return fail(409, 'upload_corrupt', `the joined file is ${file.size} bytes, expected ${size}; start again`)
    }
    if (!record) {
      record = new Record(resolved.collection)
      record.set('app', target.app)
      record.set('path', target.path)
    }
    record.set(resolved.multi ? `${resolved.field}+` : resolved.field, file)
    if (target.kind === 'path') record.set('size', size)
    try {
      e.app.save(record)
    } catch (err) {
      return fail(400, 'file_rejected', `the file was not accepted: ${err.message || err}`)
    }
  } finally {
    try {
      $os.removeAll(dir)
    } catch (err) {
      console.log(`[cubby] uploads: could not remove ${dir}:`, err)
    }
  }

  const stored = record.get(resolved.field)
  const files = Array.isArray(stored) ? stored : [stored]
  const result = {
    collection: resolved.collection.name,
    id: record.id,
    field: resolved.field,
    file: String(files[files.length - 1] || ''),
    size,
  }
  if (target.kind === 'path') {
    result.app = target.app
    result.path = target.path
  }
  // The file is saved; nothing below may turn that into a failure.
  try {
    upload.set('result', result)
    e.app.save(upload)
    for (const row of rows) e.app.delete(row)
  } catch (err) {
    console.log(`[cubby] uploads: could not tidy ${upload.id}:`, err)
  }
  return { result }
}

module.exports = {
  DEFAULT_CHUNK,
  MIN_CHUNK,
  MAX_CHUNK,
  MAX_CHUNKS,
  TTL_MS,
  plan,
  chunkLength,
  missing,
  cleanName,
  cleanPath,
  parseStart,
  caller,
  findOwned,
  describe,
  start,
  putChunk,
  complete,
  sweep,
}

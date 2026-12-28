// Stored images for the AI proxy: an image_file message part names a file the
// instance already holds, so the client does not send the bytes a second time
// (lib/ai.js validates the part's shape; ai.pb.js calls in here).
//
// A file is found in two steps. statImage is cheap and runs before the rate
// stamp: the record exists, the caller may view it, the file is an image
// within the app's size cap. readImage is the expensive part (the whole file,
// base64-encoded in the JSVM) and runs only once the request has been let in.
//
// A reference is { collection, id, field, name? } for a record's file field,
// or { app, path } for a cubby.fs path. Access follows the collection's view
// rule, exactly as a direct read of the record would; a file the caller may
// not see answers like one that does not exist.

const fail = (status, code, message) => ({ error: { status, body: { code, message } } })

/** The image type of a file from its first bytes, or '' when it is not one the proxy sends. Pure. */
function sniff(head) {
  const at = (i) => (i < head.length ? head[i] : -1)
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg'
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png'
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif'
  const riff = at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46
  if (riff && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return 'image/webp'
  return ''
}

/**
 * @param {core.RequestEvent} e
 * @param {{collection?: string, id?: string, field?: string, name?: string, app?: string, path?: string}} ref
 * @param {number} maxBytes the app's maxImageBytes
 * @returns {{error: object} | {key: string, size: number, type: string}}
 */
function statImage(e, ref, maxBytes) {
  const gone = fail(404, 'file_not_found', 'no such stored image, or you may not read it')
  let collection
  let record
  let fieldName
  try {
    if (ref.path !== undefined) {
      collection = e.app.findCollectionByNameOrId('files')
      record = e.app.findFirstRecordByFilter('files', 'app = {:app} && path = {:path}', { app: ref.app, path: ref.path })
      fieldName = 'file'
    } else {
      collection = e.app.findCollectionByNameOrId(ref.collection)
      record = e.app.findRecordById(collection, ref.id)
      fieldName = ref.field
    }
  } catch (err) {
    return gone
  }
  const field = collection.fields.getByName(fieldName)
  if (!field || field.type() !== 'file') return gone

  let allowed = false
  try {
    allowed = e.app.canAccessRecord(record, e.requestInfo(), collection.viewRule)
  } catch (err) {
    allowed = false
  }
  if (!allowed) return gone

  const stored = record.get(fieldName)
  const names = (Array.isArray(stored) ? stored : [stored]).map(String).filter(Boolean)
  const name = ref.name ? (names.includes(ref.name) ? ref.name : '') : names[0]
  if (!name) return gone

  const key = `${record.baseFilesPath()}/${name}`
  const fsys = e.app.newFilesystem()
  try {
    const size = fsys.attributes(key).size
    if (size > maxBytes) return fail(413, 'image_too_large', `images must be at most ${maxBytes} bytes`)
    const reader = fsys.getReader(key)
    let type = ''
    try {
      type = sniff(toBytes(reader, 16))
    } finally {
      reader.close()
    }
    if (!type) return fail(415, 'not_an_image', 'the stored file is not a JPEG, PNG, WebP or GIF image')
    return { key, size, type }
  } catch (err) {
    return gone
  } finally {
    fsys.close()
  }
}

/**
 * The whole image as a base64 data URL, ready to be an image_url part.
 * @param {core.App} app
 * @param {{key: string, size: number, type: string}} handle from statImage
 * @returns {string}
 */
function readImage(app, handle) {
  const { encode } = require(`${__hooks}/lib/base64.js`)
  const fsys = app.newFilesystem()
  try {
    const reader = fsys.getReader(handle.key)
    try {
      return `data:${handle.type};base64,${encode(toBytes(reader, handle.size + 1))}`
    } finally {
      reader.close()
    }
  } finally {
    fsys.close()
  }
}

module.exports = { sniff, statImage, readImage }

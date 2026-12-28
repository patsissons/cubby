/// <reference path="../.pb/pb_data/types.d.ts" />
// Resumable uploads, for slow or flaky connections: a file goes up in chunks
// and is joined into a record's file field (or a cubby.fs path) at the end,
// so a dropped connection costs one chunk and the upload carries on where it
// stopped, even after a page reload. The client is cubby.fs.upload; the logic
// and the limits are in lib/uploads.js. Every route needs a signed-in user.
//
//   POST   /_cubby/uploads                 start, or resume the same file:
//                                          { collection, id, field } or
//                                          { app, path }, plus name, size,
//                                          chunkSize?, fingerprint?
//                                          -> { id, size, chunkSize, chunks, received }
//   GET    /_cubby/uploads/{id}            the same description again
//   PUT    /_cubby/uploads/{id}/{seq}      one chunk, as the raw request body
//   POST   /_cubby/uploads/{id}/complete   join the chunks and save the file
//   DELETE /_cubby/uploads/{id}            give up and free the chunks
//
// The target record is checked against its collection's update rule at start
// and again at completion, and the joined file is saved through the field's
// own validation, so an upload can put nothing where a normal request could
// not. Completing twice is safe: a finished upload keeps its answer. Uploads
// are deleted 24 hours after they start, finished or not.

routerAdd('POST', '/_cubby/uploads', (e) => {
  const lib = require(`${__hooks}/lib/uploads.js`)
  const who = lib.caller(e)
  if (who.error) return e.json(who.error.status, who.error.body)
  let body
  try {
    body = e.requestInfo().body || {}
  } catch (err) {
    return e.json(400, { code: 'bad_request', message: 'invalid JSON body' })
  }
  const input = lib.parseStart(body)
  if (input.error) return e.json(input.error.status, input.error.body)
  const started = lib.start(e, input)
  if (started.error) return e.json(started.error.status, started.error.body)
  return e.json(200, started.upload)
})

routerAdd('GET', '/_cubby/uploads/{id}', (e) => {
  const lib = require(`${__hooks}/lib/uploads.js`)
  const who = lib.caller(e)
  if (who.error) return e.json(who.error.status, who.error.body)
  const found = lib.findOwned(e, e.request.pathValue('id'))
  if (found.error) return e.json(found.error.status, found.error.body)
  return e.json(200, lib.describe(e.app, found.upload))
})

routerAdd(
  'PUT',
  '/_cubby/uploads/{id}/{seq}',
  (e) => {
    const lib = require(`${__hooks}/lib/uploads.js`)
    const who = lib.caller(e)
    if (who.error) return e.json(who.error.status, who.error.body)
    const found = lib.findOwned(e, e.request.pathValue('id'))
    if (found.error) return e.json(found.error.status, found.error.body)
    const raw = e.request.pathValue('seq')
    const stored = lib.putChunk(e, found.upload, /^\d{1,6}$/.test(raw) ? Number(raw) : -1)
    if (stored.error) return e.json(stored.error.status, stored.error.body)
    return e.json(200, { ok: true, seq: stored.seq, received: stored.received })
  },
  // The largest chunk (8 MiB, lib/uploads.js MAX_CHUNK) plus headroom.
  $apis.bodyLimit(8392704)
)

routerAdd('POST', '/_cubby/uploads/{id}/complete', (e) => {
  const lib = require(`${__hooks}/lib/uploads.js`)
  const who = lib.caller(e)
  if (who.error) return e.json(who.error.status, who.error.body)
  const found = lib.findOwned(e, e.request.pathValue('id'))
  if (found.error) return e.json(found.error.status, found.error.body)
  const done = lib.complete(e, found.upload)
  if (done.error) return e.json(done.error.status, done.error.body)
  return e.json(200, done.result)
})

routerAdd('DELETE', '/_cubby/uploads/{id}', (e) => {
  const lib = require(`${__hooks}/lib/uploads.js`)
  const who = lib.caller(e)
  if (who.error) return e.json(who.error.status, who.error.body)
  const found = lib.findOwned(e, e.request.pathValue('id'))
  if (found.error) return e.json(found.error.status, found.error.body)
  e.app.delete(found.upload)
  return e.json(200, { ok: true })
})

// Old uploads are also swept whenever a new one starts, which covers a
// PocketHost instance that slept through this tick.
cronAdd('cubbyUploadsSweep', '23 * * * *', () => {
  const lib = require(`${__hooks}/lib/uploads.js`)
  const deleted = lib.sweep($app, Date.now())
  if (deleted) console.log(`[cubby] uploads sweep: ${deleted} old upload(s) deleted`)
})

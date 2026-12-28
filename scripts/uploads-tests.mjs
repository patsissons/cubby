// Resumable upload tests. Pure Node, no server: the sizes, names and request
// shape in pb_hooks/lib/uploads.js, the base64 encoder and image sniffing the
// AI proxy uses for stored images, and the client (cubby.fs.upload) against a
// scripted server that drops, stalls and loses answers. The routes themselves
// run against a real instance in scripts/smoke.mjs.
//
//   node scripts/uploads-tests.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createUploader } from '../foundation/src/platform/uploads.js'
import { CubbyError } from '../foundation/src/core/index.js'

const require = createRequire(import.meta.url)
globalThis.__hooks = fileURLToPath(new URL('../pb_hooks', import.meta.url))
const U = require('../pb_hooks/lib/uploads.js')
const { encode } = require('../pb_hooks/lib/base64.js')
const { sniff } = require('../pb_hooks/lib/files.js')

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (err) {
    console.error(`FAIL ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

const KIB = 1024
const MIB = 1024 * KIB

// --- sizes --------------------------------------------------------------------

await test('plan: small files use 256 KiB chunks, big ones grow the chunk', () => {
  assert.deepEqual(U.plan(1), { chunkSize: 256 * KIB, chunks: 1 })
  assert.deepEqual(U.plan(256 * KIB), { chunkSize: 256 * KIB, chunks: 1 })
  assert.deepEqual(U.plan(256 * KIB + 1), { chunkSize: 256 * KIB, chunks: 2 })
  assert.deepEqual(U.plan(12 * MIB), { chunkSize: 256 * KIB, chunks: 48 })
  const big = U.plan(100 * 1000 * 1000)
  assert.equal(big.chunkSize % (64 * KIB), 0, 'a whole number of 64 KiB')
  assert.ok(big.chunks <= 48 && big.chunks >= 40, `about 48 requests (got ${big.chunks})`)
  assert.ok(big.chunkSize * big.chunks >= 100 * 1000 * 1000)
})

await test('plan: an asked chunk size is clamped to 64 KiB..8 MiB, and the count is capped', () => {
  assert.equal(U.plan(MIB, 1000).chunkSize, 64 * KIB)
  assert.equal(U.plan(MIB, 100 * KIB).chunkSize, 100 * KIB)
  assert.equal(U.plan(100 * MIB, 64 * MIB).chunkSize, 8 * MIB)
  assert.equal(U.plan(0).error.status, 400)
  assert.equal(U.plan(1.5).error.status, 400)
  assert.equal(U.plan(1000 * 8 * MIB + 1).error.body.code, 'file_too_large')
  assert.equal(U.plan(1000 * 8 * MIB).chunks, 1000)
})

await test('chunkLength: every chunk is full but the last', () => {
  const upload = { size: 600 * KIB, chunkSize: 256 * KIB, chunks: 3 }
  assert.deepEqual([0, 1, 2].map((seq) => U.chunkLength(upload, seq)), [256 * KIB, 256 * KIB, 88 * KIB])
  assert.equal(U.chunkLength({ size: 512 * KIB, chunkSize: 256 * KIB, chunks: 2 }, 1), 256 * KIB, 'an exact multiple')
  assert.equal(U.chunkLength({ size: 10, chunkSize: 64 * KIB, chunks: 1 }, 0), 10)
})

await test('missing: the chunk numbers still owed, in order', () => {
  assert.deepEqual(U.missing([], 3), [0, 1, 2])
  assert.deepEqual(U.missing([2, 0], 4), [1, 3])
  assert.deepEqual(U.missing([0, 1, 2], 3), [])
})

// --- names and request shape ------------------------------------------------------

await test('cleanName: a plain file name, whatever was sent', () => {
  assert.equal(U.cleanName('shelf photo (1).JPG'), 'shelf_photo_1_.JPG')
  assert.equal(U.cleanName('../../etc/passwd'), 'passwd')
  assert.equal(U.cleanName('C:\\Users\\me\\pic.png'), 'pic.png')
  assert.equal(U.cleanName('.htaccess'), 'htaccess')
  assert.equal(U.cleanName(''), 'upload.bin')
  assert.equal(U.cleanName('///'), 'upload.bin')
  const long = U.cleanName(`${'a'.repeat(300)}.jpeg`)
  assert.equal(long.length, 100)
  assert.ok(long.endsWith('.jpeg'), 'the extension survives truncation')
})

await test('parseStart: record and path targets, and what is refused', () => {
  const rec = U.parseStart({ collection: 'wine_photos', id: 'abc123', field: 'image', name: 'a.jpg', size: 10, fingerprint: 'sha256:abcdef0123' })
  assert.deepEqual(rec, {
    target: { kind: 'record', collection: 'wine_photos', id: 'abc123', field: 'image' },
    name: 'a.jpg',
    size: 10,
    chunkSize: undefined,
    fingerprint: 'sha256:abcdef0123',
  })
  const path = U.parseStart({ app: 'hello', path: '/notes//big.bin', size: 5, chunkSize: 70000 })
  assert.deepEqual(path.target, { kind: 'path', app: 'hello', path: 'notes/big.bin' })
  assert.equal(path.name, 'big.bin', 'the name defaults to the path tail')
  assert.equal(path.chunkSize, 70000)
  assert.equal(path.fingerprint, '')

  for (const bad of [
    null,
    {},
    { collection: 'c', id: 'i', size: 1 },
    { collection: 'c', id: 'i', field: 'f' },
    { collection: 'c', id: 'i', field: 'f', size: 0 },
    { collection: 'c', id: 'i', field: 'f', size: '10' },
    { collection: 'c d', id: 'i', field: 'f', size: 1 },
    { collection: 'c', id: "i' || 1=1", field: 'f', size: 1 },
    { app: 'hello', path: '../x', size: 1 },
    { app: 'hello', path: 'dir/', size: 1 },
    { path: 'x.txt', size: 1 },
  ]) {
    assert.equal(U.parseStart(bad).error?.status, 400, JSON.stringify(bad))
  }
  assert.equal(U.parseStart({ collection: 'c', id: 'i', field: 'f', size: 1, fingerprint: 'x y' }).fingerprint, '', 'an odd fingerprint is dropped')
})

// --- base64 and image sniffing -----------------------------------------------------

await test('base64: matches Buffer for every tail length and a large input', () => {
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 100, 8190, 8191, 8192, 8193, 300001]) {
    const bytes = Buffer.alloc(n)
    for (let i = 0; i < n; i++) bytes[i] = (i * 131 + 7) & 255
    assert.equal(encode(bytes), bytes.toString('base64'), `${n} bytes`)
    if (n < 200) assert.equal(encode([...bytes]), bytes.toString('base64'), `${n} bytes as a plain array`)
  }
})

await test('sniff: JPEG, PNG, GIF and WebP by their first bytes, nothing else', () => {
  assert.equal(sniff([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg')
  assert.equal(sniff([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), 'image/png')
  assert.equal(sniff([...Buffer.from('GIF89a')]), 'image/gif')
  assert.equal(sniff([...Buffer.from('RIFF\0\0\0\0WEBPVP8 ')]), 'image/webp')
  assert.equal(sniff([...Buffer.from('RIFF\0\0\0\0WAVEfmt ')]), '', 'another RIFF file')
  assert.equal(sniff([...Buffer.from('<svg xmlns=')]), '')
  assert.equal(sniff([...Buffer.from('hello')]), '')
  assert.equal(sniff([]), '')
  assert.equal(sniff([0xff]), '')
})

// --- the client ---------------------------------------------------------------------

// A scripted /_cubby/uploads: keeps what it is sent, and fails on request.
function fakeServer({ chunkSize = 4, received = [], fail = () => null } = {}) {
  const state = { id: 'up1', size: 0, chunks: 0, chunkSize, received: new Set(received), result: null, calls: [], bodies: new Map() }
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const describe = () => ({ id: state.id, size: state.size, chunkSize, chunks: state.chunks, received: [...state.received].sort((a, b) => a - b), ...(state.result ? { result: state.result } : {}) })
  const fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/_cubby/uploads', '')
    const call = `${init.method} ${path || '/'}`
    state.calls.push(call)
    const attempt = state.calls.filter((c) => c === call).length
    const scripted = fail(call, attempt, state)
    if (scripted === 'network') throw new TypeError('fetch failed')
    if (scripted === 'stall') {
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
    }
    if (scripted) return json(scripted.status, scripted.body)
    if (call === 'POST /') {
      const body = JSON.parse(init.body)
      state.start = body
      state.auth = init.headers.Authorization
      state.size = body.size
      state.chunks = Math.ceil(body.size / chunkSize)
      return json(200, describe())
    }
    if (init.method === 'GET') return json(200, describe())
    if (init.method === 'PUT') {
      const seq = Number(path.split('/').pop())
      state.bodies.set(seq, Buffer.from(await init.body.arrayBuffer()).toString())
      state.received.add(seq)
      return json(200, { ok: true, seq, received: state.received.size })
    }
    if (call === `POST /${state.id}/complete`) {
      if (state.received.size < state.chunks) {
        return json(409, { code: 'upload_incomplete', message: 'missing', missing: [...Array(state.chunks).keys()].filter((s) => !state.received.has(s)) })
      }
      state.result = { collection: 'things', id: 'rec1', field: 'file', file: 'a_x1.txt', size: state.size }
      return json(200, state.result)
    }
    return json(404, { code: 'upload_not_found', message: 'nope' })
  }
  return { state, fetch }
}

function client(server, { valid = true } = {}) {
  const waits = []
  let clock = 0
  const upload = createUploader({ baseUrl: 'http://cubby.test' }, { authStore: { isValid: valid, token: 'tok' } }, {
    fetch: server.fetch,
    sleep: async (ms) => {
      waits.push(ms)
      clock += ms
    },
    now: () => clock,
  })
  return { upload, waits }
}

const TARGET = { collection: 'things', id: 'rec1', field: 'file' }
const blobOf = (text, name = 'a.txt') => new File([text], name)

await test('client: sends every chunk in order, reports progress, returns the answer', async () => {
  const server = fakeServer()
  const { upload } = client(server)
  const progress = []
  const result = await upload(TARGET, blobOf('abcdefghij'), { onProgress: (p) => progress.push(p.sent) })
  assert.deepEqual(result, { collection: 'things', id: 'rec1', field: 'file', file: 'a_x1.txt', size: 10 })
  assert.deepEqual(server.state.calls, ['POST /', 'PUT /up1/0', 'PUT /up1/1', 'PUT /up1/2', 'POST /up1/complete'])
  assert.deepEqual([...server.state.bodies.entries()], [[0, 'abcd'], [1, 'efgh'], [2, 'ij']])
  assert.deepEqual(progress, [0, 4, 8, 10])
  assert.equal(server.state.auth, 'tok')
  assert.equal(server.state.start.name, 'a.txt')
  assert.equal(server.state.start.size, 10)
  assert.match(server.state.start.fingerprint, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual({ collection: server.state.start.collection, id: server.state.start.id, field: server.state.start.field }, TARGET)
})

await test('client: chunks the server already has are skipped (resume)', async () => {
  const server = fakeServer({ received: [0, 2] })
  const { upload } = client(server)
  const progress = []
  await upload(TARGET, blobOf('abcdefghij'), { onProgress: (p) => progress.push(p.sent) })
  assert.deepEqual(server.state.calls, ['POST /', 'PUT /up1/1', 'POST /up1/complete'])
  assert.deepEqual(progress, [6, 10], 'progress starts from what was already there')
})

await test('client: an upload the server already finished returns its stored answer', async () => {
  const server = fakeServer()
  server.state.result = { collection: 'things', id: 'rec1', field: 'file', file: 'done.txt', size: 10 }
  const { upload } = client(server)
  const result = await upload(TARGET, blobOf('abcdefghij'))
  assert.equal(result.file, 'done.txt')
  assert.deepEqual(server.state.calls, ['POST /'])
})

await test('client: a dropped or stalled chunk is sent again after a growing wait', async () => {
  const server = fakeServer({
    fail: (call, attempt) => (call === 'PUT /up1/1' && attempt === 1 ? 'network' : call === 'PUT /up1/1' && attempt === 2 ? { status: 502, body: { message: 'bad gateway' } } : null),
  })
  const { upload, waits } = client(server)
  await upload(TARGET, blobOf('abcdefghij'))
  assert.deepEqual(
    server.state.calls.filter((c) => c.startsWith('PUT')),
    ['PUT /up1/0', 'PUT /up1/1', 'PUT /up1/1', 'PUT /up1/1', 'PUT /up1/2']
  )
  assert.deepEqual(waits.filter((ms) => ms >= 1000), [1000, 2000])
  assert.equal(server.state.bodies.get(1), 'efgh')
})

await test('client: a chunk with no answer times out and is retried', async () => {
  const server = fakeServer({ fail: (call, attempt) => (call === 'PUT /up1/0' && attempt === 1 ? 'stall' : null) })
  const { upload } = client(server)
  await upload(TARGET, blobOf('abcdefghij'), { chunkTimeoutMs: 20 })
  assert.equal(server.state.calls.filter((c) => c === 'PUT /up1/0').length, 2)
})

await test('client: when retries run out it throws upload_interrupted, and a second call carries on', async () => {
  let down = true
  const server = fakeServer({ fail: (call) => (down && call === 'PUT /up1/2' ? 'network' : null) })
  const { upload } = client(server)
  const err = await upload(TARGET, blobOf('abcdefghij'), { retries: 2 }).catch((e) => e)
  assert.ok(err instanceof CubbyError)
  assert.equal(err.code, 'upload_interrupted')
  assert.equal(err.sent, 8)
  assert.equal(err.total, 10)
  assert.equal(err.uploadId, 'up1')
  assert.equal(server.state.calls.filter((c) => c === 'PUT /up1/2').length, 3, 'one try and two retries')

  down = false
  server.state.calls.length = 0
  const result = await upload(TARGET, blobOf('abcdefghij'))
  assert.equal(result.size, 10)
  assert.deepEqual(server.state.calls, ['POST /', 'PUT /up1/2', 'POST /up1/complete'])
})

await test('client: a lost answer to complete is asked for again', async () => {
  const server = fakeServer({ fail: (call, attempt) => (call === 'POST /up1/complete' && attempt === 1 ? 'network' : null) })
  const { upload } = client(server)
  const result = await upload(TARGET, blobOf('abcdefghij'))
  assert.equal(result.file, 'a_x1.txt')
  assert.equal(server.state.calls.filter((c) => c === 'POST /up1/complete').length, 2)
})

await test('client: chunks the server lost are sent again when complete says so', async () => {
  const server = fakeServer({
    fail: (call, attempt, state) => {
      // The server forgets chunk 1 just before the first complete.
      if (call === 'POST /up1/complete' && attempt === 1) state.received.delete(1)
      return null
    },
  })
  const { upload } = client(server)
  const result = await upload(TARGET, blobOf('abcdefghij'))
  assert.equal(result.size, 10)
  assert.deepEqual(server.state.calls.slice(-4), ['POST /up1/complete', 'GET /up1', 'PUT /up1/1', 'POST /up1/complete'])
})

await test('client: a refusal is not retried and keeps its code', async () => {
  const server = fakeServer({ fail: (call) => (call === 'POST /' ? { status: 413, body: { code: 'file_too_large', message: 'too big' } } : null) })
  const { upload, waits } = client(server)
  await assert.rejects(() => upload(TARGET, blobOf('abcdefghij')), (e) => e.code === 'file_too_large' && e.status === 413)
  assert.deepEqual(server.state.calls, ['POST /'])
  assert.deepEqual(waits, [])
})

await test('client: needs a signed-in user and a non-empty blob; a signal cancels', async () => {
  const server = fakeServer()
  await assert.rejects(() => client(server, { valid: false }).upload(TARGET, blobOf('abc')), (e) => e.code === 'auth_required')
  await assert.rejects(() => client(server).upload(TARGET, blobOf('')), (e) => e.code === 'bad_request')
  await assert.rejects(() => client(server).upload(TARGET, 'a string'), (e) => e.code === 'bad_request')
  assert.deepEqual(server.state.calls, [])

  const control = new AbortController()
  const { upload } = client(server)
  await assert.rejects(
    () => upload(TARGET, blobOf('abcdefghij'), { signal: control.signal, onProgress: (p) => p.sent === 4 && control.abort() }),
    (e) => e.code === 'aborted'
  )
  assert.ok(!server.state.calls.includes('POST /up1/complete'))
})

await test('client: the pace keeps chunk starts 300 ms apart', async () => {
  const server = fakeServer()
  const { upload, waits } = client(server)
  await upload(TARGET, blobOf('abcdefghij'))
  assert.deepEqual(waits, [300, 300], 'no wait before the first chunk, one before each later one')
})

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)

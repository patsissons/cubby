import { CubbyError } from '#core'

/**
 * Resumable uploads, the client half of /_cubby/uploads (pb_hooks/lib/uploads.js).
 * A file goes up in chunks; a chunk that fails is sent again, and a file that
 * was only partly sent is picked up where it stopped the next time the same
 * bytes are uploaded to the same place, even after a reload: the server
 * recognises the file by its SHA-256.
 */

const RETRY_WAITS_MS = [1000, 2000, 4000, 8000, 15000]
const REQUEST_TIMEOUT_MS = 30 * 1000
// One chunk on a very slow line: 256 KiB at 3 KB/s is under 90 seconds.
const CHUNK_TIMEOUT_MS = 120 * 1000
const COMPLETE_TIMEOUT_MS = 120 * 1000
// PocketHost allows 50 requests per 10 s per IP; this leaves room for the page.
const PACE_MS = 300
// Hashing reads the whole file into memory, so only up to this size.
const HASH_LIMIT = 64 * 1024 * 1024

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A failure worth sending the same request again for. */
function retryable(err) {
  return err?.code === 'network_error' || err?.code === 'timeout' || err?.status === 429 || err?.status >= 500
}

/** SHA-256 of the blob as hex, or '' when it is too big or hashing is unavailable. */
async function fingerprintOf(blob) {
  if (blob.size > HASH_LIMIT || !globalThis.crypto?.subtle) return ''
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
    return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`
  } catch {
    return ''
  }
}

/**
 * @param {{baseUrl: string}} state
 * @param {import('pocketbase').default} pb
 * @param {{fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => number}} [deps] for tests
 */
export function createUploader(state, pb, deps = {}) {
  const sleep = deps.sleep || realSleep
  const now = deps.now || Date.now

  /** One request to the uploads routes; resolves to the JSON body or throws a CubbyError. */
  async function request(method, path, { json, body, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    if (signal?.aborted) throw new CubbyError('aborted', 'the upload was cancelled')
    const headers = {}
    if (pb.authStore.isValid) headers.Authorization = pb.authStore.token
    if (json !== undefined) headers['Content-Type'] = 'application/json'
    else if (body !== undefined) headers['Content-Type'] = 'application/octet-stream'

    const control = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      control.abort()
    }, timeoutMs)
    const cancel = () => control.abort()
    signal?.addEventListener('abort', cancel, { once: true })

    let res
    let data = null
    try {
      res = await (deps.fetch || fetch)(`${state.baseUrl || ''}/_cubby/uploads${path}`, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : body,
        signal: control.signal,
      })
      // Reading the body is part of the request: it can stall or drop too.
      try {
        data = await res.json()
      } catch (err) {
        if (control.signal.aborted) throw err
        data = null
      }
    } catch (err) {
      if (signal?.aborted) throw new CubbyError('aborted', 'the upload was cancelled')
      if (timedOut) throw new CubbyError('timeout', `no answer within ${Math.round(timeoutMs / 1000)} seconds`)
      throw new CubbyError('network_error', String(err?.message || err), { cause: err })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }

    if (!res.ok) {
      const err = new CubbyError(data?.code || 'upload_failed', data?.message || `upload request failed with ${res.status}`, {
        status: res.status,
      })
      if (Array.isArray(data?.missing)) err.missing = data.missing
      throw err
    }
    if (!data || typeof data !== 'object') {
      throw new CubbyError('network_error', `the uploads route answered ${res.status} without JSON`)
    }
    return data
  }

  /** Run one request, again after a wait when the failure looks temporary. */
  async function persist(fn, retries, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (err) {
        if (!retryable(err) || attempt >= retries) throw err
        await sleep(RETRY_WAITS_MS[Math.min(attempt, RETRY_WAITS_MS.length - 1)])
        if (signal?.aborted) throw new CubbyError('aborted', 'the upload was cancelled')
      }
    }
  }

  /**
   * @param {{collection: string, id: string, field: string} | {app: string, path: string}} target
   * @param {Blob} blob
   * @param {{name?: string, chunkSize?: number, fingerprint?: string, retries?: number, signal?: AbortSignal,
   *   onProgress?: (p: {sent: number, total: number}) => void}} [opts]
   * @returns {Promise<{collection: string, id: string, field: string, file: string, size: number, app?: string, path?: string}>}
   */
  return async function upload(target, blob, opts = {}) {
    if (!(blob instanceof Blob) || !blob.size) throw new CubbyError('bad_request', 'upload needs a non-empty Blob or File')
    if (!pb.authStore.isValid) throw new CubbyError('auth_required', 'sign in to upload')
    const { signal, onProgress } = opts
    const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : RETRY_WAITS_MS.length
    const total = blob.size
    const report = (sent) => {
      try {
        onProgress?.({ sent: Math.min(sent, total), total })
      } catch (err) {
        console.warn('[cubby] upload onProgress threw:', err)
      }
    }

    const fingerprint = typeof opts.fingerprint === 'string' ? opts.fingerprint : await fingerprintOf(blob)
    let info
    let sent = 0
    try {
      info = await persist(
        () =>
          request('POST', '', {
            json: {
              ...target,
              name: opts.name || blob.name || 'upload.bin',
              size: total,
              fingerprint,
              ...(opts.chunkSize ? { chunkSize: opts.chunkSize } : {}),
            },
            signal,
          }),
        retries,
        signal
      )

      let lastStart = Number.NEGATIVE_INFINITY
      // More than one pass only when the server says chunks are missing after all.
      for (let pass = 0; ; pass++) {
        if (info.result) return info.result
        const have = new Set(info.received)
        const lengthOf = (seq) => (seq === info.chunks - 1 ? total - info.chunkSize * (info.chunks - 1) : info.chunkSize)
        sent = [...have].reduce((sum, seq) => sum + lengthOf(seq), 0)
        report(sent)

        for (let seq = 0; seq < info.chunks; seq++) {
          if (have.has(seq)) continue
          const wait = lastStart + PACE_MS - now()
          if (wait > 0) await sleep(wait)
          lastStart = now()
          const piece = blob.slice(seq * info.chunkSize, seq * info.chunkSize + lengthOf(seq))
          await persist(
            () => request('PUT', `/${info.id}/${seq}`, { body: piece, signal, timeoutMs: opts.chunkTimeoutMs || CHUNK_TIMEOUT_MS }),
            retries,
            signal
          )
          sent += piece.size
          report(sent)
        }

        try {
          return await persist(
            () => request('POST', `/${info.id}/complete`, { signal, timeoutMs: COMPLETE_TIMEOUT_MS }),
            retries,
            signal
          )
        } catch (err) {
          if (err.code !== 'upload_incomplete' || pass >= 2) throw err
          info = await persist(() => request('GET', `/${info.id}`, { signal }), retries, signal)
        }
      }
    } catch (err) {
      if (!retryable(err)) throw err
      // The connection gave out. What arrived is kept for a day: uploading
      // the same file to the same place again carries on from there.
      const stopped = new CubbyError(
        'upload_interrupted',
        `the upload stopped at ${sent} of ${total} bytes (${err.message}); send it again to carry on from there`,
        { cause: err, status: err.status }
      )
      stopped.sent = sent
      stopped.total = total
      if (info?.id) stopped.uploadId = info.id
      throw stopped
    }
  }
}

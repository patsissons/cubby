// AI proxy request validation: message shape, content limits and options,
// checked against an app policy from config.js parseAiPolicy. Pure (no $app,
// no $os), so Node tests can call it. Each check returns the validated value,
// or { error: { status, body: { code, message } } } ready for e.json.
// Stored images (image_file parts) are found and read by callbacks the hook
// passes in (lib/files.js), which keeps this file free of the JSVM.

const ROLES = ['system', 'user', 'assistant']
const IMAGE_URL = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/
const WORD = /^[A-Za-z0-9_-]{1,100}$/

/**
 * The reference inside an image_file part, cleaned, or null when malformed:
 * { collection, id, field, name? } for a record's file field, or
 * { app, path } for a cubby.fs path.
 */
function fileRef(part) {
  const f = part && part.type === 'image_file' && part.image_file && typeof part.image_file === 'object' ? part.image_file : null
  if (!f) return null
  if (f.path !== undefined) {
    const ok = typeof f.path === 'string' && f.path.length > 0 && f.path.length <= 500 && WORD.test(String(f.app || ''))
    return ok ? { app: f.app, path: f.path } : null
  }
  if (!WORD.test(String(f.collection || '')) || !WORD.test(String(f.id || '')) || !WORD.test(String(f.field || ''))) return null
  const ref = { collection: f.collection, id: f.id, field: f.field }
  if (f.name !== undefined) {
    if (typeof f.name !== 'string' || !f.name || f.name.length > 255 || /[\/\\]/.test(f.name)) return null
    ref.name = f.name
  }
  return ref
}

const fail = (status, code, message) => ({ error: { status, body: { code, message } } })

/**
 * Validate messages and split each one's content into text and images.
 * Content is a string, or a non-empty array of parts:
 *   { type: 'text', text }
 *   { type: 'image_url', image_url: { url } } with a base64 data:image URL
 *   { type: 'image_file', image_file: { collection, id, field, name? } } or
 *     { type: 'image_file', image_file: { app, path } }: an image the
 *     instance already stores, which the proxy reads itself
 * Remote image URLs are rejected so the provider never fetches on our behalf.
 * A stored image becomes an image_url part with an empty url and a `file`
 * reference on its images entry; statFileImages and readFileImages fill it in.
 *
 * @param {unknown} messages
 * @returns {{ error: object } | { messages: Array<{role: string, content: string | object[], text: string, images: Array<{url: string, bytes: number, file?: object, part?: object}>}> }}
 */
function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return fail(400, 'bad_request', 'messages array required')
  }
  const out = []
  for (const msg of messages) {
    if (!msg || !ROLES.includes(msg.role)) {
      return fail(400, 'bad_request', 'each message needs role (system|user|assistant) and content')
    }
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content, text: msg.content, images: [] })
      continue
    }
    if (!Array.isArray(msg.content) || msg.content.length === 0) {
      return fail(400, 'bad_request', 'message content must be a string or a non-empty array of parts')
    }
    const parts = []
    const texts = []
    const images = []
    for (const part of msg.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        parts.push({ type: 'text', text: part.text })
        texts.push(part.text)
        continue
      }
      const file = fileRef(part)
      if (file) {
        const stored = { type: 'image_url', image_url: { url: '' } }
        parts.push(stored)
        images.push({ url: '', bytes: 0, file, part: stored })
        continue
      }
      const url = part && part.type === 'image_url' && part.image_url ? part.image_url.url : undefined
      const match = typeof url === 'string' ? IMAGE_URL.exec(url) : null
      if (!match) {
        return fail(
          400,
          'bad_request',
          'content parts are {type: "text", text}, {type: "image_url", image_url: {url}} with a base64 data:image/(jpeg|png|webp|gif) URL, or {type: "image_file", image_file: {collection, id, field}} for a stored image'
        )
      }
      const b64 = match[2]
      const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
      parts.push({ type: 'image_url', image_url: { url } })
      images.push({ url, bytes: Math.floor((b64.length * 3) / 4) - padding })
    }
    out.push({ role: msg.role, content: parts, text: texts.join('\n'), images })
  }
  return { messages: out }
}

const allImages = (messages) => messages.reduce((all, msg) => all.concat(msg.images), [])

const tooManyImages = (policy, appName) =>
  fail(
    403,
    'images_not_allowed',
    policy.maxImages
      ? `app "${appName}" allows at most ${policy.maxImages} image(s) per request`
      : `app "${appName}" does not accept images (add "maxImages" to its cubby.json ai block)`
  )

/**
 * Look up every stored image (image_file part) without reading it: `stat`
 * answers { key, size, type } or { error } for one reference. The image
 * count is checked first, so a request over the limit costs no lookups.
 * Sizes land on the images entries, where checkContent reads them.
 *
 * @param {Array<{images: object[]}>} messages from normalizeMessages
 * @param {object} policy from parseAiPolicy
 * @param {string} appName for error messages
 * @param {(ref: object) => object} stat lib/files.js statImage, bound to the request
 * @returns {{ error: object } | null}
 */
function statFileImages(messages, policy, appName, stat) {
  const images = allImages(messages)
  if (!images.some((image) => image.file)) return null
  if (images.length > policy.maxImages) return tooManyImages(policy, appName)
  for (const image of images) {
    if (!image.file) continue
    const found = stat(image.file)
    if (found.error) return found
    image.bytes = found.size
    image.handle = found
  }
  return null
}

/**
 * Read every stored image and put its data URL into the message part the
 * provider will see. `read` answers the URL for one handle from `stat`.
 *
 * @param {Array<{images: object[]}>} messages after statFileImages
 * @param {(handle: object) => string} read lib/files.js readImage, bound to the app
 */
function readFileImages(messages, read) {
  for (const image of allImages(messages)) {
    if (!image.handle) continue
    image.url = read(image.handle)
    image.part.image_url.url = image.url
  }
}

/**
 * Enforce the policy's content limits, in order: image count, image size,
 * message count and text length (text only; image bytes have their own
 * cap), then per-role patterns against each message's joined text.
 *
 * @param {Array<{role: string, text: string, images: Array<{bytes: number}>}>} messages from normalizeMessages
 * @param {object} policy from parseAiPolicy
 * @param {string} appName for error messages
 * @returns {{ error: object } | null}
 */
function checkContent(messages, policy, appName) {
  const images = allImages(messages)
  if (images.length > policy.maxImages) return tooManyImages(policy, appName)
  if (images.some((image) => image.bytes > policy.maxImageBytes)) {
    return fail(413, 'image_too_large', `images must be at most ${policy.maxImageBytes} bytes`)
  }

  let totalChars = 0
  for (const msg of messages) totalChars += msg.text.length
  if (messages.length > policy.maxMessages || (policy.maxChars > 0 && totalChars > policy.maxChars)) {
    return fail(
      413,
      'content_too_long',
      `input exceeds the app's limits (max ${policy.maxMessages} messages, ${policy.maxChars} chars)`
    )
  }

  // When patterns are declared, every message's role needs an entry;
  // unlisted roles are rejected so nothing can be smuggled through an
  // unconstrained role.
  if (policy.messagePatterns) {
    for (const msg of messages) {
      const entry = policy.messagePatterns[msg.role]
      const patterns = Array.isArray(entry) ? entry : entry !== undefined ? [entry] : []
      const ok = patterns.some((pattern) => {
        try {
          return typeof pattern === 'string' && new RegExp(pattern).test(msg.text)
        } catch (err) {
          return false
        }
      })
      if (!ok) {
        return fail(403, 'content_not_allowed', `app "${appName}" does not permit this ${msg.role} message content`)
      }
    }
  }
  return null
}

/**
 * Resolve the caller's options against the policy into a fresh object, so
 * unknown keys never reach the provider. maxTokens is clamped to the app's
 * cap; reasoning must be an allowed effort level; webSearch must be enabled,
 * and its maxResults is clamped to the app's cap.
 *
 * @param {unknown} options
 * @param {object} policy from parseAiPolicy
 * @param {string} appName for error messages
 * @returns {{ error: object } | { options: {maxTokens: number, temperature?: number, reasoning?: string, webSearch?: {maxResults: number}} }}
 */
function resolveOptions(options, policy, appName) {
  const input = options && typeof options === 'object' ? options : {}
  const out = {
    maxTokens: Math.min(
      typeof input.maxTokens === 'number' && input.maxTokens > 0 ? input.maxTokens : policy.maxTokens,
      policy.maxTokens
    ),
  }
  if (typeof input.temperature === 'number') out.temperature = input.temperature

  if (input.reasoning !== undefined && input.reasoning !== null && input.reasoning !== false) {
    if (typeof input.reasoning !== 'string' || !policy.reasoning.includes(input.reasoning)) {
      return fail(
        403,
        'option_not_allowed',
        policy.reasoning.length
          ? `app "${appName}" allows reasoning effort: ${policy.reasoning.join(', ')}`
          : `app "${appName}" does not allow reasoning (add "reasoning" to its cubby.json ai block)`
      )
    }
    out.reasoning = input.reasoning
  }

  if (input.webSearch !== undefined && input.webSearch !== null && input.webSearch !== false) {
    if (!policy.webSearch) {
      return fail(
        403,
        'option_not_allowed',
        `app "${appName}" does not allow web search (add "webSearch" to its cubby.json ai block)`
      )
    }
    const cap = policy.webSearch.maxResults
    const asked = input.webSearch && typeof input.webSearch.maxResults === 'number' ? input.webSearch.maxResults : cap
    out.webSearch = { maxResults: Math.max(1, Math.min(cap, Math.floor(asked))) }
  }
  return { options: out }
}

module.exports = { normalizeMessages, statFileImages, readFileImages, checkContent, resolveOptions }

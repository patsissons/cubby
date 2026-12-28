// Base64 for the JSVM, which has neither btoa nor Buffer. Pure, so Node tests
// can call it. Bytes are read three at a time and written as two 12-bit table
// lookups, which keeps a 500 KB image under a quarter of a second in goja.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** @type {string[] | null} the two characters for every 12-bit value */
let pairs = null

function table() {
  if (!pairs) {
    pairs = new Array(4096)
    for (let i = 0; i < 4096; i++) pairs[i] = ALPHABET[i >> 6] + ALPHABET[i & 63]
  }
  return pairs
}

/**
 * @param {ArrayLike<number>} bytes a JS array, typed array or Go byte slice
 * @returns {string} standard padded base64
 */
function encode(bytes) {
  const t = table()
  const n = bytes.length
  const whole = n - (n % 3)
  const parts = []
  let run = ''
  for (let i = 0; i < whole; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    run += t[v >> 12] + t[v & 4095]
    // Flush in pieces so no single string concatenation grows without bound.
    if (run.length >= 8192) {
      parts.push(run)
      run = ''
    }
  }
  if (n - whole === 1) {
    const a = bytes[whole]
    run += ALPHABET[a >> 2] + ALPHABET[(a & 3) << 4] + '=='
  } else if (n - whole === 2) {
    const a = bytes[whole]
    const b = bytes[whole + 1]
    run += ALPHABET[a >> 2] + ALPHABET[((a & 3) << 4) | (b >> 4)] + ALPHABET[(b & 15) << 2] + '='
  }
  parts.push(run)
  return parts.join('')
}

module.exports = { encode }

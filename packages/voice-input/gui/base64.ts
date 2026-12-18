const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
/** Bytes per chunk; a multiple of 3, so only the last chunk is padded. */
const CHUNK = 3 * 8192

/** Standard, padded base64 of `bytes`. The desktop plugin runtime has no btoa or Buffer. */
export function base64(bytes: Uint8Array) {
  const parts: string[] = []

  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length)
    let out = ""

    for (let i = start; i < end; i += 3) {
      const two = i + 1 < end
      const three = i + 2 < end
      const n = (bytes[i] << 16) | ((two ? bytes[i + 1] : 0) << 8) | (three ? bytes[i + 2] : 0)

      out +=
        ALPHABET[(n >> 18) & 63] +
        ALPHABET[(n >> 12) & 63] +
        (two ? ALPHABET[(n >> 6) & 63] : "=") +
        (three ? ALPHABET[n & 63] : "=")
    }
    parts.push(out)
  }

  return parts.join("")
}

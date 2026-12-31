/** 文本字节解码：按 BOM / UTF-8 / GB18030 回退，避免中文 txt、csv 乱码。 */
export function decodeTextBytes(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2))
    for (let i = 0; i + 1 < body.length; i += 2) { const t = body[i]; body[i] = body[i + 1]; body[i + 1] = t }
    return body.toString('utf16le')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try { return new TextDecoder('gb18030').decode(bytes) } catch { return bytes.toString('utf8') }
  }
}

export function isTextMime(mime = '') {
  const m = String(mime || '').toLowerCase()
  return m.startsWith('text/') || m === 'application/json' || m === 'application/xml' || m === 'application/yaml' || m === 'application/javascript'
}

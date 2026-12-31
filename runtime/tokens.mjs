/**
 * 统一的 tokens 粗估口径：CJK 字符按 1 token，其他字符按 4 字符 ≈ 1 token。
 * 上下文压缩与请求输出上限共用同一套估算，避免两处口径不一致。
 */
import { isTextMime } from './text-decode.mjs'

const INLINE_IMAGE_MAX = 8 * 1024 * 1024
const INLINE_PDF_MAX = 2 * 1024 * 1024
const INLINE_TEXT_MAX = 120000
const RASTER_MIME_RE = /^image\/(png|jpe?g|gif|webp)$/

export function estimateTextTokens(text) {
  const s = String(text || '')
  let cjk = 0
  let other = 0
  for (const ch of s) {
    const code = ch.codePointAt(0)
    if (code >= 0x2e80) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 4)
}

export function estimateMessageTokens(m) {
  if (!m || typeof m !== 'object') return 0
  let n = 8
  n += estimateTextTokens(m.content || '')
  let blockTokens = 0
  if (Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length) {
    for (const b of m.reasoningBlocks) {
      blockTokens += estimateTextTokens(b?.text || '')
      blockTokens += estimateTextTokens(b?.signature || '')
    }
  }
  n += Math.max(blockTokens, estimateTextTokens(m.reasoning || '') + estimateTextTokens(m.reasoningSignature || ''))
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      n += estimateTextTokens(tc?.function?.name || '')
      n += estimateTextTokens(tc?.function?.arguments || '')
      n += 8
    }
  }
  if (Array.isArray(m.images)) n += m.images.filter((u) => typeof u === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(u)).length * 4000
  if (Array.isArray(m.files)) {
    for (const f of m.files) {
      n += f && f.mime === 'application/pdf' ? Math.max(100, Math.ceil(String(f.dataUrl || '').length / 4)) : 100
    }
  }
  // 附件在发送前才由 sessions.mjs 展开为图片/PDF/纯文本，这里按同样上限预留内联成本。
  if (Array.isArray(m.attachments)) {
    for (const a of m.attachments) {
      if (!a || typeof a !== 'object') continue
      const mime = String(a.mime || '').toLowerCase()
      const size = Number(a.size) || 0
      if (RASTER_MIME_RE.test(mime)) n += (size > 0 && size <= INLINE_IMAGE_MAX ? 4000 : 0) + 200
      else if (mime === 'application/pdf') n += (size > 0 && size <= INLINE_PDF_MAX ? Math.max(100, Math.ceil(size / 3)) : 0) + 200
      else if (isTextMime(mime)) n += Math.min(Math.max(size, 0), INLINE_TEXT_MAX) + 200
      else n += 200
    }
  }
  return n
}

export function estimateContextTokens({ system = '', messages = [], tools = [] } = {}) {
  let n = estimateTextTokens(system)
  for (const m of Array.isArray(messages) ? messages : []) n += estimateMessageTokens(m)
  if (Array.isArray(tools) && tools.length) n += estimateTextTokens(JSON.stringify(tools))
  return n
}

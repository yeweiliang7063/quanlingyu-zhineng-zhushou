/**
 * 上传附件：不限格式，只负责把前端传来的 data URL 校验、落盘到 工作区/附件/<会话id>/，
 * 并把元数据挂到用户消息上。原文件按字节原样保存，格式是否可读交给模型和工具处理。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { extname, join } from 'node:path'

export const MAX_ATTACHMENTS = 8
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

const MIME_BY_EXT = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.json': 'application/json', '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml', '.html': 'text/html', '.htm': 'text/html',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/typescript', '.py': 'text/x-python', '.ps1': 'text/plain',
  '.log': 'text/plain', '.ini': 'text/plain', '.sql': 'text/plain',
  '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.heic': 'image/heic', '.heif': 'image/heif',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rtf': 'application/rtf', '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed', '.tar': 'application/x-tar', '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.exe': 'application/vnd.microsoft.portable-executable', '.dll': 'application/octet-stream', '.psd': 'image/vnd.adobe.photoshop',
}

export function mimeFromName(name = '') {
  return MIME_BY_EXT[extname(String(name || '')).toLowerCase()] || 'application/octet-stream'
}

const RASTER_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
}

function matchesMagic(buf, mime) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false
  if (mime === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  if (mime === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  if (mime === 'image/gif') return buf.slice(0, 6).toString('ascii') === 'GIF87a' || buf.slice(0, 6).toString('ascii') === 'GIF89a'
  if (mime === 'image/webp') return buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP'
  return false
}

export function isRasterMime(mime) {
  const m = String(mime || '').toLowerCase()
  return m === 'image/png' || m === 'image/jpeg' || m === 'image/jpg' || m === 'image/gif' || m === 'image/webp'
}

export function matchesRasterMagic(buf, mime) {
  const m = String(mime || '').toLowerCase().replace('image/jpg', 'image/jpeg')
  return isRasterMime(m) && matchesMagic(buf, m)
}

/** 仅按扩展名与文件头双重判定光栅图片；伪造扩展名或 MIME 一律不内联。 */
export function detectRasterImageMime(buf, name = '') {
  const ext = extname(String(name || '')).toLowerCase()
  const mime = RASTER_BY_EXT[ext]
  if (!mime) return ''
  return matchesMagic(buf, mime) ? mime : ''
}

/** 服务端响应统一使用由文件名与内容判定的安全 MIME，不信任上传方传入的 MIME。 */
export function safeAttachmentServe(name, buf) {
  const inlineMime = detectRasterImageMime(buf, name)
  if (inlineMime) return { mime: inlineMime, inline: true }
  return { mime: 'application/octet-stream', inline: false }
}

export function safeAttachmentName(raw) {
  let name = String(raw || '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/\s+/g, ' ').trim()
  if (!name || name === '.' || name === '..') name = 'file'
  if (name.length > 100) {
    const ext = extname(name).slice(0, 20)
    name = name.slice(0, 100 - ext.length) + ext
  }
  return name
}

function parseDataUrl(url, fallbackName) {
  const s = String(url || '')
  if (!s.startsWith('data:')) return { error: '附件数据格式不正确' }
  const comma = s.indexOf(',')
  if (comma < 0) return { error: '附件数据格式不正确' }
  const head = s.slice(5, comma).split(';')
  if (!head.slice(1).includes('base64')) return { error: '附件数据必须为 base64 编码' }
  const headMime = String(head[0] || '').trim().toLowerCase().replace('image/jpg', 'image/jpeg')
  const data = s.slice(comma + 1).replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 === 1) return { error: '附件数据损坏' }
  const buf = Buffer.from(data, 'base64')
  const ext = extname(String(fallbackName || '')).toLowerCase()
  let mime = mimeFromName(fallbackName)
  if (RASTER_BY_EXT[ext]) mime = matchesMagic(buf, RASTER_BY_EXT[ext]) ? RASTER_BY_EXT[ext] : 'application/octet-stream'
  else if (!ext && isRasterMime(headMime)) mime = matchesMagic(buf, headMime) ? headMime : 'application/octet-stream'
  return { mime, buf }
}

/** 解析聊天请求里的 attachments（新格式 [{name,mime,dataUrl}]）和 images（旧格式 dataUrl 或 {dataUrl}），不限制任何文件格式。 */
export function parseAttachmentInputs(rawAttachments, rawImages) {
  const list = []
  if (Array.isArray(rawAttachments)) list.push(...rawAttachments.map((v) => ({ legacy: false, v })))
  if (Array.isArray(rawImages)) list.push(...rawImages.map((v) => ({ legacy: true, v })))
  if (list.length > MAX_ATTACHMENTS) return { error: `一次最多发送 ${MAX_ATTACHMENTS} 个附件` }
  const items = []
  for (let i = 0; i < list.length; i += 1) {
    const { legacy, v } = list[i]
    let url
    let name
    if (typeof v === 'string') {
      url = v
      name = legacy ? `图片-${i + 1}` : `附件-${i + 1}`
    } else if (v && typeof v === 'object') {
      url = v.dataUrl || v.url || ''
      name = v.name || (legacy ? `图片-${i + 1}` : `附件-${i + 1}`)
    } else {
      return { error: '附件数据格式不正确' }
    }
    const safeName = safeAttachmentName(name)
    const parsed = parseDataUrl(url, safeName)
    if (parsed.error) return { error: parsed.error }
    if (parsed.buf.length > MAX_ATTACHMENT_BYTES) {
      return { error: `单个附件不能超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB：${safeName}` }
    }
    items.push({ name: safeName, mime: parsed.mime, size: parsed.buf.length, buf: parsed.buf })
  }
  return { attachments: items }
}

export function saveAttachments(workspaceDir, sessionId, items) {
  if (!items.length) return []
  const dir = join(workspaceDir, '附件', sessionId)
  mkdirSync(dir, { recursive: true })
  const out = []
  for (const it of items) {
    const stamp = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const file = `${stamp}-${it.name}`
    const abs = join(dir, file)
    writeFileSync(abs, it.buf)
    out.push({ name: it.name, mime: it.mime, size: it.size, file, path: abs })
  }
  return out
}

export function readAttachmentDataUrl(att) {
  try {
    if (!att || typeof att !== 'object') return null
    if (att.path && existsSync(att.path)) {
      const buf = readFileSync(att.path)
      return `data:${att.mime || mimeFromName(att.name)};base64,${buf.toString('base64')}`
    }
  } catch { /* 文件读不到时返回 null，由调用方决定如何提示 */ }
  if (typeof att.dataUrl === 'string' && att.dataUrl.startsWith('data:')) return att.dataUrl
  return null
}

export function formatBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}
/**
 * 纯 Node 办公软件文档引擎（零第三方依赖）：
 * - 内置 zlib 实现 ZIP 读写与 CRC32
 * - 保原始命名空间与属性名的 XML 树解析/序列化（支持 Word 文档替换后无损回写）
 * - 生成/读取 .docx / .xlsx / .pptx，支持公式、表格、多工作表、16:9 幻灯片
 * - 生成 Windows PowerShell STA 脚本：探测本机 Office/WPS/LibreOffice、驱动 COM 导出 PDF/转换格式
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

/* ---------- 工作区路径安全 ---------- */

export function safeWorkspacePath(wsDir, rawPath, { forWrite = false } = {}) {
  const ws = path.resolve(String(wsDir || process.cwd()))
  const raw = String(rawPath || '').trim()
  if (!raw) throw new Error('缺少文件路径 path 参数')
  const abs = path.resolve(path.isAbsolute(raw) ? raw : path.join(ws, raw))
  const rel = path.relative(ws, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径越界，必须位于工作区内：${raw}`)
  if (/secrets\.(dat|json)|\.session-token|\.server\.lock/i.test(rel)) throw new Error('禁止访问密钥或令牌文件')
  const realWs = realpathSync(ws)
  let cur = abs
  while (!existsSync(cur)) {
    const next = path.dirname(cur)
    if (next === cur) break
    cur = next
  }
  const realCur = realpathSync(cur)
  const relReal = path.relative(realWs, realCur)
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) throw new Error(`路径经链接指向工作区外，已拒绝：${raw}`)
  if (!forWrite && (!existsSync(abs) || !statSync(abs).isFile())) throw new Error(`工作区内找不到该文件：${raw}`)
  return abs
}

/* ---------- ZIP（CRC32 + deflateRaw） ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

const DOS_DATE = (46 << 9) | (1 << 5) | 1 // 2026-01-01，固定时间保证产物字节稳定

export function zipWrite(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const item of entries) {
    const nameBuf = Buffer.from(String(item.name).replace(/\\/g, '/'), 'utf8')
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data), 'utf8')
    const comp = deflateRawSync(raw, { level: 6 })
    const crc = crc32(raw)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0x0800, 6)
    lh.writeUInt16LE(8, 8)
    lh.writeUInt16LE(0, 10)
    lh.writeUInt16LE(DOS_DATE, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(raw.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    locals.push(lh, nameBuf, comp)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt16LE(0, 12)
    ch.writeUInt16LE(DOS_DATE, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(raw.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    centrals.push(ch, nameBuf)
    offset += lh.length + nameBuf.length + comp.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

export function zipRead(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('文件不是有效的 Office/ZIP 文件')
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('未找到 ZIP 目录（文件损坏或非 Office 格式）')
  const total = buf.readUInt16LE(eocd + 10)
  let pos = buf.readUInt32LE(eocd + 16)
  const map = new Map()
  for (let n = 0; n < total; n += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中央目录损坏')
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOff = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (uncompSize > 128 * 1024 * 1024) throw new Error(`压缩包内文件过大（疑似异常压缩包）：${name}`)
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏')
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const comp = buf.subarray(dataStart, dataStart + compSize)
    const raw = method === 8 ? inflateRawSync(comp) : method === 0 ? Buffer.from(comp) : null
    if (!raw) throw new Error(`不支持的压缩方式 ${method}：${name}`)
    map.set(name, raw)
  }
  return map
}

/* ---------- XML 树解析 / 序列化（保留 rawTag 与原始属性名） ---------- */

export function xmlEscape(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function xmlEscapeAttr(s) {
  return xmlEscape(s).replace(/"/g, '&quot;')
}

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent) => {
    if (ent === 'amp') return '&'
    if (ent === 'lt') return '<'
    if (ent === 'gt') return '>'
    if (ent === 'quot') return '"'
    if (ent === 'apos') return "'"
    const code = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : ''
  })
}

const localOf = (name) => {
  const i = name.indexOf(':')
  return i >= 0 ? name.slice(i + 1) : name
}

const mkText = (text) => ({ tag: '#text', rawTag: '#text', attrs: {}, children: [], text })

export function parseXml(xml) {
  const src = String(xml).toString().replace(/^\uFEFF/, '')
  const root = { tag: '#root', rawTag: '#root', attrs: {}, children: [], text: '' }
  const stack = [root]
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?([\s\S]*?)\?>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/g
  let last = 0
  let m
  const pushText = (t) => { if (t) stack[stack.length - 1].children.push(mkText(t)) }
  while ((m = tokenRe.exec(src))) {
    if (m.index > last) pushText(decodeEntities(src.slice(last, m.index)))
    last = tokenRe.lastIndex
    const full = m[0]
    if (m[1] !== undefined) { pushText(m[1]); continue }
    if (full.startsWith('<?')) { if (m[2] && m[2].startsWith('xml')) root.xmlDecl = full; continue }
    if (full.startsWith('<!')) continue
    if (m[3]) {
      const closeName = m[3]
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].rawTag === closeName) { stack.length = i; break }
      }
      continue
    }
    const rawTag = m[4]
    const node = { tag: localOf(rawTag), rawTag, attrs: {}, children: [], text: '' }
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let am
    const attrSrc = m[5] || ''
    while ((am = attrRe.exec(attrSrc))) {
      node.attrs[am[1]] = decodeEntities(am[2] !== undefined ? am[2] : am[3])
    }
    stack[stack.length - 1].children.push(node)
    if (!m[6]) stack.push(node)
  }
  if (last < src.length) pushText(decodeEntities(src.slice(last)))
  return root
}

export function serializeXml(node) {
  if (node.tag === '#text') return xmlEscape(node.text)
  if (node.tag === '#root') return (node.xmlDecl || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>') + node.children.map(serializeXml).join('')
  const attrs = Object.entries(node.attrs).map(([k, v]) => ` ${k}="${xmlEscapeAttr(v)}"`).join('')
  const inner = node.children.map(serializeXml).join('')
  return inner ? `<${node.rawTag}${attrs}>${inner}</${node.rawTag}>` : `<${node.rawTag}${attrs}/>`
}

export function attrOf(node, name) {
  if (!node || !node.attrs) return undefined
  if (node.attrs[name] !== undefined) return node.attrs[name]
  const key = Object.keys(node.attrs).find((k) => localOf(k) === name)
  return key ? node.attrs[key] : undefined
}

export function textContent(node) {
  if (!node) return ''
  if (node.tag === '#text') return node.text || ''
  return (node.children || []).map(textContent).join('')
}

export function child(node, tag) {
  return (node?.children || []).find((c) => c.tag === tag) || null
}

export function children(node, tag) {
  return (node?.children || []).filter((c) => c.tag === tag)
}

export function descendants(node, tag) {
  const out = []
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c.tag === tag) out.push(c)
      if (c.tag !== '#text') walk(c)
    }
  }
  if (node) walk(node)
  return out
}

function setNodeText(node, value) {
  node.children = value ? [mkText(value)] : []
}

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

/* ---------- Word .docx ---------- */

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const HALF_FONT_BODY = 24
const HEADING_STYLE_NAMES = { heading1: 'heading 1', heading2: 'heading 2', heading3: 'heading 3' }

function wRun(text, { bold = false, font = '宋体', sz = HALF_FONT_BODY, color = '' } = {}) {
  const rPr = `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}"/>${bold ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`
  return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`
}

function wPStyled(text, o = {}) {
  const font = o.font || '宋体'
  const sz = o.sizePt ? Math.round(Number(o.sizePt) * 2) : HALF_FONT_BODY
  const align = o.align ? `<w:jc w:val="${o.align}"/>` : ''
  const indent = o.firstLineChars ? `<w:ind w:firstLineChars="${o.firstLineChars}"/>` : (o.indentLeft ? `<w:ind w:left="${o.indentLeft}" w:hanging="210"/>` : '')
  const spacing = o.linePt
    ? `<w:spacing w:before="${o.spaceBefore || 0}" w:after="${o.spaceAfter ?? 0}" w:line="${Math.round(Number(o.linePt) * 20)}" w:lineRule="exact"/>`
    : `<w:spacing w:before="${o.spaceBefore ?? 60}" w:after="${o.spaceAfter ?? 60}" w:line="${o.lineMultiple || 360}" w:lineRule="auto"/>`
  const pBdr = o.borderBottom ? `<w:pBdr><w:bottom w:val="single" w:sz="${o.borderBottom.size || 24}" w:space="4" w:color="${o.borderBottom.color || 'C00000'}"/></w:pBdr>` : ''
  const pPr = `<w:pPr>${o.style ? `<w:pStyle w:val="${o.style}"/>` : ''}${pBdr}${spacing}${indent}${align}</w:pPr>`
  const rPr = `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}"/>${o.bold ? '<w:b/>' : ''}${o.color ? `<w:color w:val="${o.color}"/>` : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`
  return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`
}

export function buildGovdocDocx({ issuer = '', docNumber = '', title = '', recipients = '', blocks = [], signoff = '', dateText = '', cc = '', printer = '' } = {}) {
  const normDate = (s) => {
    const m = String(s || '').trim().match(/^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?$/)
    return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : String(s || '')
  }
  const parts = []
  if (issuer) parts.push(wPStyled(`${issuer}文件`, { font: '黑体', sizePt: 36, color: 'C00000', bold: true, align: 'center', spaceBefore: 0, spaceAfter: 360, linePt: 46 }))
  if (docNumber) parts.push(wPStyled(String(docNumber).replace(/\[(\d{4})\]/g, '〔$1〕'), { font: '仿宋', sizePt: 16, align: 'center', spaceAfter: 120, linePt: 28.8 }))
  parts.push(wPStyled('', { borderBottom: { color: 'C00000', size: 28 }, spaceAfter: 240, linePt: 12 }))
  parts.push(wPStyled(title, { font: '黑体', sizePt: 22, bold: true, align: 'center', spaceBefore: 120, spaceAfter: 240, linePt: 32 }))
  if (recipients) parts.push(wPStyled(String(recipients).endsWith('：') || String(recipients).endsWith(':') ? String(recipients) : `${recipients}：`, { font: '仿宋', sizePt: 16, spaceAfter: 0, linePt: 28.8 }))
  for (const raw of blocks || []) {
    const b = typeof raw === 'string' ? { type: 'paragraph', text: raw } : (raw || {})
    const type = String(b.type || 'paragraph')
    if (type === 'heading1') parts.push(wPStyled(String(b.text || ''), { font: '黑体', sizePt: 16, firstLineChars: 200, linePt: 28.8 }))
    else if (type === 'heading2') parts.push(wPStyled(String(b.text || ''), { font: '楷体', sizePt: 16, firstLineChars: 200, linePt: 28.8 }))
    else if (type === 'heading3') parts.push(wPStyled(String(b.text || ''), { font: '仿宋', sizePt: 16, bold: true, firstLineChars: 200, linePt: 28.8 }))
    else if (type === 'bullets') for (const it of b.items || []) parts.push(wPStyled(`${it}`, { font: '仿宋', sizePt: 16, firstLineChars: 200, linePt: 28.8 }))
    else if (type === 'table') {
      const headers = Array.isArray(b.headers) ? b.headers.map(String) : []
      const rows = Array.isArray(b.rows) ? b.rows : []
      parts.push(wTable(headers, rows), wPStyled('', { linePt: 12 }))
    } else parts.push(wPStyled(String(b.text || ''), { font: '仿宋', sizePt: 16, firstLineChars: 200, linePt: 28.8 }))
  }
  if (signoff) parts.push(wPStyled(signoff, { font: '仿宋', sizePt: 16, align: 'right', spaceBefore: 240, linePt: 28.8 }))
  if (dateText) parts.push(wPStyled(normDate(dateText), { font: '仿宋', sizePt: 16, align: 'right', spaceAfter: 240, linePt: 28.8 }))
  if (cc || printer) {
    parts.push(wPStyled('', { borderBottom: { color: '333333', size: 6 }, spaceAfter: 0, linePt: 8 }))
    if (cc) parts.push(wPStyled(`抄送：${cc}`, { font: '仿宋', sizePt: 14, spaceAfter: 40, linePt: 24 }))
    if (printer) parts.push(wPStyled(printer, { font: '仿宋', sizePt: 14, align: 'right', spaceAfter: 0, linePt: 24 }))
  }
  return packDocx(parts, { title, marginsCm: { top: 3.7, bottom: 3.5, left: 2.8, right: 2.6 } })
}

function wP(text, style = '', { align = '', pageBreakBefore = false, pageBreakRun = false, indentLeft = 0 } = {}) {
  const pPrParts = []
  if (style) pPrParts.push(`<w:pStyle w:val="${style}"/>`)
  if (pageBreakBefore) pPrParts.push('<w:pageBreakBefore/>')
  pPrParts.push('<w:spacing w:before="60" w:after="60" w:line="360" w:lineRule="auto"/>')
  if (indentLeft) pPrParts.push(`<w:ind w:left="${indentLeft}" w:hanging="210"/>`)
  if (align) pPrParts.push(`<w:jc w:val="${align}"/>`)
  const inner = pageBreakRun ? '<w:r><w:br w:type="page"/></w:r>' : wRun(text)
  return `<w:p><w:pPr>${pPrParts.join('')}</w:pPr>${inner}</w:p>`
}

function wTable(headers, rows) {
  const cols = headers.length || Math.max(1, ...rows.map((r) => r.length))
  const grid = Array.from({ length: cols }, () => `<w:gridCol w:w="${Math.floor(9360 / cols)}"/>`).join('')
  const borders = '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((k) => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join('') + '</w:tblBorders>'
  const tblPr = `<w:tblPr><w:tblW w:w="0" w:type="auto"/>${borders}<w:tblLayout w:type="fixed"/></w:tblPr>`
  const makeRow = (cells, isHeader) => {
    const padded = Array.from({ length: cols }, (_, i) => String(cells?.[i] ?? ''))
    const tcs = padded.map((val) => {
      const shade = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>' : ''
      const tcPr = `<w:tcPr><w:tcW w:w="${Math.floor(9360 / cols)}" w:type="dxa"/>${shade}<w:vAlign w:val="center"/></w:tcPr>`
      const run = isHeader ? `<w:r><w:rPr><w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体"/><w:b/><w:sz w:val="${HALF_FONT_BODY}"/></w:rPr><w:t xml:space="preserve">${xmlEscape(val)}</w:t></w:r>` : wRun(val)
      return `<w:tc>${tcPr}<w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>${run}</w:p></w:tc>`
    }).join('')
    return `<w:tr>${isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${tcs}</w:tr>`
  }
  return `<w:tbl>${tblPr}<w:tblGrid>${grid}</w:tblGrid>${makeRow(headers, true)}${rows.map((r) => makeRow(r, false)).join('')}</w:tbl>`
}

function buildDocxStylesXml() {
  const rFontsBody = '<w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体" w:cs="宋体"/>'
  return `${XML_DECL}<w:styles xmlns:w="${W_NS}">
<w:docDefaults><w:rPrDefault><w:rPr>${rFontsBody}<w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:rPr>${rFontsBody}<w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:jc w:val="center"/><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体"/><w:b/><w:sz w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体"/><w:b/><w:color w:val="1F3864"/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体"/><w:b/><w:color w:val="1F3864"/><w:sz w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="60"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体"/><w:b/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>`
}

export function buildDocx({ title = '', blocks = [] } = {}) {
  const bodyParts = []
  if (title) bodyParts.push(wP(title, 'Title'))
  for (const raw of blocks) {
    const b = typeof raw === 'string' ? { type: 'paragraph', text: raw } : (raw || {})
    const type = String(b.type || 'paragraph').toLowerCase()
    if (type === 'heading1' || type === 'h1') bodyParts.push(wP(String(b.text ?? ''), 'Heading1'))
    else if (type === 'heading2' || type === 'h2') bodyParts.push(wP(String(b.text ?? ''), 'Heading2'))
    else if (type === 'heading3' || type === 'h3') bodyParts.push(wP(String(b.text ?? ''), 'Heading3'))
    else if (type === 'title') bodyParts.push(wP(String(b.text ?? ''), 'Title'))
    else if (type === 'bullets' || type === 'list') {
      for (const it of Array.isArray(b.items) ? b.items : []) bodyParts.push(wP(`• ${String(it)}`, '', { indentLeft: 420 }))
    } else if (type === 'table') {
      const headers = Array.isArray(b.headers) ? b.headers.map(String) : (Array.isArray(b.rows) && b.rows.length ? b.rows[0].map(String) : [])
      const rows = (Array.isArray(b.rows) ? b.rows : []).slice(Array.isArray(b.headers) ? 0 : 1)
      bodyParts.push(wTable(headers, rows))
      bodyParts.push(wP('', ''))
    } else if (type === 'pagebreak' || type === 'page_break') {
      bodyParts.push(wP('', '', { pageBreakRun: true }))
    } else {
      bodyParts.push(wP(String(b.text ?? '')))
    }
  }
  return packDocx(bodyParts, { title })
}

function packDocx(bodyParts, { title = '', marginsCm = { top: 2.54, bottom: 2.54, left: 2.54, right: 2.54 } } = {}) {
  const cm2twip = (v) => Math.round(Number(v) * 1440 / 2.54)
  const sectPr = `<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${cm2twip(marginsCm.top)}" w:right="${cm2twip(marginsCm.right)}" w:bottom="${cm2twip(marginsCm.bottom)}" w:left="${cm2twip(marginsCm.left)}" w:header="851" w:footer="851" w:gutter="0"/></w:sectPr>`
  const documentXml = `${XML_DECL}<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>${bodyParts.join('')}${sectPr}</w:body></w:document>`
  const footerXml = `${XML_DECL}<w:ftr xmlns:w="${W_NS}"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`
  const stylesXml = buildDocxStylesXml()
  const settingsXml = `${XML_DECL}<w:settings xmlns:w="${W_NS}"><w:updateFields w:val="true"/></w:settings>`
  const docRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/><Relationship Id="rIdFooter1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>`
  const rootRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`
  const contentTypes = `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`
  const coreXml = `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xmlEscape(title || '文档')}</dc:title><dc:language>zh-CN</dc:language></cp:coreProperties>`
  return zipWrite([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/settings.xml', data: settingsXml },
    { name: 'word/footer1.xml', data: footerXml },
    { name: 'word/_rels/document.xml.rels', data: docRels },
  ])
}

function loadDocxParts(buf) {
  const zip = zipRead(buf)
  const docRaw = zip.get('word/document.xml')
  if (!docRaw) throw new Error('不是有效的 .docx 文档（缺少 word/document.xml）')
  const docTree = parseXml(docRaw.toString('utf8'))
  const styleMap = new Map()
  const styleFontSet = new Set()
  const styleRaw = zip.get('word/styles.xml')
  if (styleRaw) {
    const st = parseXml(styleRaw.toString('utf8'))
    for (const s of descendants(st, 'style')) {
      const id = attrOf(s, 'styleId')
      const name = String(attrOf(child(s, 'name'), 'val') || '').toLowerCase()
      if (id) styleMap.set(String(id), name)
    }
    for (const rf of descendants(st, 'rFonts')) {
      for (const k of ['eastAsia', 'ascii', 'hAnsi']) { const v = attrOf(rf, k); if (v) styleFontSet.add(v) }
    }
  }
  return { zip, docTree, docRaw: docRaw.toString('utf8'), styleMap, styleFontSet }
}

function headingLevelOfP(p, styleMap) {
  const pPr = child(p, 'pPr')
  const sid = attrOf(child(pPr, 'pStyle'), 'val')
  const styleName = sid ? (styleMap.get(String(sid)) || String(sid).toLowerCase()) : ''
  const m = styleName.match(/heading\s*([1-3])|标题\s*([1-3])/)
  if (m) return Number(m[1] || m[2])
  const outline = attrOf(child(pPr, 'outlineLvl'), 'val')
  if (outline !== undefined && Number(outline) >= 0 && Number(outline) <= 2) return Number(outline) + 1
  if (styleName === 'title') return 0
  return -1
}

function paragraphPlainText(p) {
  const parts = []
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c.tag === 'pPr' || c.tag === 'rPr') continue
      if (c.tag === 't') parts.push(textContent(c))
      else if (c.tag === 'tab') parts.push('\t')
      else if (c.tag === 'br' || c.tag === 'cr') parts.push('\n')
      else walk(c)
    }
  }
  walk(p)
  return parts.join('')
}

function tableToMatrix(tbl) {
  return children(tbl, 'tr').map((tr) => children(tr, 'tc').map((tc) => children(tc, 'p').map(paragraphPlainText).filter(Boolean).join(' ') || textContent(tc).trim())).map((row) => row.map((v) => v.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')))
}

export function readDocx(buf) {
  const { docTree, styleMap, styleFontSet } = loadDocxParts(buf)
  const body = descendants(docTree, 'body')[0]
  if (!body) throw new Error('.docx 缺少正文 w:body')
  const mdLines = []
  let pCount = 0
  let tCount = 0
  const headings = []
  for (const node of body.children) {
    if (node.tag === 'p') {
      const t = paragraphPlainText(node).trim()
      if (!t) continue
      pCount += 1
      const lvl = headingLevelOfP(node, styleMap)
      if (lvl >= 1) { headings.push({ level: lvl, text: t }); mdLines.push(`${'#'.repeat(lvl)} ${t}`) }
      else if (lvl === 0) mdLines.push(`# ${t}`)
      else mdLines.push(t)
      mdLines.push('')
    } else if (node.tag === 'tbl') {
      const mat = tableToMatrix(node)
      tCount += 1
      if (mat.length) {
        const cols = Math.max(1, ...mat.map((r) => r.length))
        const norm = mat.map((r) => Array.from({ length: cols }, (_, i) => r[i] || ''))
        mdLines.push(`| ${norm[0].join(' | ')} |`, `|${norm[0].map(() => '---').join('|')}|`, ...norm.slice(1).map((r) => `| ${r.join(' | ')} |`), '')
      }
    }
  }
  const sect = descendants(body, 'sectPr').pop() || null
  const pgSz = sect ? child(sect, 'pgSz') : null
  const pgMar = sect ? child(sect, 'pgMar') : null
  const tw2cm = (v) => (v !== undefined ? Math.round((Number(v) / 567) * 100) / 100 : null)
  const fonts = new Set(styleFontSet)
  for (const rf of descendants(docTree, 'rFonts')) for (const k of ['eastAsia', 'ascii', 'hAnsi']) { const v = attrOf(rf, k); if (v) fonts.add(v) }
  const bodyFonts = new Set()
  for (const r of descendants(docTree, 'rPr')) {
    const rf = child(r, 'rFonts')
    if (rf) { const v = attrOf(rf, 'eastAsia') || attrOf(rf, 'ascii'); if (v) bodyFonts.add(v) }
  }
  return {
    text: mdLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    paragraphs: pCount,
    tables: tCount,
    headings,
    page: pgSz ? { widthCm: tw2cm(attrOf(pgSz, 'w')), heightCm: tw2cm(attrOf(pgSz, 'h')) } : null,
    marginsCm: pgMar ? { top: tw2cm(attrOf(pgMar, 'top')), bottom: tw2cm(attrOf(pgMar, 'bottom')), left: tw2cm(attrOf(pgMar, 'left')), right: tw2cm(attrOf(pgMar, 'right')) } : null,
    fonts: [...fonts].filter(Boolean),
    directFonts: [...bodyFonts],
  }
}

export function replaceDocxText(buf, replacements = []) {
  const { zip, docTree } = loadDocxParts(buf)
  const cleanReps = (Array.isArray(replacements) ? replacements : [])
    .map((r) => ({ from: String(r?.from ?? ''), to: String(r?.to ?? '') }))
    .filter((r) => r.from !== '')
  if (!cleanReps.length) throw new Error('replacements 不能为空（每项需含非空 from 与 to）')
  const counts = cleanReps.map((r) => ({ from: r.from, to: r.to, count: 0 }))
  const docPart = docTree.children.find((c) => c.tag === 'document') || docTree
  const paras = descendants(docPart, 'p')
  for (const p of paras) {
    const tNodes = descendants(p, 't')
    if (!tNodes.length) continue
    let full = tNodes.map((t) => textContent(t)).join('')
    let changed = false
    cleanReps.forEach((r, idx) => {
      if (!full.includes(r.from)) return
      const pieces = full.split(r.from)
      const hit = pieces.length - 1
      counts[idx].count += hit
      full = pieces.join(r.to)
      changed = true
    })
    if (changed) {
      setNodeText(tNodes[0], full)
      tNodes[0].attrs['xml:space'] = 'preserve'
      for (let i = 1; i < tNodes.length; i += 1) setNodeText(tNodes[i], '')
    }
  }
  const xmlOut = serializeXml(docTree)
  const entries = [...zip.entries()].map(([name, data]) => ({ name, data: name === 'word/document.xml' ? xmlOut : data }))
  return { buf: zipWrite(entries), counts, totalHits: counts.reduce((s, c) => s + c.count, 0) }
}

export function auditDocxStyle(buf) {
  const info = readDocx(buf)
  const issues = []
  const notes = []
  if (info.page) {
    const isA4Portrait = Math.abs(info.page.widthCm - 21) < 0.35 && Math.abs(info.page.heightCm - 29.7) < 0.35
    const isA4Landscape = Math.abs(info.page.widthCm - 29.7) < 0.35 && Math.abs(info.page.heightCm - 21) < 0.35
    if (isA4Portrait || isA4Landscape) notes.push(`纸张为 A4（${info.page.widthCm}cm × ${info.page.heightCm}cm）`)
    else issues.push(`纸张尺寸不是标准 A4：当前 ${info.page.widthCm}cm × ${info.page.heightCm}cm，正式文档建议改为 A4`)
  } else issues.push('未检测到页面尺寸设置（sectPr/pgSz），建议显式设置 A4')

  const stdFonts = new Set(['宋体', '仿宋', '黑体', '楷体', '仿宋_GB2312', '楷体_GB2312', '微软雅黑', 'Times New Roman', 'Calibri', 'Arial'])
  const artFontHints = /彩云|舒体|行楷|隶书|篆|艺术|华文琥珀|迷你简|Handel|Brush|Comic/i
  const nonStd = info.fonts.filter((f) => !stdFonts.has(f))
  const artFonts = info.fonts.filter((f) => artFontHints.test(f))
  if (artFonts.length) issues.push(`检测到异形/艺术字体风险：${artFonts.join('、')}，正式文档应改用宋体/仿宋/黑体`)
  else if (nonStd.length) notes.push(`正文/样式中出现标准公文四字体之外的字体：${nonStd.join('、')}（如为封面或图表标题可酌情保留，正文建议宋体/仿宋、标题黑体）`)
  else notes.push(`字体规范：${info.fonts.join('、') || '使用默认宋体'}`)

  if (info.marginsCm) {
    const { top, bottom, left, right } = info.marginsCm
    const vals = [top, bottom, left, right]
    if (vals.every((v) => v !== null && Math.abs(v - 2.54) < 0.2)) notes.push('页边距为标准 2.54cm（上下左右一致）')
    else notes.push(`页边距（cm）：上 ${top}、下 ${bottom}、左 ${left}、右 ${right}（公文/打印常用 2.54cm 左右，上 3.7/下 3.5 亦见于公文模板，按单位模板核对）`)
  }
  if (info.headings.length >= 2) {
    const levels = new Set(info.headings.map((h) => h.level))
    if (!levels.has(1) && info.headings.length) notes.push('使用了多级标题但未使用一级标题，检查标题层级是否从 H2/H3 起跳')
  } else if (info.paragraphs >= 8) {
    notes.push('正文段落较多但未检测到标准 Heading 1/2/3 样式标题（若标题只是手工加粗，后续自动目录无法识别）')
  }
  return { ...info, issues, notes }
}

/* ---------- Excel .xlsx ---------- */

function colLetter(n) {
  let s = ''
  let x = n
  while (x > 0) { const r = (x - 1) % 26; s = String.fromCharCode(65 + r) + s; x = Math.floor((x - 1) / 26) }
  return s
}

function cellColIndex(ref) {
  const m = String(ref || '').match(/^([A-Za-z]+)/)
  if (!m) return -1
  let n = 0
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

const X_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

function buildStylesXml() {
  return `${XML_DECL}<styleSheet xmlns="${X_NS}"><fonts count="2"><font><sz val="11"/><name val="宋体"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="黑体"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD0D7DE"/></left><right style="thin"><color rgb="FFD0D7DE"/></right><top style="thin"><color rgb="FFD0D7DE"/></top><bottom style="thin"><color rgb="FFD0D7DE"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`
}

export function buildXlsx({ sheets = [] } = {}) {
  if (!Array.isArray(sheets) || !sheets.length) throw new Error('sheets 不能为空')
  const usedNames = new Set()
  const cleanSheets = sheets.slice(0, 30).map((s, i) => {
    let name = String(s?.name || `Sheet${i + 1}`).replace(/[[\]:*?/\\]/g, '').trim().slice(0, 31) || `Sheet${i + 1}`
    const base = name
    let k = 2
    while (usedNames.has(name.toLowerCase())) name = `${base.slice(0, 28)}_${k++}`
    usedNames.add(name.toLowerCase())
    const rows = (Array.isArray(s?.rows) ? s.rows : []).slice(0, 50000).map((r) => Array.isArray(r) ? r.slice(0, 200) : [r])
    return { name, rows, colWidths: Array.isArray(s?.colWidths) ? s.colWidths : [] }
  })
  const parts = []
  const wbSheets = cleanSheets.map((s, i) => `<sheet name="${xmlEscapeAttr(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')
  const wbXml = `${XML_DECL}<workbook xmlns="${X_NS}" xmlns:r="${R_NS}"><sheets>${wbSheets}</sheets></workbook>`
  const wbRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${cleanSheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`
  const overrides = cleanSheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
  const ctXml = `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${overrides}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`
  const rootRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`
  const coreXml = `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>工作簿</dc:title></cp:coreProperties>`
  parts.push({ name: '[Content_Types].xml', data: ctXml }, { name: '_rels/.rels', data: rootRels }, { name: 'docProps/core.xml', data: coreXml }, { name: 'xl/workbook.xml', data: wbXml }, { name: 'xl/_rels/workbook.xml.rels', data: wbRels }, { name: 'xl/styles.xml', data: buildStylesXml() })

  cleanSheets.forEach((s, idx) => {
    const maxCols = Math.max(1, ...s.rows.map((r) => r.length))
    const widths = Array.from({ length: maxCols }, (_, c) => {
      const custom = Number(s.colWidths[c])
      if (Number.isFinite(custom) && custom >= 4 && custom <= 80) return custom
      let w = 10
      for (const row of s.rows.slice(0, 200)) {
        const v = row[c]
        const str = v === null || v === undefined ? '' : String(v)
        let len = 0
        for (const ch of str) len += ch.charCodeAt(0) > 255 ? 2 : 1
        w = Math.max(w, Math.min(42, len + 3))
      }
      return w
    })
    const colsXml = `<cols>${widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    const rowsXml = s.rows.map((row, rIdx) => {
      const cellsXml = row.map((val, cIdx) => {
        const ref = `${colLetter(cIdx + 1)}${rIdx + 1}`
        const style = rIdx === 0 ? ' s="1"' : ' s="2"'
        if (val === null || val === undefined || val === '') return `<c r="${ref}"${style}/>`
        if (typeof val === 'number' && Number.isFinite(val)) return `<c r="${ref}"${style}><v>${val}</v></c>`
        if (typeof val === 'boolean') return `<c r="${ref}"${style} t="b"><v>${val ? 1 : 0}</v></c>`
        const str = String(val)
        if (str.startsWith('=') && str.length > 1) return `<c r="${ref}"${style}><f>${xmlEscape(str.slice(1))}</f></c>`
        return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(str)}</t></is></c>`
      }).join('')
      return `<row r="${rIdx + 1}"${rIdx === 0 ? ' ht="24" customHeight="1"' : ''}>${cellsXml}</row>`
    }).join('')
    const lastRef = `${colLetter(maxCols)}${Math.max(1, s.rows.length)}`
    const sheetXml = `${XML_DECL}<worksheet xmlns="${X_NS}"><dimension ref="A1:${lastRef}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${colsXml}<sheetData>${rowsXml}</sheetData></worksheet>`
    parts.push({ name: `xl/worksheets/sheet${idx + 1}.xml`, data: sheetXml })
  })
  return zipWrite(parts)
}

export function readXlsx(buf, { sheetName = '', maxRows = 200, showFormulas = false } = {}) {
  const zip = zipRead(buf)
  const wbRaw = zip.get('xl/workbook.xml')
  if (!wbRaw) throw new Error('不是有效的 .xlsx 文件（缺少 xl/workbook.xml）')
  const wb = parseXml(wbRaw.toString('utf8'))
  const relsXml = zip.get('xl/_rels/workbook.xml.rels')
  const relMap = new Map()
  if (relsXml) {
    for (const r of descendants(parseXml(relsXml.toString('utf8')), 'Relationship')) {
      const id = attrOf(r, 'Id')
      let target = String(attrOf(r, 'Target') || '').replace(/\\/g, '/')
      if (target.startsWith('/')) target = target.slice(1)
      else target = path.posix.normalize(path.posix.join('xl', target))
      relMap.set(String(id), target)
    }
  }
  const sharedStrings = []
  const ssRaw = zip.get('xl/sharedStrings.xml')
  if (ssRaw) {
    const ss = parseXml(ssRaw.toString('utf8'))
    for (const si of descendants(ss, 'si')) sharedStrings.push(descendants(si, 't').map(textContent).join(''))
  }
  const allSheets = descendants(wb, 'sheet').map((sh) => ({ name: String(attrOf(sh, 'name') || ''), rid: String(attrOf(sh, 'id') || '') }))
  const wanted = sheetName ? allSheets.filter((s) => s.name === sheetName) : allSheets
  if (sheetName && !wanted.length) throw new Error(`工作簿中找不到工作表「${sheetName}」，现有工作表：${allSheets.map((s) => s.name).join('、')}`)
  const result = []
  for (const sh of wanted.slice(0, 20)) {
    const target = relMap.get(sh.rid)
    const raw = target ? zip.get(target) : null
    if (!raw) continue
    const ws = parseXml(raw.toString('utf8'))
    const parsedRows = []
    const numericCols = new Map()
    let totalRows = 0
    let maxColCount = 0
    for (const rowEl of descendants(ws, 'row')) {
      const cells = children(rowEl, 'c')
      const rowArr = []
      let sequential = 0
      for (const c of cells) {
        const ref = attrOf(c, 'r')
        const idx = ref ? cellColIndex(ref) : sequential
        sequential = idx + 1
        while (rowArr.length <= idx) rowArr.push('')
        const t = String(attrOf(c, 't') || '')
        const vNode = child(c, 'v')
        const vText = vNode ? textContent(vNode) : ''
        const fNode = child(c, 'f')
        const formula = fNode ? `=${textContent(fNode)}` : ''
        let val = ''
        if (t === 's') val = sharedStrings[Number(vText)] ?? ''
        else if (t === 'inlineStr') val = descendants(c, 't').map(textContent).join('')
        else if (t === 'b') val = vText === '1'
        else if (t === 'str') val = vText
        else if (t === 'e') val = vText || '#错误'
        else if (vText !== '') {
          const num = Number(vText)
          val = Number.isFinite(num) ? num : vText
        } else if (formula) val = ''
        rowArr[idx] = val
        if (typeof val === 'number' && Number.isFinite(val)) {
          if (!numericCols.has(idx)) numericCols.set(idx, [])
          numericCols.get(idx).push(val)
        }
        if (showFormulas && formula) rowArr[idx] = val === '' || val === 0 ? formula : `${formula}（缓存值：${val}）`
        if (!showFormulas && formula && (val === '' || val === undefined)) rowArr[idx] = formula
      }
      totalRows += 1
      maxColCount = Math.max(maxColCount, rowArr.length)
      if (parsedRows.length < maxRows) parsedRows.push(rowArr)
    }
    result.push({
      name: sh.name,
      totalRows,
      colCount: maxColCount,
      truncated: totalRows > parsedRows.length,
      rows: parsedRows,
      numericColumns: [...numericCols.entries()].map(([idx, vals]) => ({
        index: idx,
        columnLetter: colLetter(idx + 1),
        header: String(parsedRows[0]?.[idx] ?? ''),
        count: vals.length,
        sum: Math.round(vals.reduce((a, b) => a + b, 0) * 1000000) / 1000000,
        avg: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10000) / 10000,
        min: Math.min(...vals),
        max: Math.max(...vals),
      })),
    })
  }
  return result
}

export function renderXlsxMarkdown(sheets, previewLimit = Infinity) {
  const lines = []
  for (const s of sheets) {
    const shown = s.rows.slice(0, previewLimit)
    const truncated = s.totalRows > shown.length
    lines.push(`## 工作表：${s.name}（共 ${s.totalRows} 行、${s.colCount} 列${truncated ? `，仅展示前 ${shown.length} 行` : ''}）`)
    if (!shown.length) { lines.push('（空表）', ''); continue }
    const width = Math.min(30, Math.max(1, s.colCount))
    const fmt = (v) => String(v === null || v === undefined ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
    lines.push(`| ${Array.from({ length: width }, (_, i) => fmt(shown[0]?.[i] ?? '') || `列${colLetter(i + 1)}`).join(' | ')} |`)
    lines.push(`|${Array.from({ length: width }, () => '---').join('|')}|`)
    for (const r of shown.slice(1)) lines.push(`| ${Array.from({ length: width }, (_, i) => fmt(r[i])).join(' | ')} |`)
    lines.push('')
  }
  return lines.join('\n')
}

/* ---------- PowerPoint .pptx ---------- */

const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'

function slideXmlBg() {
  return `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
}

const SP_TREE_HEADER = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`

function textShape(id, name, x, y, cx, cy, paragraphsXml, { fillHex = '' } = {}) {
  const fill = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : '<a:noFill/>'
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xmlEscapeAttr(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" anchor="t"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphsXml}</p:txBody></p:sp>`
}

function paraXml(text, { sz = 2000, bold = false, color = '333333', font = '宋体', align = 'l', spaceAfter = 800 } = {}) {
  return `<a:p><a:pPr algn="${align}"><a:spcAft><a:spcPts val="${spaceAfter}"/></a:spcAft></a:pPr><a:r><a:rPr lang="zh-CN" altLang="en-US" sz="${sz}"${bold ? ' b="1"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="${font}"/><a:ea typeface="${font}"/></a:rPr><a:t>${xmlEscape(text)}</a:t></a:r><a:endParaRPr lang="zh-CN" dirty="0"/></a:p>`
}

function buildThemeXml(themeHex) {
  return `${XML_DECL}<a:theme xmlns:a="${A_NS}" name="OfficeTheme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2><a:accent1><a:srgbClr val="${themeHex}"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="4472C4"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="黑体"/><a:ea typeface="黑体"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="宋体"/><a:ea typeface="宋体"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`
}

export function buildPptx({ title = '', slides = [], themeColor = '1F4E79' } = {}) {
  const hex = String(themeColor || '1F4E79').replace(/^#/, '').toUpperCase()
  const themeHex = /^[0-9A-F]{6}$/.test(hex) ? hex : '1F4E79'
  const slideList = Array.isArray(slides) && slides.length ? slides.slice(0, 80) : [{ title: title || '未命名演示文稿', subtitle: '' }]
  const N = slideList.length

  const presentationXml = `${XML_DECL}<p:presentation xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideList.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`
  const presRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${slideList.map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('')}</Relationships>`
  const masterXml = `${XML_DECL}<p:sldMaster xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld>${slideXmlBg()}<p:spTree>${SP_TREE_HEADER}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="3200" b="1"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="342900" indent="-285750"><a:buChar char="•"/><a:defRPr sz="2000"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`
  const masterRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`
  const layoutXml = `${XML_DECL}<p:sldLayout xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}" type="blank" preserve="1"><p:cSld name="空白"><p:spTree>${SP_TREE_HEADER}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`
  const layoutRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`

  const slideFiles = slideList.map((raw, idx) => {
    const s = raw || {}
    const st = String(s.title || `第 ${idx + 1} 页`)
    const bullets = Array.isArray(s.bullets) ? s.bullets.map(String).filter((b) => b.trim()) : []
    const subtitle = String(s.subtitle || s.subTitle || '')
    let shapes = ''
    if (!bullets.length) {
      shapes += textShape(2, 'Title', 914400, 2100000, 10363200, 1200000, paraXml(st, { sz: 4000, bold: true, color: themeHex, font: '黑体', align: 'ctr', spaceAfter: 400 }))
      if (subtitle) shapes += textShape(3, 'Subtitle', 1219200, 3450000, 9753600, 900000, paraXml(subtitle, { sz: 2000, color: '4B5563', align: 'ctr' }))
      shapes += textShape(4, 'AccentBar', 4876800, 1950000, 2438400, 80000, paraXml('', { sz: 100 }), { fillHex: themeHex })
    } else {
      shapes += textShape(2, 'Title', 548640, 320040, 11155680, 850000, paraXml(st, { sz: 2800, bold: true, color: themeHex, font: '黑体' }))
      shapes += textShape(3, 'AccentBar', 548640, 1140000, 1500000, 60000, paraXml('', { sz: 100 }), { fillHex: themeHex })
      const bodyXml = bullets.map((b, i) => paraXml(`${i + 1}. ${b}`)).join('')
      shapes += textShape(4, 'Body', 731520, 1350000, 10800000, 4950000, bodyXml)
    }
    const xml = `${XML_DECL}<p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree>${SP_TREE_HEADER}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    const rels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`
    return [
      { name: `ppt/slides/slide${idx + 1}.xml`, data: xml },
      { name: `ppt/slides/_rels/slide${idx + 1}.xml.rels`, data: rels },
    ]
  }).flat()

  const slideOverrides = slideList.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('')
  const ctXml = `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${slideOverrides}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`
  const rootRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`
  const coreXml = `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xmlEscape(title || slideList[0]?.title || '演示文稿')}</dc:title></cp:coreProperties>`
  return zipWrite([
    { name: '[Content_Types].xml', data: ctXml },
    { name: '_rels/.rels', data: rootRels },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'ppt/presentation.xml', data: presentationXml },
    { name: 'ppt/_rels/presentation.xml.rels', data: presRels },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: masterXml },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: masterRels },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: layoutXml },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: layoutRels },
    { name: 'ppt/theme/theme1.xml', data: buildThemeXml(themeHex) },
    ...slideFiles,
  ])
}

export function readPptx(buf) {
  const zip = zipRead(buf)
  const slideNames = [...zip.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
  if (!slideNames.length) throw new Error('不是有效的 .pptx 文件（未找到 ppt/slides/slideN.xml）')
  const out = []
  for (const name of slideNames) {
    const tree = parseXml(zip.get(name).toString('utf8'))
    const blocks = []
    for (const sp of descendants(tree, 'sp')) {
      const tx = child(sp, 'txBody')
      if (!tx) continue
      const lines = children(tx, 'p').map((p) => descendants(p, 't').map(textContent).join('').trim()).filter(Boolean)
      if (lines.length) blocks.push(lines.join('\n'))
    }
    const first = blocks[0] || ''
    const nl = first.indexOf('\n')
    out.push({ index: out.length + 1, title: nl >= 0 ? first.slice(0, nl) : first, text: blocks.join('\n\n') })
  }
  return out
}

/* ---------- 本机办公软件（MS Office / WPS / LibreOffice）探测与 COM 转换 ---------- */

const OFFICE_PROG_IDS = [
  { app: 'Microsoft Word', progid: 'Word.Application', kind: '文字处理', exts: '.doc / .docx / .wps / .rtf' },
  { app: 'Microsoft Excel', progid: 'Excel.Application', kind: '电子表格', exts: '.xls / .xlsx / .csv / .et' },
  { app: 'Microsoft PowerPoint', progid: 'PowerPoint.Application', kind: '演示文稿', exts: '.ppt / .pptx / .dps' },
  { app: 'WPS 文字', progid: 'KWPS.Application', kind: 'WPS 文字处理', exts: '.doc / .docx / .wps' },
  { app: 'WPS 表格', progid: 'KET.Application', kind: 'WPS 电子表格', exts: '.xls / .xlsx / .et' },
  { app: 'WPS 演示', progid: 'KWPP.Application', kind: 'WPS 演示文稿', exts: '.ppt / .pptx / .dps' },
]

export function buildOfficeProbeScript() {
  const rows = OFFICE_PROG_IDS.map((x) => `@{ app = '${x.app}'; progid = '${x.progid}'; kind = '${x.kind}'; exts = '${x.exts}'; comRegistered = (Test-Path ('Registry::HKEY_CLASSES_ROOT\\' + '${x.progid}')) }`).join('\n')
  return `
$ErrorActionPreference = 'SilentlyContinue'
$items = @(
${rows}
)
$sofficeCmd = Get-Command soffice -ErrorAction SilentlyContinue
$sofficePaths = @('C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe')
if ($sofficeCmd) { $sofficePaths = @($sofficeCmd.Source) + $sofficePaths }
$sofficeFound = $false
foreach ($p in $sofficePaths) { if (Test-Path $p) { $sofficeFound = $true; break } }
[pscustomobject]@{ items = $items; libreOffice = $sofficeFound } | ConvertTo-Json -Depth 4 -Compress
`
}

export function buildOfficeConvertScript({ srcAbs, dstAbs }) {
  const src = String(srcAbs).replace(/'/g, "''")
  const dst = String(dstAbs).replace(/'/g, "''")
  return `
$ErrorActionPreference = 'Stop'
$src = '${src}'
$dst = '${dst}'
$srcExt = [System.IO.Path]::GetExtension($src).ToLowerInvariant()
$dstExt = [System.IO.Path]::GetExtension($dst).ToLowerInvariant()
if (-not (Test-Path -LiteralPath $src)) { throw "源文件不存在：$src" }
$kind = ''
if ($srcExt -in @('.doc', '.docx', '.wps', '.rtf', '.odt')) { $kind = 'word' }
elseif ($srcExt -in @('.xls', '.xlsx', '.csv', '.et', '.ods')) { $kind = 'excel' }
elseif ($srcExt -in @('.ppt', '.pptx', '.dps', '.odp')) { $kind = 'ppt' }
else { throw "不支持的源文件扩展名：$srcExt" }
if ($kind -eq 'word' -and $dstExt -notin @('.pdf', '.docx')) { throw '文字文档仅支持导出 .pdf 或转换为 .docx' }
if ($kind -eq 'excel' -and $dstExt -notin @('.pdf', '.xlsx')) { throw '表格仅支持导出 .pdf 或转换为 .xlsx' }
if ($kind -eq 'ppt' -and $dstExt -notin @('.pdf', '.pptx')) { throw '演示文稿仅支持导出 .pdf 或转换为 .pptx' }

function Get-ComApp($progIds) {
  foreach ($id in $progIds) {
    if (Test-Path ('Registry::HKEY_CLASSES_ROOT\\' + $id)) {
      try {
        $app = New-Object -ComObject $id -ErrorAction Stop
        return @{ app = $app; id = $id }
      } catch { }
    }
  }
  return $null
}

$convertedBy = ''
try {
  if ($kind -eq 'word') {
    $hit = Get-ComApp @('Word.Application', 'KWPS.Application', 'wps.Application')
    if ($hit) {
      $app = $hit.app
      try {
        $app.Visible = $false
        try { $app.DisplayAlerts = 0 } catch { }
        $doc = $app.Documents.Open($src, $false, $true)
        try {
          if ($dstExt -eq '.pdf') {
            try { $doc.ExportAsFixedFormat($dst, 17) } catch { $doc.SaveAs($dst, 17) }
          } else {
            try { $doc.SaveAs2($dst, 16) } catch { $doc.SaveAs($dst, 16) }
          }
        } finally { $doc.Close(0) }
        $convertedBy = $hit.id
      } finally { try { $app.Quit() } catch { } }
    }
  } elseif ($kind -eq 'excel') {
    $hit = Get-ComApp @('Excel.Application', 'KET.Application', 'et.Application')
    if ($hit) {
      $app = $hit.app
      try {
        $app.Visible = $false
        try { $app.DisplayAlerts = $false } catch { }
        $wb = $app.Workbooks.Open($src, 0, $true)
        try {
          if ($dstExt -eq '.pdf') {
            try { $wb.ExportAsFixedFormat(0, $dst) } catch { $wb.SaveAs($dst, 57) }
          } else {
            $wb.SaveAs($dst, 51)
          }
        } finally { $wb.Close($false) }
        $convertedBy = $hit.id
      } finally { try { $app.Quit() } catch { } }
    }
  } else {
    $hit = Get-ComApp @('PowerPoint.Application', 'KWPP.Application', 'wpp.Application')
    if ($hit) {
      $app = $hit.app
      try {
        try { $app.Visible = $true } catch { }
        $pres = $app.Presentations.Open($src, $true, $false, $true)
        try {
          if ($dstExt -eq '.pdf') {
            try { $pres.SaveAs($dst, 32) } catch { $pres.ExportAsFixedFormat($dst, 2) }
          } else {
            $pres.SaveAs($dst, 24)
          }
        } finally { $pres.Close() }
        $convertedBy = $hit.id
      } finally { try { $app.Quit() } catch { } }
    }
  }
  if ($convertedBy -and (Test-Path -LiteralPath $dst) -and (Get-Item -LiteralPath $dst).Length -gt 0) {
    Write-Output ("OK\t" + $convertedBy + "\t" + $dst)
    exit 0
  }

  $soffice = $null
  $cmd = Get-Command soffice -ErrorAction SilentlyContinue
  if ($cmd) { $soffice = $cmd.Source }
  if (-not $soffice) {
    foreach ($p in @('C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe')) {
      if (Test-Path -LiteralPath $p) { $soffice = $p; break }
    }
  }
  if ($soffice) {
    $outDir = [System.IO.Path]::GetDirectoryName($dst)
    & $soffice --headless --norestore --convert-to $dstExt.TrimStart('.') --outdir $outDir $src | Out-Null
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $dst) -and (Get-Item -LiteralPath $dst).Length -gt 0) {
      Write-Output ("OK\tLibreOffice\t" + $dst)
      exit 0
    }
  }
  [Console]::Error.WriteLine('本机未检测到可用的 Microsoft Office / WPS COM 组件或 LibreOffice，无法自动导出。源文件仍可直接双击用办公软件打开。')
  exit 1
} finally {
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
`
}

export function validatePptxStructure(buf) {
  const zip = zipRead(buf)
  const need = ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml', 'ppt/slideMasters/slideMaster1.xml', 'ppt/slideLayouts/slideLayout1.xml', 'ppt/theme/theme1.xml']
  for (const n of need) if (!zip.has(n)) throw new Error(`PPTX 缺少必要部件：${n}`)
  const pres = parseXml(zip.get('ppt/presentation.xml').toString('utf8'))
  const sldIds = descendants(pres, 'sldId')
  return { slideCount: sldIds.length, has16x9: attrOf(descendants(pres, 'sldSz')[0], 'cx') === '12192000' }
}

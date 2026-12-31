/**
 * 会话自动归档到 <工作区>/记录/<标题>.md，以及从该目录回导历史会话。
 * - 标题变化自动改名并删旧文件；同名不同会话自动加 (2)；
 * - 删除会话时一并删除对应记录；放入旧记录 .md 会补成历史会话；
 * - 归档/回导失败只返回空结果，不影响正常对话。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'

export const RECORDS_PRESET = 'tongyong-assistant'
const SID_RE = /^[A-Za-z0-9_-]{1,80}$/
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const IMPORT_ID_LEN = 16
const files = new Map() // sessionId -> 上次写入的路径
let lastError = ''
let enabled = !process.env.NODE_TEST_CONTEXT && process.env.TY_RECORDS_ENABLED !== '0'

export function setRecordsEnabled(flag) {
  enabled = Boolean(flag)
}

/** 最近一次归档失败原因（成功或未尝试时为空字符串）。 */
export function recordsLastError() {
  return lastError
}

export function recordsDirForWorkspace(workspaceDir) {
  return workspaceDir ? join(String(workspaceDir), '记录') : ''
}

function sanitizeFileName(title) {
  let clean = String(title || '')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  if (!clean) clean = '未命名'
  clean = clean.slice(0, 60).replace(/[. ]+$/, '') || '未命名'
  if (RESERVED_NAME_RE.test(clean)) clean = '_' + clean
  return clean
}

const pad = (n) => String(n).padStart(2, '0')
function fmtTime(ms) {
  const d = new Date(Number(ms) || Date.now())
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
function parseTime(str, fallback) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(str || '').trim())
  if (!m) return fallback
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime()
  return Number.isFinite(t) ? t : fallback
}

const textOf = (c) => (typeof c === 'string' ? c.trim() : '')

function renderRecord(session) {
  const lines = ['---', `标题: ${JSON.stringify(String(session.title || '未命名'))}`, `会话: ${JSON.stringify(String(session.id))}`, `创建: ${fmtTime(session.createdAt)}`, `更新: ${fmtTime(session.updatedAt)}`, '---', '']
  let turn = 0
  for (const m of Array.isArray(session.messages) ? session.messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
    const text = textOf(m.content)
    const imgs = m.role === 'user' && Array.isArray(m.images) ? m.images.length : 0
    const atts = m.role === 'user' && Array.isArray(m.attachments) ? m.attachments : []
    if (!text && !imgs && !atts.length) continue
    if (m.role === 'user') {
      turn += 1
      lines.push(`## 第 ${turn} 轮`, '', '### 用户', '', text || (imgs ? '（见附图）' : '（见附件）'), '')
      if (imgs) lines.push(`（附图 ${imgs} 张）`, '')
      if (atts.length) lines.push(`（附件 ${atts.length} 个：${atts.map((a) => a && a.name).filter(Boolean).join('、')}）`, '')
    } else {
      lines.push('### 助手', '', text, '')
    }
  }
  return lines.join('\n')
}

function parseFrontmatter(text) {
  const meta = {}
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(text || ''))
  if (!fm) return meta
  for (const line of fm[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i < 0) continue
    const k = line.slice(0, i).trim()
    let v = line.slice(i + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      try { v = JSON.parse(v) } catch { v = v.slice(1, -1) }
    }
    meta[k] = v
  }
  return meta
}

function fileHasSession(file, sessionId) {
  try {
    const meta = parseFrontmatter(readFileSync(file, 'utf8'))
    const value = String(meta['会话'] ?? '').trim()
    return value !== '' && value === String(sessionId)
  } catch {
    return false
  }
}

function pickTarget(dir, session) {
  const prev = files.get(session.id)
  if (prev && existsSync(prev) && fileHasSession(prev, session.id)) {
    const prevBase = prev.slice(dir.length + 1)
    if (prevBase === sanitizeFileName(session.title) + '.md') return prev
  }
  const base = sanitizeFileName(session.title)
  let candidate = join(dir, base + '.md')
  for (let n = 2; existsSync(candidate) && !fileHasSession(candidate, session.id); n += 1) {
    candidate = join(dir, `${base} (${n}).md`)
  }
  return candidate
}

function setArchiveError(message) {
  lastError = message
  try { console.warn(message) } catch { /* 忽略日志异常 */ }
}

function writeAtomic(target, content, fsOps = {}) {
  const write = fsOps.writeFileSync || writeFileSync
  const rename = fsOps.renameSync || renameSync
  const unlink = fsOps.unlinkSync || unlinkSync
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    write(tmp, content, 'utf8')
    rename(tmp, target)
  } catch (e) {
    try { unlink(tmp) } catch { /* 临时文件未生成或已清理 */ }
    throw e
  }
}

/** 立即把会话写成记录 Markdown；返回写入路径（未写返回 null）。失败原因见 recordsLastError()。 */
export function archiveSessionToRecords(session, workspaceDir, fsOps = {}) {
  lastError = ''
  try {
    if (!enabled || !session || !session.id || !workspaceDir) return null
    const hasChat = (session.messages || []).some((m) => m && m.role === 'user' && (textOf(m.content) || (m.images || []).length || (m.attachments || []).length))
    if (!hasChat) return null
    const dir = recordsDirForWorkspace(workspaceDir)
    mkdirSync(dir, { recursive: true })
    const target = pickTarget(dir, session)
    const old = files.get(session.id)
    writeAtomic(target, renderRecord(session), fsOps)
    if (old && old !== target) { try { unlinkSync(old) } catch { /* 旧文件删不掉忽略 */ } }
    files.set(session.id, target)
    return target
  } catch (e) {
    setArchiveError(`归档会话记录失败：${String((e && e.message) || e)}`)
    return null
  }
}

/** 删除会话对应的记录 .md（按 frontmatter 的「会话」精确匹配）。 */
export function deleteSessionRecordFiles(sessionId, workspaceDir) {
  const removed = []
  try {
    const dir = recordsDirForWorkspace(workspaceDir)
    if (!dir || !existsSync(dir)) return removed
    const candidates = new Set()
    if (files.get(sessionId)) candidates.add(files.get(sessionId))
    for (const name of readdirSync(dir)) if (name.endsWith('.md')) candidates.add(join(dir, name))
    for (const file of candidates) {
      if (!existsSync(file) || !fileHasSession(file, sessionId)) continue
      try { unlinkSync(file); removed.push(file) } catch { /* 忽略 */ }
    }
    files.delete(sessionId)
  } catch { /* 忽略 */ }
  return removed
}

function parseRecord(text, fileName) {
  const meta = parseFrontmatter(text)
  let body = String(text || '')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body)
  if (fm) body = body.slice(fm[0].length)
  const turns = []
  let cur = null
  let mode = null
  const flush = () => {
    if (!cur) return
    if (cur.user || cur.assistant) turns.push({ user: cur.user.trim(), assistant: cur.assistant.trim() })
    cur = null
    mode = null
  }
  for (const line of body.split(/\r?\n/)) {
    if (/^##\s+第\s*\d+\s*轮/.test(line) || /^###\s+用户/.test(line)) {
      flush()
      cur = { user: '', assistant: '' }
      mode = /^###\s+用户/.test(line) ? 'user' : null
      continue
    }
    if (/^###\s+助手/.test(line)) {
      if (!cur) cur = { user: '', assistant: '' }
      mode = 'assistant'
      continue
    }
    if (!cur || !mode) continue
    cur[mode] += (cur[mode] ? '\n' : '') + line
  }
  flush()
  const clean = turns.filter((t) => t.user || t.assistant)
  return { meta, turns: clean, fileName }
}

function importIdFor(name, salt = 0) {
  const basis = salt > 0 ? `${name}\u0000${salt}` : name
  return 's-imp-' + createHash('sha256').update(basis).digest('hex').slice(0, IMPORT_ID_LEN)
}

/** 扫描 <工作区>/记录/*.md，把没有对应本地会话的记录补成会话。 */
export function scanRecordsForImport(workspaceDir, hasSession) {
  const out = []
  const usedIds = new Set()
  try {
    const dir = recordsDirForWorkspace(workspaceDir)
    if (!dir || !existsSync(dir)) return out
    const names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.md')).sort((a, b) => a.localeCompare(b, 'zh-CN'))
    for (const name of names) {
      try {
        const { meta, turns } = parseRecord(readFileSync(join(dir, name), 'utf8'), name)
        if (!turns.length) continue
        const rawId = String(meta['会话'] || '').trim()
        let id = ''
        if (SID_RE.test(rawId)) {
          if (hasSession(rawId)) continue
          if (!usedIds.has(rawId)) id = rawId
        }
        if (!id) {
          let salt = 0
          do {
            id = importIdFor(name, salt)
            salt += 1
          } while (usedIds.has(id) || hasSession(id))
        }
        usedIds.add(id)
        const createdAt = parseTime(meta['创建'], Date.now())
        const updatedAt = Math.max(createdAt + 1000, parseTime(meta['更新'], createdAt + turns.length * 60000))
        const title = String(meta['标题'] || name.replace(/\.md$/i, '')).trim() || '历史记录'
        const messages = []
        let t = createdAt
        for (const turn of turns) {
          if (turn.user) messages.push({ role: 'user', content: turn.user, at: t })
          if (turn.assistant) messages.push({ role: 'assistant', content: turn.assistant, at: t + 1000 })
          t += 60000
        }
        out.push({ id, title, createdAt, updatedAt: Math.max(updatedAt, t), messages })
      } catch { /* 单个坏文件跳过 */ }
    }
  } catch { /* 目录读不到忽略 */ }
  return out
}

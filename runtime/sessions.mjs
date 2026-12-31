/**
 * 会话存取：data/sessions/<id>.json。
 * 消息为 OpenAI 形状 + 少量展示字段（at/ms/stats 等）；归档到工作区 记录/ 由 records.mjs 负责。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { SESSIONS_DIR, SUBTASKS_DIR } from './paths.mjs'
import { loadConfig, workspaceDirOf } from './config.mjs'
import { archiveSessionToRecords, deleteSessionRecordFiles, scanRecordsForImport } from './records.mjs'
import { formatBytes, isRasterMime, matchesRasterMagic } from './attachments.mjs'
import { decodeTextBytes, isTextMime } from './text-decode.mjs'

const INLINE_IMAGE_MAX = 8 * 1024 * 1024
const INLINE_PDF_MAX = 2 * 1024 * 1024
const INLINE_TEXT_MAX = 120000
const attachmentCache = new WeakMap()

function readAttachmentBuf(a) {
  try {
    if (a.path && existsSync(a.path)) return readFileSync(a.path)
    if (typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:')) {
      const comma = a.dataUrl.indexOf(',')
      if (comma > 0) return Buffer.from(a.dataUrl.slice(comma + 1), 'base64')
    }
  } catch { /* 缺失/不可读 */ }
  return null
}

function prepareAttachment(a) {
  const name = String(a.name || '附件')
  const mime = String(a.mime || 'application/octet-stream').toLowerCase()
  if (mime.startsWith('image/')) {
    const buf = readAttachmentBuf(a)
    if (!buf) return { kind: 'missing' }
    if (!isRasterMime(mime) || !matchesRasterMagic(buf, mime)) return { kind: 'unsupported', reason: '非光栅图片（或文件头与图片类型不符），未内联' }
    if (buf.length > INLINE_IMAGE_MAX) return { kind: 'unsupported', reason: `图片超过 ${INLINE_IMAGE_MAX / 1024 / 1024}MB，未内联` }
    return { kind: 'image', dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
  }
  if (mime === 'application/pdf') {
    const buf = readAttachmentBuf(a)
    if (!buf) return { kind: 'missing' }
    if (buf.length > INLINE_PDF_MAX) return { kind: 'unsupported', reason: `PDF 超过 ${INLINE_PDF_MAX / 1024 / 1024}MB，未内联` }
    return { kind: 'pdf', dataUrl: `data:application/pdf;base64,${buf.toString('base64')}` }
  }
  if (isTextMime(mime)) {
    const buf = readAttachmentBuf(a)
    if (!buf) return { kind: 'missing' }
    let text = decodeTextBytes(buf)
    const truncated = text.length > INLINE_TEXT_MAX
    if (truncated) text = text.slice(0, INLINE_TEXT_MAX) + `\n…（文本过长，已截断；完整文件请用工具读取 ${a.path || name}）`
    return { kind: 'text', text, truncated }
  }
  return { kind: 'unsupported' }
}

export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

const fileOf = (id) => join(SESSIONS_DIR, id + '.json')

export function validId(id) {
  return typeof id === 'string' && ID_RE.test(id)
}

export function newId() {
  return 's-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
}

function ensureDir() {
  mkdirSync(SESSIONS_DIR, { recursive: true })
}

export function titleFromText(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, 24) : '新会话'
}

export function createSession(title, options = {}) {
  ensureDir()
  const now = Date.now()
  const session = {
    id: newId(),
    title: String(title || '新会话'),
    createdAt: now,
    updatedAt: now,
    messages: [],
  }
  const exp = options && options.expert
  if (exp && String(exp.key || '').trim()) {
    session.expert = { key: String(exp.key).trim().slice(0, 120), name: String(exp.name || exp.key).trim().slice(0, 80) }
  }
  saveSession(session)
  return session
}

const sessionListCache = new Map()

/** 把无法解析的会话文件改名隔离（保留原内容），避免它一直挡住记录回导。 */
function quarantineSessionFile(id, file, reason) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let target = join(SESSIONS_DIR, `${id}.corrupt-${stamp}.json`)
  for (let n = 2; existsSync(target); n += 1) target = join(SESSIONS_DIR, `${id}.corrupt-${stamp}-${n}.json`)
  try {
    renameSync(file, target)
    sessionListCache.delete(id)
    console.warn(`[sessions] 会话 ${id} 文件损坏（${reason}），已隔离为 ${target}`)
    return true
  } catch (e) {
    console.warn(`[sessions] 会话 ${id} 文件损坏（${reason}），隔离失败：${String((e && e.message) || e)}`)
    return false
  }
}

function readSessionFile(id) {
  const file = fileOf(id)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return { status: 'missing' }
    console.warn(`[sessions] 读取会话 ${id} 失败：${String((e && e.message) || e)}`)
    return { status: 'unreadable' }
  }
  try {
    const session = JSON.parse(text)
    if (session && Array.isArray(session.messages)) return { status: 'ok', session }
  } catch { /* 下面统一按损坏处理 */ }
  return { status: quarantineSessionFile(id, file, 'JSON 无法解析或缺少 messages') ? 'missing' : 'unreadable' }
}

export function getSession(id) {
  if (!validId(id)) return null
  const r = readSessionFile(id)
  if (r.status !== 'ok') return null
  try { repairSession(r.session, { persist: false }) } catch { /* 修复失败不阻断读取 */ }
  return r.session
}

function writeSessionFile(session) {
  ensureDir()
  const target = fileOf(session.id)
  const tmp = target + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  writeFileSync(tmp, JSON.stringify(session), 'utf8')
  renameSync(tmp, target)
}

const archiveMeta = new Map()

export function flushSessionArchive(session) {
  if (!session || !session.id) return
  try {
    archiveSessionToRecords(session, workspaceDirOf(loadConfig()))
    archiveMeta.set(session.id, { lastAt: Date.now() })
  } catch { /* 归档失败不影响会话 */ }
}

export function saveSession(session, { archiveNow = false } = {}) {
  session.updatedAt = Date.now()
  writeSessionFile(session)
  const last = archiveMeta.get(session.id)?.lastAt || 0
  if (archiveNow || Date.now() - last >= 1500) flushSessionArchive(session)
}

/** 把一轮累计用量记到会话级 usageTurns（不挂在助手消息上），停止/刷新后本会话累计不丢失。 */
export function recordTurnStats(session, turnId, stats) {
  if (!session || !stats || typeof stats !== 'object') return false
  const s = stats
  const hasUsage = Number(s.inputTokens) || Number(s.outputTokens) || Number(s.cacheReadTokens) || Number(s.cacheCreationTokens) || Number(s.modelCalls) || Number(s.steps)
  if (!hasUsage) return false
  if (!Array.isArray(session.usageTurns)) {
    session.usageTurns = []
    for (const m of Array.isArray(session.messages) ? session.messages : []) {
      if (m && m.role === 'assistant' && m.stats && !m.stats.live) {
        session.usageTurns.push({ ...m.stats, turnId: m.turnId || '' })
      }
    }
  }
  const entry = { ...s, turnId: turnId || '' }
  const idx = session.usageTurns.findIndex((t) => t && t.turnId && entry.turnId && t.turnId === entry.turnId)
  if (idx >= 0) session.usageTurns[idx] = entry
  else session.usageTurns.push(entry)
  return true
}

/** 把工作区 记录/ 里没有对应本地会话的 .md 补成历史会话（幂等）。 */
export function importWorkspaceRecords(workspaceDir) {
  const created = []
  try {
    const hasLocal = (id) => {
      if (!validId(id)) return false
      const r = readSessionFile(id)
      return r.status === 'ok' || r.status === 'unreadable'
    }
    for (const s of scanRecordsForImport(workspaceDir, hasLocal)) {
      if (!validId(s.id) || hasLocal(s.id)) continue
      ensureDir()
      writeSessionFile(s)
      created.push(s.id)
    }
  } catch { /* 忽略 */ }
  return created
}

export function listSessions() {
  ensureDir()
  const out = []
  for (const name of readdirSync(SESSIONS_DIR)) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    const full = fileOf(id)
    let st
    try { st = statSync(full) } catch { continue }
    const cached = sessionListCache.get(id)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      out.push({ ...cached.summary })
      continue
    }
    const s = getSession(id)
    if (!s) continue
    const summary = {
      id: s.id,
      title: s.title || '新会话',
      createdAt: s.createdAt || 0,
      updatedAt: s.updatedAt || 0,
      messageCount: s.messages.length,
      expert: s.expert && s.expert.key ? { key: s.expert.key, name: s.expert.name } : null,
    }
    sessionListCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, summary })
    out.push(summary)
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

export function deleteSession(id) {
  if (!validId(id)) return false
  try {
    if (existsSync(fileOf(id))) unlinkSync(fileOf(id))
  } catch {
    return false
  }
  const wsDir = workspaceDirOf(loadConfig())
  try { deleteSessionRecordFiles(id, wsDir) } catch { /* 忽略 */ }
  archiveMeta.delete(id)
  sessionListCache.delete(id)
  try { rmSync(join(SUBTASKS_DIR, String(id)), { recursive: true, force: true }) } catch { /* 忽略 */ }
  try { rmSync(join(wsDir, '附件', String(id)), { recursive: true, force: true }) } catch { /* 忽略 */ }
  try { rmSync(join(wsDir, '.tmp', String(id)), { recursive: true, force: true }) } catch { /* 忽略 */ }
  return true
}

/** 中断/进程被杀后补在缺失工具位上的说明，保证接口要求 tool_call 与 tool 结果成配对。 */
export const INTERRUPTED_TOOL_NOTE = '（本轮已停止或会话中断，此工具调用未拿到最终结果；请根据上下文判断是否需要重新调用，不要假装已拿到结果）'

/**
 * 清洗消息序列：孤儿 tool 消息删除；assistant(tool_calls) 后紧跟全部 tool 结果（缺哪条补中断说明）。
 */
export function cleanMessages(messages) {
  const src = Array.isArray(messages) ? messages : []
  const out = []
  const ranges = []
  let changed = false
  const push = (m, from) => { out.push(m); ranges.push([from, from + 1]) }
  for (let i = 0; i < src.length; i += 1) {
    const m = src[i]
    if (!m || !m.role) { changed = true; continue }
    if (m.role === 'tool') { changed = true; continue }
    const tcs = m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length ? m.tool_calls : null
    if (!tcs) {
      const last = out[out.length - 1]
      if (m.role === 'user' && last && last.role === 'user') {
        const a = String(last.content || '')
        const b = String(m.content || '')
        last.content = [a, b].filter(Boolean).join('\n\n')
        if (Array.isArray(m.images) && m.images.length) last.images = [...(Array.isArray(last.images) ? last.images : []), ...m.images]
        if (Array.isArray(m.attachments) && m.attachments.length) last.attachments = [...(Array.isArray(last.attachments) ? last.attachments : []), ...m.attachments]
        ranges[ranges.length - 1][1] = i + 1
        changed = true
        continue
      }
      push(m, i)
      continue
    }
    push(m, i)
    const ids = []
    for (const tc of tcs) if (tc && tc.id && !ids.includes(tc.id)) ids.push(tc.id)
    const seen = new Set()
    const matched = new Map()
    let j = i + 1
    for (; j < src.length && src[j] && src[j].role === 'tool'; j += 1) {
      const tm = src[j]
      if (ids.includes(tm.tool_call_id) && !seen.has(tm.tool_call_id)) {
        seen.add(tm.tool_call_id)
        matched.set(tm.tool_call_id, { msg: tm, idx: j })
      } else {
        changed = true
      }
    }
    if (j - 1 !== i) i = j - 1
    for (const id of ids) {
      if (matched.has(id)) {
        const hit = matched.get(id)
        push(hit.msg, hit.idx)
      }
      else {
        changed = true
        push({ role: 'tool', tool_call_id: id, name: (tcs.find((t) => t && t.id === id)?.function?.name || ''), content: INTERRUPTED_TOOL_NOTE, at: Date.now() }, i)
      }
    }
  }
  if (out.length !== src.length) changed = true
  return { list: out, changed, ranges }
}

/** 送给模型的历史消息：先过 cleanMessages 保证配对合法，再去展示字段；Anthropic 下回传思考块（含签名）。 */
export function toOpenAIMessages(session, withThinking = false) {
  const out = []
  let pendingImages = []
  const flushImages = () => {
    if (!pendingImages.length) return
    out.push({ role: 'user', content: '（以上工具返回的屏幕截图 / 录屏关键帧，按时间顺序，用于观察当前屏幕与操作过程）', images: pendingImages })
    pendingImages = []
  }
  const cleanedList = cleanMessages(session.messages).list
  let lastUserIdx = -1
  for (let idx = 0; idx < cleanedList.length; idx += 1) if (cleanedList[idx]?.role === 'user') lastUserIdx = idx
  for (let idx = 0; idx < cleanedList.length; idx += 1) {
    const m = cleanedList[idx]
    if (!m || !m.role) continue
    if (m.role === 'user') {
      flushImages()
      const images = Array.isArray(m.images) ? m.images.filter((u) => typeof u === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(u)) : []
      const files = []
      const notes = []
      const textBlocks = []
      if (Array.isArray(m.attachments)) {
        for (const a of m.attachments) {
          if (!a || typeof a !== 'object') continue
          const name = String(a.name || '附件')
          const mime = String(a.mime || 'application/octet-stream').toLowerCase()
          let prep = attachmentCache.get(a)
          if (!prep) { prep = prepareAttachment(a); attachmentCache.set(a, prep) }
          const baseNote = `- ${name}（${mime}，${formatBytes(a.size)}）${a.path ? '保存路径：' + a.path : ''}`
          if (prep.kind === 'image') {
            images.push(prep.dataUrl)
            notes.push(baseNote + '：已内联为图片')
          } else if (prep.kind === 'pdf') {
            if (idx === lastUserIdx) {
              files.push({ name, mime: 'application/pdf', dataUrl: prep.dataUrl })
              notes.push(baseNote + '：已内联为 PDF')
            } else {
              notes.push(baseNote + '；历史 PDF 附件不重复内联，如需查看请用 run_powershell / read_file 等工具读取该绝对路径')
            }
          } else if (prep.kind === 'text') {
            textBlocks.push(`【附件文本：${name}】\n${prep.text}`)
            notes.push(baseNote + '：已作为纯文本内联')
          } else if (prep.kind === 'missing') {
            notes.push(baseNote + '（文件缺失，无法读取）')
          } else {
            notes.push(baseNote + (prep.reason ? `（${prep.reason}）` : '') + '；未内联（模型接口不接收此格式），请用 run_powershell / read_file 等工具读取该绝对路径')
          }
        }
      }
      let content = String(m.content || '')
      if (notes.length) content = (content ? content + '\n\n' : '') + '【用户上传的附件】\n' + notes.join('\n')
      if (textBlocks.length) content = (content ? content + '\n\n' : '') + textBlocks.join('\n\n')
      if (!content.trim() && images.length) content = '请看图片。'
      if (!content.trim() && files.length) content = '请看附件。'
      const msg = { role: 'user', content }
      if (images.length) msg.images = images
      if (files.length) msg.files = files
      if (typeof m.runtimeContext === 'string' && m.runtimeContext.trim()) msg.runtimeContext = m.runtimeContext
      out.push(msg)
    } else if (m.role === 'assistant') {
      flushImages()
      const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
      const content = typeof m.content === 'string' ? m.content : ''
      if (!content.trim() && !hasTools) continue
      const msg = { role: 'assistant', content }
      if (withThinking) {
        if (m.reasoning) msg.reasoning = String(m.reasoning)
        if (Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length) {
          msg.reasoningBlocks = m.reasoningBlocks
            .filter((b) => b && typeof b === 'object')
            .map((b) => ({ text: String(b.text || ''), ...(b.signature ? { signature: String(b.signature) } : {}) }))
        }
        if (m.reasoningProtocol) msg.reasoningProtocol = String(m.reasoningProtocol)
        if (m.reasoningSignature) msg.reasoningSignature = String(m.reasoningSignature)
      }
      if (hasTools) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.function?.name || '', arguments: tc.function?.arguments || '{}' },
          ...(tc.thoughtSignature ? { thoughtSignature: String(tc.thoughtSignature) } : {}),
        }))
      }
      out.push(msg)
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content || '') })
      const imgs = Array.isArray(m.images) ? m.images.filter((u) => typeof u === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(u)) : []
      if (imgs.length) pendingImages.push(...imgs)
    }
  }
  flushImages()
  return out
}

/** 工作进程记录：自动追加、限制条数；随会话落盘并注入运行时上下文，方便压缩/中断后接着干。 */
export const MAX_WORKLOG = 160
export function appendWorklog(session, entry) {
  if (!session || typeof session !== 'object' || !entry) return
  const text = String(entry.text || '').trim()
  if (!text) return
  if (!Array.isArray(session.worklog)) session.worklog = []
  const item = { at: Number(entry.at) || Date.now(), kind: String(entry.kind || 'note'), text: text.slice(0, 1500) }
  if (entry.name) item.name = String(entry.name)
  if (entry.status) item.status = String(entry.status)
  session.worklog.push(item)
  if (session.worklog.length > MAX_WORKLOG) session.worklog.splice(0, session.worklog.length - MAX_WORKLOG)
}

export function repairSession(session, { persist = true } = {}) {
  if (!session || !Array.isArray(session.messages)) return false
  const oldLen = session.messages.length
  const oldCut = Number(session.context?.compactedThrough) || 0
  const { list, changed, ranges } = cleanMessages(session.messages)
  if (!changed) return false
  session.messages.splice(0, session.messages.length, ...list)
  if (oldCut > 0 && oldCut <= oldLen && session.context && typeof session.context === 'object') {
    let cut = list.length
    for (let i = 0; i < ranges.length; i += 1) {
      if (ranges[i][1] > oldCut) { cut = i; break }
    }
    session.context.compactedThrough = cut
  }
  if (persist) writeSessionFile(session)
  return true
}

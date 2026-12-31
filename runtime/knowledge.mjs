/**
 * 本地知识库检索（只读、纯本地零网络）：按文件名与正文关键词加权打分，提取命中行号与上下文片段。
 * 供设置的知识库目录自动预检索与 knowledge_search 工具共用。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

export const KB_EXTS = new Set(['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.html', '.htm'])
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.tmp', 'dist', 'build', '__pycache__', '$RECYCLE.BIN', 'System Volume Information'])
const SECRET_RE = /secrets\.(dat|json)|\.session-token|\.server\.lock/i
const MAX_FILE_BYTES = 1536 * 1024
const MAX_FILES = 15000
const STOP_PART_RE = /请问|帮我|帮忙|查一下|查找一下|查找|查询|搜索|告诉|介绍|说说|讲讲|一下|什么是|为什么|怎么|怎样|如何|哪些|哪个|多少|有没有|有无|是否|的|和|与|及|或|在|是|有|了|吗|呢|吧/g

const fileListCache = new Map()
const textCache = new Map()

export function listKbFiles(dir, ttlMs = 5000) {
  const root = path.resolve(String(dir || ''))
  const key = root.toLowerCase()
  const cached = fileListCache.get(key)
  if (cached && Date.now() - cached.at < ttlMs) return cached.items
  const items = []
  const walk = (cur) => {
    if (items.length >= MAX_FILES) return
    let entries = []
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (items.length >= MAX_FILES) return
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
        walk(path.join(cur, e.name))
        continue
      }
      if (!e.isFile() || SECRET_RE.test(e.name)) continue
      if (!KB_EXTS.has(path.extname(e.name).toLowerCase())) continue
      const full = path.join(cur, e.name)
      try { if (statSync(full).size > MAX_FILE_BYTES) continue } catch { continue }
      items.push({ abs: full, rel: path.relative(root, full).replace(/\\/g, '/') })
    }
  }
  if (existsSync(root)) {
    try { if (statSync(root).isDirectory()) walk(root) } catch { /* 目录不可读按空处理 */ }
  }
  items.sort((a, b) => a.rel.localeCompare(b.rel))
  fileListCache.set(key, { at: Date.now(), items })
  return items
}

export function countKnowledgeFiles(dir) {
  if (!dir || !existsSync(dir)) return { exists: false, files: 0 }
  try { if (!statSync(dir).isDirectory()) return { exists: false, files: 0 } } catch { return { exists: false, files: 0 } }
  return { exists: true, files: listKbFiles(dir).length }
}

function decodeText(buf) {
  let s = buf.toString('utf8').replace(/^\uFEFF/, '')
  if (s.includes('�')) {
    try { s = new TextDecoder('gb18030').decode(buf).replace(/^\uFEFF/, '') } catch { /* 保留 utf8 结果 */ }
  }
  return s
}

function readKbText(abs) {
  let st
  try { st = statSync(abs) } catch { return '' }
  const hit = textCache.get(abs)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text
  let text = ''
  try {
    const buf = readFileSync(abs)
    if (buf.subarray(0, 4096).includes(0)) return ''
    text = decodeText(buf)
  } catch { return '' }
  if (/\.(html?)$/i.test(abs)) {
    text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  }
  if (textCache.size >= 1200) textCache.clear()
  textCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, text })
  return text
}

export function extractKbTerms(query) {
  const q = String(query || '').toLowerCase().trim()
  const primary = new Set()
  for (const w of q.match(/[a-z0-9][a-z0-9_.-]{1,30}/g) || []) if (w.length >= 2) primary.add(w)
  for (const seg of q.match(/[一-龥]{2,}/g) || []) {
    for (const piece of seg.split(STOP_PART_RE)) {
      const p = piece.trim()
      if (p.length >= 2) primary.add(p.slice(0, 20))
    }
  }
  const pList = [...primary].sort((a, b) => b.length - a.length).slice(0, 16)
  const fallback = new Set()
  for (const p of pList) {
    if (p.length < 4 || /[a-z0-9]/.test(p)) continue
    for (let i = 0; i + 2 <= p.length; i += 2) fallback.add(p.slice(i, i + 2))
  }
  return { primary: pList, fallback: [...fallback].filter((t) => !pList.includes(t)).slice(0, 24) }
}

function countHits(low, needle, cap = 40) {
  let count = 0, pos = 0
  while (count < cap && (pos = low.indexOf(needle, pos)) !== -1) { count += 1; pos += needle.length }
  return count
}

function scoreFiles(items, terms) {
  const scored = []
  for (const item of items) {
    const raw = readKbText(item.abs)
    if (!raw) continue
    const low = raw.toLowerCase()
    const nameLow = item.rel.toLowerCase()
    let score = 0
    const anchors = []
    for (const t of terms) {
      const inName = nameLow.includes(t)
      const cnt = countHits(low, t)
      if (!cnt && !inName) continue
      const w = t.length >= 4 ? 5 : t.length === 3 ? 3 : 2
      score += Math.min(cnt, 30) * w + (inName ? 25 : 0)
      const firstPos = cnt ? low.indexOf(t) : 0
      anchors.push({ pos: firstPos, w: t.length * 10 + cnt })
    }
    if (score > 0) scored.push({ abs: item.abs, rel: item.rel, raw, score, termHits: anchors.length, anchors })
  }
  return scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
}

export function searchKnowledge(dir, query, { maxFiles = 4, snippetsPerFile = 2 } = {}) {
  const root = path.resolve(String(dir || ''))
  if (!dir || !existsSync(root)) return { dir: root, exists: false, filesCount: 0, terms: [], hits: [] }
  try { if (!statSync(root).isDirectory()) return { dir: root, exists: false, filesCount: 0, terms: [], hits: [] } } catch { return { dir: root, exists: false, filesCount: 0, terms: [], hits: [] } }
  const { primary, fallback } = extractKbTerms(query)
  const items = listKbFiles(root)
  let terms = primary
  let scored = primary.length ? scoreFiles(items, primary) : []
  const minScore = 3
  let filtered = scored.filter((h) => h.score >= minScore || terms.length === 1)
  if (!filtered.length && fallback.length) {
    terms = fallback
    scored = scoreFiles(items, fallback)
    filtered = scored.filter((h) => h.score >= 6 || terms.length === 1)
  }
  const chosen = filtered.slice(0, Math.min(20, Math.max(1, maxFiles)))
  const hits = chosen.map((h) => {
    const chosenPos = []
    const ordered = [...h.anchors].sort((a, b) => b.w - a.w)
    for (const a of ordered) {
      if (chosenPos.every((p) => Math.abs(p - a.pos) >= 320)) chosenPos.push(a.pos)
      if (chosenPos.length >= snippetsPerFile) break
    }
    chosenPos.sort((x, y) => x - y)
    const snippets = (chosenPos.length ? chosenPos : [0]).map((pos) => {
      const start = Math.max(0, pos - 140)
      const end = Math.min(h.raw.length, pos + 320)
      const line = h.raw.slice(0, pos).split('\n').length
      const text = h.raw.slice(start, end).replace(/\s+/g, ' ').trim()
      return { line, text: `${start > 0 ? '…' : ''}${text}${end < h.raw.length ? '…' : ''}` }
    })
    return { rel: h.rel, abs: h.abs, score: h.score, termHits: h.termHits, snippets }
  })
  return { dir: root, exists: true, filesCount: items.length, terms, hits }
}

export function formatKnowledgeHits(res, maxTotalChars = 9000) {
  if (!res || !res.exists) return `知识库目录不存在或不可访问：${res?.dir || ''}（请检查设置里的知识库路径）`
  if (!res.hits.length) {
    return `未在知识库中检索到与本次任务相关的资料（已索引 ${res.filesCount} 个可检索文件；尝试关键词：${(res.terms || []).join('、') || '无'}）。`
  }
  const parts = [`知识库目录：${res.dir}（共 ${res.filesCount} 个可检索文件，命中前 ${res.hits.length} 份资料）`]
  for (let i = 0; i < res.hits.length; i += 1) {
    const h = res.hits[i]
    const body = `### 资料 ${i + 1}：${h.rel}（相关度 ${h.score}）\n完整路径：${h.abs}\n${h.snippets.map((s) => `- L${s.line}：${s.text}`).join('\n')}`
    if (i > 0 && parts.join('\n\n').length + body.length > maxTotalChars) break
    parts.push(body)
  }
  return parts.join('\n\n')
}

export function readKnowledgeFile(dir, relFile) {
  const root = path.resolve(String(dir || ''))
  const abs = path.resolve(root, String(relFile || ''))
  const rel = path.relative(root, abs)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return '路径不合法：只允许读取知识库目录内的相对文件路径'
  if (SECRET_RE.test(rel)) return '权限不足：禁止读取密钥类文件'
  if (!existsSync(abs)) return `知识库内文件不存在：${rel}`
  try { if (!statSync(abs).isFile()) return `不是普通文件：${rel}` } catch { return `无法读取：${rel}` }
  const text = readKbText(abs)
  if (!text) return `文件为空或属于非文本二进制文件：${rel}`
  const maxChars = 20000
  return `文件：${rel}（知识库内原文，共 ${text.length} 字）\n${text.length > maxChars ? text.slice(0, maxChars) + `\n…（文件超过 ${maxChars} 字，仅显示前 ${maxChars} 字；可用 knowledge_search 传 query 关键词检索其余内容）` : text}`
}

export function knowledgeRuleBlock(knowledgeDir, preflightText = '') {
  return [
    `【知识库优先规则】（用户已配置本地知识库，只读检索目录：${knowledgeDir}）`,
    '- 回答用户问题与执行任务前必须先查知识库：下方附后端已完成的自动预检索结果；若预检索未命中、命中不全或需要核对原文，立即调用常驻工具 knowledge_search（传 query 换关键词查，或传 file 读整份资料原文），不得跳过知识库直接凭记忆作答。',
    '- 知识库资料相关且命中时，优先依据知识库原文回答与执行，注明来源文件路径；多份资料说法不一致时如实并列说明，不自行编造。',
    '- 若自动预检索与 knowledge_search 换关键词复核后确实都无相关内容，明确说明「知识库未检索到相关内容」，再用通用知识或其他工具处理，不得把通用常识冒充为知识库内容。',
    '- 知识库目录严格只读：不得修改、覆盖、移动或删除其中的文件。',
    '',
    '【本轮知识库自动预检索结果】',
    preflightText || '（无预检索内容）',
  ].join('\n')
}

export function knowledgeTool({ knowledgeDir }) {
  return {
    schema: {
      type: 'function',
      function: {
        name: 'knowledge_search',
        description: '本地知识库检索工具（只读）：在用户在设置里指定的知识库目录中搜索 Markdown/文本资料，按相关度返回来源文件路径、行号与原文片段。回答与工作前先查知识库；自动预检索不够时传 query 换关键词深查，传 file 可直接读指定知识库文件全文。知识库未配置时此工具不可用。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词或问题短语（可用空格分隔多个核心词）' },
            file: { type: 'string', description: '可选：知识库内相对文件路径；传入后直接返回该文件正文全文（前 2 万字），不再检索' },
            maxResults: { type: 'number', minimum: 1, maximum: 10, description: '最多返回几份资料，默认 5，上限 10' },
          },
          required: [],
        },
      },
    },
    async run(args = {}) {
      if (!knowledgeDir) return '未在设置中配置知识库目录，无法检索知识库'
      if (args.file) return readKnowledgeFile(knowledgeDir, args.file)
      const q = String(args.query || '').trim()
      if (!q) return '请传 query 关键词进行知识库检索，或传 file 指定要读取的知识库文件路径'
      const maxFiles = Math.min(10, Math.max(1, Number(args.maxResults) || 5))
      return formatKnowledgeHits(searchKnowledge(knowledgeDir, q, { maxFiles }), 18000)
    },
  }
}

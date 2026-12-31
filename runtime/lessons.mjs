/**
 * 经验教训持久化：由助手在 BUG 修复、踩坑、被用户纠正后自行追加到数据目录 经验教训.md。
 * 文件供跨会话读取，避免重复踩坑；不保存密钥或会话正文。
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './paths.mjs'

export const LESSONS_FILE = join(DATA_DIR, '经验教训.md')
const HEADER = `# 经验教训（助手自动持久化）\n\n> 由助手在自我修复、踩坑、被用户纠正后自动追加；执行相关任务前先参考本文件，避免重复犯错。\n`

function clip(value, max) {
  return String(value ?? '').trim().slice(0, max)
}

function normalizeFiles(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[\n,，;；]+/)
  return raw.map((x) => clip(x, 300)).filter(Boolean).slice(0, 30)
}

function stamp(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function recordLesson(spec = {}) {
  const title = clip(spec.title, 160) || '未命名经验教训'
  const lesson = clip(spec.lesson || spec.summary, 6000)
  const rootCause = clip(spec.rootCause, 4000)
  const files = normalizeFiles(spec.filesChanged)
  const source = clip(spec.source, 40) || 'record_lesson'
  const verification = clip(spec.verification, 1000)
  if (!lesson && !rootCause) throw new Error('缺少 lesson（经验教训内容）')
  mkdirSync(DATA_DIR, { recursive: true })
  const entryLines = ['', `## ${stamp()} · ${title}`, `- 来源：${source}`]
  if (rootCause) entryLines.push(`- 根因/背景：${rootCause.replace(/\r?\n/g, ' ')}`)
  if (lesson) entryLines.push(`- 教训/做法：${lesson.replace(/\r?\n/g, '\n  ')}`)
  if (files.length) entryLines.push(`- 改动文件：${files.join('、')}`)
  if (verification) entryLines.push(`- 验证：${verification.replace(/\r?\n/g, ' ')}`)
  const entry = entryLines.join('\n') + '\n'
  const existing = existsSync(LESSONS_FILE) ? readFileSync(LESSONS_FILE, 'utf8') : ''
  const fingerprint = `${title}\n${lesson}\n${rootCause}`.trim()
  if (existing && existing.includes(`- 来源：${source}`) && existing.includes(`- 教训/做法：${lesson.replace(/\r?\n/g, '\n  ')}`) && existing.includes(`· ${title}`)) {
    return { duplicate: true, file: LESSONS_FILE, title }
  }
  if (!existsSync(LESSONS_FILE) || !existing.trim()) appendFileSync(LESSONS_FILE, HEADER + entry, 'utf8')
  else appendFileSync(LESSONS_FILE, entry, 'utf8')
  return { duplicate: false, file: LESSONS_FILE, title, fingerprint }
}

export function readLessonsText(maxChars = 4000) {
  if (!existsSync(LESSONS_FILE)) return ''
  try {
    const text = readFileSync(LESSONS_FILE, 'utf8').trim()
    if (!text) return ''
    const limit = Math.max(500, Number(maxChars) || 4000)
    if (text.length <= limit) return text
    return '…（更早的教训已省略，完整内容见 经验教训.md）\n' + text.slice(-limit)
  } catch {
    return ''
  }
}

export function listLessonsSummary(limit = 20) {
  if (!existsSync(LESSONS_FILE)) return []
  const text = readFileSync(LESSONS_FILE, 'utf8')
  return text.split(/\r?\n/).filter((line) => line.startsWith('## ')).slice(-Math.max(1, Number(limit) || 20)).reverse()
}

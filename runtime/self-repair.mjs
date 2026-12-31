/**
 * 自我修复 BUG 记录：把用户反馈/运行中发现的缺陷登记到数据目录 bugs.json，
 * 修复后附带根因、改动文件与真实验证结果，验证通过才标记 fixed。
 * 只保存诊断与修复记录，不保存 API 密钥或会话正文。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR, ROOT } from './paths.mjs'
import { isSelfAssetReference } from './self-assets.mjs'
import { recordLesson } from './lessons.mjs'

const BUGS_FILE = join(DATA_DIR, 'bugs.json')
const MAX_LIST = 100

function readAll() {
  if (!existsSync(BUGS_FILE)) return []
  try {
    const raw = JSON.parse(readFileSync(BUGS_FILE, 'utf8'))
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.bugs) ? raw.bugs : []
    return list.filter((b) => b && typeof b === 'object' && typeof b.id === 'string')
  } catch {
    return []
  }
}

function writeAll(list) {
  mkdirSync(DATA_DIR, { recursive: true })
  const stamp = `${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const tmp = `${BUGS_FILE}.${stamp}`
  writeFileSync(tmp, JSON.stringify({ bugs: list.slice(0, MAX_LIST) }, null, 2), 'utf8')
  renameSync(tmp, BUGS_FILE)
}

function clip(value, max) {
  return String(value ?? '').trim().slice(0, max)
}

function appVersion() {
  try {
    return String(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version || '')
  } catch {
    return ''
  }
}

function normalizeFiles(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[\n,，;；]+/)
  return raw.map((x) => clip(x, 300)).filter(Boolean).slice(0, 30)
}

export function createBugReport(spec = {}) {
  const title = clip(spec.title, 160)
  const symptom = clip(spec.symptom || spec.error, 4000)
  if (title.length < 2) throw new Error('title 至少 2 个字，用一句话说明 BUG 现象')
  if (!symptom) throw new Error('缺少 symptom（故障现象/报错）')
  const steps = clip(spec.steps, 4000)
  const error = clip(spec.error, 4000)
  const now = Date.now()
  const id = `bug-${now.toString(36)}-${randomBytes(2).toString('hex')}`
  const record = {
    id,
    title,
    symptom,
    steps,
    error,
    status: 'open',
    createdAt: now,
    updatedAt: now,
    fixedAt: null,
    rootCause: '',
    filesChanged: [],
    summary: '',
    verification: null,
    selfModified: false,
    diagnostics: {
      appVersion: appVersion(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      root: ROOT,
      workspaceDir: clip(spec.diagnostics?.workspaceDir, 500),
      permissionMode: clip(spec.diagnostics?.permissionMode, 30),
    },
  }
  writeAll([record, ...readAll()])
  return record
}

export function listBugReports(limit = 20) {
  const n = Math.max(1, Math.min(MAX_LIST, Number(limit) || 20))
  return readAll().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)).slice(0, n)
}

export function getBugReport(id) {
  const key = String(id || '').trim()
  if (!key) return null
  return readAll().find((b) => b.id === key) || null
}

function updateBug(id, patch) {
  const list = readAll()
  const idx = list.findIndex((b) => b.id === id)
  if (idx < 0) return null
  const next = { ...list[idx], ...patch, updatedAt: Date.now() }
  list[idx] = next
  writeAll(list)
  return next
}

export function markBugFixAttempt(id, { rootCause, filesChanged, summary, verification }) {
  const bug = getBugReport(id)
  if (!bug) return null
  const ok = verification && verification.ok === true
  const files = normalizeFiles(filesChanged)
  const patch = {
    rootCause: clip(rootCause, 4000),
    filesChanged: files,
    selfModified: files.some((f) => isSelfAssetReference(f)),
    summary: clip(summary, 4000),
    verification,
    status: ok ? 'fixed' : 'open',
    fixedAt: ok ? Date.now() : null,
  }
  const next = updateBug(id, patch)
  if (ok) {
    try {
      const vs = verification.summary ? `内置测试：${verification.summary}` : (verification.command || '内置测试通过')
      recordLesson({
        title: bug.title,
        rootCause: patch.rootCause,
        lesson: patch.summary,
        filesChanged: files,
        source: 'fix_bug',
        verification: vs,
      })
    } catch { /* 经验教训写入失败不影响 BUG 闭环 */ }
  }
  return next
}

export function deleteBugReport(id) {
  const key = String(id || '').trim()
  if (!key) return false
  const list = readAll()
  const next = list.filter((b) => b.id !== key)
  if (next.length === list.length) return false
  writeAll(next)
  return true
}

export function clearBugReports() {
  const n = readAll().length
  writeAll([])
  return n
}

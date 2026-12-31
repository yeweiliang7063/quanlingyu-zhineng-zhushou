/**
 * 临时文件自我清洁：每轮任务使用工作区 .tmp/<sessionId>，结束时整体清除；
 * 终端与自定义工具的 TEMP/TMP 也指向这里，避免在工作区和系统临时目录留下垃圾。
 * 所有清理都先用 lstat/realpath 校验，不跟随 .tmp 根或内部链接，避免误删工作区外内容。
 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_DELAY_MS = 25
const MAX_DEPTH = 64
const IS_WIN = process.platform === 'win32'

let report = newReport()

function newReport() {
  return { removed: 0, failed: 0, warnings: [], refused: false }
}

function warn(message) {
  const text = String(message)
  report.warnings.push(text)
  try { console.warn(text) } catch { /* 日志失败不影响清理 */ }
}

/** 最近一次清理的统计：removed 为确认已删除的条目数，failed 为失败次数，refused 表示 .tmp 根不安全已拒绝遍历。 */
export function getLastCleanupReport() {
  return { ...report, warnings: [...report.warnings] }
}

function safePart(v) {
  return String(v || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default'
}

export function sessionTempDir(workspaceDir, sessionId) {
  return join(resolve(String(workspaceDir || '.')), '.tmp', safePart(sessionId))
}

function assertUsableTempRoot(workspaceDir) {
  const root = join(resolve(String(workspaceDir || '.')), '.tmp')
  let st
  try { st = lstatSync(root) } catch (e) {
    if (e && e.code === 'ENOENT') return
    throw e
  }
  if (st.isSymbolicLink()) throw new Error(`临时目录 ${root} 是符号链接/junction，拒绝使用`)
  if (!st.isDirectory()) throw new Error(`临时目录 ${root} 不是目录`)
}

export function ensureSessionTempDir(workspaceDir, sessionId) {
  assertUsableTempRoot(workspaceDir)
  const dir = sessionTempDir(workspaceDir, sessionId)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 每轮独立临时目录：.tmp/<sessionId>/<turnId>，新旧两轮互不误删。 */
export function turnTempDir(workspaceDir, sessionId, turnId) {
  return join(resolve(String(workspaceDir || '.')), '.tmp', safePart(sessionId), safePart(turnId))
}

export function ensureTurnTempDir(workspaceDir, sessionId, turnId) {
  assertUsableTempRoot(workspaceDir)
  const dir = turnTempDir(workspaceDir, sessionId, turnId)
  mkdirSync(dir, { recursive: true })
  return dir
}

function lstatOrNull(path) {
  try { return lstatSync(path) } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw e
  }
}

function samePath(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isWithin(child, root) {
  const c = IS_WIN ? String(child).toLowerCase() : String(child)
  const r = IS_WIN ? String(root).toLowerCase() : String(root)
  return samePath(c, r) || c.startsWith(r.endsWith(sep) ? r : r + sep)
}

function inspectTempRoot(workspaceDir) {
  const root = join(resolve(String(workspaceDir || '.')), '.tmp')
  let st
  try { st = lstatOrNull(root) } catch (e) {
    warn(`无法检查临时目录 ${root}：${String((e && e.message) || e)}`)
    return { root, invalid: true }
  }
  if (!st) return { root, missing: true }
  if (st.isSymbolicLink()) {
    report.refused = true
    warn(`临时目录 ${root} 是符号链接/junction，已拒绝遍历以免误删工作区外内容`)
    return { root, refused: true }
  }
  if (!st.isDirectory()) {
    report.refused = true
    warn(`临时目录 ${root} 不是目录，已跳过清理`)
    return { root, refused: true }
  }
  try {
    return { root, realRoot: realpathSync(root) }
  } catch (e) {
    warn(`无法解析临时目录 ${root}：${String((e && e.message) || e)}`)
    return { root, invalid: true }
  }
}

function sleepSync(ms) {
  if (!(ms > 0)) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function retrySync(fn, maxRetries, retryDelayMs) {
  let lastError = null
  for (let i = 0; i <= maxRetries; i += 1) {
    try {
      return fn()
    } catch (e) {
      if (e && e.code === 'ENOENT') return
      lastError = e
      if (i < maxRetries) sleepSync(retryDelayMs)
    }
  }
  throw lastError
}

function removeEntry(path, realRoot, options, depth) {
  if (depth > MAX_DEPTH) {
    report.failed += 1
    warn(`临时目录层级过深，已跳过：${path}`)
    return 0
  }
  const { maxRetries, retryDelayMs } = options
  let st
  try { st = lstatOrNull(path) } catch (e) {
    report.failed += 1
    warn(`无法检查临时项 ${path}：${String((e && e.message) || e)}`)
    return 0
  }
  if (!st) return 0
  if (st.isSymbolicLink()) {
    // 只删除链接本身，绝不跟随到链接目标
    try {
      retrySync(() => options.unlinkImpl(path), maxRetries, retryDelayMs)
      if (lstatOrNull(path)) throw new Error('删除后仍然存在')
      return 1
    } catch (e) {
      report.failed += 1
      warn(`删除链接失败 ${path}：${String((e && e.message) || e)}`)
      return 0
    }
  }
  let real
  try { real = realpathSync(path) } catch (e) {
    report.failed += 1
    warn(`无法解析临时项 ${path}：${String((e && e.message) || e)}`)
    return 0
  }
  if (!isWithin(real, realRoot)) {
    report.failed += 1
    warn(`拒绝删除临时目录之外的路径：${path}（实际 ${real}）`)
    return 0
  }
  if (st.isDirectory()) {
    let names = []
    try { names = readdirSync(path) } catch (e) {
      report.failed += 1
      warn(`无法读取临时目录 ${path}：${String((e && e.message) || e)}`)
      return 0
    }
    let removed = 0
    for (const name of names) removed += removeEntry(join(path, name), realRoot, options, depth + 1)
    try {
      retrySync(() => options.rmdirImpl(path), maxRetries, retryDelayMs)
      if (lstatOrNull(path)) throw new Error('删除后仍然存在')
    } catch (e) {
      report.failed += 1
      warn(`删除目录失败 ${path}：${String((e && e.message) || e)}`)
    }
    return removed
  }
  try {
    retrySync(() => options.unlinkImpl(path), maxRetries, retryDelayMs)
    if (lstatOrNull(path)) throw new Error('删除后仍然存在')
    return 1
  } catch (e) {
    report.failed += 1
    warn(`删除文件失败 ${path}：${String((e && e.message) || e)}`)
    return 0
  }
}

function removeEmptyDir(path, realRoot, options) {
  try {
    const st = lstatOrNull(path)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return
    if (!isWithin(realpathSync(path), realRoot)) return
    if (readdirSync(path).length === 0) retrySync(() => options.rmdirImpl(path), options.maxRetries, options.retryDelayMs)
  } catch { /* 仅尽力清理空目录 */ }
}

function removeTempRootIfEmpty(workspaceDir, options) {
  const root = join(resolve(String(workspaceDir || '.')), '.tmp')
  try {
    const st = lstatOrNull(root)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return
    if (readdirSync(root).length === 0) retrySync(() => options.rmdirImpl(root), options.maxRetries, options.retryDelayMs)
  } catch { /* 仅尽力清理空根目录 */ }
}

function optionsOf(options = {}) {
  return {
    maxRetries: Number.isFinite(Number(options.maxRetries)) ? Math.max(0, Math.floor(Number(options.maxRetries))) : DEFAULT_MAX_RETRIES,
    retryDelayMs: Number.isFinite(Number(options.retryDelayMs)) ? Math.max(0, Number(options.retryDelayMs)) : DEFAULT_RETRY_DELAY_MS,
    unlinkImpl: typeof options.unlinkImpl === 'function' ? options.unlinkImpl : unlinkSync,
    rmdirImpl: typeof options.rmdirImpl === 'function' ? options.rmdirImpl : rmdirSync,
  }
}

function cleanInsideRoot(workspaceDir, targetDir, options) {
  const info = inspectTempRoot(workspaceDir)
  if (!info.realRoot) return { info, removed: 0 }
  const removed = removeEntry(targetDir, info.realRoot, options, 0)
  report.removed += removed
  return { info, removed }
}

export function cleanTurnTempDir(workspaceDir, sessionId, turnId, options = {}) {
  report = newReport()
  const opts = optionsOf(options)
  const { info, removed } = cleanInsideRoot(workspaceDir, turnTempDir(workspaceDir, sessionId, turnId), opts)
  if (info.realRoot) {
    removeEmptyDir(sessionTempDir(workspaceDir, sessionId), info.realRoot, opts)
    removeTempRootIfEmpty(workspaceDir, opts)
  }
  return removed
}

/** 清理 .tmp 根内的指定子目录（如单个子任务临时目录），拒绝清理 .tmp 本身及根外路径。 */
export function cleanTempSubdir(workspaceDir, targetDir, options = {}) {
  report = newReport()
  const opts = optionsOf(options)
  const info = inspectTempRoot(workspaceDir)
  if (!info.realRoot) return 0
  let realTarget
  try {
    realTarget = realpathSync(targetDir)
  } catch (e) {
    if (e && e.code === 'ENOENT') return 0
    report.failed += 1
    warn(`无法解析临时子目录 ${targetDir}：${String((e && e.message) || e)}`)
    return 0
  }
  if (samePath(realTarget, info.realRoot) || !isWithin(realTarget, info.realRoot)) {
    report.refused = true
    warn(`拒绝清理临时目录之外的路径：${targetDir}（实际 ${realTarget}）`)
    return 0
  }
  const removed = removeEntry(targetDir, info.realRoot, opts, 0)
  report.removed += removed
  return removed
}

/** 清理某个会话本轮的临时目录，返回确认删除的文件数。 */
export function cleanSessionTempDir(workspaceDir, sessionId, options = {}) {
  report = newReport()
  const opts = optionsOf(options)
  const { info, removed } = cleanInsideRoot(workspaceDir, sessionTempDir(workspaceDir, sessionId), opts)
  if (info.realRoot) removeTempRootIfEmpty(workspaceDir, opts)
  return removed
}

/** 手动清理工作区 .tmp 下的临时文件；可跳过仍在运行的其他会话目录，返回确认删除的文件数。 */
export function cleanWorkspaceAllTemp(workspaceDir, { skipSessionIds = [], ...rawOptions } = {}) {
  report = newReport()
  const opts = optionsOf(rawOptions)
  const info = inspectTempRoot(workspaceDir)
  if (!info.realRoot) return 0
  const skip = new Set((Array.isArray(skipSessionIds) ? skipSessionIds : []).map(safePart))
  let names = []
  try { names = readdirSync(info.root) } catch (e) {
    report.failed += 1
    warn(`无法读取临时目录 ${info.root}：${String((e && e.message) || e)}`)
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (skip.has(name)) continue
    const count = removeEntry(join(info.root, name), info.realRoot, opts, 0)
    report.removed += count
    removed += count
  }
  removeTempRootIfEmpty(workspaceDir, opts)
  return removed
}

/** 启动或切换工作区时清理超过 24 小时的遗留 .tmp 子目录，避免误删另一个正在运行的实例的临时文件。 */
export function cleanupWorkspaceTempRoot(workspaceDir, options = {}) {
  report = newReport()
  const opts = optionsOf(options)
  const info = inspectTempRoot(workspaceDir)
  if (!info.realRoot) return 0
  let names = []
  try { names = readdirSync(info.root, { withFileTypes: true }) } catch (e) {
    report.failed += 1
    warn(`无法读取临时目录 ${info.root}：${String((e && e.message) || e)}`)
    return 0
  }
  let removed = 0
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  for (const ent of names) {
    const full = join(info.root, ent.name)
    try {
      const st = lstatOrNull(full)
      if (!st) continue
      let newest = st.mtimeMs
      if (ent.isDirectory() && !st.isSymbolicLink()) {
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          try {
            const subStat = lstatOrNull(join(full, sub.name))
            if (subStat) newest = Math.max(newest, subStat.mtimeMs)
          } catch { /* 忽略单个子项 */ }
        }
      }
      if (newest < cutoff) {
        const count = removeEntry(full, info.realRoot, opts, 0)
        report.removed += count
        removed += count
      }
    } catch (e) {
      report.failed += 1
      warn(`检查临时项失败 ${full}：${String((e && e.message) || e)}`)
    }
  }
  removeTempRootIfEmpty(workspaceDir, opts)
  return removed
}

/**
 * 程序文件自我保护：
 * 1. 安装/显式 seal 时计算程序自身代码文件哈希基线，并把完整备份放在用户目录（不进工程目录）。
 * 2. 启动前校验；发现被改写、缺失或新增文件时直接从备份自动回滚，回滚失败则阻止启动。
 * 3. 在 Windows 上用 icacls 对安装根目录、程序代码目录、入口文件与备份保护目录加拒绝写入/改权限/删除的只读锁，关闭软件后仍保持；启动校验、安装/升级/卸载或手动 unlock 时临时解除；删除/缺失靠哈希校验与自动回滚兜底。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT_PROTECTED_FILES = ['server.mjs', 'start.ps1', 'package.json', 'README.md', 'LICENSE', 'icon.ico', 'icon.png']
export const ROOT_PROTECTED_DIRS = ['runtime', 'web', 'builtin', 'shell', 'scripts', 'tools', 'desktop', 'test', 'test-lib']
const SKIP_TOP_DIRS = new Set(['data', 'dist', 'node_modules', '.tmp'])
const RUNTIME_SKIP_DIRS = new Set(['runtime/node', 'runtime/pwsh'])
const MANIFEST_VERSION = 1

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function normalizeRel(rel) {
  return String(rel).replace(/\\/g, '/')
}

function insideRoot(root, rel) {
  const abs = resolve(root, rel)
  const r = relative(resolve(root), abs)
  return r && !r.startsWith('..') && !isAbsolute(r) ? abs : ''
}

function defaultProtectBase() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(base, '全领域智能助手', 'protect')
  }
  return join(homedir(), '.quanlingyu-zhushou', 'protect')
}

/** 每个程序根目录独立一份保护目录，默认放在用户目录而不是工程目录。 */
export function defaultProtectDir(root) {
  if (process.env.TY_PROTECT_DIR) return resolve(process.env.TY_PROTECT_DIR)
  const key = sha256(resolve(root).toLowerCase()).slice(0, 16)
  return join(defaultProtectBase(), key)
}

function shouldSkipDir(rel) {
  const r = normalizeRel(rel)
  if (!r) return false
  if (SKIP_TOP_DIRS.has(r.split('/')[0])) return true
  if (RUNTIME_SKIP_DIRS.has(r)) return true
  return r.split('/').some((seg) => seg === '.tmp' || seg === 'node_modules')
}

function shouldSkipFile(rel) {
  const r = normalizeRel(rel)
  if (!r || r.endsWith('.log') || r.endsWith('.tmp')) return true
  if (r.startsWith('desktop/') && !r.startsWith('desktop/resources/app/')) return true
  return false
}

function walkDir(root, relDir, out) {
  const absDir = join(root, relDir)
  let entries
  try { entries = readdirSync(absDir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const rel = normalizeRel(join(relDir, entry.name))
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (!shouldSkipDir(rel)) walkDir(root, rel, out)
      continue
    }
    if (!entry.isFile()) continue
    if (shouldSkipFile(rel)) continue
    out.push(rel)
  }
}

/** 枚举受保护的程序文件（跳过 data、dist、随包 node/pwsh 与 Electron 大二进制）。 */
export function listProtectedFiles(root) {
  const base = resolve(root)
  const out = []
  for (const name of ROOT_PROTECTED_FILES) {
    try {
      if (statSync(join(base, name)).isFile()) out.push(name)
    } catch { /* 缺文件由校验报告 */ }
  }
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      if (/^unins\d+\.(exe|dat)$/i.test(entry.name)) continue
      if (shouldSkipFile(entry.name)) continue
      out.push(entry.name)
    }
  } catch { /* 根目录不可读时按已有入口清单校验 */ }
  for (const dir of ROOT_PROTECTED_DIRS) {
    try {
      if (!statSync(join(base, dir)).isDirectory()) continue
    } catch { continue }
    walkDir(base, dir, out)
  }
  return [...new Set(out)].sort()
}

function hashFiles(root, rels) {
  const files = {}
  let totalBytes = 0
  for (const rel of rels) {
    const abs = join(root, rel)
    try {
      const buf = readFileSync(abs)
      files[rel] = { sha256: sha256(buf), size: buf.length }
      totalBytes += buf.length
    } catch { /* 校验阶段按 missing 处理 */ }
  }
  return { files, totalBytes }
}

function manifestPath(protectDir) {
  return join(protectDir, 'manifest.json')
}
function backupRoot(protectDir) {
  return join(protectDir, 'backup')
}
function lockStatePath(protectDir) {
  return join(protectDir, 'lock-state.json')
}
function incidentsPath(protectDir) {
  return join(protectDir, 'incidents.jsonl')
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

function recordIncident(protectDir, event) {
  try {
    mkdirSync(protectDir, { recursive: true })
    appendFileSync(incidentsPath(protectDir), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'utf8')
  } catch { /* 记录失败不影响主流程 */ }
}

function loadManifest(protectDir, root) {
  const file = manifestPath(protectDir)
  if (!existsSync(file)) return null
  let raw
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { return { invalid: '保护清单不是合法 JSON' } }
  if (!raw || typeof raw !== 'object' || raw.version !== MANIFEST_VERSION || !raw.files || typeof raw.files !== 'object') {
    return { invalid: '保护清单格式不正确' }
  }
  if (root && raw.root && resolve(String(raw.root)).toLowerCase() !== resolve(root).toLowerCase()) {
    return { invalid: `保护清单根目录不匹配：${raw.root}` }
  }
  return raw
}

function backupFile(protectDir, rel) {
  return join(backupRoot(protectDir), ...normalizeRel(rel).split('/'))
}

/** 建立/刷新基线：计算哈希并把程序文件完整备份到用户保护目录，不锁定目录。 */
export function sealBaseline({ root, protectDir, logger } = {}) {
  const base = resolve(root || '')
  if (!base || !existsSync(join(base, 'package.json'))) return { ok: false, error: '根目录无效或缺少 package.json' }
  const pdir = resolve(protectDir || defaultProtectDir(base))
  unlockProtection(base, { protectDir: pdir, silent: true })
  const rels = listProtectedFiles(base)
  if (!rels.length) return { ok: false, error: '没有找到可保护的程序文件' }
  const { files, totalBytes } = hashFiles(base, rels)
  const missing = rels.filter((rel) => !files[rel])
  if (missing.length) return { ok: false, error: `读取程序文件失败：${missing.slice(0, 5).join('、')}` }

  const backup = backupRoot(pdir)
  rmSync(backup, { recursive: true, force: true })
  mkdirSync(backup, { recursive: true })
  for (const rel of rels) {
    const target = backupFile(pdir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(join(base, rel)))
  }
  const manifest = {
    version: MANIFEST_VERSION,
    root: base,
    sealedAt: new Date().toISOString(),
    fileCount: rels.length,
    totalBytes,
    files,
  }
  writeJsonAtomic(manifestPath(pdir), manifest)
  rmSync(lockStatePath(pdir), { force: true })
  recordIncident(pdir, { type: 'seal', root: base, fileCount: rels.length, totalBytes })
  if (logger) logger(`[保护] 已建立程序文件基线：${rels.length} 个文件，备份目录 ${pdir}`)
  return { ok: true, root: base, protectDir: pdir, fileCount: rels.length, totalBytes, sealedAt: manifest.sealedAt }
}

/** 按清单校验当前程序文件，返回被改写、缺失或新增的文件。 */
export function verifyBaseline({ root, protectDir } = {}) {
  const base = resolve(root || '')
  const pdir = resolve(protectDir || defaultProtectDir(base))
  const manifest = loadManifest(pdir, base)
  if (!manifest) return { sealed: false, ok: false, protected: false, mismatches: [], protectDir: pdir, error: '尚未建立程序文件保护基线' }
  if (manifest.invalid) return { sealed: true, ok: false, protected: true, mismatches: [], protectDir: pdir, error: manifest.invalid }

  const rels = listProtectedFiles(base)
  const { files: current } = hashFiles(base, rels)
  const expected = manifest.files
  const mismatches = []
  for (const rel of Object.keys(expected).sort()) {
    const exp = expected[rel]
    const cur = current[rel]
    if (!cur) mismatches.push({ path: rel, reason: 'missing' })
    else if (!exp || cur.sha256 !== exp.sha256 || cur.size !== exp.size) mismatches.push({ path: rel, reason: 'modified' })
  }
  for (const rel of Object.keys(current).sort()) {
    if (!expected[rel]) mismatches.push({ path: rel, reason: 'added' })
  }
  let backupHealthy = true
  for (const rel of Object.keys(expected)) {
    try {
      const buf = readFileSync(backupFile(pdir, rel))
      if (sha256(buf) !== expected[rel].sha256) { backupHealthy = false; break }
    } catch { backupHealthy = false; break }
  }
  return {
    sealed: true,
    protected: true,
    ok: mismatches.length === 0,
    mismatches,
    protectDir: pdir,
    fileCount: manifest.fileCount || Object.keys(expected).length,
    sealedAt: manifest.sealedAt || '',
    backupHealthy,
  }
}

function lockedTargets(root) {
  const base = resolve(root)
  const dirs = []
  const files = []
  for (const dir of ROOT_PROTECTED_DIRS) {
    try { if (statSync(join(base, dir)).isDirectory()) dirs.push(join(base, dir)) } catch { /* 不存在 */ }
  }
  for (const rel of listProtectedFiles(base)) {
    if (rel.includes('/')) continue
    try { if (statSync(join(base, rel)).isFile()) files.push(join(base, rel)) } catch { /* 不存在 */ }
  }
  return { dirs, files }
}

const ACL_DENY_DIR = '*S-1-1-0:(OI)(CI)(WD,AD,WEA,WA,WDAC,DC)'
const ACL_DENY_ROOT = '*S-1-1-0:(WD,AD,WEA,WA,WDAC,DC)'
const ACL_DENY_FILE = '*S-1-1-0:(WD,AD,WEA,WA,WDAC)'
const ACL_GRANT_DIR_RO = '*S-1-1-0:(OI)(CI)(RX)'
const ACL_GRANT_FILE_RO = '*S-1-1-0:(RX)'

function icacls(args) {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const exe = join(sysRoot, 'System32', 'icacls.exe')
  const r = spawnSync(existsSync(exe) ? exe : 'icacls.exe', args, { windowsHide: true, encoding: 'utf8' })
  return { ok: r.status === 0, status: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() }
}

function lockDirReadOnly(dir) {
  let r = icacls([dir, '/inheritance:r', '/grant:r', ACL_GRANT_DIR_RO, '/C', '/Q'])
  if (!r.ok) return r
  return icacls([dir, '/deny', ACL_DENY_DIR, '/C', '/Q'])
}

function lockFileReadOnly(file) {
  let r = icacls([file, '/inheritance:r', '/grant:r', ACL_GRANT_FILE_RO, '/C', '/Q'])
  if (!r.ok) return r
  return icacls([file, '/deny', ACL_DENY_FILE, '/C', '/Q'])
}

function unlockDirReadOnly(dir) {
  icacls([dir, '/remove:d', '*S-1-1-0', '/C', '/Q'])
  return icacls([dir, '/reset', '/C', '/Q'])
}

function unlockFileReadOnly(file) {
  icacls([file, '/remove:d', '*S-1-1-0', '/C', '/Q'])
  return icacls([file, '/reset', '/C', '/Q'])
}

/** Windows：对安装根目录、保护目录与入口文件加拒绝写入/改写/删除/改权限的只读锁（Everyone 拒绝，运行期间生效；不挡正常读取）。 */
export function lockProtection(root, { protectDir } = {}) {
  const base = resolve(root)
  const pdir = resolve(protectDir || defaultProtectDir(base))
  if (process.platform !== 'win32') return { ok: true, skipped: '仅 Windows 支持 ACL 只读锁定', targets: [] }
  unlockProtection(base, { protectDir: pdir, silent: true })
  const { dirs, files } = lockedTargets(base)
  const targets = [base, ...dirs, ...files]
  const failed = []
  let r = icacls([base, '/deny', ACL_DENY_ROOT, '/C', '/Q'])
  if (!r.ok) failed.push({ path: base, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  for (const dir of dirs) {
    r = lockDirReadOnly(dir)
    if (!r.ok) failed.push({ path: dir, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  }
  for (const file of files) {
    r = lockFileReadOnly(file)
    if (!r.ok) failed.push({ path: file, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  }
  if (!failed.length) {
    try { writeJsonAtomic(lockStatePath(pdir), { lockedAt: new Date().toISOString(), root: base, targets }) } catch {
      failed.push({ path: lockStatePath(pdir), error: '写入锁定标记失败' })
    }
  }
  if (!failed.length && existsSync(pdir)) {
    r = lockDirReadOnly(pdir)
    if (!r.ok) failed.push({ path: pdir, error: r.err || r.out || `icacls 退出码 ${r.status}` })
    else targets.push(pdir)
  }
  return { ok: failed.length === 0, targets, failed }
}

/** 解除程序目录与保护目录只读锁（启动校验、正常退出、安装/卸载前调用）。 */
export function unlockProtection(root, { protectDir, silent = false, force = false } = {}) {
  const base = resolve(root)
  const pdir = resolve(protectDir || defaultProtectDir(base))
  if (process.platform !== 'win32') return { ok: true, skipped: '仅 Windows 支持 ACL 只读锁定' }
  if (!force && !existsSync(lockStatePath(pdir))) return { ok: true, failed: [], skipped: '未加锁' }
  const { dirs, files } = lockedTargets(base)
  const failed = []
  if (existsSync(base)) {
    const r = icacls([base, '/remove:d', '*S-1-1-0', '/C', '/Q'])
    if (!r.ok) failed.push({ path: base, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  }
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    const r = unlockDirReadOnly(dir)
    if (!r.ok) failed.push({ path: dir, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  }
  for (const file of files) {
    if (!existsSync(file)) continue
    const r = unlockFileReadOnly(file)
    if (!r.ok) failed.push({ path: file, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  }
  if (existsSync(pdir)) {
    icacls([pdir, '/remove:d', '*S-1-1-0', '/C', '/Q'])
    const r = icacls([pdir, '/reset', '/C', '/Q'])
    if (!r.ok) failed.push({ path: pdir, error: r.err || r.out || `icacls 退出码 ${r.status}` })
  }
  try { rmSync(lockStatePath(pdir), { force: true }) } catch { /* 忽略 */ }
  if (failed.length && !silent) return { ok: false, failed }
  return { ok: failed.length === 0, failed }
}

/** 从保护备份回滚所有不一致文件（先完整校验备份，再原子替换；新增文件删除）。 */
export function restoreFromBackup({ root, protectDir, relock = false, logger } = {}) {
  const base = resolve(root || '')
  const pdir = resolve(protectDir || defaultProtectDir(base))
  const manifest = loadManifest(pdir, base)
  if (!manifest) return { ok: false, error: '尚未建立程序文件保护基线，无法回滚', restored: [], removed: [] }
  if (manifest.invalid) return { ok: false, error: manifest.invalid, restored: [], removed: [] }
  unlockProtection(base, { protectDir: pdir, silent: true })
  const before = verifyBaseline({ root: base, protectDir: pdir })
  if (!before.sealed) return { ok: false, error: before.error || '保护基线不可用', restored: [], removed: [] }
  if (!before.mismatches.length) {
    const lock = relock ? lockProtection(base, { protectDir: pdir }) : null
    return { ok: true, restored: [], removed: [], mismatches: [], backupHealthy: before.backupHealthy, lock }
  }
  const expected = manifest.files
  const restoreList = []
  const removeList = []
  const errors = []
  for (const m of before.mismatches) {
    if (m.reason === 'added') { removeList.push(m.path); continue }
    const src = backupFile(pdir, m.path)
    try {
      const buf = readFileSync(src)
      const exp = expected[m.path]
      if (!exp || sha256(buf) !== exp.sha256 || buf.length !== exp.size) {
        errors.push(`${m.path} 的备份校验失败`)
      } else {
        restoreList.push({ path: m.path, buf })
      }
    } catch {
      errors.push(`${m.path} 的备份文件不存在或无法读取`)
    }
  }
  if (errors.length) {
    recordIncident(pdir, { type: 'restore-failed', root: base, mismatches: before.mismatches, errors })
    const lock = relock ? lockProtection(base, { protectDir: pdir }) : null
    return { ok: false, error: `无法回滚：${errors.slice(0, 3).join('；')}`, restored: [], removed: [], mismatches: before.mismatches, errors, lock }
  }
  const restored = []
  const removed = []
  try {
    for (const item of restoreList) {
      const target = insideRoot(base, item.path)
      if (!target) { errors.push(`${item.path} 路径越界`); continue }
      mkdirSync(dirname(target), { recursive: true })
      const tmp = `${target}.restore.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, item.buf)
      renameSync(tmp, target)
      restored.push(item.path)
    }
    for (const rel of removeList) {
      const target = insideRoot(base, rel)
      if (!target) { errors.push(`${rel} 路径越界`); continue }
      rmSync(target, { force: true })
      removed.push(rel)
    }
  } catch (e) {
    errors.push(String((e && e.message) || e))
  }
  const after = errors.length ? { ok: false, mismatches: before.mismatches } : verifyBaseline({ root: base, protectDir: pdir })
  const ok = !errors.length && after.ok
  recordIncident(pdir, { type: 'restore', root: base, ok, mismatches: before.mismatches, restored, removed, errors })
  if (ok) {
    if (logger) logger(`[保护] 已从备份恢复 ${restored.length} 个文件${removed.length ? `，移除新增文件 ${removed.length} 个` : ''}`)
  }
  const lock = relock ? lockProtection(base, { protectDir: pdir }) : null
  return { ok, error: ok ? '' : (errors.slice(0, 3).join('；') || '回滚后复检仍不一致'), restored, removed, mismatches: ok ? [] : after.mismatches, backupHealthy: after.backupHealthy !== false, lock }
}

/** 启动校验：已建基线则先解锁、校验/自动回滚，再重新加只读锁；未建基线直接跳过。 */
export function runStartupIntegrity({ root, protectDir, logger } = {}) {
  const base = resolve(root || '')
  const pdir = resolve(protectDir || defaultProtectDir(base))
  if (process.env.TY_INTEGRITY === 'off' || process.env.TY_INTEGRITY === '0') {
    return { ok: true, sealed: false, skipped: 'disabled', protected: false, locked: false }
  }
  const manifest = loadManifest(pdir, base)
  if (!manifest) return { ok: true, sealed: false, skipped: 'unsealed', protected: false, locked: false }
  if (manifest.invalid) return { ok: false, sealed: true, protected: true, locked: false, error: manifest.invalid, mismatches: [] }
  // 快路径：目录已锁定且文件未改动时只做只读校验，不解锁、不重复刷 ACL（避免每次启动遍历上千文件拖慢启动）
  let verify = verifyBaseline({ root: base, protectDir: pdir })
  if (verify.ok && existsSync(lockStatePath(pdir))) {
    if (!verify.backupHealthy && logger) logger('[保护] 提示：保护备份与基线不一致，建议重新建立基线')
    return {
      ok: true, sealed: true, protected: true, locked: true, repaired: false, restored: [], removed: [],
      mismatches: [], error: '', lockWarning: '', lockStatePath: lockStatePath(pdir),
    }
  }
  unlockProtection(base, { protectDir: pdir, silent: true })
  if (!verify.ok) verify = verifyBaseline({ root: base, protectDir: pdir })
  let repaired = false
  let restored = []
  let removed = []
  if (!verify.ok) {
    if (logger) logger(`[保护] 检测到程序文件被改动：${verify.mismatches.map((m) => `${m.path}(${m.reason})`).slice(0, 8).join('、')}`)
    const r = restoreFromBackup({ root: base, protectDir: pdir, relock: false, logger })
    if (!r.ok) {
      recordIncident(pdir, { type: 'startup-blocked', root: base, mismatches: verify.mismatches, error: r.error })
      lockProtection(base, { protectDir: pdir })
      return { ok: false, sealed: true, protected: true, locked: true, repaired: false, error: r.error, mismatches: verify.mismatches }
    }
    repaired = true
    restored = r.restored || []
    removed = r.removed || []
    verify = verifyBaseline({ root: base, protectDir: pdir })
  }
  if (!verify.backupHealthy && logger) logger('[保护] 提示：保护备份与基线不一致，建议重新建立基线')
  const lock = lockProtection(base, { protectDir: pdir })
  if (!lock.ok && logger) logger(`[保护] 只读锁定部分失败：${(lock.failed || []).slice(0, 3).map((x) => x.path).join('、')}`)
  return {
    ok: true, sealed: true, protected: true, locked: Boolean(lock.ok), repaired, restored, removed,
    mismatches: [], error: '', lockWarning: lock.ok ? '' : '部分程序目录只读锁定失败', lockStatePath: lockStatePath(pdir),
  }
}

export function protectionStatus({ root, protectDir } = {}) {
  const base = resolve(root || '')
  const pdir = resolve(protectDir || defaultProtectDir(base))
  const v = verifyBaseline({ root: base, protectDir: pdir })
  const locked = existsSync(lockStatePath(pdir))
  return {
    root: base,
    protectDir: pdir,
    sealed: Boolean(v.sealed),
    ok: v.sealed ? Boolean(v.ok) : false,
    protected: Boolean(v.protected),
    fileCount: v.fileCount || 0,
    sealedAt: v.sealedAt || '',
    mismatches: v.mismatches || [],
    backupHealthy: v.backupHealthy !== false,
    locked,
    error: v.error || '',
    platform: process.platform,
  }
}

function parseArgs(argv) {
  const cmd = String(argv[0] || '').trim()
  const out = { cmd, root: '', protectDir: '', json: false }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--root' && argv[i + 1]) out.root = argv[++i]
    else if (a === '--protect-dir' && argv[i + 1]) out.protectDir = argv[++i]
    else if (a === '--json') out.json = true
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const fallbackRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const root = resolve(args.root || fallbackRoot)
  const protectDir = args.protectDir ? resolve(args.protectDir) : defaultProtectDir(root)
  const print = (obj) => {
    if (args.json) console.log(JSON.stringify(obj))
    else console.log(obj.message || JSON.stringify(obj))
  }
  if (args.cmd === 'seal') {
    const r = sealBaseline({ root, protectDir })
    print({ ...r, message: r.ok ? `已建立程序文件保护基线：${r.fileCount} 个文件，备份在 ${r.protectDir}` : `建立基线失败：${r.error}` })
    process.exitCode = r.ok ? 0 : 1
  } else if (args.cmd === 'verify' || args.cmd === 'status') {
    const r = protectionStatus({ root, protectDir })
    const msg = !r.sealed ? `尚未建立保护基线：${r.error}`
      : r.ok ? `程序文件校验正常：${r.fileCount} 个文件${r.locked ? '，目录只读已锁定' : '，目录未锁定'}${r.backupHealthy ? '' : '，备份不完整'}`
        : `检测到 ${r.mismatches.length} 处程序文件改动：${r.mismatches.slice(0, 8).map((m) => `${m.path}(${m.reason})`).join('、')}`
    print({ ...r, message: msg })
    process.exitCode = r.sealed && r.ok && r.backupHealthy ? 0 : 1
  } else if (args.cmd === 'restore') {
    const r = restoreFromBackup({ root, protectDir, relock: true, logger: (m) => console.log(m) })
    print({ ...r, message: r.ok ? `已回滚：${r.restored.length} 个文件恢复，${r.removed.length} 个新增文件移除，重启生效` : `回滚失败：${r.error}` })
    process.exitCode = r.ok ? 0 : 1
  } else if (args.cmd === 'lock') {
    const r = lockProtection(root, { protectDir })
    print({ ...r, message: r.ok ? '程序目录只读锁已启用' : `部分只读锁定失败：${r.failed.length} 项` })
    process.exitCode = r.ok ? 0 : 1
  } else if (args.cmd === 'unlock') {
    const r = unlockProtection(root, { protectDir })
    print({ ...r, message: r.ok ? '程序目录只读锁已解除' : `解除失败：${r.failed.length} 项` })
    process.exitCode = r.ok ? 0 : 1
  } else if (args.cmd === 'startup') {
    const r = runStartupIntegrity({ root, protectDir, logger: (m) => console.log(m) })
    if (!r.ok) console.error(`程序文件保护校验失败：${r.error}`)
    if (!args.json && r.ok && r.sealed && r.repaired) console.log('程序文件保护：已自动恢复被改动的文件')
    process.exitCode = r.ok ? 0 : 1
  } else {
    console.error('用法：node runtime\\integrity.mjs <seal|verify|status|restore|lock|unlock|startup> [--root <目录>] [--protect-dir <目录>] [--json]')
    process.exitCode = 2
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main().catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1) })

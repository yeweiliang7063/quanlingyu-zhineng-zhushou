/**
 * API 密钥安全存放：Windows 上用 DPAPI（当前用户）加密后写入数据目录 secrets.dat，不落明文配置文件，也不写 HKCU 环境变量。
 * 传递方式：密钥只通过子进程 stdin 进入 PowerShell，不出现在命令行参数、环境变量块、日志或明文临时文件里。
 * 同时同步当前进程 process.env，使保存后无需重启即可调用模型；旧版本写在用户环境变量里的密钥会在启动时迁入加密文件并清理。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { dirname, join } from 'node:path'
import { DATA_DIR } from './paths.mjs'
import { resolvePwsh } from './terminal.mjs'
import { safeChildEnv } from './env.mjs'

// 只允许写入专用 API Key 变量，避免把 NODE_OPTIONS/PATH/TY_PWSH 等运行时变量持久化进用户环境。
export const ENV_NAME_RE = /^(?:TY_[A-Z0-9_]+_API_KEY|DEEPSEEK_API_KEY|HUOSAN_API_KEY|TY_LOCAL_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|AZURE_OPENAI_API_KEY|MOONSHOT_API_KEY|DASHSCOPE_API_KEY|SILICONFLOW_API_KEY|ZHIPU_API_KEY|OPENROUTER_API_KEY)$/
const LEGACY_KEY_ENV_RE = /^[A-Z][A-Z0-9_]{2,79}_(?:API_)?KEY$/
const SECRETS_FILE = join(DATA_DIR, 'secrets.dat')
let secretDecryptFailed = false
let secretQueue = Promise.resolve()

export function secretsHealth() {
  return { decryptFailed: secretDecryptFailed, fileExists: existsSync(SECRETS_FILE) }
}

function withSecretLock(fn) {
  const run = secretQueue.then(fn, fn)
  secretQueue = run.then(() => {}, () => {})
  return run
}

export function defaultApiKeyEnv(providerKey, seq = 1) {
  const clean = String(providerKey || 'custom').toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^_+/, '')
  const base = `TY_${clean || 'CUSTOM'}`
  return seq > 1 ? `${base}_${seq}_API_KEY` : `${base}_API_KEY`
}

function powershellExe() {
  return process.platform === 'win32' ? resolvePwsh().path : null
}

function runPs(exe, script, { input = '', env = {}, timeout = 20000, secretEnvNames = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      env: safeChildEnv(env, secretEnvNames),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let done = false
    const finish = (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (e) reject(e)
      else resolve(out)
    }
    const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } finish(new Error('密钥服务超时')) }, timeout)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', finish)
    child.on('close', (code) => {
      if (code === 0) finish()
      else finish(new Error(String(err || `退出码 ${code}`).trim().slice(0, 300)))
    })
    try { child.stdin.end(String(input || '')) } catch { /* 忽略 */ }
  })
}

async function loadSecretMap(exe) {
  if (!existsSync(SECRETS_FILE)) { secretDecryptFailed = false; return {} }
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$c = [IO.File]::ReadAllText($env:TY_SECRETS_FILE, [Text.Encoding]::UTF8).Trim()',
    'if (-not $c) { [Console]::Out.Write("{}"); exit 0 }',
    '$p = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($c), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))',
  ].join('; ')
  try {
    const text = await runPs(exe, script, { env: { TY_SECRETS_FILE: SECRETS_FILE } })
    const obj = JSON.parse(text.trim() || '{}')
    secretDecryptFailed = false
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    secretDecryptFailed = true
    return {}
  }
}

async function saveSecretMap(exe, map) {
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$plain = [Console]::In.ReadToEnd()',
    '$p = [System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($plain), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($p))',
  ].join('; ')
  const enc = await runPs(exe, script, { input: JSON.stringify(map) })
  mkdirSync(dirname(SECRETS_FILE), { recursive: true })
  const tmp = SECRETS_FILE + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  writeFileSync(tmp, enc.trim(), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, SECRETS_FILE)
}

async function cleanupLegacyRegistryVars(exe, list) {
  if (!list.length) return
  try {
    const script = [
      '$names = [Console]::In.ReadToEnd() | ConvertFrom-Json',
      'foreach ($n in $names) { Remove-ItemProperty -LiteralPath "HKCU:\\Environment" -Name ([string]$n) -ErrorAction SilentlyContinue }',
    ].join('; ')
    await runPs(exe, script, { input: JSON.stringify(list), timeout: 8000, secretEnvNames: list })
  } catch { /* 旧环境变量不存在时忽略 */ }
}

/** 批量保存密钥到进程内存与（Windows）DPAPI 加密文件；先落盘成功后再同步内存，避免内存与磁盘不一致。 */
export async function persistEnvVars(entries) {
  const pairs = Object.entries(entries || {}).filter(([k, v]) => ENV_NAME_RE.test(k) && typeof v === 'string' && v && !v.includes('\0'))
  if (!pairs.length) return
  const applyMemory = () => { for (const [k, v] of pairs) process.env[k] = v }
  if (process.env.TY_SECRETS_MEMORY_ONLY === '1') { applyMemory(); return }
  const exe = powershellExe()
  if (!exe) { applyMemory(); return }
  await withSecretLock(async () => {
    const map = await loadSecretMap(exe)
    if (secretDecryptFailed) throw new Error('密钥文件无法解密（可能换机或重装导致），已阻止写入以免覆盖原文件')
    for (const [k, v] of pairs) map[k] = v
    try {
      await saveSecretMap(exe, map)
    } catch (err) {
      throw new Error('密钥写入加密存储失败：' + String((err && err.message) || err))
    }
  })
  applyMemory()
}

/** 删除指定密钥（加密文件先删成功，再删进程内存与旧版 HKCU 环境变量）。 */
export async function removeEnvVars(names) {
  const list = [...new Set((names || []).filter((n) => typeof n === 'string' && ENV_NAME_RE.test(n)))]
  if (!list.length) return
  const exe = powershellExe()
  if (process.env.TY_SECRETS_MEMORY_ONLY !== '1' && exe) {
    await withSecretLock(async () => {
      const map = await loadSecretMap(exe)
      if (secretDecryptFailed) throw new Error('密钥文件无法解密，已阻止修改以免覆盖原文件')
      let changed = false
      for (const n of list) if (n in map) { delete map[n]; changed = true }
      if (changed) {
        try { await saveSecretMap(exe, map) } catch (err) { throw new Error('密钥删除写入加密存储失败：' + String((err && err.message) || err)) }
      }
    })
    await cleanupLegacyRegistryVars(exe, list)
  }
  for (const n of list) delete process.env[n]
}

function backupKey(passphrase, salt) {
  return scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 })
}

const WEAK_PASSPHRASES = new Set([
  'password1234', 'password12345', 'password123456', 'passw0rd1234', 'p@ssw0rd1234',
  '123456789012', '1234567890123', '12345678901234', '012345678901', '098765432109',
  'qwertyuiop12', 'qwertyuiop123', 'qwertyuiop1234', 'asdfghjkl123', 'zxcvbnm12345',
  'iloveyou1234', 'welcome12345', 'admin1234567', 'letmein12345', 'abc123456789',
])

function isWeakPassphrase(pass) {
  const low = pass.toLowerCase()
  if (WEAK_PASSPHRASES.has(low)) return true
  if (/^(.)\1+$/.test(pass)) return true
  if (/^\d+$/.test(pass)) return true
  if (/^(?:0123456789|1234567890|9876543210|qwertyuiop|asdfghjkl|zxcvbnm|abcdefghij|password)+$/.test(low)) return true
  return false
}

/** 用用户口令二次加密导出密钥备份（换机/重装后可导入恢复）。 */
export async function exportSecretsBackup(passphrase) {
  const pass = String(passphrase || '')
  if (pass.length < 12) throw new Error('备份口令至少 12 位')
  if (isWeakPassphrase(pass)) throw new Error('备份口令过于简单（常见弱口令或重复/纯数字），请换一个更长更复杂的口令')
  const exe = powershellExe()
  if (!exe) throw new Error('当前系统不支持密钥备份导出')
  return await withSecretLock(async () => {
    const fileExists = existsSync(SECRETS_FILE)
    const map = await loadSecretMap(exe)
    if (secretDecryptFailed) throw new Error('密钥文件损坏或无法解密，已取消导出，避免生成空备份')
    if (fileExists && !Object.keys(map).length) throw new Error('密钥文件为空或已损坏，已取消导出')
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', backupKey(pass, salt), iv)
    const plain = Buffer.from(JSON.stringify(map), 'utf8')
    const data = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return JSON.stringify({ version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: tag.toString('base64'), data: data.toString('base64') })
  })
}

/** 导入口令加密的密钥备份，合并到当前数据目录并同步进程环境变量。 */
export async function importSecretsBackup(passphrase, backupText) {
  const pass = String(passphrase || '')
  if (!pass) throw new Error('请输入备份口令')
  let blob
  try { blob = JSON.parse(String(backupText || '').trim()) } catch { throw new Error('备份内容不是合法 JSON') }
  if (!blob || blob.version !== 1) throw new Error('不支持的密钥备份版本')
  const exe = powershellExe()
  if (!exe) throw new Error('当前系统不支持密钥备份导入')
  const salt = Buffer.from(String(blob.salt || ''), 'base64')
  const iv = Buffer.from(String(blob.iv || ''), 'base64')
  const tag = Buffer.from(String(blob.tag || ''), 'base64')
  const data = Buffer.from(String(blob.data || ''), 'base64')
  let plain
  try {
    const decipher = createDecipheriv('aes-256-gcm', backupKey(pass, salt), iv)
    decipher.setAuthTag(tag)
    plain = Buffer.concat([decipher.update(data), decipher.final()])
  } catch { throw new Error('口令错误或备份内容已损坏') }
  let incoming
  try { incoming = JSON.parse(plain.toString('utf8')) } catch { throw new Error('备份内容解析失败') }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('备份内容格式不正确')
  const clean = {}
  for (const [k, v] of Object.entries(incoming)) {
    if (!ENV_NAME_RE.test(k) && !LEGACY_KEY_ENV_RE.test(k)) {
      throw new Error(`备份包含非密钥类环境变量名：${String(k).slice(0, 64)}；请改为 TY_<PROVIDER>_API_KEY 或 *_KEY 后重试`)
    }
    if (typeof v !== 'string' || !v || v.includes('\0')) throw new Error(`备份中变量 ${k} 的值不合法`)
    clean[k] = v
  }
  await withSecretLock(async () => {
    const map = await loadSecretMap(exe)
    if (secretDecryptFailed) throw new Error('密钥文件无法解密，已阻止导入以免覆盖原文件')
    for (const [k, v] of Object.entries(clean)) map[k] = v
    if (process.env.TY_SECRETS_MEMORY_ONLY !== '1') {
      try { await saveSecretMap(exe, map) } catch (err) { throw new Error('密钥导入写入加密存储失败：' + String((err && err.message) || err)) }
    }
  })
  for (const [k, v] of Object.entries(clean)) process.env[k] = v
  return { count: Object.keys(clean).length, weakPassphrase: pass.length < 12 }
}

/**
 * 服务启动时把密钥补齐到 process.env：优先 DPAPI 加密文件；旧版写在用户环境变量里的条目会迁入加密文件并从注册表清理。
 */
export async function hydrateUserEnvVars(names) {
  const exe = powershellExe()
  const want = [...new Set((names || []).filter((n) => typeof n === 'string' && ENV_NAME_RE.test(n) && !process.env[n]))]
  if (!exe || !want.length) return
  const map = await loadSecretMap(exe)
  const legacy = []
  for (const k of want) {
    if (typeof map[k] === 'string' && map[k]) process.env[k] = map[k]
    else legacy.push(k)
  }
  if (!legacy.length) return
  try {
    const script = [
      '$names = [Console]::In.ReadToEnd() | ConvertFrom-Json',
      '$out = @{}',
      'foreach ($n in $names) { $v = [Environment]::GetEnvironmentVariable([string]$n, "User"); if ($null -ne $v -and $v -ne "") { $out[$n] = [string]$v } }',
      '$out | ConvertTo-Json -Compress',
    ].join('; ')
    const text = await runPs(exe, script, { input: JSON.stringify(legacy), timeout: 12000, secretEnvNames: legacy })
    const obj = JSON.parse(String(text || '').trim() || '{}')
    const migratedNames = []
    for (const k of legacy) {
      if (typeof obj[k] !== 'string' || !obj[k]) continue
      process.env[k] = obj[k]
      map[k] = obj[k]
      migratedNames.push(k)
    }
    if (migratedNames.length) {
      if (secretDecryptFailed) return
      if (process.env.TY_SECRETS_MEMORY_ONLY !== '1') {
        try { await saveSecretMap(exe, map) } catch { /* 加密写入失败时保留环境变量读取 */ }
      }
      await cleanupLegacyRegistryVars(exe, migratedNames)
    }
  } catch { /* 读取旧环境变量失败不阻断启动 */ }
}

/** 启动时把旧版自定义密钥环境变量名迁移到新的安全命名空间，避免改配置后旧密钥找不到。 */
export async function migrateSecretEnvNames(renames) {
  const pairs = Object.entries(renames || {}).filter(([oldName, newName]) => oldName && newName && oldName !== newName)
  const migrated = {}
  if (!pairs.length) return migrated
  const exe = powershellExe()
  if (!exe) return migrated
  await withSecretLock(async () => {
    const map = await loadSecretMap(exe)
    if (secretDecryptFailed) return
    let changed = false
    for (const [oldName, newName] of pairs) {
      if (!ENV_NAME_RE.test(newName)) continue
      let value = typeof map[oldName] === 'string' && map[oldName] ? map[oldName] : ''
      if (!value && typeof process.env[oldName] === 'string' && process.env[oldName]) value = process.env[oldName]
      if (!value) continue
      if (!(typeof map[newName] === 'string' && map[newName])) map[newName] = value
      migrated[newName] = map[newName]
      delete map[oldName]
      changed = true
    }
    if (!changed) return
    if (process.env.TY_SECRETS_MEMORY_ONLY !== '1') await saveSecretMap(exe, map)
    for (const [name, value] of Object.entries(migrated)) process.env[name] = value
  })
  return migrated
}

/** 拆分请求体中的明文密钥与净化后的请求体：只做校验/规范化，不产生任何持久化副作用。 */
export function splitApiKeys(input, existingProviders = {}) {
  if (!input || typeof input !== 'object') return { body: input, entries: {} }
  const body = { ...input }
  if (!body.llm || typeof body.llm !== 'object') return { body, entries: {} }
  body.llm = { ...body.llm }
  if (!body.llm.providers || typeof body.llm.providers !== 'object') return { body, entries: {} }
  const providers = { ...body.llm.providers }
  const entries = {}
  const used = new Set()
  for (const [key, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const secret = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    let envName = typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv.trim() : ''
    if (!ENV_NAME_RE.test(envName)) envName = ''
    if (!envName) {
      const previous = existingProviders && existingProviders[key]
      const prevEnv = previous && typeof previous === 'object' ? String(previous.apiKeyEnv || '').trim() : ''
      if (ENV_NAME_RE.test(prevEnv)) envName = prevEnv
    }
    if (!envName) {
      let n = 1
      envName = defaultApiKeyEnv(key)
      while (used.has(envName)) envName = defaultApiKeyEnv(key, ++n)
    }
    used.add(envName)
    if (secret) entries[envName] = secret
    providers[key] = { ...raw, apiKey: '', apiKeyEnv: envName }
  }
  body.llm.providers = providers
  return { body, entries }
}

/**
 * 把 PUT /api/config 请求体中 providers.*.apiKey 的明文密钥转存到加密存储：
 * 返回净化后的请求体副本（apiKey 一律清空，apiKeyEnv 为实际环境变量名），保证落盘 config.json 不含密钥。
 */
export async function stripApiKeysToEnv(input, existingProviders = {}) {
  const { body, entries } = splitApiKeys(input, existingProviders)
  await persistEnvVars(entries)
  return body
}

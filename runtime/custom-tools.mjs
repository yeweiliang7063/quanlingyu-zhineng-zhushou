/**
 * 自定义工具（助手自我进化）：工具脚本与注册表存放在数据目录 tools/ 下，主助手和各子助手自动加载。
 * 只管理数据目录内的工具文件，不触碰预设、权限配置与底线规则。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import { DATA_DIR } from './paths.mjs'
import { resolvePwsh } from './terminal.mjs'
import { safeChildEnv } from './env.mjs'
import { killTree } from './kill.mjs'

export const TOOLS_DIR = join(DATA_DIR, 'tools')
const REGISTRY_FILE = join(TOOLS_DIR, 'registry.json')
const MAX_SCRIPT_CHARS = 40000
const MAX_TOOL_OUTPUT = 12000
import { OFFICE_TOOL_NAMES } from './office-tools.mjs'

const DEFAULT_TIMEOUT_MS = 60000

export const BUILTIN_TOOL_NAMES = [
  'read_file', 'list_files', 'write_file', 'delete_file', 'run_powershell', 'computer', 'web_search', 'web_fetch',
  'ask_user_question', 'dispatch_task', 'load_tools',
  ...OFFICE_TOOL_NAMES,
]
const RESERVED_NAMES = new Set([...BUILTIN_TOOL_NAMES, 'tool_manager'])

/** 工具归属：'master' 主助手、'domain:<领域id小写>' 某领域专家专属、'shared' 公共共享（历史工具默认 shared）。 */
export function normalizeOwnerKey(owner) {
  const raw = owner && typeof owner === 'object' ? owner.key : owner
  const k = String(raw || '').trim().toLowerCase()
  if (k === 'master' || k === 'shared') return k
  if (/^domain:[a-z0-9][a-z0-9_-]{0,63}$/.test(k)) return k
  return 'shared'
}

function defaultOwnerLabel(key) {
  if (key === 'master') return '主助手'
  if (key === 'shared') return '公共共享'
  return key.slice(7)
}

function readRegistryRaw() {
  if (!existsSync(REGISTRY_FILE)) return []
  try {
    const raw = JSON.parse(readFileSync(REGISTRY_FILE, 'utf8'))
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tools) ? raw.tools : []
    const seen = new Set()
    const out = []
    for (const t of list) {
      if (!t || typeof t !== 'object' || typeof t.name !== 'string') continue
      const name = t.name.toLowerCase()
      if (!/^[a-z][a-z0-9_]{2,39}$/.test(name) || RESERVED_NAMES.has(name)) continue
      const owner = normalizeOwnerKey(t.owner)
      const dedupe = `${owner}::${name}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      out.push({ ...t, name, owner, ownerLabel: String(t.ownerLabel || '').trim() || defaultOwnerLabel(owner) })
    }
    return out
  } catch {
    return []
  }
}

const SCRIPT_FILE_RE = /^[a-z][a-z0-9_-]{2,140}\.(?:ps1|mjs)$/

function scriptFileOf(tool) {
  const lang = tool.language === 'node' ? 'node' : 'powershell'
  const owner = normalizeOwnerKey(tool.owner)
  const slug = owner.startsWith('domain:') ? owner.slice(7).slice(0, 48) : ''
  const stem = slug ? `${tool.name}--${slug}` : tool.name
  const fallback = `${stem}.${lang === 'node' ? 'mjs' : 'ps1'}`
  const raw = String(tool.scriptFile || '')
  const base = raw ? basename(raw) : fallback
  return join(TOOLS_DIR, SCRIPT_FILE_RE.test(base) ? base : fallback)
}

/** 判断某工具对指定调用者（ownerKey，默认 master）是否可见可调用：自身归属或公共共享可见。 */
export function toolVisibleToOwner(tool, ownerKey = 'master') {
  const own = normalizeOwnerKey(tool?.owner)
  return own === 'shared' || own === normalizeOwnerKey(ownerKey)
}

/** 读取已融合的自定义工具（脚本缺失的条目忽略）。 */
export function listCustomTools() {
  return readRegistryRaw()
    .map((t) => ({ ...t, scriptPath: scriptFileOf(t) }))
    .filter((t) => existsSync(t.scriptPath))
}

/** 对外接口（/api/tools 与前端弹窗）使用的统一输出形状，含归属信息。 */
export function publicCustomTool(t) {
  return {
    name: t.name, description: t.description, language: t.language, source: t.source || '',
    parameters: t.parameters || {}, createdAt: t.createdAt || 0, updatedAt: t.updatedAt || 0,
    scriptFile: t.scriptFile || '', owner: normalizeOwnerKey(t.owner), ownerLabel: String(t.ownerLabel || '').trim() || defaultOwnerLabel(normalizeOwnerKey(t.owner)),
  }
}

export function normalizeCustomToolSpec(spec = {}) {
  const name = String(spec.name || '').trim().toLowerCase()
  if (!/^[a-z][a-z0-9_]{2,39}$/.test(name)) {
    throw new Error('工具名需为 3～40 位小写字母开头的字母、数字或下划线（例如 pdf_split）')
  }
  if (RESERVED_NAMES.has(name)) throw new Error(`工具名「${name}」与内置工具冲突，请换一个名字`)
  const description = String(spec.description || '').trim()
  if (description.length < 4 || description.length > 600) throw new Error('description 需为 4～600 字的用途说明')
  let parameters = spec.parameters
  if (typeof parameters === 'string' && parameters.trim()) {
    try { parameters = JSON.parse(parameters) } catch { throw new Error('parameters 不是合法 JSON') }
  }
  if (parameters === undefined || parameters === null || parameters === '') parameters = { type: 'object', properties: {} }
  if (typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('parameters 需为 JSON Schema 对象')
  if (!parameters.type) parameters = { type: 'object', ...parameters }
  if (parameters.type !== 'object') throw new Error('parameters.type 需为 object')
  if (!parameters.properties || typeof parameters.properties !== 'object') parameters.properties = {}
  let language = String(spec.language || 'powershell').trim().toLowerCase()
  if (['ps1', 'pwsh', 'ps', 'powershell'].includes(language)) language = 'powershell'
  else if (['js', 'mjs', 'node', 'javascript'].includes(language)) language = 'node'
  else throw new Error('language 只支持 powershell 或 node')
  const script = String(spec.script ?? '').replace(/\r\n?/g, '\n').trim()
  if (!script) throw new Error('缺少 script 脚本文本')
  if (script.length > MAX_SCRIPT_CHARS) throw new Error(`script 过长（${script.length} 字，上限 ${MAX_SCRIPT_CHARS} 字）`)
  if (script.includes('\0')) throw new Error('script 含非法空字符')
  const source = String(spec.source || '').trim().slice(0, 300)
  return { name, description, parameters, language, script, source }
}

/** 保存并注册自定义工具：同一归属同名覆盖更新，不同归属同名各自独立共存、脚本互不覆盖。 */
export function saveCustomTool(spec = {}) {
  const clean = normalizeCustomToolSpec(spec)
  const owner = spec.owner !== undefined && spec.owner !== null && String(spec.owner).trim() !== ''
    ? normalizeOwnerKey(spec.owner) : 'shared'
  const ownerLabel = String(spec.ownerLabel || '').trim() || defaultOwnerLabel(owner)
  mkdirSync(TOOLS_DIR, { recursive: true })
  const before = readRegistryRaw()
  const existing = before.find((t) => t.name === clean.name && t.owner === owner)
  const slug = owner.startsWith('domain:') ? owner.slice(7).slice(0, 48) : ''
  const stem = slug ? `${clean.name}--${slug}` : clean.name
  const scriptFile = `${stem}.${clean.language === 'node' ? 'mjs' : 'ps1'}`
  const scriptPath = join(TOOLS_DIR, scriptFile)
  const stamp = process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  const scriptTmp = scriptPath + '.' + stamp
  writeFileSync(scriptTmp, clean.script + '\n', 'utf8')
  renameSync(scriptTmp, scriptPath)
  const now = Date.now()
  const entry = {
    name: clean.name, description: clean.description, parameters: clean.parameters,
    language: clean.language, scriptFile, owner, ownerLabel, source: clean.source || existing?.source || '',
    createdAt: existing?.createdAt || now, updatedAt: now,
  }
  let replaced = false
  const list = before.map((t) => {
    if (t.name !== clean.name || t.owner !== owner) return t
    replaced = true
    return { ...t, ...entry, createdAt: t.createdAt || now }
  })
  if (!replaced) list.push(entry)
  const regTmp = REGISTRY_FILE + '.' + stamp
  writeFileSync(regTmp, JSON.stringify({ tools: list }, null, 2), 'utf8')
  renameSync(regTmp, REGISTRY_FILE)
  // 只清理本条旧脚本且确认没有其他归属条目仍在引用该文件，绝不误删同名其他领域脚本
  const oldPath = existing ? scriptFileOf(existing) : ''
  if (oldPath && oldPath !== scriptPath && existsSync(oldPath) && !list.some((t) => scriptFileOf(t) === oldPath)) {
    try { unlinkSync(oldPath) } catch { /* 忽略 */ }
  }
  return { entry, scriptPath, updated: Boolean(existing) }
}

/** 删除自定义工具：传 ownerKey 只删该归属的同名条目；不传按名字删全部同名条目（兼容旧接口）。 */
export function deleteCustomTool(name, ownerKey) {
  const clean = String(name || '').trim().toLowerCase()
  if (!/^[a-z][a-z0-9_]{2,39}$/.test(clean)) throw new Error('工具名不合法')
  const before = readRegistryRaw()
  const hasOwnerArg = ownerKey !== undefined && ownerKey !== null && String(ownerKey).trim() !== ''
  const targetOwner = hasOwnerArg ? normalizeOwnerKey(ownerKey) : ''
  const removed = before.filter((t) => t.name === clean && (!hasOwnerArg || t.owner === targetOwner))
  if (!removed.length) return false
  const removedPaths = new Set(removed.map((t) => scriptFileOf(t)))
  const list = before.filter((t) => !(t.name === clean && (!hasOwnerArg || t.owner === targetOwner)))
  const stamp = process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  const regTmp = REGISTRY_FILE + '.' + stamp
  writeFileSync(regTmp, JSON.stringify({ tools: list }, null, 2), 'utf8')
  renameSync(regTmp, REGISTRY_FILE)
  for (const p of removedPaths) {
    if (list.some((t) => scriptFileOf(t) === p)) continue
    if (existsSync(p)) { try { unlinkSync(p) } catch { /* 忽略 */ } }
  }
  return true
}

/** 执行自定义工具脚本：参数通过环境变量 TY_TOOL_ARGS 以 JSON 传入，stdout/stderr 作为返回。 */
export function runCustomTool(tool, args, { workspaceDir, tempDir, timeoutMs = DEFAULT_TIMEOUT_MS, signal, secretEnvNames = [] } = {}) {
  return new Promise((resolveDone) => {
    const scriptPath = tool.scriptPath || scriptFileOf(tool)
    if (!existsSync(scriptPath)) return resolveDone({ ok: false, exitCode: null, timedOut: false, output: `自定义工具脚本不存在：${scriptPath}` })
    if (signal?.aborted) return resolveDone({ ok: false, exitCode: null, timedOut: false, aborted: true, output: '已按用户要求停止' })
    const isNode = tool.language === 'node'
    const cmd = isNode ? process.execPath : resolvePwsh().path
    const argv = isNode
      ? [scriptPath]
      : ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath]
    const start = Date.now()
    let child
    try {
      child = spawn(cmd, argv, {
        cwd: workspaceDir && existsSync(workspaceDir) ? workspaceDir : process.cwd(),
        env: safeChildEnv({
          TY_TOOL_ARGS: JSON.stringify(args && typeof args === 'object' ? args : {}),
          TY_WORKSPACE: String(workspaceDir || ''),
          TY_TOOL_NAME: tool.name,
          ...(tempDir ? { TMP: tempDir, TEMP: tempDir } : {}),
        }, secretEnvNames),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      return resolveDone({ ok: false, exitCode: null, timedOut: false, output: `无法启动自定义工具：${String((e && e.message) || e)}` })
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let terminating = false
    const finish = (r) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolveDone({ ...r, ms: Date.now() - start })
      }
    }
    const terminate = (r) => {
      if (terminating || settled) return
      terminating = true
      killTree(child).finally(() => finish(r))
    }
    const onAbort = () => terminate({ ok: false, exitCode: null, timedOut: false, aborted: true, output: '已按用户要求停止' })
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      terminate({ ok: false, exitCode: null, timedOut: true, output: `执行超时（${Math.round(timeoutMs / 1000)} 秒）` })
    }, Math.max(1000, timeoutMs))
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c; if (stdout.length > MAX_TOOL_OUTPUT * 2) stdout = stdout.slice(-MAX_TOOL_OUTPUT * 2) })
    child.stderr.on('data', (c) => { stderr += c; if (stderr.length > MAX_TOOL_OUTPUT) stderr = stderr.slice(-MAX_TOOL_OUTPUT) })
    child.on('error', (e) => finish({ ok: false, exitCode: null, timedOut: false, output: `运行失败：${String((e && e.message) || e)}` }))
    child.on('close', (code) => {
      if (terminating) return
      const out = (stdout.trim() || stderr.trim() || '').slice(-MAX_TOOL_OUTPUT)
      if (code === 0) return finish({ ok: true, exitCode: 0, timedOut: false, output: out })
      finish({ ok: false, exitCode: code, timedOut: false, output: (out || `退出码 ${code}`) })
    })
  })
}

export function formatCustomToolResult(toolName, r) {
  if (r.aborted) return `自定义工具 ${toolName} 已按用户要求停止`
  if (r.timedOut) return `自定义工具 ${toolName} 执行超时：${r.output}`
  if (!r.ok) return `自定义工具 ${toolName} 执行失败（退出码 ${r.exitCode ?? '?'}）：${r.output || '无输出'}`
  return r.output ? `自定义工具 ${toolName} 返回：\n${r.output}` : `自定义工具 ${toolName} 执行完成（无输出）`
}

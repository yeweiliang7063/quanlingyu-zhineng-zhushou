/**
 * 配置读写：data/config.json。
 * 模型配置采用提供商卡片结构：每个提供商存协议/地址/模型与密钥环境变量名（密钥不落盘）。
 * 每个模型可声明上下文窗口、最大输出 token 数、输入类型与推理等级（档位 → API 参数值）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, parse, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { CONFIG_FILE, DATA_DIR, DEFAULT_PORT, DEFAULT_WORKSPACE_DIR, ROOT } from './paths.mjs'
import { LEGACY_DOMAIN_MAP } from './domains.mjs'
import { inferModelCapabilities } from './model-meta.mjs'

const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const PROTOCOLS = ['openai', 'openai-responses', 'anthropic', 'gemini']
export const EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'off']
const MODEL_KEY_RE = /^[^\s]{1,200}$/

const GENERIC_PROVIDER = {
  name: '自定义模型',
  id: '',
  protocol: 'openai',
  baseUrl: '',
  apiKey: '',
  apiKeyEnv: '',
  model: '',
  contextWindow: 0,
  reasoningEffort: 'off',
  maxTokens: 0,
  models: [],
}

// 内置提供商预设只保留连接信息，模型、上下文、输出、推理档位全部按模型自动生成。
export const PROVIDER_PRESETS = {
  huosan: {
    name: '火山方舟',
    id: 'huosan',
    protocol: 'anthropic',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan',
    apiKey: '',
    apiKeyEnv: 'HUOSAN_API_KEY',
  },
  deepseek: {
    name: 'DeepSeek',
    id: 'deepseek-official',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiKey: '',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  local: {
    name: '本地模型',
    id: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: '',
    apiKeyEnv: 'TY_LOCAL_KEY',
  },
}

const clone = (x) => JSON.parse(JSON.stringify(x))

export const PERMISSION_MODES = ['workspace', 'full']
export const DEFAULT_COMPACT_PERCENT = 80
export const COMPACT_PERCENT_MIN = 50
export const COMPACT_PERCENT_MAX = 95
export const DEFAULT_ASSISTANT_IDENTITY = '全领域智能助手'

export const DEFAULT_CONFIG = {
  workspaceDir: '',
  knowledgeDir: '',
  engineeringRules: '',
  userIdentity: '',
  assistantIdentity: DEFAULT_ASSISTANT_IDENTITY,
  context: { autoCompact: true, compactPercent: DEFAULT_COMPACT_PERCENT },
  port: DEFAULT_PORT,
  permissions: { mode: 'workspace' },
  ui: {
    showUsage: true,
    stepDetail: 'detailed',
    replyKeep: 'all',
    themeTransparency: 25,
  },
  llm: {
    active: '',
    providers: {},
    removed: [],
  },
  subModels: {},
}

export function normalizeModel(raw) {
  if (typeof raw === 'string') {
    const id = raw.trim()
    return MODEL_KEY_RE.test(id) ? { id } : null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = String(raw.id || '').trim()
  if (!MODEL_KEY_RE.test(id)) return null
  const meta = inferModelCapabilities(id)
  // 旧界面在未填写时自动带出的 128K/32K 不是用户设置，迁移时按模型能力重建或清空。
  const legacyPair = Number(raw.contextWindow) === 128000 && Number(raw.maxTokens) === 32768 && !raw.reasoningEfforts && raw.reasoning !== false
  const out = { id }
  if (typeof raw.name === 'string' && raw.name.trim()) out.name = raw.name.trim()
  const cw = Number(raw.contextWindow)
  if (!legacyPair && Number.isInteger(cw) && cw > 0) out.contextWindow = cw
  const mt = Number(raw.maxTokens)
  if (!legacyPair && Number.isInteger(mt) && mt > 0) out.maxTokens = mt
  if (!legacyPair && Array.isArray(raw.input)) {
    const input = [...new Set(raw.input.filter((v) => v === 'text' || v === 'image'))]
    if (input.length) out.input = input
  }
  if (raw.reasoning === false || raw.reasoningEfforts === null) {
    out.reasoning = false
  } else if (raw.reasoningEfforts && typeof raw.reasoningEfforts === 'object' && !Array.isArray(raw.reasoningEfforts)) {
    const map = {}
    for (const k of EFFORTS) {
      const v = raw.reasoningEfforts[k]
      if (typeof v === 'string' && v.trim()) map[k] = v.trim()
      else if (v && typeof v === 'object') {
        const s = v.value ?? v.wire ?? v.api
        if (typeof s === 'string' && s.trim()) map[k] = s.trim()
      }
    }
    out.reasoningEfforts = map
  }
  if (!(out.contextWindow > 0) && meta.contextWindow) out.contextWindow = meta.contextWindow
  if (!(out.maxTokens > 0) && meta.maxTokens) out.maxTokens = meta.maxTokens
  if (!Array.isArray(out.input) && Array.isArray(meta.input)) out.input = [...meta.input]
  if (out.reasoning !== false) {
    if (!(out.reasoningEfforts && Object.keys(out.reasoningEfforts).length) && meta.reasoningEfforts) out.reasoningEfforts = { ...meta.reasoningEfforts }
    if (meta.reasoning === false && !(out.reasoningEfforts && Object.keys(out.reasoningEfforts).length)) out.reasoning = false
  }
  return out
}

export function normalizeModels(list) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const m = normalizeModel(item)
    if (m && !seen.has(m.id)) { seen.add(m.id); out.push(m) }
  }
  return out
}

function modelEffortInfo(cur) {
  if (cur && cur.reasoning === false) {
    return { reasoningMap: null, supportedEfforts: [], supportsReasoning: false }
  }
  if (cur && cur.reasoningEfforts && typeof cur.reasoningEfforts === 'object') {
    const supported = EFFORT_ORDER.filter((k) => typeof cur.reasoningEfforts[k] === 'string' && cur.reasoningEfforts[k])
    return { reasoningMap: cur.reasoningEfforts, supportedEfforts: supported, supportsReasoning: supported.length > 0 }
  }
  return { reasoningMap: null, supportedEfforts: [], supportsReasoning: false }
}

function envFallback(envName) {
  if (!envName) return ''
  return process.env[envName] || ''
}

export function resolveApiKey(profile) {
  if (profile.apiKey) return profile.apiKey
  return envFallback(profile.apiKeyEnv)
}

export function profileFor(cfg, providerKey, modelOverride) {
  const llm = (cfg && cfg.llm) || {}
  const providers = llm.providers && typeof llm.providers === 'object' ? llm.providers : {}
  const keys = Object.keys(providers)
  const key = providerKey && providers[providerKey] ? providerKey : (typeof llm.active === 'string' && providers[llm.active] ? llm.active : (keys[0] || ''))
  const preset = PROVIDER_PRESETS[key] || { ...GENERIC_PROVIDER, id: key }
  const p = { ...preset, ...(providers[key] || {}) }
  const protocol = PROTOCOLS.includes(p.protocol) ? p.protocol : 'openai'
  const normalizedList = normalizeModels(p.models)
  const fallbackModel = String(p.model || '').trim() || (normalizedList[0] && normalizedList[0].id) || String(preset.model || '')
  const override = String(modelOverride || '').trim()
  const model = override && MODEL_KEY_RE.test(override) ? override : fallbackModel
  const cur = normalizedList.find((m) => m.id === model)
  const cwModel = Number(cur && cur.contextWindow)
  const cwProv = Number(p.contextWindow)
  const mtModel = Number(cur && cur.maxTokens)
  const mtProv = Number(p.maxTokens)
  const maxTokens = mtModel > 0 ? mtModel : (Number.isFinite(mtProv) && mtProv > 0 ? mtProv : 0)
  const info = modelEffortInfo(cur)
  let reasoningEffort = EFFORTS.includes(p.reasoningEffort) ? p.reasoningEffort : 'off'
  if (cur && cur.reasoning === false) reasoningEffort = 'off'
  else if (info.reasoningMap) {
    if (!info.supportsReasoning) reasoningEffort = 'off'
    else if (!info.supportedEfforts.includes(reasoningEffort)) {
      reasoningEffort = info.supportedEfforts.includes('high') ? 'high' : (info.supportedEfforts[0] || 'off')
    }
  }
  const supportsReasoning = Boolean(info.supportsReasoning || (cur && cur.reasoning !== false && reasoningEffort !== 'off'))
  return {
    provider: key,
    providerId: p.id || key,
    name: p.name || key,
    mode: key === 'local' ? 'local' : 'cloud',
    protocol,
    baseUrl: String(p.baseUrl || '').replace(/\/+$/, ''),
    model,
    contextWindow: Number.isFinite(cwModel) && cwModel > 0 ? cwModel : (Number.isFinite(cwProv) && cwProv > 0 ? cwProv : 0),
    reasoningEffort,
    reasoningMap: info.reasoningMap,
    supportedEfforts: info.supportedEfforts,
    supportsReasoning,
    maxTokens,
    apiKey: resolveApiKey(p, key),
  }
}

export function activeProfile(cfg) {
  const llm = (cfg && cfg.llm) || {}
  const providers = llm.providers && typeof llm.providers === 'object' ? llm.providers : {}
  const keys = Object.keys(providers)
  const key = typeof llm.active === 'string' && providers[llm.active] ? llm.active : (keys[0] || '')
  const active = providers[key] || {}
  return profileFor(cfg, key, active.model)
}

/** 子助手模型：子助手单独设置了模型则用它，否则跟随主模型。 */
export function subProfileFor(cfg, domainId) {
  const canonical = LEGACY_DOMAIN_MAP[domainId] || domainId
  const subs = cfg && cfg.subModels && typeof cfg.subModels === 'object' ? cfg.subModels : {}
  const entry = subs[canonical] || subs[domainId] || null
  const providers = (cfg && cfg.llm && cfg.llm.providers) || {}
  if (entry && entry.provider && entry.model && providers[entry.provider]) {
    return { profile: profileFor(cfg, entry.provider, entry.model), inherited: false }
  }
  return { profile: activeProfile(cfg), inherited: true }
}

function isInsideProjectDir(p) {
  const low = resolve(p).toLowerCase()
  const proj = resolve(ROOT).toLowerCase()
  const projWithSep = proj.endsWith(sep) ? proj : proj + sep
  return low === proj || low.startsWith(projWithSep)
}

function normalizeWorkspaceDir(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  let p = resolve(s)
  const root = parse(p).root
  if (p.length > root.length) p = p.replace(/[\\/]+$/, '')
  else if (p.length === root.length) p = root
  if (isInsideProjectDir(p)) return ''
  return p
}

const effectiveWorkspaces = new WeakMap()

function rootMissing(p) {
  try {
    const root = parse(p).root
    return Boolean(root) && !existsSync(root)
  } catch { return false }
}

export function workspaceDirOf(cfg) {
  if (cfg && typeof cfg === 'object' && effectiveWorkspaces.has(cfg)) return effectiveWorkspaces.get(cfg)
  const envWs = normalizeWorkspaceDir(process.env.TY_WORKSPACE_DIR)
  const chosen = envWs || normalizeWorkspaceDir(cfg && cfg.workspaceDir) || DEFAULT_WORKSPACE_DIR
  return rootMissing(chosen) ? DEFAULT_WORKSPACE_DIR : chosen
}

export function knowledgeDirOf(cfg) {
  const s = String(cfg && cfg.knowledgeDir || '').trim().replace(/^"|"$/g, '').trim()
  return s ? resolve(s) : ''
}

/** 校验知识库目录存在且为文件夹（知识库只读，不自动创建不存在的目录，避免路径拼错悄悄落空）。 */
export function checkKnowledgeDir(raw) {
  const s = String(raw || '').trim().replace(/^"|"$/g, '').trim()
  if (!s) return { ok: true, dir: '' }
  const dir = resolve(s)
  if (isInsideProjectDir(dir)) return { ok: false, dir, error: '知识库目录不能选在软件程序目录内，请选择资料文件夹' }
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { ok: false, dir, error: `知识库目录不存在或不是文件夹：${dir}` }
  } catch { return { ok: false, dir, error: `知识库目录不可访问：${dir}` } }
  return { ok: true, dir }
}

export function recordsDirOf(cfg) {
  return join(workspaceDirOf(cfg), '记录')
}

export function outputsDirOf(cfg) {
  return join(workspaceDirOf(cfg), '输出')
}

function ensureDirsAt(ws) {
  mkdirSync(ws, { recursive: true })
  const recordsDir = join(ws, '记录')
  const outputsDir = join(ws, '输出')
  mkdirSync(recordsDir, { recursive: true })
  mkdirSync(outputsDir, { recursive: true })
  return { workspaceDir: ws, recordsDir, outputsDir }
}

/** 检查用户填写的工作区路径是否可创建可写入；失败返回原因，不抛异常。 */
export function checkWorkspaceDir(raw) {
  const s = String(raw || '').trim()
  if (s && isInsideProjectDir(s)) return { ok: false, dir: s, error: '工作区不能选在软件程序目录内，请选择其他目录' }
  const ws = normalizeWorkspaceDir(raw)
  if (!ws) return { ok: true, dir: DEFAULT_WORKSPACE_DIR }
  try {
    ensureDirsAt(ws)
    return { ok: true, dir: ws }
  } catch (e) {
    return { ok: false, dir: ws, error: String((e && e.message) || e) }
  }
}

/** 确保工作区、会话记录目录与交付输出目录存在；失效盘符/无权限时自动回退到可用目录。 */
export function ensureWorkspaceDirs(cfg) {
  const requested = workspaceDirOf(cfg)
  const candidates = [requested, DEFAULT_WORKSPACE_DIR, join(homedir(), '全领域智能助手工作区'), join(DATA_DIR, 'workspace')]
  const seen = new Set()
  let lastErr = null
  for (const ws of candidates) {
    if (!ws) continue
    const key = resolve(ws).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    try {
      const dirs = ensureDirsAt(ws)
      if (ws !== requested && cfg && typeof cfg === 'object') effectiveWorkspaces.set(cfg, ws)
      return { ...dirs, fallback: ws !== requested, requested }
    } catch (e) { lastErr = e }
  }
  throw new Error(`工作区目录不可用：${requested}（回退目录也不可用：${String((lastErr && lastErr.message) || lastErr)}）`)
}

function mergeProfile(base, given) {
  const out = { ...base }
  if (given && typeof given === 'object') {
    for (const key of ['name', 'id', 'baseUrl', 'apiKey', 'apiKeyEnv', 'model']) {
      if (typeof given[key] === 'string') out[key] = given[key].trim()
    }
    if (Array.isArray(given.models)) out.models = normalizeModels(given.models)
    if (PROTOCOLS.includes(given.protocol)) out.protocol = given.protocol
    if (EFFORTS.includes(given.reasoningEffort)) out.reasoningEffort = given.reasoningEffort
    for (const field of ['maxTokens', 'contextWindow']) {
      const n = Number(given[field])
      if (Number.isInteger(n) && n >= 0) out[field] = n
    }
  }
  out.baseUrl = String(out.baseUrl || '').replace(/\/+$/, '')
  out.models = normalizeModels(out.models)
  if (!String(out.model || '').trim() && out.models.length) out.model = out.models[0].id
  if (out.models.length === 0 && String(out.model || '').trim()) {
    out.models = normalizeModels([String(out.model).trim()])
  }
  // 旧版新增提供商时带出的 128K/32K 不是用户填的；模型本身已有容量时清掉，改为按模型自动取值。
  const activeModel = out.models.find((m) => m.id === out.model) || out.models[0]
  if (Number(out.contextWindow) === 128000 && Number(out.maxTokens) === 32768 && activeModel && activeModel.contextWindow && activeModel.maxTokens) {
    out.contextWindow = 0
    out.maxTokens = 0
  }
  return out
}

export function permissionModeOf(cfg) {
  return cfg && cfg.permissions && cfg.permissions.mode === 'full' ? 'full' : 'workspace'
}

export function normalizeConfig(input, base = DEFAULT_CONFIG) {
  const cfg = clone(base)
  cfg.ui = { ...DEFAULT_CONFIG.ui, ...(cfg.ui && typeof cfg.ui === 'object' ? cfg.ui : {}) }
  cfg.context = { ...DEFAULT_CONFIG.context, ...(cfg.context && typeof cfg.context === 'object' ? cfg.context : {}) }
  cfg.context.autoCompact = cfg.context.autoCompact !== false
  const ccp = Number(cfg.context.compactPercent)
  cfg.context.compactPercent = Number.isFinite(ccp) ? Math.min(COMPACT_PERCENT_MAX, Math.max(COMPACT_PERCENT_MIN, Math.round(ccp))) : DEFAULT_COMPACT_PERCENT
  cfg.permissions = { mode: permissionModeOf(cfg) }
  if (!cfg.subModels || typeof cfg.subModels !== 'object' || Array.isArray(cfg.subModels)) cfg.subModels = {}
  if (input && typeof input === 'object') {
    if (input.permissions && typeof input.permissions === 'object' && PERMISSION_MODES.includes(input.permissions.mode)) {
      cfg.permissions.mode = input.permissions.mode
    }
    if (typeof input.workspaceDir === 'string') cfg.workspaceDir = input.workspaceDir.trim()
    if (typeof input.knowledgeDir === 'string') cfg.knowledgeDir = input.knowledgeDir.trim().replace(/^"|"$/g, '').trim().slice(0, 600)
    for (const field of ['engineeringRules', 'userIdentity', 'assistantIdentity']) {
      if (typeof input[field] === 'string') cfg[field] = input[field].trim().slice(0, 4000)
    }
    if (!cfg.assistantIdentity) cfg.assistantIdentity = DEFAULT_ASSISTANT_IDENTITY
    const port = Number(input.port)
    if (Number.isInteger(port) && port > 0 && port < 65536) cfg.port = port
    if (input.context && typeof input.context === 'object') {
      if (typeof input.context.autoCompact === 'boolean') cfg.context.autoCompact = input.context.autoCompact
      const pct = Number(input.context.compactPercent)
      if (Number.isFinite(pct)) cfg.context.compactPercent = Math.min(COMPACT_PERCENT_MAX, Math.max(COMPACT_PERCENT_MIN, Math.round(pct)))
    }
    if (input.ui && typeof input.ui === 'object') {
      const u = input.ui
      if (typeof u.showUsage === 'boolean') cfg.ui.showUsage = u.showUsage
      if (u.stepDetail === 'detailed' || u.stepDetail === 'simple') cfg.ui.stepDetail = u.stepDetail
      if (u.replyKeep === 'all' || u.replyKeep === 'final') cfg.ui.replyKeep = u.replyKeep
      if (typeof u.themeTransparency === 'number' && Number.isFinite(u.themeTransparency)) {
        cfg.ui.themeTransparency = Math.min(80, Math.max(0, Math.round(u.themeTransparency)))
      }
    }
    if (input.llm && typeof input.llm === 'object') {
      const llm = input.llm
      const removed = new Set(Array.isArray(cfg.llm.removed) ? cfg.llm.removed : [])
      if (llm.providers && typeof llm.providers === 'object') {
        for (const [key, val] of Object.entries(llm.providers)) {
          if (!KEY_RE.test(key) || !val || typeof val !== 'object') continue
          const presetBase = PROVIDER_PRESETS[key] || { ...GENERIC_PROVIDER, id: key }
          const curBase = cfg.llm.providers[key] || presetBase
          // 旧版内置预设写死的容量不是用户设置，迁移时直接清空，改按模型自动生成。
          let valClean = val
          const legacyMax = { huosan: [384000, 128000], deepseek: [256000], local: [128000] }[key] || []
          const legacyCw = key === 'local' ? [1000000] : []
          if (legacyMax.length || legacyCw.length) {
            const next = { ...valClean }
            if (legacyMax.includes(Number(next.maxTokens))) next.maxTokens = 0
            if (legacyCw.includes(Number(next.contextWindow))) next.contextWindow = 0
            if (Array.isArray(next.models)) {
              next.models = next.models.map((m) => {
                if (!m || typeof m !== 'object') return m
                const out = { ...m }
                if (legacyMax.includes(Number(out.maxTokens))) out.maxTokens = 0
                if (legacyCw.includes(Number(out.contextWindow))) out.contextWindow = 0
                return out
              })
            }
            valClean = next
          }
          const merged = mergeProfile(curBase, valClean)
          if (!Array.isArray(valClean.models) && Array.isArray(curBase.models)) merged.models = normalizeModels(curBase.models)
          cfg.llm.providers[key] = merged
          removed.delete(key)
        }
      }
      if (Array.isArray(llm.removed)) {
        for (const key of llm.removed) {
          if (typeof key === 'string' && KEY_RE.test(key)) removed.add(key)
        }
      }
      for (const key of removed) delete cfg.llm.providers[key]
      cfg.llm.removed = [...removed]
      if (typeof llm.active === 'string' && cfg.llm.providers[llm.active]) cfg.llm.active = llm.active
      if (!cfg.llm.providers[cfg.llm.active]) {
        const keys = Object.keys(cfg.llm.providers)
        cfg.llm.active = keys.includes('huosan') ? 'huosan' : (keys[0] || '')
      }
    }
    if (input.subModels && typeof input.subModels === 'object' && !Array.isArray(input.subModels)) {
      const cleaned = {}
      for (const [id, v] of Object.entries(input.subModels)) {
        if (!KEY_RE.test(id) || !v || typeof v !== 'object') continue
        const provider = typeof v.provider === 'string' ? v.provider.trim() : ''
        const model = typeof v.model === 'string' ? v.model.trim() : ''
        if (KEY_RE.test(provider) && MODEL_KEY_RE.test(model) && cfg.llm.providers[provider]) cleaned[id] = { provider, model }
      }
      cfg.subModels = cleaned
    }
  }
  {
    const migratedSubs = {}
    for (const [id, v] of Object.entries(cfg.subModels)) {
      const target = LEGACY_DOMAIN_MAP[id] || id
      if (!migratedSubs[target] || !LEGACY_DOMAIN_MAP[id]) migratedSubs[target] = v
    }
    cfg.subModels = migratedSubs
  }
  for (const [id, v] of Object.entries(cfg.subModels)) {
    if (!v || !v.provider || !cfg.llm.providers[v.provider]) delete cfg.subModels[id]
  }
  return cfg
}

export function loadConfig() {
  try {
    if (!existsSync(CONFIG_FILE)) {
      const fresh = clone(DEFAULT_CONFIG)
      saveConfig(fresh)
      return loadConfig()
    }
    const raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    return normalizeConfig(raw)
  } catch {
    // 配置损坏：保留原文件并另存备份，返回默认配置但不覆盖原文件（等用户明确保存再写入）
    try {
      if (existsSync(CONFIG_FILE)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        copyFileSync(CONFIG_FILE, CONFIG_FILE + '.corrupt-' + stamp)
      }
    } catch { /* 备份失败不阻断启动 */ }
    return clone(DEFAULT_CONFIG)
  }
}

export function saveConfig(cfg) {
  mkdirSync(DATA_DIR, { recursive: true })
  const safe = clone(cfg)
  for (const raw of Object.values((safe.llm && safe.llm.providers) || {})) {
    if (raw && typeof raw === 'object') raw.apiKey = ''
  }
  const tmp = CONFIG_FILE + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  writeFileSync(tmp, JSON.stringify(safe, null, 2) + '\n', 'utf8')
  renameSync(tmp, CONFIG_FILE)
}

/** 给前端的配置视图：附带 hasKey / envDetected；不返回明文 apiKey（密码框留空表示不修改）。 */
export function publicConfig(cfg) {
  const workspaceDir = workspaceDirOf(cfg)
  const recordsDir = recordsDirOf(cfg)
  const outputsDir = outputsDirOf(cfg)
  const prof = activeProfile(cfg)
  const view = clone(cfg)
  if (!view.subModels || typeof view.subModels !== 'object') view.subModels = {}
  for (const key of Object.keys(view.llm.providers)) {
    const raw = view.llm.providers[key]
    raw.hasKey = Boolean(resolveApiKey(raw, key))
    raw.envDetected = Boolean(raw.apiKeyEnv && envFallback(raw.apiKeyEnv))
    raw.apiKey = ''
  }
  const requestedWorkspaceDir = normalizeWorkspaceDir(cfg && cfg.workspaceDir) || workspaceDir
  const workspaceFallback = Boolean(
    !process.env.TY_WORKSPACE_DIR && requestedWorkspaceDir
    && resolve(requestedWorkspaceDir).toLowerCase() !== resolve(workspaceDir).toLowerCase(),
  )
  return {
    ...view,
    workspaceDir,
    resolved: {
      workspaceDir,
      requestedWorkspaceDir,
      workspaceFallback,
      defaultWorkspaceDir: DEFAULT_WORKSPACE_DIR,
      recordsDir,
      outputsDir,
      knowledgeDir: knowledgeDirOf(cfg),
      permissionMode: permissionModeOf(cfg),
      mode: prof.mode,
      provider: prof.provider,
      providerId: prof.providerId,
      name: prof.name,
      protocol: prof.protocol,
      model: prof.model,
      baseUrl: prof.baseUrl,
      contextWindow: prof.contextWindow,
      maxTokens: prof.maxTokens,
      reasoningEffort: prof.reasoningEffort,
      supportsReasoning: prof.supportsReasoning,
      supportedEfforts: prof.supportedEfforts,
      hasKey: Boolean(prof.apiKey),
      subModels: Object.fromEntries(Object.keys(view.subModels).map((id) => {
        const r = subProfileFor(cfg, id)
        return [id, { provider: r.profile.provider, providerName: r.profile.name, model: r.profile.model, inherited: r.inherited }]
      })),
    },
  }
}
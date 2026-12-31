/**
 * 全领域智能助手 · HTTP 服务
 * - 静态托管 web/（浏览器前端）
 * - /api/*：配置、领域、会话、聊天 SSE、提问回答、中断
 * 只监听 127.0.0.1；数据全部在 data/ 下。
 */
import { createServer, request as httpRequest } from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, mkdirSync, statSync, writeFileSync, rmSync, openSync, closeSync, renameSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DATA_DIR, ROOT, WEB_DIR, DEFAULT_WORKSPACE_DIR, SUBTASKS_DIR, DEFAULT_PORT } from './runtime/paths.mjs'
import { runStartupIntegrity, protectionStatus, restoreFromBackup } from './runtime/integrity.mjs'
import { loadConfig, saveConfig, normalizeConfig, publicConfig, activeProfile, resolveApiKey, PROTOCOLS, workspaceDirOf, recordsDirOf, outputsDirOf, ensureWorkspaceDirs, checkWorkspaceDir, permissionModeOf, knowledgeDirOf, checkKnowledgeDir } from './runtime/config.mjs'
import { countKnowledgeFiles } from './runtime/knowledge.mjs'
import { fetchProviderModels, streamChat } from './runtime/llm.mjs'
import { inferModelCapabilities } from './runtime/model-meta.mjs'
import { splitApiKeys, persistEnvVars, hydrateUserEnvVars, removeEnvVars, secretsHealth, exportSecretsBackup, importSecretsBackup, ENV_NAME_RE, defaultApiKeyEnv, migrateSecretEnvNames } from './runtime/secrets.mjs'
import { listSessions, createSession, getSession, saveSession, flushSessionArchive, deleteSession, repairSession, titleFromText, validId, importWorkspaceRecords, appendWorklog } from './runtime/sessions.mjs'
import { runTurn } from './runtime/agent-loop.mjs'
import { listDomains, resolveDomain, createDynamicDomain } from './runtime/domains.mjs'
import { runExpertTurn } from './runtime/expert-chat.mjs'
import { domainToolSummaries } from './runtime/domain-tools.mjs'
import { terminalInfo } from './runtime/terminal.mjs'
import { parseAttachmentInputs, saveAttachments, safeAttachmentServe } from './runtime/attachments.mjs'
import { cleanupWorkspaceTempRoot, cleanWorkspaceAllTemp } from './runtime/cleanup.mjs'
import { compactSessionIfNeeded, contextMessagesOf } from './runtime/context.mjs'
import { parseManualCommand } from './runtime/manual-commands.mjs'
import { createSleepGuard } from './runtime/power.mjs'
import { createScheduler } from './runtime/scheduler.mjs'
import { createAutomationStore, buildAutomationPrompt, buildAutomationDisplay } from './runtime/automations.mjs'
import { listCustomTools, deleteCustomTool, publicCustomTool } from './runtime/custom-tools.mjs'
import { listBugReports, deleteBugReport, clearBugReports } from './runtime/self-repair.mjs'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
}

const log = (...args) => {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), line)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sessionSubagents(sid) {
  const dir = join(SUBTASKS_DIR, String(sid))
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const r = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      out.push({
        taskId: r.taskId, callId: r.callId || '', domain: r.domain, domainName: r.domainName || r.domain,
        title: r.title || '未命名子任务', task: String(r.task || '').slice(0, 8000), status: r.ok ? 'done' : (r.stopped ? 'stopped' : 'fail'),
        ok: Boolean(r.ok), stopped: Boolean(r.stopped), error: r.lastError || '',
        steps: Number(r.steps) || 0, ms: Number(r.ms) || 0, files: Array.isArray(r.files) ? r.files : [],
        usage: r.usage || null, model: r.model || '', providerName: r.providerName || '', inherited: Boolean(r.inherited),
        result: String(r.finalText || '').slice(0, 4000), createdAt: Number(r.createdAt) || 0,
        tools: (Array.isArray(r.toolLog) ? r.toolLog : []).map((t) => ({
          id: t.id, name: t.name, args: t.args, status: t.status || 'done', ms: Number(t.ms) || 0,
          result: String(t.result || '').slice(0, 2000),
        })),
      })
    } catch { /* 跳过损坏记录 */ }
  }
  out.sort((a, b) => a.createdAt - b.createdAt)
  return out
}

function sessionSubtaskTranscript(sid, taskId) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(taskId || ''))) return null
  const file = join(SUBTASKS_DIR, String(sid), String(taskId) + '.json')
  if (!existsSync(file)) return null
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'))
    const toText = (content) => {
      if (typeof content === 'string') return content
      if (Array.isArray(content)) return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('')
      return ''
    }
    return {
      taskId: r.taskId || taskId, sessionId: String(sid), callId: r.callId || '', domain: r.domain || '', domainName: r.domainName || r.domain || '',
      title: r.title || '未命名子任务', task: String(r.task || '').slice(0, 12000),
      status: r.pendingApproval ? 'pending' : (r.ok ? 'done' : (r.stopped ? 'stopped' : 'fail')),
      model: r.model || '', providerName: r.providerName || '', inherited: Boolean(r.inherited),
      steps: Number(r.steps) || 0, ms: Number(r.ms) || 0, files: Array.isArray(r.files) ? r.files : [],
      usage: r.usage || null, result: String(r.finalText || ''), error: String(r.lastError || ''),
      reasoning: String(r.reasoning || ''),
      timeline: Array.isArray(r.timeline) && r.timeline.length ? r.timeline : [
        ...(String(r.reasoning || '').trim() ? [{ type: 'think', text: String(r.reasoning) }] : []),
        ...(Array.isArray(r.toolLog) ? r.toolLog : []).map((t) => ({ type: 'tool', id: String(t.id || '') })),
      ],
      createdAt: Number(r.createdAt) || 0,
      tools: (Array.isArray(r.toolLog) ? r.toolLog : []).map((t) => ({
        id: t.id || '', name: t.name || '', args: t.args, status: t.status || 'done', ms: Number(t.ms) || 0, result: String(t.result || '').slice(0, 8000),
      })),
      conversation: (Array.isArray(r.messages) ? r.messages : [])
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
        .map((m) => ({ role: m.role, content: toText(m.content).trim(), images: Array.isArray(m.images) ? m.images.length : 0 }))
        .filter((m) => m.content)
        .slice(-80)
        .map((m) => ({ ...m, content: m.content.slice(0, 6000) })),
    }
  } catch {
    return null
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function writeFileAtomic(target, data, mode = 0o600) {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = target + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  writeFileSync(tmp, data, { encoding: 'utf8', mode })
  renameSync(tmp, target)
}

/** 规范化 API 地址的来源（协议 + 主机 + 有效端口），用于判断能否复用已保存密钥。 */
function originOfUrl(raw) {
  let u
  try { u = new URL(String(raw || '').trim()) } catch {
    const err = new Error('API 地址格式不合法')
    err.status = 400
    throw err
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const err = new Error('API 地址只支持 http/https')
    err.status = 400
    throw err
  }
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  return { protocol: u.protocol, origin: `${u.protocol}//${u.hostname.toLowerCase()}:${port}` }
}

function readJson(req, limit = 2 * 1024 * 1024) {  return new Promise((resolveBody, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      const err = new Error(`请求体过大（超过 ${limit} 字节上限）`)
      err.status = 413
      req.resume()
      reject(err)
      return
    }
    let size = 0
    let failed = false
    const chunks = []
    req.on('data', (c) => {
      if (failed) return
      size += c.length
      if (size > limit) {
        failed = true
        chunks.length = 0
        const err = new Error(`请求体过大（超过 ${limit} 字节上限）`)
        err.status = 413
        reject(err)
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (failed) return
      if (!chunks.length) return resolveBody({})
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        const err = new Error('请求体不是合法 JSON')
        err.status = 400
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

const CHAT_BODY_LIMIT = 320 * 1024 * 1024
const ASK_TIMEOUT_MS = Math.max(100, Number(process.env.TY_ASK_TIMEOUT_MS) || 5 * 60 * 1000)

const sseSend = (res, event, data) => {
  if (res.writableEnded) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  try { rel = decodeURIComponent(rel) } catch { /* 原样 */ }
  const target = resolve(WEB_DIR, rel)
  if (target !== WEB_DIR && !target.startsWith(WEB_DIR + sep)) {
    res.writeHead(403); res.end('forbidden'); return
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found'); return
  }
  res.writeHead(200, { 'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' })
  res.end(readFileSync(target))
}

const SKIP_DIR_NAMES = new Set(['$Recycle.Bin', 'System Volume Information', '$RECYCLE.BIN', 'Recovery'])

function listWindowsDrives() {
  if (process.platform !== 'win32') return []
  const out = []
  for (let code = 67; code <= 90; code++) {
    const root = String.fromCharCode(code) + ':\\'
    try { if (statSync(root).isDirectory()) out.push(root) } catch { /* 盘符不存在 */ }
  }
  return out
}

/** 浏览本机目录：只列出子文件夹，不读文件内容。供工作区路径选择器使用。 */
function browseLocalDir(cfg, rawInput = '') {
  const drives = listWindowsDrives()
  const home = homedir()
  const defaultPath = DEFAULT_WORKSPACE_DIR
  const workspaceDir = workspaceDirOf(cfg)
  const existsDir = (p) => { try { return Boolean(p) && statSync(p).isDirectory() } catch { return false } }

  let raw = String(rawInput || '').trim()
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(home, raw.slice(1).trimStart('/', '\\'))
  if (!raw) raw = [workspaceDir, defaultPath, home, ...drives, process.cwd()].find((p) => existsDir(p)) || home
  const current = resolve(raw)
  if (!existsSync(current)) {
    const err = new Error('目录不存在：' + current)
    err.status = 400
    throw err
  }
  if (!statSync(current).isDirectory()) {
    const err = new Error('不是文件夹路径：' + current)
    err.status = 400
    throw err
  }
  let entries = []
  try {
    entries = readdirSync(current, { withFileTypes: true })
  } catch (e) {
    const err = new Error('无法读取目录（可能没有访问权限）：' + String((e && e.message) || e))
    err.status = 403
    throw err
  }
  const dirs = []
  for (const ent of entries) {
    if (SKIP_DIR_NAMES.has(ent.name)) continue
    const full = join(current, ent.name)
    try {
      if (ent.isDirectory() || (ent.isSymbolicLink() && statSync(full).isDirectory())) dirs.push({ name: ent.name, path: full })
    } catch { /* 无权限或失效链接跳过 */ }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }))
  const truncated = dirs.length > 1000
  const parentPath = dirname(current)
  return {
    current,
    parent: parentPath && parentPath !== current ? parentPath : null,
    dirs: truncated ? dirs.slice(0, 1000) : dirs,
    truncated,
    drives,
    homeDir: home,
    defaultPath,
    workspaceDir,
    sep,
  }
}

export function createApp(options = {}) {
  let cfg = loadConfig()
  const initialDirs = ensureWorkspaceDirs(cfg)
  if (initialDirs.fallback) {
    log(`全领域智能助手：工作区路径不可用（${initialDirs.requested}），已自动回退到 ${initialDirs.workspaceDir}，可在 设置 → 工作区路径 重新选择`)
  }
  const staleTemp = cleanupWorkspaceTempRoot(initialDirs.workspaceDir)
  if (staleTemp) log(`全领域智能助手：已清理上次遗留的临时文件 ${staleTemp} 个`)
  const imported = importWorkspaceRecords(initialDirs.workspaceDir)
  if (imported.length) log(`全领域智能助手：已从工作区记录目录补入 ${imported.length} 条历史会话`)

  const SESSION_TOKEN = String(process.env.TY_SESSION_TOKEN || '').trim() || randomBytes(32).toString('hex')
  const DATA_DIR_HASH = createHash('sha256').update(DATA_DIR).digest('hex')
  const tokenFile = join(DATA_DIR, '.session-token')
  const persistToken = () => writeFileAtomic(tokenFile, SESSION_TOKEN)
  const deferTokenWrite = options && options.deferTokenWrite === true
  const tokenMatches = (candidate) => {
    const a = Buffer.from(String(candidate || ''), 'utf8')
    const b = Buffer.from(SESSION_TOKEN, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const cookieToken = (req) => {
    const raw = String(req.headers.cookie || '')
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=')
      if (idx < 0) continue
      if (part.slice(0, idx).trim() === 'ty_session') {
        try { return decodeURIComponent(part.slice(idx + 1).trim()) } catch { return '' }
      }
    }
    return ''
  }

  const activeRuns = new Map()
  const liveTurns = new Map()
  const liveTurnOf = (sid) => {
    let live = liveTurns.get(sid)
    if (!live) {
      live = { turnId: '', startedAt: Date.now(), text: '', reasoning: '', segments: [], audits: [], tools: new Map(), subagents: new Map(), stats: null }
      liveTurns.set(sid, live)
    }
    return live
  }
  const recordLiveEvent = (sid, ev) => {
    const live = liveTurns.get(sid)
    if (!live || !ev) return
    const event = ev.event
    const data = ev.data || {}
    if (event === 'turn') live.turnId = String(data.turnId || live.turnId || '')
    else if (event === 'delta') live.text += String(data.text || '')
    else if (event === 'reasoning') {
      if (data.taskId) {
        const sub = live.subagents.get(String(data.taskId))
        if (sub) {
          const chunk = String(data.text || '')
          if (data.reset) {
            sub.reasoning = ''
            if (sub.timeline[sub.timeline.length - 1]?.type === 'think') sub.timeline.pop()
          } else {
            sub.reasoning = String(sub.reasoning || '') + chunk
            if (chunk) {
              const last = sub.timeline[sub.timeline.length - 1]
              if (last && last.type === 'think') last.text += chunk
              else sub.timeline.push({ type: 'think', text: chunk })
            }
          }
          if (sub.reasoning.length > 300000) sub.reasoning = sub.reasoning.slice(-300000)
        }
      } else live.reasoning += String(data.text || '')
    }
    else if (event === 'reset') {
      live.text = ''
      live.reasoning = ''
    } else if (event === 'segment') {
      if (String(data.text || '').trim()) live.segments.push(String(data.text))
      live.text = ''
      live.reasoning = ''
    } else if (event === 'audit') {
      if (data.text) live.audits.push(String(data.text))
      if (live.audits.length > 30) live.audits.shift()
    } else if (event === 'usage' && data.stats) {
      live.stats = data.stats
    } else if (event === 'tool') {
      const id = String(data.id || '')
      if (!id) return
      if (data.taskId) {
        const sub = live.subagents.get(String(data.taskId))
        if (!sub) return
        let tool = sub.tools.find((t) => t.id === id)
        if (!tool) {
          tool = { id, name: data.name, args: data.args, status: 'running', ms: 0, result: '' }
          sub.tools.push(tool)
          if (!sub.timeline.some((e) => e.type === 'tool' && e.id === id)) sub.timeline.push({ type: 'tool', id })
        }
        if (data.phase === 'start') { tool.args = data.args; tool.status = 'running' }
        else if (data.phase === 'end') {
          tool.status = data.status || 'done'
          tool.ms = Number(data.ms) || 0
          tool.result = String(data.result || data.preview || '')
          sub.steps = (Number(sub.steps) || 0) + 1
        }
        return
      }
      if (data.phase === 'start') {
        live.tools.set(id, { id, name: data.name, args: data.args, status: 'running', ms: 0, result: '' })
      } else if (data.phase === 'end') {
        const ent = live.tools.get(id) || { id, name: data.name, args: undefined, status: 'done', ms: 0, result: '' }
        ent.name = data.name || ent.name
        ent.status = data.status || (String(data.result || '').startsWith('工具执行出错') || String(data.result || '').startsWith('权限不足') ? 'fail' : 'done')
        ent.ms = Number(data.ms) || 0
        ent.result = String(data.result || data.preview || '')
        live.tools.set(id, ent)
      }
      if (live.tools.size > 200) {
        const first = live.tools.keys().next().value
        if (first !== undefined) live.tools.delete(first)
      }
    } else if (event === 'subagent') {
      const taskId = String(data.taskId || '')
      if (!taskId) return
      if (data.phase === 'start') {
        live.subagents.set(taskId, {
          taskId, callId: data.callId || '', domain: data.domain, domainName: data.domainName || data.domain,
          title: data.title || '未命名子任务', task: String(data.task || '').slice(0, 8000), status: 'running', ok: false, stopped: false, error: '',
          steps: 0, ms: 0, files: [], result: '', createdAt: Number(data.createdAt) || Date.now(),
          model: data.model || '',
          tools: Array.isArray(data.tools) ? data.tools.map((t) => ({ ...t })) : [],
          reasoning: String(data.reasoning || ''),
          timeline: Array.isArray(data.timeline) ? data.timeline.map((e) => ({ ...e })) : [],
        })
      } else if (data.phase === 'end') {
        const cur = live.subagents.get(taskId) || {
          taskId, callId: data.callId || '', domain: data.domain, domainName: data.domainName || data.domain,
          title: data.title || '未命名子任务', createdAt: Number(data.createdAt) || Date.now(), tools: [], reasoning: '', timeline: [],
        }
        cur.status = data.status || (data.ok ? 'done' : (data.stopped ? 'stopped' : 'fail'))
        cur.ok = Boolean(data.ok); cur.stopped = Boolean(data.stopped); cur.error = String(data.error || '')
        cur.steps = Number(data.steps) || 0; cur.ms = Number(data.ms) || 0
        cur.files = Array.isArray(data.files) ? data.files : []
        cur.result = String(data.result || '').slice(0, 4000)
        cur.pendingApproval = Boolean(data.pendingApproval)
        live.subagents.set(taskId, cur)
      }
    }
  }
  const serializeLiveTurn = (sid) => {
    const live = liveTurns.get(sid)
    if (!live) return null
    return {
      turnId: live.turnId || '', startedAt: live.startedAt,
      text: live.text, reasoning: live.reasoning,
      segments: live.segments.slice(), audits: live.audits.slice(),
      tools: [...live.tools.values()].map((t) => ({ ...t })),
      subagents: [...live.subagents.values()].map((s) => ({ ...s, tools: (s.tools || []).map((t) => ({ ...t })), timeline: (s.timeline || []).map((e) => ({ ...e })) })),
      stats: live.stats || null,
      pendingAsks: [...pending.entries()]
        .filter(([key]) => key.startsWith(sid + ':'))
        .map(([key, ent]) => ({ callId: key.slice(sid.length + 1), questions: Array.isArray(ent && ent.questions) ? ent.questions : [] })),
      pendingPermissions: [...permissionPending.entries()]
        .filter(([, ent]) => ent && ent.sid === sid)
        .map(([requestId, ent]) => {
          const item = {
            requestId,
            tool: String(ent.tool || ''),
            action: String(ent.action || ''),
            target: String(ent.target || ''),
            detail: String(ent.detail || ''),
            workspaceDir: String(ent.workspaceDir || ''),
          }
          if (ent.kind) item.kind = String(ent.kind)
          return item
        }),
    }
  }
  const sleepGuard = createSleepGuard({ log })
  let closed = false
  const syncSleep = () => sleepGuard.sync(closed ? 0 : activeRuns.size)
  const runSettled = new Map()
  const startLocks = new Map()
  const pending = new Map()
  const permissionPending = new Map()
  const elevatedSessions = new Set()
  const computerApprovedSessions = new Set()
  let configQueue = Promise.resolve()
  const withConfigLock = (fn) => {
    const next = configQueue.then(fn, fn)
    configQueue = next.then(() => {}, () => {})
    return next
  }

  const hasPending = (sid) => [...pending.keys()].some((k) => k.startsWith(sid + ':'))

  async function runManualCommand(command, { session, cfg, workspaceDir, signal, sid }) {
    if (command.name === 'cleanup') {
      const otherActive = [...activeRuns.keys()].filter((id) => id !== sid)
      const removed = cleanWorkspaceAllTemp(workspaceDir, { skipSessionIds: otherActive })
      const kept = otherActive.length ? `；另有 ${otherActive.length} 个正在运行的会话，其临时目录已保留` : ''
      appendWorklog(session, { kind: 'note', text: `手动清理临时文件：删除 ${removed} 个${kept}` })
      if (removed > 0) return `已手动清理工作区临时文件 **${removed} 个**（\`.tmp\`）${kept}。`
      return `工作区临时目录已是干净的，没有需要清理的文件${kept}。`
    }
    const profile = activeProfile(cfg)
    if (!String(profile.baseUrl || '').trim() || !String(profile.model || '').trim()) {
      return '上下文压缩失败：尚未配置模型，请先到 设置 → 模型 填写接口地址、模型名称和 API Key。'
    }
    try {
      const cr = await compactSessionIfNeeded({
        session,
        profile,
        cfg,
        system: String(session?.context?.summary || ''),
        tools: [],
        modelMessages: contextMessagesOf(session),
        signal,
        force: true,
      })
      if (signal.aborted) throw signal.reason || new Error('已停止')
      if (!cr.compacted) {
        const reasonText = cr.reason === 'no-messages-to-compact'
          ? '当前会话没有可压缩的消息。'
          : cr.reason === 'no-progress'
            ? '当前会话消息太少，暂无可压缩的历史（至少需要保留最近一个完整消息组）。'
            : `未执行压缩（${cr.reason || '未知原因'}）。`
        return `上下文压缩：${reasonText}`
      }
      return `已手动压缩上下文（第 **${cr.count}** 次）：已总结 ${cr.coveredMessages} 条历史消息，保留最近 ${cr.keptMessages} 条新消息；压缩前约 ${cr.beforeTokens} tokens，压缩后约 ${cr.afterTokens} tokens。摘要已写入本会话上下文，后续对话将按摘要继续。`
    } catch (error) {
      if (signal.aborted) throw error
      const msg = String((error && error.message) || error || '未知错误')
      return `上下文压缩失败：${msg}`
    }
  }

  async function handleChat(req, res, sid) {
    const scheduled = String(req.headers['x-ty-scheduled'] || '') === '1'
    const declaredLength = Number(req.headers['content-length'])
    if (Number.isFinite(declaredLength) && declaredLength > CHAT_BODY_LIMIT) {
      req.resume()
      return sendJson(res, 413, { error: `请求体过大（超过 ${CHAT_BODY_LIMIT} 字节上限）` })
    }
    const body = await readJson(req, CHAT_BODY_LIMIT)
    const autoId = String((body && body.automationId) || '').trim()
    const autoRequested = Boolean(body && (body.automation === true || autoId))
    let autoTask = null
    if (autoRequested) {
      if (scheduled || body.acceptAutomationRisk !== true) return sendJson(res, 400, { error: '自动化任务必须明确确认风险后才能执行' })
      autoTask = autoId ? automations.get(autoId) : null
      if (!autoTask) return sendJson(res, 404, { error: '自动化任务不存在' })
    }
    const automation = Boolean(autoTask)
    const text = autoTask ? buildAutomationPrompt(autoTask) : String((body && body.text) || '').trim()
    const parsedAttachments = parseAttachmentInputs(body && body.attachments, body && body.images)
    if (parsedAttachments.error) return sendJson(res, 400, { error: parsedAttachments.error })
    const pendingAttachments = parsedAttachments.attachments
    if (!text && !pendingAttachments.length) return sendJson(res, 400, { error: '消息不能为空' })
    const manualCommand = pendingAttachments.length ? null : parseManualCommand(text)
    const profileCheck = activeProfile(cfg)
    if (!manualCommand && (!String(profileCheck.baseUrl || '').trim() || !String(profileCheck.model || '').trim())) {
      return sendJson(res, 400, { error: '尚未配置模型：请先到 设置 → 模型 填写接口地址、模型名称和 API Key。' })
    }
    if (!getSession(sid)) return sendJson(res, 404, { error: '会话不存在' })

    // 抢占式插队：正在输出或挂起等回答时收到新指令，中止当前轮并优先处理新指令
    const prevLock = startLocks.get(sid) || Promise.resolve()
    let releaseLock
    const myLock = new Promise((r) => { releaseLock = r })
    startLocks.set(sid, prevLock.catch(() => {}).then(() => myLock))
    await prevLock.catch(() => {})

    let session
    let controller
    let settledPromise
    let markSettled
    let interrupted = false
    try {
      if (activeRuns.has(sid) || hasPending(sid)) {
        interrupted = true
        const oldCtrl = activeRuns.get(sid)
        if (oldCtrl) oldCtrl.abort(new Error('已被新指令插队'))
        for (const [key, ent] of [...pending.entries()]) {
          if (!key.startsWith(sid + ':')) continue
          try { ent.cancel?.() } catch { /* 忽略 */ }
          pending.delete(key)
        }
        const oldSettled = runSettled.get(sid)
        if (oldSettled) await oldSettled.promise
      }
      session = getSession(sid)
      if (!session) return sendJson(res, 404, { error: '会话不存在' })
      if (session.messages.filter((m) => m.role === 'user').length === 0 && (!session.title || session.title === '新会话')) {
        session.title = titleFromText(text || (pendingAttachments[0] && pendingAttachments[0].name) || '附件任务')
      }
      const userMsg = { role: 'user', content: text, at: Date.now() }
      if (pendingAttachments.length) userMsg.attachments = saveAttachments(workspaceDirOf(cfg), sid, pendingAttachments)
      session.messages.push(userMsg)
      appendWorklog(session, {
        kind: 'user',
        text: `${text || '（仅附件）'}${pendingAttachments.length ? `（附件 ${pendingAttachments.length} 个：${pendingAttachments.map((a) => a.name).join('、')}）` : ''}`,
      })
      saveSession(session)
      if (autoTask) {
        try { automations.markRun(autoTask.id, sid) } catch { /* 记录执行次数失败不阻断 */ }
      }

      controller = new AbortController()
      settledPromise = new Promise((r) => { markSettled = r })
      runSettled.set(sid, { promise: settledPromise })
      activeRuns.set(sid, controller)
      if (!manualCommand) liveTurnOf(sid).startedAt = Date.now()
      syncSleep()
    } catch (err) {
      releaseLock()
      if (!res.headersSent) return sendJson(res, 500, { error: String((err && err.message) || err) })
      return res.end()
    }
    releaseLock()

    const signal = controller.signal
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (interrupted) sseSend(res, 'preempted', { message: '已插队：上一轮已停止，优先处理新指令' })
    sseSend(res, 'meta', { sessionId: sid, title: session.title })

    const hb = setInterval(() => {
      if (!res.writableEnded) { try { res.write(': ping\n\n') } catch { /* 忽略 */ } }
    }, 15000)
    if (hb.unref) hb.unref()
    // 连接断开不再中止任务：刷新页面后任务继续完成并落盘，重新打开会话即可看到结果；停止按钮走 /stop。

    const waitAnswer = (wsid, callId, questions) => {
      if (scheduled || automation) {
        return Promise.resolve({
          answers: [],
          note: automation
            ? '当前是自动化任务自动执行，无法弹窗向用户提问。请根据任务计划、操作规程与已有信息做出合理假设继续完成，并在最终答复中说明所做的假设。'
            : '当前是定时任务自动执行，无法弹窗向用户提问。请根据任务内容和已有信息合理假设继续完成，并在最终答复中说明所做的假设。',
        })
      }
      return new Promise((resolveAns, rejectAns) => {
        const key = wsid + ':' + callId
        let timer = null
        const cleanup = () => {
          if (timer) clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          pending.delete(key)
        }
        const onAbort = () => {
          cleanup()
          rejectAns(signal.reason || new Error('已停止'))
        }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        const entry = {
          questions: Array.isArray(questions) ? questions : [],
          resolve: (payload) => { cleanup(); resolveAns(payload) },
          cancel: () => { cleanup(); rejectAns(signal.reason || new Error('已停止')) },
        }
        pending.set(key, entry)
        sseSend(res, 'ask', { callId, questions: entry.questions })
        timer = setTimeout(() => {
          const ent = pending.get(key)
          if (!ent) return
          const secs = Math.round(ASK_TIMEOUT_MS / 1000)
          sseSend(res, 'ask-timeout', { callId, message: `提问等待超时（${secs} 秒未作答），已按默认假设继续` })
          ent.resolve({
            answers: [],
            timedOut: true,
            note: `等待用户回答超时（${secs} 秒未作答）。请根据任务内容和已有信息合理假设继续完成，并在最终答复中说明未确认的假设。`,
          })
        }, ASK_TIMEOUT_MS)
        if (timer.unref) timer.unref()
      })
    }

    try {
      const workspaceDir = workspaceDirOf(cfg)
      const profile = activeProfile(cfg)
      const computerApprovedAgents = new Set()
      const requestComputerControl = (info) => new Promise((resolvePerm, rejectPerm) => {
        if (scheduled) { resolvePerm(false); return }
        const agentKey = String((info && info.agentKey) || 'main')
        if (automation || computerApprovedAgents.has(agentKey) || computerApprovedSessions.has(sid)) { resolvePerm(true); return }
        const requestId = 'pc-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
        const action = String((info && info.action) || '控制电脑')
        const target = String((info && info.target) || '')
        const detail = String((info && info.detail) || '')
        let timer = null
        const onAbort = () => {
          if (timer) clearTimeout(timer)
          permissionPending.delete(requestId)
          rejectPerm(signal.reason || new Error('已停止'))
        }
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          const ent = permissionPending.get(requestId)
          if (!ent) return
          permissionPending.delete(requestId)
          signal.removeEventListener('abort', onAbort)
          resolvePerm(false)
        }, 120000)
        if (timer.unref) timer.unref()
        permissionPending.set(requestId, {
          sid,
          kind: 'computer',
          tool: 'computer',
          action,
          target,
          detail,
          workspaceDir,
          resolve: (payload) => {
            if (timer) clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            permissionPending.delete(requestId)
            const allow = Boolean(payload && payload.allow)
            if (allow) {
              if (payload.scope === 'session') computerApprovedSessions.add(sid)
              else computerApprovedAgents.add(agentKey)
            }
            resolvePerm(allow)
          },
        })
        sseSend(res, 'permission', {
          requestId,
          kind: 'computer',
          tool: 'computer',
          action,
          target,
          detail,
          workspaceDir,
        })
      })
      const requestPermission = (info) => new Promise((resolvePerm, rejectPerm) => {
        if (scheduled) { resolvePerm(false); return }
        if (automation || permissionModeOf(cfg) === 'full' || elevatedSessions.has(sid)) { resolvePerm(true); return }
        const requestId = 'perm-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
        const tool = String((info && info.tool) || '')
        const action = String((info && info.action) || '')
        const target = String((info && info.target) || '')
        const detail = String((info && info.detail) || '')
        const wsOfReq = String((info && info.workspaceDir) || workspaceDir)
        let timer = null
        const onAbort = () => {
          if (timer) clearTimeout(timer)
          permissionPending.delete(requestId)
          rejectPerm(signal.reason || new Error('已停止'))
        }
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          const ent = permissionPending.get(requestId)
          if (!ent) return
          permissionPending.delete(requestId)
          signal.removeEventListener('abort', onAbort)
          resolvePerm(false)
        }, 120000)
        if (timer.unref) timer.unref()
        permissionPending.set(requestId, {
          sid,
          tool,
          action,
          target,
          detail,
          workspaceDir: wsOfReq,
          resolve: (payload) => {
            if (timer) clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            permissionPending.delete(requestId)
            const allow = Boolean(payload && payload.allow)
            if (allow && payload.scope === 'session') elevatedSessions.add(sid)
            resolvePerm(allow)
          },
        })
        sseSend(res, 'permission', {
          requestId,
          tool,
          action,
          target,
          detail,
          workspaceDir: wsOfReq,
        })
      })
      if (manualCommand) {
        const workspaceDir = workspaceDirOf(cfg)
        if (signal.aborted) throw signal.reason || new Error('已停止')
        const resultText = await runManualCommand(manualCommand, { session, cfg, workspaceDir, signal, sid })
        if (signal.aborted) throw signal.reason || new Error('已停止')
        session.messages.push({ role: 'assistant', content: resultText, at: Date.now() })
        saveSession(session)
        sseSend(res, 'segment', { text: resultText })
        sseSend(res, 'done', { reason: 'stop', steps: 0, manual: manualCommand.name })
      } else if (session.expert?.key && !automation) {
        const live = liveTurnOf(sid)
        for await (const ev of runExpertTurn({
          session, workspaceDir: workspaceDirOf(cfg), cfg, signal, requestPermission, requestComputerControl, log,
        })) {
          if (ev && (ev.event === 'done' || ev.event === 'turn') && ev.data && ev.data.turnId) live.turnId = ev.data.turnId
          recordLiveEvent(sid, ev)
          sseSend(res, ev.event, ev.data)
        }
      } else {
        const live = liveTurnOf(sid)
        for await (const ev of runTurn({ session, workspaceDir, profile, cfg, signal, waitAnswer, requestPermission, requestComputerControl, log, scheduled, automation })) {
          if (ev && ev.event === 'done' && ev.data && ev.data.turnId) live.turnId = ev.data.turnId
          recordLiveEvent(sid, ev)
          sseSend(res, ev.event, ev.data)
        }
      }
    } catch (error) {
      const aborted = signal.aborted
      try { repairSession(session) } catch { /* 收尾失败不拦 */ }
      const message = String((error && error.message) || error || '出错')
      if (!aborted) {
        try {
          session.messages.push({ role: 'notice', kind: 'error', content: message, at: Date.now() })
          saveSession(session)
        } catch { /* 忽略 */ }
        sseSend(res, 'error', { message })
      } else {
        const live = liveTurns.get(sid)
        sseSend(res, 'stopped', { message: String((signal.reason && signal.reason.message) || '已停止'), stats: (live && live.stats) || null })
      }
    } finally {
      clearInterval(hb)
      try { repairSession(session) } catch { /* 忽略 */ }
      try { flushSessionArchive(session) } catch { /* 忽略 */ }
      if (activeRuns.get(sid) === controller) activeRuns.delete(sid)
      if (liveTurns.has(sid)) liveTurns.delete(sid)
      syncSleep()
      if (runSettled.get(sid)?.promise === settledPromise) runSettled.delete(sid)
      markSettled()
      sseSend(res, 'close', { ok: true })
      if (!res.writableEnded) res.end()
    }
  }

  const isLocalOrigin = (origin, port) => {
    if (!origin) return true
    try {
      const u = new URL(origin)
      if (u.protocol !== 'http:') return false
      const p = Number(port || 0)
      return p > 0 && Number(u.port) === p && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
    } catch {
      return false
    }
  }

  function sseErrorOf(text) {
    for (const block of String(text || '').split(/\n\n+/)) {
      const lines = block.split(/\r?\n/)
      if (!lines.some((l) => l.trim() === 'event: error')) continue
      const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
      try { return String(JSON.parse(data).message || '执行失败') } catch { return '执行失败' }
    }
    return ''
  }

  async function runScheduledTask(task) {
    const sessionTitle = '[定时] ' + task.title
    let session = task.sessionId ? getSession(task.sessionId) : null
    if (!session) session = createSession(sessionTitle)
    else if (session.title !== sessionTitle && String(session.title || '').startsWith('[定时]')) {
      session.title = sessionTitle
      try { saveSession(session) } catch { /* 标题同步失败不影响执行 */ }
    }
    const addr = server.address()
    const port = addr && typeof addr === 'object' ? addr.port : 0
    if (!port) return { sessionId: session.id, status: 'error', error: '本地服务尚未就绪' }
    const payload = JSON.stringify({ text: task.prompt })
    return await new Promise((resolve) => {
      let settled = false
      const finish = (r0) => {
        if (settled) return
        settled = true
        let r = r0
        if (r && r.status === 'error') {
          const s = getSession(session.id)
          if (!s || !(s.messages || []).some((m) => m.role === 'user')) {
            try { deleteSession(session.id) } catch { /* 忽略 */ }
            r = { ...r, sessionId: '' }
          }
        }
        resolve({ sessionId: session.id, ...r })
      }
      let req
      try {
        req = httpRequest({
          host: '127.0.0.1',
          port,
          path: `/api/sessions/${session.id}/chat`,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-ty-scheduled': '1',
            authorization: `Bearer ${SESSION_TOKEN}`,
          },
        }, (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (c) => { text += c })
          res.on('aborted', () => finish({ status: 'error', error: '任务连接被中断' }))
          res.on('error', (e) => finish({ status: 'error', error: String((e && e.message) || e) }))
          res.on('end', () => {
            if (res.statusCode !== 200) {
              let msg = `HTTP ${res.statusCode}`
              try { msg = String(JSON.parse(text).error || msg) } catch { /* 忽略 */ }
              finish({ status: 'error', error: msg })
              return
            }
            const err = sseErrorOf(text)
            if (err) finish({ status: 'error', error: err })
            else finish({ status: 'success' })
          })
        })
      } catch (e) {
        return finish({ status: 'error', error: String((e && e.message) || e) })
      }
      req.on('error', (e) => finish({ status: 'error', error: String((e && e.message) || e) }))
      req.end(payload)
    })
  }

  const scheduler = createScheduler({ runTask: runScheduledTask, log })
  const automations = createAutomationStore()

  function resolveProbeApiKey(body, baseUrl) {
    if (body && typeof body === 'object' && body.apiKeyEnv !== undefined && String(body.apiKeyEnv || '').trim() !== '') {
      const err = new Error('接口不接受请求体中的 apiKeyEnv：请使用已保存提供商的密钥，或显式填写 apiKey')
      err.status = 400
      throw err
    }
    const providerKey = typeof body?.key === 'string' ? body.key : ''
    const providers = (cfg.llm && cfg.llm.providers) || {}
    const saved = providerKey && Object.prototype.hasOwnProperty.call(providers, providerKey) ? providers[providerKey] : null
    const explicit = String(body?.apiKey || '').trim()
    if (explicit) return explicit
    if (!saved || typeof saved !== 'object') {
      const err = new Error('请填写 API Key（未保存的新提供商必须显式提供密钥，不能借用环境变量）')
      err.status = 400
      throw err
    }
    const savedBase = String(saved.baseUrl || '').trim()
    if (!savedBase) {
      const err = new Error('已保存提供商缺少 API 地址：请显式填写 API Key，或先保存提供商地址')
      err.status = 400
      throw err
    }
    const savedOrigin = originOfUrl(savedBase)
    const reqOrigin = originOfUrl(baseUrl)
    if (savedOrigin.origin !== reqOrigin.origin) {
      const downgrade = savedOrigin.protocol === 'https:' && reqOrigin.protocol === 'http:'
      const err = new Error(downgrade
        ? '检测到尝试将已保存提供商的密钥从 HTTPS 降级发送到 HTTP 地址：请显式填写对应 API Key，或用独立密钥测试。'
        : '检测到尝试将已保存提供商的密钥发送到不同协议/主机/端口的新 API 地址：请显式填写对应 API Key，或先保存新地址。')
      err.status = 400
      throw err
    }
    const apiKey = resolveApiKey({ apiKey: '', apiKeyEnv: String(saved.apiKeyEnv || '') })
    if (!apiKey) {
      const err = new Error('未找到该已保存提供商的 API Key：请在表单中填写 API Key，或先在设置中保存提供商密钥')
      err.status = 400
      throw err
    }
    return apiKey
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const pathname = url.pathname
      const addr = server.address()
      const currentPort = addr && typeof addr === 'object' ? addr.port : 0
      const hasJson = (() => {
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
        return ct === 'application/json'
      })()
      const isHealth = pathname === '/api/health' && req.method === 'GET'
      const isShutdown = pathname === '/api/shutdown' && req.method === 'POST'
      if (pathname.startsWith('/api/') && !isHealth && !isShutdown) {
        if (!isLocalOrigin(req.headers.origin, currentPort)) return sendJson(res, 403, { error: '拒绝非本页来源的请求' })
        const auth = String(req.headers.authorization || '')
        const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
        const okToken = tokenMatches(bearer) || tokenMatches(cookieToken(req))
        if (!okToken) return sendJson(res, 401, { error: '未授权：缺少有效会话令牌' })
        if (['POST', 'PUT', 'PATCH'].includes(req.method) && !hasJson) {
          return sendJson(res, 415, { error: '请求必须使用 application/json' })
        }
      } else if (req.headers.origin && !isLocalOrigin(req.headers.origin, currentPort)) {
        return sendJson(res, 403, { error: '拒绝非本页来源的请求' })
      }
      if (!pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' })
        const bootToken = url.searchParams.get('token') || ''
        if (bootToken && tokenMatches(bootToken)) {
          const safeNext = pathname.startsWith('/') && !pathname.startsWith('//') && !pathname.startsWith('/\\') && !/[\r\n]/.test(pathname) ? pathname : '/'
          res.writeHead(302, {
            location: safeNext,
            'set-cookie': `ty_session=${encodeURIComponent(SESSION_TOKEN)}; HttpOnly; SameSite=Strict; Path=/`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return }
        return serveStatic(req, res, pathname)
      }

      if (isHealth) {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          dataDirHash: DATA_DIR_HASH,
          busy: activeRuns.size,
          sleepBlocked: sleepGuard.active,
        })
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        const profile = activeProfile(cfg)
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          terminal: await terminalInfo(),
          dataDirHash: DATA_DIR_HASH,
          secrets: secretsHealth(),
          workspaceDir: workspaceDirOf(cfg),
          recordsDir: recordsDirOf(cfg),
          outputsDir: outputsDirOf(cfg),
          domains: listDomains().map((d) => ({ id: d.id, name: d.name, brief: d.brief, skillName: d.skillName, skillDesc: d.skillDesc, subFields: d.subFields || [], tools: domainToolSummaries(d) })),
          llm: { mode: profile.mode, provider: profile.provider, protocol: profile.protocol, model: profile.model, baseUrl: profile.baseUrl, reasoningEffort: profile.reasoningEffort, hasKey: Boolean(profile.apiKey) },
          sessions: listSessions().length,
          busy: activeRuns.size,
          sleepBlocked: sleepGuard.active,
        })
      }

      if (pathname === '/api/protection' && req.method === 'GET') {
        return sendJson(res, 200, protectionStatus({ root: ROOT }))
      }

      if (pathname === '/api/protection/rollback' && req.method === 'POST') {
        const r = restoreFromBackup({ root: ROOT, relock: true, logger: log })
        if (!r.ok) return sendJson(res, 400, { error: r.error || '回滚失败', mismatches: r.mismatches || [] })
        return sendJson(res, 200, {
          ok: true, restored: r.restored, removed: r.removed, needRestart: true,
          status: protectionStatus({ root: ROOT }),
        })
      }

      if (pathname === '/api/domains' && req.method === 'GET') {
        return sendJson(res, 200, { domains: listDomains().map((d) => ({ id: d.id, name: d.name, brief: d.brief, skillName: d.skillName, skillDesc: d.skillDesc, keywords: d.keywords, subFields: d.subFields || [], hasSkill: d.hasSkill, hasPreset: d.hasPreset, tools: domainToolSummaries(d) })) })
      }

      if (pathname === '/api/config' && req.method === 'GET') {
        return sendJson(res, 200, { ...publicConfig(cfg), secretsHealth: secretsHealth() })
      }

      if (pathname === '/api/knowledge/status' && req.method === 'GET') {
        const dir = knowledgeDirOf(cfg)
        return sendJson(res, 200, { dir, ...countKnowledgeFiles(dir) })
      }

      if (pathname === '/api/secrets/export' && req.method === 'POST') {
        const body = await readJson(req)
        try {
          const backup = await exportSecretsBackup(body && body.passphrase)
          return sendJson(res, 200, { ok: true, backup })
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) || e) })
        }
      }

      if (pathname === '/api/secrets/import' && req.method === 'POST') {
        const body = await readJson(req)
        try {
          const r = await importSecretsBackup(body && body.passphrase, body && body.backup)
          return sendJson(res, 200, { ok: true, ...r, secretsHealth: secretsHealth() })
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) || e) })
        }
      }

      if (pathname === '/api/config' && req.method === 'PUT') {
        const rawBody = await readJson(req)
        return await withConfigLock(async () => {
          if (rawBody && typeof rawBody.workspaceDir === 'string' && rawBody.workspaceDir.trim()) {
            const check = checkWorkspaceDir(rawBody.workspaceDir)
            if (!check.ok) return sendJson(res, 400, { error: `工作区目录不可用：${check.error}` })
          }
          if (rawBody && typeof rawBody.knowledgeDir === 'string' && rawBody.knowledgeDir.trim()) {
            const kbCheck = checkKnowledgeDir(rawBody.knowledgeDir)
            if (!kbCheck.ok) return sendJson(res, 400, { error: `知识库目录不可用：${kbCheck.error}` })
          }
          const { body } = splitApiKeys(rawBody, (cfg.llm && cfg.llm.providers) || {})
          const incomingPermission = body && body.permissions && typeof body.permissions === 'object' ? body.permissions.mode : ''
          const beforeWorkspace = workspaceDirOf(cfg)
          const nextCfg = normalizeConfig(body, cfg)
          const entries = {}
          const originalProviders = (rawBody && rawBody.llm && rawBody.llm.providers) || {}
          for (const [key, cleaned] of Object.entries((body && body.llm && body.llm.providers) || {})) {
            if (!cleaned || typeof cleaned !== 'object') continue
            const original = originalProviders[key]
            const secret = original && typeof original.apiKey === 'string' ? original.apiKey.trim() : ''
            const saved = nextCfg.llm && nextCfg.llm.providers && nextCfg.llm.providers[key]
            if (!secret || !saved || saved.apiKeyEnv !== cleaned.apiKeyEnv) continue
            entries[cleaned.apiKeyEnv] = secret
          }
          const secretNames = Object.keys(entries)
          const prevEnv = new Map(secretNames.map((n) => [n, process.env[n]]))
          if (secretNames.length) {
            try {
              await persistEnvVars(entries)
            } catch (e) {
              return sendJson(res, 500, { error: `密钥保存失败，配置未修改：${String((e && e.message) || e)}` })
            }
          }
          try {
            saveConfig(nextCfg)
          } catch (e) {
            if (secretNames.length) {
              const restore = {}
              const remove = []
              for (const n of secretNames) {
                const old = prevEnv.get(n)
                if (typeof old === 'string' && old) restore[n] = old
                else remove.push(n)
              }
              try { if (Object.keys(restore).length) await persistEnvVars(restore) } catch { /* 回滚尽力而为 */ }
              try { if (remove.length) await removeEnvVars(remove) } catch { /* 回滚尽力而为 */ }
            }
            return sendJson(res, 500, { error: `配置保存失败：${String((e && e.message) || e)}` })
          }
          cfg = nextCfg
          if (incomingPermission === 'workspace') {
            elevatedSessions.clear()
            computerApprovedSessions.clear()
          }
          const dirs = ensureWorkspaceDirs(cfg)
          if (dirs.fallback) log(`全领域智能助手：工作区路径不可用（${dirs.requested}），已自动回退到 ${dirs.workspaceDir}`)
          if (dirs.workspaceDir !== beforeWorkspace) {
            importWorkspaceRecords(dirs.workspaceDir)
            cleanupWorkspaceTempRoot(dirs.workspaceDir)
          }
          return sendJson(res, 200, publicConfig(cfg))
        })
      }

      if (pathname === '/api/schedules' && req.method === 'GET') {
        return sendJson(res, 200, { schedules: scheduler.list(), now: Date.now() })
      }

      if (pathname === '/api/schedules' && req.method === 'POST') {
        const body = await readJson(req)
        try {
          return sendJson(res, 200, { schedule: scheduler.add(body), schedules: scheduler.list() })
        } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
      }

      const schMatch = pathname.match(/^\/api\/schedules\/([^/]+)(?:\/(run))?$/)
      if (schMatch) {
        let id = ''
        try { id = decodeURIComponent(schMatch[1]) } catch { return sendJson(res, 400, { error: '任务 id 不合法' }) }
        const action = schMatch[2] || ''
        if (!action && req.method === 'PUT') {
          const body = await readJson(req)
          try {
            return sendJson(res, 200, { schedule: scheduler.update(id, body), schedules: scheduler.list() })
          } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
        }
        if (!action && req.method === 'DELETE') {
          try {
            scheduler.remove(id)
            return sendJson(res, 200, { ok: true, schedules: scheduler.list() })
          } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
        }
        if (action === 'run' && req.method === 'POST') {
          try {
            return sendJson(res, 200, { ok: true, started: true, schedule: scheduler.trigger(id) })
          } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
        }
      }

      const autoView = (t) => (t ? { ...t, displayText: buildAutomationDisplay(t) } : t)
      const autoList = () => automations.list().map(autoView)
      if (pathname === '/api/automations' && req.method === 'GET') {
        return sendJson(res, 200, { automations: autoList() })
      }

      if (pathname === '/api/automations' && req.method === 'POST') {
        const body = await readJson(req)
        try {
          return sendJson(res, 200, { automation: autoView(automations.add(body)), automations: autoList() })
        } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
      }

      const autoMatch = pathname.match(/^\/api\/automations\/([^/]+)$/)
      if (autoMatch) {
        let id = ''
        try { id = decodeURIComponent(autoMatch[1]) } catch { return sendJson(res, 400, { error: '任务 id 不合法' }) }
        if (req.method === 'PUT') {
          const body = await readJson(req)
          try {
            return sendJson(res, 200, { automation: autoView(automations.update(id, body)), automations: autoList() })
          } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
        }
        if (req.method === 'DELETE') {
          try {
            automations.remove(id)
            return sendJson(res, 200, { ok: true, automations: autoList() })
          } catch (e) { return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) }) }
        }
      }

      if (pathname === '/api/tools' && req.method === 'GET') {
        return sendJson(res, 200, { tools: listCustomTools().map(publicCustomTool) })
      }

      const toolMatch = pathname.match(/^\/api\/tools\/([a-z][a-z0-9_]{2,39})$/)
      if (toolMatch && req.method === 'DELETE') {
        try {
          const ownerParam = url.searchParams.get('owner')
          const ok = deleteCustomTool(toolMatch[1], ownerParam || undefined)
          if (!ok) return sendJson(res, 404, { error: `未找到自定义工具「${toolMatch[1]}」${ownerParam ? `（归属：${ownerParam}）` : ''}` })
          return sendJson(res, 200, { ok: true, tools: listCustomTools().map(publicCustomTool) })
        } catch (e) { return sendJson(res, 400, { error: String((e && e.message) || e) }) }
      }

      if (pathname === '/api/bugs' && req.method === 'GET') {
        return sendJson(res, 200, { bugs: listBugReports(30) })
      }

      if (pathname === '/api/bugs' && req.method === 'DELETE') {
        const deleted = clearBugReports()
        return sendJson(res, 200, { ok: true, deleted, bugs: listBugReports(30) })
      }

      const bugMatch = pathname.match(/^\/api\/bugs\/([A-Za-z0-9_-]{1,80})$/)
      if (bugMatch && req.method === 'DELETE') {
        const ok = deleteBugReport(bugMatch[1])
        if (!ok) return sendJson(res, 404, { error: `未找到修复记录「${bugMatch[1]}」` })
        return sendJson(res, 200, { ok: true, bugs: listBugReports(30) })
      }

      if (pathname === '/api/fs/browse' && req.method === 'GET') {
        try {
          return sendJson(res, 200, browseLocalDir(cfg, url.searchParams.get('path') || ''))
        } catch (error) {
          return sendJson(res, Number(error && error.status) || 400, { error: String((error && error.message) || error) })
        }
      }

      if (pathname === '/api/fs/mkdir' && req.method === 'POST') {
        try {
          const body = await readJson(req)
          const base = String(body?.path || '').trim()
          const name = String(body?.name || '').trim()
          if (!base || !existsSync(base) || !statSync(base).isDirectory()) return sendJson(res, 400, { error: '上级目录不存在：' + base })
          if (!name || name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.length > 120) {
            return sendJson(res, 400, { error: '文件夹名称不合法（不能包含 \\ / : * ? " < > | 等字符）' })
          }
          const target = resolve(base, name)
          mkdirSync(target, { recursive: false })
          return sendJson(res, 200, { ok: true, created: target, ...browseLocalDir(cfg, target) })
        } catch (error) {
          return sendJson(res, 400, { error: '新建文件夹失败：' + String((error && error.message) || error) })
        }
      }

      if (pathname.startsWith('/api/providers/') && req.method === 'DELETE') {
        const key = decodeURIComponent(pathname.slice('/api/providers/'.length)).trim()
        if (!key) return sendJson(res, 400, { error: '缺少提供商标识' })
        return await withConfigLock(async () => {
          const removedProvider = (cfg.llm && cfg.llm.providers && cfg.llm.providers[key]) || null
          cfg = normalizeConfig({ llm: { removed: [key] } }, cfg)
          saveConfig(cfg)
          const oldEnv = String(removedProvider?.apiKeyEnv || '').trim()
          const stillUsed = Object.values(cfg.llm.providers || {}).some((p) => String(p?.apiKeyEnv || '').trim() === oldEnv)
          if (oldEnv && !stillUsed) await removeEnvVars([oldEnv])
          return sendJson(res, 200, publicConfig(cfg))
        })
      }

      if (pathname === '/api/llm/models' && req.method === 'POST') {
        const body = await readJson(req)
        const protocol = PROTOCOLS.includes(body?.protocol) ? body.protocol : 'openai'
        const baseUrl = String(body?.baseUrl || '').trim().replace(/\/+$/, '')
        let apiKey
        try { apiKey = resolveProbeApiKey(body, baseUrl) } catch (e) {
          return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) })
        }
        try {
          const list = await fetchProviderModels({ protocol, baseUrl, apiKey })
          const models = list.map((m) => ({ ...m, ...inferModelCapabilities(m.id, { protocol }) }))
          return sendJson(res, 200, { ok: true, models })
        } catch (error) {
          return sendJson(res, 502, { error: String((error && error.message) || error) })
        }
      }

      if (pathname === '/api/llm/meta' && req.method === 'POST') {
        const body = await readJson(req)
        const protocol = PROTOCOLS.includes(body?.protocol) ? body.protocol : 'openai'
        const model = String(body?.model || '').trim()
        return sendJson(res, 200, { ok: true, model, ...inferModelCapabilities(model, { protocol }) })
      }

      if (pathname === '/api/llm/test' && req.method === 'POST') {
        const body = await readJson(req)
        const protocol = PROTOCOLS.includes(body?.protocol) ? body.protocol : 'openai'
        const baseUrl = String(body?.baseUrl || '').trim().replace(/\/+$/, '')
        const model = String(body?.model || '').trim()
        if (!model) return sendJson(res, 400, { error: '请先填写模型 ID 再测试连接' })
        if (!baseUrl) return sendJson(res, 400, { error: '请先填写 API 地址' })
        let apiKey
        try { apiKey = resolveProbeApiKey(body, baseUrl) } catch (e) {
          return sendJson(res, Number(e && e.status) || 400, { error: String((e && e.message) || e) })
        }
        const profile = { protocol, baseUrl, model, apiKey, maxTokens: 64, contextWindow: 0, reasoningEffort: 'off', reasoningMap: null }
        const t0 = Date.now()
        try {
          let text = ''
          let reasoningLen = 0
          for await (const ev of streamChat({ profile, messages: [{ role: 'user', content: '请只回复两个字：正常' }], tools: [], maxTokens: 64, idleTimeoutMs: 30000 })) {
            if (ev.type === 'content-delta') text += ev.text
            else if (ev.type === 'reasoning-delta') reasoningLen += String(ev.text || '').length
          }
          return sendJson(res, 200, { ok: true, ms: Date.now() - t0, reply: text.trim().slice(0, 60), thought: text.trim() ? undefined : reasoningLen })
        } catch (error) {
          return sendJson(res, 502, { error: String((error && error.message) || error) })
        }
      }

      if (pathname === '/api/shutdown' && req.method === 'POST') {
        const expected = String(process.env.TY_SHUTDOWN_TOKEN || '')
        if (!expected || String(req.headers['x-shutdown-token'] || '') !== expected) return sendJson(res, 403, { error: '禁止关闭服务' })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end('{"ok":true}')
        setTimeout(() => {
          const force = setTimeout(() => process.exit(0), 1500)
          force.unref?.()
          close().then(() => { clearTimeout(force); process.exit(0) })
        }, 30)
        return
      }

      if (pathname === '/api/sessions' && req.method === 'GET') {
        return sendJson(res, 200, { sessions: listSessions().map((s) => ({ ...s, active: activeRuns.has(s.id) })) })
      }

      if (pathname === '/api/sessions' && req.method === 'DELETE') {
        const body = await readJson(req).catch(() => ({}))
        const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map((x) => String(x || '').trim()).filter(Boolean))] : []
        if (!ids.length) return sendJson(res, 400, { error: '请提供要删除的会话 ids 列表' })
        let deleted = 0
        let skipped = 0
        for (const sid of ids) {
          if (activeRuns.has(sid)) { skipped += 1; continue }
          if (deleteSession(sid)) {
            deleted += 1
            elevatedSessions.delete(sid)
            computerApprovedSessions.delete(sid)
            startLocks.delete(sid)
          }
        }
        return sendJson(res, 200, { ok: true, deleted, skipped, remaining: listSessions().length })
      }

      if (pathname === '/api/sessions' && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}))
        const expertRaw = String(body?.expertKey || body?.expert?.key || '').trim()
        let expert = null
        if (expertRaw) {
          const d = resolveDomain(expertRaw) || createDynamicDomain(expertRaw)
          expert = { key: d.isDynamic ? d.name : d.id, name: d.name }
        }
        const title = body && body.title ? body.title : (expert ? `${expert.name}专家对话` : undefined)
        const session = createSession(title, expert ? { expert } : {})
        return sendJson(res, 200, session)
      }

      const subMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/subtasks\/([^/]+)$/)
      if (subMatch && req.method === 'DELETE') {
        const sid = subMatch[1]
        const taskId = subMatch[2]
        if (!validId(sid)) return sendJson(res, 400, { error: '会话 id 不合法' })
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) return sendJson(res, 400, { error: '子任务 id 不合法' })
        const live = serializeLiveTurn(sid)
        const liveSub = live && Array.isArray(live.subagents) ? live.subagents.find((s) => s.taskId === taskId) : null
        if (liveSub && liveSub.status === 'running') return sendJson(res, 409, { error: '该子助手正在运行，先停止再删除' })
        const file = join(SUBTASKS_DIR, String(sid), String(taskId) + '.json')
        if (!existsSync(file)) return sendJson(res, 404, { error: '子助手记录不存在或已删除' })
        rmSync(file, { force: true })
        return sendJson(res, 200, { ok: true, taskId })
      }
      if (subMatch && req.method === 'GET') {
        const sid = subMatch[1]
        const taskId = subMatch[2]
        if (!validId(sid)) return sendJson(res, 400, { error: '会话 id 不合法' })
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) return sendJson(res, 400, { error: '子任务 id 不合法' })
        const tr = sessionSubtaskTranscript(sid, taskId)
        const live = serializeLiveTurn(sid)
        const liveSub = live && Array.isArray(live.subagents) ? live.subagents.find((s) => s.taskId === taskId) : null
        if (liveSub && (!tr || liveSub.status === 'running')) {
          return sendJson(res, 200, {
            ...(tr || {}),
            taskId: liveSub.taskId, sessionId: sid, callId: liveSub.callId || '', domain: liveSub.domain || '', domainName: liveSub.domainName || '',
            title: liveSub.title || '未命名子任务', task: String(liveSub.task || ''),
            status: liveSub.status || 'running',
            model: liveSub.model || '', providerName: liveSub.providerName || '', inherited: false,
            steps: Number(liveSub.steps) || 0, ms: Number(liveSub.ms) || 0,
            files: Array.isArray(liveSub.files) && liveSub.files.length ? liveSub.files : (Array.isArray(tr?.files) ? tr.files : []),
            usage: tr?.usage || null, result: String(liveSub.result || ''), error: String(liveSub.error || ''),
            createdAt: Number(liveSub.createdAt) || 0,
            tools: Array.isArray(liveSub.tools) ? liveSub.tools : [], reasoning: String(liveSub.reasoning || ''),
            timeline: Array.isArray(liveSub.timeline) ? liveSub.timeline : [],
            conversation: Array.isArray(tr?.conversation) ? tr.conversation : [],
          })
        }
        if (tr) return sendJson(res, 200, tr)
        if (!liveSub) return sendJson(res, 404, { error: '子领域分会话不存在或仍在执行' })
        return sendJson(res, 200, {
          taskId: liveSub.taskId, sessionId: sid, callId: liveSub.callId || '', domain: liveSub.domain || '', domainName: liveSub.domainName || '',
          title: liveSub.title || '未命名子任务', task: String(liveSub.task || ''), status: liveSub.status || 'running',
          model: liveSub.model || '', providerName: liveSub.providerName || '', inherited: false,
          steps: Number(liveSub.steps) || 0, ms: Number(liveSub.ms) || 0, files: Array.isArray(liveSub.files) ? liveSub.files : [],
          usage: null, result: String(liveSub.result || ''), error: String(liveSub.error || ''), createdAt: Number(liveSub.createdAt) || 0,
          tools: Array.isArray(liveSub.tools) ? liveSub.tools : [], reasoning: String(liveSub.reasoning || ''),
          timeline: Array.isArray(liveSub.timeline) ? liveSub.timeline : [], conversation: [],
        })
      }

      const attMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/attachments\/([^/]+)$/)
      if (attMatch && req.method === 'GET') {
        const sid = attMatch[1]
        if (!validId(sid)) return sendJson(res, 400, { error: '会话 id 不合法' })
        let fileName = ''
        try { fileName = decodeURIComponent(attMatch[2]) } catch { return sendJson(res, 400, { error: '附件名不合法' }) }
        const session = getSession(sid)
        if (!session) return sendJson(res, 404, { error: '会话不存在' })
        let att = null
        for (const msg of session.messages || []) {
          if (!msg || !Array.isArray(msg.attachments)) continue
          const hit = msg.attachments.find((a) => a && a.file === fileName)
          if (hit) { att = hit; break }
        }
        if (!att || !att.path || !existsSync(att.path)) return sendJson(res, 404, { error: '附件不存在或已被移动' })
        const buf = readFileSync(att.path)
        const served = safeAttachmentServe(att.name || fileName, buf)
        const safeName = String(att.name || fileName || 'attachment').replace(/[\r\n"]/g, '_')
        const disposition = `${served.inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(safeName)}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
        res.writeHead(200, {
          'content-type': served.mime,
          'content-length': buf.length,
          'content-disposition': disposition,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        })
        res.end(buf)
        return
      }

      const m = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(chat|answer|permission|stop))?$/)
      if (m) {
        const sid = m[1]
        const action = m[2] || ''
        if (!validId(sid)) return sendJson(res, 400, { error: '会话 id 不合法' })
        if (!action && req.method === 'GET') {
          const session = getSession(sid)
          if (!session) return sendJson(res, 404, { error: '会话不存在' })
          const live = serializeLiveTurn(sid)
          const subs = sessionSubagents(sid)
          if (live && Array.isArray(live.subagents)) {
            for (const s of live.subagents) {
              const idx = subs.findIndex((x) => x.taskId === s.taskId)
              if (idx >= 0) subs[idx] = { ...subs[idx], ...s }
              else subs.push(s)
            }
          }
          return sendJson(res, 200, { ...session, active: activeRuns.has(sid), liveTurn: activeRuns.has(sid) ? live : null, subagents: subs })
        }
        if (!action && req.method === 'DELETE') {
          if (activeRuns.has(sid)) return sendJson(res, 409, { error: '本轮还在进行中，先停止再删' })
          const ok = deleteSession(sid)
          elevatedSessions.delete(sid)
          computerApprovedSessions.delete(sid)
          startLocks.delete(sid)
          return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: '会话不存在' })
        }
        if (action === 'chat' && req.method === 'POST') return await handleChat(req, res, sid)
        if (action === 'answer' && req.method === 'POST') {
          const body = await readJson(req)
          const callId = String((body && body.callId) || '')
          const key = sid + ':' + callId
          const ent = pending.get(key)
          if (!ent || typeof ent.resolve !== 'function') return sendJson(res, 404, { error: '这道提问已经不在等待（可能已超时或已停止）' })
          const answers = Array.isArray(body && body.answers) ? body.answers : []
          ent.resolve({
            answers: answers.map((a) => {
              const item = { id: String((a && a.id) || ''), selected: Array.isArray(a && a.selected) ? a.selected.map(String) : [] }
              if (a && a.custom) item.custom = String(a.custom)
              return item
            }),
          })
          return sendJson(res, 200, { ok: true })
        }
        if (action === 'permission' && req.method === 'POST') {
          const body = await readJson(req)
          const requestId = String((body && body.requestId) || '')
          const ent = permissionPending.get(requestId)
          if (!ent || ent.sid !== sid) return sendJson(res, 404, { error: '这个提权申请已经失效（可能已处理或已停止）' })
          ent.resolve({ allow: body && body.allow === true, scope: body && body.scope === 'session' ? 'session' : 'once' })
          return sendJson(res, 200, { ok: true })
        }
        if (action === 'stop' && req.method === 'POST') {
          const controller = activeRuns.get(sid)
          if (controller) controller.abort(new Error('已停止'))
          for (const [key, ent] of [...pending.entries()]) {
            if (!key.startsWith(sid + ':')) continue
            try { ent.cancel?.() } catch { /* 忽略 */ }
            pending.delete(key)
          }
          for (const [rid, ent] of [...permissionPending.entries()]) {
            if (ent.sid === sid) { try { ent.resolve({ allow: false }) } catch { /* 忽略 */ } permissionPending.delete(rid) }
          }
          return sendJson(res, 200, { ok: true, running: Boolean(controller) })
        }
      }

      return sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      try {
        if (!res.headersSent) sendJson(res, Number(error && error.status) || 500, { error: String((error && error.message) || error) })
        else if (!res.writableEnded) res.end()
      } catch { /* 忽略 */ }
    }
  })

  server.requestTimeout = 10 * 60 * 1000
  server.headersTimeout = 60 * 1000
  if (!deferTokenWrite) server.on('listening', () => { try { persistToken() } catch { /* 令牌落盘失败不阻断启动 */ } })

  function close() {
    if (closed) return Promise.resolve()
    closed = true
    scheduler.stop()
    syncSleep()
    for (const c of activeRuns.values()) { try { c.abort(new Error('服务关闭')) } catch { /* 忽略 */ } }
    return new Promise((r) => {
      server.close(() => r())
      server.closeIdleConnections?.()
    })
  }

  server.on('listening', () => { try { scheduler.start() } catch (e) { log('启动定时任务失败：' + String((e && e.message) || e)) } })

  return { server, close, getConfig: () => cfg, scheduler, token: SESSION_TOKEN, dataDirHash: DATA_DIR_HASH, persistToken }
}

async function startMain() {
  if (!process.env.NODE_TEST_CONTEXT) {
    const protection = runStartupIntegrity({ root: ROOT, logger: log })
    if (!protection.ok) throw new Error(`程序文件保护校验失败：${protection.error || '程序文件被改动且无法回滚'}`)
    if (protection.sealed && protection.repaired) log(`程序文件保护：已从备份自动回滚 ${protection.restored.length} 个文件` + (protection.removed.length ? `，移除新增文件 ${protection.removed.length} 个` : ''))
  }
  let cfg = loadConfig()
  const providers = cfg.llm && cfg.llm.providers && typeof cfg.llm.providers === 'object' ? cfg.llm.providers : {}
  const toPersist = {}
  const legacyRenames = {}
  let cfgDirty = false
  for (const [key, p] of Object.entries(providers)) {
    if (!p || typeof p !== 'object') continue
    const oldEnv = typeof p.apiKeyEnv === 'string' ? p.apiKeyEnv.trim() : ''
    if (oldEnv && !ENV_NAME_RE.test(oldEnv)) {
      const nextEnv = defaultApiKeyEnv(key)
      legacyRenames[oldEnv] = nextEnv
      p.apiKeyEnv = nextEnv
      cfgDirty = true
    }
    const plain = typeof p.apiKey === 'string' ? p.apiKey.trim() : ''
    if (plain) {
      const envName = ENV_NAME_RE.test(String(p.apiKeyEnv || '')) ? p.apiKeyEnv : defaultApiKeyEnv(key)
      p.apiKeyEnv = envName
      toPersist[envName] = plain
      p.apiKey = ''
      cfgDirty = true
    }
  }
  if (Object.keys(legacyRenames).length) await migrateSecretEnvNames(legacyRenames)
  if (Object.keys(toPersist).length) await persistEnvVars(toPersist)
  if (cfgDirty) {
    saveConfig(cfg)
    cfg = loadConfig()
  }
  const envNames = Object.values(cfg.llm.providers || {}).map((p) => p && p.apiKeyEnv).filter(Boolean)
  await hydrateUserEnvVars(envNames)
  const app = createApp({ deferTokenWrite: true })
  const port = Number(process.env.TY_PORT || cfg.port || DEFAULT_PORT)
  const lockFile = join(DATA_DIR, '.server.lock')
  const nonce = randomBytes(8).toString('hex')
  const lockBase = { pid: process.pid, dataDirHash: app.dataDirHash, startedAt: Date.now(), nonce }
  const readLock = () => {
    try {
      const raw = JSON.parse(readFileSync(lockFile, 'utf8'))
      return raw && typeof raw === 'object' ? raw : null
    } catch { return null }
  }
  const pidAlive = (pid) => {
    if (!(pid > 0)) return false
    try { process.kill(pid, 0); return true } catch (e) { return Boolean(e && e.code === 'EPERM') }
  }
  const probeHealth = async (p) => {
    try {
      const hr = await fetch(`http://127.0.0.1:${p}/api/health`, { signal: AbortSignal.timeout(700) })
      if (!hr.ok) return { reachable: true, ours: false, pid: 0 }
      const hj = await hr.json().catch(() => null)
      return { reachable: true, ours: Boolean(hj && hj.ok === true && hj.dataDirHash === app.dataDirHash), pid: Number(hj && hj.pid) || 0 }
    } catch { return { reachable: false, ours: false, pid: 0 } }
  }
  const openBootUrl = (bootUrl) => {
    const opener = process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', bootUrl], { detached: true, stdio: 'ignore' })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [bootUrl], { detached: true, stdio: 'ignore' })
    opener.on('error', () => {})
    opener.unref()
  }
  const STARTUP_GRACE_MS = 3000
  const deadline = Date.now() + 10000
  let acquired = false
  let existingInfo = null
  let waitingOwner = false
  while (Date.now() < deadline) {
    let fd = -1
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      fd = openSync(lockFile, 'wx', 0o600)
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw new Error(`无法创建实例锁 ${lockFile}：${String((e && e.message) || e)}`)
    }
    if (fd >= 0) {
      try { writeFileSync(fd, JSON.stringify({ ...lockBase, port: 0 }), 'utf8') } finally { closeSync(fd) }
      acquired = true
      break
    }
    const raw = readLock()
    if (!raw || !(Number(raw.pid) > 0)) {
      await sleep(120)
      if (!readLock()) rmSync(lockFile, { force: true })
      continue
    }
    if (raw.dataDirHash && raw.dataDirHash !== app.dataDirHash) { rmSync(lockFile, { force: true }); continue }
    const ownerPid = Number(raw.pid)
    const ownerPort = Number(raw.port)
    if (pidAlive(ownerPid)) {
      if (ownerPort > 0) {
        const h = await probeHealth(ownerPort)
        if (h.reachable && h.ours && (!h.pid || h.pid === ownerPid)) { existingInfo = { pid: ownerPid, port: ownerPort }; break }
        if (h.reachable) { rmSync(lockFile, { force: true }); continue }
        const age = Date.now() - (Number(raw.startedAt) || 0)
        if (age < STARTUP_GRACE_MS) { await sleep(150); continue }
        let confirmedExisting = null
        for (let attempt = 0; attempt < 3 && !confirmedExisting; attempt += 1) {
          await sleep(150)
          const again = await probeHealth(ownerPort)
          if (again.reachable) {
            if (again.ours && (!again.pid || again.pid === ownerPid)) confirmedExisting = { pid: ownerPid, port: ownerPort }
            break
          }
        }
        if (confirmedExisting) { existingInfo = confirmedExisting; break }
        rmSync(lockFile, { force: true })
        continue
      }
      const age = Date.now() - (Number(raw.startedAt) || 0)
      if (age < STARTUP_GRACE_MS) { await sleep(150); continue }
      waitingOwner = true
      break
    }
    rmSync(lockFile, { force: true })
    await sleep(50)
  }
  if (existingInfo) {
    const oldUrl = `http://127.0.0.1:${existingInfo.port}/`
    log(`全领域智能助手已在运行（pid ${existingInfo.pid}）：${oldUrl}`)
    if (process.env.TY_OPEN_BROWSER === '1') {
      let bootToken = String(process.env.TY_SESSION_TOKEN || '').trim()
      if (!bootToken) {
        try { bootToken = readFileSync(join(DATA_DIR, '.session-token'), 'utf8').trim() } catch { /* 令牌文件不存在 */ }
      }
      openBootUrl(bootToken ? `${oldUrl}?token=${encodeURIComponent(bootToken)}` : oldUrl)
    }
    app.close().then(() => process.exit(0))
    return
  }
  if (!acquired) {
    log(waitingOwner ? '另一实例正在启动，本次不重复启动也不写入令牌' : '未能确认实例锁归属，本次不启动也不写入令牌')
    app.close().then(() => process.exit(0))
    return
  }
  const releaseLock = () => {
    const raw = readLock()
    if (raw && raw.nonce === nonce && Number(raw.pid) === process.pid) rmSync(lockFile, { force: true })
  }
  app.server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用：全领域智能助手可能已经启动，直接打开 http://127.0.0.1:${port}/ 即可；如需换端口请改 data/config.json 的 port 或设 TY_PORT。`)
    } else {
      console.error('服务启动失败：', err && err.message ? err.message : err)
    }
    releaseLock()
    process.exit(1)
  })
  app.server.on('close', releaseLock)
  app.server.listen(port, '127.0.0.1', () => {
    const addr = app.server.address()
    const actualPort = addr && typeof addr === 'object' ? addr.port : port
    try { app.persistToken() } catch (e) { log('会话令牌落盘失败：' + String((e && e.message) || e)) }
    try { writeFileAtomic(lockFile, JSON.stringify({ ...lockBase, port: actualPort })) } catch (e) { log('更新实例锁失败：' + String((e && e.message) || e)) }
    const url = `http://127.0.0.1:${actualPort}/`
    log(`全领域智能助手已启动：${url}`)
    if (process.env.TY_OPEN_BROWSER === '1') {
      openBootUrl(`${url}?token=${encodeURIComponent(app.token)}`)
    }
  })
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    releaseLock()
    app.close().then(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  startMain().catch((err) => {
    console.error('全领域智能助手启动失败：', err && err.message ? err.message : err)
    process.exit(1)
  })
}

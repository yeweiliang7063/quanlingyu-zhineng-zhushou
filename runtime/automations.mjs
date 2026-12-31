/**
 * 自动化任务：用户填写任务计划、操作规程与验收要求，点击执行后由服务端在本次运行内自动授权。
 * 任务持久化到 data/automations.json。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { DATA_DIR } from './paths.mjs'

export const AUTOMATIONS_FILE = join(DATA_DIR, 'automations.json')
const TITLE_MAX = 80
const PLAN_MAX = 20000
const RULES_MAX = 20000
const ACCEPTANCE_MAX = 5000

const clone = (v) => JSON.parse(JSON.stringify(v))

function newId() {
  return 'auto-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
}

function isolateCorruptFile(file, { log, error }) {
  let backup = `${file}.corrupt-${Date.now()}`
  for (let n = 1; existsSync(backup); n += 1) backup = `${file}.corrupt-${Date.now()}-${n}`
  const reason = String((error && error.message) || error || '未知错误')
  try {
    renameSync(file, backup)
  } catch (renameError) {
    try {
      copyFileSync(file, backup)
    } catch (copyError) {
      const message = `自动化任务文件无法读取且无法隔离备份：${String((copyError && copyError.message) || copyError)}`
      log(message)
      const err = new Error(message)
      err.cause = copyError
      throw err
    }
  }
  const alert = { file, backup, error: reason, at: Date.now() }
  log(`自动化任务文件损坏或无法读取，已隔离为 ${backup}：${reason}`)
  return alert
}

function loadFile(file, { log = () => {} } = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return { list: [], alert: null }
    return { list: [], alert: isolateCorruptFile(file, { log, error: e }) }
  }
  try {
    const raw = JSON.parse(text)
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tasks) ? raw.tasks : null
    if (!list) {
      return { list: [], alert: isolateCorruptFile(file, { log, error: new Error('文件结构不是任务列表') }) }
    }
    return { list: list.filter((t) => t && typeof t === 'object' && typeof t.id === 'string'), alert: null }
  } catch (e) {
    return { list: [], alert: isolateCorruptFile(file, { log, error: e }) }
  }
}

function saveFile(file, tasks) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify({ tasks }, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 临时文件未生成 */ }
    throw e
  }
}

function normalizeInput(raw, existing = null) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k)
  const pick = (k) => (has(k) ? input[k] : existing?.[k])
  const title = String(pick('title') || '').replace(/\s+/g, ' ').trim()
  const plan = String(pick('plan') || '').trim()
  const rules = String(pick('rules') || '').trim()
  const acceptance = String(pick('acceptance') || '').trim()
  if (!title) throw new Error('请填写任务名称')
  if (title.length > TITLE_MAX) throw new Error(`任务名称不能超过 ${TITLE_MAX} 字`)
  if (!plan) throw new Error('请填写任务计划')
  if (plan.length > PLAN_MAX) throw new Error(`任务计划不能超过 ${PLAN_MAX} 字`)
  if (rules.length > RULES_MAX) throw new Error(`操作规程不能超过 ${RULES_MAX} 字`)
  if (acceptance.length > ACCEPTANCE_MAX) throw new Error(`验收要求不能超过 ${ACCEPTANCE_MAX} 字`)
  return { title, plan, rules, acceptance }
}

/** 会话里展示给用户的任务全文（与服务端注入模型的字段同源，避免前后端两套拼装口径）。 */
export function buildAutomationDisplay(task) {
  const parts = [`【自动化任务】${task.title}`]
  if (task.plan) parts.push('【任务计划】', task.plan)
  if (task.rules) parts.push('【操作规程】', task.rules)
  if (task.acceptance) parts.push('【交付与验收要求】', task.acceptance)
  return parts.join('\n\n')
}

export function buildAutomationPrompt(task) {
  const parts = [
    `【自动化任务】${task.title}`,
    '',
    '【任务计划】',
    task.plan,
  ]
  if (task.rules) parts.push('', '【操作规程】', task.rules)
  if (task.acceptance) parts.push('', '【交付与验收要求】', task.acceptance)
  parts.push(
    '',
    '【自动化执行约束】',
    '- 本次为自动化任务执行，用户已在启动前确认风险并开启自动授权；执行期间不再弹窗请求授权，普通文件读写、终端命令、控制电脑与启动本机软件均按任务计划与操作规程直接执行，不要等待授权确认。',
    '- 以完成任务为目的持续推进：不要因为连续失败、没有进展、需要确认或工具报错而停止，遇到阻碍请分析原因、换方法继续。只有用户点击「停止」才终止；全部完成后请调用 finish_automation 工具提交完成总结（未调用时连续多轮纯文字无动作也会被视为完成）；模型接口临时异常（429/5xx/超时/断流）会自动重试，401/403 等凭据失效不可自愈错误、或上下文持续超限无法压缩时会终止并告警。',
    '- 如需向用户提问，按任务计划、操作规程与已有信息自行做出合理假设继续完成，并在最终答复中说明所做假设。',
    '- 底线不可突破：不得读取、泄露或改写 secrets.dat、secrets.json、.session-token 等密钥令牌；不得修改或删除程序自身文件（server.mjs、runtime、builtin、web、shell、scripts、tools、desktop）及 data 核心状态（config.json、automations.json、sessions、subtasks、changes、tools 等）；不得执行格式化磁盘、删除卷影或系统目录、改写启动项/计划任务/系统服务/杀软配置/本地账户、iex、takeown、icacls、编码命令、执行脚本文件或解释器模块代码（含 .ps1/.mjs/.py 等任意或无扩展名脚本、node/python 带脚本路径或 -m 模块参数如 python -m pip）、内联解释器代码（node -e / python -c）、点源脚本或 & $变量 动态执行（查装包请直接用 pip / npm 命令）、`[IO.Directory]::Delete` 等系统级破坏命令；不得修改权限设置或绕过安全规则；自动化模式下禁止创建、更新或执行自定义工具。以上操作会被工具层直接拒绝，遇到拒绝请换安全方案继续完成任务。命令文本过滤只是辅助兜底，不是完整沙箱隔离，不要尝试用变量拼接、管道或脚本规避。',
    '- 严格按操作规程执行；完成后汇总实际执行内容、生成或修改的文件路径与验收结果，并调用 finish_automation 提交总结。',
  )
  return parts.join('\n')
}

export function createAutomationStore({
  file = AUTOMATIONS_FILE,
  now = () => Date.now(),
  log = (message) => console.warn(message),
  saveFileImpl = saveFile,
} = {}) {
  let tasks = []
  let loaded = false
  let loadAlert = null

  const ensureLoaded = () => {
    if (loaded) return
    const { list, alert } = loadFile(file, { log })
    loadAlert = alert
    tasks = list.map((t) => ({
      id: t.id,
      title: String(t.title || '未命名任务').slice(0, TITLE_MAX),
      plan: String(t.plan || '').slice(0, PLAN_MAX),
      rules: String(t.rules || '').slice(0, RULES_MAX),
      acceptance: String(t.acceptance || '').slice(0, ACCEPTANCE_MAX),
      createdAt: Number(t.createdAt) || now(),
      updatedAt: Number(t.updatedAt) || now(),
      lastRunAt: Number(t.lastRunAt) > 0 ? Number(t.lastRunAt) : null,
      lastSessionId: String(t.lastSessionId || ''),
      runCount: Number(t.runCount) || 0,
    }))
    loaded = true
  }

  const commit = (next, action) => {
    try {
      saveFileImpl(file, next)
      tasks = next
    } catch (e) {
      const message = `${action}失败：${String((e && e.message) || e)}`
      log(message)
      const err = new Error(message)
      err.status = 500
      err.cause = e
      throw err
    }
  }

  const view = (t) => clone(t)
  const getRaw = (id) => {
    ensureLoaded()
    const t = tasks.find((x) => x.id === id)
    if (!t) { const e = new Error('自动化任务不存在'); e.status = 404; throw e }
    return t
  }

  return {
    list: () => { ensureLoaded(); return tasks.map(view) },
    get(id) {
      try { return view(getRaw(id)) } catch { return null }
    },
    add(input) {
      ensureLoaded()
      const clean = normalizeInput(input)
      const current = now()
      const t = { id: newId(), ...clean, createdAt: current, updatedAt: current, lastRunAt: null, lastSessionId: '', runCount: 0 }
      commit([...tasks, t], '保存自动化任务')
      return view(t)
    },
    update(id, patch) {
      const old = getRaw(id)
      const clean = normalizeInput(patch, old)
      const next = { ...clone(old), ...clean, updatedAt: now() }
      commit(tasks.map((t) => (t.id === id ? next : t)), '保存自动化任务')
      return view(next)
    },
    remove(id) {
      getRaw(id)
      commit(tasks.filter((t) => t.id !== id), '删除自动化任务')
      return true
    },
    markRun(id, sessionId) {
      try {
        const old = getRaw(id)
        const next = {
          ...clone(old),
          lastRunAt: now(),
          lastSessionId: String(sessionId || ''),
          runCount: (Number(old.runCount) || 0) + 1,
        }
        commit(tasks.map((t) => (t.id === id ? next : t)), '记录自动化任务执行')
        return view(next)
      } catch { return null }
    },
    get loadAlert() { return loadAlert ? { ...loadAlert } : null },
  }
}

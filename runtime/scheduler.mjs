/**
 * 定时任务：按一次 / 每天 / 每周 / 间隔分钟调度，持久化到 data/schedules.json。
 * 到点由服务端回调 runTask 新建会话自动执行；支持立即执行、启停、编辑与删除。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { DATA_DIR } from './paths.mjs'

export const SCHEDULES_FILE = join(DATA_DIR, 'schedules.json')
export const SCHEDULE_TYPES = ['once', 'daily', 'weekly', 'interval']
const TITLE_MAX = 80
const PROMPT_MAX = 20000
const HISTORY_MAX = 10
const MAX_TIMER_MS = 30000
const OVERDUE_GRACE_MS = 10 * 60 * 1000
const DEFAULT_MAX_RETRIES = 5
const DEFAULT_RETRY_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000]
const STOPPED_HINT = '已停止，需人工处理'
const FATAL_ERROR_RE = /模型接口返回\s*(?:400|401|403|404|413|422)\b|HTTP\s+(?:400|401|403|404|413|422)\b|尚未配置模型|未配置模型|请先到\s*设置\s*→\s*模型|未授权：缺少有效会话令牌/
const RETRYABLE_ERROR_RE = /模型接口返回\s*(?:408|409|425|429|5\d\d)\b|HTTP\s+(?:408|409|425|429|5\d\d)\b|模型返回空响应|模型接口暂时异常|超时|timeout|timed?\s*out|断流|流提前结束|连接被中断|连接中断|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|连不上模型|已中止|aborted|尚未就绪/i

const clone = (v) => JSON.parse(JSON.stringify(v))

function newId() {
  return 'sch-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
}

function parseTime(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return { h, min }
}

export function describeSchedule(s) {
  const sc = s && s.schedule
  if (!sc) return ''
  if (sc.type === 'once') {
    const d = new Date(Number(sc.at) || 0)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} 执行一次`
  }
  if (sc.type === 'daily') return `每天 ${sc.time}`
  if (sc.type === 'weekly') return `每周${'日一二三四五六'[Number(sc.weekday) || 0]} ${sc.time}`
  if (sc.type === 'interval') {
    const n = Number(sc.minutes) || 0
    if (n % 1440 === 0) return `每 ${n / 1440} 天`
    if (n % 60 === 0) return `每 ${n / 60} 小时`
    return `每 ${n} 分钟`
  }
  return ''
}

export function normalizeScheduleInput(raw, { existing = null, nowMs = Date.now() } = {}) {
  const current = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const input = raw && typeof raw === 'object' ? raw : {}
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k)
  const titleRaw = has('title') ? input.title : existing?.title
  const promptRaw = has('prompt') ? input.prompt : existing?.prompt
  const title = String(titleRaw || '').replace(/\s+/g, ' ').trim()
  const prompt = String(promptRaw || '').trim()
  if (!title) throw new Error('请填写任务名称')
  if (title.length > TITLE_MAX) throw new Error(`任务名称不能超过 ${TITLE_MAX} 字`)
  if (!prompt) throw new Error('请填写任务内容')
  if (prompt.length > PROMPT_MAX) throw new Error(`任务内容不能超过 ${PROMPT_MAX} 字`)
  const enabled = has('enabled') ? input.enabled !== false : existing ? existing.enabled !== false : true
  const rawSch = has('schedule') ? input.schedule : existing?.schedule
  const sc = rawSch && typeof rawSch === 'object' ? rawSch : {}
  const type = String(sc.type || '').trim().toLowerCase()
  if (!SCHEDULE_TYPES.includes(type)) throw new Error('请选择调度方式：一次 / 每天 / 每周 / 间隔')
  const schedule = { type }
  if (type === 'once') {
    const at = Number(sc.at)
    if (!Number.isFinite(at) || at <= 0) throw new Error('请选择单次执行时间')
    const unchanged = existing && existing.schedule?.type === 'once' && Number(existing.schedule?.at) === at
    if (enabled && !unchanged && at <= current + 500) throw new Error('单次执行时间必须晚于当前时间')
    if (enabled && unchanged && at <= current) {
      // 已执行过的单次任务重新启用时需要改时间
      if (existing?.enabled !== true) throw new Error('单次执行时间已过，请修改为未来的时间')
    }
    schedule.at = Math.round(at)
  } else if (type === 'daily') {
    const t = parseTime(sc.time)
    if (!t) throw new Error('每日执行时间格式应为 HH:MM')
    schedule.time = `${String(t.h).padStart(2, '0')}:${String(t.min).padStart(2, '0')}`
  } else if (type === 'weekly') {
    const weekday = Number(sc.weekday)
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error('请选择星期几')
    const t = parseTime(sc.time)
    if (!t) throw new Error('每周执行时间格式应为 HH:MM')
    schedule.weekday = weekday
    schedule.time = `${String(t.h).padStart(2, '0')}:${String(t.min).padStart(2, '0')}`
  } else if (type === 'interval') {
    const minutes = Number(sc.minutes)
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 525600) throw new Error('间隔分钟数需在 1～525600 之间')
    schedule.minutes = Math.round(minutes)
  }
  return { title, prompt, enabled, schedule }
}

export function computeNextRun(schedule, fromMs = Date.now()) {
  const from = Number(fromMs) || Date.now()
  if (!schedule || !schedule.type) return null
  if (schedule.type === 'once') {
    const at = Number(schedule.at) || 0
    return at > from ? at : null
  }
  if (schedule.type === 'interval') return from + Math.max(1, Number(schedule.minutes) || 1) * 60000
  const t = parseTime(schedule.time)
  if (!t) return null
  if (schedule.type === 'daily') {
    const d = new Date(from)
    d.setHours(t.h, t.min, 0, 0)
    if (d.getTime() <= from) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  if (schedule.type === 'weekly') {
    const day = Number(schedule.weekday) || 0
    const d = new Date(from)
    d.setHours(t.h, t.min, 0, 0)
    let diff = (day - d.getDay() + 7) % 7
    if (diff === 0 && d.getTime() <= from) diff = 7
    d.setDate(d.getDate() + diff)
    return d.getTime()
  }
  return null
}

function sameSchedule(a, b) {
  if (!a || !b || a.type !== b.type) return false
  if (a.type === 'once') return Number(a.at) === Number(b.at)
  if (a.type === 'interval') return Number(a.minutes) === Number(b.minutes)
  if (a.type === 'daily') return String(a.time) === String(b.time)
  if (a.type === 'weekly') return String(a.time) === String(b.time) && Number(a.weekday) === Number(b.weekday)
  return JSON.stringify(a) === JSON.stringify(b)
}

/** 确定性失败（凭据/配置等）直接停用；仅限流、5xx、超时/断流等瞬态错误重试。 */
export function classifyScheduleError(errorText) {
  const text = String(errorText || '')
  if (FATAL_ERROR_RE.test(text)) return 'fatal'
  if (RETRYABLE_ERROR_RE.test(text)) return 'retry'
  return 'fatal'
}

function isolateCorruptFile(file, { label, log, error }) {
  let backup = `${file}.corrupt-${Date.now()}`
  for (let n = 1; existsSync(backup); n += 1) backup = `${file}.corrupt-${Date.now()}-${n}`
  const reason = String((error && error.message) || error || '未知错误')
  try {
    renameSync(file, backup)
  } catch (renameError) {
    try {
      copyFileSync(file, backup)
    } catch (copyError) {
      const message = `${label}文件无法读取且无法隔离备份：${String((copyError && copyError.message) || copyError)}`
      log(message)
      const err = new Error(message)
      err.cause = copyError
      throw err
    }
  }
  const alert = { file, backup, error: reason, at: Date.now() }
  log(`${label}文件损坏或无法读取，已隔离为 ${backup}：${reason}`)
  return alert
}

function loadFile(file, { log = () => {} } = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return { list: [], alert: null }
    return { list: [], alert: isolateCorruptFile(file, { label: '定时任务', log, error: e }) }
  }
  try {
    const raw = JSON.parse(text)
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tasks) ? raw.tasks : null
    if (!list) {
      return { list: [], alert: isolateCorruptFile(file, { label: '定时任务', log, error: new Error('文件结构不是任务列表') }) }
    }
    return { list: list.filter((t) => t && typeof t === 'object' && typeof t.id === 'string'), alert: null }
  } catch (e) {
    return { list: [], alert: isolateCorruptFile(file, { label: '定时任务', log, error: e }) }
  }
}

function saveFile(file, tasks) {
  mkdirSync(dirname(file), { recursive: true })
  const clean = tasks.map(({ running, ...rest }) => rest)
  const tmp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify({ tasks: clean }, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 临时文件未生成 */ }
    throw e
  }
}

export function createScheduler({
  runTask,
  log = () => {},
  file = SCHEDULES_FILE,
  now = () => Date.now(),
  onceRetryMs,
  onceBackoffMs,
  maxRetries = DEFAULT_MAX_RETRIES,
  saveFileImpl = saveFile,
} = {}) {
  const retryBackoff = Array.isArray(onceBackoffMs) && onceBackoffMs.length
    ? onceBackoffMs.map((n) => Math.max(0, Number(n) || 0))
    : Number.isFinite(Number(onceRetryMs)) && Number(onceRetryMs) > 0
      ? [Math.max(0, Number(onceRetryMs))]
      : DEFAULT_RETRY_BACKOFF_MS
  const maxRetriesDefault = Number.isFinite(Number(maxRetries)) ? Math.max(0, Math.floor(Number(maxRetries))) : DEFAULT_MAX_RETRIES
  let tasks = []
  let timer = null
  let started = false
  let stopped = false
  let loadAlert = null
  const running = new Set()

  function commit(next, { strict = false, action = '保存定时任务' } = {}) {
    try {
      saveFileImpl(file, next)
      tasks = next
      return null
    } catch (e) {
      const message = `${action}失败：${String((e && e.message) || e)}`
      log(message)
      if (strict) {
        const err = new Error(message)
        err.status = 500
        err.cause = e
        throw err
      }
      return e
    }
  }

  function normalizeLoadedTask(t) {
    const max = Number.isFinite(Number(t.maxRetries)) ? Math.max(0, Math.floor(Number(t.maxRetries))) : maxRetriesDefault
    return {
      id: t.id,
      title: String(t.title || '未命名任务').slice(0, TITLE_MAX),
      prompt: String(t.prompt || '').slice(0, PROMPT_MAX),
      schedule: t.schedule && typeof t.schedule === 'object' ? t.schedule : { type: 'daily', time: '09:00' },
      enabled: t.enabled !== false,
      createdAt: Number(t.createdAt) || now(),
      updatedAt: Number(t.updatedAt) || now(),
      nextRunAt: Number(t.nextRunAt) > 0 ? Number(t.nextRunAt) : null,
      lastRunAt: Number(t.lastRunAt) > 0 ? Number(t.lastRunAt) : null,
      lastStatus: typeof t.lastStatus === 'string' ? t.lastStatus : '',
      lastError: String(t.lastError || ''),
      sessionId: String(t.sessionId || ''),
      lastSessionId: String(t.lastSessionId || ''),
      runCount: Number(t.runCount) || 0,
      history: Array.isArray(t.history) ? t.history.slice(0, HISTORY_MAX) : [],
      retryCount: Math.max(0, Math.floor(Number(t.retryCount) || 0)),
      maxRetries: max,
      needsAttention: t.needsAttention === true,
      stopReason: typeof t.stopReason === 'string' ? t.stopReason : '',
      generation: Math.max(0, Math.floor(Number(t.generation) || 0)),
    }
  }

  function load() {
    const loaded = loadFile(file, { log })
    loadAlert = loaded.alert
    const list = loaded.list.map(normalizeLoadedTask)
    let changed = false
    for (const t of list) {
      if (t.enabled && !t.nextRunAt) {
        const next = computeNextRun(t.schedule, now())
        if (next) { t.nextRunAt = next; changed = true }
        else if (t.schedule.type === 'once') t.nextRunAt = Number(t.schedule.at) || null
      }
      if (!t.enabled) t.nextRunAt = null
    }
    if (changed) {
      const e = commit(list)
      if (e) tasks = list
    } else {
      tasks = list
    }
  }

  function view(t) {
    return {
      ...clone(t),
      description: describeSchedule(t),
      running: running.has(t.id),
      nextText: t.enabled && t.nextRunAt ? new Date(t.nextRunAt).toLocaleString('zh-CN', { hour12: false }) : '',
    }
  }

  function arm() {
    if (timer) { clearTimeout(timer); timer = null }
    if (!started || stopped) return
    const active = tasks.filter((t) => t.enabled && !running.has(t.id) && t.nextRunAt)
    if (!active.length) return
    const earliest = Math.min(...active.map((t) => Number(t.nextRunAt)))
    const delay = Math.max(0, Math.min(MAX_TIMER_MS, earliest - now()))
    timer = setTimeout(tick, delay)
    if (timer.unref) timer.unref()
  }

  function retryDelay(count) {
    return retryBackoff[Math.min(retryBackoff.length - 1, Math.max(0, count - 1))]
  }

  function stopForAttention(next, errorText, count, reason) {
    next.enabled = false
    next.nextRunAt = null
    next.retryCount = count
    next.needsAttention = true
    next.stopReason = reason
    next.lastError = `${errorText}（${STOPPED_HINT}）`.slice(0, 1000)
  }

  async function execute(id, { manual = false } = {}) {
    const current = tasks.find((x) => x.id === id)
    if (!current || running.has(id)) return
    running.add(id)
    const startedAt = now()
    const generation = Number(current.generation) || 0
    const autoOnce = !manual && current.enabled && current.schedule.type === 'once'
    const snapshot = clone(current)
    const edited = { ...clone(current), lastStatus: 'running' }
    if (!manual && current.enabled && current.schedule.type !== 'once') {
      edited.nextRunAt = computeNextRun(current.schedule, startedAt)
    }
    commit(tasks.map((t) => (t.id === id ? edited : t)))
    arm()
    let result = null
    let errorText = ''
    try {
      result = await runTask(clone(snapshot))
      if (result && result.status === 'error') errorText = String(result.error || '执行失败')
    } catch (e) {
      errorText = String((e && e.message) || e)
    }
    const endedAt = now()
    running.delete(id)
    const live = tasks.find((x) => x.id === id)
    if (!live) { arm(); return }
    const next = clone(live)
    const baseError = errorText.slice(0, 1000)
    next.lastRunAt = endedAt
    next.lastStatus = errorText ? 'error' : 'success'
    next.lastError = baseError
    const sid = String((result && result.sessionId) || '')
    if (sid) next.sessionId = sid
    next.lastSessionId = sid || String(live.lastSessionId || '')
    next.runCount = (Number(live.runCount) || 0) + 1
    next.history = [{ at: endedAt, status: errorText ? 'error' : 'success', sessionId: next.lastSessionId, error: baseError, manual }, ...(live.history || [])].slice(0, HISTORY_MAX)
    if (!errorText) {
      next.retryCount = 0
      next.needsAttention = false
      next.stopReason = ''
    }
    const stillSameRun = generation === (Number(live.generation) || 0)
    if (stillSameRun) {
      if (autoOnce) {
        if (errorText) {
          const kind = classifyScheduleError(errorText)
          const count = (Number(live.retryCount) || 0) + 1
          const max = Number.isFinite(Number(live.maxRetries)) ? Number(live.maxRetries) : maxRetriesDefault
          if (kind === 'retry' && count <= max) {
            next.retryCount = count
            next.enabled = true
            next.nextRunAt = endedAt + retryDelay(count)
            next.needsAttention = false
            next.stopReason = ''
          } else {
            stopForAttention(next, baseError, count, kind === 'retry' ? 'retry-limit' : 'manual')
          }
        } else {
          next.enabled = false
          next.nextRunAt = null
        }
      } else if (live.enabled && live.schedule.type !== 'once' && (!live.nextRunAt || live.nextRunAt <= now())) {
        // 周期任务如果本次执行跨过了下一个时间点，从完成时刻起算，避免连续补跑
        next.nextRunAt = computeNextRun(live.schedule, now())
      }
    }
    commit(tasks.map((t) => (t.id === id ? next : t)))
    arm()
  }

  function tick() {
    timer = null
    if (stopped) return
    const current = now()
    const due = tasks.filter((t) => t.enabled && !running.has(t.id) && t.nextRunAt && t.nextRunAt <= current)
    for (const t of due) execute(t.id, { manual: false }).catch(() => {})
    arm()
  }

  function start() {
    if (started) return
    stopped = false
    started = true
    load()
    const current = now()
    let changed = false
    // 周期任务错过超过 10 分钟：跳过本次并按当前时间重排；单次任务过期仍补跑一次
    for (const t of tasks) {
      if (!t.enabled || !t.nextRunAt || t.nextRunAt > current) continue
      if (t.schedule.type !== 'once' && current - t.nextRunAt > OVERDUE_GRACE_MS) {
        t.nextRunAt = computeNextRun(t.schedule, current)
        changed = true
      }
    }
    if (changed) commit(tasks)
    arm()
  }

  function stop() {
    stopped = true
    started = false
    if (timer) { clearTimeout(timer); timer = null }
  }

  function getRaw(id) {
    const t = tasks.find((x) => x.id === id)
    if (!t) { const e = new Error('定时任务不存在'); e.status = 404; throw e }
    return t
  }

  return {
    start,
    stop,
    list: () => tasks.map(view),
    get(id) { try { return view(getRaw(id)) } catch { return null } },
    add(input) {
      const current = now()
      const clean = normalizeScheduleInput(input, { nowMs: current })
      const nextRunAt = clean.enabled ? computeNextRun(clean.schedule, current) : null
      if (clean.enabled && !(Number(nextRunAt) > current)) {
        const e = new Error(clean.schedule.type === 'once' ? '单次执行时间必须晚于当前时间' : '无法计算下次执行时间')
        e.status = 400
        throw e
      }
      const t = {
        id: newId(),
        ...clean,
        createdAt: current,
        updatedAt: current,
        nextRunAt,
        lastRunAt: null,
        lastStatus: '',
        lastError: '',
        sessionId: '',
        lastSessionId: '',
        runCount: 0,
        history: [],
        retryCount: 0,
        maxRetries: maxRetriesDefault,
        needsAttention: false,
        stopReason: '',
        generation: 0,
      }
      commit([...tasks, t], { strict: true })
      arm()
      return view(t)
    },
    update(id, patch) {
      const index = tasks.findIndex((x) => x.id === id)
      if (index < 0) { const e = new Error('定时任务不存在'); e.status = 404; throw e }
      const old = tasks[index]
      const current = now()
      const clean = normalizeScheduleInput(patch, { existing: old, nowMs: current })
      const enabledChanged = clean.enabled !== old.enabled
      const scheduleChanged = !sameSchedule(clean.schedule, old.schedule)
      const next = { ...clone(old), ...clean, updatedAt: current, retryCount: 0 }
      if (enabledChanged || scheduleChanged) {
        next.generation = (Number(old.generation) || 0) + 1
        next.needsAttention = false
        next.stopReason = ''
        if (!next.enabled) {
          next.nextRunAt = null
        } else {
          const nextRunAt = computeNextRun(next.schedule, current)
          if (!(Number(nextRunAt) > current)) {
            const e = new Error(next.schedule.type === 'once' ? '单次执行时间必须晚于当前时间' : '无法计算下次执行时间')
            e.status = 400
            throw e
          }
          next.nextRunAt = nextRunAt
        }
      } else if (!next.enabled) {
        next.nextRunAt = null
      }
      commit(tasks.map((t, i) => (i === index ? next : t)), { strict: true })
      arm()
      return view(next)
    },
    remove(id) {
      const index = tasks.findIndex((x) => x.id === id)
      if (index < 0) { const e = new Error('定时任务不存在'); e.status = 404; throw e }
      if (running.has(id)) { const e = new Error('任务正在执行，请稍后再删除'); e.status = 409; throw e }
      commit(tasks.filter((t) => t.id !== id), { strict: true })
      arm()
      return true
    },
    trigger(id) {
      getRaw(id)
      if (running.has(id)) { const e = new Error('任务正在执行中'); e.status = 409; throw e }
      execute(id, { manual: true }).catch(() => {})
      return view(getRaw(id))
    },
    isRunning: (id) => running.has(id),
    _execute: (id, opts) => execute(id, opts),
    get loadAlert() { return loadAlert ? { ...loadAlert } : null },
  }
}

export function scheduleStoreFile() { return SCHEDULES_FILE }

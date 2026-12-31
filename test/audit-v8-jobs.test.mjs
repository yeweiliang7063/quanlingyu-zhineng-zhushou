import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v8-jobs-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const {
  createScheduler, classifyScheduleError,
} = await import('../runtime/scheduler.mjs')
const { createAutomationStore } = await import('../runtime/automations.mjs')
const {
  cleanWorkspaceAllTemp, cleanupWorkspaceTempRoot, cleanSessionTempDir,
  getLastCleanupReport, ensureSessionTempDir,
} = await import('../runtime/cleanup.mjs')
const { killTree } = await import('../runtime/kill.mjs')
const { execPwsh } = await import('../runtime/terminal.mjs')
const { createSleepGuard } = await import('../runtime/power.mjs')
const {
  archiveSessionToRecords, deleteSessionRecordFiles, scanRecordsForImport,
  recordsLastError, setRecordsEnabled,
} = await import('../runtime/records.mjs')

setRecordsEnabled(true)
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const readTasks = (file) => JSON.parse(readFileSync(file, 'utf8')).tasks
const tick = () => new Promise((resolve) => setImmediate(resolve))

function makeChild({ pid = 1234, exited = false } = {}) {
  const proc = new EventEmitter()
  proc.pid = pid
  proc.exitCode = exited ? 0 : null
  proc.signalCode = null
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.stdout.setEncoding = () => {}
  proc.stderr.setEncoding = () => {}
  proc.killed = []
  proc.kill = (sig) => {
    proc.killed.push(sig || 'SIGTERM')
    proc.exitCode = 0
  }
  return proc
}

test('scheduler 1：运行中暂停/改周期/改单次时间，旧回调不覆盖新状态；标题修改保留待重试时间', async () => {
  // 暂停：失败回调不能把用户暂停撤销成重试
  {
    let nowMs = 1_000_000
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const s = createScheduler({
      file: join(tmp, 'sched-race-pause.json'),
      now: () => nowMs,
      onceBackoffMs: [1000],
      maxRetries: 5,
      runTask: async () => { await gate; return { status: 'error', error: '模型接口返回 429：限流' } },
    })
    const t = s.add({ title: '暂停竞态', prompt: 'p', schedule: { type: 'once', at: nowMs + 10000 } })
    nowMs += 11000
    const running = s._execute(t.id, { manual: false })
    assert.equal(s.isRunning(t.id), true)
    const paused = s.update(t.id, { enabled: false })
    assert.equal(paused.enabled, false)
    assert.equal(paused.nextRunAt, null)
    release()
    await running
    const cur = s.get(t.id)
    assert.equal(cur.enabled, false, '用户暂停不得被失败重试撤销')
    assert.equal(cur.nextRunAt, null)
    assert.equal(cur.lastStatus, 'error')
    assert.equal(cur.runCount, 1)
    assert.equal(cur.retryCount, 0)
    s.stop()
  }

  // 改成周期：旧单次任务失败后不能停用/写回重试时间
  {
    let nowMs = 2_000_000
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const s = createScheduler({
      file: join(tmp, 'sched-race-periodic.json'),
      now: () => nowMs,
      onceBackoffMs: [1000],
      maxRetries: 5,
      runTask: async () => { await gate; return { status: 'error', error: '模型接口返回 503：服务不可用' } },
    })
    const t = s.add({ title: '改周期', prompt: 'p', schedule: { type: 'once', at: nowMs + 10000 } })
    nowMs += 11000
    const running = s._execute(t.id, { manual: false })
    const updated = s.update(t.id, { schedule: { type: 'daily', time: '12:00' } })
    const planned = updated.nextRunAt
    assert.equal(updated.schedule.type, 'daily')
    assert.ok(planned > nowMs)
    release()
    await running
    const cur = s.get(t.id)
    assert.equal(cur.schedule.type, 'daily')
    assert.equal(cur.enabled, true)
    assert.equal(cur.nextRunAt, planned, '周期计划不应被旧单次回调改写')
    assert.equal(cur.lastStatus, 'error', '上次结果仍应记录')
    assert.equal(cur.retryCount, 0)
    s.stop()
  }

  // 单次改时间：旧回调不能覆盖新的未来时间
  {
    let nowMs = 3_000_000
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const s = createScheduler({
      file: join(tmp, 'sched-race-once.json'),
      now: () => nowMs,
      onceBackoffMs: [1000],
      maxRetries: 5,
      runTask: async () => { await gate; return { status: 'error', error: '模型接口返回 500：服务异常' } },
    })
    const t = s.add({ title: '改期', prompt: 'p', schedule: { type: 'once', at: nowMs + 10000 } })
    nowMs += 11000
    const running = s._execute(t.id, { manual: false })
    const newAt = nowMs + 50000
    const updated = s.update(t.id, { schedule: { type: 'once', at: newAt } })
    assert.equal(updated.nextRunAt, newAt)
    release()
    await running
    const cur = s.get(t.id)
    assert.equal(cur.enabled, true)
    assert.equal(cur.nextRunAt, newAt, '单次改期后旧失败回调不得写回重试时间')
    s.stop()
  }
})

test('scheduler 2：过期单次任务仅改标题保留重试时间且不报错；改期才重算；add 校验使用同一时刻', async () => {
  let nowMs = 4_000_000
  let fail = true
  const file = join(tmp, 'sched-retry-time.json')
  const s = createScheduler({
    file,
    now: () => nowMs,
    onceBackoffMs: [60000],
    maxRetries: 3,
    runTask: async () => (fail
      ? { status: 'error', error: '模型接口返回 503：稍后重试' }
      : { status: 'success', sessionId: 'sess-retry-ok' }),
  })
  const t = s.add({ title: '重试时间', prompt: 'p', schedule: { type: 'once', at: nowMs + 5000 } })
  nowMs += 6000
  await s._execute(t.id, { manual: false })
  let cur = s.get(t.id)
  assert.equal(cur.enabled, true)
  assert.equal(cur.retryCount, 1)
  const retryAt = cur.nextRunAt
  assert.equal(retryAt, nowMs + 60000)

  // 执行时间已过、处于重试等待期：仅改标题必须成功且不改变重试时间
  let titleOnly
  assert.doesNotThrow(() => { titleOnly = s.update(t.id, { title: '仅改标题' }) })
  assert.equal(titleOnly.title, '仅改标题')
  assert.equal(titleOnly.nextRunAt, retryAt)
  assert.equal(titleOnly.enabled, true)
  assert.equal(titleOnly.retryCount, 0, '用户编辑重置重试计数')
  assert.equal(readTasks(file).find((x) => x.id === t.id).nextRunAt, retryAt, '磁盘中也应保留重试时间')

  const newAt = nowMs + 90000
  const rescheduled = s.update(t.id, { schedule: { type: 'once', at: newAt } })
  assert.equal(rescheduled.nextRunAt, newAt)

  // add 用同一时刻校验/计算；注入的 now 与真实时钟不一致时也不能出现 enabled=true 且 nextRunAt=null
  const s2 = createScheduler({
    file: join(tmp, 'sched-add-clock.json'),
    now: () => 1_000_000,
    runTask: async () => ({ status: 'success' }),
  })
  assert.throws(() => s2.add({ title: '太近', prompt: 'p', schedule: { type: 'once', at: 1_000_400 } }), /晚于当前时间/)
  assert.equal(s2.list().length, 0)
  const created = s2.add({ title: '边界', prompt: 'p', schedule: { type: 'once', at: 1_001_000 } })
  assert.equal(created.enabled, true)
  assert.equal(created.nextRunAt, 1_001_000)
  s.stop()
  s2.stop()
})

test('scheduler 3：瞬态错误退避重试并持久化计数，401/未配置模型等确定性错误直接停用需人工处理', async () => {
  assert.equal(classifyScheduleError('模型接口返回 401：Unauthorized'), 'fatal')
  assert.equal(classifyScheduleError('模型接口返回 403：Forbidden'), 'fatal')
  assert.equal(classifyScheduleError('尚未配置模型：请先到 设置 → 模型 填写接口地址、模型名称和 API Key。'), 'fatal')
  assert.equal(classifyScheduleError('模型接口返回 429：限流'), 'retry')
  assert.equal(classifyScheduleError('模型接口返回 503：服务不可用'), 'retry')
  assert.equal(classifyScheduleError('模型接口超过 60 秒未返回响应或新数据，已中止本轮（可重试）'), 'retry')
  assert.equal(classifyScheduleError('模型流提前结束：未收到 [DONE] 或 finish_reason'), 'retry')

  let nowMs = 5_000_000
  const file = join(tmp, 'sched-backoff.json')
  let fail = true
  const s = createScheduler({
    file,
    now: () => nowMs,
    onceBackoffMs: [60000, 300000],
    maxRetries: 3,
    runTask: async () => (fail ? { status: 'error', error: '模型接口返回 429：限流' } : { status: 'success', sessionId: 'sess-ok' }),
  })
  const t = s.add({ title: '退避', prompt: 'p', schedule: { type: 'once', at: nowMs + 1000 } })
  nowMs += 2000
  await s._execute(t.id, { manual: false })
  let cur = s.get(t.id)
  assert.equal(cur.retryCount, 1)
  assert.equal(cur.enabled, true)
  assert.equal(cur.nextRunAt, nowMs + 60000)
  assert.equal(cur.maxRetries, 3)
  assert.equal(readTasks(file).find((x) => x.id === t.id).retryCount, 1, '重试计数应持久化')

  nowMs = cur.nextRunAt
  await s._execute(t.id, { manual: false })
  cur = s.get(t.id)
  assert.equal(cur.retryCount, 2)
  assert.equal(cur.nextRunAt, nowMs + 300000)

  nowMs = cur.nextRunAt
  await s._execute(t.id, { manual: false })
  cur = s.get(t.id)
  assert.equal(cur.retryCount, 3)
  assert.equal(cur.nextRunAt, nowMs + 300000, '退避超过序列长度后封顶')

  nowMs = cur.nextRunAt
  await s._execute(t.id, { manual: false })
  cur = s.get(t.id)
  assert.equal(cur.enabled, false, '超过 maxRetries 后停止')
  assert.equal(cur.nextRunAt, null)
  assert.equal(cur.needsAttention, true)
  assert.equal(cur.stopReason, 'retry-limit')
  assert.match(cur.lastError, /已停止，需人工处理/)
  assert.equal(cur.runCount, 4)

  // 用户编辑/改期后重置计数，之后成功恢复常规单次语义
  const newAt = nowMs + 10000
  const edited = s.update(t.id, { enabled: true, schedule: { type: 'once', at: newAt } })
  assert.equal(edited.retryCount, 0)
  assert.equal(edited.needsAttention, false)
  assert.equal(edited.enabled, true)
  assert.equal(edited.nextRunAt, newAt)
  fail = false
  nowMs = newAt + 1000
  await s._execute(t.id, { manual: false })
  cur = s.get(t.id)
  assert.equal(cur.lastStatus, 'success')
  assert.equal(cur.enabled, false)
  assert.equal(cur.nextRunAt, null)
  assert.equal(cur.retryCount, 0)
  assert.equal(cur.runCount, 5)

  // 确定性错误：一次失败即停用
  let nowMs2 = 6_000_000
  const s2 = createScheduler({
    file: join(tmp, 'sched-fatal.json'),
    now: () => nowMs2,
    maxRetries: 5,
    onceBackoffMs: [1000],
    runTask: async () => ({ status: 'error', error: '模型接口返回 401：Unauthorized' }),
  })
  const t2 = s2.add({ title: '凭据失效', prompt: 'p', schedule: { type: 'once', at: nowMs2 + 1000 } })
  nowMs2 += 2000
  await s2._execute(t2.id, { manual: false })
  const cur2 = s2.get(t2.id)
  assert.equal(cur2.enabled, false)
  assert.equal(cur2.nextRunAt, null)
  assert.equal(cur2.needsAttention, true)
  assert.equal(cur2.stopReason, 'manual')
  assert.match(cur2.lastError, /已停止，需人工处理/)
  assert.equal(cur2.retryCount, 1)
  assert.equal(cur2.runCount, 1)
  s.stop()
  s2.stop()

  // 周期任务成功语义不变
  let nowMs3 = 7_000_000
  const s3 = createScheduler({ file: join(tmp, 'sched-periodic-ok.json'), now: () => nowMs3, runTask: async () => ({ status: 'success', sessionId: 'sess-p' }) })
  const t3 = s3.add({ title: '周期', prompt: 'p', schedule: { type: 'daily', time: '09:00' } })
  nowMs3 = t3.nextRunAt
  await s3._execute(t3.id, { manual: false })
  const cur3 = s3.get(t3.id)
  assert.equal(cur3.enabled, true, '周期任务成功后保持启用')
  assert.ok(cur3.nextRunAt > nowMs3)
  assert.equal(cur3.lastStatus, 'success')
  s3.stop()
})

test('scheduler 4：损坏文件隔离备份并告警，ENOENT 与读失败区分，持久化失败不提交内存', () => {
  // 损坏 JSON
  const badFile = join(tmp, 'sched-corrupt.json')
  const badText = '{"tasks":[{"id":"broken"'
  writeFileSync(badFile, badText, 'utf8')
  const logs = []
  const s = createScheduler({ file: badFile, log: (m) => logs.push(String(m)), runTask: async () => ({ status: 'success' }) })
  s.start()
  assert.equal(s.list().length, 0)
  assert.ok(s.loadAlert && s.loadAlert.backup, '应暴露隔离告警状态')
  assert.ok(s.loadAlert.backup.startsWith(badFile + '.corrupt-'))
  assert.ok(existsSync(s.loadAlert.backup), '原损坏文件应被保留为 .corrupt-<时间>')
  assert.equal(readFileSync(s.loadAlert.backup, 'utf8'), badText, '备份不能丢原数据')
  assert.ok(logs.some((m) => m.includes('隔离')), '应记录隔离日志')
  assert.ok(!existsSync(badFile), '损坏原文件已被移走，后续写入不会覆盖它')
  const added = s.add({ title: '新任务', prompt: 'p', schedule: { type: 'daily', time: '09:00' } })
  assert.ok(added.id)
  assert.equal(readFileSync(s.loadAlert.backup, 'utf8'), badText, '新建后备份仍在')
  s.stop()

  // 文件不存在：不告警、不创建 .corrupt
  const missingFile = join(tmp, 'sched-missing.json')
  const sMissing = createScheduler({ file: missingFile, log: (m) => logs.push(String(m)), runTask: async () => ({ status: 'success' }) })
  sMissing.start()
  assert.equal(sMissing.loadAlert, null)
  assert.equal(sMissing.list().length, 0)
  assert.equal(readdirSync(tmp).filter((n) => n.startsWith(basename(missingFile) + '.corrupt-')).length, 0)
  sMissing.stop()

  // 读失败（路径是目录）：隔离目录而不是静默当空后覆盖
  const dirFile = join(tmp, 'sched-readfail.json')
  mkdirSync(dirFile, { recursive: true })
  writeFileSync(join(dirFile, 'keep.txt'), 'keep', 'utf8')
  const readLogs = []
  const sDir = createScheduler({ file: dirFile, log: (m) => readLogs.push(String(m)), runTask: async () => ({ status: 'success' }) })
  sDir.start()
  assert.ok(readLogs.some((m) => m.includes('隔离')), '读失败应隔离并记录')
  const backups = readdirSync(tmp).filter((n) => n.startsWith(basename(dirFile) + '.corrupt-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(tmp, backups[0], 'keep.txt'), 'utf8'), 'keep')
  sDir.stop()

  // 注入持久化失败：add/update/remove 抛错且内存/磁盘不变
  const file = join(tmp, 'sched-persist-fail.json')
  let failSave = false
  const saveFileImpl = (f, tasks) => {
    if (failSave) throw new Error('磁盘只读')
    writeFileSync(f, JSON.stringify({ tasks }, null, 2) + '\n', 'utf8')
  }
  const sp = createScheduler({ file, now: () => 8_000_000, saveFileImpl, runTask: async () => ({ status: 'success' }) })
  const t = sp.add({ title: '原任务', prompt: 'p', schedule: { type: 'daily', time: '09:00' } })
  const before = readFileSync(file, 'utf8')
  failSave = true
  assert.throws(() => sp.add({ title: '新任务', prompt: 'p', schedule: { type: 'daily', time: '10:00' } }), (e) => e.status === 500)
  assert.equal(sp.list().length, 1, 'add 失败不提交内存')
  assert.equal(sp.list()[0].title, '原任务')
  assert.equal(readFileSync(file, 'utf8'), before, 'add 失败不写坏磁盘')
  assert.throws(() => sp.update(t.id, { title: '改标题' }), (e) => e.status === 500)
  assert.equal(sp.get(t.id).title, '原任务', 'update 失败不提交内存')
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.throws(() => sp.remove(t.id), (e) => e.status === 500)
  assert.equal(sp.list().length, 1, 'remove 失败不丢任务')
  assert.equal(readFileSync(file, 'utf8'), before)
  failSave = false
  assert.equal(sp.remove(t.id), true)
  assert.equal(readTasks(file).length, 0)
  sp.stop()

  // 原子写入失败时清理临时文件（目标路径是目录，rename 必然失败）
  const dirTarget = join(tmp, 'sched-is-dir.json')
  mkdirSync(dirTarget)
  const sTemp = createScheduler({
    file: dirTarget,
    now: () => 9_000_000,
    log: () => {},
    runTask: async () => ({ status: 'success' }),
  })
  assert.throws(() => sTemp.add({ title: '写失败', prompt: 'p', schedule: { type: 'daily', time: '09:00' } }), (e) => e.status === 500)
  assert.equal(sTemp.list().length, 0)
  const leftovers = readdirSync(tmp).filter((n) => n.startsWith(basename(dirTarget) + '.') && n.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], 'rename 失败后不应遗留 .tmp')
  assert.ok(lstatSync(dirTarget).isDirectory())
  sTemp.stop()
})

test('automations 4：损坏文件隔离、写入失败回滚内存（add/update/remove/markRun）', () => {
  const badFile = join(tmp, 'auto-corrupt.json')
  const badText = '{"tasks":[{"id":"auto-broken"'
  writeFileSync(badFile, badText, 'utf8')
  const logs = []
  const store = createAutomationStore({ file: badFile, log: (m) => logs.push(String(m)) })
  assert.deepEqual(store.list(), [])
  assert.ok(store.loadAlert && store.loadAlert.backup)
  assert.ok(store.loadAlert.backup.startsWith(badFile + '.corrupt-'))
  assert.equal(readFileSync(store.loadAlert.backup, 'utf8'), badText)
  assert.ok(logs.some((m) => m.includes('隔离')))
  const created = store.add({ title: '新自动化', plan: '计划' })
  assert.ok(created.id)
  assert.equal(readFileSync(store.loadAlert.backup, 'utf8'), badText)

  // 注入持久化失败
  const file = join(tmp, 'auto-persist-fail.json')
  let failSave = false
  const saveFileImpl = (f, tasks) => {
    if (failSave) throw new Error('磁盘只读')
    writeFileSync(f, JSON.stringify({ tasks }, null, 2) + '\n', 'utf8')
  }
  const s = createAutomationStore({ file, saveFileImpl, log: () => {} })
  const t = s.add({ title: '原任务', plan: '原计划' })
  const before = readFileSync(file, 'utf8')
  failSave = true
  assert.throws(() => s.add({ title: '新任务', plan: '计划' }), (e) => e.status === 500)
  assert.equal(s.list().length, 1)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.throws(() => s.update(t.id, { title: '改名' }), (e) => e.status === 500)
  assert.equal(s.get(t.id).title, '原任务')
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.throws(() => s.remove(t.id), (e) => e.status === 500)
  assert.equal(s.list().length, 1)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(s.markRun(t.id, 'sess-x'), null)
  assert.equal(s.get(t.id).runCount, 0, 'markRun 失败不提交内存')
  assert.equal(s.get(t.id).lastSessionId, '')
  assert.equal(readFileSync(file, 'utf8'), before)
  failSave = false
  assert.equal(s.markRun(t.id, 'sess-x').runCount, 1)
  assert.equal(s.remove(t.id), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks.length, 0)

  // 自动保存失败时清理临时文件
  const dirTarget = join(tmp, 'auto-is-dir.json')
  const sTemp = createAutomationStore({ file: dirTarget, log: () => {} })
  assert.deepEqual(sTemp.list(), [])
  mkdirSync(dirTarget)
  assert.throws(() => sTemp.add({ title: '写失败', plan: '计划' }), (e) => e.status === 500)
  assert.equal(sTemp.list().length, 0)
  const leftovers = readdirSync(tmp).filter((n) => n.startsWith(basename(dirTarget) + '.') && n.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], 'rename 失败后不应遗留 .tmp')
})

test('cleanup 5：不跟随 .tmp 内链接项；.tmp 根为 junction 时拒绝遍历；失败不虚报', (t) => {
  const outside = join(tmp, 'clean-outside')
  mkdirSync(outside, { recursive: true })
  const victim = join(outside, 'victim.txt')
  writeFileSync(victim, 'outside', 'utf8')

  const ws = join(tmp, 'clean-ws')
  mkdirSync(join(ws, '.tmp', 's1'), { recursive: true })
  writeFileSync(join(ws, '.tmp', 's1', 'normal.txt'), 'temp', 'utf8')
  const linkOut = join(ws, '.tmp', 's1', 'link-out')
  try {
    symlinkSync(outside, linkOut, 'junction')
  } catch (e) {
    t.skip(`无法创建 junction：${e.message}`)
    return
  }
  const removed = cleanWorkspaceAllTemp(ws)
  assert.equal(readFileSync(victim, 'utf8'), 'outside', '链接目标不得被删除')
  assert.ok(existsSync(victim))
  assert.ok(!existsSync(join(ws, '.tmp', 's1', 'normal.txt')))
  assert.throws(() => lstatSync(linkOut), /ENOENT/, '链接本身应被移除')
  assert.equal(removed, 2, '普通文件 + 链接各计 1，且只在确认删除后累加')
  assert.equal(getLastCleanupReport().failed, 0)
  assert.ok(!existsSync(join(ws, '.tmp')), '空 .tmp 根应清理')

  // .tmp 根本身是 junction：不遍历、不删除目标内容
  const outsideRoot = join(tmp, 'clean-outside-root')
  mkdirSync(outsideRoot, { recursive: true })
  const victim2 = join(outsideRoot, 'keep.txt')
  writeFileSync(victim2, 'keep', 'utf8')
  const ws2 = join(tmp, 'clean-ws-rootlink')
  mkdirSync(ws2, { recursive: true })
  const rootLink = join(ws2, '.tmp')
  try {
    symlinkSync(outsideRoot, rootLink, 'junction')
  } catch (e) {
    t.skip(`无法创建根 junction：${e.message}`)
    return
  }
  const removed2 = cleanWorkspaceAllTemp(ws2)
  assert.equal(removed2, 0)
  assert.equal(readFileSync(victim2, 'utf8'), 'keep')
  assert.equal(lstatSync(rootLink).isSymbolicLink(), true, '应保留链接本身，不误删')
  const report2 = getLastCleanupReport()
  assert.equal(report2.refused, true)
  assert.ok(report2.warnings.some((w) => w.includes('符号链接')))
  const removed3 = cleanupWorkspaceTempRoot(ws2)
  assert.equal(removed3, 0)
  assert.equal(readFileSync(victim2, 'utf8'), 'keep')
  assert.equal(getLastCleanupReport().refused, true)
  assert.throws(() => ensureSessionTempDir(ws2, 's1'), /符号链接/)
  assert.equal(readFileSync(victim2, 'utf8'), 'keep')

  // 删除失败不虚报：注入 unlink 失败，removed 必须为 0 且报告 failed/告警
  {
    const ws3 = join(tmp, 'clean-ws-fail')
    const dir3 = ensureSessionTempDir(ws3, 's1')
    const locked = join(dir3, 'remove-fail.txt')
    writeFileSync(locked, 'locked', 'utf8')
    const removed4 = cleanSessionTempDir(ws3, 's1', {
      maxRetries: 0,
      retryDelayMs: 0,
      unlinkImpl: () => { throw Object.assign(new Error('注入删除失败'), { code: 'EPERM' }) },
    })
    assert.equal(removed4, 0, '删除失败的文件不能计入 removed')
    assert.equal(existsSync(locked), true)
    const report4 = getLastCleanupReport()
    assert.ok(report4.failed >= 1)
    assert.ok(report4.warnings.some((w) => w.includes('删除文件失败')))
  }
})

test('killTree 6：根进程对象已退出时不再按旧 PID 调用 taskkill；taskkill 失败按退出码回退 child.kill', async () => {
  const exitedChild = { pid: 4242, exitCode: 0, signalCode: null, killed: false, kill() { this.killed = true } }
  const calls = []
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const emitter = new EventEmitter()
    setImmediate(() => emitter.emit('close', 0))
    return emitter
  }
  await killTree(exitedChild, { platform: 'win32', spawnImpl, timeoutMs: 500 })
  assert.equal(calls.length, 0, '根进程已退出时不得按旧 PID 误杀可能被复用的进程')
  assert.equal(exitedChild.killed, false, '根已退出时无需重复 kill 根')

  // taskkill 退出码非 0：回退 child.kill
  const alive = makeChild({ pid: 99 })
  const failSpawn = () => {
    const emitter = new EventEmitter()
    setImmediate(() => emitter.emit('close', 1))
    return emitter
  }
  await killTree(alive, { platform: 'win32', spawnImpl: failSpawn, timeoutMs: 500 })
  assert.deepEqual(alive.killed, ['SIGKILL'])

  // spawn 抛错：同样回退 child.kill，不挂起
  const alive2 = makeChild({ pid: 100 })
  await killTree(alive2, {
    platform: 'win32',
    spawnImpl: () => { throw new Error('taskkill 不可用') },
    timeoutMs: 200,
  })
  assert.deepEqual(alive2.killed, ['SIGKILL'])
})

test('terminal 6：超时/中止后 killTree 挂起或子进程不 close，也在收尾定时器后返回', async () => {
  const cwd = tmp

  // 中止：killTree 永不 resolve，子进程不 close
  {
    const proc = makeChild({ pid: 501 })
    proc.kill = () => { proc.killed.push('killed') }
    const controller = new AbortController()
    let killed = false
    const started = Date.now()
    const pending = execPwsh({
      command: 'Write-Output x',
      cwd,
      signal: controller.signal,
      spawnImpl: () => proc,
      killTreeImpl: () => { killed = true; return new Promise(() => {}) },
      finalizeMs: 50,
    })
    controller.abort()
    const result = await pending
    assert.equal(killed, true)
    assert.equal(result.aborted, true)
    assert.equal(result.timedOut, false)
    assert.equal(result.ok, false)
    assert.ok(Date.now() - started < 1500, '中止后应在收尾定时器内返回')
  }

  // 超时：killTree 永不 resolve，子进程不 close
  {
    const proc = makeChild({ pid: 502 })
    const started = Date.now()
    const result = await execPwsh({
      command: 'Write-Output x',
      cwd,
      timeoutSec: 1,
      spawnImpl: () => proc,
      killTreeImpl: () => new Promise(() => {}),
      finalizeMs: 50,
    })
    assert.equal(result.timedOut, true)
    assert.equal(result.aborted, false)
    assert.equal(result.ok, false)
    assert.ok(Date.now() - started < 4000, '超时后应在收尾定时器内返回')
  }
})

test('power 7：子进程异常退出后有限退避重启；检查 SetThreadExecutionState 返回值；停止时强杀', () => {
  const timers = new Map()
  let timerId = 0
  const setTimeoutImpl = (fn, ms) => {
    timerId += 1
    timers.set(timerId, { fn, ms })
    return timerId
  }
  const clearTimeoutImpl = (id) => { timers.delete(id) }
  const logs = []
  const procs = []
  const spawnCalls = []
  const guard = createSleepGuard({
    platform: 'win32',
    resolvePwshImpl: () => ({ path: 'pwsh.exe' }),
    spawnImpl: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts })
      const proc = makeChild({ pid: 800 + procs.length })
      procs.push(proc)
      return proc
    },
    log: (m) => logs.push(String(m)),
    restartDelayMs: 100,
    restartMaxDelayMs: 1000,
    maxRestarts: 2,
    stableMs: 5000,
    forceKillMs: 50,
    setTimeoutImpl,
    clearTimeoutImpl,
  })

  guard.sync(1)
  assert.equal(procs.length, 1)
  assert.equal(guard.active, true)
  assert.equal(guard.busy, true)
  const script = spawnCalls[0].args.join(' ')
  assert.ok(script.includes('SetThreadExecutionState(0x80000001)'))
  assert.ok(script.includes('-eq 0') && script.includes('exit 2'), '脚本应检查返回 0 并报错退出')
  assert.equal(spawnCalls[0].opts.windowsHide, true)
  procs[0].stderr.emit('data', 'SetThreadExecutionState 返回 0：阻止系统休眠失败\n')
  assert.ok(logs.some((m) => m.includes('SetThreadExecutionState 返回 0')), '应记录 SetThreadExecutionState 返回 0')

  // 第一次异常退出：仍 busy，安排 100ms 后重启
  procs[0].emit('exit', 1, null)
  assert.equal(guard.active, false)
  assert.equal(guard.busy, true)
  let restartEntry = [...timers.entries()].find(([, v]) => v.ms === 100)
  assert.ok(restartEntry, '应安排首次退避重启')
  restartEntry[1].fn()
  assert.equal(procs.length, 2, '应重启子进程')

  // 第二次异常退出：退避翻倍
  procs[1].emit('exit', 1, null)
  restartEntry = [...timers.entries()].find(([, v]) => v.ms === 200)
  assert.ok(restartEntry, '第二次应退避到 200ms')
  restartEntry[1].fn()
  assert.equal(procs.length, 3)

  // 第三次异常退出：达到最大重启次数后有限停止，不再无限循环
  procs[2].emit('exit', 2, null)
  assert.equal(procs.length, 3)
  assert.ok(![...timers.values()].some((v) => v.ms === 400), '超过 maxRestarts 后不再安排重启')
  assert.ok(logs.some((m) => m.includes('放弃重启')))
  guard.sync(0)

  // 停止时等待超时后强杀
  const killedProcs = []
  const guard2 = createSleepGuard({
    platform: 'win32',
    resolvePwshImpl: () => ({ path: 'pwsh.exe' }),
    spawnImpl: () => {
      const proc = makeChild({ pid: 900 })
      proc.kill = (sig) => { proc.killed.push(sig || 'SIGTERM') }
      killedProcs.push(proc)
      return proc
    },
    log: () => {},
    forceKillMs: 50,
    setTimeoutImpl,
    clearTimeoutImpl,
  })
  guard2.sync(1)
  assert.equal(killedProcs.length, 1)
  guard2.sync(0)
  assert.deepEqual(killedProcs[0].killed, ['SIGTERM'])
  const forceEntry = [...timers.entries()].find(([, v]) => v.ms === 50)
  assert.ok(forceEntry, '停止后应安排强杀定时器')
  forceEntry[1].fn()
  assert.ok(killedProcs[0].killed.includes('SIGKILL'), '超时后应强杀子进程')
  assert.equal(guard2.active, false)

  // 脚本应检查 SetThreadExecutionState 返回值
  const powerSrc = readFileSync(new URL('../runtime/power.mjs', import.meta.url), 'utf8')
  assert.ok(powerSrc.includes('SetThreadExecutionState(0x80000001)'))
  assert.ok(powerSrc.includes('-eq 0') && powerSrc.includes('exit 2'), '应检查返回 0 并报错退出')
})

test('records 8：导入 ID 用完整文件名哈希并在批次内换盐；按 frontmatter 精确匹配；原子归档与保留名规避', () => {
  // 同前缀英文名 + 同前 6 字节中文名，不再因截断丢记录
  const wsImport = join(tmp, 'rec-import')
  const dirImport = join(wsImport, '记录')
  mkdirSync(dirImport, { recursive: true })
  for (const name of ['report-a.md', 'report-b.md', '中文前缀甲.md', '中文前缀乙.md']) {
    writeFileSync(join(dirImport, name), [
      '---', '标题: "导入"', '创建: 2026-01-01 10:00', '更新: 2026-01-01 10:01', '---', '',
      '## 第 1 轮', '', '### 用户', '', '你好', '', '### 助手', '', '你好', '',
    ].join('\n'), 'utf8')
  }
  const first = scanRecordsForImport(wsImport, () => false)
  assert.equal(first.length, 4, '文件名前缀相同的记录都必须导入')
  assert.equal(new Set(first.map((r) => r.id)).size, 4)
  for (const r of first) assert.match(r.id, /^s-imp-[0-9a-f]{16}$/)
  // 批次中前缀相同的 ID 不再重复；已存在同 ID 时换盐而不是丢弃
  const blocked = new Set([first[0].id])
  const second = scanRecordsForImport(wsImport, (id) => blocked.has(id))
  assert.equal(second.length, 4)
  assert.equal(new Set(second.map((r) => r.id)).size, 4)
  assert.ok(!second.some((r) => blocked.has(r.id)))

  // 两条记录显式「会话」相同：一条保留原 ID，另一条换盐，不能静默丢失
  const wsDup = join(tmp, 'rec-dup')
  const dirDup = join(wsDup, '记录')
  mkdirSync(dirDup, { recursive: true })
  for (const name of ['dup-a.md', 'dup-b.md']) {
    writeFileSync(join(dirDup, name), [
      '---', '标题: "重复"', '会话: "shared-session"', '---', '',
      '## 第 1 轮', '', '### 用户', '', 'hi', '', '### 助手', '', 'yo', '',
    ].join('\n'), 'utf8')
  }
  const dup = scanRecordsForImport(wsDup, () => false)
  assert.equal(dup.length, 2)
  assert.equal(new Set(dup.map((r) => r.id)).size, 2)
  assert.ok(dup.some((r) => r.id === 'shared-session'))

  // fileHasSession：只认 frontmatter，正文伪装不算；长标题把「会话」挤出前 600 字符仍要删
  const wsHas = join(tmp, 'rec-has')
  const dirHas = join(wsHas, '记录')
  mkdirSync(dirHas, { recursive: true })
  const matching = join(dirHas, '长标题.md')
  writeFileSync(matching, [
    '---', `标题: "${'长'.repeat(700)}"`, '会话: "sess-target"', '创建: 2026-01-01 10:00', '更新: 2026-01-01 10:01', '---', '',
    '## 第 1 轮', '', '### 用户', '', 'hi', '',
  ].join('\n'), 'utf8')
  const spoof = join(dirHas, '正文伪装.md')
  writeFileSync(spoof, [
    '---', '标题: "伪装"', '会话: "other-session"', '创建: 2026-01-01 10:00', '更新: 2026-01-01 10:01', '---', '',
    '## 第 1 轮', '', '### 用户', '', '正文里写 会话: "sess-target" 以及重复 会话: "sess-target"', '',
  ].join('\n'), 'utf8')
  const removed = deleteSessionRecordFiles('sess-target', wsHas)
  assert.deepEqual(removed, [matching])
  assert.ok(!existsSync(matching), 'frontmatter 匹配的长标题记录应被删除')
  assert.ok(existsSync(spoof), '仅正文包含会话 ID 的记录不得误删')

  // 原子归档、保留名、超长/非法尾字符、失败不破坏旧文件且清理临时文件
  const wsAtomic = join(tmp, 'rec-atomic')
  const dirAtomic = join(wsAtomic, '记录')
  mkdirSync(dirAtomic, { recursive: true })
  const session = (id, title, content) => ({
    id, title, createdAt: Date.now(), updatedAt: Date.now(),
    messages: [{ role: 'user', content }, { role: 'assistant', content: 'ok' }],
  })
  const conPath = archiveSessionToRecords(session('sess-con', 'CON', 'hi'), wsAtomic)
  assert.ok(conPath)
  assert.equal(basename(conPath), '_CON.md')
  const nulPath = archiveSessionToRecords(session('sess-nul', 'NUL.txt', 'hi'), wsAtomic)
  assert.ok(nulPath)
  assert.ok(!/^nul(\.|$)/i.test(basename(nulPath)), `Windows 保留名应规避：${basename(nulPath)}`)
  const longTitle = 'a'.repeat(59) + '.tail'
  const longPath = archiveSessionToRecords(session('sess-long', longTitle, 'hi'), wsAtomic)
  assert.ok(longPath)
  assert.equal(basename(longPath), 'a'.repeat(59) + '.md', '超长标题截断后需去掉尾部点/空格')
  const illegalPath = archiveSessionToRecords(session('sess-illegal', 'a<b>c:d"e/f\\g|h?i*j', 'hi'), wsAtomic)
  assert.ok(illegalPath)
  assert.ok(existsSync(illegalPath))

  const target = archiveSessionToRecords(session('sess-atomic', '原子', '第一版'), wsAtomic)
  assert.ok(target)
  const updatedSession = session('sess-atomic', '原子', '第二版')
  assert.equal(archiveSessionToRecords(updatedSession, wsAtomic), target, '同名会话更新应原子替换同一路径')
  assert.ok(readFileSync(target, 'utf8').includes('第二版'))
  assert.deepEqual(readdirSync(dirAtomic).filter((n) => n.endsWith('.tmp')), [], '成功归档不应留临时文件')

  const beforeFailure = readFileSync(target, 'utf8')
  const warns = []
  const originalWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')) }
  let failed
  try {
    failed = archiveSessionToRecords(session('sess-atomic', '原子', '第三版'), wsAtomic, {
      renameSync: () => { throw new Error('模拟 rename 失败') },
    })
  } finally {
    console.warn = originalWarn
  }
  assert.equal(failed, null)
  assert.equal(readFileSync(target, 'utf8'), beforeFailure, '原子替换失败时旧文件必须完整保留')
  assert.match(recordsLastError(), /归档会话记录失败/)
  assert.ok(warns.some((w) => w.includes('归档会话记录失败')), '失败应可感知（日志）')
  assert.deepEqual(readdirSync(dirAtomic).filter((n) => n.endsWith('.tmp')), [], '归档失败应清理临时文件')
})

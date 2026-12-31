import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-schedule-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}

const llmCalls = []
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    llmCalls.push(msgs)
    const lastUser = [...msgs].reverse().find((m) => m?.role === 'user')
    sse(res, [
      { choices: [{ delta: { content: `定时任务执行完成：${String(lastUser?.content || '').slice(0, 30)}` } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8 } },
    ])
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`

writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  workspaceDir: wsDir,
  llm: {
    active: 'fake',
    providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' } },
    removed: [],
  },
}), 'utf8')

const { createApp } = await import('../server.mjs')
const app = createApp()
await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${app.server.address().port}`

const api = async (path, opts = {}) => {
  const res = await fetch(base + path, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await sleep(150)
  }
  return null
}

test('定时任务接口：校验、增删改查、暂停与启用', async () => {
  const bad1 = await api('/api/schedules', { method: 'POST', body: { title: '', prompt: 'x', schedule: { type: 'daily', time: '09:00' } } })
  assert.equal(bad1.status, 400)
  const bad2 = await api('/api/schedules', { method: 'POST', body: { title: 'x', prompt: 'x', schedule: { type: 'weird' } } })
  assert.equal(bad2.status, 400)
  const bad3 = await api('/api/schedules', { method: 'POST', body: { title: '过去任务', prompt: 'x', schedule: { type: 'once', at: Date.now() - 1000 } } })
  assert.equal(bad3.status, 400)

  const created = await api('/api/schedules', { method: 'POST', body: { title: '每日简报', prompt: '汇总今天的新闻', schedule: { type: 'daily', time: '08:30' } } })
  assert.equal(created.status, 200)
  const sch = created.data.schedule
  assert.equal(sch.enabled, true)
  assert.ok(sch.nextRunAt > Date.now())
  assert.equal(sch.description, '每天 08:30')

  const listed = await api('/api/schedules')
  assert.ok(listed.data.schedules.some((s) => s.id === sch.id))

  const paused = await api(`/api/schedules/${sch.id}`, { method: 'PUT', body: { enabled: false } })
  assert.equal(paused.status, 200)
  assert.equal(paused.data.schedule.enabled, false)
  assert.equal(paused.data.schedule.nextRunAt, null)

  const resumed = await api(`/api/schedules/${sch.id}`, { method: 'PUT', body: { enabled: true } })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.data.schedule.enabled, true)
  assert.ok(resumed.data.schedule.nextRunAt > Date.now())

  const edited = await api(`/api/schedules/${sch.id}`, { method: 'PUT', body: { schedule: { type: 'interval', minutes: 90 } } })
  assert.equal(edited.status, 200)
  assert.equal(edited.data.schedule.schedule.minutes, 90)
  assert.equal(edited.data.schedule.title, '每日简报')

  const removed = await api(`/api/schedules/${sch.id}`, { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.ok(!removed.data.schedules.some((s) => s.id === sch.id))
  const after = await api('/api/schedules')
  assert.ok(!after.data.schedules.some((s) => s.id === sch.id))
})

test('立即执行：复用固定的 [定时] 会话并写入助手回复，记录执行结果', async () => {
  const created = await api('/api/schedules', { method: 'POST', body: { title: '手动测试', prompt: '定时任务测试：请回复完成', schedule: { type: 'daily', time: '23:59' } } })
  const id = created.data.schedule.id
  const run = await api(`/api/schedules/${id}/run`, { method: 'POST' })
  assert.equal(run.status, 200)
  assert.equal(run.data.started, true)
  const done = await waitFor(async () => {
    const r = await api('/api/schedules')
    return r.data.schedules.find((s) => s.id === id && !s.running && s.lastStatus === 'success') || null
  })
  assert.ok(done, '立即执行应在超时前完成')
  assert.ok(done.lastSessionId)
  assert.ok(done.lastRunAt)
  assert.equal(done.history[0].status, 'success')
  const sess = await api('/api/sessions/' + done.lastSessionId)
  assert.equal(sess.status, 200)
  assert.ok(sess.data.title.startsWith('[定时] 手动测试'), sess.data.title)
  assert.ok(sess.data.messages.some((m) => m.role === 'user' && m.content.includes('定时任务测试')))
  assert.ok(sess.data.messages.some((m) => m.role === 'assistant' && String(m.content).includes('定时任务执行完成')))

  const run2 = await api(`/api/schedules/${id}/run`, { method: 'POST' })
  assert.equal(run2.data.started, true)
  const done2 = await waitFor(async () => {
    const r = await api('/api/schedules')
    return r.data.schedules.find((s) => s.id === id && !s.running && s.runCount === 2 && s.lastStatus === 'success') || null
  })
  assert.ok(done2, '第二次立即执行应完成')
  assert.equal(done2.sessionId, done.sessionId, '同一任务重复执行应复用同一会话')
  assert.equal(done2.lastSessionId, done.lastSessionId)
  const sess2 = await api('/api/sessions/' + done2.lastSessionId)
  assert.equal(sess2.data.messages.filter((m) => m.role === 'user' && m.content.includes('定时任务测试')).length, 2)
  const allSessions = await api('/api/sessions')
  const list = Array.isArray(allSessions.data) ? allSessions.data : (allSessions.data.sessions || [])
  assert.equal(list.filter((s) => String(s.title || '')).filter((s) => s.title === '[定时] 手动测试').length, 1, '重复执行不应刷出新会话')
  await api(`/api/schedules/${id}`, { method: 'DELETE' })
})

test('到点自动执行一次任务，完成后自动停用且不再重复执行', async () => {
  const at = Date.now() + 2200
  const created = await api('/api/schedules', { method: 'POST', body: { title: '单次提醒', prompt: '到点自动执行测试', schedule: { type: 'once', at } } })
  assert.equal(created.status, 200)
  const id = created.data.schedule.id
  const done = await waitFor(async () => {
    const r = await api('/api/schedules')
    return r.data.schedules.find((s) => s.id === id && !s.running && s.lastStatus === 'success') || null
  }, 12000)
  assert.ok(done, '到点后应自动执行')
  assert.equal(done.enabled, false)
  assert.equal(done.nextRunAt, null)
  assert.equal(done.runCount, 1)
  assert.ok(done.lastSessionId)
  const sess = await api('/api/sessions/' + done.lastSessionId)
  assert.ok(sess.data.title.startsWith('[定时] 单次提醒'))
  await sleep(1200)
  const again = await api('/api/schedules')
  assert.equal(again.data.schedules.find((s) => s.id === id).runCount, 1, '单次任务不应重复执行')
  await api(`/api/schedules/${id}`, { method: 'DELETE' })
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

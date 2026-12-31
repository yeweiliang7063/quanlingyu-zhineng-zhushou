import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { createCipheriv, scryptSync, randomBytes, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { rawFetch } from '../test-lib/http-helpers.mjs'

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'ty-v8-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
const outDir = join(tmp, 'outside')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_ASK_TIMEOUT_MS = '700'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
const sseEnd = (res) => { res.write('data: [DONE]\n\n'); res.end() }
const toolCalls = (items) => ({ choices: [{ delta: { tool_calls: items.map((it, i) => ({ index: i, id: it.id, type: 'function', function: { name: it.name, arguments: JSON.stringify(it.args) } })) } }] })
const textReply = (text) => ({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })
const outside = (name) => join(outDir, name)

function lastUserAndTools(msgs) {
  let idx = -1
  let text = ''
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]
    if (m && m.role === 'user') {
      idx = i
      text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
    }
  }
  return { text, toolMsgs: msgs.slice(idx + 1).filter((m) => m && m.role === 'tool') }
}

const llmHits = []
const fakeLlm = createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'fake-1' }] }))
    return
  }
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { /* 忽略 */ }
    llmHits.push({ url: req.url || '', auth: String(req.headers.authorization || ''), body })
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const { text, toolMsgs } = lastUserAndTools(msgs)
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    if (text.includes('提权文件测试')) {
      if (!toolMsgs.length) sse(res, toolCalls([{ id: 'call_file_session', name: 'write_file', args: { path: outside('session-file.txt'), content: '会话文件授权' } }]))
      else sse(res, textReply('文件写入结束'))
      sseEnd(res)
      return
    }
    if (text.includes('提权电脑测试')) {
      if (!toolMsgs.length) sse(res, toolCalls([{ id: 'call_pc_session', name: 'computer', args: { action: 'wait', ms: 1 } }]))
      else sse(res, textReply('电脑授权结束'))
      sseEnd(res)
      return
    }
    if (text.includes('定时复用旧会话')) {
      if (!toolMsgs.length) {
        sse(res, toolCalls([
          { id: 'call_sched_file', name: 'write_file', args: { path: outside('scheduled-file.txt'), content: '不应写入' } },
          { id: 'call_sched_pc', name: 'computer', args: { action: 'wait', ms: 1 } },
        ]))
      } else sse(res, textReply('定时任务结束'))
      sseEnd(res)
      return
    }
    if (text.includes('等待回答超时测试')) {
      if (!toolMsgs.length) sse(res, toolCalls([{ id: 'call_ask_timeout', name: 'ask_user_question', args: { questions: [{ id: 'q_timeout', question: '超时问题？', options: [{ label: '甲' }, { label: '乙' }] }] } }]))
      else sse(res, textReply('超时后完成'))
      sseEnd(res)
      return
    }
    if (text.includes('等待回答测试')) {
      if (!toolMsgs.length) sse(res, toolCalls([{ id: 'call_ask_pending', name: 'ask_user_question', args: { questions: [{ id: 'q1', question: '选哪个方案？', options: [{ label: '甲' }, { label: '乙' }] }] } }]))
      else sse(res, textReply('回答完成'))
      sseEnd(res)
      return
    }
    if (text.includes('等待权限测试')) {
      if (!toolMsgs.length) { sse(res, toolCalls([{ id: 'call_perm_pending', name: 'write_file', args: { path: outside('pending-file.txt'), content: '不应写入' } }])); sseEnd(res) }
      else setTimeout(() => { sse(res, textReply('权限流程结束')); sseEnd(res) }, 350)
      return
    }
    if (text.includes('等待电脑权限测试')) {
      if (!toolMsgs.length) sse(res, toolCalls([{ id: 'call_pc_pending', name: 'computer', args: { action: 'wait', ms: 1 } }]))
      else sse(res, textReply('电脑权限流程结束'))
      sseEnd(res)
      return
    }
    sse(res, textReply('连接正常'))
    sseEnd(res)
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const fakeLlmPort = fakeLlm.address().port
const llmBase = `http://127.0.0.1:${fakeLlmPort}/v1`

const { createApp } = await import('../server.mjs')
const { loadConfig, saveConfig } = await import('../runtime/config.mjs')
const { ROOT } = await import('../runtime/paths.mjs')
const { exportSecretsBackup, importSecretsBackup, ENV_NAME_RE, persistEnvVars } = await import('../runtime/secrets.mjs')

const cfg0 = loadConfig()
cfg0.workspaceDir = wsDir
cfg0.llm = {
  active: 'fake',
  providers: {
    fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' },
  },
  removed: [],
}
saveConfig(cfg0)

const app = createApp()
await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${app.server.address().port}`
const authHeaders = { authorization: `Bearer ${app.token}` }

const api = async (pathname, opts = {}) => {
  const headers = { ...authHeaders, ...(opts.headers || {}) }
  let body
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await rawFetch(base + pathname, { method: opts.method || 'GET', headers, body })
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data }
}
const getSession = async (sid) => (await rawFetch(`${base}/api/sessions/${sid}`, { headers: authHeaders })).json()
const waitFor = async (fn, timeoutMs = 8000) => {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时')
    await sleep(60)
  }
}
const startChat = async (sid, text, extraHeaders = {}) => {
  const res = await rawFetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json', ...extraHeaders }, body: JSON.stringify({ text }),
  })
  assert.equal(res.status, 200)
  return res
}
async function readEvents(res, onEvent) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      let ev = 'message'
      const dataLines = []
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) ev = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
      }
      let data = null
      const joined = dataLines.join('\n')
      if (joined) { try { data = JSON.parse(joined) } catch { data = joined } }
      const item = { ev, data }
      events.push(item)
      if (onEvent) await onEvent(item)
    }
  }
  return events
}

function makeBackup(pass, obj) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 }), iv)
  const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj), 'utf8')), cipher.final()])
  return JSON.stringify({ version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') })
}

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => res(port))
    })
  })
}
function waitChildExit(child, timeoutMs = 15000) {
  return new Promise((resolveExit, rejectExit) => {
    if (child.exitCode !== null) { resolveExit({ code: child.exitCode, signal: child.signalCode }); return }
    const timer = setTimeout(() => rejectExit(new Error('子进程未在预期时间内退出')), timeoutMs)
    child.once('exit', (code, signal) => { clearTimeout(timer); resolveExit({ code, signal }) })
  })
}
function spawnTyServer(extraEnv) {
  const env = { ...process.env, TY_OPEN_BROWSER: '0', TY_SECRETS_MEMORY_ONLY: '1', ...extraEnv }
  delete env.TY_SESSION_TOKEN
  if (extraEnv && extraEnv.TY_SESSION_TOKEN) env.TY_SESSION_TOKEN = extraEnv.TY_SESSION_TOKEN
  const child = spawn(process.execPath, [join(APP_ROOT, 'server.mjs')], { cwd: APP_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  child.stdout.on('data', (d) => { out += String(d) })
  child.stderr.on('data', (d) => { out += String(d) })
  return { child, output: () => out }
}
async function waitHealth(port, predicate = (h) => h && h.ok === true, timeoutMs = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await rawFetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(700) })
      if (res.ok) {
        const json = await res.json()
        if (predicate(json)) return json
      }
    } catch { /* 等待启动 */ }
    await sleep(120)
  }
  throw new Error(`等待端口 ${port} 健康检查超时`)
}

after(async () => {
  await app.close().catch(() => {})
  await new Promise((r) => fakeLlm.close(r))
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

test('health 只保留启动探测字段；/api/status 必须鉴权/校验 Origin 并返回前端所需字段', async () => {
  const t0 = Date.now()
  const hRes = await rawFetch(`${base}/api/health`)
  assert.equal(hRes.status, 200)
  const h = await hRes.json()
  assert.ok(Date.now() - t0 < 2000, 'health 不应阻塞在终端探测上')
  assert.deepEqual(Object.keys(h).sort(), ['busy', 'dataDirHash', 'ok', 'pid', 'sleepBlocked'])
  assert.equal(Number(h.pid), process.pid)
  assert.match(h.dataDirHash, /^[0-9a-f]{64}$/)
  for (const key of ['workspaceDir', 'recordsDir', 'outputsDir', 'domains', 'llm', 'terminal', 'secrets', 'dataDir']) {
    assert.equal(h[key], undefined, `health 不应返回 ${key}`)
  }
  assert.equal((await rawFetch(`${base}/api/status`)).status, 401, '/api/status 必须鉴权')
  const evil = await rawFetch(`${base}/api/status`, { headers: { ...authHeaders, origin: 'http://127.0.0.1:1' } })
  assert.equal(evil.status, 403, '/api/status 必须沿用 Origin 校验')
  const st = await api('/api/status')
  assert.equal(st.status, 200)
  assert.equal(st.data.workspaceDir, wsDir)
  assert.equal(st.data.recordsDir, join(wsDir, '记录'))
  assert.equal(st.data.outputsDir, join(wsDir, '输出'))
  assert.ok(Array.isArray(st.data.domains) && st.data.domains.length > 0)
  assert.ok(st.data.llm && typeof st.data.llm.hasKey === 'boolean')
  assert.equal(typeof st.data.llm.baseUrl, 'string')
  assert.ok(st.data.secrets && typeof st.data.secrets.decryptFailed === 'boolean')
  assert.equal(typeof st.data.sessions, 'number')
  assert.ok(st.data.terminal && typeof st.data.terminal === 'object')
})

test('PUT /api/config：非法工作区先返回 400，同请求的密钥/环境不轮换；保留变量名被规范化', async () => {
  const provider = (apiKey, apiKeyEnv) => ({
    name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1',
    models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKey, apiKeyEnv,
  })
  const good = await api('/api/config', { method: 'PUT', body: { workspaceDir: wsDir, llm: { active: 'fake', providers: { fake: provider('old-secret-1', 'TY_FAKE_API_KEY') }, removed: [] } } })
  assert.equal(good.status, 200)
  assert.equal(process.env.TY_FAKE_API_KEY, 'old-secret-1')

  const bad = await api('/api/config', { method: 'PUT', body: { workspaceDir: ROOT, llm: { active: 'fake', providers: { fake: provider('new-secret-2', 'TY_FAKE_API_KEY') }, removed: [] } } })
  assert.equal(bad.status, 400)
  assert.match(String(bad.data.error), /工作区/)
  assert.equal(process.env.TY_FAKE_API_KEY, 'old-secret-1', '校验失败不得覆盖旧密钥环境变量')
  const disk = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  assert.equal(disk.llm.providers.fake.apiKey, '')
  assert.equal(disk.llm.providers.fake.apiKeyEnv, 'TY_FAKE_API_KEY')

  const nodeOptionsBefore = process.env.NODE_OPTIONS
  const reserved = await api('/api/config', { method: 'PUT', body: { llm: { providers: { evil: { name: 'evil', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKey: 'evil-key', apiKeyEnv: 'NODE_OPTIONS' } } } } })
  assert.equal(reserved.status, 200)
  assert.equal(process.env.NODE_OPTIONS, nodeOptionsBefore, '保留变量不得被写入环境')
  const disk2 = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  assert.match(disk2.llm.providers.evil.apiKeyEnv, /^TY_EVIL(?:_\d+)?_API_KEY$/)
  assert.equal(process.env[disk2.llm.providers.evil.apiKeyEnv], 'evil-key')

  const rejectProvider = await api('/api/config', { method: 'PUT', body: { llm: { providers: { BadKey: { name: 'bad', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKey: 'must-not-persist', apiKeyEnv: 'TY_REJECTED_API_KEY' } } } } })
  assert.equal(rejectProvider.status, 200)
  assert.equal(process.env.TY_REJECTED_API_KEY, undefined, '被配置校验丢弃的 provider 不得写入密钥')
})

test('LLM 测试/模型接口：拒绝请求体 apiKeyEnv、仅用已保存密钥且 origin 必须一致', async () => {
  const put = await api('/api/config', { method: 'PUT', body: { llm: { providers: {
    fakesaved: { name: 'saved', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', apiKey: 'saved-secret-123', apiKeyEnv: 'TY_FAKE_SAVED_API_KEY' },
    httpsprov: { name: 'https', protocol: 'openai', baseUrl: 'https://example.invalid/v1', model: 'm', apiKey: 'https-secret', apiKeyEnv: 'TY_HTTPS_PROV_API_KEY' },
  } } } })
  assert.equal(put.status, 200)
  const putCfg = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  assert.ok(putCfg.llm.providers.fakesaved && putCfg.llm.providers.httpsprov, '测试用 provider 必须保存成功')
  llmHits.length = 0

  const rejectEnv = await api('/api/llm/test', { method: 'POST', body: { key: 'fakesaved', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', apiKeyEnv: 'TY_SESSION_TOKEN' } })
  assert.equal(rejectEnv.status, 400)
  assert.match(String(rejectEnv.data.error), /apiKeyEnv/)
  const rejectEnvModels = await api('/api/llm/models', { method: 'POST', body: { key: 'fakesaved', protocol: 'openai', baseUrl: llmBase, apiKeyEnv: 'DEEPSEEK_API_KEY' } })
  assert.equal(rejectEnvModels.status, 400)
  assert.equal(llmHits.length, 0, '被拒绝的请求不得发出任何上游请求')

  const missing = await api('/api/llm/test', { method: 'POST', body: { key: 'no-such-provider', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } })
  assert.equal(missing.status, 400)
  assert.match(String(missing.data.error), /API Key/)

  const okSaved = await api('/api/llm/test', { method: 'POST', body: { key: 'fakesaved', protocol: 'openai', baseUrl: llmBase, model: 'fake-1' } })
  assert.equal(okSaved.status, 200)
  assert.equal(llmHits.length, 1)
  assert.equal(llmHits[0].auth, 'Bearer saved-secret-123', '同 origin 已保存 provider 应复用保存的密钥')

  llmHits.length = 0
  const okPath = await api('/api/llm/test', { method: 'POST', body: { key: 'fakesaved', protocol: 'openai', baseUrl: `http://127.0.0.1:${fakeLlmPort}/v2`, model: 'fake-1' } })
  assert.equal(okPath.status, 200)
  assert.equal(llmHits[0].url, '/v2/chat/completions', '同 origin 仅路径变化允许复用已保存密钥')

  llmHits.length = 0
  const downgrade = await api('/api/llm/test', { method: 'POST', body: { key: 'httpsprov', protocol: 'openai', baseUrl: llmBase, model: 'm' } })
  assert.equal(downgrade.status, 400)
  assert.match(String(downgrade.data.error), /HTTPS|降级/)
  const hostChange = await api('/api/llm/test', { method: 'POST', body: { key: 'fakesaved', protocol: 'openai', baseUrl: `http://localhost:${fakeLlmPort}/v1`, model: 'm' } })
  assert.equal(hostChange.status, 400)
  assert.equal(llmHits.length, 0, 'origin 不一致时不得外发已保存密钥')

  const models = await api('/api/llm/models', { method: 'POST', body: { key: 'fakesaved', protocol: 'openai', baseUrl: llmBase } })
  assert.equal(models.status, 200)
  assert.deepEqual(models.data.models.map((m) => m.id), ['fake-1'])
})

test('密钥备份：导出至少 12 位且拒绝弱口令，损坏密钥文件导出抛错，导入拒绝保留变量并兼容旧短口令', async () => {
  assert.equal(ENV_NAME_RE.test('NODE_OPTIONS'), false)
  assert.equal(ENV_NAME_RE.test('PATH'), false)
  assert.equal(ENV_NAME_RE.test('TY_PWSH'), false)
  assert.equal(ENV_NAME_RE.test('TY_SESSION_TOKEN'), false)
  assert.equal(ENV_NAME_RE.test('TY_FAKE_API_KEY'), true)
  assert.equal(ENV_NAME_RE.test('DEEPSEEK_API_KEY'), true)

  await assert.rejects(() => exportSecretsBackup('short'), /至少 12 位/)
  await assert.rejects(() => exportSecretsBackup('123456789012'), /简单|弱口令/)
  await assert.rejects(() => exportSecretsBackup('aaaaaaaaaaaa'), /简单|弱口令/)

  const nodeOptionsBefore = process.env.NODE_OPTIONS
  await persistEnvVars({ NODE_OPTIONS: '--inspect', PATH: 'C:\\evil' })
  assert.equal(process.env.NODE_OPTIONS, nodeOptionsBefore, 'persistEnvVars 不得写入保留变量')

  const oldBackup = makeBackup('abcd', { TY_TEST_BACKUP_API_KEY: 'sk-old' })
  const oldImported = await importSecretsBackup('abcd', oldBackup)
  assert.equal(oldImported.count, 1, '旧备份的短口令导入必须保持兼容')
  assert.equal(process.env.TY_TEST_BACKUP_API_KEY, 'sk-old')
  delete process.env.TY_TEST_BACKUP_API_KEY

  const longPass = 'audit-v8-strong-passphrase'
  const badBackup = makeBackup(longPass, { NODE_OPTIONS: '--inspect=0', TY_TEST_BACKUP_API_KEY: 'sk-new' })
  await assert.rejects(() => importSecretsBackup(longPass, badBackup), /不允许|环境变量/)
  assert.equal(process.env.NODE_OPTIONS, nodeOptionsBefore)
  assert.equal(process.env.TY_TEST_BACKUP_API_KEY, undefined, '包含保留变量的备份必须整体拒绝，不能部分写入')

  const goodBackup = makeBackup(longPass, { TY_GOOD_API_KEY: 'sk-good', OPENAI_API_KEY: 'sk-openai' })
  const goodImported = await importSecretsBackup(longPass, goodBackup)
  assert.equal(goodImported.count, 2)
  assert.equal(process.env.TY_GOOD_API_KEY, 'sk-good')
  assert.equal(process.env.OPENAI_API_KEY, 'sk-openai')
  delete process.env.TY_GOOD_API_KEY
  delete process.env.OPENAI_API_KEY

  const secretsFile = join(dataDir, 'secrets.dat')
  writeFileSync(secretsFile, 'not-a-valid-dpapi-blob', 'utf8')
  await assert.rejects(() => exportSecretsBackup(longPass), /损坏|无法解密|取消导出/)
  assert.equal(readFileSync(secretsFile, 'utf8'), 'not-a-valid-dpapi-blob', '导出失败不得改动密钥文件')
  rmSync(secretsFile, { force: true })

  const emptyBackup = await exportSecretsBackup(longPass)
  assert.equal(JSON.parse(emptyBackup).version, 1, '密钥文件确实不存在时才允许空备份成功')
})

test('会话 liveTurn 实时暴露 pendingAsks / pendingPermissions，作答、超时或拒绝后消失', async () => {
  const s1 = (await api('/api/sessions', { method: 'POST', body: {} })).data
  const res1 = await startChat(s1.id, '等待回答测试')
  const done1 = res1.text()
  const live1 = await waitFor(async () => {
    const s = await getSession(s1.id)
    return s.liveTurn && s.liveTurn.pendingAsks && s.liveTurn.pendingAsks.length ? s : null
  })
  const ask = live1.liveTurn.pendingAsks[0]
  assert.equal(ask.callId, 'call_ask_pending')
  assert.ok(String(ask.questions[0].question).includes('选哪个方案'))
  assert.deepEqual(live1.liveTurn.pendingPermissions, [])
  const answered = await api(`/api/sessions/${s1.id}/answer`, { method: 'POST', body: { callId: ask.callId, answers: [{ id: ask.questions[0].id, selected: ['甲'] }] } })
  assert.equal(answered.status, 200)
  await done1
  const after1 = await waitFor(async () => { const s = await getSession(s1.id); return s.active === false ? s : null })
  assert.equal(after1.liveTurn, null)
  assert.equal((await api(`/api/sessions/${s1.id}/answer`, { method: 'POST', body: { callId: ask.callId, answers: [] } })).status, 404)

  const s2 = (await api('/api/sessions', { method: 'POST', body: {} })).data
  const res2 = await startChat(s2.id, '等待回答超时测试')
  const done2 = res2.text()
  let sawTimeoutAsk = false
  const t0 = Date.now()
  while (Date.now() - t0 < 5000) {
    const s = await getSession(s2.id)
    if (s.liveTurn && s.liveTurn.pendingAsks.some((p) => p.callId === 'call_ask_timeout')) { sawTimeoutAsk = true; break }
    await sleep(40)
  }
  assert.ok(sawTimeoutAsk, '超时前应能看到待回答问题')
  const text2 = await done2
  assert.ok(text2.includes('ask-timeout'))
  const after2 = await waitFor(async () => { const s = await getSession(s2.id); return s.active === false ? s : null })
  assert.equal(after2.liveTurn, null, '超时后待回答条目应消失')
  assert.ok((await getSession(s2.id)).messages.some((m) => m.role === 'tool' && String(m.content || '').includes('timedOut')), '超时后应按默认假设继续')

  const s3 = (await api('/api/sessions', { method: 'POST', body: {} })).data
  const res3 = await startChat(s3.id, '等待权限测试')
  const done3 = res3.text()
  const pendingFile = await waitFor(async () => {
    const s = await getSession(s3.id)
    const p = s.liveTurn && s.liveTurn.pendingPermissions && s.liveTurn.pendingPermissions.find((x) => x.requestId.startsWith('perm-'))
    return p ? { s, p } : null
  })
  assert.equal(pendingFile.p.tool, 'write_file')
  assert.ok(String(pendingFile.p.action).includes('写入'), '待处理权限应带可读动作说明')
  assert.equal(pendingFile.p.target, outside('pending-file.txt'))
  assert.ok(String(pendingFile.p.detail).includes('pending-file.txt'))
  assert.equal(pendingFile.p.workspaceDir, wsDir)
  assert.equal(pendingFile.p.kind, undefined)
  assert.deepEqual(pendingFile.s.liveTurn.pendingAsks, [])
  const denied = await api(`/api/sessions/${s3.id}/permission`, { method: 'POST', body: { requestId: pendingFile.p.requestId, allow: false, scope: 'once' } })
  assert.equal(denied.status, 200)
  await waitFor(async () => {
    const s = await getSession(s3.id)
    return s.active && s.liveTurn && !s.liveTurn.pendingPermissions.some((x) => x.requestId === pendingFile.p.requestId)
  }, 4000)
  await done3
  assert.ok(!existsSync(outside('pending-file.txt')), '拒绝后不得写入')
  const after3 = await waitFor(async () => { const s = await getSession(s3.id); return s.active === false ? s : null })
  assert.equal(after3.liveTurn, null)

  const s4 = (await api('/api/sessions', { method: 'POST', body: {} })).data
  const res4 = await startChat(s4.id, '等待电脑权限测试')
  const done4 = res4.text()
  const pendingPc = await waitFor(async () => {
    const s = await getSession(s4.id)
    const p = s.liveTurn && s.liveTurn.pendingPermissions && s.liveTurn.pendingPermissions.find((x) => x.kind === 'computer')
    return p ? { s, p } : null
  })
  assert.equal(pendingPc.p.tool, 'computer')
  assert.ok(String(pendingPc.p.action).includes('控制电脑'))
  assert.equal(String(pendingPc.p.target).length > 0, true)
  assert.ok(String(pendingPc.p.detail).includes('参数'))
  assert.equal(pendingPc.p.workspaceDir, wsDir)
  const denyPc = await api(`/api/sessions/${s4.id}/permission`, { method: 'POST', body: { requestId: pendingPc.p.requestId, allow: false, scope: 'once' } })
  assert.equal(denyPc.status, 200)
  const text4 = await done4
  assert.ok(text4.includes('电脑操控被拒绝'))
  const after4 = await waitFor(async () => { const s = await getSession(s4.id); return s.active === false ? s : null })
  assert.equal(after4.liveTurn, null, '权限处理后待处理条目应消失')
})

test('定时任务复用旧会话不继承文件/电脑授权，且不弹权限确认', async () => {
  const s = (await api('/api/sessions', { method: 'POST', body: {} })).data

  let filePerms = 0
  const eventsA = await readEvents(await startChat(s.id, '提权文件测试'), async ({ ev, data }) => {
    if (ev !== 'permission') return
    filePerms += 1
    assert.equal(data.tool, 'write_file')
    const r = await api(`/api/sessions/${s.id}/permission`, { method: 'POST', body: { requestId: data.requestId, allow: true, scope: 'session' } })
    assert.equal(r.status, 200)
  })
  assert.equal(filePerms, 1)
  assert.ok(eventsA.some((e) => e.ev === 'done'))
  assert.ok(existsSync(outside('session-file.txt')), '普通会话获得会话级文件授权后应能写入')

  let computerPerms = 0
  const eventsB = await readEvents(await startChat(s.id, '提权电脑测试'), async ({ ev, data }) => {
    if (ev !== 'permission') return
    computerPerms += 1
    assert.equal(data.kind, 'computer')
    const r = await api(`/api/sessions/${s.id}/permission`, { method: 'POST', body: { requestId: data.requestId, allow: true, scope: 'session' } })
    assert.equal(r.status, 200)
  })
  assert.equal(computerPerms, 1)
  assert.ok(eventsB.some((e) => e.ev === 'done'))

  const scheduledEvents = await readEvents(await startChat(s.id, '定时复用旧会话', { 'x-ty-scheduled': '1' }))
  assert.equal(scheduledEvents.some((e) => e.ev === 'permission'), false, '定时任务不得弹出/复用任何权限确认')
  const toolEnds = scheduledEvents.filter((e) => e.ev === 'tool' && e.data && e.data.phase === 'end')
  const fileEnd = toolEnds.find((e) => String(e.data.name).includes('write_file'))
  const pcEnd = toolEnds.find((e) => String(e.data.name).includes('computer'))
  assert.ok(fileEnd && String(fileEnd.data.result).includes('权限不足'), '定时任务不得继承会话级文件授权：' + JSON.stringify(toolEnds).slice(0, 800))
  assert.ok(pcEnd && String(pcEnd.data.result).includes('电脑操控被拒绝'), '定时任务不得继承会话级电脑授权：' + JSON.stringify(toolEnds).slice(0, 800))
  assert.ok(!existsSync(outside('scheduled-file.txt')), '定时任务越权写入不得落盘')
  assert.ok(JSON.stringify(scheduledEvents).includes('定时任务结束'))
})

test('直接启动第二实例不覆盖 .session-token；监听失败也不覆盖旧令牌', async () => {
  const dataFail = join(tmp, 'spawn-fail')
  const wsFail = join(tmp, 'ws-fail')
  mkdirSync(dataFail, { recursive: true })
  mkdirSync(wsFail, { recursive: true })
  writeFileSync(join(dataFail, '.session-token'), 'sentinel-token-must-survive', 'utf8')
  const occupy = createServer((req, res) => { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('occupied') })
  await new Promise((r) => occupy.listen(0, '127.0.0.1', r))
  const failServer = spawnTyServer({ TY_DATA_DIR: dataFail, TY_WORKSPACE_DIR: wsFail, TY_PORT: String(occupy.address().port) })
  try {
    const exited = await waitChildExit(failServer.child)
    assert.notEqual(exited.code, 0, '端口被占用时进程应退出失败：' + failServer.output())
    assert.equal(readFileSync(join(dataFail, '.session-token'), 'utf8'), 'sentinel-token-must-survive', '监听失败前不得写令牌')
  } finally {
    try { failServer.child.kill() } catch { /* 忽略 */ }
    await new Promise((r) => occupy.close(r))
  }

  const dataMain = join(tmp, 'spawn-main')
  const wsMain = join(tmp, 'ws-main')
  mkdirSync(dataMain, { recursive: true })
  mkdirSync(wsMain, { recursive: true })
  const port1 = await getFreePort()
  let port2 = await getFreePort()
  for (let i = 0; i < 5 && port2 === port1; i += 1) port2 = await getFreePort()
  assert.notEqual(port1, port2)
  const first = spawnTyServer({ TY_DATA_DIR: dataMain, TY_WORKSPACE_DIR: wsMain, TY_PORT: String(port1) })
  let second = null
  try {
    const h1 = await waitHealth(port1, (h) => h && h.ok === true && Number(h.pid) > 0)
    assert.equal(Number(h1.pid), first.child.pid)
    const token1 = readFileSync(join(dataMain, '.session-token'), 'utf8').trim()
    assert.ok(token1.length >= 32, '首实例成功监听后应落盘令牌')
    const lock1 = JSON.parse(readFileSync(join(dataMain, '.server.lock'), 'utf8'))
    assert.equal(Number(lock1.pid), first.child.pid)
    assert.equal(Number(lock1.port), port1)

    second = spawnTyServer({ TY_DATA_DIR: dataMain, TY_WORKSPACE_DIR: wsMain, TY_PORT: String(port2) })
    const exited2 = await waitChildExit(second.child)
    assert.equal(exited2.code, 0, '第二实例应复用旧实例并正常退出：' + second.output())
    assert.equal(readFileSync(join(dataMain, '.session-token'), 'utf8').trim(), token1, '第二实例不得覆盖运行中实例的令牌文件')
    const lock2 = JSON.parse(readFileSync(join(dataMain, '.server.lock'), 'utf8'))
    assert.equal(Number(lock2.pid), first.child.pid, '第二实例不得覆盖运行中实例的锁')
    const authenticated = await rawFetch(`http://127.0.0.1:${port1}/api/status`, { headers: { authorization: `Bearer ${token1}` }, signal: AbortSignal.timeout(5000) })
    assert.equal(authenticated.status, 200, '旧令牌必须仍可鉴权')
    let port2Serving = false
    try {
      const r = await rawFetch(`http://127.0.0.1:${port2}/api/health`, { signal: AbortSignal.timeout(500) })
      port2Serving = r.ok
    } catch { /* 没有监听 */ }
    assert.equal(port2Serving, false, '第二实例不得在其它端口另起服务')
  } finally {
    for (const s of [first, second]) {
      if (!s) continue
      try { s.child.kill() } catch { /* 忽略 */ }
      try { s.child.stdout?.destroy() } catch { /* 忽略 */ }
      try { s.child.stderr?.destroy() } catch { /* 忽略 */ }
    }
    await waitChildExit(first.child).catch(() => {})
  }
})

test('残留 .server.lock 的旧 PID 死亡时自动清理并正常启动（startMain 可访问 sleep）', async () => {
  const dataStale = join(tmp, 'stale-lock-data')
  const wsStale = join(tmp, 'stale-lock-ws')
  mkdirSync(dataStale, { recursive: true })
  mkdirSync(wsStale, { recursive: true })
  const port = await getFreePort()
  const dataDirHash = createHash('sha256').update(resolve(dataStale)).digest('hex')
  writeFileSync(join(dataStale, '.server.lock'), JSON.stringify({ pid: 999999, port: 0, nonce: 'stale-lock', dataDirHash, startedAt: Date.now() - 60000 }), 'utf8')
  const child = spawnTyServer({ TY_DATA_DIR: dataStale, TY_WORKSPACE_DIR: wsStale, TY_PORT: String(port) })
  try {
    const h = await waitHealth(port, (hj) => hj && hj.ok === true && hj.dataDirHash === dataDirHash, 15000).catch((e) => {
      throw new Error(`${e.message}；进程输出：${child.output()}`)
    })
    assert.equal(Number(h.pid), child.child.pid)
    const lock = JSON.parse(readFileSync(join(dataStale, '.server.lock'), 'utf8'))
    assert.equal(Number(lock.pid), child.child.pid, '应替换为当前实例的新锁')
    assert.equal(Number(lock.port), port)
  } finally {
    try { child.child.kill() } catch { /* 忽略 */ }
    await waitChildExit(child.child, 5000).catch(() => {})
  }
})

test('start.ps1：健康探测异常按占用处理并顺延端口，复用实例不覆盖令牌', async () => {
  const data4 = join(tmp, 'ps-data')
  const ws4 = join(tmp, 'ps-ws')
  mkdirSync(data4, { recursive: true })
  mkdirSync(ws4, { recursive: true })
  let dummy = null
  let p = 0
  for (let attempt = 0; attempt < 20 && !dummy; attempt += 1) {
    const cand = await getFreePort()
    if (cand >= 65535) continue
    const nextFree = await new Promise((res) => {
      const probe = createServer()
      probe.once('error', () => res(false))
      probe.listen(cand + 1, '127.0.0.1', () => probe.close(() => res(true)))
    })
    if (!nextFree) continue
    const srv = createServer((req, res) => { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('occupied-by-other') })
    const ok = await new Promise((res) => { srv.once('error', () => res(false)); srv.listen(cand, '127.0.0.1', () => res(true)) })
    if (ok) { dummy = srv; p = cand }
  }
  assert.ok(dummy && p > 0, '未找到可用的连续测试端口')
  writeFileSync(join(data4, 'config.json'), JSON.stringify({ workspaceDir: ws4, port: p }), 'utf8')
  const env4 = { ...process.env, TY_DATA_DIR: data4, TY_WORKSPACE_DIR: ws4, TY_SECRETS_MEMORY_ONLY: '1', TY_OPEN_BROWSER: '0' }
  delete env4.TY_SESSION_TOKEN
  delete env4.TY_PORT
  const spawnStart = () => {
    const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(APP_ROOT, 'start.ps1'), '-NoBrowser'], { cwd: APP_ROOT, env: env4, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => { out += String(d) })
    child.stderr.on('data', (d) => { out += String(d) })
    return { child, output: () => out }
  }
  const dataHash = createHash('sha256').update(resolve(data4)).digest('hex')
  const firstRun = spawnStart()
  const lockFile = join(data4, '.server.lock')
  let secondRun = null
  let nodePid = 0
  try {
    const lockDeadline = Date.now() + 25000
    let lock = null
    while (Date.now() < lockDeadline && !lock) {
      try { lock = JSON.parse(readFileSync(lockFile, 'utf8')) } catch { await sleep(150) }
    }
    assert.ok(lock && Number(lock.port) > 0 && Number(lock.pid) > 0, 'start.ps1 新启动应写入含端口与 pid 的 .server.lock')
    const actualPort = Number(lock.port)
    nodePid = Number(lock.pid)
    const h = await waitHealth(actualPort, (hj) => hj && hj.ok === true && hj.dataDirHash === dataHash, 25000)
    assert.equal(Number(h.pid), nodePid)
    assert.ok(actualPort > p && actualPort <= p + 19, `start.ps1 应按占用处理并顺延跳过端口 ${p}，实际端口 ${actualPort}`)
    const token1 = readFileSync(join(data4, '.session-token'), 'utf8').trim()
    assert.match(token1, /^[0-9a-f]{32}$/, 'start.ps1 新启动应把 TY_SESSION_TOKEN 落盘')
    let dummyStillThere = false
    try {
      const r = await rawFetch(`http://127.0.0.1:${p}/api/health`, { signal: AbortSignal.timeout(500) })
      dummyStillThere = r.status === 500
    } catch { /* 忽略了 */ }
    assert.equal(dummyStillThere, true, 'start.ps1 不应把健康探测返回 500 的端口当作空闲占用')

    secondRun = spawnStart()
    const secondExit = await waitChildExit(secondRun.child, 25000)
    assert.equal(secondExit.code, 0, 'start.ps1 第二实例应识别已运行实例并退出：' + secondRun.output())
    assert.equal(readFileSync(join(data4, '.session-token'), 'utf8').trim(), token1, '复用实例时不得改写令牌文件')
    const h2 = await waitHealth(actualPort, (hj) => hj && hj.ok === true, 5000)
    assert.equal(Number(h2.pid), nodePid, '复用后原实例应保持不变')
  } finally {
    if (existsSync(lockFile)) {
      try {
        const lockPid = Number(JSON.parse(readFileSync(lockFile, 'utf8')).pid)
        if (lockPid > 0 && lockPid !== process.pid) process.kill(lockPid)
      } catch { /* 忽略 */ }
    }
    if (nodePid > 0) { try { process.kill(nodePid) } catch { /* 忽略 */ } }
    for (const r of [firstRun, secondRun]) {
      if (!r) continue
      try { r.child.kill() } catch { /* 忽略 */ }
      try { r.child.stdout?.destroy() } catch { /* 忽略 */ }
      try { r.child.stderr?.destroy() } catch { /* 忽略 */ }
    }
    await waitChildExit(firstRun.child, 5000).catch(() => {})
    await new Promise((r) => dummy.close(r))
  }
})

test('DELETE /api/sessions 按 ids 多选批量删除，只删选中项，空 ids 拒绝', async () => {
  const a = await api('/api/sessions', { method: 'POST', body: { title: '多选删除 A' } })
  const b = await api('/api/sessions', { method: 'POST', body: { title: '多选删除 B' } })
  const c = await api('/api/sessions', { method: 'POST', body: { title: '多选保留 C' } })
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(c.status, 200)
  const before = await api('/api/sessions')
  const listBefore = before.data.sessions || []
  const idA = listBefore.find((s) => s.title === '多选删除 A')?.id
  const idB = listBefore.find((s) => s.title === '多选删除 B')?.id
  const idC = listBefore.find((s) => s.title === '多选保留 C')?.id
  assert.ok(idA && idB && idC, '应能通过列表按标题找到三个测试会话 id')

  const bad = await api('/api/sessions', { method: 'DELETE', body: {} })
  assert.equal(bad.status, 400, '不带 ids 的全局删除必须拒绝')

  const del = await api('/api/sessions', { method: 'DELETE', body: { ids: [idA, idB] } })
  assert.equal(del.status, 200, JSON.stringify(del.data))
  assert.equal(del.data.ok, true)
  assert.equal(del.data.deleted, 2)
  const after = await api('/api/sessions')
  const idsAfter = (after.data.sessions || []).map((s) => s.id)
  assert.ok(!idsAfter.includes(idA) && !idsAfter.includes(idB), '选中的 A、B 应被删除')
  assert.ok(idsAfter.includes(idC), '未选中的 C 必须保留')
})

import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (...p) => readFileSync(join(root, ...p), 'utf8')
const tmp = mkdtempSync(join(tmpdir(), 'ty-v2-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_ASK_TIMEOUT_MS = '500'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}
function toolCall(id, name, args) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
}
function textReply(text) {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
}

let timeoutToolResult = ''
let normalAskResult = ''
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys = String(msgs[0]?.content || '')
    let lastUser = ''
    let lastIdx = -1
    for (let i = 0; i < msgs.length; i += 1) {
      if (msgs[i]?.role === 'user') { lastUser = String(msgs[i].content || ''); lastIdx = i }
    }
    const toolMsgs = msgs.slice(lastIdx + 1).filter((m) => m?.role === 'tool')
    if (sys.includes('总控主助手')) {
      if (lastUser.includes('提问超时测试')) {
        if (!toolMsgs.length) return sse(res, toolCall('ask_timeout_1', 'ask_user_question', { questions: [{ id: 'q1', question: '请选择方案', options: [{ label: '甲' }] }] }))
        timeoutToolResult = String(toolMsgs[0].content || '')
        return sse(res, textReply('超时后继续完成'))
      }
      if (lastUser.includes('正常提问测试')) {
        if (!toolMsgs.length) return sse(res, toolCall('ask_ok_1', 'ask_user_question', { questions: [{ id: 'q1', question: '喜欢哪个？', options: [{ label: '甲' }, { label: '乙' }] }] }))
        normalAskResult = String(toolMsgs[0].content || '')
        return sse(res, textReply('正常回答已收到'))
      }
    }
    return sse(res, textReply('完成'))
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

function parseSseBlock(raw) {
  let event = 'message'
  const data = []
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trim())
  }
  if (!data.length) return null
  try { return { event, data: JSON.parse(data.join('\n')) } } catch { return null }
}

async function streamChat(sid, text, onEvent) {
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  })
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  const flush = async (raw) => {
    const ev = parseSseBlock(raw)
    if (!ev) return
    events.push(ev)
    if (onEvent) await onEvent(ev)
  }
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let pos
    while ((pos = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, pos)
      buf = buf.slice(pos + 2)
      await flush(raw)
    }
  }
  if (buf.trim()) await flush(buf)
  return events
}

test('P1-A 主窗口有右键编辑菜单（剪切/复制/粘贴/全选），快捷键同步处理', () => {
  const main = read('shell', 'main.mjs')
  assert.ok(main.includes("wc.on('context-menu'"), '主窗口应注册 context-menu')
  for (const role of ['cut', 'copy', 'paste', 'selectAll']) assert.ok(main.includes(`role: '${role}'`), `右键菜单应包含 ${role}`)
  assert.ok(main.includes('attachMainWindowEdits(win)'), '创建主窗口时应挂载编辑菜单与快捷键')
  assert.ok(!main.includes('mdHost.attachWindowEdits(win)'), '主窗口不再依赖编辑器模块挂载')
})

test('P1-B 工作区指向失效盘符时自动回退，服务可正常启动并能在界面改路径', () => {
  let dead = ''
  for (const letter of 'QRSTUVWXYZ') {
    if (!existsSync(`${letter}:\\`)) { dead = `${letter}:\\不存在盘`; break }
  }
  assert.ok(dead, '应能找到一个不存在的盘符用于测试')
  const home = join(tmp, 'home')
  const data = join(tmp, 'data-dead')
  mkdirSync(home, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ workspaceDir: dead }), 'utf8')
  const script = `
    await import('./test-lib/http-helpers.mjs')
    const { createApp } = await import('./server.mjs')
    const app = createApp()
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
    const base = 'http://127.0.0.1:' + app.server.address().port
    const health = await (await fetch(base + '/api/health')).json()
    const status = await (await fetch(base + '/api/status', { headers: { authorization: 'Bearer ' + app.token } })).json()
    const cfg = await (await fetch(base + '/api/config')).json()
    const badPut = await fetch(base + '/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceDir: ${JSON.stringify(dead)} }) })
    const badBody = await badPut.json()
    console.log(JSON.stringify({ health, status, cfg, badPutStatus: badPut.status, badBody }))
    await app.close()
  `
  const env = { ...process.env, TY_DATA_DIR: data, USERPROFILE: home, TY_SECRETS_MEMORY_ONLY: '1' }
  delete env.TY_WORKSPACE_DIR
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8', timeout: 15000 })
  assert.equal(r.status, 0, r.stderr || r.stdout)
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.equal(out.health.ok, true)
  assert.equal(out.health.workspaceDir, undefined, 'health 不再暴露工作区路径')
  assert.equal(out.status.workspaceDir, join(home, 'Documents', '全领域智能助手工作区'))
  assert.equal(out.cfg.resolved.workspaceFallback, true)
  assert.equal(out.cfg.resolved.requestedWorkspaceDir, dead)
  assert.ok(existsSync(join(out.status.workspaceDir, '记录')))
  assert.equal(out.badPutStatus, 400, '设置里填失效路径应被拒绝并提示，而不是保存坏路径')
  assert.ok(String(out.badBody.error || '').includes('工作区目录不可用'))
})

test('P1-C 提问卡超时自动继续：发出 ask-timeout、记录 timedOut、释放会话且可删除；正常作答不受影响', async () => {
  const s1 = await api('/api/sessions', { method: 'POST', body: {} })
  const sid1 = s1.data.id
  const events = await streamChat(sid1, '提问超时测试')
  assert.ok(events.some((e) => e.event === 'ask'), '应先弹出提问卡')
  const timeoutEv = events.find((e) => e.event === 'ask-timeout')
  assert.ok(timeoutEv, '超时后应发出 ask-timeout 事件')
  assert.ok(events.some((e) => e.event === 'done'), '超时后仍应完成本轮')
  assert.ok(events.some((e) => e.event === 'segment' && String(e.data.text || '').includes('超时后继续完成')))
  assert.ok(timeoutToolResult.includes('timedOut'), timeoutToolResult)
  assert.ok(timeoutToolResult.includes('等待用户回答超时'), timeoutToolResult)
  const ans = await api(`/api/sessions/${sid1}/answer`, { method: 'POST', body: { callId: timeoutEv.data.callId, answers: [] } })
  assert.equal(ans.status, 404)
  const health = await api('/api/health')
  assert.equal(health.data.busy, 0, '超时并完成一轮后不应再挂 busy')
  const del = await api('/api/sessions/' + sid1, { method: 'DELETE' })
  assert.equal(del.status, 200, '会话不应再因挂起提问而 409 删不掉')

  const s2 = await api('/api/sessions', { method: 'POST', body: {} })
  const sid2 = s2.data.id
  const events2 = await streamChat(sid2, '正常提问测试', async (ev) => {
    if (ev.event !== 'ask') return
    const r = await api(`/api/sessions/${sid2}/answer`, {
      method: 'POST',
      body: { callId: ev.data.callId, answers: [{ id: 'q1', selected: ['乙'], custom: '加说明' }] },
    })
    assert.equal(r.status, 200)
  })
  assert.ok(events2.some((e) => e.event === 'done'))
  assert.ok(!events2.some((e) => e.event === 'ask-timeout'))
  assert.ok(normalAskResult.includes('乙') && normalAskResult.includes('加说明'), normalAskResult)
  assert.ok(events2.some((e) => e.event === 'segment' && String(e.data.text || '').includes('正常回答已收到')))
})

test('P2-F 单次任务确定性失败立即停用需人工处理，瞬态失败按退避重试，成功后停用', async () => {
  const { createScheduler } = await import('../runtime/scheduler.mjs')
  let nowMs = Date.now() + 10000
  const file = join(tmp, 'sched-unit.json')
  let outcome = 'fatal'
  const s = createScheduler({
    file, now: () => nowMs, onceRetryMs: 60000,
    runTask: async () => {
      if (outcome === 'fatal') return { status: 'error', sessionId: '', error: '尚未配置模型' }
      if (outcome === 'retry') return { status: 'error', sessionId: '', error: 'HTTP 503 服务暂不可用' }
      return { status: 'success', sessionId: 'sess-1' }
    },
  })
  const fatalTask = s.add({ title: '单次确定性失败', prompt: 'x', schedule: { type: 'once', at: nowMs + 5000 } })
  nowMs += 6000
  await s._execute(fatalTask.id, { manual: false })
  let cur = s.get(fatalTask.id)
  assert.equal(cur.lastStatus, 'error')
  assert.equal(cur.enabled, false, '配置类确定性失败不应每 5 分钟无限重试')
  assert.equal(cur.nextRunAt, null)
  assert.equal(cur.needsAttention, true)
  assert.ok(cur.lastError.includes('已停止') || cur.lastError.includes('人工'))

  outcome = 'retry'
  const retryTask = s.add({ title: '单次瞬态失败重试', prompt: 'x', schedule: { type: 'once', at: nowMs + 5000 } })
  nowMs += 6000
  await s._execute(retryTask.id, { manual: false })
  cur = s.get(retryTask.id)
  assert.equal(cur.lastStatus, 'error')
  assert.equal(cur.enabled, true, '瞬态失败应保留启用等待退避重试')
  assert.equal(cur.nextRunAt, nowMs + 60000, '失败后应延后重试而不是立即重复触发')
  assert.equal(cur.retryCount, 1)
  outcome = 'success'
  nowMs += 61000
  await s._execute(retryTask.id, { manual: false })
  cur = s.get(retryTask.id)
  assert.equal(cur.lastStatus, 'success')
  assert.equal(cur.enabled, false, '成功后才停用单次任务')
  assert.equal(cur.nextRunAt, null)
  assert.equal(cur.sessionId, 'sess-1')
  s.stop()
})

test('P2-G/P2-H 卸载清理 OpenWith 注册表，版本号统一', () => {
  const shellPkg = JSON.parse(read('shell', 'package.json'))
  const rootPkg = JSON.parse(read('package.json'))
  assert.equal(shellPkg.version, rootPkg.version, '安装版外壳与根 package.json 版本号必须统一')
  const issPath = join(root, 'scripts', 'setup.iss')
  if (!existsSync(issPath)) return
  const iss = read('scripts', 'setup.iss')
  assert.ok(iss.includes('[Code]'))
  assert.ok(iss.includes('CurUninstallStepChanged'))
  assert.ok(iss.includes('RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER'))
  assert.ok(iss.includes("RegDeleteValue(HKEY_CURRENT_USER, 'Software\\Classes\\' + Ext + '\\OpenWithProgids', ProgId)"))
  assert.ok(iss.includes("RegDeleteValue(HKEY_CURRENT_USER, 'Software\\Classes\\' + Ext + '\\OpenWithList', ExeName)"))
  assert.ok(iss.includes("OpenWithProgId = 'Quanlingyu.ZhinengZhushou.Markdown'"))
  assert.ok(iss.includes("OpenWithExeName = '全领域智能助手.exe'"))
  for (const ext of ['.md', '.markdown', '.mdown', '.txt']) assert.ok(iss.includes(`RemoveOpenWithEntry('${ext}'`))

  const issVer = (iss.match(/#define MyAppVersion "([^"]+)"/) || [])[1]
  assert.equal(shellPkg.version, issVer)
  assert.equal(rootPkg.version, issVer)
})

test('P3 文案/环境变量/保存备份/端口/版本/token 口径已统一', async () => {
  const { buildSubFixed } = await import('../runtime/prompt.mjs')
  const { resolveDomain } = await import('../runtime/domains.mjs')
  const presetDirs = readdirSync(join(root, 'builtin', 'domains'), { withFileTypes: true }).filter((d) => d.isDirectory())
  for (const d of presetDirs) {
    const t = read('builtin', 'domains', d.name, 'preset.md')
    assert.ok(!t.includes('本会话 .tmp'), `${d.name} 预设不应再写本会话 .tmp`)
    assert.ok(!t.includes('## 工具与执行规则'), `${d.name} 预设不应重复共享工具规则`)
    const merged = buildSubFixed(resolveDomain(d.name))
    assert.ok(merged.includes('本轮独立 .tmp 目录'), `${d.name} 合并提示词应写本轮独立 .tmp 目录`)
    assert.ok(merged.includes('步骤不设上限'), `${d.name} 合并提示词统一为步骤不设上限`)
  }
  const secrets = read('runtime', 'secrets.mjs')
  assert.ok(!secrets.includes('QH_SECRETS_FILE'))
  assert.ok(secrets.includes('TY_SECRETS_FILE'))
  const md = read('shell', 'mdstudio-window.mjs')
  assert.ok(!md.includes('.bak'), '保存不应旁挂 .bak')
  assert.ok(!md.includes('copyFileSync'))
  const start = read('start.ps1')
  assert.ok(!start.includes('8790'), 'start.ps1 默认端口不应硬编码')
  assert.ok(start.includes('runtime\\defaults.json'))
  assert.equal(JSON.parse(read('runtime', 'defaults.json')).port, 8790)

  // shell 与桌面 app 副本保持一致
  for (const f of ['main.mjs', 'mdstudio-window.mjs', 'package.json', 'preload.cjs', 'registry-openwith.mjs']) {
    assert.equal(read('desktop', 'resources', 'app', f), read('shell', f), `desktop/resources/app/${f} 应与 shell/${f} 一致`)
  }

  const { estimateInputTokens } = await import('../runtime/llm.mjs')
  const { estimateContextTokens, estimateTextTokens } = await import('../runtime/context.mjs')
  const { DEFAULT_CONFIG } = await import('../runtime/config.mjs')
  const { DEFAULT_PORT } = await import('../runtime/paths.mjs')
  assert.equal(DEFAULT_CONFIG.port, 8790)
  assert.equal(DEFAULT_PORT, 8790)
  const messages = [
    { role: 'system', content: '系统规则' },
    { role: 'user', content: '你好，中文测试' },
    { role: 'assistant', content: '' },
    { role: 'tool', content: '工具结果' },
  ]
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  const a = estimateInputTokens(messages, ['系统规则'], tools)
  const b = estimateContextTokens({ system: '系统规则', messages, tools })
  assert.equal(a, b, 'llm 输出上限估算与 context 压缩估算应使用同一口径')
  const msgImg = { role: 'user', content: '看图', images: ['data:image/png;base64,' + 'A'.repeat(5000)] }
  assert.equal(estimateInputTokens([msgImg], [], []), estimateContextTokens({ messages: [msgImg] }))
  assert.equal(estimateTextTokens('中文') , 2)
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

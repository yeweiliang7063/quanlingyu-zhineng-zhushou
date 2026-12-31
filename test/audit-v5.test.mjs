import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'

import { rawFetch } from '../test-lib/http-helpers.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v5-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const { automationHardBlockReason } = await import('../runtime/tools.mjs')
const { ROOT: APP_ROOT } = await import('../runtime/paths.mjs')
const { safeChildEnv } = await import('../runtime/env.mjs')
const { buildResponsesBody } = await import('../runtime/llm.mjs')
const { runSubAgent } = await import('../runtime/subagent.mjs')
const { listDomains } = await import('../runtime/domains.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
const sseEnd = (res) => { res.write('data: [DONE]\n\n'); res.end() }
const textReply = (text) => ({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })
const toolDelta = (calls) => ({ choices: [{ delta: { tool_calls: calls.map((c, i) => ({ index: i, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] })

test('P1-1 自动化硬底线：四类正常命令不误伤，内联代码/点源/冒号编码全部拦截', () => {
  const allow = [
    'Set-Content .\\config.json "{}"',
    'Copy-Item .\\input\\*.csv .\\backup\\',
    'Set-Content $env:TEMP\\note.txt "x"',
    'Remove-Item .\\build\\*',
    'Set-Content .\\web\\index.html "x"',
    'Copy-Item .\\scripts\\build.ps1 .\\backup\\',
    'Remove-Item .\\runtime\\policy.json',
    'Set-Content .\\src\\server.mjs "x"',
  ]
  for (const cmd of allow) assert.equal(automationHardBlockReason(cmd, wsDir), '', `正常命令不应误伤：${cmd}`)
  const block = [
    `node -e "require('fs').writeFileSync('${join(APP_ROOT, 'package.json')}','{}')"`,
    `python -c "import shutil; shutil.rmtree('${join(APP_ROOT, 'runtime')}')"`,
    '. .\\x.ps1',
    '. "./x.ps1"',
    'pwsh -enc:RwBlAHQA',
    'powershell -Command x -enc:AAAA',
    `Set-Content '${join(APP_ROOT, 'package.json')}' '{}'`,
    `Remove-Item -Recurse -Force '${join(APP_ROOT, 'runtime')}'`,
  ]
  for (const cmd of block) assert.ok(automationHardBlockReason(cmd, wsDir), `应硬拦截：${cmd}`)
})

test('P2-3 子进程环境默认继承合法变量，仅剔除密钥与 TY_/QH_ 私有变量', () => {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'JAVA_HOME', 'AUDIT5_API_KEY', 'TY_DATA_DIR', 'QH_SECRET_TOKEN']
  const backup = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  process.env.HTTP_PROXY = 'http://127.0.0.1:7890'
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890'
  process.env.JAVA_HOME = 'C:\\Java\\jdk'
  process.env.AUDIT5_API_KEY = 'sk-secret'
  process.env.TY_DATA_DIR = dataDir
  process.env.QH_SECRET_TOKEN = 'tok'
  try {
    const env = safeChildEnv()
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890')
    assert.equal(env.JAVA_HOME, 'C:\\Java\\jdk')
    assert.equal(env.AUDIT5_API_KEY, undefined)
    assert.equal(env.TY_DATA_DIR, undefined)
    assert.equal(env.QH_SECRET_TOKEN, undefined)
    assert.ok(env.PATH || env.Path)
  } finally {
    for (const k of keys) {
      if (backup[k] === undefined) delete process.env[k]
      else process.env[k] = backup[k]
    }
  }
})

test('P3 静态回归：Responses 并行工具图片在批末统一补一条 user 消息、start.ps1 尾斜杠归一化、README 精简', () => {
  const img1 = 'data:image/png;base64,QUFBQQ=='
  const img2 = 'data:image/png;base64,QkJCQg=='
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '并行截图' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'call_1', type: 'function', function: { name: 'computer', arguments: '{}' } },
      { id: 'call_2', type: 'function', function: { name: 'computer', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'call_1', name: 'computer', content: '截图1', images: [img1] },
    { role: 'tool', tool_call_id: 'call_2', name: 'computer', content: '截图2', images: [img2] },
  ]
  const body = buildResponsesBody({ profile: { model: 'm', baseUrl: 'https://example.test/v1' }, messages, tools: [], maxTokens: 100, systemParts: ['sys'] })
  const i1 = body.input.findIndex((x) => x.type === 'function_call_output' && x.call_id === 'call_1')
  const i2 = body.input.findIndex((x) => x.type === 'function_call_output' && x.call_id === 'call_2')
  assert.ok(i1 >= 0 && i2 === i1 + 1, '并行 function_call_output 应连续成组')
  const imgMsg = body.input[i2 + 1]
  assert.ok(imgMsg && imgMsg.role === 'user' && Array.isArray(imgMsg.content))
  assert.deepEqual(imgMsg.content.filter((p) => p.type === 'input_image').map((p) => p.image_url), [img1, img2], '批组结束后统一补一条 user 图片消息')

  const startPs = readFileSync(join(APP_ROOT, 'start.ps1'), 'utf8')
  assert.ok(startPs.includes("TrimEnd('\\', '/')") && startPs.includes("-match '^[A-Za-z]:$'"), 'start.ps1 应归一化尾斜杠并保留盘根')
  const readme = readFileSync(join(APP_ROOT, 'README.md'), 'utf8')
  const testLine = readme.split('\n').find((l) => l.trim().startsWith('.\\runtime\\node\\node.exe --test'))
  assert.ok(testLine && testLine.length < 220, 'README 测试说明应精简')
  const appJs = readFileSync(join(APP_ROOT, 'web', 'app.js'), 'utf8')
  assert.ok(appJs.includes("event === 'reset'") && appJs.includes('live.seg.el.remove()'), '前端应处理 reset 事件撤回半截正文')
  const serverJs = readFileSync(join(APP_ROOT, 'server.mjs'), 'utf8')
  assert.ok(serverJs.includes("event === 'reset'"), '服务端 live 现场应处理 reset 清空半截文本')
  const subSrc = readFileSync(join(APP_ROOT, 'runtime', 'subagent.mjs'), 'utf8')
  assert.ok(subSrc.includes('plainTextRounds = 0') && subSrc.includes('contextRetried'), '子助手应清零纯文本计数并熔断上下文超限重试')
})

let fakeLlm = null
let app = null
after(async () => {
  if (fakeLlm) await new Promise((r) => fakeLlm.close(r))
  if (app) await app.close().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
})

test('P1-3/P1-2/P2-1：干净 EOF 重试与半截内容撤回、上下文超限熔断、纯文本计数清零、finish_automation 并行与正文总结', async () => {
  let eofHits = 0
  let contextHits = 0
  let subContextHits = 0
  let cycleCalls = 0
  fakeLlm = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const allUser = msgs.filter((m) => m && m.role === 'user').map((m) => String(m.content || '')).join('\n')
      if (allUser.includes('子任务上下文标记')) {
        subContextHits += 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'maximum context length exceeded' } }))
        return
      }
      if (allUser.includes('上下文熔断标记')) {
        contextHits += 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'maximum context length exceeded' } }))
        return
      }
      if (allUser.includes('EOF重试标记')) {
        eofHits += 1
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (eofHits === 1) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '半截废文' }, finish_reason: null }] }) + '\n\n')
          res.end()
          return
        }
        sse(res, toolDelta([{ id: 'eof_finish', name: 'finish_automation', args: { summary: '最终完整答案' } }]))
        sseEnd(res)
        return
      }
      if (allUser.includes('纯文本计数标记')) {
        cycleCalls += 1
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (cycleCalls <= 9 && cycleCalls % 2 === 1) {
          sse(res, textReply(`阶段汇报第${cycleCalls}号`))
        } else if (cycleCalls <= 9) {
          const n = cycleCalls / 2
          sse(res, toolDelta([{ id: 'cyc_' + n, name: 'write_file', args: { path: join(wsDir, `cycle-${n}.txt`), content: 'ok' + n } }]))
        } else if (cycleCalls === 10) {
          sse(res, toolDelta([
            { id: 'finish_first', name: 'finish_automation', args: { summary: '全部步骤完成：循环测试通过，cycle-final.txt 已写入' } },
            { id: 'write_after_finish', name: 'write_file', args: { path: join(wsDir, 'cycle-final.txt'), content: '最终交付' } },
          ]))
        } else {
          sse(res, textReply('不应继续请求'))
        }
        sseEnd(res)
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      sse(res, textReply('普通回复'))
      sseEnd(res)
    })
  })
  await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
  const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`
  const { loadConfig, saveConfig } = await import('../runtime/config.mjs')
  const cfg = loadConfig()
  cfg.workspaceDir = wsDir
  cfg.llm = { active: 'fake', providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' } }, removed: [] }
  saveConfig(cfg)

  const { createApp } = await import('../server.mjs')
  app = createApp()
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${app.server.address().port}`

  const runAuto = async (title) => {
    const created = await (await fetch(base + '/api/automations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, plan: title + ' 计划步骤', rules: '只操作测试目录', acceptance: '完成测试' }),
    })).json()
    const s = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '[自动化] ' + title }) })).json()
    const res = await rawFetch(`${base}/api/sessions/${s.id}/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` },
      body: JSON.stringify({ automationId: created.automation.id, acceptAutomationRisk: true }),
    })
    return { sid: s.id, stream: await res.text() }
  }

  const eofRun = await runAuto('EOF重试标记')
  assert.equal(eofHits, 2, '干净 EOF 半截流应自动重试一次')
  assert.ok(eofRun.stream.includes('半截废文') && eofRun.stream.includes('event: reset'), '重试前应发送 reset 事件撤回半截内容')
  assert.ok(eofRun.stream.indexOf('event: reset') > eofRun.stream.indexOf('半截废文'), 'reset 应在半截 delta 之后')
  assert.ok(eofRun.stream.includes('最终完整答案'), eofRun.stream.slice(-1000))
  await sleep(120)
  const eofSess = await (await fetch(`${base}/api/sessions/${eofRun.sid}`)).json()
  const eofAssistant = eofSess.messages.filter((m) => m.role === 'assistant').map((m) => String(m.content || '')).join('\n')
  assert.ok(!eofAssistant.includes('半截废文'), '落盘正文不得混入半截废文：' + eofAssistant)
  assert.ok(eofAssistant.includes('最终完整答案'))

  const ctxRun = await runAuto('上下文熔断标记')
  assert.ok(contextHits >= 1 && contextHits <= 3, '上下文超限重试必须熔断，实测请求次数：' + contextHits)
  assert.ok(ctxRun.stream.includes('event: error') && ctxRun.stream.includes('终止并告警'), ctxRun.stream.slice(-1200))

  const subRun = runSubAgent({
    domain: listDomains()[0], title: '子任务上下文标记', task: '测试上下文超限不无限重试', callId: 'c1', sessionId: 's-sub',
    profile: { provider: 'fake', name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', contextWindow: 100000, maxTokens: 8000, apiKey: 'x' },
    inherited: false, signal: new AbortController().signal, workspaceDir: wsDir, permissionOptions: { automation: true }, automation: true, contextCfg: { autoCompact: false },
  })
  let subFinal = null
  const subIter = subRun[Symbol.asyncIterator]()
  for (let step = await subIter.next(); ; step = await subIter.next()) {
    if (step.done) { subFinal = step.value; break }
  }
  assert.ok(subContextHits >= 1 && subContextHits <= 2, '子助手上下文超限也应熔断：' + subContextHits)
  assert.ok(subFinal && String(subFinal.report || '').includes('上下文超限'), '子助手应终止并回报上下文超限：' + String(subFinal && subFinal.report).slice(0, 300))

  const cycRun = await runAuto('纯文本计数标记')
  assert.equal(cycleCalls, 10, '4 轮纯文本+工具交替后不应被误判完成（实际模型调用次数：' + cycleCalls + '）')
  assert.ok(cycRun.stream.includes('全部步骤完成：循环测试通过'), 'finish_automation 的 summary 应作为正文 segment 进入主聊天区')
  assert.ok(!cycRun.stream.includes('视为已完成任务并结束本轮'), '执行过工具后纯文本计数应清零，不得误判自动化完成')
  assert.ok(existsSync(join(wsDir, 'cycle-1.txt')) && existsSync(join(wsDir, 'cycle-4.txt')), '交替阶段的工具应全部执行')
  assert.ok(existsSync(join(wsDir, 'cycle-final.txt')), 'finish_automation 排在前面的同轮后续工具也必须执行')
  assert.equal(readFileSync(join(wsDir, 'cycle-final.txt'), 'utf8'), '最终交付')
  await sleep(150)
  const cycSess = await (await fetch(`${base}/api/sessions/${cycRun.sid}`)).json()
  assert.ok(cycSess.messages.some((m) => m.role === 'assistant' && String(m.content || '').includes('全部步骤完成：循环测试通过')), '完成总结应作为助手正文落盘')
  assert.equal(cycRun.stream.includes('event: segment'), true)

  const redirect = await fetch(`${base}//evil.example/path?token=${encodeURIComponent(app.token)}`, { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  const loc = redirect.headers.get('location') || ''
  assert.ok(loc.startsWith('/') && !loc.startsWith('//') && !loc.includes('evil.example'), '首页 302 不得开放重定向到 // 外部地址：' + loc)
})

test('P2-2 陈旧 .server.lock 的 PID 被无关存活进程占用且健康校验不匹配时，新服务覆盖锁并正常启动', async () => {
  const lockData = join(tmp, 'lock-data')
  mkdirSync(lockData, { recursive: true })
  const staleHealth = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, pid: process.pid, dataDirHash: 'other-data-dir-hash' }))
  })
  await new Promise((r) => staleHealth.listen(0, '127.0.0.1', r))
  const stalePort = staleHealth.address().port
  const probe = createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const targetPort = probe.address().port
  await new Promise((r) => probe.close(r))
  const dataDirHash = createHash('sha256').update(resolve(lockData)).digest('hex')
  writeFileSync(join(lockData, '.server.lock'), JSON.stringify({ pid: process.pid, port: stalePort, dataDirHash, startedAt: Date.now() }), 'utf8')
  const child = spawn(process.execPath, [join(process.cwd(), 'server.mjs')], {
    cwd: process.cwd(),
    env: { ...process.env, TY_DATA_DIR: lockData, TY_PORT: String(targetPort), TY_OPEN_BROWSER: '0', TY_SECRETS_MEMORY_ONLY: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => { out += String(d) })
  child.stderr.on('data', (d) => { out += String(d) })
  try {
    let health = null
    for (let i = 0; i < 80; i += 1) {
      if (child.exitCode !== null) break
      try {
        const r = await fetch(`http://127.0.0.1:${targetPort}/api/health`, { signal: AbortSignal.timeout(500) })
        if (r.ok) { health = await r.json(); break }
      } catch { /* 等待启动 */ }
      await sleep(100)
    }
    assert.ok(health && health.ok === true, '陈旧锁不应导致新服务自杀退出：' + out.slice(-800))
    assert.equal(Number(health.pid), child.pid, '启动的应为新服务进程')
    const lock = JSON.parse(readFileSync(join(lockData, '.server.lock'), 'utf8'))
    assert.equal(Number(lock.pid), child.pid, '锁文件应被新服务覆盖')
  } finally {
    child.kill()
    await new Promise((r) => { child.once('exit', r); setTimeout(r, 1500) })
    await new Promise((r) => staleHealth.close(r))
  }
})

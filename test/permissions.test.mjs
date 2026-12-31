import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
const tmp = mkdtempSync(join(tmpdir(), 'ty-perm-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
const outDir = join(tmp, 'outside')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
const { createFileTools } = await import('../runtime/tools.mjs')
const { normalizeConfig, permissionModeOf } = await import('../runtime/config.mjs')

const outsideOnce = join(outDir, 'once.txt')
const outsideDeny = join(outDir, 'deny.txt')
const outsideS1 = join(outDir, 'session1.txt')
const outsideS2 = join(outDir, 'session2.txt')
const outsideFull = join(outDir, 'full.txt')
const outsideSub = join(outDir, 'sub.txt')
mkdirSync(outDir, { recursive: true })
let appChildPid = 0

function waitChildExit(pid, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const start = Date.now()
    const tick = () => {
      try { process.kill(pid, 0) } catch { resolve(true); return }
      if (Date.now() - start >= timeoutMs) { resolve(false); return }
      setTimeout(tick, 100)
    }
    tick()
  })
}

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

const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys = msgs[0] && typeof msgs[0].content === 'string' ? msgs[0].content : ''
    const { text, toolMsgs } = lastUserAndTools(msgs)
    if (sys.includes('总控主助手')) {
      if (text.includes('子助手权限测试')) {
        if (!toolMsgs.length) sse(res, toolCall('call_sub', 'dispatch_task', { domain: '通用办公', title: '子助手越权写入', task: `把结论写入 ${outsideSub}`, approvedExecution: true }))
        else sse(res, textReply('汇总完成'))
        return
      }
      if (text.includes('会话提权测试')) {
        if (toolMsgs.length === 0) sse(res, toolCall('call_s1', 'write_file', { path: outsideS1, content: '会话一' }))
        else if (toolMsgs.length === 1) sse(res, toolCall('call_s2', 'write_file', { path: outsideS2, content: '会话二' }))
        else sse(res, textReply('会话提权完成'))
        return
      }
      if (text.includes('拒绝提权测试')) {
        if (toolMsgs.length === 0) sse(res, toolCall('call_deny', 'write_file', { path: outsideDeny, content: '不应写入' }))
        else sse(res, textReply('已改用工作区内方案'))
        return
      }
      if (text.includes('全部权限测试')) {
        if (toolMsgs.length === 0) sse(res, toolCall('call_full', 'write_file', { path: outsideFull, content: '全部权限写入' }))
        else sse(res, textReply('全部权限完成'))
        return
      }
      if (toolMsgs.length === 0) sse(res, toolCall('call_once', 'write_file', { path: outsideOnce, content: '单次提权写入' }))
      else sse(res, textReply('已写入完成'))
      return
    }
    if (sys.includes('子领域专员预设')) {
      if (toolMsgs.length === 0) sse(res, toolCall('call_sub_w', 'write_file', { path: outsideSub, content: '子助手写入' }))
      else sse(res, textReply('已写入完成'))
      return
    }
    sse(res, textReply('未知请求'))
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`

mkdirSync(dataDir, { recursive: true })
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  workspaceDir: wsDir,
  port: 8790,
  llm: {
    active: 'fake',
    providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' } },
    removed: [],
  },
  subModels: {},
}), 'utf8')

const { createApp } = await import('../server.mjs')
const app = createApp()
await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${app.server.address().port}`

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

function sseStream(res) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let idx = 0
  let ended = false
  const events = []
  const parse = () => {
    let pos
    while ((pos = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, pos)
      buf = buf.slice(pos + 2)
      const ev = parseSseBlock(raw)
      if (ev) events.push(ev)
    }
  }
  async function next(pred, timeoutMs = 15000) {
    const start = Date.now()
    for (;;) {
      while (idx < events.length) {
        const ev = events[idx]
        idx += 1
        if (!pred || pred(ev)) return ev
      }
      if (ended) return null
      if (Date.now() - start > timeoutMs) throw new Error('等待 SSE 事件超时')
      const { value, done } = await reader.read()
      if (done) { ended = true; buf += dec.decode(); parse(); continue }
      buf += dec.decode(value, { stream: true })
      parse()
    }
  }
  return { events, next }
}

async function newSession() {
  return await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
}

async function startChat(sid, text) {
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  })
  assert.equal(res.status, 200)
  return sseStream(res)
}

async function answerPermission(sid, requestId, allow, scope = 'once') {
  const r = await fetch(`${base}/api/sessions/${sid}/permission`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, allow, scope }),
  })
  assert.equal(r.status, 200)
}

test('工具层权限守卫：默认拒绝，回调同意后放行，全部权限不弹窗', async () => {
  const ws = resolvePath(wsDir)
  const calls = []
  const computerCalls = []
  const tools = createFileTools(ws, {
    requestPermission: async (info) => { calls.push(info); return true },
    requestComputer: async (info) => { computerCalls.push(info); return true },
  })
  writeFileSync(join(outDir, 'src.txt'), '外部内容', 'utf8')

  const w = await tools.call('write_file', { path: outsideOnce, content: '外部写入' })
  assert.ok(w.startsWith('已写入'))
  assert.equal(readFileSync(outsideOnce, 'utf8'), '外部写入')
  const r = await tools.call('read_file', { path: join(outDir, 'src.txt') })
  assert.ok(r.includes('外部内容'))
  const l = await tools.call('list_files', { path: outDir })
  assert.ok(l.includes('once.txt'))
  const sh = await tools.call('run_powershell', { command: 'Get-Location', cwd: outDir })
  assert.ok(sh.includes('成功：是'))
  const appRes = await tools.call('computer', { action: 'app', target: process.execPath, args: ['-e', 'process.exit(0)'], cwd: outDir })
  assert.ok(appRes.includes('已启动'))
  appChildPid = Number(appRes.match(/PID\s+(\d+)/)?.[1] || 0)
  assert.equal(calls.length, 6)
  assert.equal(computerCalls.length, 1)
  assert.equal(computerCalls[0].tool, 'computer')
  assert.ok(computerCalls[0].action.includes('控制电脑'))
  assert.deepEqual(calls.map((c) => c.tool), ['write_file', 'read_file', 'list_files', 'run_powershell', 'computer', 'computer'])
  for (const c of calls) assert.equal(c.workspaceDir, ws)
  assert.ok(calls.every((c) => c.target && c.action && c.detail))

  const deniedFile = join(outDir, 'denied.txt')
  const denied = createFileTools(ws, { requestPermission: async () => false })
  const d = await denied.call('write_file', { path: deniedFile, content: 'x' })
  assert.ok(d.includes('权限不足'))
  assert.ok(!existsSync(deniedFile))
  const noCb = await createFileTools(ws).call('write_file', { path: deniedFile, content: 'x' })
  assert.ok(noCb.includes('权限不足'))

  const fullCalls = []
  const full = createFileTools(ws, { full: true, requestPermission: async () => { fullCalls.push(1); return false } })
  const f = await full.call('write_file', { path: join(outDir, 'full-tool.txt'), content: 'ok' })
  assert.ok(f.startsWith('已写入'))
  assert.equal(fullCalls.length, 0)
  assert.equal(readFileSync(join(outDir, 'full-tool.txt'), 'utf8'), 'ok')

  assert.equal(permissionModeOf(normalizeConfig({})), 'workspace')
  assert.equal(permissionModeOf(normalizeConfig({ permissions: { mode: 'full' } })), 'full')
  assert.equal(permissionModeOf(normalizeConfig({ permissions: { mode: 'bad' } })), 'workspace')
})

test('执行中权限不足弹窗申请提权：单次允许、拒绝、本会话全部允许、全部权限、子助手', async () => {
  const cfg0 = await (await fetch(`${base}/api/config`)).json()
  assert.equal(cfg0.permissions.mode, 'workspace')
  assert.equal(cfg0.resolved.permissionMode, 'workspace')

  // 单次允许
  const s1 = await newSession()
  const st1 = await startChat(s1.id, '单次提权测试')
  const p1 = await st1.next((e) => e.event === 'permission')
  assert.ok(p1, '应收到提权申请事件：' + JSON.stringify(st1.events))
  assert.equal(p1.data.tool, 'write_file')
  assert.equal(p1.data.target, outsideOnce)
  assert.ok(p1.data.detail.includes(outsideOnce))
  assert.ok(p1.data.workspaceDir)
  await answerPermission(s1.id, p1.data.requestId, true, 'once')
  const close1 = await st1.next((e) => e.event === 'close')
  assert.ok(close1)
  assert.equal(readFileSync(outsideOnce, 'utf8'), '单次提权写入')
  assert.equal(st1.events.filter((e) => e.event === 'permission').length, 1)
  assert.ok(st1.events.some((e) => e.event === 'segment' && e.data.text.includes('已写入完成')))

  // 拒绝
  const s2 = await newSession()
  const st2 = await startChat(s2.id, '拒绝提权测试')
  const p2 = await st2.next((e) => e.event === 'permission')
  assert.ok(p2)
  assert.equal(p2.data.target, outsideDeny)
  await answerPermission(s2.id, p2.data.requestId, false, 'once')
  await st2.next((e) => e.event === 'close')
  assert.ok(!existsSync(outsideDeny))
  const saved2 = await (await fetch(`${base}/api/sessions/${s2.id}`)).json()
  const failedTool = saved2.messages.find((m) => m.role === 'tool' && m.name === 'write_file')
  assert.ok(failedTool.content.includes('权限不足'))
  assert.ok(failedTool.content.includes('拒绝'))
  assert.ok(st2.events.some((e) => e.event === 'segment' && e.data.text.includes('已改用工作区内方案')))

  // 本会话全部允许：第二次越权不再弹窗
  const s3 = await newSession()
  const st3 = await startChat(s3.id, '会话提权测试')
  const p3 = await st3.next((e) => e.event === 'permission')
  assert.ok(p3)
  assert.equal(p3.data.target, outsideS1)
  await answerPermission(s3.id, p3.data.requestId, true, 'session')
  await st3.next((e) => e.event === 'close')
  assert.equal(st3.events.filter((e) => e.event === 'permission').length, 1, '本会话提权后不应再次弹窗')
  assert.equal(readFileSync(outsideS1, 'utf8'), '会话一')
  assert.equal(readFileSync(outsideS2, 'utf8'), '会话二')

  // 设置改为全部权限：直接写入不弹窗
  const savedFull = await (await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissions: { mode: 'full' } }) })).json()
  assert.equal(savedFull.permissions.mode, 'full')
  assert.equal(savedFull.resolved.permissionMode, 'full')
  const s4 = await newSession()
  const st4 = await startChat(s4.id, '全部权限测试')
  await st4.next((e) => e.event === 'close')
  assert.equal(st4.events.filter((e) => e.event === 'permission').length, 0)
  assert.equal(readFileSync(outsideFull, 'utf8'), '全部权限写入')

  const back = await (await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissions: { mode: 'workspace' } }) })).json()
  assert.equal(back.permissions.mode, 'workspace')
  assert.equal(back.resolved.permissionMode, 'workspace')

  // 子助手执行越权也走同一弹窗，由用户同意后完成
  const s5 = await newSession()
  const st5 = await startChat(s5.id, '子助手权限测试')
  const p5 = await st5.next((e) => e.event === 'permission')
  assert.ok(p5, '子助手越权应触发提权申请')
  assert.equal(p5.data.tool, 'write_file')
  assert.equal(p5.data.target, outsideSub)
  await answerPermission(s5.id, p5.data.requestId, true, 'once')
  await st5.next((e) => e.event === 'close')
  assert.equal(readFileSync(outsideSub, 'utf8'), '子助手写入')
  const done5 = st5.events.find((e) => e.event === 'done')
  assert.ok(done5)
  assert.equal(done5.data.stats.subCount, 1)
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  if (appChildPid) {
    const exited = await waitChildExit(appChildPid)
    if (!exited) {
      try { process.kill(appChildPid) } catch { /* 已退出 */ }
      assert.ok(await waitChildExit(appChildPid, 5000), `测试启动的子进程 ${appChildPid} 应退出`)
    }
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  assert.equal(existsSync(tmp), false, '临时目录应彻底删除')
})

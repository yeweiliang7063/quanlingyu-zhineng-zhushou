import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })

const { createFileTools, isExplicitPermanentDelete } = await import('../runtime/tools.mjs')
const { repairSession, getSession, createSession, saveSession } = await import('../runtime/sessions.mjs')
const { buildOpenAIBody, buildAnthropicBody } = await import('../runtime/llm.mjs')
const { PROVIDER_PRESETS } = await import('../runtime/config.mjs')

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

const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const lastUser = [...msgs].reverse().find((m) => m?.role === 'user')
    const userText = String(lastUser?.content || '')
    if (userText.includes('长命令')) {
      const toolMsgs = msgs.slice(msgs.indexOf(lastUser) + 1).filter((m) => m?.role === 'tool')
      if (!toolMsgs.length) return sse(res, toolCall('c_long', 'run_powershell', { command: 'Start-Sleep -Seconds 15' }))
      return sse(res, textReply('长命令执行完了'))
    }
    return sse(res, textReply('新回复完成'))
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`
mkdirSync(dataDir, { recursive: true })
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
const rootPath = fileURLToPath(new URL('..', import.meta.url))

test('停止信号透传终端命令：abort 后迅速终止进程而非等命令跑完', async () => {
  const tools = createFileTools(wsDir, { full: true })
  const ac = new AbortController()
  const started = Date.now()
  const p = tools.call('run_powershell', { command: 'Start-Sleep -Seconds 15' }, { signal: ac.signal })
  setTimeout(() => ac.abort(new Error('已停止')), 400)
  const out = await p
  const cost = Date.now() - started
  assert.ok(cost < 8000, `停止后应迅速返回，实际 ${cost}ms`)
  assert.ok(String(out).includes('已按用户要求停止') && String(out).includes('成功：否'))
})

test('插队发送等旧轮真正结束再落盘：旧轮被中止不覆盖新消息', async () => {
  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = created.id
  const ac = new AbortController()
  const first = fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '执行长命令' }), signal: ac.signal,
  }).then((r) => r.text()).catch(() => '')
  await new Promise((r) => setTimeout(r, 900))
  const t0 = Date.now()
  const second = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '新消息' }),
  })
  assert.equal(second.status, 200)
  const text = await second.text()
  assert.ok(Date.now() - t0 < 10000, '新轮应在旧轮中止生效后立即开始，不卡 8 秒硬超时')
  assert.ok(text.includes('新回复完成') || text.includes('event: stopped'))
  ac.abort()
  await first.catch(() => {})
  const savedAfter = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  assert.equal(savedAfter.messages.filter((m) => m.role === 'user').length, 2, '新旧两条用户消息都应保留，不能被旧轮覆盖')
  assert.ok(savedAfter.messages.some((m) => m.role === 'assistant' && String(m.content || '').includes('新回复完成')))
})

test('repairSession 只修工具配对，不清空上下文压缩检查点；上下文切点单调递增', async () => {
  const s = createSession('上下文检查点测试')
  s.messages = [
    { role: 'user', content: '历史' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'x1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'user', content: '新消息' },
  ]
  s.context = { summary: '旧摘要', compactedThrough: 2, count: 1 }
  saveSession(s)
  const fixed = repairSession(s)
  assert.equal(fixed, true)
  assert.deepEqual(s.context, { summary: '旧摘要', compactedThrough: 3, count: 1 })
  const loaded = getSession(s.id)
  assert.deepEqual(loaded.context, { summary: '旧摘要', compactedThrough: 3, count: 1 })
  assert.ok(loaded.messages.some((m) => m.role === 'tool' && m.content.includes('中断')))
})

test('附件白名单/永久删除/模型参数/GBK 读取/Markdown 编辑器安全修复已落地', async () => {
  assert.equal(isExplicitPermanentDelete('把临时文件删掉吧'), false)
  assert.equal(isExplicitPermanentDelete('彻底删除这个目录'), true)

  const oa = buildOpenAIBody({ profile: { model: 'o3-mini', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1' }, messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 100 })
  assert.equal(oa.max_tokens, undefined)
  assert.equal(oa.max_completion_tokens, 100)

  const an = buildAnthropicBody({
    profile: { model: 'm', protocol: 'anthropic', baseUrl: 'https://example.com', reasoningEffort: 'high', reasoningMap: { high: 'high' } },
    messages: [{ role: 'user', content: 'hi' }], maxTokens: 2000,
  })
  assert.equal(an.thinking.type, 'enabled')
  assert.ok(!('display' in an.thinking))

  for (const preset of Object.values(PROVIDER_PRESETS)) {
    for (const field of ['model', 'models', 'contextWindow', 'maxTokens', 'reasoningEffort']) {
      assert.equal(preset[field], undefined, `内置预设不应硬编码 ${field}`)
    }
  }

  writeFileSync(join(wsDir, 'gbk.txt'), Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0xB2, 0xE2, 0xCA, 0xD4]))
  const tools = createFileTools(wsDir, { full: true })
  const read = await tools.call('read_file', { path: 'gbk.txt' })
  assert.ok(read.includes('中文测试'))

  const host = readFileSync(join(rootPath, 'shell', 'mdstudio-window.mjs'), 'utf8')
  assert.ok(host.includes('x-md-token') && host.includes('sameOrigin') && host.includes('searchInWorker') && host.includes('0xFF, 0xFE') && host.includes('canWrite'))
  const html = readFileSync(join(rootPath, 'tools', 'mdstudio', 'index.html'), 'utf8')
  assert.ok(html.includes('__MDSTUDIO_TOKEN__') && html.includes('x-md-token'))
})

test.after(async () => {
  if (existsSync(join(wsDir, 'gbk.txt'))) { /* 工作区随 tmp 清理 */ }
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

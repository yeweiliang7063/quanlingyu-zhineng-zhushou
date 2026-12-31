import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-cache-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })

const { cacheReadTokensOf, buildOpenAIBody, buildResponsesBody, buildAnthropicBody } = await import('../runtime/llm.mjs')

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}
function toolCall(id, name, args) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 70 } },
  ]
}
function textReply(text) {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 70 } },
  ]
}

const captured = []
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    captured.push(body)
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const toolMsgs = msgs.filter((m) => m?.role === 'tool')
    if (toolMsgs.length === 0) return sse(res, toolCall('c1', 'list_files', { path: '.' }))
    if (toolMsgs.length === 1) return sse(res, toolCall('c2', 'read_file', { path: 'note.txt' }))
    return sse(res, textReply('缓存测试完成'))
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`

mkdirSync(dataDir, { recursive: true })
writeFileSync(join(wsDir, 'note.txt'), 'hello', 'utf8')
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

function parseSse(text) {
  return text.split('\n\n').map((block) => {
    let event = 'message'
    const data = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trim())
    }
    if (!data.length) return null
    try { return { event, data: JSON.parse(data.join('\n')) } } catch { return null }
  }).filter(Boolean)
}

test('缓存命中字段兼容各协议与网关', () => {
  assert.equal(cacheReadTokensOf({ cache_read_input_tokens: 11 }), 11)
  assert.equal(cacheReadTokensOf({ prompt_cache_hit_tokens: 22 }), 22)
  assert.equal(cacheReadTokensOf({ prompt_tokens_details: { cached_tokens: 33 } }), 33)
  assert.equal(cacheReadTokensOf({ input_tokens_details: { cached_tokens: 44 } }), 44)
  assert.equal(cacheReadTokensOf({ cachedContentTokenCount: 55 }), 55)
  assert.equal(cacheReadTokensOf({ prompt_tokens: 100 }), 0)
})

test('稳定前缀与缓存协议字段：OpenAI 官方 key、Responses key、Anthropic 断点', () => {
  const messages = [
    { role: 'system', content: '固定系统提示' },
    { role: 'user', content: '你好' },
  ]
  const openaiProfile = { protocol: 'openai', model: 'gpt-5', baseUrl: 'https://api.openai.com/v1' }
  const b1 = buildOpenAIBody({ profile: openaiProfile, messages, cacheKey: 'sess-1' })
  assert.equal(b1.prompt_cache_key, 'sess-1')
  const b2 = buildOpenAIBody({ profile: { ...openaiProfile, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }, messages, cacheKey: 'sess-1' })
  assert.equal('prompt_cache_key' in b2, false, '非官方网关不发送未声明字段，避免 400')

  const r1 = buildResponsesBody({ profile: { ...openaiProfile, protocol: 'openai-responses' }, messages, cacheKey: 'sess-1' })
  assert.equal(r1.prompt_cache_key, 'sess-1')
  const r2 = buildResponsesBody({ profile: { ...openaiProfile, protocol: 'openai-responses', baseUrl: llmBase }, messages, cacheKey: 'sess-1' })
  assert.equal('prompt_cache_key' in r2, false)

  const tools = [{ type: 'function', function: { name: 'read_file', description: '读文件', parameters: { type: 'object', properties: {} } } }, { type: 'function', function: { name: 'list_files', description: '列目录', parameters: { type: 'object', properties: {} } } }]
  const anthropicMessages = [
    { role: 'system', content: '固定系统提示\n\n运行时快照' },
    { role: 'user', content: '任务' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'list_files', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 't1', name: 'list_files', content: 'ok' },
  ]
  const body = buildAnthropicBody({ profile: { protocol: 'anthropic', model: 'claude', baseUrl: 'https://api.anthropic.com' }, messages: anthropicMessages, tools, systemParts: ['固定系统提示', '运行时快照'] })
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' })
  assert.equal(body.system[1].cache_control, undefined)
  assert.deepEqual(body.tools[body.tools.length - 1].cache_control, { type: 'ephemeral' })
  const last = body.messages[body.messages.length - 1]
  assert.deepEqual(last.content[last.content.length - 1].cache_control, { type: 'ephemeral' })
})

test('主助手同一轮内系统提示保持稳定，工具前缀可复用，缓存命中计入用量', async () => {
  const s = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const res = await fetch(`${base}/api/sessions/${s.id}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '缓存测试' }) })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  assert.equal(captured.length, 3, '3 次模型调用：两次工具 + 一次最终回答')
  const sys0 = JSON.stringify(captured[0].messages[0])
  assert.ok(sys0.includes('全领域智能助手'))
  assert.ok(sys0.includes('固定系统提示') || sys0.includes('【硬约束】'))
  for (let i = 1; i < captured.length; i += 1) {
    assert.equal(JSON.stringify(captured[i].messages[0]), sys0, `第 ${i + 1} 次请求 system 应与第 1 次完全一致`)
    const prev = captured[i - 1].messages
    const cur = captured[i].messages
    assert.deepEqual(cur.slice(0, prev.length), prev, `第 ${i + 1} 次请求应以前一次请求消息为稳定前缀`)
  }
  const done = events.find((e) => e.event === 'done')
  assert.ok(done)
  assert.equal(done.data.stats.cacheReadTokens, 210, '3 次调用各命中 70，共 210')

  const prevReq = captured[captured.length - 2]
  const beforeTurn2 = captured.length
  const res2 = await fetch(`${base}/api/sessions/${s.id}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '第二轮追问' }) })
  assert.equal(res2.status, 200)
  await res2.text()
  assert.equal(captured.length, beforeTurn2 + 1, '第二轮直接得到最终回答，只发 1 次请求')
  const nextReq = captured[captured.length - 1]
  assert.deepEqual(nextReq.messages.slice(0, prevReq.messages.length), prevReq.messages, '跨轮请求应严格接在上轮最后一次请求之后，复用整段历史前缀')
  assert.deepEqual(nextReq.tools, prevReq.tools, '同一会话工具 schema 保持稳定')
  assert.equal(JSON.stringify(nextReq.messages[0]), JSON.stringify(prevReq.messages[0]), '同一会话系统提示词保持稳定')
  assert.ok(nextReq.messages.some((m) => m.role === 'user' && String(m.content).includes('【运行时上下文】')), '当轮运行时快照随用户消息进入历史')
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})
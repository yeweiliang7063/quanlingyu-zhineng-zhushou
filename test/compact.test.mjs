import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-compact-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })

const { normalizeConfig, DEFAULT_CONFIG, DEFAULT_COMPACT_PERCENT } = await import('../runtime/config.mjs')
const { estimateTextTokens, chooseCompactionCut, buildSummaryTranscript, COMPACT_SYSTEM_PROMPT } = await import('../runtime/context.mjs')

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  const w = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
  for (const c of chunks) w(c)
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

const seen = { summaryCalls: 0, mainCalls: 0, lastMainMessages: null, summarySystem: '' }
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys = String(msgs[0]?.content || '')
    const full = msgs.map((m) => String(m?.content || '')).join('\n')
    if (sys.includes('上下文压缩摘要生成器')) {
      seen.summaryCalls += 1
      seen.summarySystem = String(msgs[1]?.content || '')
      sse(res, textReply('【交接摘要】用户要求写一份报告；已调用 write_file 写入 输出/大文件.txt；下一步：向用户汇总并结束。'))
      return
    }
    seen.mainCalls += 1
    if (seen.summaryCalls > 0 && full.includes('【上下文压缩摘要')) {
      seen.lastMainMessages = msgs
      sse(res, textReply('已根据压缩摘要继续：报告已写入 输出/大文件.txt。'))
      return
    }
    const toolMsgs = msgs.filter((m) => m.role === 'tool')
    if (toolMsgs.length === 0) {
      sse(res, toolCall('call_big', 'write_file', { path: '输出/大文件.txt', content: '中'.repeat(30000) }))
      return
    }
    seen.lastMainMessages = msgs
    sse(res, textReply('已根据压缩摘要继续：报告已写入 输出/大文件.txt。'))
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`

mkdirSync(dataDir, { recursive: true })
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  workspaceDir: wsDir,
  context: { autoCompact: true, compactPercent: 80 },
  llm: {
    active: 'fake',
    providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 20000, maxTokens: 8000 }], apiKeyEnv: '' } },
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

test('上下文压缩默认 80% 可调，参数越界夹紧', () => {
  assert.equal(DEFAULT_CONFIG.context.autoCompact, true)
  assert.equal(DEFAULT_CONFIG.context.compactPercent, 80)
  assert.equal(DEFAULT_COMPACT_PERCENT, 80)
  assert.equal(normalizeConfig({}).context.compactPercent, 80)
  assert.equal(normalizeConfig({ context: { compactPercent: 65 } }).context.compactPercent, 65)
  assert.equal(normalizeConfig({ context: { compactPercent: 10 } }).context.compactPercent, 50)
  assert.equal(normalizeConfig({ context: { compactPercent: 120 } }).context.compactPercent, 95)
  assert.equal(normalizeConfig({ context: { autoCompact: false } }).context.autoCompact, false)
  assert.ok(estimateTextTokens('中文测试') >= 4)
  const msgs = [
    { role: 'user', content: '任务' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'write_file', arguments: JSON.stringify({ content: '中'.repeat(5000) }) } }] },
    { role: 'tool', tool_call_id: '1', name: 'write_file', content: '已写入' },
  ]
  const cut = chooseCompactionCut(msgs, { contextWindow: 2000, keepPercent: 20 })
  assert.ok(cut >= 0 && cut <= msgs.length)
  const transcript = buildSummaryTranscript({ messages: msgs, previousSummary: '旧摘要', worklog: [{ at: 1, kind: 'tool', name: 'write_file', text: '写入大文件' }], maxChars: 3000 })
  assert.ok(transcript.includes('旧摘要') && transcript.includes('工作进程记录') && transcript.length <= 3100)
})

test('上下文达阈值自动总结摘要并注入继续任务，工作进程记录落盘', async () => {
  assert.ok(COMPACT_SYSTEM_PROMPT.includes('交接摘要'))
  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = created.id
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '请写一份报告并保存成文件' }),
  })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  assert.equal(seen.summaryCalls, 1, '达到阈值时应先调用模型总结一次')
  assert.ok(seen.summarySystem.includes('请写一份报告并保存成文件'), '总结输入应包含用户原始要求')
  const audit = events.filter((e) => e.event === 'audit').map((e) => e.data.text).join('\n')
  assert.ok(audit.includes('上下文已自动压缩') && audit.includes('阈值 80%'), audit)
  assert.equal(seen.mainCalls, 2)
  const mainText = seen.lastMainMessages.map((m) => String(m.content || '')).join('\n')
  assert.ok(mainText.includes('【上下文压缩摘要 · 第 1 次】'), '压缩后的下一次请求上下文应注入摘要')
  assert.ok(mainText.includes('【交接摘要】'))
  assert.ok(mainText.includes('【工作进程记录】'), '运行时上下文应带工作进程记录')
  assert.ok(!seen.lastMainMessages.some((m) => m.role === 'assistant' && JSON.stringify(m).includes('中'.repeat(500))), '压缩后不再把超长旧消息原文发给模型')
  const segments = events.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(segments.includes('已根据压缩摘要继续'))
  const saved = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  assert.equal(saved.context.count, 1)
  assert.equal(saved.context.thresholdPercent, 80)
  assert.ok(saved.context.summary.includes('【交接摘要】'))
  assert.ok(saved.context.compactedThrough >= 1, '至少压缩最早消息，且保留最后一个完整消息组')
  assert.ok(Array.isArray(saved.worklog) && saved.worklog.some((w) => w.kind === 'user') && saved.worklog.some((w) => w.kind === 'tool' && w.name === 'write_file') && saved.worklog.some((w) => w.kind === 'compact'))
  // 会话完整消息仍保留在记录中，方便回看
  assert.ok(saved.messages.some((m) => m.role === 'tool' && m.name === 'write_file'))

  // 阈值可配置：PUT /api/config 修改并夹紧
  const put = await (await fetch(`${base}/api/config`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ context: { autoCompact: true, compactPercent: 65 } }),
  })).json()
  assert.equal(put.context.compactPercent, 65)
})

test('手动维护命令：输入「压缩上下文」「清理临时垃圾」直接执行，不经过主模型', async () => {
  const { parseManualCommand } = await import('../runtime/manual-commands.mjs')
  assert.equal(parseManualCommand('帮我压缩上下文'), null)
  assert.equal(parseManualCommand('压缩上下文').name, 'compact')
  assert.equal(parseManualCommand('/clean').name, 'cleanup')
  const { createSession, saveSession } = await import('../runtime/sessions.mjs')

  // 手动压缩：准备长历史，无需达到自动阈值
  const s = createSession('手动压缩测试')
  const baseAt = Date.now() - 60000
  for (let i = 0; i < 12; i++) {
    s.messages.push({ role: 'user', content: `历史问题 ${i} ` + '内容'.repeat(1000), at: baseAt + i * 2 })
    s.messages.push({ role: 'assistant', content: `历史回答 ${i} ` + '答复'.repeat(1000), at: baseAt + i * 2 + 1 })
  }
  saveSession(s)
  const summaryBefore = seen.summaryCalls
  const mainBefore = seen.mainCalls
  const cres = await fetch(`${base}/api/sessions/${s.id}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '压缩上下文' }),
  })
  assert.equal(cres.status, 200)
  const cevents = parseSse(await cres.text())
  const ctext = cevents.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(ctext.includes('已手动压缩上下文') && ctext.includes('第 **1** 次'), ctext)
  assert.equal(seen.summaryCalls, summaryBefore + 1)
  assert.equal(seen.mainCalls, mainBefore, '手动压缩只调用摘要模型，不进入主对话模型')
  const csaved = await (await fetch(`${base}/api/sessions/${s.id}`)).json()
  assert.equal(csaved.context.count, 1)
  assert.ok(csaved.context.summary.includes('【交接摘要】'))
  assert.ok(csaved.messages.some((m) => m.role === 'assistant' && m.content.includes('已手动压缩上下文')))

  // 手动清理：删除工作区 .tmp 下遗留文件，不调用模型
  mkdirSync(join(wsDir, '.tmp', 'manual-sess', 'turn-1'), { recursive: true })
  writeFileSync(join(wsDir, '.tmp', 'manual-sess', 'turn-1', 'a.txt'), 'junk')
  writeFileSync(join(wsDir, '.tmp', 'manual-sess', 'turn-1', 'b.txt'), 'junk')
  const cleanMainBefore = seen.mainCalls
  const clres = await fetch(`${base}/api/sessions/${s.id}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '清理临时垃圾' }),
  })
  assert.equal(clres.status, 200)
  const clevents = parseSse(await clres.text())
  const cltext = clevents.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(cltext.includes('已手动清理工作区临时文件'), cltext)
  assert.equal(seen.mainCalls, cleanMainBefore, '手动清理不调用模型')
  assert.equal(existsSync(join(wsDir, '.tmp')), false, '清理后 .tmp 空目录应移除')
  const clsaved = await (await fetch(`${base}/api/sessions/${s.id}`)).json()
  assert.ok(clsaved.messages.some((m) => m.role === 'assistant' && m.content.includes('已手动清理工作区临时文件')))
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})
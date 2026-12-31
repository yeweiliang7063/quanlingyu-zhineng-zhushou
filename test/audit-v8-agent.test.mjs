import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v8-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const llm = await import('../runtime/llm.mjs')
const { normalizeConfig, activeProfile } = await import('../runtime/config.mjs')
const { setRecordsEnabled } = await import('../runtime/records.mjs')
setRecordsEnabled(false)
const sessions = await import('../runtime/sessions.mjs')
const context = await import('../runtime/context.mjs')
const { runTurn } = await import('../runtime/agent-loop.mjs')
const { runSubAgent } = await import('../runtime/subagent.mjs')
const { resolveDomain, listDomains } = await import('../runtime/domains.mjs')
const { ensureTurnTempDir, cleanTurnTempDir } = await import('../runtime/cleanup.mjs')

const jsonError = (res, status, message) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message } }))
}
const sseHead = (res) => res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
const sseSend = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
const sseDone = (res) => res.end('data: [DONE]\n\n')
const sseText = (res, text, usage = { prompt_tokens: 10, completion_tokens: 5 }) => {
  sseHead(res)
  sseSend(res, { choices: [{ delta: { content: text } }] })
  sseSend(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage })
  sseDone(res)
}
const sseTools = (res, calls, usage = { prompt_tokens: 10, completion_tokens: 5 }) => {
  sseHead(res)
  sseSend(res, {
    choices: [{
      delta: {
        tool_calls: calls.map((c, index) => ({ index, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })),
      },
    }],
  })
  sseSend(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage })
  sseDone(res)
}
const sseStall = (res) => { sseHead(res); res.flushHeaders?.() }

async function withServer(handler, fn) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* 非 JSON 请求按空对象 */ }
      try {
        const out = await handler({ req, res, body, url: req.url || '' })
        if (out !== undefined && !res.writableEnded) {
          res.writeHead(out.status || 500, { 'content-type': 'application/json' })
          res.end(JSON.stringify(out.body ?? out))
        }
      } catch (e) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        if (!res.writableEnded) res.end(JSON.stringify({ error: String((e && e.message) || e) }))
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn({ server, origin, base: origin + '/v1' })
  } finally {
    try { server.closeAllConnections?.() } catch { /* 忽略 */ }
    await new Promise((r) => server.close(() => r()))
  }
}
const sysOf = (body) => String(body.messages?.[0]?.content || '')
const isSummary = (body) => sysOf(body).includes('上下文压缩摘要生成器')
const isMain = (body) => sysOf(body).includes('总控主助手')
const isSub = (body) => sysOf(body).includes('子领域专员预设')

function cfgFor({ protocol = 'openai', baseUrl, contextWindow = 100000, contextCfg = { autoCompact: false } } = {}) {
  return normalizeConfig({
    workspaceDir: wsDir,
    context: contextCfg,
    llm: {
      active: 'fake',
      providers: { fake: { name: '假模型', protocol, baseUrl, model: 'fake-1', models: [{ id: 'fake-1', contextWindow, maxTokens: 8000 }], apiKeyEnv: '' } },
      removed: [],
    },
  })
}

const emptySignal = () => new AbortController().signal
async function drain(gen) {
  const events = []
  for (;;) {
    const r = await gen.next()
    if (r.done) return { events, value: r.value }
    events.push(r.value)
  }
}
async function runTurnEvents(session, cfg, opts = {}) {
  const result = await drain(runTurn({
    session, workspaceDir: wsDir, profile: opts.profile || activeProfile(cfg), cfg, signal: emptySignal(),
    waitAnswer: async () => ({ answers: [], note: '' }),
    requestPermission: async () => true,
    requestComputerControl: async () => true,
    ...opts,
  }))
  return { ...result, value: result.value || result.events.find((e) => e.event === 'done')?.data }
}
async function runSubEvents(profile, opts = {}) {
  const domain = resolveDomain('通用办公') || listDomains()[0]
  return drain(runSubAgent({
    domain, title: 'v8子任务', task: 'v8子任务测试', callId: 'call_v8', sessionId: 's-v8-sub',
    profile, inherited: false, signal: emptySignal(), workspaceDir: wsDir,
    permissionOptions: {}, approvedExecution: true, automation: false, contextCfg: { autoCompact: false },
    ...opts,
  }))
}
function newSession(messages = []) {
  const s = sessions.createSession('v8测试')
  s.messages = messages.map((m) => ({ at: Date.now(), ...m }))
  sessions.saveSession(s)
  return s
}
async function collectStream(params) {
  const events = []
  try {
    for await (const ev of llm.streamChat(params)) events.push(ev)
    return { events, error: null }
  } catch (e) {
    return { events, error: e }
  }
}
const profileOf = (protocol, baseUrl, extra = {}) => ({ provider: 'fake', name: '假模型', protocol, baseUrl, model: 'fake-1', apiKey: '', ...extra })

test('I 用量口径：inputTokens 为含缓存的总输入，cacheRead 为子集', () => {
  assert.deepEqual(llm.normalizeUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 70 } }), { input: 100, output: 5, cacheRead: 70, cacheCreation: 0 })
  assert.deepEqual(llm.normalizeUsage({ input_tokens: 80, output_tokens: 3, input_tokens_details: { cached_tokens: 20 } }), { input: 80, output: 3, cacheRead: 20, cacheCreation: 0 })
  assert.deepEqual(llm.normalizeUsage({ promptTokenCount: 120, candidatesTokenCount: 7, cachedContentTokenCount: 50 }), { input: 120, output: 7, cacheRead: 50, cacheCreation: 0 })
  assert.deepEqual(llm.normalizeUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 }), { input: 60, output: 5, cacheRead: 20, cacheCreation: 30 })
  assert.equal(llm.cacheCreationTokensOf({ cache_creation_input_tokens: 12 }), 12)
  assert.deepEqual(llm.normalizeUsage(null), { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })
})

test('I Anthropic 流式用量：cache_creation 被读取，input 为含缓存的总量', async () => {
  await withServer(({ res }) => {
    sseHead(res)
    sseSend(res, { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 } } })
    sseSend(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    sseSend(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '用量测试' } })
    sseSend(res, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })
    sseSend(res, { type: 'message_stop' })
    res.end()
  }, async ({ origin }) => {
    const { events, error } = await collectStream({ profile: profileOf('anthropic', origin), messages: [{ role: 'user', content: 'x' }] })
    assert.equal(error, null)
    const done = events.find((e) => e.type === 'done')
    assert.deepEqual(llm.normalizeUsage(done.usage), { input: 60, output: 5, cacheRead: 20, cacheCreation: 30 })
  })
})

test('J SSE 帧：多行 data 聚合、UTF-8 跨分片、EOF 尾帧与逐行 JSON 网关', async () => {
  const collect = async (chunks) => {
    const body = new ReadableStream({
      start(c) {
        for (const chunk of chunks) c.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        c.close()
      },
    })
    const out = []
    for await (const p of llm.ssePayloads({ body }, { touch() {} })) out.push(p)
    return out
  }

  const multi = await collect(['data: {"choices":[\ndata: {"delta":{"content":"多行"}}]}\n\n'])
  assert.equal(multi.length, 1)
  assert.equal(JSON.parse(multi[0]).choices[0].delta.content, '多行')

  const text = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '中文分片' } }] }) + '\n\n'
  const bytes = Buffer.from(text, 'utf8')
  const cutByte = bytes.indexOf(Buffer.from('中')) + 1
  const split = await collect([bytes.subarray(0, cutByte), bytes.subarray(cutByte)])
  assert.equal(JSON.parse(split[0]).choices[0].delta.content, '中文分片')

  const eofFrame = await collect(['data: ' + JSON.stringify({ n: 1 })])
  assert.deepEqual(eofFrame, [JSON.stringify({ n: 1 })])

  const lineByLine = 'data: ' + JSON.stringify({ n: 1 }) + '\n' + 'data: ' + JSON.stringify({ n: 2 }) + '\n' + 'data: [DONE]\n'
  assert.deepEqual(await collect([lineByLine]), [JSON.stringify({ n: 1 }), JSON.stringify({ n: 2 }), '[DONE]'])

  assert.deepEqual(await collect([': ping\nevent: ignored\ndata: ' + JSON.stringify({ ok: true }) + '\n\n']), [JSON.stringify({ ok: true })])

  await withServer(({ res }) => {
    sseHead(res)
    res.write('data: {"choices":[{"delta":\n')
    res.write('data: {"content":"多行帧"}}]}\n\n')
    res.write('data: [DONE]\n\n')
    res.end()
  }, async ({ base }) => {
    const { events, error } = await collectStream({ profile: profileOf('openai', base), messages: [{ role: 'user', content: 'x' }] })
    assert.equal(error, null)
    assert.ok(events.some((e) => e.type === 'content-delta' && e.text === '多行帧'))
  })
})

test('L Gemini endpoint 识别完整模型 URL 并规范化', () => {
  const base = 'https://generativelanguage.googleapis.com/v1beta'
  const want = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'
  assert.equal(llm.geminiEndpointOf(base, 'gemini-2.5-pro'), want)
  assert.equal(llm.geminiEndpointOf(base + '/models', 'models/gemini-2.5-pro'), want)
  assert.equal(llm.geminiEndpointOf(base + '/models/gemini-2.5-pro', 'gemini-2.5-pro'), want)
  assert.equal(llm.geminiEndpointOf(base + '/models/gemini-2.5-pro:streamGenerateContent?alt=sse', 'gemini-2.5-pro'), want)
  assert.equal(llm.geminiEndpointOf(base + '/models/gemini-2.5-pro', ''), want)
  assert.equal(
    llm.geminiEndpointOf('https://proxy.example/models/gemini-x:generateContent?key=abc', 'gemini-x', false),
    'https://proxy.example/models/gemini-x:generateContent?key=abc&alt=sse',
  )
  assert.equal(llm.geminiEndpointOf(base + '/models/gemini-x', 'gemini-x', false), base + '/models/gemini-x:generateContent?alt=sse')
})

test('M 损坏会话文件改名隔离、可回导；读取错误不当不存在', () => {
  const sessionsDir = join(dataDir, 'sessions')
  const recordsDir = join(wsDir, '记录')
  mkdirSync(sessionsDir, { recursive: true })
  mkdirSync(recordsDir, { recursive: true })
  const record = (id, title, user, assistant) => [
    '---', `标题: ${JSON.stringify(title)}`, `会话: ${JSON.stringify(id)}`, '创建: 2026-12-30 10:00', '更新: 2026-12-30 10:01', '---', '',
    '## 第 1 轮', '', '### 用户', '', user, '', '### 助手', '', assistant, '',
  ].join('\n')
  const id = 's-corrupt-v8'
  writeFileSync(join(sessionsDir, id + '.json'), '{ broken json', 'utf8')
  writeFileSync(join(recordsDir, '损坏回导.md'), record(id, '损坏回导', '损坏前的对话', '助手回复仍在'), 'utf8')
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    assert.ok(!sessions.listSessions().some((s) => s.id === id))
    const quarantined = readdirSync(sessionsDir).find((n) => n.startsWith(id + '.corrupt-') && n.endsWith('.json'))
    assert.ok(quarantined, '损坏文件应改名隔离')
    assert.equal(readFileSync(join(sessionsDir, quarantined), 'utf8'), '{ broken json', '隔离文件保留原内容')
    assert.ok(warns.some((w) => w.includes('已隔离')))
    assert.ok(!existsSync(join(sessionsDir, id + '.json')))

    const imported = sessions.importWorkspaceRecords(wsDir)
    assert.ok(imported.includes(id), '隔离后应能从工作区记录补回')
    const restored = sessions.getSession(id)
    assert.ok(restored)
    assert.deepEqual(restored.messages.map((m) => m.content), ['损坏前的对话', '助手回复仍在'])
    assert.ok(sessions.listSessions().some((s) => s.id === id))

    const id2 = 's-corrupt-import-v8'
    writeFileSync(join(sessionsDir, id2 + '.json'), '{"messages":', 'utf8')
    writeFileSync(join(recordsDir, '损坏直接回导.md'), record(id2, '直接回导', '直接回导问题', '直接回导回答'), 'utf8')
    assert.ok(sessions.importWorkspaceRecords(wsDir).includes(id2), '回导逻辑自身也应隔离损坏文件并补回')
    assert.ok(readdirSync(sessionsDir).some((n) => n.startsWith(id2 + '.corrupt-') && n.endsWith('.json')))
    assert.equal(sessions.getSession(id2).messages[0].content, '直接回导问题')

    const dirId = 's-dir-v8'
    mkdirSync(join(sessionsDir, dirId + '.json'))
    writeFileSync(join(recordsDir, '目录占用.md'), record(dirId, '目录占用', '不应导入', '不应导入'), 'utf8')
    assert.equal(sessions.getSession(dirId), null)
    assert.ok(existsSync(join(sessionsDir, dirId + '.json')))
    assert.ok(!readdirSync(sessionsDir).some((n) => n.startsWith(dirId + '.corrupt-')))
    assert.ok(!sessions.importWorkspaceRecords(wsDir).includes(dirId), '读取错误不得当作不存在而回导')
    rmSync(join(sessionsDir, dirId + '.json'), { recursive: true, force: true })
  } finally {
    console.warn = origWarn
  }
})

test('E 压缩切点预算计入附件内联成本：大文本与 PDF 保留段不超预算', () => {
  const textFile = join(tmp, 'v8-big.txt')
  writeFileSync(textFile, 'A'.repeat(130000), 'utf8')
  const big = {
    role: 'user', content: '看附件',
    attachments: [{ name: 'v8-big.txt', mime: 'text/plain', size: 130000, path: textFile }],
  }
  assert.ok(context.estimateMessageTokens(big) > 100000)
  const raw = [
    big,
    { role: 'assistant', content: '收到' },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: '好' },
  ]
  const cut = context.chooseCompactionCut(raw, { contextWindow: 8000, keepPercent: 20 })
  assert.equal(cut, 1, '大文本附件必须计入预算，只保留最近消息')
  const sent = sessions.toOpenAIMessages({ messages: raw.slice(cut) })
  assert.ok(context.estimateContextTokens({ messages: sent }) <= 1600)

  const pdfFile = join(tmp, 'v8-6k.pdf')
  writeFileSync(pdfFile, Buffer.alloc(6000, 1))
  const pdfAtt = { name: 'v8-6k.pdf', mime: 'application/pdf', size: 6000, path: pdfFile }
  const raw2 = [
    { role: 'user', content: '看 pdf', attachments: [pdfAtt] },
    { role: 'assistant', content: '中'.repeat(5000) },
    { role: 'user', content: '再问' },
    { role: 'assistant', content: '新回答' },
    { role: 'user', content: '最终问题', attachments: [pdfAtt] },
  ]
  const cut2 = context.chooseCompactionCut(raw2, { contextWindow: 30000, keepPercent: 20 })
  assert.equal(cut2, 2, 'PDF 内联成本应计入，切点前移')
  const sent2 = sessions.toOpenAIMessages({ messages: raw2.slice(cut2) })
  const keptTokens = context.estimateContextTokens({ messages: sent2 })
  assert.ok(keptTokens <= 6000, `保留段需在预算内，实际 ${keptTokens}`)
  assert.equal(sent2[sent2.length - 1].files.length, 1, '最后一个 user 的 PDF 保留内联')
})

test('F repairSession 同步修正 compactedThrough，压缩后合并不跳消息不重复', () => {
  const s1 = {
    messages: [
      { role: 'user', content: 'OLD' },
      { role: 'tool', tool_call_id: 'ghost', content: 'orphan' },
      { role: 'user', content: 'KEEP_B' },
      { role: 'assistant', content: 'ANSWER' },
    ],
    context: { summary: 'S', compactedThrough: 2, count: 1 },
  }
  assert.equal(sessions.repairSession(s1, { persist: false }), true)
  assert.equal(s1.messages.length, 2, '孤儿 tool 删除并合并相邻 user')
  assert.equal(s1.context.compactedThrough, 0, '合并消息包含保留段内容时切点前移到合并消息')
  const after1 = context.contextMessagesOf(s1)
  const joined1 = after1.filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n')
  assert.equal((joined1.match(/KEEP_B/g) || []).length, 1)
  assert.ok(joined1.includes('KEEP_B'))
  assert.ok(after1.some((m) => m.role === 'assistant' && String(m.content).includes('ANSWER')))

  const s2 = {
    messages: [
      { role: 'user', content: 'OLD0' },
      { role: 'tool', tool_call_id: 'ghost2', content: 'orphan' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'x1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'x1', name: 'read_file', content: 'ok' },
      { role: 'user', content: 'KEEP2' },
      { role: 'assistant', content: 'ANSWER2' },
    ],
    context: { summary: 'S', compactedThrough: 4, count: 1 },
  }
  assert.equal(sessions.repairSession(s2, { persist: false }), true)
  assert.equal(s2.context.compactedThrough, 3, '删孤儿 tool 后下标前移')
  const after2 = context.contextMessagesOf(s2)
  assert.deepEqual(after2.map((m) => m.content), ['KEEP2', 'ANSWER2'])
  assert.ok(!JSON.stringify(after2).includes('OLD0'))

  const s3 = {
    messages: [
      { role: 'user', content: '历史' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'x9', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'user', content: '新消息' },
    ],
    context: { summary: '旧摘要', compactedThrough: 2, count: 1 },
  }
  assert.equal(sessions.repairSession(s3, { persist: false }), true)
  assert.equal(s3.context.compactedThrough, 3, '补出的中断 tool 消息属于被压缩的 assistant')
  assert.deepEqual(context.contextMessagesOf(s3).map((m) => m.role), ['user'])
  assert.equal(context.contextMessagesOf(s3)[0].content, '新消息')
})

test('D 推理块：Anthropic/Responses/Gemini 多块签名回传，旧字符串路径兼容', () => {
  const anthropic = llm.buildAnthropicBody({
    profile: { model: 'claude-x', protocol: 'anthropic', reasoningEffort: 'off' },
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '答', reasoningBlocks: [{ text: '想一', signature: 'sig-1' }, { text: '想二', signature: 'sig-2' }], reasoning: '想一想二', reasoningSignature: 'legacy' },
    ],
  })
  const thinking = anthropic.messages[1].content.filter((b) => b.type === 'thinking')
  assert.deepEqual(thinking.map((b) => [b.thinking, b.signature]), [['想一', 'sig-1'], ['想二', 'sig-2']])
  const legacyAnthropic = llm.buildAnthropicBody({
    profile: { model: 'claude-x', protocol: 'anthropic', reasoningEffort: 'off' },
    messages: [{ role: 'user', content: '问题' }, { role: 'assistant', content: '答', reasoning: '旧想法', reasoningSignature: 'old-sig' }],
  })
  assert.deepEqual(legacyAnthropic.messages[1].content[0], { type: 'thinking', thinking: '旧想法', signature: 'old-sig' })

  const responses = llm.buildResponsesBody({
    profile: { model: 'gpt-x', protocol: 'openai-responses', baseUrl: 'http://127.0.0.1/v1' },
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '答', reasoningBlocks: [
        { text: '一', signature: JSON.stringify({ id: 'rs_a', encrypted_content: 'enc_a' }) },
        { text: '二', signature: JSON.stringify({ id: 'rs_b', encrypted_content: 'enc_b' }) },
      ] },
    ],
  })
  const reasons = responses.input.filter((x) => x.type === 'reasoning')
  assert.deepEqual(reasons.map((x) => [x.id, x.encrypted_content, x.summary?.[0]?.text]), [['rs_a', 'enc_a', '一'], ['rs_b', 'enc_b', '二']])
  const legacyResponses = llm.buildResponsesBody({
    profile: { model: 'gpt-x', protocol: 'openai-responses', baseUrl: 'http://127.0.0.1/v1' },
    messages: [{ role: 'assistant', content: '答', reasoning: '旧推理', reasoningSignature: JSON.stringify({ id: 'rs_old', encrypted_content: 'enc_old' }) }],
  })
  assert.ok(legacyResponses.input.some((x) => x.type === 'reasoning' && x.id === 'rs_old' && x.encrypted_content === 'enc_old'))

  const gemini = llm.buildGeminiBody({
    profile: { model: 'gemini-x', protocol: 'gemini' },
    messages: [{ role: 'assistant', content: '答案', reasoningBlocks: [
      { text: '想一', signature: 'gs-1' },
      { text: '想二', signature: 'gs-2' },
      { text: '', signature: 'gs-text' },
    ] }],
  })
  const parts = gemini.contents[0].parts
  assert.ok(parts.some((p) => p.thought && p.text === '想一' && p.thoughtSignature === 'gs-1'))
  assert.ok(parts.some((p) => p.thought && p.text === '想二' && p.thoughtSignature === 'gs-2'))
  assert.ok(parts.some((p) => !p.thought && p.text === '答案' && p.thoughtSignature === 'gs-text'))
  const legacyGemini = llm.buildGeminiBody({
    profile: { model: 'gemini-x', protocol: 'gemini' },
    messages: [{ role: 'assistant', content: '带签名', reasoningSignature: 'gem-old' }],
  })
  assert.ok(legacyGemini.contents[0].parts.some((p) => p.text === '带签名' && p.thoughtSignature === 'gem-old'))

  const official = { model: 'gpt-5', protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', reasoningEffort: 'high' }
  assert.deepEqual(llm.buildResponsesBody({ profile: official, messages: [{ role: 'user', content: 'hi' }] }).include, ['reasoning.encrypted_content'])
  const gateway = { ...official, baseUrl: 'http://127.0.0.1:1/v1' }
  assert.equal('include' in llm.buildResponsesBody({ profile: gateway, messages: [{ role: 'user', content: 'hi' }] }), false, '非官方网关不发送未声明 include')

  const foreign = { text: '别家签名', signature: JSON.stringify({ id: 'rs_foreign', encrypted_content: 'enc_foreign' }) }
  const crossResponses = llm.buildResponsesBody({ profile: { model: 'gpt-x', protocol: 'openai-responses' }, messages: [{ role: 'assistant', content: '答', reasoningProtocol: 'gemini', reasoningBlocks: [foreign] }] })
  assert.equal(crossResponses.input.some((x) => x.type === 'reasoning'), false, '其他协议的签名不得回传给 Responses')
  const crossGemini = llm.buildGeminiBody({ profile: { model: 'gemini-x', protocol: 'gemini' }, messages: [{ role: 'assistant', content: '答', reasoningProtocol: 'openai-responses', reasoningBlocks: [{ text: '想', signature: 'foreign-sig' }] }] })
  assert.ok(!crossGemini.contents[0].parts.some((p) => p.thoughtSignature), '其他协议的签名不得回传给 Gemini')
})

test('D 端到端 Responses：多步工具调用后签名块可解析并回传', async () => {
  const captured = []
  await withServer(({ req, res, body }) => {
    if (!req.url.endsWith('/responses')) { jsonError(res, 404, 'not responses'); return }
    captured.push(body)
    sseHead(res)
    const hasToolOutput = Array.isArray(body.input) && body.input.some((x) => x && x.type === 'function_call_output')
    if (!hasToolOutput) {
      sseSend(res, { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } })
      sseSend(res, { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: '先看看目录' })
      sseSend(res, { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_one' } })
      sseSend(res, { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r1', name: 'list_files', arguments: '' } })
      sseSend(res, { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"path":"."}' })
      sseSend(res, { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r1', name: 'list_files', arguments: '{"path":"."}' } })
      sseSend(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } } } })
    } else {
      sseSend(res, { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_2' } })
      sseSend(res, { type: 'response.reasoning_summary_text.delta', item_id: 'rs_2', summary_index: 0, delta: '确认完成' })
      sseSend(res, { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_2', encrypted_content: 'enc_two' } })
      sseSend(res, { type: 'response.output_text.delta', output_index: 1, delta: '目录已确认完成' })
      sseSend(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 120, output_tokens: 8, input_tokens_details: { cached_tokens: 60 } } } })
    }
    sseDone(res)
  }, async ({ base }) => {
    const cfg = cfgFor({ protocol: 'openai-responses', baseUrl: base })
    const session = newSession([{ role: 'user', content: 'Responses 端到端测试' }])
    const { events, value } = await runTurnEvents(session, cfg)
    assert.equal(value.reason, 'stop')
    assert.equal(captured.length, 2)
    const replayed = captured[1].input.find((x) => x.type === 'reasoning' && x.id === 'rs_1')
    assert.ok(replayed && replayed.encrypted_content === 'enc_one')
    assert.equal(replayed.summary?.[0]?.text, '先看看目录')
    const assistants = session.messages.filter((m) => m.role === 'assistant')
    const first = assistants.find((m) => Array.isArray(m.tool_calls) && m.tool_calls.length)
    assert.ok(first && first.reasoningBlocks?.length === 1)
    const sig1 = JSON.parse(first.reasoningBlocks[0].signature)
    assert.deepEqual(sig1, { id: 'rs_1', encrypted_content: 'enc_one' })
    assert.equal(first.reasoningBlocks[0].text, '先看看目录')
    const final = assistants.find((m) => String(m.content).includes('目录已确认完成'))
    assert.ok(final && final.reasoningBlocks?.length === 1)
    assert.deepEqual(JSON.parse(final.reasoningBlocks[0].signature), { id: 'rs_2', encrypted_content: 'enc_two' })
    const ctx = context.contextMessagesOf(session, true)
    assert.ok(ctx.some((m) => Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length))
    const body = llm.buildResponsesBody({ profile: activeProfile(cfg), messages: ctx, systemParts: ['固定系统'] })
    const items = body.input.filter((x) => x.type === 'reasoning')
    assert.deepEqual(items.map((x) => [x.id, x.encrypted_content]), [['rs_1', 'enc_one'], ['rs_2', 'enc_two']])
    assert.ok(events.some((e) => e.event === 'done' && e.data.reason === 'stop'))
  })
})

test('D 端到端 Gemini：多步工具调用后 thoughtSignature 回传且分片不重复', async () => {
  const captured = []
  await withServer(({ res, body }) => {
    captured.push(body)
    sseHead(res)
    const hasFunctionResponse = JSON.stringify(body.contents || []).includes('functionResponse')
    if (!hasFunctionResponse) {
      sseSend(res, { candidates: [{ content: { parts: [{ text: '先查目录', thought: true, thoughtSignature: 'gsig_one' }] } }] })
      sseSend(res, { candidates: [{ content: { parts: [{ functionCall: { name: 'list_files', args: { path: '.' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 20 } })
    } else {
      sseSend(res, { candidates: [{ content: { parts: [{ text: '确认完成', thought: true, thoughtSignature: 'gsig_two' }, { text: '目录已确认' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 8, cachedContentTokenCount: 50 } })
    }
    sseDone(res)
  }, async ({ origin }) => {
    const cfg = cfgFor({ protocol: 'gemini', baseUrl: origin + '/v1beta' })
    const session = newSession([{ role: 'user', content: 'Gemini 端到端测试' }])
    const { value } = await runTurnEvents(session, cfg)
    assert.equal(value.reason, 'stop')
    assert.equal(captured.length, 2)
    assert.ok(JSON.stringify(captured[1]).includes('gsig_one'), '第二次请求应回传 Gemini 思考签名')
    const assistants = session.messages.filter((m) => m.role === 'assistant')
    const first = assistants.find((m) => Array.isArray(m.tool_calls) && m.tool_calls.length)
    assert.ok(first && first.reasoningBlocks?.[0]?.signature === 'gsig_one')
    const final = assistants.find((m) => String(m.content).includes('目录已确认'))
    assert.ok(final && final.reasoningBlocks?.[0]?.signature === 'gsig_two')
    const ctx = context.contextMessagesOf(session, true)
    const body = llm.buildGeminiBody({ profile: activeProfile(cfg), messages: ctx, systemParts: ['固定系统'] })
    const modelParts = body.contents.filter((c) => c.role === 'model').flatMap((c) => c.parts)
    assert.ok(modelParts.some((p) => p.thought && p.text === '先查目录' && p.thoughtSignature === 'gsig_one'))
    assert.ok(modelParts.some((p) => p.thought && p.text === '确认完成' && p.thoughtSignature === 'gsig_two'))
    assert.ok(modelParts.some((p) => p.functionCall && p.functionCall.name === 'list_files'))
  })
})

test('K Gemini 无 id 函数调用分片使用稳定 key，不生成重复调用', async () => {
  let round = 0
  await withServer(({ res }) => {
    round += 1
    sseHead(res)
    if (round === 1) {
      const call = (path) => ({ functionCall: { name: 'read_file', args: { path } } })
      sseSend(res, { candidates: [{ content: { parts: [call('a.txt')] } }] })
      sseSend(res, { candidates: [{ content: { parts: [call('a.txt')] } }] })
      sseSend(res, { candidates: [{ content: { parts: [call('a.txt'), call('b.txt')] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })
    } else {
      sseSend(res, { candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'c.txt' } } }] } }] })
      sseSend(res, { candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'd.txt' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })
    }
    sseDone(res)
  }, async ({ base }) => {
    const profile = profileOf('gemini', base.replace(/\/v1$/, '/v1beta'))
    const first = await collectStream({ profile, messages: [{ role: 'user', content: 'k1' }] })
    assert.equal(first.error, null)
    const calls1 = first.events.filter((e) => e.type === 'tool-call-delta')
    assert.equal(calls1.length, 2, '重复分片应合并为 2 个调用')
    assert.equal(new Set(calls1.map((e) => e.index)).size, 2)
    assert.deepEqual(calls1.map((e) => e.args).sort(), ['{"path":"a.txt"}', '{"path":"b.txt"}'])
    assert.equal(new Set(calls1.map((e) => e.id)).size, 2)

    const second = await collectStream({ profile, messages: [{ role: 'user', content: 'k2' }] })
    assert.equal(second.error, null)
    const calls2 = second.events.filter((e) => e.type === 'tool-call-delta')
    assert.equal(calls2.length, 2, '逐片递增的同名调用不应因槽位位置相同被合并')
    assert.deepEqual(calls2.map((e) => e.args).sort(), ['{"path":"c.txt"}', '{"path":"d.txt"}'])
  })
})

test('C Responses incomplete：max_output_tokens 记 length/usage，其他原因非重试错误', async () => {
  let round = 0
  await withServer(({ res }) => {
    round += 1
    sseHead(res)
    sseSend(res, { type: 'response.output_text.delta', delta: '部分正文' })
    if (round === 1) {
      sseSend(res, { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 11, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } } } })
    } else {
      sseSend(res, { type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' }, usage: { input_tokens: 11, output_tokens: 4 } } })
    }
    sseDone(res)
  }, async ({ base }) => {
    const profile = profileOf('openai-responses', base)
    const ok = await collectStream({ profile, messages: [{ role: 'user', content: 'incomplete-max' }] })
    assert.equal(ok.error, null)
    assert.ok(ok.events.some((e) => e.type === 'content-delta' && e.text === '部分正文'))
    const done = ok.events.find((e) => e.type === 'done')
    assert.equal(done.finishReason, 'length')
    assert.equal(done.usage.input_tokens, 11)
    assert.equal(done.usage.output_tokens, 4)
    assert.equal(done.usage.input_tokens_details.cached_tokens, 3)

    const bad = await collectStream({ profile, messages: [{ role: 'user', content: 'incomplete-filter' }] })
    assert.ok(bad.error)
    assert.match(bad.error.message, /content_filter/)
    assert.equal(bad.error.retryable, false, '内容安全终止不得被自动化无限重试')
  })
})

test('C Gemini 终止原因：SAFETY/RECITATION/OTHER 与 promptFeedback 非重试错误，空响应可重试', async () => {
  let round = 0
  await withServer(({ res }) => {
    round += 1
    sseHead(res)
    if (round === 1) sseSend(res, { candidates: [{ content: { parts: [{ text: '部分' }] }, finishReason: 'SAFETY' }] })
    else if (round === 2) sseSend(res, { candidates: [{ content: { parts: [{ text: '部分' }] }, finishReason: 'RECITATION' }] })
    else if (round === 3) sseSend(res, { candidates: [{ content: { parts: [{ text: '部分' }] }, finishReason: 'OTHER' }] })
    else if (round === 4) sseSend(res, { promptFeedback: { blockReason: 'SAFETY' } })
    else if (round === 5) sseSend(res, { candidates: [] })
    else sseSend(res, { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] })
    sseDone(res)
  }, async ({ base }) => {
    const profile = profileOf('gemini', base.replace(/\/v1$/, '/v1beta'))
    for (const [n, re] of [[1, /SAFETY/], [2, /RECITATION/], [3, /OTHER/], [4, /prompt blocked: SAFETY/]]) {
      const r = await collectStream({ profile, messages: [{ role: 'user', content: 'g' + n }] })
      assert.ok(r.error, `第 ${n} 次应报错`)
      assert.match(r.error.message, re)
      assert.equal(r.error.retryable, false)
    }
    for (const n of [5, 6]) {
      const r = await collectStream({ profile, messages: [{ role: 'user', content: 'g' + n }] })
      assert.ok(r.error && /空响应/.test(r.error.message), `第 ${n} 次空响应应报错`)
      assert.notEqual(r.error.retryable, false, '空响应应可重试')
    }
  })
})

test('C 流结束无正文无工具：OpenAI/Responses/Anthropic 报可重试空响应；仅 reasoning 合法完成', async () => {
  await withServer(({ req, res, body }) => {
    if (req.url.endsWith('/chat/completions')) {
      sseHead(res)
      if (JSON.stringify(body.messages || []).includes('reasoning-only')) {
        sseSend(res, { choices: [{ delta: { reasoning_content: '只想不说' }, finish_reason: null }] })
        sseSend(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 3 } } })
        sseDone(res)
        return
      }
      sseSend(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 0 } })
      sseDone(res)
    } else if (req.url.endsWith('/responses')) {
      sseHead(res)
      sseSend(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 0 } } })
      sseDone(res)
    } else if (req.url.endsWith('/v1/messages')) {
      sseHead(res)
      sseSend(res, { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } })
      sseSend(res, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } })
      sseSend(res, { type: 'message_stop' })
    } else jsonError(res, 404, 'unexpected path')
  }, async ({ origin }) => {
    const openai = profileOf('openai', origin + '/v1')
    const r1 = await collectStream({ profile: openai, messages: [{ role: 'user', content: 'empty' }] })
    assert.ok(r1.error && /空响应/.test(r1.error.message))
    assert.notEqual(r1.error.retryable, false)

    const r2 = await collectStream({ profile: profileOf('openai-responses', origin + '/v1'), messages: [{ role: 'user', content: 'empty' }] })
    assert.ok(r2.error && /空响应/.test(r2.error.message))
    assert.notEqual(r2.error.retryable, false)

    const r3 = await collectStream({ profile: profileOf('anthropic', origin), messages: [{ role: 'user', content: 'empty' }] })
    assert.ok(r3.error && /空响应/.test(r3.error.message))
    assert.notEqual(r3.error.retryable, false)

    const r4 = await collectStream({ profile: openai, messages: [{ role: 'user', content: 'reasoning-only' }] })
    assert.equal(r4.error, null)
    assert.ok(r4.events.some((e) => e.type === 'reasoning-delta' && e.text === '只想不说'))
    assert.ok(r4.events.some((e) => e.type === 'done'))
  })
})

test('A 普通会话/定时任务 500 自动重试恢复；401 不重试', async () => {
  let hits = 0
  await withServer(({ res, body }) => {
    if (isSummary(body)) return sseText(res, '摘要')
    hits += 1
    if (hits === 1) return jsonError(res, 500, 'upstream overloaded')
    return sseText(res, '重试后恢复')
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '定时任务重试' }])
    const { events, value } = await runTurnEvents(session, cfg, { scheduled: true })
    assert.equal(value.reason, 'stop')
    assert.equal(hits, 2)
    assert.ok(events.some((e) => e.event === 'audit' && /第 1 次重试/.test(e.data.text)))
    assert.ok(!events.some((e) => e.event === 'audit' && /自动化任务不会停止/.test(e.data.text)))
    assert.ok(session.messages.some((m) => m.role === 'assistant' && m.content.includes('重试后恢复')))
  })

  let hits401 = 0
  await withServer(({ res }) => {
    hits401 += 1
    jsonError(res, 401, 'invalid api key')
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '401不重试' }])
    let caught = null
    try { await runTurnEvents(session, cfg) } catch (e) { caught = e }
    assert.ok(caught)
    assert.match(caught.message, /401/)
    assert.equal(hits401, 1)
  })
})

test('A 非自动化瞬时错误最多重试 3 次；默认退避非 0', async () => {
  let hits = 0
  await withServer(({ res }) => { hits += 1; jsonError(res, 503, 'unavailable') }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '持续503' }])
    let caught = null
    try { await runTurnEvents(session, cfg) } catch (e) { caught = e }
    assert.ok(caught)
    assert.match(caught.message, /已重试 3 次/)
    assert.equal(hits, 4, '首次 + 3 次重试')
  })

  const saved = process.env.TY_MODEL_RETRY_MS
  delete process.env.TY_MODEL_RETRY_MS
  let hitsDelay = 0
  try {
    await withServer(({ res }) => {
      hitsDelay += 1
      if (hitsDelay === 1) jsonError(res, 500, 'retry with default backoff')
      else sseText(res, '默认退避后恢复')
    }, async ({ base }) => {
      const cfg = cfgFor({ baseUrl: base })
      const session = newSession([{ role: 'user', content: '默认退避' }])
      const t0 = Date.now()
      const { value } = await runTurnEvents(session, cfg)
      const elapsed = Date.now() - t0
      assert.equal(value.reason, 'stop')
      assert.equal(hitsDelay, 2)
      assert.ok(elapsed >= 400, `非自动化默认退避应有非 0 延迟，实际 ${elapsed}ms`)
    })
  } finally {
    process.env.TY_MODEL_RETRY_MS = saved
  }
})

test('A 非自动化超时（空闲看门狗）后重试恢复', async () => {
  const saved = process.env.TY_MODEL_IDLE_TIMEOUT_MS
  process.env.TY_MODEL_IDLE_TIMEOUT_MS = '80'
  let hits = 0
  try {
    await withServer(({ res }) => {
      hits += 1
      if (hits === 1) { sseStall(res); return }
      sseText(res, '超时后恢复')
    }, async ({ base }) => {
      const cfg = cfgFor({ baseUrl: base })
      const session = newSession([{ role: 'user', content: '超时重试' }])
      const { events, value } = await runTurnEvents(session, cfg)
      assert.equal(value.reason, 'stop')
      assert.equal(hits, 2)
      assert.ok(events.some((e) => e.event === 'audit' && /暂时异常/.test(e.data.text)))
      assert.ok(session.messages.some((m) => m.role === 'assistant' && m.content.includes('超时后恢复')))
    })
  } finally {
    if (saved === undefined) delete process.env.TY_MODEL_IDLE_TIMEOUT_MS
    else process.env.TY_MODEL_IDLE_TIMEOUT_MS = saved
  }
})

test('A 非自动化上下文超限强制压缩一次后恢复；持续超限停止', async () => {
  let mainHits = 0
  let summaryHits = 0
  let secondBody = null
  await withServer(({ res, body }) => {
    if (isSummary(body)) { summaryHits += 1; return sseText(res, '【摘要】旧历史已压缩') }
    mainHits += 1
    if (mainHits === 1) return jsonError(res, 400, 'maximum context length exceeded')
    secondBody = body
    return sseText(res, '压缩后继续完成')
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const history = []
    for (let i = 0; i < 4; i += 1) {
      history.push({ role: 'user', content: `历史问题${i} ` + '中'.repeat(300) })
      history.push({ role: 'assistant', content: `历史回答${i} ` + '答'.repeat(300) })
    }
    history.push({ role: 'user', content: '当前任务' })
    const session = newSession(history)
    const { events, value } = await runTurnEvents(session, cfg)
    assert.equal(value.reason, 'stop')
    assert.equal(summaryHits, 1)
    assert.equal(mainHits, 2)
    assert.ok(events.some((e) => e.event === 'audit' && /强制压缩/.test(e.data.text)))
    assert.ok(session.context?.compactedThrough > 0)
    assert.ok(session.context.summary.includes('旧历史已压缩'))
    assert.ok(JSON.stringify(secondBody).includes('旧历史已压缩'), '压缩摘要注入后续请求')
    assert.ok(session.messages.some((m) => m.role === 'assistant' && m.content.includes('压缩后继续完成')))
  })

  let persistentMain = 0
  let persistentSummary = 0
  await withServer(({ res, body }) => {
    if (isSummary(body)) { persistentSummary += 1; return sseText(res, '【摘要】再次压缩也无效') }
    persistentMain += 1
    jsonError(res, 400, 'maximum context length exceeded')
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const history = []
    for (let i = 0; i < 4; i += 1) {
      history.push({ role: 'user', content: `持续超限问题${i} ` + '中'.repeat(300) })
      history.push({ role: 'assistant', content: `持续超限回答${i} ` + '答'.repeat(300) })
    }
    history.push({ role: 'user', content: '当前任务' })
    const session = newSession(history)
    let caught = null
    try { await runTurnEvents(session, cfg) } catch (e) { caught = e }
    assert.ok(caught)
    assert.match(caught.message, /上下文持续超限/)
    assert.equal(persistentMain, 2, '强制压缩只重试一次，不无限压缩')
    assert.equal(persistentSummary, 1)
  })
})

test('A 自动化模式保留持续重试（超过非自动化 3 次上限仍继续）', async () => {
  let hits = 0
  await withServer(({ res, body }) => {
    if (isSummary(body)) return sseText(res, '摘要')
    hits += 1
    if (hits <= 4) return jsonError(res, 500, 'automation retry')
    sseTools(res, [{ id: 'auto_finish', name: 'finish_automation', args: { summary: '自动化持续重试完成' } }])
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '自动化重试' }])
    const { events, value } = await runTurnEvents(session, cfg, { automation: true })
    assert.equal(value.reason, 'automation-complete')
    assert.equal(hits, 5)
    assert.ok(events.some((e) => e.event === 'audit' && /自动化任务不会停止/.test(e.data.text)))
    assert.ok(session.messages.some((m) => m.role === 'assistant' && m.content.includes('自动化持续重试完成')))
  })
})

test('A/B 子助手 500/超时/上下文超限恢复与有界重试，多 tool 结果不被切开', async () => {
  let hits = 0
  await withServer(({ res }) => {
    hits += 1
    if (hits === 1) return jsonError(res, 500, 'sub transient')
    return sseText(res, '子任务500恢复完成')
  }, async ({ base }) => {
    const profile = profileOf('openai', base)
    const { events, value } = await runSubEvents(profile)
    assert.equal(value.ok, true)
    assert.match(value.report, /子任务500恢复完成/)
    assert.equal(hits, 2)
    assert.ok(events.some((e) => e.event === 'audit' && /第 1 次重试/.test(e.data.text)))
  })

  const saved = process.env.TY_MODEL_IDLE_TIMEOUT_MS
  process.env.TY_MODEL_IDLE_TIMEOUT_MS = '80'
  let timeoutHits = 0
  try {
    await withServer(({ res }) => {
      timeoutHits += 1
      if (timeoutHits === 1) { sseStall(res); return }
      sseText(res, '子任务超时恢复完成')
    }, async ({ base }) => {
      const { value } = await runSubEvents(profileOf('openai', base))
      assert.equal(value.ok, true)
      assert.match(value.report, /子任务超时恢复完成/)
      assert.equal(timeoutHits, 2)
    })
  } finally {
    if (saved === undefined) delete process.env.TY_MODEL_IDLE_TIMEOUT_MS
    else process.env.TY_MODEL_IDLE_TIMEOUT_MS = saved
  }

  let boundedHits = 0
  await withServer(({ res }) => { boundedHits += 1; jsonError(res, 500, 'sub always 500') }, async ({ base }) => {
    const { value } = await runSubEvents(profileOf('openai', base))
    assert.equal(value.ok, false)
    assert.match(value.report, /已重试 3 次/)
    assert.equal(boundedHits, 4)
  })

  let subRound = 0
  let summaryHits = 0
  const subRequests = []
  await withServer(({ res, body }) => {
    if (isSummary(body)) { summaryHits += 1; return sseText(res, '【子任务摘要】旧步骤已压缩') }
    subRequests.push(body)
    subRound += 1
    const toolCount = (body.messages || []).filter((m) => m.role === 'tool').length
    if (toolCount === 0) return sseTools(res, [{ id: 'g1', name: 'list_files', args: { path: '.' } }])
    if (toolCount === 1) return sseTools(res, [
      { id: 'm1', name: 'list_files', args: { path: '.' } },
      { id: 'm2', name: 'list_files', args: { path: '.' } },
    ])
    if (subRound === 3) return jsonError(res, 400, 'maximum context length exceeded')
    return sseText(res, '子任务上下文恢复完成')
  }, async ({ base }) => {
    const { events, value } = await runSubEvents(profileOf('openai', base))
    assert.equal(value.ok, true)
    assert.match(value.report, /子任务上下文恢复完成/)
    assert.equal(subRound, 4)
    assert.equal(summaryHits, 1)
    assert.ok(events.some((e) => e.event === 'audit' && /强制压缩/.test(e.data.text)))
    const finalRequest = subRequests[subRequests.length - 1]
    const msgs = finalRequest.messages || []
    const assistant = msgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length === 2)
    assert.ok(assistant, '保留最后完整消息组的 assistant(tool_calls)')
    const ids = assistant.tool_calls.map((tc) => tc.id).sort()
    assert.deepEqual(ids, ['m1', 'm2'])
    const toolIds = msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id).sort()
    assert.deepEqual(toolIds, ['m1', 'm2'], '多 tool 结果必须与 assistant(tool_calls) 一起保留')
    const firstNonSystem = msgs.find((m) => m.role !== 'system')
    assert.equal(firstNonSystem.role, 'user', '保留段不能以孤儿 tool 开头')
  })

  let autoRound = 0
  let autoSummaryHits = 0
  const autoBodies = []
  await withServer(({ res, body }) => {
    if (isSummary(body)) { autoSummaryHits += 1; return sseText(res, '【子任务自动摘要】沿用主会话阈值') }
    if (isSub(body)) autoBodies.push(body)
    autoRound += 1
    if (autoRound === 1) return sseTools(res, [{ id: 'a1', name: 'write_file', args: { path: 'auto-big.txt', content: 'x'.repeat(4000) } }])
    if (autoRound === 2) return sseTools(res, [{ id: 'a2', name: 'list_files', args: { path: '.' } }])
    return sseText(res, '子任务继承主会话自动压缩完成')
  }, async ({ base }) => {
    const { events, value } = await runSubEvents(profileOf('openai', base, { contextWindow: 600 }), {
      contextCfg: { autoCompact: true, compactPercent: 60 },
    })
    assert.equal(value.ok, true)
    assert.match(value.report, /子任务继承主会话自动压缩完成/)
    assert.equal(autoSummaryHits, 1, '子任务按主会话压缩配置与阈值自动压缩')
    assert.ok(events.some((e) => e.event === 'audit' && /子任务上下文已自动压缩/.test(e.data.text) && /阈值 60%/.test(e.data.text)))
    const lastSys = String(autoBodies[autoBodies.length - 1].messages?.[0]?.content || '')
    assert.ok(lastSys.includes('【子任务上下文压缩摘要 · 第 1 次】') && lastSys.includes('【子任务自动摘要】'), lastSys)
  })

  const turnId = 'turn-subtemp'
  const parentTempDir = ensureTurnTempDir(wsDir, 's-v8-sub', turnId)
  const seenTemp = []
  let tempHits = 0
  await withServer(({ res, body }) => {
    if (isSummary(body)) return sseText(res, '摘要')
    seenTemp.push(body)
    tempHits += 1
    if (tempHits === 1) return sseTools(res, [{ id: 'tmp1', name: 'run_powershell', args: { command: "Set-Content -LiteralPath \"$env:TEMP\\junk.txt\" -Value 'x'; Write-Output $env:TEMP" } }])
    return sseText(res, '子任务临时文件清理完成')
  }, async ({ base }) => {
    const { value } = await runSubEvents(profileOf('openai', base), {
      permissionOptions: { tempDir: parentTempDir, requestPermission: async () => true },
    })
    assert.equal(value.ok, true)
    assert.match(value.report, /子任务临时文件清理完成/)
    const subSnap = String(seenTemp[0].messages?.find((m) => m.role === 'user')?.content || '')
    assert.ok(subSnap.includes(join(parentTempDir, 'sub-')), '子任务运行时快照（用户消息侧）标明独立的子任务临时目录')
    assert.ok(subSnap.includes('子任务结束自动清除'), '子任务提示应说明结束自动清除')
    assert.deepEqual(readdirSync(parentTempDir), [], '子任务结束后应清掉自己的临时子目录，不等待主轮次')
    const saved = JSON.parse(readFileSync(value.transcriptPath, 'utf8'))
    assert.ok(saved.tempDir.startsWith(join(parentTempDir, 'sub-')))
    assert.ok(saved.tempCleaned >= 1)
  })
  cleanTurnTempDir(wsDir, 's-v8-sub', turnId)
  assert.ok(!existsSync(parentTempDir), '主轮次收尾后临时目录整体清除')
})

test('G 非自动化派单子任务 ok=false 立即停止并询问用户；自动化继续换方法', async () => {
  let mainHits = 0
  let subHits = 0
  const domain = resolveDomain('通用办公')
  const dispatchCall = [{ id: 'd_v8', name: 'dispatch_task', args: { domain: domain.name, title: '失败透传子任务', task: '返回401', approvedExecution: true } }]
  await withServer(({ res, body }) => {
    if (isSub(body)) { subHits += 1; return jsonError(res, 401, 'sub unauthorized') }
    mainHits += 1
    if (mainHits === 1) return sseTools(res, dispatchCall)
    return sseText(res, '不应继续请求主模型')
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '子任务失败透传' }])
    const { events, value } = await runTurnEvents(session, cfg)
    assert.equal(value.reason, 'needs-user')
    assert.equal(mainHits, 1, '子任务失败且非待确认时主助手不得继续请求模型')
    assert.equal(subHits, 1)
    const text = events.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
    assert.ok(text.includes('失败透传子任务') && text.includes('需要你确认下一步'), text)
    assert.ok(session.messages.some((m) => m.role === 'tool' && m.name === 'dispatch_task' && m.content.includes('未完成')))
    assert.ok(events.some((e) => e.event === 'done' && e.data.reason === 'needs-user'))
  })

  let autoMain = 0
  let autoSub = 0
  await withServer(({ res, body }) => {
    if (isSub(body)) { autoSub += 1; return jsonError(res, 401, 'sub unauthorized') }
    autoMain += 1
    if (autoMain === 1) return sseTools(res, dispatchCall)
    return sseTools(res, [{ id: 'auto_after_fail', name: 'finish_automation', args: { summary: '换方法后自动化完成' } }])
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '自动化子任务失败不停止' }])
    const { events, value } = await runTurnEvents(session, cfg, { automation: true })
    assert.equal(value.reason, 'automation-complete')
    assert.equal(autoMain, 2, '自动化下子任务失败后主助手继续换方法')
    assert.equal(autoSub, 1)
    assert.ok(!events.some((e) => e.event === 'segment' && /需要你确认下一步/.test(String(e.data.text || ''))))
  })
})

test('H 非自动化下 finish_automation 不作为结束工具，走未知工具结果', async () => {
  let hits = 0
  await withServer(({ res }) => {
    hits += 1
    if (hits === 1) return sseTools(res, [{ id: 'fake_finish', name: 'finish_automation', args: { summary: '不应被识别为完成' } }])
    return sseText(res, '正常完成')
  }, async ({ base }) => {
    const cfg = cfgFor({ baseUrl: base })
    const session = newSession([{ role: 'user', content: '普通会话幻觉工具测试' }])
    const { events, value } = await runTurnEvents(session, cfg)
    assert.equal(value.reason, 'stop')
    assert.equal(hits, 2)
    const toolMsg = session.messages.find((m) => m.role === 'tool' && m.name === 'finish_automation')
    assert.ok(toolMsg && toolMsg.content.includes('未知工具'))
    assert.ok(!session.messages.some((m) => m.role === 'assistant' && String(m.content).includes('不应被识别为完成')))
    assert.ok(events.some((e) => e.event === 'segment' && e.data.text === '正常完成'))
  })
})

test('子任务结束必须有正文：只推理无正文先提醒补正文，补出正文才完成；连续缺失判失败', async () => {
  const reasoningOnly = (res) => {
    sseHead(res)
    sseSend(res, { choices: [{ delta: { reasoning_content: '只想不说' }, finish_reason: null }] })
    sseSend(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })
    sseDone(res)
  }
  let hits = 0
  let reminded = false
  await withServer(({ res, body }) => {
    hits += 1
    if (JSON.stringify(body.messages || []).includes('尚未给出正文结论')) reminded = true
    if (hits <= 2) return reasoningOnly(res)
    return sseText(res, '正文结论：任务已完成，交付文件在 输出/result.txt。')
  }, async ({ base }) => {
    const { events, value } = await runSubEvents(profileOf('openai', base), { sessionId: 's-v8-body-ok' })
    assert.equal(hits, 3, '连续两次缺正文被提醒后重试')
    assert.equal(reminded, true)
    assert.equal(value.ok, true)
    assert.match(value.report, /正文结论：任务已完成/)
    assert.ok(events.some((e) => e.event === 'audit' && /缺少正文结论/.test(e.data.text)))
    const tr = JSON.parse(readFileSync(join(dataDir, 'subtasks', 's-v8-body-ok', value.taskId + '.json'), 'utf8'))
    assert.match(tr.finalText, /正文结论：任务已完成/)
  })

  let hits2 = 0
  await withServer(({ res }) => { hits2 += 1; return reasoningOnly(res) }, async ({ base }) => {
    const { value } = await runSubEvents(profileOf('openai', base), { sessionId: 's-v8-body-empty' })
    assert.equal(hits2, 3, '提醒两次仍无正文则判失败，不会空正文当成完成')
    assert.equal(value.ok, false)
    assert.match(value.report, /子任务未正常完成：子任务结束时没有正文结论/)
    const tr = JSON.parse(readFileSync(join(dataDir, 'subtasks', 's-v8-body-empty', value.taskId + '.json'), 'utf8'))
    assert.match(tr.lastError, /没有正文结论/)
    assert.match(tr.finalText, /子任务结束时没有正文结论/)
  })
})

after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

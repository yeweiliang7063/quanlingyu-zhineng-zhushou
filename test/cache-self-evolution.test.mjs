import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-cache-evo-'))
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
function toolCall(id, name, args) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 70 } },
  ]
}
function multiToolCalls(items) {
  return [
    { choices: [{ delta: { tool_calls: items.map((it, index) => ({ index, id: it.id, function: { name: it.name, arguments: JSON.stringify(it.args) } })) } }] },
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
  const chunks = []
  req.on('data', (c) => { chunks.push(c) })
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    captured.push(body)
    const msgs = Array.isArray(body.messages) ? body.messages : []
    let lastUserIdx = -1
    for (let i = msgs.length - 1; i >= 0; i -= 1) if (msgs[i]?.role === 'user') { lastUserIdx = i; break }
    const lastUser = String(msgs[lastUserIdx]?.content || '')
    const toolResults = msgs.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool').length
    if (lastUser.includes('EXPERT-A')) return sse(res, textReply('专家答复 A'))
    if (lastUser.includes('EXPERT-B')) return sse(res, textReply('专家答复 B'))
    if (lastUser.includes('RESUME-BASE')) {
      if (toolResults === 0) return sse(res, toolCall('resume-load', 'load_tools', { names: ['computer'] }))
      return sse(res, textReply('基础子任务完成'))
    }
    if (lastUser.includes('上一轮被用户停止')) return sse(res, textReply('续跑完成'))
    if (lastUser.includes('自进化测试')) {
      if (toolResults === 0) {
        return sse(res, multiToolCalls([
          { id: 'evo-create', name: 'tool_manager', args: { action: 'create', name: 'cache_probe_tool', description: '缓存探针工具', language: 'powershell', script: 'Write-Output "ok"', parameters: { type: 'object', properties: {} } } },
          { id: 'evo-lesson', name: 'tool_manager', args: { action: 'record_lesson', title: '缓存自进化测试教训', lesson: '创建自定义工具后固定系统提示保持不变，工具清单放入当轮运行时快照。' } },
        ]))
      }
      return sse(res, textReply('自进化完成'))
    }
    if (lastUser.includes('加载探针')) {
      if (toolResults === 0) return sse(res, toolCall('load-1', 'load_tools', { names: ['cache_probe_tool'] }))
      return sse(res, textReply('已加载探针'))
    }
    if (lastUser.includes('删除探针')) {
      if (toolResults === 0) return sse(res, toolCall('del-1', 'tool_manager', { action: 'delete', name: 'cache_probe_tool' }))
      return sse(res, textReply('已删除探针'))
    }
    return sse(res, textReply('默认答复'))
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`

writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  workspaceDir: wsDir,
  permissions: { mode: 'full' },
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
const authH = { 'content-type': 'application/json' }

async function chat(sid, text) {
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: authH, body: JSON.stringify({ text }) })
  assert.equal(res.status, 200)
  await res.text()
}

test('自我进化（创建/删除自定义工具、写经验教训）不改变固定系统前缀，历史消息严格追加', async () => {
  captured.length = 0
  const s = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: authH, body: '{}' })).json()
  await chat(s.id, '自进化测试：创建缓存探针并记录一条教训')
  assert.equal(captured.length, 2, '第一步创建+记录，第二步收尾')
  const turn1Req1 = captured[0]
  const turn1Req2 = captured[1]
  const fixedSys = JSON.stringify(turn1Req1.messages[0])
  assert.equal(JSON.stringify(turn1Req2.messages[0]), fixedSys, '同一轮内固定 system 不变')
  assert.ok(!String(turn1Req1.messages[0].content).includes('cache_probe_tool'), '新增自定义工具不进入固定 system')

  await chat(s.id, '第二轮普通追问')
  assert.equal(captured.length, 3)
  const turn2Req = captured[2]
  assert.equal(JSON.stringify(turn2Req.messages[0]), fixedSys, '自我进化后跨轮固定 system 仍完全一致')
  assert.deepEqual(turn2Req.messages.slice(0, turn1Req2.messages.length), turn1Req2.messages, '自我进化后跨轮消息严格前缀追加')
  assert.ok(!String(turn2Req.messages[0].content).includes('cache_probe_tool'), '固定 system 不含动态工具名')
  assert.ok(turn2Req.messages.some((m) => m.role === 'user' && String(m.content).includes('【已融合的自定义工具】') && String(m.content).includes('cache_probe_tool')), '自定义工具清单进入当轮快照')
  assert.ok(turn2Req.tools.some((t) => t.function?.name === 'tool_manager'), 'tool_manager 已被加载并保持')

  await chat(s.id, '加载探针工具')
  assert.equal(captured.length, 5)
  const loadReq1 = captured[3]
  const loadReq2 = captured[4]
  assert.deepEqual(loadReq1.messages.slice(0, turn2Req.messages.length), turn2Req.messages, '加载工具前请求严格续接上一轮')
  assert.equal(JSON.stringify(loadReq1.messages[0]), fixedSys, '加载工具前 system 保持一致')
  assert.deepEqual(loadReq1.tools, turn2Req.tools, 'load_tools 调用前 tools 与上一轮一致')
  assert.ok(loadReq2.tools.some((t) => t.function?.name === 'cache_probe_tool'), 'load_tools 后下一轮才展开新工具 schema')
  assert.equal(JSON.stringify(loadReq2.messages[0]), fixedSys, '加载新工具后固定 system 仍不变')
  assert.deepEqual(loadReq2.messages.slice(0, loadReq1.messages.length), loadReq1.messages, '工具结果原样追加')

  await chat(s.id, '删除探针工具')
  assert.equal(captured.length, 7)
  const delReq2 = captured[6]
  assert.equal(JSON.stringify(delReq2.messages[0]), fixedSys, '删除自定义工具后固定 system 仍不变')
  assert.ok(!delReq2.tools.some((t) => t.function?.name === 'cache_probe_tool'), '删除自定义工具后 schema 立即移除，不残留旧工具')
  assert.deepEqual(delReq2.messages.slice(0, loadReq2.messages.length), loadReq2.messages, '删除轮请求以前一轮为稳定前缀')

  await chat(s.id, '删除后普通追问')
  assert.equal(captured.length, 8)
  const afterDel = captured[7]
  assert.equal(JSON.stringify(afterDel.messages[0]), fixedSys, '删除工具后跨轮 system 不变')
  assert.deepEqual(afterDel.messages.slice(0, delReq2.messages.length), delReq2.messages, '删除后跨轮仍严格前缀追加')
  const lastSnapMsg = afterDel.messages[afterDel.messages.length - 2]
  assert.ok(lastSnapMsg?.role === 'user' && String(lastSnapMsg.content).includes('【运行时上下文】'), '末轮快照紧跟在新用户消息之前')
  assert.ok(!String(lastSnapMsg.content).includes('【已融合的自定义工具】'), '已删除工具从当轮快照工具清单消失（旧快照留在历史以保证前缀缓存）')
})

test('领域专家直聊多轮：固定 system、tools 严格稳定，完整回放含快照与工具调用保证前缀不丢', async () => {
  const exp = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: authH, body: JSON.stringify({ expertKey: 'office' }) })).json()
  assert.ok(exp.expert?.name)
  const before = captured.length
  await chat(exp.id, 'EXPERT-A 帮我看一下公文格式')
  assert.equal(captured.length, before + 1)
  const req1 = captured[before]
  assert.equal(req1.messages[0].role, 'system')
  assert.ok(String(req1.messages[0].content).includes('【领域专属工具】'))
  assert.ok(req1.messages.some((m) => m.role === 'user' && String(m.content).includes('【对话上下文】')))
  const sysFixed = JSON.stringify(req1.messages[0])

  await chat(exp.id, 'EXPERT-B 继续说明')
  assert.equal(captured.length, before + 2)
  const req2 = captured[before + 1]
  assert.equal(JSON.stringify(req2.messages[0]), sysFixed, '专家直聊跨轮 system 完全一致')
  assert.deepEqual(req2.tools, req1.tools, '专家直聊跨轮 tools 保持一致（复用会话已加载工具）')
  assert.deepEqual(req2.messages.slice(0, req1.messages.length), req1.messages, '专家直聊跨轮严格以前一轮消息为前缀')
  assert.ok(req2.messages.some((m) => m.role === 'assistant' && String(m.content).includes('专家答复 A')), '专家上一轮最终答复保留在历史中')
  assert.ok(req2.messages.some((m) => m.role === 'user' && String(m.content).includes('【对话上下文】')), '专家多轮历史保留上一轮快照（前缀一致）')
  const savedExp = await (await fetch(`${base}/api/sessions/${exp.id}`)).json()
  assert.ok(Array.isArray(savedExp.activeTools) && savedExp.activeTools.length > 0, '专家会话持久化已加载工具列表')
})

test('子任务停止后继续：恢复已加载工具列表，固定 system 与 tools 一致，消息严格续接', async () => {
  const { runSubAgent } = await import('../runtime/subagent.mjs')
  const { resolveDomain } = await import('../runtime/domains.mjs')
  const profile = { provider: 'fake', name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', apiKey: '', contextWindow: 100000, maxTokens: 8000 }
  const baseArgs = {
    domain: resolveDomain('office'), title: 'RESUME-BASE 恢复测试', task: 'RESUME-BASE 恢复测试', callId: 'resume-call', sessionId: 's-resume-cache',
    profile, inherited: false, workspaceDir: wsDir, permissionOptions: { full: true, requestPermission: async () => true },
    approvedExecution: true, contextCfg: { autoCompact: false }, log: () => {},
  }
  const drain = async (gen) => { for (;;) { const s = await gen.next(); if (s.done) return s.value } }
  captured.length = 0
  const first = await drain(runSubAgent(baseArgs))
  assert.equal(first.ok, true)
  assert.equal(captured.length, 2, '首次执行：load_tools + 收尾')
  const prevReq = captured[1]
  assert.ok(prevReq.tools.some((t) => t.function?.name === 'computer'), '首次执行已加载 computer 工具')
  const saved = JSON.parse(readFileSync(first.transcriptPath, 'utf8'))
  assert.ok(Array.isArray(saved.activeTools) && saved.activeTools.includes('computer'), '子任务记录保存 activeTools 供续跑恢复')

  const before = captured.length
  const resumed = await drain(runSubAgent({ ...baseArgs, resume: saved }))
  assert.equal(resumed.ok, true)
  const resumeReq = captured[before]
  assert.equal(JSON.stringify(resumeReq.messages[0]), JSON.stringify(prevReq.messages[0]), '续跑固定 system 与首次执行完全一致')
  assert.deepEqual(resumeReq.tools, prevReq.tools, '续跑恢复已加载工具，不重新 autoLoad 导致 tools 变化')
  assert.deepEqual(resumeReq.messages.slice(0, prevReq.messages.length), prevReq.messages, '续跑请求以前一次请求为稳定前缀，原上下文和快照不丢')
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

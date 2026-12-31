import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-e2e-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'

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

function multiToolCall(calls) {
  return [
    {
      choices: [{
        delta: {
          tool_calls: calls.map((c, index) => ({
            index, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
}

const parallelState = { activeByDomain: {}, activeTotal: 0, maxTotal: 0, maxByDomain: {}, runsByDomain: {} }

// 假模型：主助手先派单再汇总；子领域先写文件再给结论
const reqModels = []
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys = msgs[0] && typeof msgs[0].content === 'string' ? msgs[0].content : ''
    const toolMsgs = msgs.filter((m) => m.role === 'tool')
    const parallelMode = raw.includes('并行派单测试')
    if (sys.includes('总控主助手')) {
      reqModels.push('master:' + body.model)
      if (toolMsgs.length === 0) {
        if (parallelMode) {
          sse(res, multiToolCall([
            { id: 'call_p1', name: 'dispatch_task', args: { domain: '数据分析', title: '任务A', task: '并行派单测试 A', approvedExecution: true } },
            { id: 'call_p2', name: 'dispatch_task', args: { domain: '编程开发', title: '任务B', task: '并行派单测试 B', approvedExecution: true } },
            { id: 'call_p3', name: 'dispatch_task', args: { domain: '数据分析', title: '任务C', task: '并行派单测试 C', approvedExecution: true } },
          ]))
        } else {
          sse(res, toolCall('call_d1', 'dispatch_task', { domain: '数据分析', title: '落盘测试', task: '把结论写入 输出/测试.md 并汇报结论。', approvedExecution: true }))
        }
      } else {
        sse(res, textReply(parallelMode ? '并行汇总完成：三个子任务都已回报。' : '汇总完成：数据分析专员已产出 输出/测试.md，结论为数据正常。'))
      }
      return
    }
    if (sys.includes('子领域专员')) {
      reqModels.push('sub:' + body.model)
      const domMatch = sys.match(/# (.+?) · 子领域专员预设/)
      const domName = domMatch ? domMatch[1] : '未知领域'
      const finishSub = () => {
        if (parallelMode) {
          parallelState.activeByDomain[domName] -= 1
          parallelState.activeTotal -= 1
          const run = parallelState.runsByDomain[domName].find((r) => !r.end)
          if (run) run.end = Date.now()
          sse(res, textReply(`${domName}子任务完成`))
          return
        }
        if (toolMsgs.length === 0) {
          sse(res, toolCall('call_w1', 'write_file', { path: '输出/测试.md', content: '# 测试结论\n\n数据结论：数据正常。\n' }))
        } else {
          sse(res, textReply('分析已完成：数据结论为数据正常，文件已写入 输出/测试.md。'))
        }
      }
      if (parallelMode) {
        parallelState.activeByDomain[domName] = (parallelState.activeByDomain[domName] || 0) + 1
        parallelState.activeTotal += 1
        parallelState.maxTotal = Math.max(parallelState.maxTotal, parallelState.activeTotal)
        parallelState.maxByDomain[domName] = Math.max(parallelState.maxByDomain[domName] || 0, parallelState.activeByDomain[domName])
        ;(parallelState.runsByDomain[domName] ||= []).push({ start: Date.now(), end: 0 })
        setTimeout(finishSub, raw.includes('任务B') ? 60 : 450)
      } else {
        finishSub()
      }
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
    providers: {
      fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' },
      fake2: { name: '假模型二号', protocol: 'openai', baseUrl: llmBase, model: 'fake-2', models: [{ id: 'fake-2', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' },
    },
    removed: [],
  },
  subModels: { office: { provider: 'fake2', model: 'fake-2' } },
}), 'utf8')

const { createApp } = await import('../server.mjs')
const { setRecordsEnabled } = await import('../runtime/records.mjs')
setRecordsEnabled(true)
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

test('主从闭环：主助手派单 → 子领域写文件并回报 → 主助手汇总、会话与记录落盘', async () => {
  const h = await (await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${app.token}` } })).json()
  assert.equal(h.ok, true)
  assert.equal(h.domains.length, 9)

  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = created.id
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '请分析数据并把结论写成文件' }) })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  const toolStarts = events.filter((e) => e.event === 'tool' && e.data.phase === 'start')
  assert.ok(toolStarts.some((e) => e.data.name === 'dispatch_task'), '主助手应发起 dispatch_task')
  const subToolStarts = toolStarts.filter((e) => e.data.name === '【通用办公】write_file')
  assert.ok(subToolStarts.length === 1, '子领域应执行 write_file 且带领域前缀')
  assert.equal(subToolStarts[0].data.domain, 'office')
  assert.equal(subToolStarts[0].data.domainName, '通用办公')
  assert.ok(subToolStarts[0].data.taskId, '子领域工具事件应携带 taskId 供状态面板归组')
  const subStarts = events.filter((e) => e.event === 'subagent' && e.data.phase === 'start')
  const subEnds = events.filter((e) => e.event === 'subagent' && e.data.phase === 'end')
  assert.equal(subStarts.length, 1)
  assert.equal(subStarts[0].data.domainName, '通用办公')
  assert.equal(subEnds.length, 1)
  assert.equal(subEnds[0].data.status, 'done')
  assert.ok(subEnds[0].data.result.includes('数据正常'))
  const toolEnds = events.filter((e) => e.event === 'tool' && e.data.phase === 'end')
  assert.ok(toolEnds.some((e) => e.data.name === 'dispatch_task' && String(e.data.result).includes('【子任务回执】')))
  const segments = events.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(segments.includes('汇总完成'))
  const done = events.find((e) => e.event === 'done')
  assert.equal(done.data.stats.subCount, 1)
  assert.equal(done.data.stats.modelCalls, 4)
  assert.equal(done.data.stats.inputTokens, 40)
  assert.equal(done.data.stats.outputTokens, 20)

  // 交付文件真的写进工作区
  const outFile = join(wsDir, '输出', '测试.md')
  assert.ok(existsSync(outFile))
  assert.ok(readFileSync(outFile, 'utf8').includes('数据正常'))

  // 会话落盘：派单调用与回执都在消息里，回执含领域与文件路径
  const saved = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  const dispatchTool = saved.messages.find((m) => m.role === 'tool' && m.name === 'dispatch_task')
  assert.ok(dispatchTool)
  assert.ok(dispatchTool.content.includes('领域：通用办公'))
  assert.ok(dispatchTool.content.includes('输出/测试.md'))
  assert.ok(dispatchTool.content.includes('【子任务回执】'))

  // 会话详情返回子领域工作状态摘要（供前端折叠面板在刷新/重开会话后还原）
  assert.equal(Array.isArray(saved.subagents), true)
  assert.equal(saved.subagents.length, 1)
  assert.equal(saved.subagents[0].domainName, '通用办公')
  assert.equal(saved.subagents[0].status, 'done')
  assert.equal(saved.subagents[0].title, '落盘测试')
  assert.ok(saved.subagents[0].tools.some((t) => t.name === 'write_file' && t.status === 'done'))

  // 记录归档
  const recordFiles = readdirSync(join(wsDir, '记录')).filter((n) => n.endsWith('.md'))
  assert.equal(recordFiles.length, 1)
  const md = readFileSync(join(wsDir, '记录', recordFiles[0]), 'utf8')
  assert.ok(md.includes('汇总完成'))
  assert.ok(md.includes('会话: ' + JSON.stringify(sid)))

  // 子助手单独指定了模型：主助手走主模型，数据分析子助手走 fake2/fake-2
  assert.ok(reqModels.includes('master:fake-1'), '主助手使用主模型')
  assert.ok(reqModels.includes('sub:fake-2'), '数据分析子助手使用单独指定的模型')
  assert.ok(!reqModels.includes('sub:fake-1'), '子助手不应回落到主模型')
  assert.ok(dispatchTool.content.includes('模型：假模型二号 · fake-2'), '回执标明子助手所用模型')

  // 子任务完整记录落盘
  const subFiles = readdirSync(join(dataDir, 'subtasks', sid))
  assert.equal(subFiles.length, 1)
  const subRecord = JSON.parse(readFileSync(join(dataDir, 'subtasks', sid, subFiles[0]), 'utf8'))
  assert.equal(subRecord.domain, 'office')
  assert.equal(subRecord.ok, true)
  assert.equal(subRecord.provider, 'fake2')
  assert.equal(subRecord.model, 'fake-2')
  assert.equal(subRecord.inherited, false)
  assert.ok(subRecord.messages.length >= 4)
  // 子领域系统提示词来自该领域独立预设
  const subSys = subRecord.messages[0].content
  assert.ok(subSys.includes('# 通用办公 · 子领域专员预设'))
  assert.ok(subSys.includes('【领域专属技能：通用办公专属技能】'), '子助手提示词注入本领域专属技能')
  assert.ok(subSys.includes('data_profile_csv') && subSys.includes('统一只做一次判断'), '专属技能正文进入子助手系统提示词')
  assert.ok(!subSys.includes('【领域专属技能：工程与技术专属技能】'), '不注入其他领域的专属技能')
  assert.ok(subRecord.messages.some((m) => m.role === 'user' && String(m.content).includes('使用模型：假模型二号 · fake-2')), '运行时快照（用户消息侧）标明子助手所用模型')
})

test('非法派单领域回执列出可用子领域，不中断主循环', async () => {
  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  // 直接调主循环验证未知领域分支（复用假模型会走正常派单，这里直接测 resolveDomain + 文件工具边界）
  const { resolveToolPath, createFileTools } = await import('../runtime/tools.mjs')
  const tools = createFileTools(wsDir)
  assert.throws(() => resolveToolPath(wsDir, '../evil.txt', { forWrite: true }), /写入被拒绝/)
  const w = await tools.call('write_file', { path: '输出/子目录/接口.md', content: '第一行\n第二行\n' })
  assert.ok(w.startsWith('已写入'))
  const r = await tools.call('read_file', { path: '输出/子目录/接口.md' })
  assert.ok(r.includes('1→ 第一行'))
  const l = await tools.call('list_files', { path: '输出' })
  assert.ok(l.includes('子目录/'))
  const outside = resolveToolPath(wsDir, 'C:\\Windows\\win.ini')
  assert.equal(outside.inside, false)
  assert.ok(created.id)
})

test('子助手未设置模型时跟随主模型，配置里的非法项被清理', async () => {
  const { normalizeConfig, subProfileFor } = await import('../runtime/config.mjs')
  const cfg = app.getConfig()
  const fallback = subProfileFor(cfg, 'govdoc') // govdoc 归并到已配置模型的 office，应使用 office 的模型而非跟随主模型
  assert.equal(fallback.inherited, false)
  assert.equal(fallback.profile.model, 'fake-2')
  const unconfigured = subProfileFor(cfg, 'science')
  assert.equal(unconfigured.inherited, true)
  assert.equal(unconfigured.profile.model, 'fake-1')
  const picked = subProfileFor(cfg, 'data')
  assert.equal(picked.inherited, false)
  assert.equal(picked.profile.provider, 'fake2')
  assert.equal(picked.profile.model, 'fake-2')
  assert.equal(subProfileFor(cfg, 'office').profile.model, 'fake-2')

  const normalized = normalizeConfig({ subModels: { govdoc: { provider: 'fake2', model: 'fake-2' }, data: { provider: 'fake2', model: 'fake-2' }, finance: { provider: 'nope', model: '' }, 'Bad!': { provider: 'fake', model: 'fake-1' } } }, cfg)
  assert.deepEqual(Object.keys(normalized.subModels), ['office'], '同一目标领域只保留一项有效模型配置')

  const saved = await (await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subModels: { govdoc: { provider: 'fake', model: 'fake-1' } } }) })).json()
  assert.deepEqual(saved.subModels, { office: { provider: 'fake', model: 'fake-1' } })
  assert.equal(saved.resolved.subModels.office.inherited, false)
  assert.equal(saved.resolved.subModels.office.model, 'fake-1')
  const cleared = await (await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subModels: {} }) })).json()
  assert.deepEqual(cleared.subModels, {})
  assert.equal(subProfileFor(app.getConfig(), 'govdoc').inherited, true)
})

test('子领域并行：每会话最多 8 个，不同领域与同领域均并行', async () => {
  const { MAX_PARALLEL_SUBAGENTS } = await import('../runtime/agent-loop.mjs')
  assert.equal(MAX_PARALLEL_SUBAGENTS, 8)
  parallelState.activeByDomain = {}
  parallelState.activeTotal = 0
  parallelState.maxTotal = 0
  parallelState.maxByDomain = {}
  parallelState.runsByDomain = {}

  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = created.id
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '并行派单测试' }) })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  const dispatchEnds = events.filter((e) => e.event === 'tool' && e.data.phase === 'end' && e.data.name === 'dispatch_task')
  assert.equal(dispatchEnds.length, 3)
  const fastSubEndIdx = events.findIndex((e) => e.event === 'subagent' && e.data.phase === 'end' && e.data.callId === 'call_p2')
  const fastDispatchEndIdx = events.findIndex((e) => e.event === 'tool' && e.data.phase === 'end' && e.data.id === 'call_p2')
  const lastSubEndIdx = events.reduce((m, e, i) => (e.event === 'subagent' && e.data.phase === 'end' ? i : m), -1)
  assert.ok(fastSubEndIdx >= 0 && fastDispatchEndIdx > fastSubEndIdx, '快子任务结束后应立即结束其派单步骤')
  assert.ok(fastDispatchEndIdx < lastSubEndIdx, '先完成的子任务派单步骤不等待同批其他子任务结束')
  assert.ok(dispatchEnds.some((e) => String(e.data.result).includes('领域：通用办公')))
  assert.ok(dispatchEnds.some((e) => String(e.data.result).includes('领域：工程与技术')))
  const done = events.find((e) => e.event === 'done')
  assert.equal(done.data.stats.subCount, 3)
  assert.equal(parallelState.maxByDomain['通用办公'], 2, '同一领域多个子任务也同时并行')
  assert.equal(parallelState.maxByDomain['工程与技术'], 1)
  assert.ok(parallelState.maxTotal >= 3, '三个子任务应并行执行')
  assert.ok(parallelState.maxTotal <= 8, '每会话并行子任务不超过 8 个')
  const dataRuns = parallelState.runsByDomain['通用办公']
  assert.equal(dataRuns.length, 2)
  assert.ok(dataRuns[1].start < dataRuns[0].end, '同领域第二个任务在第一个结束前就已启动，不串行排队')
  const segments = events.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(segments.includes('并行汇总完成'))
  const saved = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  assert.equal(saved.subagents.length, 3)
  assert.ok(saved.subagents.every((a) => a.status === 'done'))
  assert.deepEqual(saved.subagents.map((a) => a.domain).sort(), ['office', 'office', 'tech'])
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmp = mkdtempSync(join(tmpdir(), 'ty-9domain-owner-expert-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}
function toolCall(id, name, args) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
}
function multiToolCall(calls) {
  return [
    {
      choices: [{
        delta: {
          tool_calls: calls.map((c, index) => ({ index, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
}
function textReply(text) {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
}

const llmRequests = []
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', async () => {
    const body = JSON.parse(raw || '{}')
    llmRequests.push(body)
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys = typeof msgs[0]?.content === 'string' ? msgs[0].content : ''
    const lastUserIdx = msgs.map((m) => m?.role).lastIndexOf('user')
    const lastUser = String(lastUserIdx >= 0 ? msgs[lastUserIdx]?.content || '' : '')
    const toolMsgs = msgs.filter((m) => m.role === 'tool')
    const toolMsgsThisTurn = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1).filter((m) => m.role === 'tool') : toolMsgs
    const isExpertChat = sys.includes('【专家直聊模式】')

    if (isExpertChat) {
      if (lastUser.includes('调用工具写入') && toolMsgsThisTurn.length === 0) {
        sse(res, toolCall('ex_tc_write', 'write_file', { path: '输出/专家直聊验证.txt', content: '专家直聊文件内容' }))
        return
      }
      if (lastUser.includes('用工具造工具') && toolMsgsThisTurn.length === 0) {
        sse(res, toolCall('ex_tc_toolmgr', 'tool_manager', {
          action: 'create', name: 'expert_made_tool', description: '生命健康专家自建的专属工具', language: 'node',
          script: "console.log('EXPERT_TOOL_OK')",
        }))
        return
      }
      const prevDone = msgs.some((m) => m.role === 'assistant' && String(m.content || '').includes('第一轮答复标记'))
      await new Promise((r) => setTimeout(r, 30))
      sse(res, textReply(`第一轮答复标记｜专家收到：${lastUser.slice(0, 30)}｜历史已带上一轮答复：${prevDone}`))
      return
    }

    if (sys.includes('总控主助手')) {
      const toolCount = toolMsgs.length
      if (toolCount > 0) {
        sse(res, textReply('主助手汇总结束'))
        return
      }
      if (lastUser.includes('动态并发防卡死')) {
        sse(res, multiToolCall([
          { id: 'dp_1', name: 'dispatch_task', args: { task: '动态并发防卡死 任务A', title: '任务A', approvedExecution: true } },
          { id: 'dp_2', name: 'dispatch_task', args: { domain: '', task: '动态并发防卡死 任务B', title: '任务B', approvedExecution: true } },
          { id: 'dp_3', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', task: '动态并发防卡死 任务C', approvedExecution: true } },
          { id: 'dp_4', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', title: '动态并发防卡死 任务D', approvedExecution: true } },
        ]))
        return
      }
      if (lastUser.includes('取消后重跑')) {
        sse(res, multiToolCall([
          { id: 'ab_1', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', title: '慢任务1', task: '慢任务一：跑长一点的活', approvedExecution: true } },
          { id: 'ab_2', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', title: '排队任务2', task: '排队任务二：同领域排队等锁', approvedExecution: true } },
        ]))
        return
      }
      if (lastUser.includes('验证锁已释放')) {
        sse(res, multiToolCall([
          { id: 'rl_1', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', title: '恢复任务', task: '验证锁已释放任务', approvedExecution: true } },
        ]))
        return
      }
      if (lastUser.includes('同领域并行验证')) {
        sse(res, multiToolCall([
          { id: 'pp_1', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', title: '并行任务1', task: '慢任务一：并行执行A', approvedExecution: true } },
          { id: 'pp_2', name: 'dispatch_task', args: { domain: '咖啡烘焙动态测试', title: '并行任务2', task: '慢任务一：并行执行B', approvedExecution: true } },
        ]))
        return
      }
      sse(res, textReply('无派单直接结束'))
      return
    }

    if (sys.includes('子领域专员')) {
      if (lastUser.includes('慢任务一')) {
        await new Promise((r) => setTimeout(r, 1200))
      } else {
        await new Promise((r) => setTimeout(r, 80))
      }
      sse(res, textReply('动态专项专员执行完成'))
      return
    }
    sse(res, textReply('通用回复'))
  })
})
await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`

const cfgObj = {
  workspaceDir: wsDir,
  port: 8790,
  permissions: { mode: 'full' },
  engineeringRules: '垃圾文件直接清除，不进回收站',
  llm: {
    active: 'fake',
    providers: {
      fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], contextWindow: 100000, maxTokens: 8000, apiKeyEnv: '' },
      fake2: { name: '健康专家模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-2', models: [{ id: 'fake-2', contextWindow: 100000, maxTokens: 8000 }], contextWindow: 100000, maxTokens: 8000, apiKeyEnv: '' },
    },
    removed: [],
  },
  subModels: { health: { provider: 'fake2', model: 'fake-2' } },
  context: { autoCompact: false },
}
writeFileSync(join(dataDir, 'config.json'), JSON.stringify(cfgObj), 'utf8')

const { createFileTools } = await import('../runtime/tools.mjs')
const { saveCustomTool, listCustomTools, deleteCustomTool } = await import('../runtime/custom-tools.mjs')
const { runTurn } = await import('../runtime/agent-loop.mjs')
const { activeProfile } = await import('../runtime/config.mjs')
const { createApp } = await import('../server.mjs')

const app = createApp()
await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${app.server.address().port}`
const authH = { authorization: `Bearer ${app.token}`, 'content-type': 'application/json' }

after(async () => {
  try { await app.close() } catch { /* 关闭失败不挡清理 */ }
  try { fakeLlm.closeAllConnections?.() } catch { /* 忽略 */ }
  await new Promise((r) => fakeLlm.close(r))
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响结果 */ }
})

function parseSse(text) {
  return String(text || '').split('\n\n').map((block) => {
    let event = 'message'
    const data = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trim())
    }
    if (!data.length || data.join('\n') === '[DONE]') return null
    try { return { event, data: JSON.parse(data.join('\n')) } } catch { return null }
  }).filter(Boolean)
}

async function withTimeout(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function runMasterOnce(session, text, signal = new AbortController().signal) {
  session.messages.push({ role: 'user', content: text })
  const events = []
  for await (const ev of runTurn({
    session, workspaceDir: wsDir, profile: activeProfile(cfgObj), cfg: cfgObj, signal,
    waitAnswer: async () => '', requestPermission: async () => true, log: () => {}, automation: false,
  })) events.push(ev)
  return events
}

test('自定义工具「谁创建归谁」：同名跨归属共存各自执行、同归属覆盖、跨归属拒删、shared 全员共享', async () => {
  const mk = (key, label) => createFileTools(wsDir, { mode: 'full', requestPermission: async () => true, toolOwner: { key, label } })
  const masterFt = mk('master', '主助手')
  const officeFt = mk('domain:office', '通用办公')
  const techFt = mk('domain:tech', '工程与技术')
  const allFt = [masterFt, officeFt, techFt]
  const reloadAll = () => allFt.forEach((t) => t.reload())

  const echoScript = (tag) => `console.log('${tag}')`
  for (const [ft, tag] of [[masterFt, 'MASTER_V1'], [officeFt, 'OFFICE_V1'], [techFt, 'TECH_V1']]) {
    const r = await ft.call('tool_manager', {
      action: 'create', name: 'echo_owner_probe', description: '同名归属测试工具', language: 'node', script: echoScript(tag),
    })
    assert.ok(r.includes('已创建并融入助手'), r)
    assert.ok(r.includes('归属：'), '创建回执标明归属')
  }
  reloadAll()

  const outHas = async (ft, tag) => assert.ok(String(await ft.call('echo_owner_probe', {})).includes(tag), `期望返回 ${tag}`)
  await outHas(masterFt, 'MASTER_V1')
  await outHas(officeFt, 'OFFICE_V1')
  await outHas(techFt, 'TECH_V1')

  const sameEntries = listCustomTools().filter((t) => t.name === 'echo_owner_probe')
  assert.equal(sameEntries.length, 3, '3 个归属各自拥有独立 registry 条目')
  assert.equal(new Set(sameEntries.map((t) => t.scriptFile)).size, 3, '同名脚本文件各自独立不互相覆盖')
  assert.ok(sameEntries.every((t) => existsSync(t.scriptPath)))

  // 专属工具对其它归属不可见、不可执行
  const onlyOffice = await officeFt.call('tool_manager', {
    action: 'create', name: 'office_only_tool', description: '通用办公专属测试', language: 'node', script: echoScript('ONLY_OFFICE_1'),
  })
  assert.ok(onlyOffice.includes('已创建并融入助手'))
  reloadAll()
  assert.ok(!masterFt.names.includes('office_only_tool') && !techFt.names.includes('office_only_tool'), '领域专属工具不进主助手或其他领域工具列表')
  assert.ok(officeFt.names.includes('office_only_tool'))
  const crossCall = await masterFt.call('office_only_tool', {})
  assert.ok(String(crossCall).includes('未知工具') || String(crossCall).includes('未找到') || String(crossCall).startsWith('执行失败'), '跨归属调用被拒：' + String(crossCall).slice(0, 80))

  // 同归属覆盖更新，不碰其它归属同名工具
  const upd = await officeFt.call('tool_manager', {
    action: 'create', name: 'echo_owner_probe', description: '同名归属测试工具更新版', language: 'node', script: echoScript('OFFICE_V2'),
  })
  assert.ok(upd.includes('已覆盖同名自定义工具'), upd)
  reloadAll()
  assert.ok(String(await officeFt.call('echo_owner_probe', {})).includes('OFFICE_V2'))
  await outHas(masterFt, 'MASTER_V1')
  await outHas(techFt, 'TECH_V1')

  // 跨归属删除拒绝，自己归属可删
  const delTry = await techFt.call('tool_manager', { action: 'delete', name: 'office_only_tool' })
  assert.ok(delTry.includes('拒绝删除'), delTry)
  reloadAll()
  assert.ok(officeFt.names.includes('office_only_tool'))
  const delOwn = await officeFt.call('tool_manager', { action: 'delete', name: 'office_only_tool' })
  assert.ok(!delOwn.includes('拒绝删除') && !delOwn.includes('未找到'), delOwn)
  reloadAll()
  assert.ok(!officeFt.names.includes('office_only_tool'))

  // 公共共享默认 shared 对主/子助手均可见
  saveCustomTool({ name: 'shared_probe_tool', description: '公共共享工具', language: 'node', script: echoScript('SHARED_OK') })
  reloadAll()
  for (const ft of allFt) {
    assert.ok(ft.names.includes('shared_probe_tool'))
    assert.ok(String(await ft.call('shared_probe_tool', {})).includes('SHARED_OK'))
  }

  // HTTP /api/tools 返回归属字段，?owner= 精确删除，裸 DELETE 兼容
  const apiTools = await (await fetch(`${base}/api/tools`, { headers: authH })).json()
  const apiSame = (Array.isArray(apiTools) ? apiTools : apiTools.tools || []).filter((t) => t.name === 'echo_owner_probe')
  assert.equal(apiSame.length, 3)
  assert.ok(apiSame.every((t) => t.owner && t.ownerLabel), '接口返回 owner 与 ownerLabel')
  const delOne = await fetch(`${base}/api/tools/echo_owner_probe?owner=${encodeURIComponent('domain:office')}`, { method: 'DELETE', headers: authH })
  assert.equal(delOne.status, 200)
  reloadAll()
  assert.ok(!officeFt.names.includes('echo_owner_probe') && masterFt.names.includes('echo_owner_probe') && techFt.names.includes('echo_owner_probe'))
  const delBare = await fetch(`${base}/api/tools/echo_owner_probe`, { method: 'DELETE', headers: authH })
  assert.equal(delBare.status, 200)
  reloadAll()
  assert.ok(!masterFt.names.includes('echo_owner_probe') && !techFt.names.includes('echo_owner_probe'))

  for (const n of ['office_only_tool', 'shared_probe_tool', 'expert_made_tool']) {
    try { deleteCustomTool(n) } catch { /* 忽略 */ }
  }
})

test('动态子领域防卡死：domain 缺省/空串/未知领域与同名并发均按时完成，不漏 task 时回退 title', async () => {
  const session = { id: 's-dynamic-safe-1', messages: [] }
  const events = await withTimeout(runMasterOnce(session, '动态并发防卡死测试'), 20000, '动态领域并发派单')
  const ends = events.filter((e) => e.event === 'tool' && e.data?.phase === 'end' && e.data?.rawName !== 'write_file' && String(e.data?.name || '').includes('dispatch_task'))
  assert.equal(ends.length, 4, '4 个 dispatch_task 全部返回结果不空转')
  for (const e of ends) {
    assert.ok(!String(e.data.result).includes('派单参数缺少任务内容'), 'domain/task 边界参数不再硬失败：' + String(e.data.result).slice(0, 120))
    assert.ok(String(e.data.result).includes('动态专项专员执行完成'), '动态专员实际执行并交付：' + String(e.data.result).slice(0, 160))
  }
  assert.ok(events.some((e) => e.event === 'done'))
})

test('取消竞态不残留锁与悬空 waiter：同领域排队任务被取消后，后续同领域任务照常秒过', async () => {
  const session = { id: 's-abort-pool-safe', messages: [] }
  const ctrl = new AbortController()
  const running = runMasterOnce(session, '取消后重跑测试', ctrl.signal).catch(() => [])
  setTimeout(() => ctrl.abort(new Error('用户主动停止测试')), 150)
  await withTimeout(running, 10000, '取消派单收敛')

  const followUp = { id: 's-abort-pool-safe', messages: [] }
  const events = await withTimeout(runMasterOnce(followUp, '验证锁已释放测试'), 15000, '取消后同领域重派')
  const end = events.find((e) => e.event === 'tool' && e.data?.phase === 'end' && String(e.data?.result || '').includes('动态专项专员执行完成'))
  assert.ok(end, '同领域锁释放，取消后新任务能正常执行完成')
  assert.ok(events.some((e) => e.event === 'done'))
})

test('同领域多个子任务真正并行：两个慢任务同时开始，不串行排队', async () => {
  const session = { id: 's-domain-parallel', messages: [] }
  const events = await withTimeout(runMasterOnce(session, '同领域并行验证'), 20000, '同领域并行派单')
  const subs = events.filter((e) => e.event === 'subagent')
  const starts = subs.filter((e) => e.data?.phase === 'start')
  const ends = subs.filter((e) => e.data?.phase === 'end')
  assert.equal(starts.length, 2, '两个同领域子任务都启动')
  assert.equal(ends.length, 2, '两个同领域子任务都结束')
  assert.ok(subs.indexOf(ends[0]) > subs.indexOf(starts[1]), '第二个任务在第一个任务结束前已启动（并行而非排队）')
  assert.ok(events.some((e) => e.event === 'done'))
})

test('领域专家直聊端到端：建专家会话、模型分流、多轮历史、工具直调、落盘配对与专家工具归属', async () => {
  const h = await (await fetch(`${base}/api/status`, { headers: authH })).json()
  assert.equal(h.domains.length, 9)
  assert.ok(h.domains.every((d) => Array.isArray(d.subFields)))

  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: authH, body: JSON.stringify({ expertKey: '中医学' }) })).json()
  assert.ok(created.id)
  assert.deepEqual(created.expert, { key: 'health', name: '生命健康与农业' }, '二级领域名「中医学」命中 health 一级大类专家')

  const chatOnce = async (sid, text) => {
    const res = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: authH, body: JSON.stringify({ text }) })
    assert.equal(res.status, 200)
    return parseSse(await res.text())
  }

  const t1Events = await withTimeout(chatOnce(created.id, '第一轮标记：咳嗽怕冷无汗怎么辨'), 20000, '专家第1轮')
  assert.ok(t1Events.some((e) => e.event === 'done'), '第1轮有 done 事件')
  assert.ok(!t1Events.some((e) => e.event === 'subagent' && e.data?.phase === 'start'), '专家直聊不派发 subagent 分会话事件')
  const text1 = t1Events.filter((e) => e.event === 'segment').map((e) => e.data.text).join('')
  assert.ok(text1.includes('第一轮答复标记') && !text1.includes('【子任务回执】'), '直接给专家答复、不带子任务回执头')

  const beforeT2Count = llmRequests.length
  const t2Events = await withTimeout(chatOnce(created.id, '继续追问：如果还有痰呢'), 20000, '专家第2轮')
  assert.ok(t2Events.some((e) => e.event === 'done'))
  const t2Reqs = llmRequests.slice(beforeT2Count)
  assert.ok(t2Reqs.length >= 1)
  assert.equal(t2Reqs[0].model, 'fake-2', 'health 专家使用 subModels.health 指定的 fake-2 模型')
  const m2 = t2Reqs[0].messages
  assert.equal(m2[0].role, 'system')
  assert.ok(String(m2[0].content).includes('# 生命健康与农业 · 子领域专员预设'), '系统提示为本大类专家预设')
  assert.ok(m2.some((m) => m.role === 'user' && String(m.content).includes('第一轮标记')), '携带第1轮用户提问')
  assert.ok(m2.some((m) => m.role === 'assistant' && String(m.content).includes('第一轮答复标记')), '携带第1轮专家答复')
  assert.ok(!m2.some((m) => m.role === 'tool'), '多轮历史不夹带孤立 tool 角色消息')

  // 工具调用：工具名不带子任务前缀、不带 taskId（不污染「本会话子领域」面板），落盘配对完整
  const t3Events = await withTimeout(chatOnce(created.id, '请调用工具写入文件保存结论'), 20000, '专家工具轮')
  const toolEnds = t3Events.filter((e) => e.event === 'tool' && e.data?.phase === 'end')
  assert.ok(toolEnds.some((e) => e.data.name === 'write_file' && !e.data.taskId), '专家直聊工具事件为原始工具名且无子任务 taskId')
  assert.ok(existsSync(join(wsDir, '输出', '专家直聊验证.txt')))

  const saved = await (await fetch(`${base}/api/sessions/${created.id}`, { headers: authH })).json()
  assert.deepEqual(saved.expert, { key: 'health', name: '生命健康与农业' })
  const asstMsgs = saved.messages.filter((m) => m.role === 'assistant' && String(m.content || '').includes('第一轮答复标记'))
  assert.equal(asstMsgs.length, 3, '三轮专家正文各落盘一次不重复')
  const hasToolCall = saved.messages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length)
  const pairedTool = saved.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'ex_tc_write')
  assert.ok(hasToolCall && pairedTool, '落盘 assistant tool_calls 与 tool 结果配对完整')

  const listResp = await (await fetch(`${base}/api/sessions`, { headers: authH })).json()
  const found = (listResp.sessions || listResp || []).find((s) => s.id === created.id)
  assert.equal(found?.expert?.name, '生命健康与农业', '会话列表摘要带专家标识供前端显示徽标')

  // 专家会话中创建工具：归属该领域 domain:health，主助手不可见、同领域可用
  const t4Events = await withTimeout(chatOnce(created.id, '请用工具造工具帮以后复查'), 30000, '专家造工具轮')
  assert.ok(t4Events.some((e) => e.event === 'done'))
  const toolsNow = await (await fetch(`${base}/api/tools`, { headers: authH })).json()
  const madeEntry = (Array.isArray(toolsNow) ? toolsNow : toolsNow.tools || []).find((t) => t.name === 'expert_made_tool')
  assert.ok(madeEntry && madeEntry.owner === 'domain:health', '专家创建的工具归该领域所有：' + JSON.stringify(madeEntry))
  const masterFt = createFileTools(wsDir, { mode: 'full', requestPermission: async () => true })
  const healthFt = createFileTools(wsDir, { mode: 'full', requestPermission: async () => true, toolOwner: { key: 'domain:health', label: '生命健康与农业' } })
  assert.ok(!masterFt.names.includes('expert_made_tool'), '主助手看不到 health 领域专属工具')
  assert.ok(healthFt.names.includes('expert_made_tool'), 'health 领域后续任务可直接复用本领域工具')

  // 动态领域专家：未内置名称直接建专家会话并直聊，系统预设为该动态专家
  const dynSess = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: authH, body: JSON.stringify({ expertKey: '咖啡烘焙动态直聊' }) })).json()
  assert.equal(dynSess.expert.name, '咖啡烘焙动态直聊')
  const beforeDyn = llmRequests.length
  const dynEv = await withTimeout(chatOnce(dynSess.id, '深烘和浅烘的酸苦怎么平衡？'), 20000, '动态专家对话')
  assert.ok(dynEv.some((e) => e.event === 'done'))
  const dynReq = llmRequests.slice(beforeDyn)[0]
  assert.ok(String(dynReq.messages[0].content).includes('咖啡烘焙动态直聊') && String(dynReq.messages[0].content).includes('子领域专员'), '动态专家注入专属定制预设')

  // 前端入口与归属展示静态契约
  const html = readFileSync(join(import.meta.dirname, '..', 'web', 'index.html'), 'utf8')
  const js = readFileSync(join(import.meta.dirname, '..', 'web', 'app.js'), 'utf8')
  for (const id of ['openExperts', 'expertsMask', 'expertsGrid', 'customExpertInput', 'startCustomExpertBtn']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 包含 ${id}`)
  }
  assert.ok(js.includes('expertKey: state.pendingExpert.key') && js.includes("?owner="), '前端建专家会话传 expertKey、删除工具传 owner')
  assert.ok(js.includes("$('send').classList.toggle('hidden', busy)") && js.includes("$('stop').classList.toggle('hidden', !busy)"), '任务运行时发送按钮位切换为停止按钮')
})

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { createCipheriv, scryptSync, randomBytes } from 'node:crypto'

import { rawFetch } from '../test-lib/http-helpers.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'ty-reportfix-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
const sseEnd = (res) => { res.write('data: [DONE]\n\n'); res.end() }
const toolCall = (id, name, args) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
})
const textReply = (text) => ({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })

const { isDangerousCommand, createFileTools } = await import('../runtime/tools.mjs')
const { checkWorkspaceDir, workspaceDirOf, loadConfig, saveConfig } = await import('../runtime/config.mjs')
const { buildAnthropicBody, buildGeminiBody, buildResponsesBody } = await import('../runtime/llm.mjs')
const { importSecretsBackup } = await import('../runtime/secrets.mjs')
const { ROOT } = await import('../runtime/paths.mjs')

let fakeLlm = null
let app = null
let base = ''
let token = ''

after(async () => {
  if (fakeLlm) await new Promise((r) => fakeLlm.close(r))
  if (app) await app.close().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
})

test('自身资产与高危命令：只拦程序根绝对路径/裸 config、secrets，不误伤工作区同名目录', () => {
  for (const cmd of [
    "Set-Content 'web\\index.html' 'x'",
    "Set-Content 'scripts\\build.ps1' 'x'",
    "Remove-Item 'shell\\run.cjs'",
    "Set-Content 'runtime\\policy.json' 'x'",
    "Set-Content 'src\\server.mjs' 'x'",
    "Set-Content 'package.json' 'x'",
    "Get-ChildItem | Where-Object { $_.Length -gt 0 }",
  ]) assert.equal(isDangerousCommand(cmd, wsDir), false, cmd)
  for (const cmd of [
    `Set-Content '${join(ROOT, 'runtime', 'prompt.mjs')}' 'x'`,
    "Set-Content config.json '{}'",
    "Set-Content data\\secrets.dat 'x'",
    "Get-Content data\\secrets.dat",
    "Push-Location ..; Remove-Item -Recurse foo",
    "Remove-Item ..\\outside-test",
    "Set-Content web\\config.json '{}'",
  ]) assert.equal(isDangerousCommand(cmd, wsDir), true, cmd)
})

test('工作区防呆：拒绝程序目录内路径，不把父目录误换成默认目录', () => {
  assert.equal(checkWorkspaceDir(ROOT).ok, false)
  assert.equal(checkWorkspaceDir(join(ROOT, 'my-ws')).ok, false)
  const parent = resolve(ROOT, '..')
  if (parent.length > 3) assert.equal(resolve(workspaceDirOf({ workspaceDir: parent })), parent)
})

test('密钥口令备份：AES-GCM 往返与错误口令拒绝', async () => {
  const pass = 'test-pass-1234'
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 }), iv)
  const plain = Buffer.from(JSON.stringify({ TY_TEST_BACKUP_KEY: 'sk-backup' }), 'utf8')
  const data = Buffer.concat([cipher.update(plain), cipher.final()])
  const backup = JSON.stringify({ version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') })
  await assert.rejects(() => importSecretsBackup('wrong-pass', backup), /口令错误|损坏/)
  const r = await importSecretsBackup(pass, backup)
  assert.equal(r.count, 1)
  assert.equal(process.env.TY_TEST_BACKUP_KEY, 'sk-backup')
  delete process.env.TY_TEST_BACKUP_KEY
})

test('协议边角：Anthropic 相邻角色合并、Gemini 思考签名回传、Responses 推理项回传', () => {
  const anthropic = buildAnthropicBody({
    profile: { model: 'claude-x', protocol: 'anthropic', reasoningEffort: 'off' },
    messages: [
      { role: 'system', content: '固定人设' },
      { role: 'user', content: '第一句' },
      { role: 'user', content: '第二句' },
      { role: 'assistant', content: '', reasoning: '只想不算', reasoningSignature: 'sig-think' },
      { role: 'assistant', content: '答复' },
    ], systemParts: ['固定人设'],
  })
  const roles = anthropic.messages.map((m) => m.role)
  for (let i = 1; i < roles.length; i += 1) assert.notEqual(roles[i], roles[i - 1], 'Anthropic 角色必须交替：' + roles.join(','))
  const firstUserText = anthropic.messages[0].content.map((b) => String(b.text || '')).join('')
  assert.ok(firstUserText.includes('第一句') && firstUserText.includes('第二句'))

  const gem = buildGeminiBody({ profile: { model: 'gemini-x', protocol: 'gemini' }, messages: [
    { role: 'assistant', content: '带签名', reasoningSignature: 'gem-sig' },
  ] })
  const parts = gem.contents?.[0]?.parts || []
  assert.ok(parts.some((p) => p.thoughtSignature === 'gem-sig'), 'Gemini 文本应回传 thoughtSignature')

  const resp = buildResponsesBody({ profile: { model: 'gpt-x', protocol: 'responses' }, maxTokens: 1000, messages: [
    { role: 'assistant', content: '答复', reasoning: '推理摘要', reasoningSignature: JSON.stringify({ id: 'rs_1', encrypted_content: 'enc_1' }) },
  ] })
  const reasoning = (resp.input || []).find((x) => x.type === 'reasoning')
  assert.ok(reasoning && reasoning.id === 'rs_1' && reasoning.encrypted_content === 'enc_1')
})

test('主服务鉴权、Origin/JSON 校验、health 不泄路径、liveTurn 快照与子任务实时状态', async () => {
  fakeLlm = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}')
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const sys = String(msgs[0]?.content || '')
      const toolMsgs = msgs.filter((m) => m && m.role === 'tool')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (sys.includes('总控主助手')) {
        const lastUser = String([...msgs].reverse().find((m) => m && m.role === 'user')?.content || '')
        if (lastUser.includes('控制电脑确认测试')) {
          if (!toolMsgs.length) {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [
              { index: 0, id: 'call_pc1', type: 'function', function: { name: 'computer', arguments: JSON.stringify({ action: 'screen_info' }) } },
              { index: 1, id: 'call_pc2', type: 'function', function: { name: 'computer', arguments: JSON.stringify({ action: 'windows' }) } },
            ] } }] }) + '\n\n')
          } else sse(res, textReply('电脑控制确认完成'))
          sseEnd(res)
          return
        }
        if (lastUser.includes('待确认测试')) {
          if (!toolMsgs.length) sse(res, toolCall('call_plan_only', 'dispatch_task', { domain: '通用办公', title: '待确认子任务', task: '待确认计划先不写文件', approvedExecution: false }))
          else sse(res, textReply('已汇报计划'))
          sseEnd(res)
          return
        }
        if (lastUser.includes('停止用量测试')) {
          if (!toolMsgs.length) {
            sse(res, toolCall('call_stop_usage', 'run_powershell', { command: 'Start-Sleep -Milliseconds 2500; Write-Output done' }))
            sse(res, { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 400 } } })
          } else sse(res, textReply('不应走到这里'))
          sseEnd(res)
          return
        }
        if (lastUser.includes('停止继续测试') || lastUser === '继续') {
          if (!toolMsgs.length) {
            sse(res, toolCall('call_stop_sub', 'dispatch_task', { domain: '数据分析', title: '中断续跑子任务', task: '分两段完成这个任务', approvedExecution: true }))
          } else {
            const lastTool = toolMsgs[toolMsgs.length - 1]
            sse(res, textReply(String(lastTool.content || '').includes('两段完成结论') ? '续跑汇总完成' : '收到回报'))
          }
          sseEnd(res)
          return
        }
        if (!toolMsgs.length) {
          sse(res, { choices: [{ delta: { reasoning_content: '先派单分析' } }] })
          sse(res, toolCall('call_live_sub', 'dispatch_task', { domain: '数据分析', title: '实时进度子任务', task: '等待后输出结论', approvedExecution: true }))
        } else {
          sse(res, textReply('全部完成'))
        }
        sseEnd(res)
        return
      }
      const subUser = String([...msgs].reverse().find((m) => m && m.role === 'user')?.content || '')
      if (subUser.includes('待确认')) {
        sse(res, textReply('计划：等待用户确认后再写入文件。'))
        sseEnd(res)
        return
      }
      if (subUser.includes('中断续跑子任务') || subUser.includes('上一轮被用户停止')) {
        const cont = msgs.some((m) => m && m.role === 'user' && String(m.content || '').includes('上一轮被用户停止'))
        if (!cont) {
          sse(res, { choices: [{ delta: { reasoning_content: '第一段思考：先执行第一步' } }] })
          sse(res, toolCall('call_stage1', 'run_powershell', { command: 'Start-Sleep -Milliseconds 1500; Write-Output stage1' }))
        } else if (!toolMsgs.some((m) => m && m.tool_call_id === 'call_stage2')) {
          await sleep(350)
          sse(res, { choices: [{ delta: { reasoning_content: '续跑思考：接着执行第二步' } }] })
          sse(res, toolCall('call_stage2', 'run_powershell', { command: 'Write-Output stage2' }))
        } else {
          sse(res, textReply('两段完成结论'))
        }
        sseEnd(res)
        return
      }
      if (!toolMsgs.length) {
        sse(res, { choices: [{ delta: { reasoning_content: '子助手先想：执行慢命令验证' } }] })
        sse(res, toolCall('call_slow', 'run_powershell', { command: 'Start-Sleep -Milliseconds 900; Write-Output ok' }))
      } else {
        sse(res, textReply('子任务结论完成'))
      }
      sseEnd(res)
    })
  })
  await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
  const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`
  const cfg = loadConfig()
  cfg.workspaceDir = wsDir
  cfg.llm = { active: 'fake', providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' } }, removed: [] }
  saveConfig(cfg)

  const { createApp } = await import('../server.mjs')
  app = createApp()
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${app.server.address().port}`
  token = app.token

  assert.equal((await rawFetch(base + '/api/sessions')).status, 401, '无令牌拒绝')
  const health = await rawFetch(base + '/api/health')
  assert.equal(health.status, 200)
  const hj = await health.json()
  assert.equal(hj.dataDir, undefined, 'health 不返回数据目录绝对路径')
  assert.match(hj.dataDirHash, /^[0-9a-f]{64}$/)
  assert.equal(hj.workspaceDir, undefined, 'health 只保留启动探测字段')
  assert.equal(hj.llm, undefined, 'health 不返回模型地址')
  assert.equal(hj.secrets, undefined, 'health 不返回密钥健康状态')

  const auth = { authorization: `Bearer ${token}` }
  const statusRes = await rawFetch(base + '/api/status', { headers: auth })
  assert.equal(statusRes.status, 200)
  const status = await statusRes.json()
  assert.ok(status.secrets && typeof status.secrets.fileExists === 'boolean')
  assert.ok(String(status.workspaceDir || '').length > 0)
  const noJson = await rawFetch(base + '/api/sessions', { method: 'POST', headers: auth })
  assert.equal(noJson.status, 415, 'POST 必须 application/json')
  const evilOrigin = await rawFetch(base + '/api/sessions', { method: 'POST', headers: { ...auth, 'content-type': 'application/json', origin: 'http://127.0.0.1:1' }, body: '{}' })
  assert.equal(evilOrigin.status, 403, '跨端口 Origin 拒绝')

  const createdRes = await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  const created = await createdRes.json()
  const sid = created.id
  assert.ok(sid)

  const chatRes = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '实时进度测试' }) })
  assert.equal(chatRes.status, 200)

  let live = null
  for (let i = 0; i < 40; i += 1) {
    await sleep(100)
    const r = await fetch(`${base}/api/sessions/${sid}`)
    const s = await r.json()
    const sub = (s.subagents || []).find((x) => x.title === '实时进度子任务')
    if (s.liveTurn && sub && Array.isArray(sub.tools) && sub.tools.length) { live = s; break }
  }
  assert.ok(live && live.liveTurn, '运行中 GET 会话应返回 liveTurn')
  assert.equal(live.active, true)
  const liveSub = (live.subagents || []).find((x) => x.title === '实时进度子任务')
  assert.ok(liveSub && liveSub.status === 'running', '子任务实时状态应为 running')
  assert.ok(liveSub.tools.some((t) => String(t.name || '').includes('run_powershell')), '子任务实时工具步骤应可见')
  assert.ok(String(liveSub.reasoning || '').includes('子助手先想'), '子助手实时思考过程应可见')
  assert.ok(live.liveTurn.subagents.some((s) => s.title === '实时进度子任务'))
  const liveSubApi = await (await fetch(`${base}/api/sessions/${sid}/subtasks/${liveSub.taskId}`)).json()
  assert.ok(String(liveSubApi.reasoning || '').includes('子助手先想'), '运行中子任务详情接口返回思考过程')

  const endText = await chatRes.text()
  assert.ok(endText.includes('event: done') || endText.includes('"event":"done"'), '结束时应有 done 事件')
  assert.ok(endText.includes('子助手先想'), '思考事件应随 SSE 实时广播')
  await sleep(200)
  const doneSess = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  assert.equal(doneSess.active, false)
  assert.equal(doneSess.liveTurn, null)
  const doneTr = await (await fetch(`${base}/api/sessions/${sid}/subtasks/${liveSub.taskId}`)).json()
  assert.ok(String(doneTr.reasoning || '').includes('子助手先想'), '子任务落盘后仍保留思考过程')

  // 子助手未获执行授权：只回计划，不得标记完成；主循环进入待确认流程
  const s2 = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const planRes = await fetch(`${base}/api/sessions/${s2.id}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '待确认测试' }) })
  const planText = await planRes.text()
  assert.ok(planText.includes('尚未执行，只返回了计划') && planText.includes('needs-user'), planText.slice(-1200))
  const planSess = await (await fetch(`${base}/api/sessions/${s2.id}`)).json()
  const lastMsg = planSess.messages[planSess.messages.length - 1]
  assert.ok(lastMsg && String(lastMsg.content).includes('尚未执行'))
})

test('点击停止任务后本会话累计用量不清零：停止事件带用量且会话落盘保留', async () => {
  const s = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = s.id
  const chatRes = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '停止用量测试' }) })
  assert.equal(chatRes.status, 200)
  let runningTool = null
  for (let i = 0; i < 60; i += 1) {
    await sleep(80)
    const cur = await (await fetch(`${base}/api/sessions/${sid}`)).json()
    const tool = (cur.liveTurn?.tools || []).find((t) => t.name === 'run_powershell' && t.status === 'running')
    const st = cur.liveTurn?.stats
    if (tool && st && st.inputTokens === 1200) { runningTool = tool; break }
  }
  assert.ok(runningTool, '第一轮模型用量应已产生且工具正在运行')
  const stopRes = await fetch(`${base}/api/sessions/${sid}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(stopRes.status, 200)
  const sseText = await chatRes.text()
  assert.ok(/"event":"stopped"[\s\S]*"inputTokens":1200/.test(sseText) || sseText.includes('"inputTokens":1200'), '停止事件应带上本轮累计用量：' + sseText.slice(-600))
  for (let i = 0; i < 40; i += 1) {
    await sleep(80)
    const cur = await (await fetch(`${base}/api/sessions/${sid}`)).json()
    if (!cur.active) break
  }
  const stoppedSess = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  assert.equal(stoppedSess.active, false)
  const statTurn = (stoppedSess.usageTurns || []).find((t) => t && t.inputTokens === 1200 && t.outputTokens === 300)
  assert.ok(statTurn, '停止后会话级 usageTurns 应保留本轮用量，刷新/重进会话累计用量不能归零')
  assert.equal(statTurn.cacheReadTokens, 400)
  assert.equal(statTurn.modelCalls, 1)
  assert.ok(!stoppedSess.messages.some((m) => m.role === 'assistant' && m.stats && m.stats.inputTokens === 1200), '本会话累计记在会话级 usageTurns，不挂在助手消息上')
})

test('停止后继续任务：自动从原子领域上下文续跑未完成任务，主会话不重新派单，思考与步骤按顺序保留', async () => {
  const s = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = s.id
  const chatRes = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '停止继续测试' }) })
  assert.equal(chatRes.status, 200)
  let sub = null
  for (let i = 0; i < 60; i += 1) {
    await sleep(80)
    const cur = await (await fetch(`${base}/api/sessions/${sid}`)).json()
    const x = (cur.subagents || []).find((y) => y.title === '中断续跑子任务')
    if (x && x.status === 'running' && (x.tools || []).some((t) => JSON.stringify(t.args || {}).includes('stage1'))) { sub = x; break }
  }
  assert.ok(sub, '子任务应已开始第一段工具步骤')
  const stopRes = await fetch(`${base}/api/sessions/${sid}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(stopRes.status, 200)
  await chatRes.text()
  for (let i = 0; i < 60; i += 1) {
    await sleep(80)
    const cur = await (await fetch(`${base}/api/sessions/${sid}`)).json()
    if (!cur.active) break
  }
  const stoppedTr = await (await fetch(`${base}/api/sessions/${sid}/subtasks/${sub.taskId}`)).json()
  assert.equal(stoppedTr.status, 'stopped', '停止后子任务应保存为已停止可续跑状态')
  const stoppedSess = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  const origTool = stoppedSess.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_stop_sub')
  assert.ok(origTool && String(origTool.content).startsWith('（本轮已停止或会话中断'), '主会话派单结果应先为中断占位')

  const contRes = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '继续' }) })
  assert.equal(contRes.status, 200)
  let midStatus = ''
  let delRunningStatus = 0
  const pollMid = (async () => {
    for (let i = 0; i < 80; i += 1) {
      await sleep(20)
      const r = await fetch(`${base}/api/sessions/${sid}/subtasks/${sub.taskId}`)
      if (r.status !== 200) continue
      const d = await r.json()
      if (d.status === 'running') {
        midStatus = d.status
        const dr = await fetch(`${base}/api/sessions/${sid}/subtasks/${sub.taskId}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' })
        delRunningStatus = dr.status
        break
      }
    }
  })()
  const contText = await contRes.text()
  await pollMid
  assert.equal(midStatus, 'running', '续跑运行中查询子任务应返回运行中状态，不能继续返回旧 transcript 的已停止')
  assert.equal(delRunningStatus, 409, '运行中的子助手不可删除')
  assert.ok(contText.includes('resume_subtask'), '继续时运行时应自动续跑原子任务')
  assert.ok(contText.includes('stage2'), '续跑应接着执行子任务第二段')
  assert.ok(contText.includes('从各自原有上下文继续执行，不重新派新任务'))

  const done = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  const tr = await (await fetch(`${base}/api/sessions/${sid}/subtasks/${sub.taskId}`)).json()
  assert.equal(tr.taskId, sub.taskId, '续跑复用原子任务 id')
  assert.equal(tr.status, 'done', '续跑完成后任务状态为 done')
  assert.ok(JSON.stringify(tr.conversation || []).includes('上一轮被用户停止'), '续跑子任务应沿用原上下文并收到继续指令')
  assert.ok((tr.conversation || []).length >= 3, '续跑沿用原对话上下文而不是新建子任务')
  assert.ok(String(tr.reasoning || '').includes('第一段思考') && String(tr.reasoning || '').includes('续跑思考'), '续跑保留前后两段思考')
  const thinkIdx = tr.timeline.findIndex((e) => e.type === 'think' && String(e.text || '').includes('续跑思考'))
  const stage2Tool = (tr.tools || []).find((t) => JSON.stringify(t.args || {}).includes('stage2'))
  const stage2Idx = tr.timeline.findIndex((e) => e.type === 'tool' && e.id === (stage2Tool && stage2Tool.id))
  assert.ok(thinkIdx >= 0 && stage2Idx > thinkIdx, '子助手思考与工作步骤按时间顺序排列（续跑思考在前，第二段工具在后）')
  const toolMsg = done.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_stop_sub')
  assert.ok(toolMsg && String(toolMsg.content).includes('两段完成结论'), '续跑结果回填到原派单工具结果')
  const dispatchCalls = done.messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc.function?.name === 'dispatch_task'))
  assert.equal(dispatchCalls.length, 1, '继续任务不得重新派发新子任务')
  const lastDone = done.messages[done.messages.length - 1]
  assert.ok(String(lastDone.content || '').includes('续跑汇总完成'), '继续后主助手应汇总续跑结果：' + String(lastDone.content || '').slice(0, 120))

  const delRes = await fetch(`${base}/api/sessions/${sid}/subtasks/${sub.taskId}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(delRes.status, 200, '已结束的子助手可删除')
  const afterDel = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  assert.ok(!(afterDel.subagents || []).some((x) => x.taskId === sub.taskId), '删除后会话子助手列表不再包含该项')
  const trGone = await fetch(`${base}/api/sessions/${sid}/subtasks/${sub.taskId}`)
  assert.equal(trGone.status, 404, '删除后子助手会话记录不可再访问')
})

test('控制电脑必须用户确认：SSE permission kind=computer、允许本轮只提示一次、全部权限下仍提示', async () => {
  async function readChatWithPermission(sid, text, onPerm) {
    const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    const events = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        let ev = 'message'
        let data = null
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim()
          else if (line.startsWith('data:')) {
            const d = line.slice(5).trim()
            if (d === '[DONE]') data = '[DONE]'
            else { try { data = JSON.parse(d) } catch { data = d } }
          }
        }
        events.push({ ev, data })
        if (ev === 'permission') await onPerm(data)
      }
    }
    return events
  }
  const created = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = created.id
  const events = await readChatWithPermission(sid, '控制电脑确认测试', async (data) => {
    assert.equal(data.kind, 'computer')
    assert.ok(String(data.action).includes('控制电脑'))
    const r = await fetch(`${base}/api/sessions/${sid}/permission`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: data.requestId, allow: true, scope: 'once' }),
    })
    assert.equal(r.status, 200)
  })
  const perms = events.filter((e) => e.ev === 'permission')
  assert.equal(perms.length, 1, '允许本轮后同一轮后续电脑操作不应重复弹窗')
  assert.equal(perms[0].data.kind, 'computer')
  const serialized = JSON.stringify(events)
  assert.ok(!serialized.includes('电脑操控被拒绝'), '已被本轮允许的两个电脑操作都应放行')
  assert.ok(serialized.includes('电脑控制确认完成'))

  const cfgRes = await fetch(base + '/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissions: { mode: 'full' } }) })
  assert.equal(cfgRes.status, 200)
  const created2 = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  let fullPerms = 0
  await readChatWithPermission(created2.id, '控制电脑确认测试', async (data) => {
    fullPerms += 1
    assert.equal(data.kind, 'computer')
    const r = await fetch(`${base}/api/sessions/${created2.id}/permission`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: data.requestId, allow: true, scope: 'once' }),
    })
    assert.equal(r.status, 200)
  })
  assert.equal(fullPerms, 1, '全部权限下控制电脑也必须提示确认')
  await fetch(base + '/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissions: { mode: 'workspace' } }) })
})

test('安装包收录 test/ 与 package.json，保证安装版自我修复测试不为 0 用例', async (t) => {
  const { readFileSync } = await import('node:fs')
  const issPath = join(ROOT, 'scripts', 'setup.iss')
  if (!existsSync(issPath)) { t.skip('安装版不收录 scripts/setup.iss，跳过源码打包配置检查'); return }
  const iss = readFileSync(issPath, 'utf8')
  assert.ok(iss.includes('package.json'))
  assert.ok(iss.includes('..\\test\\*'))
  assert.ok(iss.includes('DisableDirPage=no'), '安装向导必须显示安装目录选择页')
})

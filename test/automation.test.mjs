import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

import { rawFetch } from '../test-lib/http-helpers.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'ty-automation-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
const outsideDir = join(tmp, 'outside')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
mkdirSync(outsideDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
const sseEnd = (res) => { res.write('data: [DONE]\n\n'); res.end() }
const textReply = (text) => ({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })

const sseToolCall = (id, name, args) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] })

const { createAutomationStore, buildAutomationPrompt } = await import('../runtime/automations.mjs')
const { createFileTools, automationHardBlockReason } = await import('../runtime/tools.mjs')
const { ROOT: APP_ROOT } = await import('../runtime/paths.mjs')

test('自动化任务存储与提示词：校验、增删改、执行记录与计划/规程拼接', () => {
  const store = createAutomationStore({ file: join(tmp, 'automations-unit.json') })
  assert.throws(() => store.add({ title: '缺计划' }), /任务计划/)
  const t = store.add({ title: '整理截图', plan: '第一步查看目录\n第二步归档', rules: '只处理测试目录，不删除原图', acceptance: '输出清单.csv' })
  assert.ok(t.id.startsWith('auto-'))
  assert.equal(store.list().length, 1)
  const prompt = buildAutomationPrompt(t)
  assert.ok(prompt.includes('【任务计划】') && prompt.includes('第一步查看目录'))
  assert.ok(prompt.includes('【操作规程】') && prompt.includes('只处理测试目录'))
  assert.ok(prompt.includes('【交付与验收要求】') && prompt.includes('输出清单.csv'))
  assert.ok(prompt.includes('不再弹窗请求授权'))
  assert.ok(prompt.includes('只有用户点击「停止」'))
  assert.ok(prompt.includes('底线不可突破') && prompt.includes('secrets.dat') && prompt.includes('程序自身文件'))
  const updated = store.update(t.id, { title: '整理截图 v2' })
  assert.equal(updated.title, '整理截图 v2')
  assert.equal(updated.plan, t.plan)
  const marked = store.markRun(t.id, 'sess-abc')
  assert.equal(marked.runCount, 1)
  assert.equal(marked.lastSessionId, 'sess-abc')
  assert.equal(store.remove(t.id), true)
  assert.equal(store.list().length, 0)
})

test('自动化模式硬底线：普通工作区外操作自动放行，密钥/程序自身文件/系统级破坏命令直接拒绝', async () => {
  const tools = createFileTools(wsDir, { automation: true })
  const outsideFile = join(outsideDir, 'auto-unit.txt')
  const w = await tools.call('write_file', { path: outsideFile, content: '自动放行' })
  assert.ok(w.startsWith('已写入'), w)
  assert.equal(readFileSync(outsideFile, 'utf8'), '自动放行')
  const secretFile = join(dataDir, 'secrets.dat')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(secretFile, 'SECRET=1')
  assert.ok((await tools.call('read_file', { path: secretFile })).includes('硬底线保护'))
  const promptPath = join(APP_ROOT, 'runtime', 'prompt.mjs')
  const beforePrompt = readFileSync(promptPath, 'utf8')
  const selfWrite = await tools.call('write_file', { path: promptPath, content: 'HACKED' })
  assert.ok(selfWrite.includes('硬底线保护'), selfWrite)
  assert.equal(readFileSync(promptPath, 'utf8'), beforePrompt, '硬底线拒绝后不得改动程序自身文件')
  const selfDel = await tools.call('delete_file', { path: join(APP_ROOT, 'package.json') })
  assert.ok(selfDel.includes('硬底线保护'), selfDel)
  const secretCmd = await tools.call('run_powershell', { command: `Get-Content '${secretFile}'` })
  assert.ok(secretCmd.includes('硬底线保护'), secretCmd)
  const formatCmd = await tools.call('run_powershell', { command: 'Format-Volume -DriveLetter D' })
  assert.ok(formatCmd.includes('硬底线保护'), formatCmd)
  assert.ok(automationHardBlockReason('Remove-Item -Recurse -Force D:\\'))
  assert.equal(automationHardBlockReason('Get-ChildItem D:\\资料'), '')
})

let fakeLlm = null
let app = null
after(async () => {
  if (fakeLlm) await new Promise((r) => fakeLlm.close(r))
  if (app) await app.close().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
})

test('自动化任务执行：风险确认必填、自动授权不弹窗、允许越界写入与电脑操控、UI 入口与提醒', async () => {
  const captured = []
  let retryHits = 0
  fakeLlm = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const lastUser = String([...msgs].reverse().find((m) => m && m.role === 'user')?.content || '')
      const allUser = msgs.filter((m) => m && m.role === 'user').map((m) => String(m.content || '')).join('\n')
      const toolMsgs = msgs.filter((m) => m && m.role === 'tool')
      if (allUser.includes('自动重试标记')) {
        retryHits += 1
        if (retryHits === 1) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: '模拟接口 500' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        sse(res, sseToolCall('auto_finish', 'finish_automation', { summary: '重试后完成验收' }))
        sseEnd(res)
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (allUser.includes('自动失败不停止标记')) {
        const fails = toolMsgs.length
        if (fails < 4) sse(res, sseToolCall('auto_fail_' + fails, 'run_powershell', { command: "Write-Output '故意失败'; exit 1" }))
        else sse(res, textReply('重试后完成'))
        sseEnd(res)
        return
      }
      if (allUser.includes('自动化测试标记')) {
        captured.push(lastUser)
        if (!toolMsgs.length) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [
            { index: 0, id: 'auto_w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: join(outsideDir, 'auto-out.txt'), content: '自动化越界写入' }) } },
            { index: 1, id: 'auto_c1', type: 'function', function: { name: 'computer', arguments: JSON.stringify({ action: 'screen_info' }) } },
          ] } }] }) + '\n\n')
        } else {
          sse(res, textReply('自动化任务完成'))
        }
        sseEnd(res)
        return
      }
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

  const created = await (await fetch(base + '/api/automations', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '自动化测试标记', plan: '自动化测试计划步骤', rules: '只允许操作测试目录', acceptance: '生成 auto-out.txt' }),
  })).json()
  const automation = created.automation
  assert.ok(automation && automation.id)
  const listed = await (await fetch(base + '/api/automations')).json()
  assert.equal(listed.automations.length, 1)

  const s = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '[自动化] 自动化测试标记' }) })).json()
  const chatUrl = `${base}/api/sessions/${s.id}/chat`

  const noRisk = await rawFetch(chatUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` }, body: JSON.stringify({ automationId: automation.id }) })
  assert.equal(noRisk.status, 400, '未确认风险不得执行自动化任务')
  const badId = await rawFetch(chatUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` }, body: JSON.stringify({ automationId: 'auto-nope', acceptAutomationRisk: true }) })
  assert.equal(badId.status, 404)

  const res = await fetch(chatUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ automationId: automation.id, acceptAutomationRisk: true }) })
  assert.equal(res.status, 200)
  const streamText = await res.text()
  assert.ok(streamText.includes('自动化任务完成'), streamText.slice(-800))
  assert.ok(!streamText.includes('event: permission'), '自动化任务执行期间不得弹权限确认')
  assert.ok(!streamText.includes('电脑操控被拒绝'), '自动化任务中电脑控制应自动授权')
  assert.ok(existsSync(join(outsideDir, 'auto-out.txt')), '自动化任务中工作区外写入应自动授权')
  assert.equal(readFileSync(join(outsideDir, 'auto-out.txt'), 'utf8'), '自动化越界写入')
  assert.ok(captured.length >= 1)
  assert.ok(captured[0].includes('【任务计划】') && captured[0].includes('自动化测试计划步骤'))
  assert.ok(captured[0].includes('【操作规程】') && captured[0].includes('只允许操作测试目录'))
  assert.ok(captured[0].includes('不再弹窗请求授权'))

  await sleep(150)
  const sess = await (await fetch(`${base}/api/sessions/${s.id}`)).json()
  assert.ok(sess.messages.some((m) => m.role === 'tool' && String(m.content || '').includes('已写入')))
  assert.ok(sess.messages.some((m) => m.role === 'tool' && String(m.content || '').includes('屏幕1')))
  const afterList = await (await fetch(base + '/api/automations')).json()
  assert.equal(afterList.automations[0].runCount, 1)
  assert.equal(afterList.automations[0].lastSessionId, s.id)

  const failTask = (await (await fetch(base + '/api/automations', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '自动失败不停止标记', plan: '连续失败测试', rules: '失败也要继续' }),
  })).json()).automation
  const s2 = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '[自动化] 自动失败不停止标记' }) })).json()
  const res2 = await fetch(`${base}/api/sessions/${s2.id}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ automationId: failTask.id, acceptAutomationRisk: true }) })
  const stream2 = await res2.text()
  assert.ok(stream2.includes('重试后完成'), '同一失败 3 次后自动化任务仍应继续，直到完成或用户停止：' + stream2.slice(-1200))
  assert.ok(!stream2.includes('同一失败已连续 3 次仍未通过'), '自动化任务不得因连续失败自动停止')
  await sleep(150)
  const sess2 = await (await fetch(`${base}/api/sessions/${s2.id}`)).json()
  assert.ok(sess2.messages.filter((m) => m.role === 'tool' && m.name === 'run_powershell').length >= 4, '失败 4 次仍继续执行后续步骤')

  const retryTask = (await (await fetch(base + '/api/automations', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '自动重试标记', plan: '模型 500 后继续重试并完成' }),
  })).json()).automation
  const s3 = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '[自动化] 自动重试标记' }) })).json()
  const res3 = await fetch(`${base}/api/sessions/${s3.id}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ automationId: retryTask.id, acceptAutomationRisk: true }) })
  const stream3 = await res3.text()
  assert.equal(retryHits, 2, '首次模型 500 应自动重试一次')
  assert.ok(stream3.includes('自动重试') || stream3.includes('重试'), '自动化模式应审计记录模型异常重试')
  assert.ok(stream3.includes('event: done'), 'finish_automation 后应正常结束本轮：' + stream3.slice(-1000))
  await sleep(100)
  const sess3 = await (await fetch(`${base}/api/sessions/${s3.id}`)).json()
  assert.ok(sess3.messages.some((m) => m.role === 'tool' && m.name === 'finish_automation' && String(m.content || '').includes('确认任务完成')), 'finish_automation 应写入完成确认回执')

  const html = readFileSync(join(process.cwd(), 'web', 'index.html'), 'utf8')
  const js = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
  assert.ok(html.includes('id="openAutomation"') && html.includes('>自动化任务<'))
  assert.ok(html.includes('id="automationMask"') && !html.includes('id="autoRiskAck"'), '自动化风险确认不再用可持久勾选框，每次执行统一弹确认')
  assert.ok(js.includes("const AUTO_RUN_CONFIRM") && js.includes('confirmAutomationRisk'), '保存任务执行与编辑器执行应共用同一确认入口')
  assert.ok(html.includes('安全提醒') && html.includes('不再弹窗请求授权'))
  assert.ok(js.includes('AUTO_RUN_CONFIRM') && js.includes('acceptAutomationRisk: true'))
})

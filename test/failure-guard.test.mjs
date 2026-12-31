import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-loop-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })

const { createFailureGuard, detectToolFailure } = await import('../runtime/failure-guard.mjs')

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

const calls = { main: 0, sub: 0 }
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys = String(msgs[0]?.content || '')
    let lastUser = ''
    let lastUserIdx = -1
    for (let i = 0; i < msgs.length; i += 1) {
      if (msgs[i]?.role !== 'user') continue
      if (String(msgs[i].content || '').startsWith('【系统提醒】')) continue
      lastUser = String(msgs[i].content || ''); lastUserIdx = i
    }
    const toolMsgs = msgs.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool')

    if (sys.includes('总控主助手')) {
      calls.main += 1
      if (lastUser.includes('无上限步数测试')) {
        if (toolMsgs.length < 205) return sse(res, toolCall(`c_${toolMsgs.length}`, 'list_files', { path: '.' }))
        return sse(res, textReply('步数不设上限测试完成'))
      }
      if (lastUser.includes('主助手同一失败测试')) {
        if (toolMsgs.length < 4) return sse(res, toolCall(`f_${toolMsgs.length}`, 'run_powershell', { command: `throw 'same failure' # ${toolMsgs.length + 1}` }))
        return sse(res, textReply('不应走到这里'))
      }
      if (lastUser.includes('子任务失败测试')) {
        if (toolMsgs.length === 0) return sse(res, toolCall('d_1', 'dispatch_task', { domain: '通用办公', title: '子任务失败验证', task: '子任务同一失败测试', approvedExecution: true }))
        return sse(res, textReply('不应继续'))
      }
      return sse(res, textReply('完成'))
    }
    if (sys.includes('子领域专员预设')) {
      calls.sub += 1
      if (toolMsgs.length < 4) return sse(res, toolCall(`sf_${toolMsgs.length}`, 'run_powershell', { command: `throw 'sub failure' # ${toolMsgs.length + 1}` }))
      return sse(res, textReply('不应走到这里'))
    }
    return sse(res, textReply('未知请求'))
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

async function newSession() {
  return await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
}
async function chat(sid, text) {
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  })
  assert.equal(res.status, 200)
  const raw = await res.text()
  return parseSse(raw)
}

test('失败守卫：同一错误即使换了参数/数字也归为同一失败，第 3 次触发', () => {
  const g = createFailureGuard(3)
  assert.equal(detectToolFailure('run_powershell', '退出码：0\n成功：是\n输出：ok'), null)
  assert.equal(g.record('run_powershell', "退出码：1\n成功：否\n输出：\nboom 1").reached, false)
  assert.equal(g.record('run_powershell', "退出码：1\n成功：否\n输出：\nboom 2").reached, false)
  const third = g.record('run_powershell', "退出码：1\n成功：否\n输出：\nboom 3")
  assert.equal(third.count, 3)
  assert.equal(third.reached, true)
  assert.ok(third.label.includes('run_powershell'))

  const g2 = createFailureGuard(3)
  assert.equal(g2.record('read_file', '文件不存在：C:\\a\\b.txt').reached, false)
  assert.equal(g2.record('write_file', '写入被拒绝：x').reached, false)
  assert.equal(g2.record('read_file', '文件不存在：D:\\x\\y.txt').reached, false)
  assert.equal(g2.record('read_file', '文件不存在：D:\\z\\q.txt').reached, true)

  const gSoft = createFailureGuard(3)
  assert.equal(gSoft.record('write_file', '权限不足：禁止写入 C:\\a\\1.txt').reached, false)
  assert.equal(gSoft.record('write_file', '权限不足：禁止写入 D:\\b\\2.txt').count, 2)
  const softThird = gSoft.record('write_file', '权限不足：禁止写入 E:\\c\\3.txt')
  assert.equal(softThird.count, 3, '软失败（权限不足等）也应计入连续失败次数')
  assert.equal(softThird.reached, true)
})

test('工作循环步骤不设上限（超过 200 步仍继续）；同一失败 3 次停止任务并询问用户；子任务同一失败也会停止并上报', async () => {
  const s1 = await newSession()
  const ev1 = await chat(s1.id, '无上限步数测试')
  const done1 = ev1.find((e) => e.event === 'done')
  assert.ok(done1)
  assert.equal(done1.data.reason, 'stop')
  assert.ok(done1.data.stats.steps >= 206, `步数应超过 200 步而不被硬停：${done1.data.stats.steps}`)
  assert.equal(done1.data.stats.toolCount, 205)
  assert.ok(ev1.some((e) => e.event === 'segment' && e.data.text.includes('步数不设上限测试完成')))
  const softReminders = ev1.filter((e) => e.event === 'audit' && e.data.text.includes('没有新交付或关键进展'))
  assert.ok(softReminders.length >= 3, `应出现 60/120/180 步软提醒：${softReminders.length}`)
  assert.ok(softReminders[0].data.text.includes('60 步') && softReminders[0].data.text.includes('不停止任务'))
  assert.ok(!ev1.some((e) => e.event === 'audit' && e.data.text.includes('上限')), '不应出现步数上限提醒或硬停')

  calls.main = 0
  const s2 = await newSession()
  const ev2 = await chat(s2.id, '主助手同一失败测试')
  const done2 = ev2.find((e) => e.event === 'done')
  assert.equal(done2.data.reason, 'needs-user')
  assert.equal(done2.data.stats.toolCount, 3)
  assert.equal(done2.data.stats.modelCalls, 3, '第 3 次失败后应停止，不再请求模型')
  assert.equal(calls.main, 3)
  const question2 = ev2.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(question2.includes('同一失败已连续 3 次'))
  assert.ok(question2.includes('run_powershell'))
  assert.ok(question2.includes('需要你确认下一步'))
  assert.ok(ev2.some((e) => e.event === 'audit' && e.data.text.includes('已停止任务并向用户询问')))
  const saved2 = await (await fetch(`${base}/api/sessions/${s2.id}`)).json()
  assert.ok(saved2.messages.some((m) => m.role === 'assistant' && String(m.content).includes('同一失败已连续 3 次')))
  assert.ok(saved2.worklog.some((w) => w.kind === 'note' && w.text.includes('已停止任务并向用户询问')))

  calls.main = 0
  calls.sub = 0
  const s3 = await newSession()
  const ev3 = await chat(s3.id, '子任务失败测试')
  const done3 = ev3.find((e) => e.event === 'done')
  assert.equal(done3.data.reason, 'needs-user')
  assert.equal(done3.data.stats.subCount, 1)
  assert.equal(calls.main, 1, '子任务停止后主助手不再请求模型')
  assert.equal(calls.sub, 3, '子任务第 3 次失败后应停止')
  assert.equal(done3.data.stats.modelCalls, 4, '主助手 1 次 + 子任务 3 次')
  const question3 = ev3.filter((e) => e.event === 'segment').map((e) => e.data.text).join('\n')
  assert.ok(question3.includes('同一失败已连续 3 次'))
  assert.ok(question3.includes('子任务'))
  assert.ok(ev3.some((e) => e.event === 'audit' && e.data.text.includes('子任务') && e.data.text.includes('已停止子任务')))
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})
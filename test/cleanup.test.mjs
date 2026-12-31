import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-clean-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })
mkdirSync(join(wsDir, 'work'), { recursive: true })

const { createFileTools, isExplicitPermanentDelete } = await import('../runtime/tools.mjs')
const { ensureSessionTempDir, cleanSessionTempDir } = await import('../runtime/cleanup.mjs')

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

const seen = { sys: '', tempDir: '' }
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
      if (msgs[i]?.role === 'user') { lastUser = String(msgs[i].content || ''); lastUserIdx = i }
    }
    const toolMsgs = msgs.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool')
    if (!sys.includes('总控主助手')) return sse(res, textReply('未知请求'))
    seen.sys = msgs.map((m) => String(m?.content || '')).join('\n')
    const m = seen.sys.match(/临时目录：(.+?)（/)
    if (m) seen.tempDir = m[1].trim()

    if (lastUser.includes('测试临时文件清洁')) {
      if (toolMsgs.length === 0) return sse(res, toolCall('c_w', 'write_file', { path: join(seen.tempDir, '中间.txt'), content: '临时内容' }))
      if (toolMsgs.length === 1) return sse(res, toolCall('c_ps', 'run_powershell', { command: "Set-Content -LiteralPath \"$env:TEMP\\env-probe.txt\" -Value 'ok'" }))
      return sse(res, textReply('临时文件已清理完成'))
    }
    if (lastUser.includes('普通删除测试')) {
      if (toolMsgs.length === 0) return sse(res, toolCall('c_del1', 'delete_file', { path: 'work/gate.txt', permanent: true }))
      return sse(res, textReply('已按回收站规则处理'))
    }
    if (lastUser.includes('彻底删除测试')) {
      if (toolMsgs.length === 0) return sse(res, toolCall('c_del2', 'delete_file', { path: 'work/gate2.txt', permanent: true }))
      return sse(res, textReply('已彻底删除'))
    }
    return sse(res, textReply('完成'))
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

async function fetchJson(url, opts) {
  return await (await fetch(url, opts)).json()
}
async function newSession() {
  return await fetchJson(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
}
async function chatAndWait(sid, text) {
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  })
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let all = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    const chunk = dec.decode(value, { stream: true })
    buf += chunk
    all += chunk
    let pos
    while ((pos = buf.indexOf('\n\n')) >= 0) buf = buf.slice(pos + 2)
  }
  const eventNames = [...all.matchAll(/event:\s*(\w+)/g)].map((m) => m[1])
  assert.ok(eventNames.includes('close') || eventNames.includes('done'), `未知事件流：${all.slice(0, 300)}`)
  return all
}

test('工具层：delete_file 默认回收站，未授权拒绝永久删除，授权后彻底删除，临时目录自动清理', async () => {
  assert.equal(isExplicitPermanentDelete('把这个文件删了'), false)
  assert.equal(isExplicitPermanentDelete('把临时文件删掉吧'), false)
  assert.equal(isExplicitPermanentDelete('把临时文件删掉吧', '删除垃圾文件直接清除，不进回收站。'), true)
  assert.equal(isExplicitPermanentDelete('清理一下临时目录', '垃圾直接清除，不进回收站'), true)
  assert.equal(isExplicitPermanentDelete('不要彻底删除，帮我清理一下', '删除垃圾文件直接清除，不进回收站。'), false)
  assert.equal(isExplicitPermanentDelete('别删了', '垃圾直接清除'), false)
  assert.equal(isExplicitPermanentDelete('普通删除测试', '不要彻底删除垃圾文件'), false)
  assert.equal(isExplicitPermanentDelete('确认彻底删除'), true)
  assert.equal(isExplicitPermanentDelete('永久删除这个目录'), true)
  const loopSrc = readFileSync(join(import.meta.dirname, '..', 'runtime', 'agent-loop.mjs'), 'utf8')
  assert.ok(loopSrc.includes('isExplicitPermanentDelete(lastUserText, cfg.engineeringRules)'), '主循环应把工程执行规则纳入永久删除判定')

  const tools = createFileTools(wsDir, { tempDir: ensureSessionTempDir(wsDir, 't1') })
  assert.ok(tools.names.includes('delete_file'))

  writeFileSync(join(wsDir, 'work', 'keep.txt'), 'a', 'utf8')
  const blocked = await tools.call('delete_file', { path: 'work/keep.txt', permanent: true })
  assert.ok(blocked.includes('永久删除被拒绝'))
  assert.ok(existsSync(join(wsDir, 'work', 'keep.txt')))

  const rootDenied = await tools.call('delete_file', { path: '.' })
  assert.ok(rootDenied.includes('删除被拒绝'))

  const recycled = await tools.call('delete_file', { path: 'work/keep.txt' })
  assert.ok(recycled.includes('已移入回收站'), recycled)
  assert.ok(!existsSync(join(wsDir, 'work', 'keep.txt')))

  writeFileSync(join(wsDir, 'work', 'gone.txt'), 'b', 'utf8')
  const permanent = createFileTools(wsDir, { explicitPermanentDelete: true })
  const gone = await permanent.call('delete_file', { path: 'work/gone.txt', permanent: true })
  assert.ok(gone.includes('已彻底删除'), gone)
  assert.ok(!existsSync(join(wsDir, 'work', 'gone.txt')))

  const tempDir = ensureSessionTempDir(wsDir, 't1')
  const ps = await tools.call('run_powershell', { command: "Set-Content -LiteralPath \"$env:TEMP\\probe.txt\" -Value 'ok'" })
  assert.ok(ps.includes('成功：是'), ps)
  assert.ok(existsSync(join(tempDir, 'probe.txt')))
  assert.equal(cleanSessionTempDir(wsDir, 't1'), 1)
  assert.ok(!existsSync(tempDir))
  assert.ok(!existsSync(join(wsDir, '.tmp')))
})

test('端到端：临时目录注入与轮次结束自动清理，永久删除需用户明确确认', async () => {
  const s1 = await newSession()
  await chatAndWait(s1.id, '请测试临时文件清洁')
  assert.ok(seen.sys.includes('【临时目录】') || seen.sys.includes('临时目录：'))
  assert.ok(seen.sys.includes('删除文件：'))
  assert.ok(seen.tempDir && seen.tempDir.includes('.tmp'))
  assert.ok(!existsSync(join(wsDir, '.tmp')), '任务结束后 .tmp 应被自动清理')
  const saved1 = await fetchJson(`${base}/api/sessions/${s1.id}`)
  assert.ok(saved1.worklog.some((w) => w.kind === 'note' && w.text.includes('自动清理临时文件')), JSON.stringify(saved1.worklog))

  writeFileSync(join(wsDir, 'work', 'gate.txt'), 'keep', 'utf8')
  const s2 = await newSession()
  await chatAndWait(s2.id, '普通删除测试')
  assert.ok(existsSync(join(wsDir, 'work', 'gate.txt')), '普通删除请求不得直接彻底删除')
  const saved2 = await fetchJson(`${base}/api/sessions/${s2.id}`)
  assert.ok(saved2.messages.some((m) => m.role === 'tool' && m.name === 'delete_file' && m.content.includes('永久删除被拒绝')))

  writeFileSync(join(wsDir, 'work', 'gate2.txt'), 'bye', 'utf8')
  const s3 = await newSession()
  await chatAndWait(s3.id, '彻底删除测试')
  assert.ok(!existsSync(join(wsDir, 'work', 'gate2.txt')), '用户明确要求彻底删除后才可永久删除')
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

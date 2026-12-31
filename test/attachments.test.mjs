import { test } from 'node:test'
import '../test-lib/http-helpers.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAttachmentInputs, MAX_ATTACHMENT_BYTES } from '../runtime/attachments.mjs'
import { buildOpenAIBody, buildResponsesBody, buildAnthropicBody, buildGeminiBody } from '../runtime/llm.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'ty-attach-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'

function sseText(text) {
  const chunks = [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
}

const captured = []
const fakeLlm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    captured.push(JSON.parse(raw || '{}'))
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.end(sseText('已收到附件。'))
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
    providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' } },
    removed: [],
  },
  subModels: {},
}), 'utf8')

const { createApp } = await import('../server.mjs')
const { setRecordsEnabled } = await import('../runtime/records.mjs')
setRecordsEnabled(true)
const app = createApp()
await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${app.server.address().port}`

function dataUrl(mime, buf) {
  return `data:${mime};base64,${buf.toString('base64')}`
}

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

test('附件解析不限格式：按扩展名补 MIME、上限校验', () => {
  const md = Buffer.from('# 标题\n正文', 'utf8')
  const ok = parseAttachmentInputs([{ name: '说明.md', mime: '', dataUrl: dataUrl('application/octet-stream', md) }], null)
  assert.equal(ok.error, undefined)
  assert.equal(ok.attachments[0].mime, 'text/markdown')
  assert.deepEqual(ok.attachments[0].buf, md)

  const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x7f])
  const any = parseAttachmentInputs([{ name: '报告.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataUrl: dataUrl('application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx) }], null)
  assert.equal(any.error, undefined)
  assert.equal(any.attachments[0].size, docx.length)

  const zero = parseAttachmentInputs([{ name: '空文件.xyz', mime: 'application/octet-stream', dataUrl: 'data:application/octet-stream;base64,' }], null)
  assert.equal(zero.error, undefined)
  assert.equal(zero.attachments[0].size, 0)

  const tooMany = parseAttachmentInputs(Array.from({ length: 9 }, (_, i) => ({ name: `f${i}.bin`, dataUrl: 'data:application/octet-stream;base64,QQ==' })), null)
  assert.ok(tooMany.error.includes('最多'))

  const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 1)
  const tooBig = parseAttachmentInputs([{ name: '大文件.bin', mime: 'application/octet-stream', dataUrl: dataUrl('application/octet-stream', big) }], null)
  assert.ok(tooBig.error.includes('不能超过'))
})

test('四种模型协议只内联白名单附件：图片、PDF、纯文本；其他格式不直塞接口', () => {
  const messages = [{
    role: 'user',
    content: '看附件',
    images: ['data:image/png;base64,QUJD'],
    files: [
      { name: '报告.pdf', mime: 'application/pdf', dataUrl: 'data:application/pdf;base64,QkJD' },
      { name: '报告.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataUrl: 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,QkJD' },
    ],
  }]
  const profile = { model: 'm', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1' }

  const oa = buildOpenAIBody({ profile, messages, tools: [], maxTokens: 100, temperature: 0.2 })
  const oaParts = oa.messages[0].content
  assert.ok(oaParts.some((p) => p.type === 'image_url'))
  const oaFiles = oaParts.filter((p) => p.type === 'file')
  assert.equal(oaFiles.length, 1)
  assert.equal(oaFiles[0].file.filename, '报告.pdf')
  assert.ok(oaFiles[0].file.file_data.startsWith('data:application/pdf'))

  const rs = buildResponsesBody({ profile, messages, tools: [], maxTokens: 100, temperature: 0.2 })
  const rsParts = rs.input[0].content
  assert.ok(rsParts.some((p) => p.type === 'input_image'))
  assert.equal(rsParts.filter((p) => p.type === 'input_file').length, 1)

  const an = buildAnthropicBody({ profile: { ...profile, protocol: 'anthropic' }, messages, tools: [], maxTokens: 100 })
  const anBlocks = an.messages[0].content
  assert.ok(anBlocks.some((b) => b.type === 'image'))
  assert.equal(anBlocks.filter((b) => b.type === 'document').length, 1)
  assert.equal(anBlocks.find((b) => b.type === 'document').source.media_type, 'application/pdf')
  assert.ok(!anBlocks.some((b) => b.type === 'document' && String(b.source.media_type).includes('wordprocessingml')))

  const gm = buildGeminiBody({ profile: { ...profile, protocol: 'gemini' }, messages, tools: [], maxTokens: 100, temperature: 0.2 })
  const gmParts = gm.contents[0].parts
  assert.equal(gmParts.filter((p) => p.inlineData).length, 2)
  assert.ok(gmParts.some((p) => p.inlineData && p.inlineData.mimeType === 'application/pdf'))
  assert.ok(!gmParts.some((p) => p.inlineData && String(p.inlineData.mimeType).includes('wordprocessingml')))
})

test('上传任意格式文件：落盘、回传模型、历史读取、旧图片参数兼容', async () => {
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x7f, 0x80])
  const txt = Buffer.from('第一行\n第二行', 'utf8')
  const custom = Buffer.from('任意二进制内容', 'utf8')
  const bmp = Buffer.from('BMfakebmpdata', 'ascii')
  const md = Buffer.from('# 附件说明\n正文', 'utf8')
  const attachments = [
    { name: '报告.docx', mime: docxMime, dataUrl: dataUrl(docxMime, docx) },
    { name: '说明.txt', mime: 'text/plain', dataUrl: dataUrl('text/plain', txt) },
    { name: '自定义.xyz', mime: 'application/octet-stream', dataUrl: dataUrl('application/octet-stream', custom) },
    { name: '图片.bmp', mime: 'image/bmp', dataUrl: dataUrl('image/bmp', bmp) },
    { name: '笔记.md', mime: '', dataUrl: dataUrl('application/octet-stream', md) },
  ]

  const created = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const sid = created.id
  captured.length = 0
  const res = await fetch(`${base}/api/sessions/${sid}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '请查看附件', attachments }),
  })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  assert.ok(events.some((e) => e.event === 'done'))
  assert.ok(events.filter((e) => e.event === 'segment').map((e) => e.data.text).join('').includes('已收到附件'))

  const saved = await (await fetch(`${base}/api/sessions/${sid}`)).json()
  const userMsg = saved.messages.filter((m) => m.role === 'user').pop()
  assert.equal(userMsg.attachments.length, 5)
  assert.deepEqual(userMsg.attachments.map((a) => a.name), ['报告.docx', '说明.txt', '自定义.xyz', '图片.bmp', '笔记.md'])
  assert.equal(userMsg.attachments[0].mime, docxMime)
  assert.equal(userMsg.attachments[3].mime, 'image/bmp')
  assert.equal(userMsg.attachments[4].mime, 'text/markdown')
  for (const a of userMsg.attachments) {
    assert.ok(existsSync(a.path), `附件应落盘：${a.path}`)
    assert.ok(a.path.startsWith(join(wsDir, '附件', sid)))
  }
  assert.deepEqual(readFileSync(userMsg.attachments[0].path), docx)
  assert.deepEqual(readFileSync(userMsg.attachments[1].path), txt)
  assert.deepEqual(readFileSync(userMsg.attachments[2].path), custom)
  assert.deepEqual(readFileSync(userMsg.attachments[4].path), md)

  // 发给模型的请求：图片内联 image_url，纯文本解码进文本，docx/xyz 等非白名单只在说明里给路径和读取指引
  const req = captured[0]
  const llmMsg = req.messages.filter((m) => m.role === 'user').pop()
  assert.equal(typeof llmMsg.content, 'string', '非白名单光栅图不应触发多模态数组，文字说明直接以字符串发送')
  const textPart = { text: llmMsg.content }
  assert.ok(textPart.text.includes('报告.docx'))
  assert.ok(textPart.text.includes(userMsg.attachments[0].path))
  assert.ok(textPart.text.includes('未内联'))
  assert.ok(textPart.text.includes('图片.bmp'))
  assert.ok(textPart.text.includes('非光栅图片'))
  assert.ok(textPart.text.includes('【附件文本：说明.txt】'))
  assert.ok(textPart.text.includes('第一行'))
  assert.ok(textPart.text.includes('【附件文本：笔记.md】'))
  assert.ok(textPart.text.includes('# 附件说明'))
  assert.equal((llmMsg.content.match(/"type":"image_url"/g) || []).length, 0)

  // 历史附件可通过接口原样读取：非白名单类型强制 octet-stream 下载并带安全响应头
  const fileUrl = `${base}/api/sessions/${sid}/attachments/${encodeURIComponent(userMsg.attachments[0].file)}`
  const dl = await fetch(fileUrl)
  assert.equal(dl.status, 200)
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream')
  assert.ok(dl.headers.get('content-disposition').startsWith('attachment;'))
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff')
  assert.ok(dl.headers.get('content-security-policy').includes("default-src 'none'"))
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), docx)
  const bad = await fetch(`${base}/api/sessions/${sid}/attachments/${encodeURIComponent('../secret.txt')}`)
  assert.equal(bad.status, 404)

  // 记录归档包含附件名
  const recordFile = readdirSync(join(wsDir, '记录')).find((n) => n.endsWith('.md'))
  assert.ok(readFileSync(join(wsDir, '记录', recordFile), 'utf8').includes('报告.docx'))

  // 仅发附件不发文字也能创建会话；旧 images 字段仍兼容
  const created2 = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  const legacy = await fetch(`${base}/api/sessions/${created2.id}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ images: ['data:image/png;base64,iVBORw0KGgo='] }),
  })
  assert.equal(legacy.status, 200)
  await legacy.text()
  const saved2 = await (await fetch(`${base}/api/sessions/${created2.id}`)).json()
  const u2 = saved2.messages.filter((m) => m.role === 'user').pop()
  assert.equal(u2.attachments.length, 1)
  assert.equal(u2.attachments[0].mime, 'image/png')
  assert.ok(existsSync(u2.attachments[0].path))
})

test.after(async () => {
  await app.close()
  await new Promise((r) => fakeLlm.close(r))
  rmSync(tmp, { recursive: true, force: true })
})
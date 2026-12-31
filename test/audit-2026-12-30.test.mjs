import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit30-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })

const { parseAttachmentInputs, safeAttachmentServe, matchesRasterMagic } = await import('../runtime/attachments.mjs')
const { resolveToolPath, isExplicitPermanentDelete } = await import('../runtime/tools.mjs')
const { safeChildEnv } = await import('../runtime/env.mjs')
const { loadConfig, saveConfig } = await import('../runtime/config.mjs')
const { chooseCompactionCut, contextMessagesOf } = await import('../runtime/context.mjs')

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const toDataUrl = (mime, buf) => `data:${mime};base64,${buf.toString('base64')}`

test('附件 MIME 不信任客户端：伪造扩展名/MIME 不内联，真实光栅图才 inline', () => {
  const html = Buffer.from('<script>alert(1)</script>')
  const p1 = parseAttachmentInputs([{ name: 'evil.png', mime: 'image/png', dataUrl: toDataUrl('image/png', html) }], [])
  assert.equal(p1.attachments[0].mime, 'application/octet-stream')
  assert.equal(safeAttachmentServe('evil.png', html).inline, false)
  const svg = parseAttachmentInputs([{ name: 'x.svg', mime: 'image/svg+xml', dataUrl: toDataUrl('image/svg+xml', Buffer.from('<svg onload=alert(1)>')) }], [])
  assert.equal(svg.attachments[0].mime, 'image/svg+xml')
  assert.equal(safeAttachmentServe('x.svg', Buffer.from('<svg/>')).inline, false)
  const legacySpoof = parseAttachmentInputs([], [toDataUrl('image/png', html)])
  assert.equal(legacySpoof.attachments[0].mime, 'application/octet-stream')
  const ok = parseAttachmentInputs([{ name: 'ok.png', mime: 'text/html', dataUrl: toDataUrl('text/html', PNG_BYTES) }], [])
  assert.equal(ok.attachments[0].mime, 'image/png')
  assert.equal(safeAttachmentServe('ok.png', PNG_BYTES).inline, true)
  assert.equal(matchesRasterMagic(html, 'image/png'), false)
})

test('工作区路径解析拦截 junction 越界', () => {
  const outside = join(tmp, 'outside')
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8')
  const link = join(wsDir, 'link')
  symlinkSync(outside, link, 'junction')
  try {
    const r = resolveToolPath(wsDir, 'link/secret.txt')
    assert.equal(r.inside, false, '经 junction 指向工作区外的路径必须判定为越界')
    assert.throws(() => resolveToolPath(wsDir, 'link/new.txt', { forWrite: true }), /工作区外/)
  } finally {
    try { rmdirSync(link) } catch { /* 忽略 */ }
  }
})

test('永久删除授权识别否定句', () => {
  assert.equal(isExplicitPermanentDelete('把临时文件删掉吧'), false)
  assert.equal(isExplicitPermanentDelete('不要彻底删除这个文件'), false)
  assert.equal(isExplicitPermanentDelete('先不要永久删除，放回收站就行'), false)
  assert.equal(isExplicitPermanentDelete('请彻底删除这个文件'), true)
  assert.equal(isExplicitPermanentDelete('清空回收站'), true)
})

test('子进程环境变量黑名单屏蔽密钥并保留系统运行变量', () => {
  process.env.AUDIT_TEST_API_KEY = 'sk-secret'
  process.env.TY_LOCAL_KEY = 'sk-ty'
  process.env.QH_SECRET_TOKEN = 'tok'
  try {
    const env = safeChildEnv({ TY_TOOL_ARGS: '{}', AUDIT_TEST_API_KEY: 'explicit' })
    assert.equal(env.AUDIT_TEST_API_KEY, 'explicit')
    assert.equal(safeChildEnv().AUDIT_TEST_API_KEY, undefined)
    assert.equal(safeChildEnv().TY_LOCAL_KEY, undefined)
    assert.equal(safeChildEnv().QH_SECRET_TOKEN, undefined)
    assert.equal(env.TY_TOOL_ARGS, '{}')
    assert.ok(env.PATH || env.Path)
    assert.ok(env.SystemRoot || env.SYSTEMROOT)
  } finally {
    delete process.env.AUDIT_TEST_API_KEY
    delete process.env.TY_LOCAL_KEY
    delete process.env.QH_SECRET_TOKEN
  }
})

test('配置损坏保留原文件并存备份，保存为原子写', () => {
  const cfgFile = join(dataDir, 'config.json')
  writeFileSync(cfgFile, '{ broken json', 'utf8')
  const cfg = loadConfig()
  assert.ok(cfg.llm && Array.isArray(cfg.llm.removed))
  assert.equal(readFileSync(cfgFile, 'utf8'), '{ broken json', '损坏的原配置不能被默认配置覆盖')
  assert.ok(readdirSync(dataDir).some((n) => n.startsWith('config.json.corrupt-')))
  cfg.workspaceDir = wsDir
  saveConfig(cfg)
  assert.equal(loadConfig().workspaceDir, wsDir)
  assert.ok(!readdirSync(dataDir).some((n) => n.endsWith('.tmp')))
})

test('压缩切点保留最后一个完整消息组，压缩后超长工具参数只留预览', () => {
  const big = '中'.repeat(30000)
  const msgs = [
    { role: 'user', content: '写大文件' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ content: big }) } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'write_file', content: '已写入' },
  ]
  const cut = chooseCompactionCut(msgs, { contextWindow: 20000, keepPercent: 20 })
  assert.equal(cut, 1)
  assert.ok(cut + msgs.slice(cut).length === msgs.length)
  assert.equal(msgs[cut].role, 'assistant')
  assert.equal(msgs[cut + 1].role, 'tool')
  const session = { messages: msgs, context: { compactedThrough: cut, summary: '摘要' } }
  const out = contextMessagesOf(session)
  const assistant = out.find((m) => m.role === 'assistant')
  assert.ok(assistant.tool_calls[0].function.arguments.length < 600)
  assert.ok(!assistant.tool_calls[0].function.arguments.includes('中'.repeat(500)))
})

test.after(() => { rmSync(tmp, { recursive: true, force: true }) })

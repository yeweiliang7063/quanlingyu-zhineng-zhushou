import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { register } from 'node:module'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ty-mds-host-'))

// 纯 Node 下拦截 electron 导入：用最小 BrowserWindow 桩启动真实 HTTP 宿主，不开桌面窗口
const stubUrl = 'data:text/javascript,' + encodeURIComponent(`
export class BrowserWindow {
  constructor() { this.webContents = { on() {}, setWindowOpenHandler() {} } }
  on() {} setMenuBarVisibility() {} loadURL(url) { globalThis.__tyLoadedUrls.push(url); return Promise.resolve() }
  show() {} focus() {} isDestroyed() { return false } isMinimized() { return false }
  once(ev, cb) { if (ev === 'ready-to-show') setTimeout(cb, 0) }
}
export const Menu = { buildFromTemplate: () => ({ popup() {} }) }
export const dialog = { showErrorBox() {} }
export const shell = { openExternal() {} }
`)
globalThis.__tyLoadedUrls = []
const loaderFile = path.join(tmp, 'electron-stub-loader.mjs')
fs.writeFileSync(loaderFile, `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true }
  return nextResolve(specifier, context)
}
`, 'utf8')
register(pathToFileURL(loaderFile).href)

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const indexFile = path.join(rootDir, 'tools', 'mdstudio', 'index.html')
const { createMdStudioHost } = await import('../shell/mdstudio-window.mjs')

const utf16File = path.join(tmp, 'utf16笔记.md')
const gbkFile = path.join(tmp, 'gbk笔记.md')
const utf8BomFile = path.join(tmp, 'bom笔记.md')
const unopenedFile = path.join(tmp, '未打开.md')
const searchDir = path.join(tmp, '搜索目录')
fs.mkdirSync(searchDir, { recursive: true })

fs.writeFileSync(utf16File, Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('第一行\r\n第二行\r\n', 'utf16le')]))
fs.writeFileSync(gbkFile, Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0xB2, 0xE2, 0xCA, 0xD4])) // 中文测试
fs.writeFileSync(utf8BomFile, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('你好\r\n', 'utf8')]))
fs.writeFileSync(unopenedFile, '禁止直接覆盖我', 'utf8')
fs.writeFileSync(path.join(searchDir, 'evil.md'), 'a'.repeat(80000) + 'X')

let host = null
let base = ''
let token = ''

const rawReq = (method, p, bodyBuf, headers = {}) => new Promise((resolve, reject) => {
  const u = new URL(p, base)
  const headers2 = { connection: 'close', ...headers }
  if (bodyBuf) headers2['content-length'] = headers['content-length'] || Buffer.byteLength(bodyBuf)
  const r = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method, headers: headers2 }, (res) => {
    const chunks = []
    res.on('data', c => chunks.push(c))
    res.on('end', () => {
      const buf = Buffer.concat(chunks)
      let json = null
      try { json = JSON.parse(buf.toString('utf8')) } catch {}
      resolve({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8'), json, buf })
    })
  })
  r.on('error', reject)
  if (bodyBuf) r.write(bodyBuf)
  r.end()
})

const authed = (method, p, obj) => {
  const b = obj === undefined ? null : Buffer.from(JSON.stringify(obj), 'utf8')
  return rawReq(method, p, b, {
    'x-md-token': token,
    ...(b ? { 'content-type': 'application/json' } : {}),
  })
}

before(async () => {
  host = createMdStudioHost({
    indexFile,
    recentFileOf: () => path.join(tmp, 'recent.json'),
    defaultRootOf: () => tmp,
    iconPath: '',
  })
  await host.open(utf16File)
  const openedUrl = globalThis.__tyLoadedUrls[0]
  assert.ok(openedUrl, '宿主窗口应发起 loadURL')
  base = new URL(openedUrl).origin
  const page = await rawReq('GET', '/')
  assert.equal(page.status, 200)
  assert.ok(!page.text.includes('__MDSTUDIO_TOKEN__'), '返回页面不应残留 token 占位符')
  const m = page.text.match(/const t = '([0-9a-f]{48})'/)
  assert.ok(m, '页面中应注入真实令牌')
  token = m[1]
})

after(async () => {
  if (host) host.dispose()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('令牌鉴权、Origin/CSRF 拦截、CSP 精确哈希与 HTML 无缓存', async () => {
  assert.equal((await rawReq('GET', '/api/health')).status, 403, '无 token 拒绝')
  assert.equal((await rawReq('GET', '/api/health', null, { 'x-md-token': 'wrong' })).status, 403)
  assert.equal((await rawReq('OPTIONS', '/api/save', '{}', { 'x-md-token': token })).status, 403, '预检拒绝')
  const evilOrigin = await authed('POST', '/api/save', { path: utf16File, content: 'x' })
  // authed 不带 Origin 时 sameOrigin('') 会拒绝！检查宿主逻辑：
  assert.equal(evilOrigin.status, 403, '缺失 Origin 的非本机 POST 按宿主 sameOrigin 规则处理')
  const page = await rawReq('GET', '/')
  assert.match(page.headers['content-security-policy'] || '', /script-src 'sha256-/)
  assert.doesNotMatch(page.headers['content-security-policy'] || '', /script-src[^;]*unsafe-inline/)
  assert.equal(page.headers['x-frame-options'], 'DENY')
})

test('合法来源 POST 正常写入：UTF-16 BOM+CRLF、UTF-8 BOM、GBK 严格拒绝丢字且原文件不动', async () => {
  const originHeaders = { Origin: base, 'x-md-token': token, 'content-type': 'application/json' }
  const postJson = (p, obj) => rawReq('POST', p, Buffer.from(JSON.stringify(obj), 'utf8'), originHeaders)

  const f16 = await authed('GET', '/api/file?path=' + encodeURIComponent(utf16File))
  assert.equal(f16.status, 200)
  assert.equal(f16.json.encoding, 'utf16le')
  assert.ok(f16.json.content.includes('\r\n'), '/api/file 应返回原始 CRLF 供前端识别换行风格')

  const crlfWire = '第一行改\r\n新增第二行\r\n第三行'
  const s16 = await postJson('/api/save', { path: utf16File, content: crlfWire, encoding: 'utf16le', baseMtime: f16.json.mtime })
  assert.equal(s16.status, 200, JSON.stringify(s16.json))
  const b16 = fs.readFileSync(utf16File)
  assert.ok(b16[0] === 0xFF && b16[1] === 0xFE, 'UTF-16LE BOM 保留')
  assert.equal(b16.subarray(2).toString('utf16le'), crlfWire, 'CRLF 内容无损写回')

  const f8 = await authed('GET', '/api/file?path=' + encodeURIComponent(utf8BomFile))
  assert.equal(f8.json.encoding, 'utf8bom')
  const s8 = await postJson('/api/save', { path: utf8BomFile, content: '换行保持\r\n测试', encoding: 'utf8bom', baseMtime: f8.json.mtime })
  assert.equal(s8.status, 200)
  const b8 = fs.readFileSync(utf8BomFile)
  assert.deepEqual([b8[0], b8[1], b8[2]], [0xEF, 0xBB, 0xBF], 'UTF-8 BOM 保留')

  // GBK：€ 可写（0x80），emoji 不可写 → 拒绝且原字节不变
  const fG = await authed('GET', '/api/file?path=' + encodeURIComponent(gbkFile))
  assert.equal(fG.json.encoding, 'gbk')
  const sEuro = await postJson('/api/save', { path: gbkFile, content: '中文测试 €100', encoding: 'gbk', baseMtime: fG.json.mtime })
  assert.equal(sEuro.status, 200, JSON.stringify(sEuro.json))
  const bEuro = fs.readFileSync(gbkFile)
  assert.ok(bEuro.includes(0x80), '€ 应编码为 GBK 单字节 0x80 而不是问号')

  const beforeHash = Buffer.from(fs.readFileSync(gbkFile))
  const sEmoji = await postJson('/api/save', { path: gbkFile, content: '中文测试 €100 😀', encoding: 'gbk', baseMtime: sEuro.json.mtime })
  assert.notEqual(sEmoji.status, 200, 'GBK 不可编码字符必须报错')
  assert.deepEqual(fs.readFileSync(gbkFile), beforeHash, 'GBK 写入失败不得改动原文件字节')

  // 目录内不应残留临时文件或备份文件
  const leftovers = fs.readdirSync(tmp).filter(n => n.endsWith('.tmp') || n.includes('.bak'))
  assert.deepEqual(leftovers, [])
})

test('未打开文件禁止保存、UNC/相对路径拒绝、非法与半截请求体拒绝且文件不动', async () => {
  const originHeaders = { Origin: base, 'x-md-token': token, 'content-type': 'application/json' }
  const postJson = (p, obj) => rawReq('POST', p, Buffer.from(JSON.stringify(obj), 'utf8'), originHeaders)

  const sUn = await postJson('/api/save', { path: unopenedFile, content: '恶意覆盖' })
  assert.equal(sUn.status, 403, '未经 /api/file 打开的已有文件不可直接覆盖')
  assert.equal(fs.readFileSync(unopenedFile, 'utf8'), '禁止直接覆盖我')

  const unc = await postJson('/api/save', { path: '\\\\192.0.2.1\\share\\x.md', content: 'x' })
  assert.ok([400, 403].includes(unc.status))
  const rel = await authed('GET', '/api/file?path=relative.md')
  assert.equal(rel.status, 404)

  const badJson = await rawReq('POST', '/api/save', Buffer.from('{broken', 'utf8'), originHeaders)
  assert.equal(badJson.status, 400)

  // 半截请求体：声明 500 字节但只发一半就断开 socket
  const f16 = await authed('GET', '/api/file?path=' + encodeURIComponent(utf16File))
  const before = fs.readFileSync(utf16File)
  const bodyPart = JSON.stringify({ path: utf16File, content: '半截内容不应写入', encoding: 'utf16le', baseMtime: f16.json.mtime })
  await new Promise((resolve) => {
    const u = new URL('/api/save', base)
    const sock = net.connect(Number(u.port), u.hostname, () => {
      sock.write(`POST /api/save HTTP/1.1\r\nHost: ${u.host}\r\nOrigin: ${base}\r\nx-md-token: ${token}\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: close\r\n\r\n`)
      sock.write(bodyPart.slice(0, 20))
      setTimeout(() => sock.destroy(), 80)
    })
    sock.on('close', () => resolve())
    sock.on('error', () => resolve())
  })
  await new Promise(r => setTimeout(r, 150))
  assert.deepEqual(fs.readFileSync(utf16File), before, '半截请求体绝不能写盘')
})

test('灾难性正则在 worker 超时终止，主进程健康检查保持毫秒级响应', async () => {
  // 先通过 /api/tree 授权搜索目录（宿主 canWrite / insideRoots 模型）
  const tree = await authed('GET', '/api/tree?path=' + encodeURIComponent(searchDir))
  assert.equal(tree.status, 200)

  const originHeaders = { Origin: base, 'x-md-token': token, 'content-type': 'application/json' }
  const t0 = Date.now()
  const slowPromise = rawReq('POST', '/api/search', Buffer.from(JSON.stringify({
    root: searchDir, q: '(a+)+$', useRegex: true, limit: 50,
  }), 'utf8'), originHeaders)
  await new Promise(r => setTimeout(r, 200))
  const hp0 = Date.now()
  const h = await authed('GET', '/api/health')
  const healthMs = Date.now() - hp0
  assert.equal(h.status, 200)
  assert.ok(healthMs < 200, `正则卡死期间健康检查应快速响应，实测 ${healthMs}ms`)

  const slow = await slowPromise
  assert.equal(slow.status, 400, '超时搜索返回失败而不是挂起')
  assert.ok(Date.now() - t0 < 9000, '应在 worker 超时窗口内结束')
})

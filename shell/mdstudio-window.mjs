/**
 * 内置 MD Studio 窗口：复用原版 MD Studio 的 web 界面，读写文件由 Electron 主进程直接完成，
 * 不启动 MDStudio.exe，也不调用外部浏览器。
 */
import { BrowserWindow, Menu, dialog, shell } from 'electron'
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { randomBytes, createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, realpathSync, statSync, lstatSync,
  unlinkSync, openSync, fsyncSync, closeSync,
} from 'node:fs'

const MD_EDITS = new Set(['.md', '.markdown', '.mdown', '.txt'])
const SKIP_DIR = new Set([
  '.git', '.tmp', 'node_modules', '.obsidian', '.idea', '.vs', '.venv',
  '__pycache__', 'dist', 'build', '.next', '.gradle', 'target', '.cache',
])
// 单文件上限同时约束打开、保存、编码结果和新建；请求体还要容纳 JSON 最坏 6 倍转义膨胀
const MB = 1024 * 1024
const MAX_FILE_BYTES = 8 * MB
const MAX_BODY_BYTES = 64 * MB
export const MDSTUDIO_LIMITS = Object.freeze({ maxFileBytes: MAX_FILE_BYTES, maxBodyBytes: MAX_BODY_BYTES })
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
}

const hasExt = (p) => MD_EDITS.has(path.extname(String(p || '')).toLowerCase())
const mtimeMs = (full) => Math.trunc(statSync(full).mtimeMs)
const tryUnlink = (p) => { try { unlinkSync(p) } catch {} }
const limitText = (bytes) => `${bytes / MB}MB`
const limitError = (message) => Object.assign(new Error(message), { statusCode: 413 })

function fullPath(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/^"|"$/g, '')
  if (!s) throw new Error('路径为空')
  if (s.startsWith('\\\\') || s.startsWith('//')) throw new Error('不支持网络共享（UNC）路径')
  if (!path.isAbsolute(s)) throw new Error('只支持本机绝对路径')
  return path.resolve(s)
}

function normalizeEol(text) {
  const s = String(text)
  const crlf = s.includes('\r\n')
  const lf = s.replace(/\r\n?/g, '\n')
  return crlf ? lf.replace(/\n/g, '\r\n') : lf
}

function readTextFile(full) {
  const st = statSync(full)
  if (!st.isFile()) throw new Error('不是文件: ' + full)
  if (st.size > MAX_FILE_BYTES) throw limitError(`文件过大（超过 ${limitText(MAX_FILE_BYTES)}，无法在编辑器打开）: ` + path.basename(full))
  const bytes = readFileSync(full)
  if (bytes.length > MAX_FILE_BYTES) throw limitError(`文件过大（超过 ${limitText(MAX_FILE_BYTES)}，无法在编辑器打开）: ` + path.basename(full))
  let enc = 'utf8'
  let off = 0
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) { enc = 'utf8bom'; off = 3 }
  else if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) { enc = 'utf16le'; off = 2 }
  else if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) { enc = 'utf16be'; off = 2 }
  let text
  if (enc === 'utf16le') text = new TextDecoder('utf-16le').decode(bytes.subarray(off))
  else if (enc === 'utf16be') text = new TextDecoder('utf-16be').decode(bytes.subarray(off))
  else if (enc === 'utf8bom') text = new TextDecoder('utf-8').decode(bytes.subarray(off))
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { enc = 'gbk'; text = new TextDecoder('gbk').decode(bytes) }
  }
  return { text, encoding: enc, mtime: Math.trunc(st.mtimeMs), size: st.size }
}

let gbkMap = null
function encodeGbk(text) {
  if (!gbkMap) {
    gbkMap = new Map()
    const dec = new TextDecoder('gbk')
    const euro = dec.decode(Uint8Array.of(0x80))
    if (euro && euro !== '\uFFFD') gbkMap.set(euro, 0x80)
    for (let lead = 0x81; lead <= 0xFE; lead++) {
      for (let trail = 0x40; trail <= 0xFE; trail++) {
        if (trail === 0x7F) continue
        const ch = dec.decode(Uint8Array.of(lead, trail))
        if (ch && ch !== '\uFFFD' && !gbkMap.has(ch)) gbkMap.set(ch, (lead << 8) | trail)
      }
    }
  }
  const out = []
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0)
    if (cp < 0x80) { out.push(cp); continue }
    const v = gbkMap.get(ch)
    if (v === undefined) throw new Error('内容包含 GBK 编码无法表示的字符（如部分 emoji），未写入原文件；请去掉这些字符或改用 UTF-8 编码')
    if (v > 0xFF) out.push(v >> 8, v & 0xFF)
    else out.push(v)
  }
  return Buffer.from(out)
}

function encodeContent(content, enc) {
  const text = String(content)
  let body
  if (enc === 'utf16le') body = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')])
  else if (enc === 'utf16be') {
    const raw = Buffer.from(text, 'utf16le')
    const be = Buffer.alloc(raw.length)
    for (let i = 0; i + 1 < raw.length; i += 2) { be[i] = raw[i + 1]; be[i + 1] = raw[i] }
    body = Buffer.concat([Buffer.from([0xFE, 0xFF]), be])
  } else if (enc === 'gbk') body = encodeGbk(text)
  else if (enc === 'utf8bom') body = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')])
  else if (enc === 'utf8') body = Buffer.from(text, 'utf8')
  else throw new Error('不支持的编码: ' + enc)
  if (body.length > MAX_FILE_BYTES) throw limitError(`文件内容过大（编码后超过 ${limitText(MAX_FILE_BYTES)} 上限）`)
  return body
}

function writeTextFile(full, content, enc) {
  const body = encodeContent(content, enc)
  const dir = path.dirname(full)
  if (!existsSync(dir)) throw new Error('目录不存在: ' + dir)
  let st = null
  try { st = lstatSync(full) } catch (e) { if (e && e.code !== 'ENOENT') throw e }
  if (st && st.isSymbolicLink()) throw new Error('目标文件是符号链接，为保证安全拒绝保存；请改用真实文件路径')
  const tmp = path.join(dir, '.mdstudio-' + randomBytes(8).toString('hex') + '.tmp')
  let fd = null
  try {
    fd = openSync(tmp, 'wx')
    writeFileSync(fd, body)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmp, full)
  } catch (e) {
    throw new Error('原子写入失败，原文件未改动：' + String(e && e.message ? e.message : e))
  } finally {
    if (fd != null) { try { closeSync(fd) } catch {} }
    tryUnlink(tmp)
  }
}

export function cspForHtml(buf) {
  const hashes = []
  const openTag = Buffer.from('<script>')
  const closeTag = Buffer.from('</script>')
  let from = 0
  while (true) {
    const a = buf.indexOf(openTag, from)
    if (a < 0) break
    const b = buf.indexOf(closeTag, a + openTag.length)
    if (b < 0) break
    const code = buf.subarray(a + openTag.length, b)
    hashes.push("'sha256-" + createHash('sha256').update(code).digest('base64') + "'")
    from = b + closeTag.length
  }
  const scriptSrc = hashes.length ? hashes.join(' ') : "'none'"
  return `default-src 'none'; script-src ${scriptSrc}; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
}

const SEARCH_WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { root, pattern, flags, limit, maxBytes, skipDir: skipDirList, extSet: extList } = workerData;
const skipDir = new Set(skipDirList);
const extSet = new Set(extList);
const hasExt = (p) => extSet.has(path.extname(String(p || '')).toLowerCase());
const files = [];
function walk(dir, depth) {
  if (depth > 32 || files.length >= 3000) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith('.') || skipDir.has(e.name.toLowerCase())) continue;
      walk(full, depth + 1);
    } else if (e.isFile() && hasExt(full)) files.push(full);
    if (files.length >= 3000) return;
  }
}
function decodeFile(full) {
  const bytes = fs.readFileSync(full);
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch {}
  try { return new TextDecoder('gbk').decode(bytes); } catch { return bytes.toString('utf8'); }
}
try {
  const rx = new RegExp(pattern, flags);
  walk(root, 0);
  const items = [];
  let truncated = false;
  let scanned = 0;
  for (const f of files) {
    if (scanned >= 3000) { truncated = true; break; }
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    if (st.size >= maxBytes) continue;
    scanned++;
    let text;
    try { text = decodeFile(f); } catch { continue; }
    const lines = text.split(/\\r?\\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = rx.exec(lines[i]);
      if (!m) continue;
      let excerpt = lines[i].trim();
      if (excerpt.length > 220) excerpt = excerpt.slice(0, 220) + '…';
      items.push({ path: f, rel: path.relative(root, f), name: path.basename(f), line: i + 1, col: m.index + 1, len: m[0].length, text: excerpt });
      if (items.length >= limit) { truncated = true; break; }
    }
    if (items.length >= limit) break;
  }
  parentPort.postMessage({ ok: true, items, truncated, files: scanned });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
}
`

function searchInWorker(job) {
  return new Promise((resolve) => {
    let worker
    try {
      worker = new Worker(SEARCH_WORKER_SRC, {
        eval: true,
        workerData: { ...job, skipDir: [...SKIP_DIR], extSet: [...MD_EDITS] },
      })
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) })
      return
    }
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { worker.terminate() } catch {}
      resolve(r)
    }
    const timer = setTimeout(() => finish({ ok: false, error: '搜索超时（正则可能过于复杂或文件过多），已终止' }), 5000)
    worker.on('message', (m) => finish(m))
    worker.on('error', (e) => finish({ ok: false, error: String((e && e.message) || e) }))
    worker.on('exit', (code) => { if (code !== 0) finish({ ok: false, error: '搜索进程异常退出' }) })
  })
}

function listTree(dir) {
  const dirs = []
  const files = []
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    let lst
    try { lst = lstatSync(full) } catch { continue }
    if (lst.isSymbolicLink()) continue
    if (lst.isDirectory()) {
      if (SKIP_DIR.has(e.name.toLowerCase())) continue
      dirs.push({ name: e.name, path: full, type: 'dir', hasChildren: hasVisibleChild(full) })
    } else if (lst.isFile()) {
      if (!hasExt(full)) continue
      files.push({ name: e.name, path: full, type: 'file', size: lst.size, mtime: Math.trunc(lst.mtimeMs) })
    }
  }
  const cmp = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  dirs.sort(cmp); files.sort(cmp)
  return [...dirs, ...files]
}

function hasVisibleChild(dir) {
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      if (e.isSymbolicLink()) continue
      if (e.isDirectory() && !SKIP_DIR.has(e.name.toLowerCase())) return true
      if (e.isFile() && hasExt(e.name)) return true
    }
  } catch {}
  return false
}

function walkFiles(dir, out, depth = 0) {
  if (depth > 32 || out.length >= 3000) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name.startsWith('.') || SKIP_DIR.has(e.name.toLowerCase())) continue
      walkFiles(full, out, depth + 1)
    } else if (e.isFile() && hasExt(full)) out.push(full)
    if (out.length >= 3000) return
  }
}

export function createMdStudioHost({ indexFile, recentFileOf, defaultRootOf, iconPath }) {
  let server = null
  let port = 0
  let root = ''
  let recent = null
  let win = null
  let closeRequest = null
  let starting = null
  let token = ''
  const openedFiles = new Set()
  const authorizedRoots = new Set()
  const normPath = (p) => {
    let cur = path.resolve(String(p || ''))
    const tail = []
    while (!existsSync(cur)) {
      const parent = path.dirname(cur)
      if (parent === cur) break
      tail.unshift(path.basename(cur))
      cur = parent
    }
    let real = cur
    try { real = realpathSync.native ? realpathSync.native(cur) : realpathSync(cur) } catch { /* 保持原样 */ }
    return tail.length ? path.join(real, ...tail) : real
  }
  const keyOf = (p) => normPath(p).toLowerCase()
  const authorizeRoot = (dir) => { if (dir) authorizedRoots.add(keyOf(dir)) }
  const insideRoots = (full) => {
    const target = keyOf(full)
    for (const r of authorizedRoots) {
      if (target === r) return true
      const prefix = r.endsWith(path.sep) ? r : r + path.sep
      if (target.startsWith(prefix)) return true
    }
    return false
  }
  // 保存只允许写已打开/新建的文字文件；新建只允许在已授权目录内，避免打开工作区后可覆盖任意未打开文件
  const canWrite = (full) => openedFiles.has(keyOf(full))
  const localOrigin = () => (port ? `http://127.0.0.1:${port}` : '')
  const sameOrigin = (origin) => Boolean(origin && port && origin === localOrigin())
  const isLocalUrl = (target) => {
    try { return new URL(String(target)).origin === localOrigin() } catch { return false }
  }

  const recentFile = () => recentFileOf()
  const loadRecent = () => {
    if (recent) return recent
    try {
      const arr = JSON.parse(readFileSync(recentFile(), 'utf8'))
      recent = Array.isArray(arr) ? arr.filter((p) => typeof p === 'string' && existsSync(p) && hasExt(p)) : []
    } catch { recent = [] }
    return recent
  }
  const addRecent = (full) => {
    const list = loadRecent().filter((p) => path.resolve(p).toLowerCase() !== path.resolve(full).toLowerCase())
    list.unshift(full)
    recent = list.slice(0, 24)
    try {
      mkdirSync(path.dirname(recentFile()), { recursive: true })
      writeFileSync(recentFile(), JSON.stringify(recent, null, 2), 'utf8')
    } catch {}
  }

  const send = (res, status, type, body, extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8')
    res.writeHead(status, {
      'Content-Type': type,
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      ...extra,
    })
    res.end(buf)
  }
  const sendJson = (res, status, obj) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj))
  const sendFail = (res, msg, status = 400) => sendJson(res, status, { ok: false, error: msg, code: status })

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (err) => { if (!done) { done = true; reject(err) } }
    req.on('data', (c) => {
      if (done) return
      size += c.length
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0
        fail(limitError(`请求体过大（上限 ${limitText(MAX_BODY_BYTES)}）`))
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')) } })
    req.on('aborted', () => fail(new Error('请求体未完整发送，已拒绝处理')))
    req.on('close', () => { if (!req.complete) fail(new Error('连接提前断开，请求体不完整')) })
    req.on('error', (e) => fail(e))
  })

  const resolveRoot = () => {
    if (root && existsSync(root)) { authorizeRoot(root); return root }
    const fallback = defaultRootOf ? defaultRootOf() : ''
    root = fallback && existsSync(fallback) ? fallback : os.homedir()
    authorizeRoot(root)
    return root
  }

  async function handle(req, res) {
    const host = String(req.headers.host || '')
    if (port && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return sendFail(res, '拒绝访问', 403)
    const u = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`)
    const p = u.pathname
    const q = u.searchParams
    const method = req.method || 'GET'
    if (method === 'OPTIONS') return sendFail(res, '拒绝跨域预检', 403)

    if (p.startsWith('/api/') && p !== '/api/bye') {
      const tk = String(req.headers['x-md-token'] || q.get('token') || '')
      if (!token || tk !== token) return sendFail(res, '未授权访问', 403)
    }
    if (method === 'POST') {
      if (p !== '/api/bye' && !/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
        return sendFail(res, '请求必须为 JSON', 415)
      }
      if (!sameOrigin(String(req.headers.origin || ''))) return sendFail(res, '拒绝跨站请求', 403)
    }

    if (method === 'GET' && (p === '/' || p === '/index.html')) {
      if (!existsSync(indexFile)) return send(res, 404, 'text/plain; charset=utf-8', '缺少 MD Studio 界面文件')
      const html = readFileSync(indexFile, 'utf8').replace(/__MDSTUDIO_TOKEN__/g, token)
      const buf = Buffer.from(html, 'utf8')
      return send(res, 200, 'text/html; charset=utf-8', buf, {
        'Content-Security-Policy': cspForHtml(buf),
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      })
    }
    if (method === 'GET' && p === '/api/health') {
      return sendJson(res, 200, { ok: true, root: resolveRoot(), port, pid: process.pid, version: '2.0.2' })
    }
    if (method === 'GET' && p === '/api/ping') return send(res, 200, 'text/plain; charset=utf-8', '')
    if (method === 'POST' && p === '/api/bye') return send(res, 200, 'text/plain; charset=utf-8', '')
    if (method === 'GET' && p === '/api/drives') {
      const items = []
      for (let i = 65; i <= 90; i++) {
        const d = String.fromCharCode(i) + ':\\'
        try { if (existsSync(d)) items.push(d) } catch {}
      }
      return sendJson(res, 200, { ok: true, items })
    }
    if (method === 'GET' && p === '/api/tree') {
      let full
      try { full = fullPath(q.get('path') || resolveRoot()) } catch (e) { return sendFail(res, String(e.message || e), 400) }
      if (!existsSync(full) || !statSync(full).isDirectory()) return sendFail(res, '目录不存在: ' + full, 404)
      authorizeRoot(full)
      return sendJson(res, 200, { ok: true, path: full, items: listTree(full) })
    }
    if (method === 'GET' && p === '/api/file') {
      try {
        const raw = q.get('path')
        if (!raw) return sendFail(res, '缺少 path 参数', 400)
        const full = fullPath(raw)
        if (!hasExt(full)) return sendFail(res, '只能打开 Markdown 文本文件（.md/.markdown/.mdown/.txt）', 403)
        const tf = readTextFile(full)
        openedFiles.add(keyOf(full))
        authorizeRoot(path.dirname(full))
        addRecent(full)
        return sendJson(res, 200, {
          ok: true, path: full, name: path.basename(full), dir: path.dirname(full),
          content: tf.text, encoding: tf.encoding, mtime: tf.mtime, size: tf.size,
        })
      } catch (e) { return sendFail(res, String(e && e.message ? e.message : e), 404) }
    }
    if (method === 'GET' && p === '/api/recent') return sendJson(res, 200, { ok: true, items: loadRecent() })
    if (method === 'GET' && p === '/api/asset') {
      try {
        const raw = q.get('path')
        if (!raw) return sendFail(res, '缺少 path 参数', 400)
        const full = fullPath(raw)
        if (!existsSync(full)) return sendFail(res, '资源不存在', 404)
        if (!insideRoots(full) && !openedFiles.has(keyOf(full))) return sendFail(res, '资源不在已授权目录内', 403)
        const mime = MIME[path.extname(full).toLowerCase()] || ''
        if (!mime) return sendFail(res, '不支持的资源类型', 403)
        if (statSync(full).size > MAX_FILE_BYTES) return sendFail(res, `资源过大（超过 ${limitText(MAX_FILE_BYTES)}）`, 413)
        return send(res, 200, mime, readFileSync(full), {
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        })
      } catch (e) { return sendFail(res, String(e && e.message ? e.message : e), 404) }
    }
    if (method === 'GET' && p === '/api/findname') {
      try {
        const r = fullPath(q.get('root') || resolveRoot())
        const needle = String(q.get('q') || '').toLowerCase()
        if (!needle) return sendFail(res, '关键词为空', 400)
        if (!existsSync(r)) return sendFail(res, '目录不存在: ' + r, 400)
        const files = []
        walkFiles(r, files)
        const items = []
        let truncated = false
        for (const f of files) {
          if (!path.basename(f).toLowerCase().includes(needle)) continue
          if (items.length >= 200) { truncated = true; break }
          const rel = path.relative(r, f)
          items.push({ path: f, rel, name: path.basename(f), dir: path.dirname(rel) === '.' ? '' : path.dirname(rel) })
        }
        return sendJson(res, 200, { ok: true, items, truncated })
      } catch (e) { return sendFail(res, String(e && e.message ? e.message : e), 400) }
    }

    let bodyText = ''
    if (method === 'POST') {
      try { bodyText = await readBody(req) } catch (e) { return sendFail(res, String(e.message || e), e.statusCode || 400) }
    }
    let jo = {}
    if (method === 'POST' && p !== '/api/bye') {
      try { jo = bodyText ? JSON.parse(bodyText) : {} } catch { return sendFail(res, '请求体不是有效的 JSON', 400) }
      if (!jo || typeof jo !== 'object' || Array.isArray(jo)) return sendFail(res, '请求体不是有效的 JSON 对象', 400)
    }

    if (method === 'POST' && p === '/api/save') {
      try {
        const full = fullPath(jo.path)
        if (!hasExt(full)) return sendFail(res, '只能写入 Markdown 文本文件（.md/.markdown/.mdown/.txt）', 403)
        if (!canWrite(full)) return sendFail(res, '只能保存已打开或授权目录内的文件', 403)
        if (!existsSync(full)) return sendFail(res, '文件已被删除或不存在', 404)
        const content = jo.content == null ? '' : String(jo.content)
        const enc = String(jo.encoding || 'utf8')
        const force = Boolean(jo.force)
        const cur = mtimeMs(full)
        if (!force && jo.baseMtime != null && Number(jo.baseMtime) !== cur) {
          return sendJson(res, 409, { ok: false, error: '文件已被其他程序修改', code: 409, mtime: cur })
        }
        writeTextFile(full, normalizeEol(content), enc)
        addRecent(full)
        const st = statSync(full)
        return sendJson(res, 200, { ok: true, mtime: Math.trunc(st.mtimeMs), size: st.size })
      } catch (e) { return sendFail(res, String(e && e.message ? e.message : e), e.statusCode || 400) }
    }
    if (method === 'POST' && p === '/api/new') {
      try {
        const full = fullPath(jo.path)
        if (!hasExt(full)) return sendFail(res, '只能新建 Markdown 文本文件（.md/.markdown/.mdown/.txt）', 403)
        if (!insideRoots(full)) return sendFail(res, '只能在已授权目录内新建文件', 403)
        if (existsSync(full)) return sendFail(res, '同名文件已存在', 409)
        mkdirSync(path.dirname(full), { recursive: true })
        writeTextFile(full, String(jo.content == null ? '' : jo.content), 'utf8')
        openedFiles.add(keyOf(full))
        const st = statSync(full)
        return sendJson(res, 200, {
          ok: true, path: full, name: path.basename(full), dir: path.dirname(full),
          encoding: 'utf8', mtime: Math.trunc(st.mtimeMs), size: st.size,
        })
      } catch (e) { return sendFail(res, String(e && e.message ? e.message : e), e.statusCode || 400) }
    }
    if (method === 'POST' && p === '/api/search') {
      try {
        const r = fullPath(jo.root || resolveRoot())
        const qtext = String(jo.q || '')
        if (!qtext) return sendFail(res, '搜索关键词为空', 400)
        if (!existsSync(r)) return sendFail(res, '目录不存在: ' + r, 400)
        if (!insideRoots(r)) return sendFail(res, '搜索目录不在已授权范围内', 403)
        const pattern = (jo.regex !== undefined ? Boolean(jo.regex) : Boolean(jo.useRegex)) ? qtext : qtext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (pattern.length > 1000) return sendFail(res, '搜索表达式过长（上限 1000 字符）', 400)
        const limit = Math.max(1, Number(jo.limit) || 300)
        const result = await searchInWorker({
          root: r,
          pattern,
          flags: jo.caseSensitive ? '' : 'i',
          limit,
          maxBytes: MAX_FILE_BYTES,
        })
        if (!result.ok) return sendFail(res, result.error || '搜索失败', 400)
        return sendJson(res, 200, { ok: true, items: result.items || [], truncated: Boolean(result.truncated), files: result.files || 0 })
      } catch (e) { return sendFail(res, String(e && e.message ? e.message : e), 400) }
    }
    return sendFail(res, '未知接口: ' + method + ' ' + p, 404)
  }

  async function ensureServer() {
    if (server && port) return port
    if (starting) return starting
    starting = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => { handle(req, res).catch((e) => {
        try { sendFail(res, String(e && e.message ? e.message : e), 500) } catch {}
      }) })
      srv.headersTimeout = 15000
      srv.requestTimeout = 60000
      srv.on('error', (err) => { starting = null; reject(err) })
      srv.listen(0, '127.0.0.1', () => {
        server = srv
        port = srv.address().port
        token = randomBytes(24).toString('hex')
        starting = null
        resolve(port)
      })
    })
    return starting
  }

  function attachWindowEdits(w) {
    w.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.alt) return
      const mod = process.platform === 'darwin' ? input.meta : input.control
      if (!mod || input.shift) return
      const key = String(input.key || '').toLowerCase()
      if (key === 'c') { event.preventDefault(); w.webContents.copy() }
      else if (key === 'x') { event.preventDefault(); w.webContents.cut() }
      else if (key === 'v') { event.preventDefault(); w.webContents.paste() }
      else if (key === 'a') { event.preventDefault(); w.webContents.selectAll() }
    })
    w.webContents.on('context-menu', (_event, params) => {
      const items = []
      if (params.isEditable) {
        items.push(
          { role: 'cut', label: '剪切', enabled: params.editFlags.canCut },
          { role: 'copy', label: '复制', enabled: params.editFlags.canCopy },
          { role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste },
          { type: 'separator' },
          { role: 'selectAll', label: '全选' },
        )
      } else if (params.selectionText) {
        items.push({ role: 'copy', label: '复制' }, { role: 'selectAll', label: '全选' })
      }
      if (items.length) Menu.buildFromTemplate(items).popup({ window: w })
    })
  }

  function settleClose(w, closed) {
    if (!closeRequest || closeRequest.win !== w) return
    const { resolve } = closeRequest
    closeRequest = null
    resolve(closed)
  }

  async function open(fileArg) {
    if (!existsSync(indexFile)) return false
    let file = ''
    if (fileArg) {
      try { file = fullPath(fileArg) } catch (e) { dialog.showErrorBox('打开失败', String(e.message || e)); return false }
      if (!hasExt(file)) { dialog.showErrorBox('打开失败', '只能打开 Markdown 文本文件（.md/.markdown/.mdown/.txt）'); return false }
    }
    if (file && !existsSync(file)) {
      dialog.showErrorBox('打开失败', `文件不存在：${file}`)
      return false
    }
    if (file) {
      root = path.dirname(file)
      openedFiles.add(keyOf(file))
      authorizeRoot(root)
    }
    const p = await ensureServer()
    const url = `http://127.0.0.1:${p}/${file ? '?file=' + encodeURIComponent(file) : ''}`
    if (win && !win.isDestroyed()) {
      win.loadURL(url).catch(() => {})
      if (win.isMinimized()) win.restore()
      win.show(); win.focus()
      return true
    }
    const w = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 820,
      minHeight: 520,
      show: false,
      backgroundColor: '#ffffff',
      title: file ? `${path.basename(file)} — MD Studio` : 'MD Studio',
      icon: existsSync(iconPath) ? iconPath : undefined,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    })
    win = w
    w.setMenuBarVisibility(false)
    attachWindowEdits(w)
    w.webContents.on('will-navigate', (event, target) => {
      if (!isLocalUrl(target)) event.preventDefault()
    })
    w.webContents.on('will-attach-webview', (event) => { event.preventDefault() })
    w.webContents.on('will-prevent-unload', (event) => {
      const choice = dialog.showMessageBoxSync(w, {
        type: 'question',
        buttons: ['取消', '放弃修改并关闭'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'MD Studio',
        message: '当前文件有未保存的修改，确定关闭？',
      })
      if (choice === 1) event.preventDefault()
      else settleClose(w, false)
    })
    w.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:\/\//i.test(target) && !isLocalUrl(target)) shell.openExternal(target)
      return { action: 'deny' }
    })
    w.once('ready-to-show', () => { if (!w.isDestroyed()) { w.show(); w.focus() } })
    w.on('closed', () => {
      if (win === w) win = null
      settleClose(w, true)
    })
    w.loadURL(url).catch(() => {})
    return true
  }

  // 供主进程退出前调用：复用 will-prevent-unload 的未保存确认，窗口真正关闭才返回 true
  function requestClose() {
    const w = win
    if (!w || w.isDestroyed()) return Promise.resolve(true)
    if (closeRequest) return closeRequest.promise
    let resolve
    const promise = new Promise((r) => { resolve = r })
    closeRequest = { win: w, promise, resolve }
    try { w.close() } catch { settleClose(w, false) }
    return promise
  }

  function dispose() {
    if (server) {
      try { server.close() } catch {}
      server = null
      port = 0
    }
  }

  return {
    open, dispose, attachWindowEdits, requestClose,
    hasWindow: () => Boolean(win && !win.isDestroyed()),
    webContents: () => (win && !win.isDestroyed() ? win.webContents : null),
    origin: () => localOrigin(),
  }
}

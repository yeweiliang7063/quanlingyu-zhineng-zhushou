import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { register } from 'node:module'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ty-shell-v8-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, timeout = 8000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await sleep(20)
  }
  throw new Error('waitFor 超时')
}

const S = {
  windows: [], loaded: [], events: [], errors: [], external: [], openCalls: [], menus: [],
  ipc: {}, appEvents: {}, quitCalls: 0, singleInstanceLock: true,
}
globalThis.__tyElectronStub = S

const electronStubSource = `
import { EventEmitter } from 'node:events';
const S = globalThis.__tyElectronStub;
class WC extends EventEmitter {
  constructor(win) { super(); this.win = win; this.url = ''; this.openHandler = null; }
  setWindowOpenHandler(fn) { this.openHandler = fn; return this; }
  getURL() { return this.url; }
  reload() {}
  copy() {}
  cut() {}
  paste() {}
  selectAll() {}
  focus() {}
}
class BW extends EventEmitter {
  constructor(opts) {
    super();
    this.options = opts || {};
    this.webContents = new WC(this);
    this.destroyed = false;
    this.visible = false;
    this.minimized = false;
    this.shown = 0;
    this.focused = 0;
    S.windows.push(this);
    S.events.push(['window', this]);
  }
  loadURL(url) {
    this.webContents.url = url;
    S.loaded.push({ type: 'url', url, win: this });
    setImmediate(() => { if (!this.destroyed) this.emit('ready-to-show'); });
    return Promise.resolve();
  }
  loadFile(file) {
    this.webContents.url = 'file://' + file;
    S.loaded.push({ type: 'file', file, win: this });
    setImmediate(() => { if (!this.destroyed) this.emit('ready-to-show'); });
    return Promise.resolve();
  }
  setMenuBarVisibility() {}
  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  restore() { this.minimized = false; }
  isVisible() { return this.visible; }
  show() { this.visible = true; this.shown++; }
  showInactive() { this.visible = true; this.shown++; }
  focus() { this.focused++; }
  maximize() {}
  isMaximized() { return false; }
  getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
  getNormalBounds() { return this.getBounds(); }
  close() {
    if (this.destroyed) return;
    const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.emit('close', ev);
    if (ev.defaultPrevented) return;
    const wev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.webContents.emit('will-prevent-unload', wev);
    if (!wev.defaultPrevented) return;
    this.destroy();
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('closed');
  }
}
export { BW as BrowserWindow };
export const app = {
  getAppPath: () => S.appPath,
  getPath: (name) => name === 'userData' ? S.userData : S.documents,
  requestSingleInstanceLock: () => S.singleInstanceLock !== false,
  on(event, cb) { (S.appEvents[event] = S.appEvents[event] || []).push(cb); return app; },
  whenReady: () => S.whenReadyPromise || Promise.resolve(),
  quit() { S.quitCalls++; S.events.push(['app.quit']); },
  setAppUserModelId() {},
};
export const Menu = {
  buildFromTemplate(template) { S.menus.push(template); return { popup() {} }; },
  setApplicationMenu(template) { S.appMenu = template; },
};
export const dialog = {
  showErrorBox(title, message) { S.errors.push([title, message]); },
  showMessageBox(win, opts) { const o = opts || win; (S.messageBoxes = S.messageBoxes || []).push(o); return Promise.resolve({ response: S.messageBoxResponse || 0 }); },
  showMessageBoxSync(win, opts) { const o = opts || win; (S.syncBoxes = S.syncBoxes || []).push(o); return S.syncBoxResponse || 0; },
  showOpenDialog(win, opts) { const o = opts || win; (S.openDialogs = S.openDialogs || []).push(o); return Promise.resolve({ canceled: true, filePaths: [] }); },
};
export const shell = { openExternal(url) { S.external.push(url); } };
export const screen = { getAllDisplays: () => [] };
export const ipcMain = { handle(channel, fn) { S.ipc[channel] = fn; } };
export const session = {
  defaultSession: {
    setPermissionRequestHandler(fn) { S.permRequest = fn; },
    setPermissionCheckHandler(fn) { S.permCheck = fn; },
  },
};
`

const electronStubUrl = 'data:text/javascript,' + encodeURIComponent(electronStubSource)
const mdHostStubUrl = 'data:text/javascript,' + encodeURIComponent(
  'export function createMdStudioHost() { return globalThis.__tyElectronStub.host; }')
const registryStubUrl = 'data:text/javascript,' + encodeURIComponent(
  'export function ensureOpenWithRegistration() { return []; }')

const loaderFile = path.join(tmp, 'loader.mjs')
fs.writeFileSync(loaderFile, [
  'export async function resolve(specifier, context, nextResolve) {',
  `  if (specifier === 'electron') return { url: ${JSON.stringify(electronStubUrl)}, shortCircuit: true }`,
  "  const parent = context.parentURL || ''",
  "  if (parent.endsWith('/shell/main.mjs')) {",
  `    if (specifier === './mdstudio-window.mjs') return { url: ${JSON.stringify(mdHostStubUrl)}, shortCircuit: true }`,
  `    if (specifier === './registry-openwith.mjs') return { url: ${JSON.stringify(registryStubUrl)}, shortCircuit: true }`,
  '  }',
  '  return nextResolve(specifier, context)',
  '}',
  '',
].join('\n'), 'utf8')
register(pathToFileURL(loaderFile).href)

const { createMdStudioHost, MDSTUDIO_LIMITS, cspForHtml } = await import('../shell/mdstudio-window.mjs')

// ---------- 真实宿主（MD Studio HTTP 服务） ----------
const apiDir = path.join(tmp, 'mdstudio')
fs.mkdirSync(apiDir, { recursive: true })
const initialFile = path.join(apiDir, 'initial.md')
fs.writeFileSync(initialFile, '# 初始\n', 'utf8')

const realHost = createMdStudioHost({
  indexFile: path.join(projectRoot, 'tools', 'mdstudio', 'index.html'),
  recentFileOf: () => path.join(tmp, 'md-recent.json'),
  defaultRootOf: () => apiDir,
  iconPath: '',
})
await realHost.open(initialFile)
const hostLoaded = S.loaded.filter((e) => e.type === 'url').at(-1)
assert.ok(hostLoaded, '真实宿主应加载界面')
const hostOrigin = new URL(hostLoaded.url).origin

const rawReq = (origin, method, p, bodyBuf, headers = {}) => new Promise((resolve, reject) => {
  const u = new URL(p, origin)
  const h = { connection: 'close', ...headers }
  if (bodyBuf) h['content-length'] = Buffer.byteLength(bodyBuf)
  const r = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method, headers: h }, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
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

const page = await rawReq(hostOrigin, 'GET', '/')
assert.equal(page.status, 200)
const tokenMatch = page.text.match(/const t = '([0-9a-f]{48})'/)
assert.ok(tokenMatch, '页面应注入 MD Studio 令牌')
const mdToken = tokenMatch[1]
const mdGet = (p) => rawReq(hostOrigin, 'GET', p, null, { 'x-md-token': mdToken })
const mdPost = (p, obj) => rawReq(hostOrigin, 'POST', p, Buffer.from(JSON.stringify(obj), 'utf8'), {
  Origin: hostOrigin, 'x-md-token': mdToken, 'content-type': 'application/json',
})

// ---------- 主进程（Electron 桩 + MD 宿主桩） ----------
const startupMd = path.join(tmp, '冷启动.md')
fs.writeFileSync(startupMd, '# 冷启动\n', 'utf8')
S.appPath = path.join(projectRoot, 'desktop', 'resources', 'app')
S.userData = path.join(tmp, 'userdata')
S.documents = path.join(tmp, 'documents')
fs.mkdirSync(S.userData, { recursive: true })
fs.mkdirSync(S.documents, { recursive: true })
S.whenReadyPromise = Promise.resolve()
S.mdOrigin = 'http://127.0.0.1:43123'
S.hostWc = { fake: 'mdstudio-webcontents' }
S.hostCloseImpl = () => Promise.resolve(true)
S.host = {
  open: async (file) => { S.events.push(['md-open', file]); S.openCalls.push(file); return true },
  requestClose: () => { S.events.push(['md-request-close']); return S.hostCloseImpl() },
  dispose: () => { S.events.push(['md-dispose']) },
  webContents: () => S.hostWc,
  origin: () => S.mdOrigin,
  hasWindow: () => true,
}

const dataDir = path.join(tmp, 'main-data')
fs.mkdirSync(dataDir, { recursive: true })
const dataDirHash = createHash('sha256').update(path.resolve(dataDir)).digest('hex')
const healthServer = http.createServer((req, res) => {
  const body = JSON.stringify({ ok: true, pid: 424242, dataDirHash })
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
})
await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve))
const fakePort = healthServer.address().port
process.env.TY_PORT = String(fakePort)
process.env.TY_DATA_DIR = dataDir
process.argv.push(startupMd)

await import(pathToFileURL(path.join(projectRoot, 'shell', 'main.mjs')).href)
const appUrlPrefix = `http://127.0.0.1:${fakePort}`
const findMainWin = () => S.windows.filter((w) => !w.isDestroyed() && String(w.webContents.url).startsWith(appUrlPrefix)).at(-1)
await waitFor(() => findMainWin(), 8000)

after(async () => {
  try { realHost.dispose() } catch {}
  await new Promise((resolve) => healthServer.close(resolve))
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('冷启动带 md 参数：先打开 MD Studio，再创建主界面并加载本地服务', () => {
  const openIndex = S.events.findIndex((e) => e[0] === 'md-open' && e[1] === startupMd)
  assert.ok(openIndex >= 0, '应使用 md 参数打开编辑器')
  assert.ok(S.events.some((e, i) => e[0] === 'window' && i > openIndex), '打开 md 后仍应创建主窗口，而不是提前 return')
  const win = findMainWin()
  assert.ok(win, '主窗口应加载本地服务页面')
  assert.ok(win.webContents.url.startsWith(appUrlPrefix))
  assert.equal(win.focused, 0, '带 md 冷启动时主窗口在后台加载，不抢编辑器焦点')
  const appMenu = S.menus.find((t) => Array.isArray(t) && t.some((m) => m.label === '工具'))
  const tools = appMenu && appMenu.find((m) => m.label === '工具')
  assert.ok(tools && tools.submenu.some((i) => i.label === '显示主界面' && typeof i.click === 'function'), '工具菜单应有显示主界面入口')
})

test('second-instance：无主窗口时也调用 showMainWindow，有 md 时先打开 md，无 md 时聚焦主界面', async () => {
  const handler = S.appEvents['second-instance'][0]
  assert.equal(typeof handler, 'function')
  const md2 = path.join(tmp, '第二篇.md')
  fs.writeFileSync(md2, '# 第二篇\n', 'utf8')
  const win = findMainWin()
  const openedBefore = S.openCalls.length
  const focusBefore = win.focused
  handler({}, ['electron', md2])
  await waitFor(() => S.openCalls.length > openedBefore)
  assert.equal(S.openCalls.at(-1), md2)
  await sleep(30)
  assert.equal(win.focused, focusBefore, '带 md 时保持 MD 编辑器焦点，不抢主窗口')

  const focused = win.focused
  const calls = S.openCalls.length
  handler({}, ['electron'])
  await waitFor(() => win.focused > focused)
  assert.equal(S.openCalls.length, calls, '没有 md 参数时不应打开编辑器')

  const windowsBefore = S.windows.length
  win.destroy()
  await waitFor(() => !findMainWin())
  handler({}, ['electron', md2])
  await waitFor(() => S.windows.length > windowsBefore && findMainWin())
  const recreatedByMd = findMainWin()
  assert.ok(recreatedByMd.webContents.url.startsWith(appUrlPrefix), '带 md 且无主窗口时也应重建并加载主界面')

  const focusAfterMd = recreatedByMd.focused
  handler({}, ['electron'])
  await waitFor(() => recreatedByMd.focused > focusAfterMd)
  const recreated = findMainWin()
  assert.equal(recreated, recreatedByMd)
  assert.ok(recreated.webContents.url.startsWith(appUrlPrefix), '重建的主窗口应加载服务页面')
})

test('preload IPC 校验 sender、senderFrame 本地来源与参数长度/空字节', async () => {
  const handler = S.ipc['open-markdown-editor']
  assert.equal(typeof handler, 'function')
  const win = findMainWin()
  const wc = win.webContents
  const frameUrl = wc.getURL()
  assert.ok(frameUrl.startsWith(appUrlPrefix))
  const target = path.join(tmp, 'ipc-open.md')
  fs.writeFileSync(target, '# ipc\n', 'utf8')
  assert.equal(await handler({ sender: wc, senderFrame: { url: frameUrl } }, target), true)
  assert.equal(S.openCalls.at(-1), target)
  const opened = S.openCalls.length
  assert.equal(await handler({ sender: {}, senderFrame: { url: frameUrl } }, target), false)
  assert.equal(await handler({ sender: wc, senderFrame: { url: 'https://evil.example/' } }, target), false)
  assert.equal(await handler({ sender: wc, senderFrame: { url: frameUrl } }, target + '\0bad'), false)
  assert.equal(await handler({ sender: wc, senderFrame: { url: frameUrl } }, 'a'.repeat(9000) + '.md'), false)
  assert.equal(S.openCalls.length, opened, '非法 IPC 调用不得打开编辑器')
})

test('剪贴板权限仅放行主窗口与 MD 窗口的本地来源，其他权限与来源拒绝', () => {
  const req = S.permRequest
  const chk = S.permCheck
  assert.equal(typeof req, 'function')
  assert.equal(typeof chk, 'function')
  const win = findMainWin()
  const wc = win.webContents
  const ask = (wcArg, permission, details) => {
    let got
    req(wcArg, permission, (v) => { got = v }, details)
    return got
  }
  assert.equal(ask(wc, 'clipboard-read', { requestingUrl: appUrlPrefix + '/' }), true)
  assert.equal(ask(wc, 'clipboard-read', { requestingUrl: 'https://evil.example/' }), false)
  assert.equal(ask(wc, 'media', { requestingUrl: appUrlPrefix + '/' }), false)
  assert.equal(ask({}, 'clipboard-read', { requestingUrl: appUrlPrefix + '/' }), false)
  assert.equal(ask(wc, 'clipboard-read'), true, '缺少 details 时回退到 webContents 当前 URL')
  assert.equal(chk(wc, 'clipboard-read', appUrlPrefix), true)
  assert.equal(chk(wc, 'clipboard-read', 'http://127.0.0.1:1'), false)
  assert.equal(chk(wc, 'media', appUrlPrefix), false)
  assert.equal(chk(S.hostWc, 'clipboard-sanitized-write', S.mdOrigin), true)
  assert.equal(chk(S.hostWc, 'clipboard-write', S.mdOrigin), true)
  assert.equal(chk(S.hostWc, 'clipboard-read', 'https://evil.example'), false)
  assert.equal(chk(S.hostWc, 'clipboard-read', appUrlPrefix), false)
})

test('退出顺序：先确认关闭 MD 窗口，取消则复位 quitting，确认后销毁宿主再退出', async () => {
  const beforeQuit = S.appEvents['before-quit'][0]
  let pending = null
  S.hostCloseImpl = () => new Promise((resolve) => { pending = resolve })
  let prevented = false
  beforeQuit({ preventDefault() { prevented = true } })
  assert.equal(prevented, true, '首次退出应先拦下')
  await waitFor(() => pending)
  assert.equal(S.quitCalls, 0, 'MD 窗口未确认前不得退出')
  assert.equal(S.events.filter((e) => e[0] === 'md-dispose').length, 0, 'MD 窗口未确认前不得销毁宿主')
  pending(false)
  await sleep(40)
  assert.equal(S.quitCalls, 0, '取消关闭 MD 窗口后应取消本次退出')
  assert.equal(S.events.filter((e) => e[0] === 'md-dispose').length, 0)

  let pending2 = null
  S.hostCloseImpl = () => new Promise((resolve) => { pending2 = resolve })
  prevented = false
  beforeQuit({ preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  await waitFor(() => pending2, 2000)
  pending2(true)
  await waitFor(() => S.quitCalls === 1, 2000)
  const names = S.events.map((e) => e[0])
  const reqIdx = names.lastIndexOf('md-request-close')
  const disposeIdx = names.lastIndexOf('md-dispose')
  const quitIdx = names.lastIndexOf('app.quit')
  assert.ok(reqIdx >= 0 && reqIdx < disposeIdx && disposeIdx < quitIdx, `顺序应为确认关闭→销毁宿主→退出，实际 ${names.join(',')}`)

  let prevented3 = false
  beforeQuit({ preventDefault() { prevented3 = true } })
  assert.equal(prevented3, false, '已进入最终退出后不再拦截')
})

test('主窗口导航仅允许本地服务，外部链接仅交给系统浏览器', async () => {
  // 主窗口 will-navigate 行为在 createWindow 中，这里验证 MD 宿主窗口；主窗口由 isLocalUrl 同源判断
  const main = fs.readFileSync(path.join(projectRoot, 'shell', 'main.mjs'), 'utf8')
  assert.ok(main.includes("win.webContents.on('will-navigate'"))
  const win = S.windows.find((w) => !w.isDestroyed() && w.webContents.listenerCount('will-navigate') > 0
    && (String(w.webContents.url).startsWith(hostOrigin) || String(w.webContents.url).startsWith(appUrlPrefix)))
  assert.ok(win, '应存在已注册导航白名单的窗口')
  const localOrigin = new URL(win.webContents.url).origin
  const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  win.webContents.emit('will-navigate', ev, 'https://evil.example/')
  assert.equal(ev.defaultPrevented, true)
  const okEv = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  win.webContents.emit('will-navigate', okEv, localOrigin + '/')
  assert.equal(okEv.defaultPrevented, false, '同源本地地址应允许导航')
})

test('CSP：无 unsafe-inline、图片仅 self/data/blob，无内联脚本回退 script-src none', async () => {
  const h = page.headers['content-security-policy'] || ''
  assert.match(h, /script-src 'sha256-/)
  assert.doesNotMatch(h, /script-src[^;]*unsafe-inline/)
  assert.match(h, /img-src 'self' data: blob:;/)
  assert.doesNotMatch(h, /img-src[^;]*(https:|http:)/)
  assert.equal(page.headers['x-frame-options'], 'DENY')
  const fallback = cspForHtml(Buffer.from('<html><body><script type="module" src="/x.js"></script></body></html>'))
  assert.match(fallback, /script-src 'none'/)
  assert.doesNotMatch(fallback, /unsafe-inline[^;]*script-src|script-src[^;]*unsafe-inline/)

  const fallbackIndex = path.join(tmp, 'no-inline.html')
  fs.writeFileSync(fallbackIndex, '<!doctype html><html><body><script type="module" src="/x.js"></script></body></html>', 'utf8')
  const fallbackHost = createMdStudioHost({
    indexFile: fallbackIndex,
    recentFileOf: () => path.join(tmp, 'md-recent-fallback.json'),
    defaultRootOf: () => apiDir,
    iconPath: '',
  })
  try {
    await fallbackHost.open()
    const url = S.loaded.filter((e) => e.type === 'url').at(-1).url
    const r = await rawReq(new URL(url).origin, 'GET', '/')
    assert.equal(r.status, 200)
    assert.match(r.headers['content-security-policy'] || '', /script-src 'none'/)
    assert.doesNotMatch(r.headers['content-security-policy'] || '', /script-src[^;]*unsafe-inline/)
  } finally {
    fallbackHost.dispose()
  }
})

test('/api/new：已授权目录内按给定路径新建并保留内容，重名/越界拒绝，客户端有无标题草稿入口', async () => {
  const newFile = path.join(apiDir, 'new-doc.md')
  const content = '第一行\r\n第二行'
  const r = await mdPost('/api/new', { path: newFile, content })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(r.json.path, newFile)
  assert.equal(r.json.name, 'new-doc.md')
  assert.equal(fs.readFileSync(newFile, 'utf8'), content, '新建文件应原样写入换行')
  const again = await mdPost('/api/new', { path: newFile, content: '覆盖' })
  assert.equal(again.status, 409, '同名文件不得静默覆盖')
  assert.equal(fs.readFileSync(newFile, 'utf8'), content)
  const opened = await mdGet('/api/file?path=' + encodeURIComponent(newFile))
  assert.equal(opened.status, 200)
  const outside = await mdPost('/api/new', { path: path.join(tmp, 'outside.md'), content: 'x' })
  assert.equal(outside.status, 403, '授权目录外不得新建')
  assert.equal(fs.existsSync(path.join(tmp, 'outside.md')), false)

  const html = fs.readFileSync(path.join(projectRoot, 'tools', 'mdstudio', 'index.html'), 'utf8')
  assert.ok(html.includes('const isDirty = () => editor.value !== state.saved'), '无标题文档也应按内容判断脏状态')
  assert.ok(html.includes("window.addEventListener('beforeunload', e => { if (isDirty())"), 'beforeunload 应使用 isDirty')
  assert.ok(html.includes("api('/api/new'"), '无路径保存应走宿主 /api/new')
  for (const id of ['btnNew', 'btnSaveAs', 'dialogInput']) assert.ok(html.includes(`id="${id}"`), `应有无标题/另存为入口 ${id}`)
})

test('单文件上限统一为 8MB：6MB/8MB 可存，8MB+1 与 10MB 拒绝，高转义密度 JSON 可保存', async () => {
  assert.equal(MDSTUDIO_LIMITS.maxFileBytes, 8 * 1024 * 1024)
  assert.ok(MDSTUDIO_LIMITS.maxBodyBytes >= MDSTUDIO_LIMITS.maxFileBytes * 6, '请求体应覆盖 JSON 最坏 6 倍转义膨胀')
  const MB = 1024 * 1024
  const limitFile = path.join(apiDir, 'limit.md')
  fs.writeFileSync(limitFile, 'seed', 'utf8')
  assert.equal((await mdGet('/api/file?path=' + encodeURIComponent(limitFile))).status, 200)

  const six = await mdPost('/api/save', { path: limitFile, content: 'a'.repeat(6 * MB), encoding: 'utf8' })
  assert.equal(six.status, 200, JSON.stringify(six.json))
  assert.equal(fs.statSync(limitFile).size, 6 * MB)

  const eight = await mdPost('/api/save', { path: limitFile, content: 'a'.repeat(8 * MB), encoding: 'utf8' })
  assert.equal(eight.status, 200, JSON.stringify(eight.json))
  assert.equal(fs.statSync(limitFile).size, 8 * MB)
  assert.equal((await mdGet('/api/file?path=' + encodeURIComponent(limitFile))).status, 200, '8MB 文件应能打开')

  const over = await mdPost('/api/save', { path: limitFile, content: 'b'.repeat(8 * MB + 1), encoding: 'utf8' })
  assert.equal(over.status, 413, JSON.stringify(over.json))
  assert.match(over.json.error, /8MB/)
  assert.equal(fs.statSync(limitFile).size, 8 * MB, '超限保存不得改动原文件')

  const heavy = await mdPost('/api/save', { path: limitFile, content: '\u0001'.repeat(8 * MB), encoding: 'utf8' })
  assert.equal(heavy.status, 200, JSON.stringify(heavy.json))
  assert.equal(fs.statSync(limitFile).size, 8 * MB)
  assert.equal(fs.readFileSync(limitFile)[0], 1)

  const tenFile = path.join(apiDir, 'ten.md')
  fs.writeFileSync(tenFile, 'c'.repeat(10 * MB), 'utf8')
  const ten = await mdGet('/api/file?path=' + encodeURIComponent(tenFile))
  assert.notEqual(ten.status, 200, '10MB 文件不得打开')
  assert.match(ten.json.error, /8MB/)
  const overFile = path.join(apiDir, 'over.md')
  fs.writeFileSync(overFile, 'd'.repeat(8 * MB + 1), 'utf8')
  const overOpen = await mdGet('/api/file?path=' + encodeURIComponent(overFile))
  assert.notEqual(overOpen.status, 200)
  assert.match(overOpen.json.error, /8MB/)

  const leftovers = fs.readdirSync(apiDir).filter((n) => n.includes('.mdstudio-') || n.endsWith('.bak'))
  assert.deepEqual(leftovers, [], '保存不应残留临时/备份文件')
})

test('树/文件名查找/搜索都跳过符号链接目录；保存拒绝符号链接目标', async (t) => {
  const jreal = path.join(apiDir, 'jreal')
  const jlink = path.join(apiDir, 'jlink')
  fs.mkdirSync(jreal, { recursive: true })
  fs.writeFileSync(path.join(jreal, 'inside.md'), 'needle-junction\n', 'utf8')
  fs.writeFileSync(path.join(apiDir, 'top.md'), 'needle-junction top\n', 'utf8')
  try { fs.symlinkSync(jreal, jlink, 'junction') } catch (e) {
    t.skip('当前环境无法创建 junction：' + e.message)
    return
  }
  const tree = await mdGet('/api/tree?path=' + encodeURIComponent(apiDir))
  assert.equal(tree.status, 200)
  assert.ok(!tree.json.items.some((i) => i.name === 'jlink'), '目录树不得展开 junction')
  assert.ok(tree.json.items.some((i) => i.name === 'jreal'))

  const found = await mdGet('/api/findname?root=' + encodeURIComponent(apiDir) + '&q=' + encodeURIComponent('inside'))
  assert.equal(found.status, 200)
  assert.ok(!found.json.items.some((i) => i.path.toLowerCase().includes('jlink')), '文件名查找不得进入 junction')
  assert.equal(found.json.items.filter((i) => i.path.toLowerCase().endsWith('inside.md')).length, 1)

  const search = await mdPost('/api/search', { root: apiDir, q: 'needle-junction', limit: 50 })
  assert.equal(search.status, 200, JSON.stringify(search.json))
  assert.ok(search.json.items.length >= 1)
  assert.ok(!search.json.items.some((i) => i.path.toLowerCase().includes('jlink')), '内容搜索不得进入 junction')

  const target = path.join(apiDir, 'link-target.md')
  const link = path.join(apiDir, 'link-file.md')
  fs.writeFileSync(target, 'original', 'utf8')
  try { fs.symlinkSync(target, link, 'file') } catch { return }
  const opened = await mdGet('/api/file?path=' + encodeURIComponent(link))
  assert.equal(opened.status, 200)
  const saved = await mdPost('/api/save', { path: link, content: 'replace', encoding: 'utf8', force: true })
  assert.notEqual(saved.status, 200, '不得通过符号链接写入')
  assert.match(saved.json.error, /符号链接/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'original')
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, '符号链接本身不得被替换')
})

test('MD 宿主 requestClose 复用未保存确认：取消保留窗口，确认后关闭', async () => {
  S.syncBoxResponse = 0
  assert.equal(await realHost.requestClose(), false)
  assert.equal(realHost.hasWindow(), true)
  S.syncBoxResponse = 1
  assert.equal(await realHost.requestClose(), true)
  assert.equal(realHost.hasWindow(), false)
  S.syncBoxResponse = 0
})

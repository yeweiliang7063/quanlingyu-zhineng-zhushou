/**
 * 全领域智能助手 · Electron 桌面壳
 * 启动时先查本地服务：已在运行就直接加载；否则用随包 Node 起 server.mjs，关窗时收回该进程。
 */
import { app, BrowserWindow, Menu, dialog, shell, session, screen, ipcMain } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createMdStudioHost } from './mdstudio-window.mjs'
import { ensureOpenWithRegistration } from './registry-openwith.mjs'

// app.getAppPath() 是 <工程>\desktop\resources\app，往上三层即工程根目录
const APP_ROOT = path.resolve(process.env.TY_ROOT || path.join(app.getAppPath(), '..', '..', '..'))
const LEGACY_DATA_DIR = path.resolve(path.join(app.getPath('userData'), 'data'))
const DATA_DIR = path.resolve(process.env.TY_DATA_DIR || path.join(APP_ROOT, 'data'))
const DATA_DIR_HASH = createHash('sha256').update(DATA_DIR).digest('hex')
const CONFIG_FILE = path.join(DATA_DIR, 'config.json')
const TOKEN_FILE = path.join(DATA_DIR, '.session-token')
const SERVER_ENTRY = path.join(APP_ROOT, 'server.mjs')
const INTEGRITY_ENTRY = path.join(APP_ROOT, 'runtime', 'integrity.mjs')
const ICON_ICO = path.join(APP_ROOT, 'icon.ico')
const SPLASH_FILE = path.join(app.getAppPath(), 'splash.html')
const PRELOAD_FILE = path.join(app.getAppPath(), 'preload.cjs')
const MDSTUDIO_INDEX = path.join(APP_ROOT, 'tools', 'mdstudio', 'index.html')
const START_TIMEOUT_MS = 45000
const MD_EDITS = new Set(['.md', '.markdown', '.mdown', '.txt'])
const DEFAULT_PORT = (() => {
  try {
    const n = Number(JSON.parse(readFileSync(path.join(APP_ROOT, 'runtime', 'defaults.json'), 'utf8')).port)
    if (Number.isInteger(n) && n > 0 && n < 65536) return n
  } catch { /* 配置缺失时使用内置兜底 */ }
  return 8790
})()

function migrateLegacyDataIfNeeded() {
  if (process.env.TY_DATA_DIR) return
  try {
    if (existsSync(DATA_DIR) || !existsSync(LEGACY_DATA_DIR)) return
    mkdirSync(path.dirname(DATA_DIR), { recursive: true })
    const staging = `${DATA_DIR}.migrating-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      cpSync(LEGACY_DATA_DIR, staging, { recursive: true })
      renameSync(staging, DATA_DIR)
    } catch {
      try { rmSync(staging, { recursive: true, force: true }) } catch {}
    }
  } catch { /* 迁移失败保持默认目录启动 */ }
}

function readSessionToken() {
  try {
    const t = readFileSync(TOKEN_FILE, 'utf8').trim()
    if (t) return t
  } catch {}
  return ''
}

async function waitSessionToken(timeoutMs = 1500) {
  let t = readSessionToken()
  const deadline = Date.now() + timeoutMs
  while (!t && Date.now() < deadline) {
    await sleep(50)
    t = readSessionToken()
  }
  return t
}

function defaultEditorRoot() {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    if (cfg.workspaceDir && existsSync(cfg.workspaceDir)) return cfg.workspaceDir
  } catch {}
  const ws = path.join(app.getPath('documents'), '全领域智能助手工作区')
  if (existsSync(ws)) return ws
  try { mkdirSync(ws, { recursive: true }); return ws } catch {}
  return app.getPath('documents')
}

const mdHost = createMdStudioHost({
  indexFile: MDSTUDIO_INDEX,
  recentFileOf: () => path.join(app.getPath('userData'), 'mdstudio-recent.json'),
  defaultRootOf: defaultEditorRoot,
  iconPath: ICON_ICO,
})

function mdFileFromArgs(argv) {
  for (const raw of argv || []) {
    let s = String(raw || '').trim().replace(/^"|"$/g, '')
    if (s.startsWith('--md-file=')) s = s.slice(10).replace(/^"|"$/g, '')
    if (!s || s.startsWith('-')) continue
    if (s.startsWith('\\\\') || s.startsWith('//')) continue
    if (!MD_EDITS.has(path.extname(s).toLowerCase())) continue
    if (existsSync(s)) return path.resolve(s)
  }
  return null
}

async function openInMdStudio(file) {
  try { return await mdHost.open(file) } catch (err) {
    dialog.showErrorBox('打开 Markdown 编辑器失败', String(err && err.message ? err.message : err))
    return false
  }
}

let openWithDone = false
function registerOpenWith() {
  if (openWithDone) return
  try {
    const errors = ensureOpenWithRegistration({
      progId: 'Quanlingyu.ZhinengZhushou.Markdown',
      description: 'Markdown 文档（全领域智能助手）',
      friendlyName: '全领域智能助手',
      exePath: process.execPath,
      iconPath: ICON_ICO,
    })
    if (Array.isArray(errors) && errors.length) pushLog('[openwith] ' + errors.join('; '))
    else openWithDone = true
  } catch (err) {
    pushLog('[openwith] ' + String((err && err.message) || err))
  }
}

let mainWindow = null
let serverChild = null
let serverPort = DEFAULT_PORT
let serverToken = readSessionToken()
let serverReady = false
let serverUrl = ''
let servicePromise = null
let quitting = false
let quitFinal = false
let quitSequencing = false
const SHUTDOWN_TOKEN = randomBytes(16).toString('hex')
const serverLogs = []
const spawnErrors = new WeakMap()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

function readPort() {
  if (process.env.TY_PORT) return Number(process.env.TY_PORT)
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    if (Number(cfg.port) > 0) return Number(cfg.port)
  } catch {}
  return DEFAULT_PORT
}

function fetchHealth(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        try {
          const json = JSON.parse(body)
          resolve(res.statusCode === 200 && json && json.ok === true ? json : null)
        } catch { resolve(null) }
      })
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
  })
}

function isLocalUrl(raw) {
  try {
    const u = new URL(raw)
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
      && port === serverPort
  } catch { return false }
}

function pushLog(chunk) {
  for (const line of String(chunk).split(/\r?\n/)) {
    const text = line.trim()
    if (!text) continue
    serverLogs.push(text)
    if (serverLogs.length > 80) serverLogs.shift()
  }
}

function spawnServer() {
  serverLogs.length = 0
  const bundledNode = path.join(APP_ROOT, 'runtime', 'node', 'node.exe')
  const nodeExe = process.env.TY_NODE || (existsSync(bundledNode) ? bundledNode : 'node')
  if (existsSync(INTEGRITY_ENTRY)) {
    const pre = spawnSync(nodeExe, [INTEGRITY_ENTRY, 'startup', '--root', APP_ROOT], {
      cwd: APP_ROOT,
      env: { ...process.env, TY_INTEGRITY_PREFLIGHT: '1' },
      windowsHide: true,
      encoding: 'utf8',
    })
    if (pre.status !== 0) {
      const detail = [pre.stdout, pre.stderr].map((x) => String(x || '').trim()).filter(Boolean).join('\n')
      if (detail) pushLog(detail)
      throw new Error(`程序文件保护校验失败，已阻止启动${detail ? '\n' + detail : ''}`)
    }
  }
  if (!serverToken) serverToken = randomBytes(32).toString('hex')
  const child = spawn(nodeExe, [SERVER_ENTRY], {
    cwd: APP_ROOT,
    env: { ...process.env, TY_PORT: String(serverPort), TY_OPEN_BROWSER: '0', TY_DATA_DIR: DATA_DIR, TY_SESSION_TOKEN: serverToken, TY_SHUTDOWN_TOKEN: SHUTDOWN_TOKEN },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', pushLog)
  child.stderr.on('data', pushLog)
  child.on('error', (err) => {
    spawnErrors.set(child, err)
    pushLog('[server spawn] ' + String((err && err.message) || err))
  })
  return child
}

function lastLogs() {
  return serverLogs.slice(-12).join('\n')
}

async function waitForServer(child) {
  const deadline = Date.now() + START_TIMEOUT_MS
  let foreign = false
  while (Date.now() < deadline) {
    if (quitting) throw new Error('应用已退出')
    const spawnErr = spawnErrors.get(child)
    if (spawnErr) throw new Error(`本地服务无法启动：${spawnErr.message}\n${lastLogs()}`.trim())
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`本地服务启动失败（退出码 ${child.exitCode ?? child.signalCode}）\n${lastLogs()}`.trim())
    }
    const health = await fetchHealth(serverPort)
    if (health && Number(health.pid) === child.pid && health.dataDirHash === DATA_DIR_HASH) return health
    if (health) foreign = true
    await sleep(200)
  }
  throw new Error(`等待本地服务超时（${Math.round(START_TIMEOUT_MS / 1000)} 秒）${foreign ? '：端口上的服务不是本次启动的进程' : ''}\n${lastLogs()}`.trim())
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
}

async function ensureService() {
  const preferred = readPort()
  let lastErr = null
  // 从配置端口往上找：同一个数据目录的服务直接复用，被别的实例/程序占着就顺延到下一个空闲端口
  for (let port = preferred; port <= Math.min(65535, preferred + 30); port++) {
    if (quitting) throw new Error('应用已退出')
    if (await isPortFree(port)) {
      if (quitting) throw new Error('应用已退出')
      serverPort = port
      const child = spawnServer()
      serverChild = child
      child.on('exit', (code, signal) => onServerExit(child, code, signal))
      try {
        await waitForServer(child)
        serverToken = readSessionToken() || serverToken
        serverUrl = `http://127.0.0.1:${port}/`
        return { owned: true, url: serverUrl }
      } catch (err) {
        lastErr = err
        if (serverChild === child) serverChild = null
        if (child.exitCode === null && child.signalCode === null) forceKill(child)
        if (quitting) throw new Error('应用已退出')
        const spawnErr = spawnErrors.get(child)
        if (spawnErr && (spawnErr.code === 'ENOENT' || spawnErr.code === 'EACCES')) throw err
        continue
      }
    }
    const health = await fetchHealth(port, 700)
    if (quitting) throw new Error('应用已退出')
    if (health && health.dataDirHash && health.dataDirHash === DATA_DIR_HASH) {
      serverPort = port
      serverToken = await waitSessionToken() || serverToken
      serverUrl = `http://127.0.0.1:${port}/`
      return { owned: false, url: serverUrl }
    }
  }
  throw lastErr || new Error(`端口 ${preferred} 起的 30 个端口都被占用，无法启动本地服务`)
}

function forceKill(child) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    else child.kill('SIGKILL')
  } catch { /* 忽略 */ }
}

function stopServer() {
  const child = serverChild
  serverChild = null
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = (forced) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (forced) forceKill(child)
      resolve()
    }
    const timer = setTimeout(() => finish(true), 2500)
    child.once('exit', () => finish(false))
    try {
      const req = http.request({
        host: '127.0.0.1', port: serverPort, path: '/api/shutdown', method: 'POST',
        headers: { 'x-shutdown-token': SHUTDOWN_TOKEN, 'content-length': '0' }, timeout: 1000,
      }, (res) => { res.resume() })
      req.on('timeout', () => { req.destroy(); finish(true) })
      req.on('error', () => finish(true))
      req.end()
    } catch { finish(true) }
  })
}

function onServerExit(child, code, signal) {
  if (child !== serverChild) return
  serverChild = null
  if (quitting || !serverReady) return
  serverReady = false
  const detail = `退出码 ${code ?? signal ?? '未知'}\n${lastLogs()}`.trim()
  dialog.showMessageBox(mainWindow, {
    type: 'error',
    title: '全领域智能助手',
    message: '本地服务已意外停止',
    detail,
    buttons: ['重新启动', '退出'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  }).then(async ({ response }) => {
    if (response !== 0 || quitting) { app.quit(); return }
    try {
      const service = await ensureService()
      if (quitting) return
      serverReady = true
      if (mainWindow && !mainWindow.isDestroyed()) {
        const target = service.url + (serverToken ? `?token=${encodeURIComponent(serverToken)}` : '')
        mainWindow.__tyLoadedUrl = target
        mainWindow.loadURL(target).catch(() => {})
      }
    } catch (err) {
      dialog.showErrorBox('全领域智能助手启动失败', String(err && err.message ? err.message : err))
      app.quit()
    }
  })
}

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState() {
  const fallback = { width: 1320, height: 880 }
  try {
    const s = JSON.parse(readFileSync(windowStateFile(), 'utf8'))
    if (!s || typeof s !== 'object') return fallback
    const bounds = {
      width: Math.max(960, Number(s.width) || fallback.width),
      height: Math.max(620, Number(s.height) || fallback.height),
    }
    if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
      const visible = screen.getAllDisplays().some((d) => {
        const a = d.workArea
        const ix = Math.min(s.x + bounds.width, a.x + a.width) - Math.max(s.x, a.x)
        const iy = Math.min(s.y + bounds.height, a.y + a.height) - Math.max(s.y, a.y)
        return ix >= 120 && iy >= 120
      })
      if (visible) return { x: s.x, y: s.y, ...bounds, isMaximized: Boolean(s.isMaximized) }
    }
    return { ...bounds, isMaximized: Boolean(s.isMaximized) }
  } catch { return fallback }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return
  try {
    const isMaximized = win.isMaximized()
    const b = isMaximized ? win.getNormalBounds() : win.getBounds()
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(windowStateFile(), JSON.stringify({ ...b, isMaximized }, null, 2))
  } catch {}
}

function buildMenu() {
  return Menu.buildFromTemplate([
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新', accelerator: 'CmdOrCtrl+Shift+R' },
        { role: 'toggleDevTools', label: '开发者工具', accelerator: 'F12' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '工具',
      submenu: [
        { label: '显示主界面', accelerator: 'CmdOrCtrl+Shift+H', click: () => { showMainWindow() } },
        { type: 'separator' },
        { label: 'Markdown 编辑器', accelerator: 'CmdOrCtrl+Shift+M', click: () => openInMdStudio() },
        {
          label: '打开 Markdown 文件…',
          click: async () => {
            const opts = {
              title: '打开 Markdown 文件',
              properties: ['openFile'],
              filters: [{ name: 'Markdown 文本', extensions: ['md', 'markdown', 'mdown', 'txt'] }],
            }
            const r = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
            if (!r.canceled && r.filePaths[0]) openInMdStudio(r.filePaths[0])
          },
        },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭' },
      ],
    },
  ])
}

function attachMainWindowEdits(win) {
  const wc = win.webContents
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.alt) return
    const mod = process.platform === 'darwin' ? input.meta : input.control
    if (!mod || input.shift) return
    const key = String(input.key || '').toLowerCase()
    if (key === 'c') { event.preventDefault(); wc.copy() }
    else if (key === 'x') { event.preventDefault(); wc.cut() }
    else if (key === 'v') { event.preventDefault(); wc.paste() }
    else if (key === 'a') { event.preventDefault(); wc.selectAll() }
  })
  wc.on('context-menu', (_event, params) => {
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
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win })
  })
}

function createWindow() {
  const state = loadWindowState()
  const win = new BrowserWindow({
    ...state,
    minWidth: 960,
    minHeight: 620,
    show: false,
    backgroundColor: '#05070d',
    title: '全领域智能助手',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#090c14', symbolColor: '#e8edf5', height: 36 },
    icon: existsSync(ICON_ICO) ? ICON_ICO : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: existsSync(PRELOAD_FILE) ? PRELOAD_FILE : undefined,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })
  win.setMenuBarVisibility(false)
  attachMainWindowEdits(win)

  let saveTimer = null
  const scheduleSave = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveWindowState(win), 400)
  }
  win.on('resize', scheduleSave)
  win.on('move', scheduleSave)
  let closePrompting = false
  win.on('close', (event) => {
    clearTimeout(saveTimer)
    saveWindowState(win)
    if (quitting) return
    event.preventDefault()
    if (closePrompting) return
    closePrompting = true
    dialog.showMessageBox(win, {
      type: 'question',
      title: '全领域智能助手',
      message: '确定要关闭全领域智能助手吗？',
      detail: '关闭后本地服务、助手和已打开的 Markdown 编辑器都会退出，正在执行的任务会被中断。',
      buttons: ['继续运行', '退出助手'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then(({ response }) => {
      closePrompting = false
      if (response === 1 && !quitting) {
        quitting = true
        app.quit()
      }
    })
  })
  win.once('ready-to-show', () => {
    if (state.isMaximized) win.maximize()
    if (win.__tyShowInactive && typeof win.showInactive === 'function') win.showInactive()
    else win.show()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    // 仅允许应用自身的 http 地址在窗口内打开，其余 http(s) 交给系统浏览器，其余一律拒绝
    if (/^https?:\/\//i.test(url) && isLocalUrl(url)) {
      try {
        const base = `http://127.0.0.1:${serverPort}`
        const u = new URL(url)
        const root = new URL(base)
        if (u.origin === root.origin) return { action: 'deny' }
      } catch { /* 非法地址 */ }
    }
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isLocalUrl(url) && url.startsWith(`http://127.0.0.1:${serverPort}/`)) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
  })
  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    dialog.showErrorBox('全领域智能助手', `页面加载失败：${errorDescription}（${errorCode}）\n${validatedURL}`)
  })
  return win
}

function ensureMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow
  const win = createWindow()
  mainWindow = win
  win.on('closed', () => { if (mainWindow === win) mainWindow = null })
  win.loadFile(SPLASH_FILE).catch(() => {})
  return win
}

function startMainService() {
  if (servicePromise) return servicePromise
  const startedAt = Date.now()
  servicePromise = (async () => {
    const service = await ensureService()
    if (quitting) return ''
    serverReady = true
    const remain = Math.max(0, 3000 - (Date.now() - startedAt))
    if (remain > 0) await sleep(remain)
    return quitting ? '' : service.url
  })().finally(() => { servicePromise = null })
  return servicePromise
}

// 主界面唯一入口：创建/显示窗口，确保本地服务已启动并加载页面
async function showMainWindow(options = {}) {
  const focus = options.focus !== false
  const win = ensureMainWindow()
  win.__tyShowInactive = !focus
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) {
    if (!focus && typeof win.showInactive === 'function') win.showInactive()
    else win.show()
  }
  if (focus) win.focus()
  if (!serverReady || !serverUrl) {
    try {
      await startMainService()
    } catch (err) {
      if (!quitting) {
        dialog.showErrorBox('全领域智能助手启动失败', String(err && err.message ? err.message : err))
        app.quit()
      }
      return win
    }
  }
  const current = mainWindow
  if (!current || current.isDestroyed() || quitting) return current
  const target = serverUrl + (serverToken ? `?token=${encodeURIComponent(serverToken)}` : '')
  if (current.__tyLoadedUrl !== target) {
    current.__tyLoadedUrl = target
    current.loadURL(target).catch(() => {})
  }
  if (focus) current.focus()
  return current
}

const CLIPBOARD_PERMISSIONS = new Set(['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write'])
const originOf = (raw) => { try { return new URL(String(raw)).origin } catch { return '' } }
const mainOrigin = () => `http://127.0.0.1:${serverPort}`

function permissionAllowed(webContents, permission, requestingOrigin) {
  if (!CLIPBOARD_PERMISSIONS.has(permission)) return false
  const origin = originOf(requestingOrigin)
  if (!origin) return false
  if (mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents) return origin === mainOrigin()
  const mdWc = mdHost.webContents ? mdHost.webContents() : null
  return Boolean(mdWc && webContents === mdWc && mdHost.origin && origin === mdHost.origin())
}

function permissionRequestHandler(webContents, permission, callback, details) {
  const requesting = (details && (details.requestingOrigin || details.requestingUrl))
    || (webContents && typeof webContents.getURL === 'function' ? webContents.getURL() : '')
  callback(permissionAllowed(webContents, permission, requesting))
}

function permissionCheckHandler(webContents, permission, requestingOrigin) {
  return permissionAllowed(webContents, permission, requestingOrigin)
}

function handleOpenMarkdownEditor(event, file) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
  const frameUrl = event.senderFrame && event.senderFrame.url
  let frameOrigin = ''
  try { frameOrigin = new URL(String(frameUrl)).origin } catch { return false }
  if (frameOrigin !== mainOrigin()) return false
  let raw = ''
  try { raw = file == null ? '' : String(file) } catch { return false }
  if (raw.length > 8192 || raw.includes('\0')) return false
  return openInMdStudio(raw)
}

async function bootstrap() {
  migrateLegacyDataIfNeeded()
  registerOpenWith()
  Menu.setApplicationMenu(buildMenu())
  ipcMain.handle('open-markdown-editor', handleOpenMarkdownEditor)
  ipcMain.handle('restart-server', async () => {
    try {
      await stopServer()
      const service = await ensureService()
      serverReady = true
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('server-restarted', { url: serverUrl })
      return { ok: true, url: service.url }
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) }
    }
  })
  session.defaultSession.setPermissionRequestHandler(permissionRequestHandler)
  session.defaultSession.setPermissionCheckHandler(permissionCheckHandler)
  const startupMd = mdFileFromArgs(process.argv)
  const openedMd = startupMd ? await openInMdStudio(startupMd) : false
  await showMainWindow({ focus: !openedMd })
}

if (app.commandLine && typeof app.commandLine.appendSwitch === 'function') {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
}
app.setAppUserModelId('quanlingyu.zhinengzhushou.desktop')

const OFFSCREEN_FLAG = '--ty-offscreen-render'
const offscreenIdx = process.argv.indexOf(OFFSCREEN_FLAG)

async function runOffscreenRender() {
  const args = process.argv.slice(offscreenIdx + 1)
  const htmlPath = args[0] || ''
  const pngPath = args[1] || ''
  const width = Math.max(1, Math.min(8192, Number(args[2]) || 800))
  const height = Math.max(1, Math.min(8192, Number(args[3]) || 600))
  const profileDir = args[4] || path.join(app.getPath('temp'), 'ty-offscreen-' + process.pid)
  if (!htmlPath || !pngPath) { app.exit(2); return }
  try { app.disableHardwareAcceleration() } catch {}
  app.commandLine.appendSwitch('disable-gpu')
  app.commandLine.appendSwitch('in-process-gpu')
  if (profileDir) { try { app.setPath('userData', profileDir) } catch {} }
  await app.whenReady()
  let win = null
  try {
    win = new BrowserWindow({
      show: false, width, height, frame: false, useContentSize: true, enableLargerThanScreen: true, backgroundColor: '#ffffff',
      webPreferences: { offscreen: true, sandbox: false, contextIsolation: true, backgroundThrottling: false },
    })
    win.setContentSize(width, height, true)
    await new Promise((r) => setTimeout(r, 80))
    win.webContents.setFrameRate(30)
    await win.loadFile(htmlPath)
    await new Promise((r) => setTimeout(r, 160))
    const img = await win.webContents.capturePage({ x: 0, y: 0, width, height })
    const pngBuf = img.toPNG()
    writeFileSync(pngPath, pngBuf)
    app.exit(0)
  } catch {
    try { win?.destroy() } catch {}
    app.exit(1)
  }
}

if (offscreenIdx >= 0) {
  runOffscreenRender()
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    registerOpenWith()
    const mdFile = mdFileFromArgs(argv)
    ;(async () => {
      const openedMd = mdFile ? await openInMdStudio(mdFile) : false
      await showMainWindow({ focus: !openedMd })
    })()
  })
  app.whenReady().then(bootstrap)
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (quitFinal) return
    event.preventDefault()
    if (quitSequencing) return
    quitSequencing = true
    quitting = true
    ;(async () => {
      let finish = false
      try {
        // 先让 MD Studio 窗口走完未保存确认，取消则本次退出整体作废
        let closed = false
        try { closed = await mdHost.requestClose() } catch (err) {
          pushLog('[mdstudio close] ' + String((err && err.message) || err))
          closed = true
        }
        if (!closed) return
        await stopServer()
        mdHost.dispose()
        finish = true
      } catch (err) {
        pushLog('[quit] ' + String((err && err.message) || err))
      } finally {
        if (finish) {
          quitFinal = true
          app.quit()
        } else {
          quitting = false
          quitSequencing = false
        }
      }
    })()
  })
  app.on('will-quit', () => { mdHost.dispose() })
}

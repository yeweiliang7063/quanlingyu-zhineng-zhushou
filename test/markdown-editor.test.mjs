import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (...p) => readFileSync(join(root, ...p), 'utf8')

test('Markdown 编辑器已融入桌面端：资源、独立窗口、入口与文件关联', () => {
  assert.ok(existsSync(join(root, 'tools', 'mdstudio', 'index.html')), '应内置 MD Studio 编辑界面')
  assert.ok(existsSync(join(root, 'shell', 'mdstudio-window.mjs')), '应有内置编辑器窗口模块')
  assert.ok(existsSync(join(root, 'shell', 'registry-openwith.mjs')), '应有打开方式注册模块')
  assert.ok(existsSync(join(root, 'shell', 'preload.cjs')), '应有 preload 桥接')

  const html = read('tools', 'mdstudio', 'index.html')
  for (const api of ['/api/file', '/api/save', '/api/tree', '/api/recent', '/api/findname']) {
    assert.ok(html.includes(api), `编辑器界面应使用 ${api}`)
  }

  const host = read('shell', 'mdstudio-window.mjs')
  assert.ok(host.includes("BrowserWindow"))
  for (const endpoint of ['/api/file', '/api/save', '/api/new', '/api/tree', '/api/recent', '/api/asset', '/api/findname', '/api/search']) {
    assert.ok(host.includes(endpoint), `本地文件服务应实现 ${endpoint}`)
  }
  assert.ok(host.includes('will-prevent-unload'), '关闭未保存文件应提示确认')

  const main = read('shell', 'main.mjs')
  assert.ok(main.includes("from './mdstudio-window.mjs'"))
  assert.ok(main.includes('createMdStudioHost'))
  assert.ok(main.includes("ipcMain.handle('open-markdown-editor'"))
  assert.ok(main.includes('Markdown 编辑器'))
  assert.ok(main.includes('打开 Markdown 文件'))
  assert.ok(main.includes('mdFileFromArgs(process.argv)'))
  assert.ok(main.includes('mdFileFromArgs(argv)'))
  assert.ok(main.includes('ensureOpenWithRegistration'))
  assert.ok(main.includes("preload: existsSync(PRELOAD_FILE)"))
  assert.ok(main.includes('mdHost.dispose()'))

  const preload = read('shell', 'preload.cjs')
  assert.ok(preload.includes('contextBridge.exposeInMainWorld'))
  assert.ok(preload.includes('openMarkdownEditor'))

  const web = read('web', 'index.html')
  assert.ok(web.includes('id="openMdEditor"'))
  const app = read('web', 'app.js')
  assert.ok(app.includes('window.tyDesktop.openMarkdownEditor'))

  const buildPath = join(root, 'scripts', 'build-shell.mjs')
  if (existsSync(buildPath)) {
    const build = read('scripts', 'build-shell.mjs')
    for (const name of ['preload.cjs', 'mdstudio-window.mjs', 'registry-openwith.mjs']) {
      assert.ok(build.includes(name), `桌面壳构建应复制 ${name}`)
    }
  }
})

test('打开方式注册只写 HKCU 打开方式，不抢默认关联', () => {
  const reg = read('shell', 'registry-openwith.mjs')
  assert.ok(reg.includes('HKCU\\\\Software\\\\Classes'))
  assert.ok(reg.includes('OpenWithProgids'))
  assert.ok(reg.includes('OpenWithList'))
  assert.ok(reg.includes('SupportedTypes'))
  assert.ok(!reg.includes("'UserChoice'"))
  for (const ext of ['.md', '.markdown', '.mdown', '.txt']) assert.ok(reg.includes(ext))
})
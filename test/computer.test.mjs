import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createFileTools } from '../runtime/tools.mjs'
import { resolvePwsh } from '../runtime/terminal.mjs'
import { buildMasterFixed, buildSubFixed } from '../runtime/prompt.mjs'
import { resolveDomain } from '../runtime/domains.mjs'
import { toOpenAIMessages } from '../runtime/sessions.mjs'

const ws = mkdtempSync(join(tmpdir(), 'ty-computer-'))
mkdirSync(join(ws, '输出'), { recursive: true })
const tools = createFileTools(ws, { requestComputer: async () => true })

test('computer 工具：主助手与子助手可用，截图带图片、窗口列表、启动程序与边界', async () => {
  assert.ok(tools.names.includes('computer'))
  assert.ok(tools.openai.some((t) => t.function.name === 'computer'))
  assert.ok(buildMasterFixed().includes('computer'), '主助手提示词应说明电脑操控工具')
  assert.ok(buildSubFixed(resolveDomain('data')).includes('computer（电脑操控'), '子助手合并提示词应说明电脑操控工具')

  const info = await tools.call('computer', { action: 'screen_info' })
  assert.ok(info.includes('屏幕1'))
  assert.ok(info.includes('鼠标当前位置'))

  const shot = await tools.call('computer', { action: 'screenshot', path: '输出/测试截图.png' })
  assert.equal(typeof shot, 'object')
  assert.ok(shot.text.includes('已截屏'))
  assert.ok(shot.text.includes('保存'))
  assert.ok(existsSync(join(ws, '输出', '测试截图.png')))
  assert.equal(shot.images.length, 1)
  assert.ok(shot.images[0].startsWith('data:image/jpeg;base64,'))

  const wins = await tools.call('computer', { action: 'windows' })
  assert.ok(wins.includes('可见窗口共'))

  const badAction = await tools.call('computer', { action: 'nope' })
  assert.ok(badAction.includes('未知 action'))
  const noConfirm = createFileTools(ws)
  const noConfirmRes = await noConfirm.call('computer', { action: 'screen_info' })
  assert.ok(noConfirmRes.includes('电脑操控被拒绝'), '未提供确认回调时不得静默控制电脑')
  const confirmLog = []
  const logTools = createFileTools(ws, { requestComputer: async (info) => { confirmLog.push(info); return true } })
  const logRes = await logTools.call('computer', { action: 'screen_info' })
  assert.ok(logRes.includes('屏幕1'))
  assert.equal(confirmLog.length, 1)
  assert.equal(confirmLog[0].tool, 'computer')
  assert.ok(confirmLog[0].action.includes('控制电脑'))
  assert.ok(confirmLog[0].workspaceDir === ws)
  const badWin = await tools.call('computer', { action: 'window', title: '绝对不存在的窗口-TY-测试' })
  assert.ok(badWin.includes('未找到匹配的窗口'))
  const badPath = await tools.call('computer', { action: 'screenshot', path: '../evil.png' })
  assert.ok(badPath.includes('权限不足'))

  const rec = await tools.call('computer', { action: 'record', durationSec: 1, fps: 2, path: '输出/测试录屏.gif' })
  assert.equal(typeof rec, 'object')
  assert.ok(rec.text.includes('已录屏'), rec.text)
  assert.ok(rec.text.includes('关键画面'), rec.text)
  assert.equal(rec.images.length, 2)
  assert.ok(rec.images.every((u) => u.startsWith('data:image/jpeg;base64,')))
  const gifPath = join(ws, '输出', '测试录屏.gif')
  assert.ok(existsSync(gifPath))
  assert.equal(readFileSync(gifPath).subarray(0, 6).toString('ascii'), 'GIF89a')
  const badRec = await tools.call('computer', { action: 'record', durationSec: 1, path: '../evil.gif' })
  assert.ok(badRec.includes('权限不足'))

  const appRes = await tools.call('computer', { action: 'app', target: process.execPath, args: ['-e', 'process.exit(0)'] })
  assert.ok(appRes.includes('权限不足'), '仅工作区权限下启动程序未确认应拒绝')
  const allowTools = createFileTools(ws, { requestPermission: async () => true, requestComputer: async () => true })
  const appAllowed = await allowTools.call('computer', { action: 'app', target: process.execPath, args: ['-e', 'process.exit(0)'] })
  assert.ok(appAllowed.includes('已启动'))
  const badCwd = await tools.call('computer', { action: 'app', target: process.execPath, cwd: '..' })
  assert.ok(badCwd.includes('权限不足'))

  // 截图图片随工具结果回传给模型（tool 后生成带图 user 消息）
  const msgs = toOpenAIMessages({ messages: [
    { role: 'user', content: '看屏幕', at: 1 },
    { role: 'assistant', content: '', message: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'computer', arguments: '{"action":"screenshot"}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'computer', content: '已截屏', images: ['data:image/jpeg;base64,AAAA'] },
  ] }, false)
  assert.equal(msgs.length, 4)
  assert.equal(msgs[2].role, 'tool')
  assert.equal(msgs[3].role, 'user')
  assert.deepEqual(msgs[3].images, ['data:image/jpeg;base64,AAAA'])
})

test('computer 窗口与键盘：激活测试窗口、输入中文和回车、核对内容、关闭窗口', async () => {
  const outFile = join(ws, 'ui-text.txt')
  const psFile = join(ws, 'ui.ps1')
  const script = `Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'TY电脑操控测试窗口'
$form.Width = 420; $form.Height = 220
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$tb = New-Object System.Windows.Forms.TextBox
$tb.Multiline = $true; $tb.Dock = 'Fill'
$tb.Add_TextChanged({ [IO.File]::WriteAllText('${outFile}', $tb.Text, [Text.UTF8Encoding]::new($false)) })
$form.Controls.Add($tb)
$form.ActiveControl = $tb
$form.Add_Shown({ $form.Activate(); $tb.Focus() })
[System.Windows.Forms.Application]::Run($form)
`
  writeFileSync(psFile, '\uFEFF' + script, 'utf8')
  const child = spawn(resolvePwsh().path, ['-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', psFile], { stdio: 'ignore', windowsHide: false })
  try {
    let listed = ''
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 300))
      listed = await tools.call('computer', { action: 'windows' })
      if (listed.includes('TY电脑操控测试窗口')) break
    }
    assert.ok(listed.includes('TY电脑操控测试窗口'), '应能列出测试窗口')
    const act = await tools.call('computer', { action: 'window', windowAction: 'activate', title: 'TY电脑操控测试窗口' })
    assert.ok(act.includes('已激活窗口'), act)
    const typed = await tools.call('computer', { action: 'type', text: '你好AB' })
    assert.ok(typed.includes('已输入'))
    const key = await tools.call('computer', { action: 'key', keys: 'Enter' })
    assert.ok(key.includes('已按键'))
    await tools.call('computer', { action: 'type', text: 'CD' })
    await new Promise((r) => setTimeout(r, 600))
    const got = existsSync(outFile) ? readFileSync(outFile, 'utf8').replace(/\r\n/g, '\n') : ''
    assert.ok(got.includes('你好AB'), `应输入中文与字母，实际：${JSON.stringify(got)}`)
    assert.ok(got.includes('CD'), `回车后应继续输入，实际：${JSON.stringify(got)}`)
    assert.ok(got.includes('\n'), '回车应在输入框产生换行')
    const maxRes = await tools.call('computer', { action: 'window', windowAction: 'maximize', title: 'TY电脑操控测试窗口' })
    assert.ok(maxRes.includes('已最大化窗口'), maxRes)
    const closeRes = await tools.call('computer', { action: 'window', windowAction: 'close', title: 'TY电脑操控测试窗口' })
    assert.ok(closeRes.includes('已向窗口发送关闭请求'), closeRes)
    await new Promise((r) => setTimeout(r, 500))
  } finally {
    try { child.kill() } catch { /* 忽略 */ }
  }
})

test.after(() => {
  rmSync(ws, { recursive: true, force: true })
})
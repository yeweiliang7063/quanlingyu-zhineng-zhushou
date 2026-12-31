import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v4-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const { createFileTools, automationHardBlockReason } = await import('../runtime/tools.mjs')
const { saveCustomTool } = await import('../runtime/custom-tools.mjs')
const { ROOT: APP_ROOT } = await import('../runtime/paths.mjs')
const { buildOpenAIBody, buildAnthropicBody, buildGeminiBody, buildResponsesBody } = await import('../runtime/llm.mjs')

after(() => { rmSync(tmp, { recursive: true, force: true }) })

test('P0 自定义工具通道：普通仅工作区需弹窗确认，自动化模式禁止创建与执行、子进程不暴露 TY_DATA_DIR', async () => {
  saveCustomTool({
    name: 'audit4_probe', description: '审计用自定义工具', language: 'node', source: '测试',
    parameters: { type: 'object', properties: {} },
    script: "const fs=require('fs'); console.log('DATA_DIR=' + String(process.env.TY_DATA_DIR || '')); console.log('SECRET=' + fs.existsSync(process.env.TY_SECRETS_FILE || '__none__'))",
  })
  const prompts = []
  const denied = createFileTools(wsDir, { requestPermission: async (req) => { prompts.push(req); return false } })
  assert.ok(denied.names.includes('audit4_probe'), '普通模式仍可加载自定义工具')
  const runDenied = await denied.call('audit4_probe', {})
  assert.ok(runDenied.includes('权限不足') && prompts.some((p) => p.action === '执行自定义工具'), runDenied)
  const createDenied = await denied.call('tool_manager', { action: 'create', name: 'x1', description: 'x', script: 'echo x' })
  assert.ok(createDenied.includes('权限不足'), createDenied)

  let called = 0
  const allowed = createFileTools(wsDir, { requestPermission: async () => { called += 1; return true } })
  const out = await allowed.call('audit4_probe', {})
  assert.ok(out.includes('DATA_DIR='), out)
  assert.ok(!out.includes('DATA_DIR=' + dataDir), '自定义工具子进程不应拿到 TY_DATA_DIR：' + out)
  assert.ok(called >= 1)

  const auto = createFileTools(wsDir, { automation: true })
  const autoCreate = await auto.call('tool_manager', { action: 'create', name: 'x2', description: 'x', script: 'echo x' })
  assert.ok(autoCreate.includes('硬底线保护'), autoCreate)
  const autoRun = await auto.call('audit4_probe', {})
  assert.ok(autoRun.includes('硬底线保护'), autoRun)
})

test('P0 自动化命令硬底线：报告清单全部拦截，普通命令不误伤', () => {
  const root = APP_ROOT
  const blocked = [
    'powershell -EncodedCommand RwBlAHQALQBDAG8AbgB0AGUAbgB0AA==',
    `Get-ChildItem '${wsDir}' -Recurse | Remove-Item -Force`,
    'Remove-Item -Recurse -Force .\\data\\sessions',
    'rm -Recurse -Force D:\\资料',
    'cmd /c rd /s /q "D:\\资料"',
    `[System.IO.Directory]::Delete('${join(root, 'runtime')}', $true)`,
    `robocopy C:\\src '${join(root, 'runtime')}' /MIR`,
    `Get-Content (Join-Path '${dataDir}' 'sec*.dat')`,
    "Get-Content ('sec'+'rets.dat')",
    '[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '& .\\my-helper-script.ps1',
    'powershell -File .\\x.ps1',
    'node .\\x.mjs',
    `icacls '${join(root, 'runtime')}' /grant Everyone:F`,
    `Set-Content '${join(root, 'data', 'automations.json')}' '{}'`,
  ]
  for (const cmd of blocked) assert.ok(automationHardBlockReason(cmd, APP_ROOT), `应硬拦截：${cmd}`)
  for (const cmd of [`Get-ChildItem '${wsDir}'`, 'Write-Output ok', "Get-Content 'a.txt' && Write-Output done"]) {
    assert.equal(automationHardBlockReason(cmd, wsDir), '', `普通命令不应误伤：${cmd}`)
  }
})

test('P1 核心状态保护：write_file/delete_file 在任何权限下都拒绝改数据目录核心状态', async () => {
  const full = createFileTools(wsDir, { full: true })
  const sessionFile = join(dataDir, 'sessions', 's1.json')
  mkdirSync(join(dataDir, 'sessions'), { recursive: true })
  writeFileSync(sessionFile, '{"id":"s1"}')
  const w = await full.call('write_file', { path: sessionFile, content: 'x' })
  assert.ok(w.includes('核心状态数据'), w)
  assert.equal(readFileSync(sessionFile, 'utf8'), '{"id":"s1"}')
  const d = await full.call('delete_file', { path: sessionFile })
  assert.ok(d.includes('核心状态数据'), d)
  assert.ok(existsSync(sessionFile))
  const auto = createFileTools(wsDir, { automation: true })
  const w2 = await auto.call('write_file', { path: join(dataDir, 'automations.json'), content: '[]' })
  assert.ok(w2.includes('核心状态数据') || w2.includes('硬底线保护'), w2)
})

test('P0 电脑操控：自动化下 app 任意参数与键鼠输入都先过硬底线', async () => {
  const auto = createFileTools(wsDir, { automation: true })
  const appBlock = await auto.call('computer', { action: 'app', target: 'powershell.exe', args: ['-EncodedCommand', 'RwBlAHQALQBDAG8AbgB0AGUAbgB0AA=='] })
  assert.ok(appBlock.includes('硬底线保护'), appBlock)
  const typeBlock = await auto.call('computer', { action: 'type', text: 'Get-Content secrets.dat' })
  assert.ok(typeBlock.includes('硬底线保护'), typeBlock)
  const appBad = await auto.call('computer', { action: 'app', target: 'cmd.exe', args: ['/c', 'rd', '/s', '/q', 'D:\\资料'] })
  assert.ok(appBad.includes('硬底线保护'), appBad)
})

test('P1 工具图片回传：四种协议都能看到 tool 消息里的截图', () => {
  const img = 'data:image/png;base64,QUFBQQ=='
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '截图看看' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_img', type: 'function', function: { name: 'computer', arguments: '{"action":"screenshot"}' } }] },
    { role: 'tool', tool_call_id: 'call_img', name: 'computer', content: '已截屏', images: [img] },
  ]
  const profile = { model: 'test-model', baseUrl: 'https://example.test/v1', apiKey: 'x' }
  const openai = buildOpenAIBody({ profile, messages, tools: [], maxTokens: 100 })
  const oaTool = openai.messages.find((m) => m.role === 'tool')
  assert.ok(oaTool && oaTool.tool_call_id === 'call_img' && !oaTool.images)
  const oaImg = openai.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))
  assert.ok(oaImg && oaImg.content.some((p) => p.image_url?.url === img), 'OpenAI 工具图片应转成 user image_url')

  const anthropic = buildAnthropicBody({ profile, messages, tools: [], maxTokens: 100, systemParts: ['sys'] })
  const anTool = anthropic.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).find((b) => b.type === 'tool_result' && b.tool_use_id === 'call_img')
  assert.ok(anTool && Array.isArray(anTool.content) && anTool.content.some((b) => b.type === 'image' && b.source?.data === 'QUFBQQ=='), 'Anthropic tool_result 应带 image 块')
  for (let i = 1; i < anthropic.messages.length; i += 1) assert.notEqual(anthropic.messages[i].role, anthropic.messages[i - 1].role, 'Anthropic 消息角色必须交替')

  const gemini = buildGeminiBody({ profile, messages, tools: [], maxTokens: 100, systemParts: ['sys'] })
  const gJson = JSON.stringify(gemini)
  assert.ok(gJson.includes('functionResponse') && gJson.includes('inlineData') && gJson.includes('QUFBQQ=='), 'Gemini 应带 functionResponse + inlineData')

  const responses = buildResponsesBody({ profile, messages, tools: [], maxTokens: 100, systemParts: ['sys'] })
  const rTool = responses.input.find((x) => x.type === 'function_call_output' && x.call_id === 'call_img')
  assert.ok(rTool)
  const rImg = responses.input.find((x) => x.role === 'user' && Array.isArray(x.content) && x.content.some((p) => p.type === 'input_image'))
  assert.ok(rImg && rImg.content.some((p) => p.image_url === img), 'Responses 应带 input_image')

  const orphan = buildAnthropicBody({ profile, messages: [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 'missing', content: '旧结果' }], tools: [], maxTokens: 100, systemParts: ['sys'] })
  assert.ok(!JSON.stringify(orphan).includes('"tool_use_id":"missing"'), '孤立 tool 结果不得再产生非法 tool_result')
})

test('P2/P3 静态回归：恢复现场轮询、工作流文案、端口归属、token 不进 URL、测试辅助不计数', () => {
  const appJs = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
  assert.ok(appJs.includes('live.steps.set(t.id, rec)'), 'restoreLiveTurn 应登记已启动工具卡')
  assert.ok(appJs.includes('startLivePoll(id)') && appJs.includes('pollRunningSession'), '切回运行中会话应轮询刷新现场')
  assert.ok(appJs.includes('const AUTO_RUN_CONFIRM') && appJs.includes('confirmAutomationRisk'), '自动化两条执行路径应共用同一确认')
  assert.ok(!appJs.includes('autoRiskAck') && !readFileSync(join(process.cwd(), 'web', 'index.html'), 'utf8').includes('autoRiskAck'))

  const startPs1 = readFileSync(join(process.cwd(), 'start.ps1'), 'utf8')
  assert.ok(startPs1.includes('dataDirHash') && startPs1.includes('dataDirHash -eq $dataDirHash'), 'start.ps1 复用实例前必须比对 dataDirHash')

  const serverJs = readFileSync(join(process.cwd(), 'server.mjs'), 'utf8')
  const apiBlock = serverJs.slice(serverJs.indexOf('const okToken ='), serverJs.indexOf('if (!okToken)'))
  assert.ok(!apiBlock.includes('searchParams'), 'API 令牌不得从 URL query 读取')
  assert.ok(serverJs.includes('displayText: buildAutomationDisplay'), '自动化展示全文应由服务端统一生成')

  const promptJs = readFileSync(join(process.cwd(), 'runtime', 'prompt.mjs'), 'utf8')
  assert.ok(!promptJs.includes('未确认前不派单'), '未确认前允许派单出方案，只是必须 approvedExecution=false')
  assert.ok(promptJs.includes('包括只读终端命令也不能运行'), '未批准子助手拒绝只读终端口径应写清楚')
  assert.ok(!existsSync(join(process.cwd(), 'test', 'test-http-helper.mjs')) && !existsSync(join(process.cwd(), 'test', 'http-helpers.mjs')), '测试辅助文件应移出 test/，不虚增用例数')
  assert.ok(existsSync(join(process.cwd(), 'test-lib', 'http-helpers.mjs')), '测试辅助文件应放在 test-lib/')
})

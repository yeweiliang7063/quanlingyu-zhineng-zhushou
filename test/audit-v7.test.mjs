import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v7-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const { automationHardBlockReason, createFileTools } = await import('../runtime/tools.mjs')
const { buildAutomationPrompt } = await import('../runtime/automations.mjs')
const { ROOT: APP_ROOT } = await import('../runtime/paths.mjs')

after(() => { rmSync(tmp, { recursive: true, force: true }) })

test('五次报告 P2：$py/$node 变量赋值与含 node 空格目录路径不误判为解释器脚本执行', () => {
  const allow = [
    "$py = 'python'",
    '$python = Get-Command python',
    "$node = 'C:\\tools\\node.exe'",
    "$py = '.\\scripts\\a.py'; Get-Item $py",
    "Get-Content 'C:\\node dir\\a.txt'",
    "Get-Content 'C:\\python 工具目录\\notes.txt'",
    'node --version',
    'python --version',
    'pip list',
    'npm run build',
  ]
  for (const cmd of allow) assert.equal(automationHardBlockReason(cmd, wsDir), '', `正常命令不应误伤：${cmd}`)
})

test('五次报告 P2：解释器脚本参数与模块参数按准确原因拦截，原有禁令不回退', () => {
  const cases = [
    ['python -m pip list', '解释器执行脚本或模块'],
    ['python -m pytest tests\\', '解释器执行脚本或模块'],
    ['node --test test\\foo.test.mjs', '解释器执行脚本或模块'],
    ['node mytask', '解释器执行脚本或模块'],
    ['python script.txt', '解释器执行脚本或模块'],
    ['node --inspect=0 .\\mytask', '解释器执行脚本或模块'],
  ]
  for (const [cmd, reason] of cases) assert.equal(automationHardBlockReason(cmd, wsDir), reason, `应返回准确原因：${cmd}`)

  for (const cmd of [
    'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"',
    'python -c "print(1)"',
    '& $s',
    "$s='.\\x.ps1'; & $s",
    "$out = '.\\out'; Set-Content \"$out\\a.txt\" 'hello'",
    '. .\\x.ps1',
    'pwsh -enc:RwBlAHQA',
  ]) assert.ok(automationHardBlockReason(cmd, wsDir), `原有禁令必须仍生效：${cmd}`)

  const tools = createFileTools(wsDir, { automation: true })
  return tools.call('run_powershell', { command: 'python -m pip list' }).then((out) => {
    assert.ok(String(out).includes('自动化任务硬底线保护（解释器执行脚本或模块）'), '工具层实际拒绝话术应与原因一致：' + out)
  })
})

test('五次报告 P3：automations 底线清单与 prompt/工具描述/README 统一同步禁令和 pip/npm 替代提示', () => {
  const autoPrompt = buildAutomationPrompt({ title: 'T', plan: 'P', rules: '', acceptance: 'A' })
  const promptSrc = readFileSync(join(APP_ROOT, 'runtime', 'prompt.mjs'), 'utf8')
  const toolsSrc = readFileSync(join(APP_ROOT, 'runtime', 'tools.mjs'), 'utf8')
  const readme = readFileSync(join(APP_ROOT, 'README.md'), 'utf8')

  for (const [label, text] of [['automations提示词', autoPrompt], ['主提示词', promptSrc], ['run_powershell描述', toolsSrc]]) {
    assert.ok(text.includes('python -c'), `${label} 应写明 python -c 内联禁令`)
    assert.ok(text.includes('pip') && text.includes('npm'), `${label} 应提示查装包直接用 pip/npm`)
  }
  assert.ok(autoPrompt.includes('& $变量'), 'automations 底线清单应包含 & $变量 禁令')
  assert.ok(autoPrompt.includes('node -e'), 'automations 底线清单应包含 node -e 禁令')
  assert.ok(readme.includes('python -m pip') && readme.includes('pip') && readme.includes('npm'), 'README 应同步模块参数与 pip/npm 提示')
})

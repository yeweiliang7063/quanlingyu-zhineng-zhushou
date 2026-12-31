import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-evolve-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(wsDir, { recursive: true })

const { createFileTools } = await import('../runtime/tools.mjs')
const { buildMasterFixed, buildSubFixed } = await import('../runtime/prompt.mjs')
const { resolveDomain } = await import('../runtime/domains.mjs')

test('自我进化：先扫本地、再搜开源，创建自定义工具并融入助手（重启/子助手可用）', async () => {
  const allow = async () => true
  const tools = createFileTools(wsDir, {
    requestPermission: allow,
    web: { search: async (query) => ({ engine: '测试源', results: [{ title: `开源结果 ${query}`, url: 'https://example.com/tool', snippet: '候选开源工具' }] }) },
  })
  assert.ok(tools.names.includes('tool_manager'))
  assert.ok(buildMasterFixed().includes('自我进化、工具创建与自我修复 BUG'))
  assert.ok(buildMasterFixed().includes('report_bug') && buildMasterFixed().includes('fix_bug'))
  assert.ok(buildMasterFixed().includes('不得自行修改预设'))
  const { listDomains } = await import('../runtime/domains.mjs')
  for (const d of listDomains()) assert.ok(buildSubFixed(resolveDomain(d.id)).includes('tool_manager'), `${d.name} 合并提示词应包含 tool_manager`)

  // 1) 扫本地：列出内置工具、工作区脚本与本机命令行
  mkdirSync(join(wsDir, '脚本'), { recursive: true })
  writeFileSync(join(wsDir, '脚本', 'demo.ps1'), 'Write-Output 1\n', 'utf8')
  const scan = await tools.call('tool_manager', { action: 'scan_local' })
  assert.ok(scan.includes('内置工具'))
  assert.ok(scan.includes('tool_manager'))
  assert.ok(scan.includes('脚本/demo.ps1'))
  assert.ok(scan.includes('随包 node') || scan.includes('node'))

  // 2) 搜网络开源工具
  const open = await tools.call('tool_manager', { action: 'search_open', query: 'pdf 拆分 开源 CLI github' })
  assert.ok(open.includes('网络开源工具搜索'))
  assert.ok(open.includes('https://example.com/tool'))

  // 3) 创建自定义工具（Node）并立即可调用
  const created = await tools.call('tool_manager', {
    action: 'create', name: 'echo_tool', description: '回显输入文本，用于验证自定义工具', source: '自写',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    language: 'node',
    script: "const a = JSON.parse(process.env.TY_TOOL_ARGS || '{}'); console.log('ECHO:' + String(a.text || ''))",
  })
  assert.ok(created.includes('已创建并融入助手'), created)
  assert.ok(created.includes('没有改动预设、权限设置或底线规则'))
  assert.ok(tools.names.includes('echo_tool'))
  assert.equal(await tools.call('echo_tool', { text: '你好' }), '自定义工具 echo_tool 返回：\nECHO:你好')
  assert.ok(existsSync(join(dataDir, 'tools', 'echo_tool.mjs')))
  assert.ok(readFileSync(join(dataDir, 'tools', 'registry.json'), 'utf8').includes('echo_tool'))

  // 4) PowerShell 工具同样可用，并被新实例（模拟重启/子助手）自动加载
  const ps = await tools.call('tool_manager', {
    action: 'create', name: 'ps_add', description: '计算两数之和', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
    language: 'powershell',
    script: "$p = $env:TY_TOOL_ARGS | ConvertFrom-Json; Write-Output ([string]([double]$p.a + [double]$p.b))",
  })
  assert.ok(ps.includes('已创建并融入助手'), ps)
  const fresh = createFileTools(wsDir, { requestPermission: allow })
  assert.ok(fresh.names.includes('echo_tool') && fresh.names.includes('ps_add'))
  assert.ok(fresh.openai.some((s) => s.function.name === 'echo_tool' && s.function.parameters.required.includes('text')))
  const sum = await fresh.call('ps_add', { a: 2, b: 3.5 })
  assert.ok(sum.includes('5.5'), sum)

  const list = await fresh.call('tool_manager', { action: 'list' })
  assert.ok(list.includes('echo_tool') && list.includes('ps_add'))

  // 5) 不允许覆盖内置工具名
  const bad = await fresh.call('tool_manager', { action: 'create', name: 'write_file', description: '坏工具', script: 'echo x' })
  assert.ok(bad.includes('创建自定义工具失败'))
  const badName = await fresh.call('tool_manager', { action: 'create', name: 'Bad Name!', description: '坏名字', script: 'echo x' })
  assert.ok(badName.includes('创建自定义工具失败'))
})

test.after(() => {
  rmSync(tmp, { recursive: true, force: true })
})
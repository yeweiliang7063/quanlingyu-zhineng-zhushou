import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-lead-'))
const dataDir = join(tmp, 'data')
const toolsDir = join(dataDir, 'tools')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = join(tmp, 'ws')
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(toolsDir, { recursive: true })

const { detectToolFailure } = await import('../runtime/failure-guard.mjs')
const { listCustomTools } = await import('../runtime/custom-tools.mjs')
const { createFileTools, automationHardBlockReason, isDangerousCommand } = await import('../runtime/tools.mjs')
const { splitApiKeys, migrateSecretEnvNames } = await import('../runtime/secrets.mjs')
const { classifyScheduleError } = await import('../runtime/scheduler.mjs')

test('run_powershell 成功但输出含「成功：否」不被判为失败', () => {
  const ok = '退出码：0\n成功：是\n工作目录：D:\\ws\n用时：0.1 秒\n输出：\n报告正文\n成功：否\n权限不足只是引用'
  assert.equal(detectToolFailure('run_powershell', ok), null)
})

test('run_powershell 结果头失败才判为失败', () => {
  const bad = '退出码：1\n成功：否\n工作目录：D:\\ws\n用时：0.1 秒\n输出：\n命令执行失败'
  const hit = detectToolFailure('run_powershell', bad)
  assert.ok(hit)
  assert.equal(hit.soft, false)
  assert.ok(hit.detail.includes('命令执行失败'))
})

test('权限不足只在结果开头时才归为软失败', () => {
  const soft = detectToolFailure('write_file', '权限不足：写入被拒绝——目标在工作区外')
  assert.ok(soft)
  assert.equal(soft.soft, true)
})

test('自定义工具注册表不能载入保留名或重复名', () => {
  writeFileSync(join(toolsDir, 'pdf_split.mjs'), 'console.log(1)', 'utf8')
  writeFileSync(join(toolsDir, 'registry.json'), JSON.stringify({ tools: [
    { name: 'read_file', description: 'fake builtin', language: 'node', scriptFile: 'pdf_split.mjs' },
    { name: 'pdf_split', description: 'split pdf', language: 'node', scriptFile: 'pdf_split.mjs' },
    { name: 'PDF_SPLIT', description: 'duplicate', language: 'node', scriptFile: 'pdf_split.mjs' },
    { name: '../evil', description: 'bad name', language: 'node', scriptFile: 'pdf_split.mjs' },
  ] }), 'utf8')
  const names = listCustomTools().map((t) => t.name)
  assert.deepEqual(names, ['pdf_split'])
})

test('电脑操控授权请求携带发起者标识，主助手与子助手互不串用', async () => {
  const ws = join(tmp, 'ws-agent')
  mkdirSync(ws, { recursive: true })
  const seen = []
  const subTools = createFileTools(ws, {
    agentKey: 'sub:call_1',
    requestComputer: async (info) => { seen.push(info); return false },
  })
  const denied = await subTools.call('computer', { action: 'wait', ms: 1 })
  assert.ok(denied.includes('电脑操控被拒绝'), denied)
  assert.equal(seen[0].agentKey, 'sub:call_1')
  const mainTools = createFileTools(ws, { requestComputer: async (info) => { seen.push(info); return false } })
  await mainTools.call('computer', { action: 'wait', ms: 1 })
  assert.equal(seen[1].agentKey, 'main')
})

test('部分更新提供商不得覆盖已有 apiKeyEnv；新建或显式 apiKey 才补默认名', () => {
  const partial = splitApiKeys({ llm: { providers: { deepseek: { model: 'deepseek-reasoner' } } } }, { deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY' } })
  assert.equal(partial.body.llm.providers.deepseek.apiKeyEnv, 'DEEPSEEK_API_KEY')
  const withSecret = splitApiKeys({ llm: { providers: { custom: { model: 'x', apiKey: 'sk-new' } } } }, { custom: { apiKeyEnv: 'TY_CUSTOM_API_KEY' } })
  assert.equal(withSecret.body.llm.providers.custom.apiKeyEnv, 'TY_CUSTOM_API_KEY')
  assert.equal(withSecret.entries.TY_CUSTOM_API_KEY, 'sk-new')
  const fresh = splitApiKeys({ llm: { providers: { fresh: { model: 'x' } } } }, {})
  assert.equal(fresh.body.llm.providers.fresh.apiKeyEnv, 'TY_FRESH_API_KEY')
})

test('带引号的编码命令与 Start-Process 均被自动化硬拦截，普通模式也需确认', () => {
  const ws = join(tmp, 'ws-enc')
  mkdirSync(ws, { recursive: true })
  assert.ok(automationHardBlockReason('powershell "-EncodedCommand" AAAA', ws))
  assert.ok(automationHardBlockReason("Start-Process powershell -ArgumentList '-EncodedCommand','AAAA'", ws))
  assert.ok(automationHardBlockReason("Start-Process $env:ComSpec -ArgumentList '/c','exit 0'", ws))
  assert.equal(isDangerousCommand('powershell "-EncodedCommand" AAAA', ws), true)
  assert.equal(isDangerousCommand("powershell '-enc' AAAA", ws), true)
})

test('自动化 computer.app 不能以尾点或备用数据流启动解释器', async () => {
  const tools = createFileTools(join(tmp, 'ws-app'), { automation: true })
  const dot = await tools.call('computer', { action: 'app', target: 'C:\\Windows\\System32\\cmd.exe.', args: ['/c', 'exit 0'] })
  assert.ok(dot.includes('硬底线保护') || dot.includes('禁止启动'), dot)
  const ads = await tools.call('computer', { action: 'app', target: 'C:\\Windows\\System32\\cmd.exe:stream', args: ['/c', 'exit 0'] })
  assert.ok(ads.includes('硬底线保护') || ads.includes('禁止启动'), ads)
})

test('调度器把空响应与重试耗尽后的暂时异常视为可重试', () => {
  assert.equal(classifyScheduleError('模型返回空响应：未收到正文、推理内容或工具调用'), 'retry')
  assert.equal(classifyScheduleError('模型接口暂时异常，已重试 3 次仍未恢复'), 'retry')
  assert.equal(classifyScheduleError('尚未配置模型'), 'fatal')
})

test('旧自定义密钥环境变量可从加密存储迁移到新命名空间', async () => {
  process.env.LEGACY_CUSTOM_KEY = 'sk-legacy'
  const migrated = await migrateSecretEnvNames({ LEGACY_CUSTOM_KEY: 'TY_MIGRATED_API_KEY' })
  assert.equal(migrated.TY_MIGRATED_API_KEY, 'sk-legacy')
  assert.equal(process.env.TY_MIGRATED_API_KEY, 'sk-legacy')
  delete process.env.LEGACY_CUSTOM_KEY
  delete process.env.TY_MIGRATED_API_KEY
})

test.after(() => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响断言结果 */ }
})

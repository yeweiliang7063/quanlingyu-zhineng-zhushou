import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

import { rawFetch } from '../test-lib/http-helpers.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v6-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })

const { safeChildEnv } = await import('../runtime/env.mjs')
const { createFileTools, automationHardBlockReason } = await import('../runtime/tools.mjs')
const { contextLimitError } = await import('../runtime/context.mjs')
const { ROOT: APP_ROOT } = await import('../runtime/paths.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
const sseEnd = (res) => { res.write('data: [DONE]\n\n'); res.end() }

test('P1 safeChildEnv 拦截任意 *_KEY 与配置 apiKeyEnv 自定义变量，子进程实测不可见', async () => {
  const keys = ['ARK_KEY', 'SILICONFLOW_KEY', 'CUSTOM_PROVIDER_ENV', 'HTTP_PROXY']
  const backup = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  process.env.ARK_KEY = 'ark-secret'
  process.env.SILICONFLOW_KEY = 'sf-secret'
  process.env.CUSTOM_PROVIDER_ENV = 'custom-secret'
  process.env.HTTP_PROXY = 'http://127.0.0.1:7890'
  try {
    const env = safeChildEnv({}, ['CUSTOM_PROVIDER_ENV'])
    assert.equal(env.ARK_KEY, undefined, 'ARK_KEY 属于 *_KEY 必须剔除')
    assert.equal(env.SILICONFLOW_KEY, undefined, 'SILICONFLOW_KEY 属于 *_KEY 必须剔除')
    assert.equal(env.CUSTOM_PROVIDER_ENV, undefined, '配置 apiKeyEnv 名单必须叠加剔除')
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890', '合法代理变量仍应保留')
    const tools = createFileTools(wsDir, { secretEnvNames: ['CUSTOM_PROVIDER_ENV'] })
    const out = await tools.call('run_powershell', {
      command: 'Write-Output ("ARK=" + [string]$env:ARK_KEY); Write-Output ("SF=" + [string]$env:SILICONFLOW_KEY); Write-Output ("CUSTOM=" + [string]$env:CUSTOM_PROVIDER_ENV); Write-Output ("PROXY=" + [string]$env:HTTP_PROXY)',
    })
    assert.ok(out.includes('ARK=') && !out.includes('ark-secret'), out)
    assert.ok(!out.includes('sf-secret'), out)
    assert.ok(!out.includes('custom-secret'), out)
    assert.ok(out.includes('PROXY=http://127.0.0.1:7890'), out)
  } finally {
    for (const k of keys) {
      if (backup[k] === undefined) delete process.env[k]
      else process.env[k] = backup[k]
    }
  }
})

test('P2-1/P2-2 自动化硬底线：变量与拼接路径修改、解释器脚本参数与 & $变量 拦截', () => {
  const allow = [
    'Set-Content $env:TEMP\\note.txt "x"',
    'Set-Content .\\config.json "{}"',
    'Copy-Item .\\input\\*.csv .\\backup\\',
    'node --version',
    'python --version',
    'node --test',
  ]
  for (const cmd of allow) assert.equal(automationHardBlockReason(cmd, wsDir), '', `正常命令不应误伤：${cmd}`)
  const block = [
    '$out=\'.\\out\'; Set-Content "$out\\a.txt" 1',
    '$p=Resolve-Path .\\a.txt; Set-Content "$p\\b.txt" 1',
    'ForEach-Object { Set-Content "$($_.FullName).bak" \'x\' }',
    'node mytask',
    'python script.txt',
    'node --inspect=0 .\\mytask',
    '& $s',
    '$s=\'.\\x.ps1\'; & $s',
    'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"',
    'python -c "print(1)"',
    '. .\\x.ps1',
    'pwsh -enc:RwBlAHQA',
  ]
  for (const cmd of block) assert.ok(automationHardBlockReason(cmd, wsDir), `应硬拦截：${cmd}`)
})

test('P2-3 contextLimitError 仅认 HTTP 400/413 与明确上下文短语，普通 5xx/限流不误判', () => {
  const yes = [
    '模型接口返回 400：{"error":{"message":"maximum context length exceeded"}}',
    '模型接口返回 413：prompt is too long: 210000 tokens > 200000 maximum',
    '模型接口返回 400：context_length_exceeded',
    'HTTP 400：maximum context length is 8192 tokens',
    '模型接口返回 400：输入超过上下文长度上限',
  ]
  for (const m of yes) assert.equal(contextLimitError(new Error(m)), true, `应识别为上下文超限：${m}`)
  const no = [
    '模型接口返回 500：maximum token length exceeded',
    '模型接口返回 429：token limit reached, please retry',
    '模型接口返回 400：invalid parameter length',
    '模型接口返回 500：context service timeout',
    '模型接口返回 503：too many tokens in queue',
    '模型接口返回 400：maximum tokens parameter invalid',
    'network error with token and length words',
  ]
  for (const m of no) assert.equal(contextLimitError(new Error(m)), false, `不得误判为上下文超限：${m}`)
  const mainSrc = readFileSync(join(APP_ROOT, 'runtime', 'agent-loop.mjs'), 'utf8')
  const subSrc = readFileSync(join(APP_ROOT, 'runtime', 'subagent.mjs'), 'utf8')
  assert.ok(mainSrc.includes('contextLimitError') && !mainSrc.includes('function contextLimitError'), '主助手应复用共享 contextLimitError')
  assert.ok(subSrc.includes('contextLimitError') && !subSrc.includes('function contextLimitError'), '子助手应复用共享 contextLimitError')
})

test('P2-2 文案同步：提示词/工具描述/README 都写明自动化脚本与内联代码禁令及终止例外', () => {
  const toolsSrc = readFileSync(join(APP_ROOT, 'runtime', 'tools.mjs'), 'utf8')
  const promptSrc = readFileSync(join(APP_ROOT, 'runtime', 'prompt.mjs'), 'utf8')
  const autoSrc = readFileSync(join(APP_ROOT, 'runtime', 'automations.mjs'), 'utf8')
  const readme = readFileSync(join(APP_ROOT, 'README.md'), 'utf8')
  assert.ok(!toolsSrc.includes('调用本机已装的 python/node'), 'run_powershell 描述不应再推荐 python/node 命令')
  assert.ok(!toolsSrc.includes('长脚本先用 write_file 写成 .ps1 文件再执行'), 'run_powershell 描述不应再无条件推荐写 .ps1 再执行')
  assert.ok(toolsSrc.includes('禁止 node -e / python -c') && toolsSrc.includes('& $变量'), 'run_powershell 描述应写明自动化禁令')
  assert.ok(promptSrc.includes('禁止 node -e / python -c') && promptSrc.includes('& $变量'), '主提示词应写明自动化禁令')
  assert.ok(promptSrc.includes('上下文持续超限无法压缩') && autoSrc.includes('上下文持续超限无法压缩时会终止并告警'), '自动化提示词应补充上下文持续超限终止例外')
  assert.ok(readme.includes('上下文持续超限无法压缩也会终止并告警') && readme.includes('内联解释器代码'), 'README 应同步禁令与终止例外')
  assert.ok(readFileSync(join(APP_ROOT, 'test', 'audit-2026-12-30.test.mjs'), 'utf8').includes('黑名单屏蔽密钥'), '旧测试名应改为黑名单')
})

let fakeLlm = null
let app = null
after(async () => {
  if (fakeLlm) await new Promise((r) => fakeLlm.close(r))
  if (app) await app.close().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
})

test('P2-3 普通 500 错误文案含 maximum/length/token 时按普通重试，不强制压缩也不终止', async () => {
  let hits = 0
  fakeLlm = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      hits += 1
      if (hits === 1) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'maximum token length exceeded on upstream gateway' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'nonctx_finish', type: 'function', function: { name: 'finish_automation', arguments: JSON.stringify({ summary: '普通 500 重试后完成' }) } }] } }] })
      sseEnd(res)
    })
  })
  await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
  const llmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`
  const { loadConfig, saveConfig } = await import('../runtime/config.mjs')
  const cfg = loadConfig()
  cfg.workspaceDir = wsDir
  cfg.llm = { active: 'fake', providers: { fake: { name: '假模型', protocol: 'openai', baseUrl: llmBase, model: 'fake-1', models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' } }, removed: [] }
  saveConfig(cfg)
  const { createApp } = await import('../server.mjs')
  app = createApp()
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${app.server.address().port}`
  const created = await (await fetch(base + '/api/automations', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '普通500重试标记', plan: '测试普通 500 重试', rules: '测试', acceptance: '完成' }),
  })).json()
  const s = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '[自动化] 普通500重试标记' }) })).json()
  const res = await rawFetch(`${base}/api/sessions/${s.id}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` },
    body: JSON.stringify({ automationId: created.automation.id, acceptAutomationRisk: true }),
  })
  const stream = await res.text()
  await sleep(100)
  assert.equal(hits, 2, '普通 500 应自动重试一次')
  assert.ok(!stream.includes('强制压缩') && !stream.includes('上下文持续超限'), '普通 500 不得走上下文压缩/熔断：' + stream.slice(-1000))
  assert.ok(stream.includes('普通 500 重试后完成'), '重试后应正常完成：' + stream.slice(-1000))
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { terminalInfo, execPwsh, resolvePwsh } from '../runtime/terminal.mjs'
import { createFileTools } from '../runtime/tools.mjs'
import { buildMasterFixed, buildSubFixed } from '../runtime/prompt.mjs'
import { resolveDomain } from '../runtime/domains.mjs'

const ws = mkdtempSync(join(tmpdir(), 'ty-term-'))
mkdirSync(join(ws, '输出'), { recursive: true })
mkdirSync(join(ws, 'sub'), { recursive: true })

test('内置 PowerShell 7.7.1：随包运行时可用且版本正确', async () => {
  const pw = resolvePwsh()
  assert.equal(pw.builtin, true, '应优先使用随包 runtime/pwsh')
  const info = await terminalInfo()
  assert.equal(info.available, true)
  assert.equal(info.version, '7.7.1')
})

test('终端执行：中文输出、目录保持、异常退出、超时终止、流式输出不含内部标记', async () => {
  let live = ''
  const r1 = await execPwsh({ command: 'Write-Output "你好 PowerShell"; 6 * 7', cwd: ws, onData: (t) => { live += t } })
  assert.equal(r1.ok, true)
  assert.equal(r1.exitCode, 0)
  assert.ok(r1.output.includes('你好 PowerShell'))
  assert.ok(r1.output.includes('42'))
  assert.ok(!r1.output.includes('__TY_TERM_END__'), '最终输出应剥离内部标记')
  assert.ok(live.includes('你好 PowerShell'))
  assert.ok(!live.includes('__TY_TERM_END__'), '流式输出不应泄漏内部标记')

  const r2 = await execPwsh({ command: 'Set-Location sub; (Get-Location).Path', cwd: ws })
  assert.equal(r2.ok, true)
  assert.equal(r2.cwd, join(ws, 'sub'))

  const r3 = await execPwsh({ command: 'Write-Output "before"; throw "boom"', cwd: ws })
  assert.equal(r3.ok, false)
  assert.ok(r3.output.includes('before'))
  assert.ok(r3.output.includes('boom'))

  const t0 = Date.now()
  const r4 = await execPwsh({ command: 'Start-Sleep -Seconds 8', cwd: ws, timeoutSec: 1 })
  assert.equal(r4.timedOut, true)
  assert.equal(r4.ok, false)
  assert.ok(Date.now() - t0 < 6000, '超时应终止进程而不是等命令自然结束')

  const r5 = await execPwsh({ command: 'exit 3', cwd: ws })
  assert.equal(r5.ok, false)
  assert.equal(r5.exitCode, 3)
})

test('run_powershell 工具：主助手与子助手都可用，限定工作区内 cwd，长脚本落盘执行', async () => {
  const tools = createFileTools(ws)
  assert.ok(tools.names.includes('run_powershell'))
  assert.ok(tools.openai.some((t) => t.function.name === 'run_powershell'))
  assert.ok(buildMasterFixed().includes('run_powershell'), '主助手提示词应说明终端工具')
  assert.ok(buildSubFixed(resolveDomain('code')).includes('run_powershell'), '子助手合并提示词应说明终端工具')

  const r1 = await tools.call('run_powershell', { command: 'Write-Output "工具就绪"; 6 * 7' })
  assert.ok(r1.includes('退出码：0'))
  assert.ok(r1.includes('成功：是'))
  assert.ok(r1.includes('工具就绪'))
  assert.ok(r1.includes('42'))
  assert.ok(r1.includes(`工作目录：${ws}`))

  const r2 = await tools.call('run_powershell', { command: '(Get-Location).Path', cwd: 'sub' })
  assert.ok(r2.includes(`工作目录：${join(ws, 'sub')}`))
  assert.ok(r2.includes('成功：是'))

  const r3 = await tools.call('run_powershell', { command: 'Get-Location', cwd: '..' })
  assert.ok(r3.includes('权限不足'))
  const r4 = await tools.call('run_powershell', { command: 'Get-Location', cwd: 'C:\\Windows' })
  assert.ok(r4.includes('权限不足'))

  const r5 = await tools.call('run_powershell', { command: 'throw "故意失败"' })
  assert.ok(r5.includes('退出码：1'))
  assert.ok(r5.includes('成功：否'))
  assert.ok(r5.includes('故意失败'))

  // 长脚本先 write_file 再执行（中文路径）
  await tools.call('write_file', { path: '输出/统计.ps1', content: '$sum = 0\n1..10 | ForEach-Object { $sum += $_ }\nWrite-Output "合计=$sum"\n' })
  const r6 = await tools.call('run_powershell', { command: "& './输出/统计.ps1'" })
  assert.ok(r6.includes('成功：是'))
  assert.ok(r6.includes('合计=55'))

  await assert.rejects(() => tools.call('run_powershell', { command: 'x'.repeat(10001) }), /命令过长/)
  const r7 = await tools.call('run_powershell', { command: '   ' })
  assert.ok(r7.includes('缺少 command'))

  const longOut = await tools.call('run_powershell', { command: '1..2500 | ForEach-Object { Write-Output "行$_ 填充填充填充填充填充" }; Write-Output "TAIL_SUMMARY_MARKER 汇总在末尾"' })
  assert.ok(longOut.includes('中段省略') && longOut.includes('TAIL_SUMMARY_MARKER 汇总在末尾'), '超长输出保留尾部测试汇总不被截断')
  assert.ok(!longOut.includes('行1200 填充填充填充填充填充'), '超长输出普通中段被省略')

  const midFailOut = await tools.call('run_powershell', { command: '1..2500 | ForEach-Object { if ($_ -eq 1250) { Write-Output "not ok 777 - MIDDLE_FAIL_CASE_A"; Write-Output "AssertionError: 中间断言失败 8888" } else { Write-Output "ok 普通行$_ 填充填充填充填充" } }; Write-Output "FINAL_PASS_FAIL_COUNTS pass=2498 fail=1"' })
  assert.ok(midFailOut.includes('FINAL_PASS_FAIL_COUNTS pass=2498 fail=1'), '末尾总数汇总保留')
  assert.ok(midFailOut.includes('MIDDLE_FAIL_CASE_A') && midFailOut.includes('AssertionError: 中间断言失败 8888'), '落在省略中段里的失败用例名与报错行被自动捞出来')
  assert.ok(!midFailOut.includes('普通行1250') && !midFailOut.includes('普通行2000'), '中段普通通过日志仍被省略')
  assert.ok(midFailOut.length < 13000, `截断后摘要总长仍受控：${midFailOut.length}`)

  const logMatch = midFailOut.match(/完整未截断原文已全量保存到日志文件：([^\n（]+)（/)
  assert.ok(logMatch, '超长输出在结果末尾给出完整日志文件相对路径')
  const relLog = logMatch[1].trim()
  const midRead = await tools.call('read_file', { path: relLog, offset: 1245, limit: 12 })
  assert.ok(midRead.includes('普通行1249') && midRead.includes('普通行1252') && midRead.includes('MIDDLE_FAIL_CASE_A') && midRead.includes('AssertionError: 中间断言失败 8888'), `完整日志可被 read_file 直接按行段读取，中间一字未丢：${midRead.slice(0, 300)}`)

  const r1Small = await tools.call('run_powershell', { command: 'Write-Output "short-out-no-file"' })
  assert.ok(!r1Small.includes('完整未截断原文已全量保存'), '未超长输出不保留临时日志文件')
})

test.after(() => {
  rmSync(ws, { recursive: true, force: true })
})
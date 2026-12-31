import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'

const tmp = mkdtempSync(join(tmpdir(), 'ty-audit-v8-'))
const guardDir = join(tmp, 'guard')
const dataDir = join(guardDir, 'data')
const wsDir = join(tmp, 'ws')
const outsideDir = join(tmp, 'outside')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
mkdirSync(outsideDir, { recursive: true })
writeFileSync(join(wsDir, 'a.txt'), 'a')

const { createFileTools, automationHardBlockReason, isDangerousCommand } = await import('../runtime/tools.mjs')
const { ROOT: APP_ROOT } = await import('../runtime/paths.mjs')
const { isSelfAssetPath, isRuntimeStatePath, SELF_ASSET_ROOT_LITERAL_RE } = await import('../runtime/self-assets.mjs')
const { fetchPageDetails, isPrivateIp } = await import('../runtime/websearch.mjs')
const { decodeTextBytes } = await import('../runtime/text-decode.mjs')

let shortRoot = ''
try {
  const raw = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${APP_ROOT}") do @echo %~sI`], { windowsHide: true, windowsVerbatimArguments: true })
  shortRoot = decodeTextBytes(raw).trim()
} catch { shortRoot = '' }
const hasShortRoot = Boolean(shortRoot) && shortRoot.toLowerCase() !== APP_ROOT.toLowerCase()

function fakeResponse(status, headers, body = '') {
  const res = Readable.from(body ? [Buffer.from(body)] : [])
  res.statusCode = status
  res.headers = headers
  return res
}

after(() => {
  try { rmSync(join(tmp, 'ws-link'), { recursive: true, force: true }) } catch { /* 忽略 */ }
  rmSync(tmp, { recursive: true, force: true })
})

test('自动化硬底线：变量/拼接/8.3 短名与新增动词的目标全部拦截，工作区内正常操作放行', () => {
  const toolsPath = join(APP_ROOT, 'runtime', 'tools.mjs')
  const blocked = [
    `$p='${toolsPath}'; Set-Content -Path $p 'x'`,
    `$p='${toolsPath}'; copy x $p`,
    `Set-Content (Join-Path '${APP_ROOT}' 'runtime\\tools.mjs') 'x'`,
    `Set-Content ('D:\\全领域' + '智能助手\\runtime\\tools.mjs') 'x'`,
    `Set-Content "$env:TY_AUDIT_V8_UNKNOWN_VAR\\x.txt" 'x'`,
    `copy '${join(wsDir, 'a.txt')}' '${toolsPath}'`,
    `move '${join(wsDir, 'a.txt')}' '${toolsPath}'`,
    `xcopy '${join(wsDir, 'a.txt')}' '${toolsPath}'`,
    `iwr https://example.com/a -OutFile '${toolsPath}'`,
    `Invoke-WebRequest https://example.com/a -OutFile '${toolsPath}'`,
    `curl.exe -o '${toolsPath}' https://example.com/a`,
    `wget -O '${toolsPath}' https://example.com/a`,
    `Expand-Archive '${join(wsDir, 'a.zip')}' -DestinationPath '${join(APP_ROOT, 'runtime')}'`,
    `tar -xf '${join(wsDir, 'a.tar')}' -C '${join(APP_ROOT, 'runtime')}'`,
    `Start-Process -FilePath '${toolsPath}'`,
    `Set-Content -Path '${join(APP_ROOT, 'test', 'x.test.mjs')}' 'x'`,
    `Set-Content -Path '${join(APP_ROOT, 'test-lib', 'x.mjs')}' 'x'`,
  ]
  for (const cmd of blocked) assert.ok(automationHardBlockReason(cmd, wsDir), `应硬拦截：${cmd}`)

  const allowed = [
    `Set-Content '${join(wsDir, 'out.txt')}' 'x'`,
    `copy '${join(wsDir, 'a.txt')}' '${join(wsDir, 'b.txt')}'`,
    `Expand-Archive '${join(wsDir, 'a.zip')}' -DestinationPath '${join(wsDir, 'out')}'`,
    `tar -xf '${join(wsDir, 'a.tar')}' -C '${join(wsDir, 'out')}'`,
    `curl.exe -o '${join(wsDir, 'down.bin')}' https://example.com/a`,
    `Set-Content "$env:TEMP\\note.txt" 'x'`,
  ]
  for (const cmd of allowed) assert.equal(automationHardBlockReason(cmd, wsDir), '', `不应误伤：${cmd}`)

  if (hasShortRoot) {
    assert.ok(automationHardBlockReason(`Set-Content '${shortRoot}\\runtime\\tools.mjs' 'x'`, wsDir), '8.3 短名应展开后拦截')
    assert.ok(automationHardBlockReason(`Set-Content '${shortRoot}\\data\\config.json' 'x'`, wsDir))
  }
})

test('普通模式高风险命令：变量/拼接/下载/Start-Process 均需确认，真实路径复核自身资产', () => {
  const risky = [
    `Set-Content $env:TEMP\\x.txt 'x'`,
    `Set-Content (Join-Path '${wsDir}' 'x.txt') 'x'`,
    `iwr https://example.com/a -OutFile '${join(wsDir, 'a.bin')}'`,
    `Start-Process notepad.exe`,
    `Set-Content '${join(APP_ROOT, 'runtime', 'tools.mjs')}' 'x'`,
    `copy '${join(wsDir, 'a.txt')}' '${join(APP_ROOT, 'runtime', 'tools.mjs')}'`,
  ]
  for (const cmd of risky) assert.equal(isDangerousCommand(cmd, wsDir), true, `应判定高风险：${cmd}`)
  assert.equal(isDangerousCommand("Set-Content .\\a.txt 'x'", wsDir), false)
  assert.equal(isDangerousCommand('Copy-Item .\\a.txt .\\b.txt', wsDir), false)
  if (hasShortRoot) assert.equal(isDangerousCommand(`Set-Content '${shortRoot}\\runtime\\tools.mjs' 'x'`, wsDir), true)
})

test('自动化电脑操控：拒绝解释器/脚本宿主、脚本扩展名、换行注入与键盘输入', async () => {
  const auto = createFileTools(wsDir, { automation: true })
  const blockedApps = [
    { action: 'app', target: 'powershell.exe', args: ['-NoProfile', '-Command', 'exit 0'] },
    { action: 'app', target: 'cmd.exe', args: ['/c', 'exit 0'] },
    { action: 'app', target: 'pwsh.exe', args: ['-c', 'exit 0'] },
    { action: 'app', target: 'C:\\Windows\\System32\\cmd.exe', args: ['/c', 'exit 0'] },
    { action: 'app', target: 'wscript.exe', args: ['//B', join(wsDir, 'missing.vbs')] },
    { action: 'app', target: 'cscript.exe', args: ['//B', join(wsDir, 'missing.js')] },
    { action: 'app', target: 'mshta.exe', args: [join(wsDir, 'missing.hta')] },
    { action: 'app', target: 'rundll32.exe', args: ['x.dll,Entry'] },
    { action: 'app', target: 'regsvr32.exe', args: ['/s', 'x.dll'] },
    { action: 'app', target: process.execPath, args: ['-e', 'process.exit(0)'] },
    { action: 'app', target: join(wsDir, 'missing-evil.ps1') },
    { action: 'app', target: join(wsDir, 'missing-evil.vbs') },
    { action: 'app', target: join(wsDir, 'missing-evil.mjs') },
    { action: 'app', target: join(wsDir, 'missing-evil.lnk') },
    { action: 'app', target: 'ty-audit-missing.exe', args: ['x\n/y'] },
    { action: 'app', target: 'ty-audit-missing.exe\n/Ignore', args: ['x'] },
  ]
  for (const args of blockedApps) {
    const r = await auto.call('computer', args)
    assert.ok(String(r).includes('硬底线保护'), `${JSON.stringify(args)} => ${r}`)
  }
  const typeRes = await auto.call('computer', { action: 'type', text: 'Write-Output ok' })
  assert.ok(typeRes.includes('硬底线保护'), typeRes)
  const keyRes = await auto.call('computer', { action: 'key', keys: 'Enter' })
  assert.ok(keyRes.includes('硬底线保护'), keyRes)
})

test('自动化禁止 run_tests/fix_bug 与改写 test/test-lib；普通模式修改测试仍走确认流程', async () => {
  let runnerCalls = 0
  const auto = createFileTools(wsDir, {
    automation: true,
    testRunner: async () => { runnerCalls += 1; return { ok: true, exitCode: 0, output: 'ℹ tests 1' } },
  })
  const runTests = await auto.call('tool_manager', { action: 'run_tests' })
  assert.ok(runTests.includes('硬底线保护'), runTests)
  const fixBug = await auto.call('tool_manager', { action: 'fix_bug', id: 'bug-missing', rootCause: 'x', summary: 'y' })
  assert.ok(fixBug.includes('硬底线保护'), fixBug)
  assert.equal(runnerCalls, 0, '自动化模式不得执行内置测试或自我修复')

  const testDir = join(APP_ROOT, 'test')
  const testLibDir = join(APP_ROOT, 'test-lib')
  for (const dir of [testDir, testLibDir]) {
    const w = await auto.call('write_file', { path: dir, content: 'x' })
    assert.ok(w.includes('硬底线保护'), w)
  }
  for (const missing of [join(testDir, '__audit_v8_probe_missing__.test.mjs'), join(testLibDir, '__audit_v8_probe_missing__.mjs')]) {
    const d = await auto.call('delete_file', { path: missing })
    assert.ok(d.includes('硬底线保护'), d)
    assert.ok(!existsSync(missing))
  }

  const prompts = []
  const normal = createFileTools(wsDir, {
    requestPermission: async (info) => { prompts.push(info); return false },
  })
  const probe = join(testDir, '__audit_v8_probe_missing__.test.mjs')
  const normalWrite = await normal.call('write_file', { path: probe, content: 'x' })
  assert.ok(normalWrite.includes('权限不足'), normalWrite)
  assert.ok(prompts.some((p) => p.tool === 'write_file'), '普通模式修改测试目录应走确认流程而非硬拒绝')
  assert.ok(!existsSync(probe))
})

test('delete_file 拒绝删除 ROOT、DATA_DIR 及其祖先目录，并拒绝通过链接访问工作区根', async () => {
  assert.equal(isSelfAssetPath(APP_ROOT), true, 'ROOT 目录自身必须受保护')
  assert.equal(isRuntimeStatePath(dataDir), true, 'DATA_DIR 目录自身必须受保护')

  const throwing = createFileTools(wsDir, {
    explicitPermanentDelete: true,
    requestPermission: async () => { throw new Error('根目录/祖先目录不应进入权限弹窗') },
  })
  const rootRes = await throwing.call('delete_file', { path: APP_ROOT, permanent: true })
  assert.ok(rootRes.includes('拒绝'), rootRes)
  assert.ok(existsSync(APP_ROOT))

  const guardRes = await throwing.call('delete_file', { path: guardDir, permanent: true })
  assert.ok(guardRes.includes('拒绝'), guardRes)
  assert.ok(existsSync(guardDir))
  assert.ok(existsSync(dataDir))

  const auto = createFileTools(wsDir, { automation: true })
  const dataRes = await auto.call('delete_file', { path: dataDir })
  assert.ok(dataRes.includes('拒绝'), dataRes)
  assert.ok(existsSync(dataDir))

  const realWs = join(tmp, 'ws-real')
  const linkWs = join(tmp, 'ws-link')
  mkdirSync(realWs, { recursive: true })
  symlinkSync(realWs, linkWs, 'junction')
  const linkTools = createFileTools(linkWs, { full: true, explicitPermanentDelete: true })
  const wsRes = await linkTools.call('delete_file', { path: realWs, permanent: true })
  assert.ok(wsRes.includes('拒绝'), wsRes)
  assert.ok(existsSync(realWs), '通过 junction 也不能删除工作区真实根目录')
})

test('自身资产路径判定：大小写归一化、目录自身受保护、前缀边界不误伤相邻目录', () => {
  assert.equal(isSelfAssetPath(APP_ROOT), true)
  assert.equal(isSelfAssetPath(join(APP_ROOT, 'RUNTIME', 'tools.mjs')), true)
  assert.equal(isSelfAssetPath(join(APP_ROOT, 'test', 'x.test.mjs')), true)
  assert.equal(isSelfAssetPath(join(APP_ROOT, 'test-lib', 'x.mjs')), true)
  assert.equal(isRuntimeStatePath(dataDir), true)

  assert.equal(SELF_ASSET_ROOT_LITERAL_RE.test(APP_ROOT), true)
  assert.equal(SELF_ASSET_ROOT_LITERAL_RE.test(`${APP_ROOT}备份`), false)
  assert.equal(automationHardBlockReason(`Set-Content '${APP_ROOT}备份\\x.txt' 'x'`, wsDir), '')
  assert.equal(automationHardBlockReason(`Set-Content '${dataDir}备份\\x.txt' 'x'`, wsDir), '')
})

test('read_file：UTF-16LE/BE BOM 与 UTF-8 BOM 文本可读，无 BOM 的二进制拒绝', async () => {
  const tools = createFileTools(wsDir, { full: true })
  const lePath = join(wsDir, 'utf16le.txt')
  writeFileSync(lePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好\n第二行', 'utf16le')]))
  const beBody = Buffer.from('你好\nBE行', 'utf16le')
  const beSwapped = Buffer.alloc(beBody.length)
  for (let i = 0; i + 1 < beBody.length; i += 2) { beSwapped[i] = beBody[i + 1]; beSwapped[i + 1] = beBody[i] }
  const bePath = join(wsDir, 'utf16be.txt')
  writeFileSync(bePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beSwapped]))
  const u8Path = join(wsDir, 'utf8bom.txt')
  writeFileSync(u8Path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOM文本', 'utf8')]))
  const binPath = join(wsDir, 'binary.dat')
  writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]))

  const le = await tools.call('read_file', { path: lePath })
  assert.ok(le.includes('你好') && le.includes('第二行'), le)
  const be = await tools.call('read_file', { path: bePath })
  assert.ok(be.includes('你好') && be.includes('BE行'), be)
  const u8 = await tools.call('read_file', { path: u8Path })
  assert.ok(u8.includes('BOM文本'), u8)
  const bin = await tools.call('read_file', { path: binPath })
  assert.ok(bin.includes('二进制'), bin)
})

test('web_fetch SSRF：IPv4 映射、IPv6 私网/组播/内嵌 IPv4 全部判定为内网', async () => {
  const privateIps = [
    '::ffff:7f00:1', '[::ffff:7f00:1]', '::ffff:127.0.0.1', '::ffff:0:7f00:1',
    'fec0::1', 'ff02::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::1', '::',
    '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '127.0.0.1', '10.0.0.1', '169.254.1.1',
  ]
  for (const ip of privateIps) assert.equal(isPrivateIp(ip), true, `应判定内网：${ip}`)
  for (const ip of ['::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '2606:4700:4700::1111', '2001:4860:4860::8888', '8.8.8.8']) {
    assert.equal(isPrivateIp(ip), false, `应判定公网：${ip}`)
  }
  for (const url of ['http://[::ffff:7f00:1]/', 'http://[fec0::1]/', 'http://[ff02::1]/', 'http://[::ffff:127.0.0.1]/']) {
    const r = await fetchPageDetails(url)
    assert.equal(r.kind, 'error', url)
    assert.ok(r.message.includes('内网') || r.message.includes('本机'), r.message)
  }
})

test('web_fetch SSRF：DNS 校验后绑定已校验地址，重定向逐跳重新校验', async () => {
  const publicAddr = { address: '93.184.216.34', family: 4 }
  let dnsCalls = 0
  const lookup = async (host) => {
    dnsCalls += 1
    if (host === 'private.test') return [{ address: '127.0.0.1', family: 4 }]
    return [publicAddr]
  }
  let requestCalls = 0
  let boundAddresses = []
  const request = async (u, { lookup: boundLookup }) => {
    requestCalls += 1
    const host = u.hostname.replace(/^\[|\]$/g, '')
    boundAddresses = await new Promise((resolve, reject) => {
      boundLookup(host, { all: true }, (e, addrs) => (e ? reject(e) : resolve(addrs)))
    })
    if (u.pathname === '/redirect') return fakeResponse(302, { location: 'http://private.test/secret' }, '')
    return fakeResponse(200, { 'content-type': 'text/html; charset=utf-8' }, '<html><head><title>绑定</title></head><body>绑定成功</body></html>')
  }

  requestCalls = 0
  const blocked = await fetchPageDetails('http://private.test/x', { lookup, request })
  assert.equal(blocked.kind, 'error')
  assert.ok(blocked.message.includes('内网'), blocked.message)
  assert.equal(requestCalls, 0, '解析到私网时不得发起连接')

  dnsCalls = 0
  const ok = await fetchPageDetails('http://public.test/page', { lookup, request })
  assert.equal(ok.kind, 'ok', ok.message)
  assert.ok(ok.message.includes('绑定成功'))
  assert.deepEqual(boundAddresses.map((a) => a.address), ['93.184.216.34'], '连接必须使用已校验地址')
  assert.equal(dnsCalls, 1, '连接阶段不得重新解析 DNS')

  requestCalls = 0
  dnsCalls = 0
  const redirected = await fetchPageDetails('http://redirect.test/redirect', { lookup, request })
  assert.equal(redirected.kind, 'error')
  assert.ok(redirected.message.includes('内网'), redirected.message)
  assert.equal(requestCalls, 1, '重定向目标未通过校验时不得发起第二跳')
  assert.equal(dnsCalls, 2, '每一跳都应重新校验 DNS')
})

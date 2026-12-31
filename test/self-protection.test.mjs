import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const {
  sealBaseline, verifyBaseline, restoreFromBackup, runStartupIntegrity, lockProtection, unlockProtection,
  protectionStatus, defaultProtectDir,
} = await import('../runtime/integrity.mjs')

function makeRoot(t) {
  const base = mkdtempSync(join(tmpdir(), 'ty-protect-'))
  const root = join(base, 'app')
  const protectDir = join(base, 'protect')
  mkdirSync(join(root, 'runtime'), { recursive: true })
  mkdirSync(join(root, 'web'), { recursive: true })
  mkdirSync(join(root, 'data'), { recursive: true })
  mkdirSync(join(root, 'desktop', 'resources', 'app'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }))
  writeFileSync(join(root, 'server.mjs'), '// server\n')
  writeFileSync(join(root, 'start.ps1'), '# start\n')
  writeFileSync(join(root, 'README.md'), '# demo\n')
  writeFileSync(join(root, 'runtime', 'a.mjs'), 'export const a = 1\n')
  writeFileSync(join(root, 'web', 'index.html'), '<html>ok</html>\n')
  writeFileSync(join(root, 'data', 'config.json'), '{"port":8790}\n')
  writeFileSync(join(root, 'desktop', 'resources', 'app', 'main.mjs'), '// shell\n')
  t.after(() => {
    try { unlockProtection(root, { protectDir, silent: true }) } catch {}
    try { rmSync(base, { recursive: true, force: true }) } catch {}
  })
  return { root, protectDir }
}

test('程序文件基线校验：改写、缺失、新增均能识别并自动回滚，用户数据不受影响', async (t) => {
  const { root, protectDir } = makeRoot(t)
  assert.notEqual(resolve(defaultProtectDir(root)).toLowerCase(), resolve(root).toLowerCase())
  assert.ok(!resolve(defaultProtectDir(root)).toLowerCase().startsWith(resolve(root).toLowerCase() + '\\'), '默认备份目录不得位于工程目录内')

  const sealed = sealBaseline({ root, protectDir })
  assert.equal(sealed.ok, true)
  assert.ok(sealed.fileCount >= 6, `应保护入口与代码目录：${sealed.fileCount}`)
  const manifest = JSON.parse(readFileSync(join(protectDir, 'manifest.json'), 'utf8'))
  assert.ok(manifest.files['runtime/a.mjs'])
  assert.ok(manifest.files['web/index.html'])
  assert.ok(manifest.files['README.md'], 'README 等根目录文件也要纳入基线')
  assert.equal(manifest.files['data/config.json'], undefined, 'data 用户数据不应纳入程序基线')
  assert.equal(verifyBaseline({ root, protectDir }).ok, true)

  writeFileSync(join(root, 'runtime', 'a.mjs'), 'export const a = 666\n')
  rmSync(join(root, 'web', 'index.html'))
  writeFileSync(join(root, 'runtime', 'evil.ps1'), 'Remove-Item -Recurse -Force C:\\\n')
  writeFileSync(join(root, 'data', 'config.json'), '{"port":9000}\n')

  const bad = verifyBaseline({ root, protectDir })
  assert.equal(bad.ok, false)
  const reasons = Object.fromEntries(bad.mismatches.map((m) => [m.path, m.reason]))
  assert.equal(reasons['runtime/a.mjs'], 'modified')
  assert.equal(reasons['web/index.html'], 'missing')
  assert.equal(reasons['runtime/evil.ps1'], 'added')

  const restored = restoreFromBackup({ root, protectDir })
  assert.equal(restored.ok, true, restored.error)
  assert.ok(restored.restored.includes('runtime/a.mjs'))
  assert.ok(restored.restored.includes('web/index.html'))
  assert.ok(restored.removed.includes('runtime/evil.ps1'))
  assert.equal(readFileSync(join(root, 'runtime', 'a.mjs'), 'utf8'), 'export const a = 1\n')
  assert.equal(readFileSync(join(root, 'web', 'index.html'), 'utf8'), '<html>ok</html>\n')
  assert.equal(existsSync(join(root, 'runtime', 'evil.ps1')), false)
  assert.equal(readFileSync(join(root, 'data', 'config.json'), 'utf8'), '{"port":9000}\n', '回滚不得改用户数据')
  assert.equal(verifyBaseline({ root, protectDir }).ok, true)
})

test('备份文件损坏时拒绝回滚并返回明确错误，不留下半套修改', async (t) => {
  const { root, protectDir } = makeRoot(t)
  assert.equal(sealBaseline({ root, protectDir }).ok, true)
  writeFileSync(join(root, 'runtime', 'a.mjs'), 'tampered\n')
  writeFileSync(join(protectDir, 'backup', 'runtime', 'a.mjs'), 'corrupt backup\n')
  const r = restoreFromBackup({ root, protectDir })
  assert.equal(r.ok, false)
  assert.match(r.error, /备份校验失败/)
  assert.equal(readFileSync(join(root, 'runtime', 'a.mjs'), 'utf8'), 'tampered\n')
})

test('启动校验自动回滚并加只读锁；data 仍可写，解锁后程序文件恢复可写', { skip: process.platform !== 'win32' }, async (t) => {
  const { root, protectDir } = makeRoot(t)
  assert.equal(sealBaseline({ root, protectDir }).ok, true)
  writeFileSync(join(root, 'web', 'index.html'), 'hacked\n')
  const r = runStartupIntegrity({ root, protectDir })
  assert.equal(r.ok, true, r.error)
  assert.equal(r.repaired, true)
  assert.equal(r.locked, true)
  assert.deepEqual(r.restored, ['web/index.html'])
  assert.equal(readFileSync(join(root, 'web', 'index.html'), 'utf8'), '<html>ok</html>\n')
  assert.equal(protectionStatus({ root, protectDir }).locked, true)

  assert.throws(() => writeFileSync(join(root, 'runtime', 'a.mjs'), 'again\n'), /denied|拒绝|EPERM|EACCES/i)
  assert.throws(() => writeFileSync(join(root, 'evil-root.js'), 'x\n'), /denied|拒绝|EPERM|EACCES/i, '安装根目录不能新增文件')
  assert.throws(() => rmSync(join(root, 'server.mjs')), /denied|拒绝|EPERM|EACCES|busy/i, '安装根目录文件不能删除')
  assert.throws(() => writeFileSync(join(protectDir, 'manifest.json'), '{}'), /denied|拒绝|EPERM|EACCES/i, '保护清单不能改写')
  assert.throws(() => writeFileSync(join(protectDir, 'backup', 'runtime', 'a.mjs'), 'x\n'), /denied|拒绝|EPERM|EACCES/i, '保护备份不能改写')
  assert.doesNotThrow(() => writeFileSync(join(root, 'data', 'config.json'), '{"port":9001}\n'), '数据目录不应被只读锁影响')

  const lock = lockProtection(root, { protectDir })
  assert.equal(lock.ok, true)
  const unlock = unlockProtection(root, { protectDir })
  assert.equal(unlock.ok, true)
  assert.doesNotThrow(() => writeFileSync(join(root, 'runtime', 'a.mjs'), 'export const a = 2\n'))
  assert.doesNotThrow(() => writeFileSync(join(protectDir, 'manifest.json'), readFileSync(join(protectDir, 'manifest.json'), 'utf8')), '解锁后保护目录恢复可写')
})

test('CLI 状态输出与退出码可用于启动脚本与排障', async (t) => {
  const { root, protectDir } = makeRoot(t)
  const entry = join(APP_ROOT, 'runtime', 'integrity.mjs')
  let r = spawnSync(process.execPath, [entry, 'seal', '--root', root, '--protect-dir', protectDir, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).ok, true)
  r = spawnSync(process.execPath, [entry, 'status', '--root', root, '--protect-dir', protectDir, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).ok, true)
  writeFileSync(join(root, 'server.mjs'), '// hacked\n')
  r = spawnSync(process.execPath, [entry, 'status', '--root', root, '--protect-dir', protectDir, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.equal(JSON.parse(r.stdout).mismatches[0].path, 'server.mjs')
})

test('启动脚本、桌面壳、服务端、安装脚本与设置界面均已接入自我保护', () => {
  const read = (rel) => readFileSync(join(APP_ROOT, rel), 'utf8')
  const start = read('start.ps1')
  assert.match(start, /runtime\\integrity\.mjs/)
  assert.match(start, /startup --root \$root/)
  const shell = read('shell/main.mjs')
  assert.match(shell, /INTEGRITY_ENTRY/)
  assert.match(shell, /'startup', '--root', APP_ROOT/)
  assert.equal(read('desktop/resources/app/main.mjs'), shell, '桌面壳运行副本必须与 shell/main.mjs 同步')
  const server = read('server.mjs')
  assert.match(server, /runStartupIntegrity\(\{ root: ROOT/)
  assert.match(server, /'\/api\/protection\/rollback'/)
  // setup.iss 只存在于源码仓库（安装包不收录 scripts\ 目录），安装目录里没有该文件：
  // 存在则照常断言，不存在则跳过安装脚本这几条，避免在安装目录跑测试时必然 ENOENT。
  if (existsSync(join(APP_ROOT, 'scripts/setup.iss'))) {
    const setup = read('scripts/setup.iss')
    assert.match(setup, /integrity\.mjs"" seal --root ""\{app\}""/)
    assert.match(setup, /integrity\.mjs"" lock --root ""\{app\}""/, '安装完成后必须立即启用只读锁')
    assert.match(setup, /procedure UnlockAppDir\(\)/)
    assert.match(setup, /if CurStep = ssInstall then UnlockAppDir\(\)/)
    assert.match(setup, /\/remove:d \*S-1-1-0 \/T \/C \/Q/)
    assert.match(setup, /UnlockOneAppPath\('\.'\)/)
    assert.match(setup, /Exec\(NodeExe, '"' \+ IntegrityEntry \+ '" unlock --root "'/)
    assert.match(setup, /\[InstallDelete\][\s\S]*?Name: "\{app\}\\builtin\\domains\\\*"/)
  }
  const html = read('web/index.html')
  assert.match(html, /id="protectionTip"/)
  assert.match(html, /id="protectionRollbackBtn"/)
  const app = read('web/app.js')
  assert.match(app, /refreshProtectionStatus\(\)/)
  assert.match(app, /\/api\/protection\/rollback/)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSleepGuard } from '../runtime/power.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

test('阻止系统休眠：有任务时启动常驻子进程，多任务共用，空闲/关闭时结束', () => {
  const spawned = []
  const makeProc = () => ({
    exitCode: null,
    killed: false,
    on() {},
    kill() { this.killed = true; this.exitCode = 0 },
  })
  const guard = createSleepGuard({
    platform: 'win32',
    resolvePwshImpl: () => ({ path: 'pwsh.exe' }),
    spawnImpl: (cmd, args, opts) => {
      const proc = makeProc()
      spawned.push({ cmd, args, opts, proc })
      return proc
    },
  })

  guard.sync(0)
  assert.equal(guard.active, false)
  assert.equal(spawned.length, 0, '空闲时不启动子进程')

  guard.sync(1)
  assert.equal(guard.active, true)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].cmd, 'pwsh.exe')
  const script = spawned[0].args.join(' ')
  assert.ok(script.includes('SetThreadExecutionState(0x80000001)'), '应申请 ES_CONTINUOUS | ES_SYSTEM_REQUIRED')
  assert.equal(spawned[0].opts.windowsHide, true)

  guard.sync(2)
  assert.equal(spawned.length, 1, '多会话并行只保留一个阻止休眠进程')

  guard.sync(0)
  assert.equal(guard.active, false)
  assert.equal(spawned[0].proc.killed, true, '任务结束应结束子进程')
})

test('真实启动阻止休眠子进程：脚本在随包 pwsh 下保持常驻，停止后退出', { skip: process.platform !== 'win32' }, async () => {
  const guard = createSleepGuard()
  guard.start()
  await new Promise((r) => setTimeout(r, 900))
  const pid = guard.pid
  assert.ok(pid > 0, '随包 pwsh 应成功启动并常驻调用 SetThreadExecutionState')
  guard.stop()
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(guard.pid, null)
  assert.equal(guard.active, false)
})

test('服务端接入休眠守卫与健康状态，桌面壳关闭窗口弹窗确认', () => {
  const server = readFileSync(join(root, 'server.mjs'), 'utf8')
  assert.ok(server.includes('createSleepGuard'))
  assert.ok(server.includes('syncSleep()'))
  assert.ok(server.includes('sleepGuard.sync(closed ? 0 : activeRuns.size)'))
  assert.ok(server.includes('sleepBlocked: sleepGuard.active'))

  const shell = readFileSync(join(root, 'shell', 'main.mjs'), 'utf8')
  assert.ok(shell.includes("win.on('close', (event) =>"))
  assert.ok(shell.includes('event.preventDefault()'))
  assert.ok(shell.includes('继续运行'))
  assert.ok(shell.includes('退出助手'))
  assert.ok(shell.includes('app.quit()'))
})
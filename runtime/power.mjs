/**
 * 助手运行期间阻止 Windows 系统休眠。
 * 用随包 pwsh 常驻一个子进程调用 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)；
 * 空闲时结束子进程，系统休眠策略立即恢复。子进程异常退出且仍有任务时有限退避重启。
 */
import { spawn } from 'node:child_process'
import { resolvePwsh } from './terminal.mjs'

const KEEP_AWAKE_SCRIPT = [
  'Add-Type -TypeDefinition @\"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class TyPower {',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern uint SetThreadExecutionState(uint esFlags);',
  '  public static uint SetThreadExecutionState(int esFlags) { return SetThreadExecutionState(unchecked((uint)esFlags)); }',
  '}',
  '"@',
  '$__ty_prev = [TyPower]::SetThreadExecutionState(0x80000001)',
  'if ($__ty_prev -eq 0) {',
  "  [Console]::Error.WriteLine('SetThreadExecutionState 返回 0：阻止系统休眠失败')",
  '  exit 2',
  '}',
  'while ($true) {',
  '  if ($parentPid -gt 0 -and -not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }',
  '  Start-Sleep -Seconds 2',
  '}',
  '[TyPower]::SetThreadExecutionState(0) | Out-Null',
].join('\n')

export function createSleepGuard({
  spawnImpl = spawn,
  resolvePwshImpl = resolvePwsh,
  platform = process.platform,
  log = () => {},
  restartDelayMs = 1000,
  restartMaxDelayMs = 30000,
  maxRestarts = 5,
  stableMs = 30000,
  forceKillMs = 1500,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let child = null
  let busy = false
  let busyCount = 0
  let restartTimer = null
  let restartAttempts = 0
  let stableTimer = null
  let forceTimer = null
  let gaveUp = false

  const clearRestart = () => { if (restartTimer) { clearTimeoutImpl(restartTimer); restartTimer = null } }
  const clearStable = () => { if (stableTimer) { clearTimeoutImpl(stableTimer); stableTimer = null } }
  const clearForce = () => { if (forceTimer) { clearTimeoutImpl(forceTimer); forceTimer = null } }

  function scheduleRestart() {
    if (!busy || restartTimer) return
    if (gaveUp) return
    if (restartAttempts >= maxRestarts) {
      gaveUp = true
      log(`阻止系统休眠子进程多次异常退出，已放弃重启（${restartAttempts} 次尝试）`)
      return
    }
    const delay = Math.min(restartMaxDelayMs, restartDelayMs * (2 ** restartAttempts))
    restartAttempts += 1
    restartTimer = setTimeoutImpl(() => {
      restartTimer = null
      if (busy && !child) spawnChild()
    }, Math.max(0, delay))
    if (restartTimer && typeof restartTimer.unref === 'function') restartTimer.unref()
  }

  function handleGone(proc, message) {
    if (child !== proc) return
    child = null
    clearStable()
    if (message) log(message)
    if (busy) scheduleRestart()
  }

  function spawnChild() {
    if (!busy || child) return
    let proc = null
    try {
      const { path } = resolvePwshImpl()
      const command = `$parentPid = ${process.pid}\n${KEEP_AWAKE_SCRIPT}`
      proc = spawnImpl(path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      child = proc
      const errChunks = []
      proc.stderr?.setEncoding?.('utf8')
      proc.stderr?.on?.('data', (chunk) => {
        const text = String(chunk || '').trim()
        if (!text) return
        errChunks.push(text)
        if (errChunks.length > 20) errChunks.shift()
        log(`阻止系统休眠子进程：${text.slice(0, 500)}`)
      })
      proc.on?.('error', (err) => {
        handleGone(proc, `阻止系统休眠启动失败：${(err && err.message) || err}`)
      })
      proc.on?.('exit', (code, signal) => {
        if (child !== proc) return
        const details = errChunks.join('\n').trim()
        const tail = details ? `：${details.slice(-500)}` : ''
        handleGone(proc, `阻止系统休眠子进程异常退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${tail}`)
      })
      clearStable()
      stableTimer = setTimeoutImpl(() => {
        stableTimer = null
        if (child === proc) restartAttempts = 0
      }, Math.max(0, stableMs))
      if (stableTimer && typeof stableTimer.unref === 'function') stableTimer.unref()
    } catch (err) {
      child = null
      log(`阻止系统休眠启动失败：${(err && err.message) || err}`)
      if (busy) scheduleRestart()
    }
  }

  function ensure() {
    if (!busy || child || restartTimer || gaveUp) return
    if (platform !== 'win32') return
    spawnChild()
  }

  function start() {
    busy = true
    busyCount = Math.max(busyCount, 1)
    gaveUp = false
    restartAttempts = 0
    clearRestart()
    if (platform !== 'win32' || child) return
    spawnChild()
  }

  function stop() {
    busy = false
    busyCount = 0
    gaveUp = false
    clearRestart()
    clearStable()
    const proc = child
    child = null
    if (!proc) return
    try { proc.kill() } catch { /* 忽略 */ }
    if (proc.exitCode === null) {
      clearForce()
      forceTimer = setTimeoutImpl(() => {
        forceTimer = null
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        } catch { /* 忽略 */ }
      }, Math.max(0, forceKillMs))
      if (forceTimer && typeof forceTimer.unref === 'function') forceTimer.unref()
    }
  }

  const sync = (value) => {
    const count = Number(value)
    busyCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
    busy = busyCount > 0
    if (busy) ensure()
    else stop()
  }

  return {
    start,
    stop,
    sync,
    get active() { return Boolean(child && child.exitCode === null) },
    get busy() { return busy },
    get pid() { return child && child.exitCode === null ? child.pid : null },
  }
}

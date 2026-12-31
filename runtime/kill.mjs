/**
 * 终止子进程树并等待 taskkill 真正退出后再返回，避免上层立即清理临时目录或释放锁时撞上未退出的子进程。
 * 根进程对象已退出时不再按旧 PID 调用 taskkill，避免 PID 复用误杀无关进程；根消失后无法再枚举其后代属于平台限制。
 */
import { spawn } from 'node:child_process'

export function killTree(target, { timeoutMs = 1500, spawnImpl = spawn, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const child = target && typeof target === 'object' ? target : null
    const pid = child ? child.pid : Number(target)
    if (!pid) return resolve()
    if (child && (child.exitCode !== null || child.signalCode !== null)) return resolve()
    let done = false
    let killer = null
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const childAlive = () => Boolean(child && child.exitCode === null && child.signalCode === null)
    const killChild = () => {
      if (!childAlive()) return
      try { child.kill('SIGKILL') } catch { /* 忽略 */ }
    }
    const timer = setTimeout(() => {
      try { if (killer && typeof killer.kill === 'function') killer.kill() } catch { /* 忽略 */ }
      killChild()
      finish()
    }, Math.max(200, Number(timeoutMs) || 1500))
    if (platform === 'win32') {
      let started = false
      try {
        killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        started = Boolean(killer)
      } catch { killer = null }
      if (started) {
        let settled = false
        killer.once?.('error', () => {
          if (settled) return
          settled = true
          killChild()
          finish()
        })
        killer.once?.('close', (code) => {
          if (settled) return
          settled = true
          if (code !== 0) killChild()
          setTimeout(finish, 40)
        })
        return
      }
    }
    killChild()
    if (child && childAlive() && typeof child.once === 'function') {
      child.once('close', finish)
      return
    }
    finish()
  })
}

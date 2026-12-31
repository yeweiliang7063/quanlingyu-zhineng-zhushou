/**
 * 电脑操控执行器：用随包 PowerShell 7.7.1（-STA）运行 runtime/computer.ps1，
 * 通过 stdin 传 JSON 请求、stdout 收一行 JSON 结果（截图预览为 JPEG data URL）。
 * 全局串行锁避免多个子助手同时抢占鼠标键盘；支持 abort 终止进程树。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { ROOT } from './paths.mjs'
import { resolvePwsh } from './terminal.mjs'
import { safeChildEnv } from './env.mjs'
import { killTree } from './kill.mjs'

const SCRIPT = join(ROOT, 'runtime', 'computer.ps1')
const TIMEOUT_MS = 45000
let queue = Promise.resolve()

function runOne(req, { timeoutMs, env, signal, secretEnvNames }) {
  return new Promise((res) => {
    if (signal?.aborted) { res({ ok: false, error: '已停止' }); return }
    const { path } = resolvePwsh()
    let child
    try {
      child = spawn(path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
        windowsHide: true,
        env: safeChildEnv(env || {}, secretEnvNames),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) {
      res({ ok: false, error: `无法启动 PowerShell：${e.message}` })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    const finish = (v) => { if (!settled) { settled = true; cleanup(); res(v) } }
    const terminate = (message) => {
      if (settled) return
      settled = true
      cleanup()
      killTree(child).finally(() => res({ ok: false, error: message }))
    }
    const onAbort = () => terminate('已停止')
    const timer = setTimeout(() => terminate('电脑操控执行超时（45 秒）'), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', (e) => finish({ ok: false, error: `无法启动 PowerShell：${e.message}` }))
    child.on('close', () => {
      const line = String(out || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === 'object') { finish(parsed); return }
      } catch { /* 落到错误分支 */ }
      const detail = String(err || out || '').trim().replace(/\s+/g, ' ').slice(0, 400)
      finish({ ok: false, error: '电脑操控脚本执行失败：' + (detail || '无输出') })
    })
    try { child.stdin.end(JSON.stringify(req)) } catch { /* 忽略 */ }
  })
}

export function runComputer(req, { timeoutMs = TIMEOUT_MS, env, signal, secretEnvNames } = {}) {
  const task = () => runOne(req, { timeoutMs, env, signal, secretEnvNames })
  const next = queue.then(task, task)
  queue = next.then(() => {}, () => {})
  return next
}

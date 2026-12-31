/**
 * 内置 PowerShell 7.7.1 终端：随包运行时 runtime/pwsh/pwsh.exe 优先，其次环境变量 TY_PWSH 与系统安装。
 * 每次执行一个独立 pwsh 进程：-EncodedCommand 传入脚本，末尾输出 cwd/成功标记供 cd 持久化与状态判断。
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync, mkdirSync, openSync, writeSync, closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { ROOT } from './paths.mjs'
import { safeChildEnv } from './env.mjs'
import { killTree } from './kill.mjs'

const IS_WIN = process.platform === 'win32'
const BUNDLED = resolve(ROOT, 'runtime', 'pwsh', IS_WIN ? 'pwsh.exe' : 'pwsh')
export const MAX_COMMAND_CHARS = 10000
const MARKER = '__TY_TERM_END__'
const PREFIX = "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; $OutputEncoding = [Console]::OutputEncoding; $ProgressPreference = 'SilentlyContinue'; try { $PSStyle.OutputRendering = 'PlainText' } catch {}"
const KILL_FINALIZE_MS = 5000

/** 定位 pwsh：环境变量 TY_PWSH → 随包内置 7.7.1 → 系统安装 → PATH。 */
export function resolvePwsh() {
  const envPath = String(process.env.TY_PWSH || '').trim()
  if (envPath && existsSync(envPath)) return { path: envPath, builtin: resolve(envPath) === BUNDLED }
  if (existsSync(BUNDLED)) return { path: BUNDLED, builtin: true }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const candidates = IS_WIN
    ? ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe')]
    : ['/usr/local/bin/pwsh', '/usr/bin/pwsh']
  for (const p of candidates) if (existsSync(p)) return { path: p, builtin: false }
  return { path: IS_WIN ? 'pwsh.exe' : 'pwsh', builtin: false }
}

let infoCache = null
/** 终端信息（版本探测缓存 60 秒）：{ available, version, path, builtin }。 */
export function terminalInfo() {
  if (infoCache && Date.now() - infoCache.at < 60000) return Promise.resolve(infoCache)
  return new Promise((done) => {
    const { path, builtin } = resolvePwsh()
    const finish = (available, version) => {
      infoCache = { at: Date.now(), available, version, path, builtin }
      done(infoCache)
    }
    let child
    try {
      child = spawn(path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      finish(false, '')
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } }, 5000)
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', () => { clearTimeout(timer); finish(false, '') })
    child.on('close', (code) => {
      clearTimeout(timer)
      const version = String(out || '').trim().split(/\r?\n/).pop() || ''
      finish(code === 0 && Boolean(version), version)
      if (code !== 0 && err && !version) infoCache = { ...infoCache, error: String(err).trim().slice(0, 200) }
    })
  })
}

/**
 * 执行一条 PowerShell 命令。
 * 超时/中止后会等待 killTree 收尾；即使子进程 close 事件或 killTree 极端挂起，最多再等 finalizeMs 就直接返回超时/中止结果。
 * @param {{ command: string, cwd?: string, timeoutSec?: number, signal?: AbortSignal, onData?: (text: string) => void, maxOutputChars?: number, env?: Record<string, string>, spawnImpl?: Function, killTreeImpl?: Function, finalizeMs?: number }} opts
 * @returns {Promise<{ ok: boolean, exitCode: number|null, cwd: string, ms: number, output: string, timedOut: boolean, aborted: boolean }>}
 */
export function execPwsh({ command, cwd, timeoutSec = 60, signal, onData, maxOutputChars = 200000, env, secretEnvNames, spawnImpl = spawn, killTreeImpl = killTree, finalizeMs = KILL_FINALIZE_MS, logFile = '' }) {
  return new Promise((done, reject) => {
    const cmd = String(command ?? '')
    if (!cmd.trim()) return reject(new Error('缺少要执行的命令'))
    if (cmd.length > MAX_COMMAND_CHARS) return reject(new Error(`命令过长（${cmd.length} 字符，上限 ${MAX_COMMAND_CHARS}）；长脚本请先 write_file 写成 .ps1 再执行`))
    const startCwd = resolve(String(cwd || '') || process.cwd())
    let workCwd = startCwd
    try {
      if (!statSync(workCwd).isDirectory()) throw new Error('not dir')
    } catch {
      return reject(new Error(`工作目录不存在：${startCwd}`))
    }
    const limitSec = Math.min(300, Math.max(1, Math.round(Number(timeoutSec) || 60)))
    const script = `${PREFIX}\n$__ty_ok = $true\ntry {\n${cmd}\n$__ty_ok = $?\n} catch {\n  [Console]::Error.WriteLine([string]$_.Exception.Message)\n  $__ty_ok = $false\n}\n$__ty_cwd = (Get-Location).Path\n[Console]::Out.WriteLine("")\n[Console]::Out.WriteLine("${MARKER}" + $__ty_cwd + "|" + $(if ($__ty_ok) { "ok" } else { "err" }))\nif (-not $__ty_ok) { exit 1 }\n`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const { path } = resolvePwsh()
    let logFd = null
    let logPath = ''
    const closeLog = () => {
      if (logFd !== null) { try { closeSync(logFd) } catch { /* 忽略关闭异常 */ } logFd = null }
    }
    if (logFile) {
      try { mkdirSync(dirname(logFile), { recursive: true }); logFd = openSync(logFile, 'w'); logPath = logFile } catch { logFd = null }
    }
    let child
    try {
      child = spawnImpl(path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        cwd: workCwd,
        env: safeChildEnv({ TERM: 'dumb', NO_COLOR: '1', ...(env || {}) }, secretEnvNames),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      closeLog()
      return reject(e)
    }
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let killStarted = false
    let killPromise = null
    let execTimer = null
    let finalizeTimer = null

    const emit = (text, stream) => {
      if (!text) return
      if (logFd !== null) { try { writeSync(logFd, text) } catch { /* 日志写入失败不影响命令执行 */ } }
      if (stream === 'err') { stderr += text; if (stderr.length > maxOutputChars) stderr = stderr.slice(-maxOutputChars) }
      else { stdout += text; if (stdout.length > maxOutputChars * 2) stdout = stdout.slice(-maxOutputChars * 2) }
      const visible = stream === 'err' ? text : text.replace(/\r?\n?__TY_TERM_END__[^\r\n]*\|(?:ok|err)\r?\n?/g, '')
      try { if (visible) onData?.(visible, stream) } catch { /* 忽略回调异常 */ }
    }
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on?.('data', (c) => emit(c, 'out'))
    child.stderr?.on?.('data', (c) => emit(c, 'err'))

    function cleanup() {
      if (execTimer) { clearTimeout(execTimer); execTimer = null }
      if (finalizeTimer) { clearTimeout(finalizeTimer); finalizeTimer = null }
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    function finishWith(code) {
      if (settled) return
      settled = true
      closeLog()
      cleanup()
      let cleanOut = stdout
      let finalCwd = workCwd
      let ok = false
      const m = cleanOut.match(/(?:^|\r?\n)__TY_TERM_END__([^\r\n]+)\|(ok|err)\s*$/)
      if (m) {
        cleanOut = cleanOut.slice(0, m.index).trimEnd()
        if (m[1] && existsSync(m[1])) finalCwd = m[1]
        ok = m[2] === 'ok' && (code === 0 || code === null)
      } else {
        cleanOut = cleanOut.trimEnd()
        ok = code === 0
      }
      const errText = stderr.trimEnd()
      let output = cleanOut
      if (errText) output = output ? `${output}\n${errText}` : errText
      if (aborted) output += '\n（已中止）'
      done({
        ok: !aborted && !timedOut && ok,
        exitCode: code,
        cwd: isAbsolute(finalCwd) ? finalCwd : startCwd,
        ms: Date.now() - startedAt,
        output,
        logFile: logPath,
        timedOut,
        aborted,
      })
    }

    function beginKill() {
      if (killStarted) return
      killStarted = true
      if (execTimer) { clearTimeout(execTimer); execTimer = null }
      try {
        killPromise = Promise.resolve(killTreeImpl(child)).catch(() => {})
      } catch {
        killPromise = Promise.resolve()
      }
      finalizeTimer = setTimeout(() => finishWith(null), Math.max(1, Number(finalizeMs) || KILL_FINALIZE_MS))
    }

    function onAbort() {
      if (settled) return
      aborted = true
      beginKill()
    }

    execTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      beginKill()
    }, limitSec * 1000 + 500)
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.on?.('error', (e) => {
      if (settled) return
      if (killStarted) { finishWith(null); return }
      settled = true
      closeLog()
      cleanup()
      reject(new Error(`无法启动 PowerShell（${path}）：${e.message}`))
    })
    child.on?.('close', (code) => {
      if (settled) return
      if (killStarted) {
        Promise.resolve(killPromise).catch(() => {}).then(() => finishWith(code))
      } else {
        finishWith(code)
      }
    })
  })
}

/**
 * 领域专属工具运行时：
 * 每个领域在 domain.json 的 tools 数组声明专属工具（name/description/parameters），
 * 实现代码位于该领域目录下的 tools/run.mjs，按 TY_TOOL_NAME 分发、从 TY_TOOL_ARGS 读取参数。
 * 工具通过随包 node 子进程隔离执行，仅继承非密钥环境变量并叠加 secretEnvNames 剔除名单。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeChildEnv } from './env.mjs'
import { killTree } from './kill.mjs'

const MAX_OUTPUT_CHARS = 24000
const MAX_BUFFER_CHARS = 4 * 1024 * 1024

/** 构建某领域专属工具的 OpenAI schema、名称列表与调用执行器。 */
export function buildDomainToolset(domain, { workspaceDir = '', tempDir = '', excludeNames = [] } = {}) {
  const runner = String(domain?.toolRunner || '')
  const list = Array.isArray(domain?.tools) ? domain.tools : []
  const excluded = new Set(excludeNames.map(String))
  const seen = new Set()
  const items = []
  const writeNames = new Set()
  if (runner && existsSync(runner)) {
    for (const t of list) {
      const name = String(t?.name || '').trim()
      if (!name || excluded.has(name) || seen.has(name)) continue
      seen.add(name)
      if (t.writes === true) writeNames.add(name)
      items.push({
        name,
        description: String(t.description || '').trim(),
        parameters: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
      })
    }
  }
  const schemas = items.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
  const names = items.map((t) => t.name)
  const byName = new Set(names)

  function call(name, args = {}, { signal, secretEnvNames = [], timeoutMs = 30000 } = {}) {
    return new Promise((resolveDone) => {
      if (!byName.has(name)) {
        resolveDone(`执行失败：未知领域专属工具 ${name}`)
        return
      }
      if (signal?.aborted) {
        resolveDone('执行失败：已按用户要求停止')
        return
      }
      const cwd = workspaceDir && existsSync(workspaceDir) ? workspaceDir : process.cwd()
      const argsJson = JSON.stringify(args && typeof args === 'object' && !Array.isArray(args) ? args : {})
      const extra = {
        TY_TOOL_NAME: name,
        TY_WORKSPACE: String(workspaceDir || cwd),
      }
      let argsFile = ''
      if (argsJson.length <= 8000) {
        extra.TY_TOOL_ARGS = argsJson
      } else {
        const baseTmp = tempDir && existsSync(tempDir) ? tempDir : tmpdir()
        argsFile = join(baseTmp, `ty-tool-args-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`)
        try {
          writeFileSync(argsFile, argsJson, 'utf8')
          extra.TY_TOOL_ARGS_FILE = argsFile
        } catch (e) {
          resolveDone(`执行失败：大参数临时文件写入失败（${e.message}）`)
          return
        }
      }
      if (tempDir && existsSync(tempDir)) {
        try { mkdirSync(tempDir, { recursive: true }) } catch { /* 回退默认 TEMP */ }
        if (existsSync(tempDir)) { extra.TMP = tempDir; extra.TEMP = tempDir }
      }
      let child
      try {
        child = spawn(process.execPath, [runner], {
          cwd,
          env: safeChildEnv(extra, secretEnvNames),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (e) {
        if (argsFile) { try { rmSync(argsFile, { force: true }) } catch { /* 忽略 */ } }
        resolveDone(`执行失败：无法启动专属工具子进程（${String((e && e.message) || e)}）`)
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      let terminating = false
      const finish = (text) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (argsFile) { try { rmSync(argsFile, { force: true }) } catch { /* 忽略 */ } }
        resolveDone(text)
      }
      const terminate = (text) => {
        if (terminating || settled) return
        terminating = true
        killTree(child).catch(() => {}).finally(() => finish(text))
      }
      const onAbort = () => terminate('执行失败：已按用户要求停止')
      signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        terminate(`执行失败：领域专属工具 ${name} 运行超时（${Math.round(timeoutMs / 1000)} 秒），已终止`)
      }, Math.max(1000, timeoutMs))
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { if (stdout.length < MAX_BUFFER_CHARS) stdout += chunk })
      child.stderr.on('data', (chunk) => { if (stderr.length < MAX_BUFFER_CHARS) stderr += chunk })
      child.on('error', (e) => finish(`执行失败：领域专属工具 ${name} 启动异常（${e.message}）`))
      child.on('close', (code) => {
        if (terminating || settled) return
        const out = stdout.trim()
        if (code === 0 && out && !out.startsWith('执行失败')) {
          let text = `【${domain.name} · ${name}】执行完成\n${out}`
          if (text.length > MAX_OUTPUT_CHARS) text = text.slice(0, MAX_OUTPUT_CHARS) + `\n…（输出过长已截断，总长度 ${text.length} 字符）`
          finish(text)
          return
        }
        const detail = (out || stderr.trim() || `退出码 ${code}`).slice(0, 2000)
        finish(detail.startsWith('执行失败') ? detail : `执行失败：领域专属工具 ${name} 返回非成功状态（退出码 ${code}）\n${detail}`)
      })
    })
  }

  return {
    schemas,
    names,
    writeNames: [...writeNames],
    list: items.map((t) => ({ name: t.name, description: t.description })),
    has: (name) => byName.has(String(name || '')),
    isWriteTool: (name) => writeNames.has(String(name || '')),
    call,
  }
}

/** 供界面/接口展示的轻量摘要（不暴露内部路径）。 */
export function domainToolSummaries(domain) {
  const items = Array.isArray(domain?.tools) ? domain.tools : []
  return items.map((t) => ({ name: String(t.name || ''), description: String(t.description || '') })).filter((t) => t.name)
}

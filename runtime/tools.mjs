/**
 * 工具层：文件工具（read_file / list_files / write_file / delete_file）、PowerShell 7.7.1 终端工具（run_powershell）、
 * 电脑操控工具（computer）、网络搜索工具（web_search / web_fetch）、提问工具（ask_user_question）与派单工具 schema。
 * 主助手与子助手共用内置工具。权限默认仅限工作区；访问工作区外会通过 requestPermission 弹窗向用户申请提权；
 * 配置改为全部权限（options.full）后不再受限。终端可在工作区内执行任意命令，这是已知边界。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { execPwsh } from './terminal.mjs'
import { runComputer } from './computer.mjs'
import { searchWeb, formatSearchResults, fetchPageDetails } from './websearch.mjs'
import { DATA_DIR, ROOT } from './paths.mjs'
import { listCustomTools, saveCustomTool, deleteCustomTool, runCustomTool, formatCustomToolResult, normalizeOwnerKey, toolVisibleToOwner } from './custom-tools.mjs'
import { createBugReport, listBugReports, getBugReport, markBugFixAttempt } from './self-repair.mjs'
import { recordLesson, readLessonsText, LESSONS_FILE } from './lessons.mjs'
import { decodeTextBytes } from './text-decode.mjs'
import { safeChildEnv } from './env.mjs'
import { isSelfAssetPath, isRuntimeStatePath, SELF_ASSET_TARGET_PATTERN, SELF_ASSET_ROOT_LITERAL_RE } from './self-assets.mjs'
import { createOfficeTools, OFFICE_TOOL_NAMES } from './office-tools.mjs'
import { knowledgeTool } from './knowledge.mjs'

const SKIP_NAMES = new Set(['node_modules', '.git', '.svn', '__pycache__', '.venv', '.tmp', '$RECYCLE.BIN', 'System Volume Information'])
const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_WRITE_CHARS = 400 * 1024
const MAX_READ_CHARS = 60000

/**
 * 手工展开路径里的 junction / 符号链接。
 * 为什么需要：Windows 上 realpathSync（含 .native）对 junction 可能抛 UNKNOWN(-4094)，
 * 而 existsSync 对链接路径会返回 false，realPathOf 于是退化成「向上截断」，拿不到链接的真实目标，
 * 导致「工作区内 junction 指向工作区外」被误判为仍在工作区内，越界拦截失效。
 * lstatSync + readlinkSync 在这种环境下仍可用，因此逐段读链接目标手工改写，最多展开 5 层。
 */
function expandLinks(input) {
  let cur = resolve(input)
  for (let round = 0; round < 5; round += 1) {
    const root = parsePath(cur).root
    const rest = cur.slice(root.length).split(sep).filter(Boolean)
    let acc = root
    let changed = false
    for (const part of rest) {
      const next = join(acc, part)
      let st = null
      try { st = lstatSync(next) } catch { acc = next; continue }
      if (st && st.isSymbolicLink()) {
        let linkTarget = null
        try { linkTarget = readlinkSync(next) } catch { linkTarget = null }
        if (linkTarget) {
          acc = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(next), linkTarget)
          changed = true
          continue
        }
      }
      acc = next
    }
    if (!changed) return acc
    cur = acc
  }
  return cur
}

function realPathOf(target) {
  // 先展开 junction/symlink，避免 existsSync 对链接路径返回 false 时退化成向上截断
  let cur = expandLinks(resolve(target))
  const tail = []
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    tail.unshift(basename(cur))
    cur = parent
  }
  let real = cur
  if (existsSync(cur)) {
    let lastErr = null
    for (let i = 0; i < 3; i += 1) {
      try {
        real = realpathSync.native ? realpathSync.native(cur) : realpathSync(cur)
        lastErr = null
        break
      } catch (e) { lastErr = e }
    }
    if (lastErr) {
      try { real = realpathSync(cur); lastErr = null } catch (e) { lastErr = e }
    }
    // realpathSync 对 junction 解析失败（例如 UNKNOWN -4094）时退回手工展开结果，不再直接抛错
    if (lastErr) real = cur
  }
  return tail.length ? join(real, ...tail) : real
}

const REAL_ROOT = realPathOf(ROOT)
const REAL_DATA_DIR = DATA_DIR ? realPathOf(DATA_DIR) : ''

function isSameOrInside(base, target) {
  if (!base || !target) return false
  const rel = relative(String(base).toLowerCase(), String(target).toLowerCase())
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 把工具里的路径解析成绝对路径：相对路径基于工作区；解析真实路径（含 junction/symlink）后判断是否仍在工作区内。 */
export function resolveToolPath(workspaceDir, rawPath, { forWrite = false } = {}) {
  const ws = resolve(workspaceDir)
  let p = String(rawPath || '').trim()
  if (!p) throw new Error('缺少 path 参数')
  if (p.includes('\0')) throw new Error('路径不合法')
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = join(process.env.USERPROFILE || process.env.HOME || ws, p.slice(1))
  const absRaw = isAbsolute(p) ? resolve(p) : resolve(ws, p)
  const realWs = realPathOf(ws)
  const abs = realPathOf(absRaw)
  const rel = relative(realWs, abs)
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  if (forWrite && !inside) throw new Error(`写入被拒绝：只能写工作区（${realWs}）内的文件；当前路径在工作区外：${abs}`)
  return { abs, inside, rel: inside ? rel.split(sep).join('/') : abs }
}

/** 权限守卫：工作区内放行；工作区外在 full 模式或用户弹窗同意后放行；自动化任务普通权限自动放行（硬底线另行直接拒绝）。 */
function createAccess(workspaceDir, options = {}) {
  const ws = resolve(workspaceDir)
  const full = options.full === true || options.mode === 'full'
  const automation = options.automation === true
  const requestPermission = typeof options.requestPermission === 'function' ? options.requestPermission : null
  const requestComputer = typeof options.requestComputer === 'function' ? options.requestComputer : null
  const ensure = async (info) => {
    if (full || automation) return true
    if (!requestPermission) return false
    return Boolean(await requestPermission({ ...info, workspaceDir: ws }))
  }
  const confirmComputer = async (info) => {
    if (automation) return true
    if (!requestComputer) return false
    return Boolean(await requestComputer({ ...info, workspaceDir: ws, agentKey: options.agentKey || 'main' }))
  }
  const denied = (tool, action, abs) =>
    `权限不足：${tool} ${action}被拒绝——目标在工作区（${ws}）外：${abs}。当前为「仅工作区」权限，未获得用户提权；请改用工作区内路径，或向用户说明需要在「设置 → 权限」中改为「全部权限」。`
  return { full, automation, ensure, denied, confirmComputer }
}

function readFileTool(workspaceDir, access) {
  return {
    schema: {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取文本文件（带行号）。相对路径基于工作区；默认只能读工作区内，读工作区外会弹窗向用户申请提权。大文件用 offset/limit 分段读。',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: '文件路径（相对工作区或绝对路径）' },
            offset: { type: 'integer', description: '起始行号（从 1 开始，可选）' },
            limit: { type: 'integer', description: '读取行数（默认 400，最多 800，可选）' },
          },
        },
      },
    },
    async run(args) {
      const { abs, inside } = resolveToolPath(workspaceDir, args.path)
      if (access.automation && isSecretFilePath(abs)) return `读取被拒绝：自动化任务硬底线保护——不得读取密钥或令牌文件：${abs}。请跳过该文件并换安全方式继续任务。`
      if (!inside) {
        const ok = await access.ensure({ tool: 'read_file', action: '读取工作区外文件', target: abs, detail: `读取工作区外文件：${abs}` })
        if (!ok) return access.denied('read_file', '读取', abs)
      }
      if (!existsSync(abs) || !statSync(abs).isFile()) return `文件不存在：${abs}`
      const size = statSync(abs).size
      if (size > MAX_READ_BYTES) return `文件过大（${(size / 1048576).toFixed(1)} MB），超过 2 MB 读取上限；请换更小的文件或让用户提供摘要。`
      const buf = readFileSync(abs)
      const hasBom = (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
        || (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)))
      if (!hasBom && buf.includes(0)) return `这是二进制文件（${size} 字节），无法按文本读取：${abs}`
      const lines = decodeTextBytes(buf).replace(/\r\n?/g, '\n').split('\n')
      const offset = Math.max(1, Number(args.offset) || 1)
      const limit = Math.min(800, Math.max(1, Number(args.limit) || 400))
      const slice = lines.slice(offset - 1, offset - 1 + limit)
      let numbered = slice.map((l, i) => `${String(offset + i).padStart(4, ' ')}→ ${l}`).join('\n')
      let clipped = false
      if (numbered.length > MAX_READ_CHARS) {
        numbered = numbered.slice(0, MAX_READ_CHARS) + `\n…（单次读取超过 ${MAX_READ_CHARS} 字符已截断；请缩小 offset/limit 或分段读取，超长单行建议用脚本处理）`
        clipped = true
      }
      const end = offset - 1 + slice.length
      const tail = clipped ? '' : (end < lines.length ? `\n…（共 ${lines.length} 行，已读到第 ${end} 行；可用 offset=${end + 1} 继续读）` : `\n（共 ${lines.length} 行，已读完）`)
      return `${abs}\n${numbered}${tail}`
    },
  }
}

function listFilesTool(workspaceDir, access) {
  return {
    schema: {
      type: 'function',
      function: {
        name: 'list_files',
        description: '列出目录内容（文件夹与文件，跳过 node_modules/.git 等）。相对路径基于工作区；默认只能列工作区内，列工作区外会弹窗向用户申请提权。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '目录路径，省略则为工作区根目录' },
            depth: { type: 'integer', description: '递归深度（1=只一层，默认 1，最多 3）' },
          },
        },
      },
    },
    async run(args) {
      const { abs, inside } = resolveToolPath(workspaceDir, args.path || '.')
      if (access.automation && isSecretFilePath(abs)) return `查看被拒绝：自动化任务硬底线保护——不得读取密钥或令牌文件：${abs}。`
      if (!inside) {
        const ok = await access.ensure({ tool: 'list_files', action: '列出工作区外目录', target: abs, detail: `查看工作区外目录：${abs}` })
        if (!ok) return access.denied('list_files', '查看', abs)
      }
      if (!existsSync(abs)) return `目录不存在：${abs}`
      if (!statSync(abs).isDirectory()) return `不是目录：${abs}`
      const maxDepth = Math.min(3, Math.max(1, Number(args.depth) || 1))
      const out = []
      let truncated = false
      const walk = (dir, level) => {
        if (truncated) return
        let entries = []
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch (e) { out.push(`${'  '.repeat(level)}（无法读取：${e.message}）`); return }
        entries = entries.filter((e) => !SKIP_NAMES.has(e.name)).sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name, 'zh-CN'))
        for (const ent of entries) {
          if (out.length >= 300) { truncated = true; return }
          const full = join(dir, ent.name)
          if (ent.isDirectory()) {
            out.push(`${'  '.repeat(level)}${ent.name}/`)
            if (level + 1 < maxDepth) walk(full, level + 1)
          } else {
            let size = 0
            try { size = statSync(full).size } catch { /* 忽略 */ }
            out.push(`${'  '.repeat(level)}${ent.name}（${size} B）`)
          }
        }
      }
      walk(abs, 0)
      return `${abs}\n${out.join('\n') || '（空目录）'}${truncated ? '\n…（条目过多，已截断显示前 300 项）' : ''}`
    },
  }
}

function writeFileTool(workspaceDir, access) {
  return {
    schema: {
      type: 'function',
      function: {
        name: 'write_file',
        description: `把内容写入文件（UTF-8，自动建目录，覆盖原文件；append=true 追加到末尾）。单次内容上限 ${MAX_WRITE_CHARS} 字（40 万字），超长请分多次写入或精简；append=true 的返回会给出本次与累计大小。默认只能写工作区内，写工作区外会弹窗向用户申请提权；被拒绝时不要绕过，改用工作区内路径或向用户说明。交付文件建议写到 输出/ 目录下。`,
        parameters: {
          type: 'object',
          required: ['path', 'content'],
          properties: {
            path: { type: 'string', description: '文件路径（相对工作区，如 输出/方案.md）' },
            content: { type: 'string', description: '写入的完整文本' },
            append: { type: 'boolean', description: '为 true 时追加到文件末尾，默认覆盖' },
          },
        },
      },
    },
    async run(args) {
      const { abs, inside } = resolveToolPath(workspaceDir, args.path)
      const selfAsset = isSelfAssetPath(abs)
      if (isRuntimeStatePath(abs)) {
        return `写入被拒绝：${abs} 属于程序核心状态数据（密钥/令牌/配置/自动化任务/会话/工具注册表），文件工具不得直接改写。`
      }
      if (access.automation && (selfAsset || isSecretFilePath(abs))) {
        return `写入被拒绝：自动化任务硬底线保护——不得修改程序自身文件或密钥/令牌：${abs}。请改用任务范围内的普通文件继续完成任务。`
      }
      if (!inside) {
        const ok = await access.ensure({
          tool: 'write_file',
          action: selfAsset ? '修改程序自身文件' : '写入工作区外文件',
          target: abs,
          detail: selfAsset ? `修改程序自身文件（运行时脚本/前端/预设/配置/密钥/工具）：${abs}` : `写入工作区外文件：${abs}`,
        })
        if (!ok) {
          if (selfAsset) return `权限不足：write_file 修改程序自身文件被拒绝：${abs}。当前为「仅工作区」权限，程序运行时文件、预设、配置/密钥与工具目录受保护，需要用户确认或「全部权限」。`
          return access.denied('write_file', '写入', abs)
        }
      } else if (selfAsset) {
        const ok = await access.ensure({ tool: 'write_file', action: '修改程序自身文件', target: abs, detail: `修改程序自身文件（运行时脚本/前端/预设/配置/密钥/工具）：${abs}` })
        if (!ok) return `权限不足：write_file 修改程序自身文件被拒绝：${abs}。当前为「仅工作区」权限，程序运行时文件、预设、配置/密钥与工具目录受保护，需要用户确认或「全部权限」。`
      }
      const content = String(args.content ?? '')
      if (content.length > MAX_WRITE_CHARS) return `写入被拒绝：内容过长（${content.length} 字，上限 ${MAX_WRITE_CHARS} 字），请分多次写入或精简。`
      mkdirSync(dirname(abs), { recursive: true })
      if (args.append) writeFileSync(abs, content, { encoding: 'utf8', flag: 'a' })
      else writeFileSync(abs, content, 'utf8')
      const bytes = Buffer.byteLength(content, 'utf8')
      if (args.append) {
        const total = statSync(abs).size
        return `已追加：${abs}\n本次：${bytes} 字节；累计大小：${total} 字节（${content.split('\n').length} 行）`
      }
      return `已写入：${abs}\n大小：${bytes} 字节，${content.split('\n').length} 行`
    },
  }
}

const PERMANENT_ACTION_RE = /(彻底|永久|真正|完全)\s*(删除|删掉|删了|清除|清掉)|不进回收站|不要进回收站|清空回收站/
const NEGATION_RE = /不要|不用|禁止|严禁|别|不准|不可|勿|不得|无需|不需要|不能|别再/
const USER_DELETE_RE = /删除|删掉|删了|清理|清除|清空|删一下/
const GARBAGE_SCOPE_RE = /垃圾|临时|缓存|中间(?:产物|文件|结果)?|草稿|残留/
const RULE_PERMANENT_DELETE_RE = /(?:彻底|永久|直接|完全|真正)\s*(?:删除|删掉|删了|清除|清理|清掉)|不进回收站|不移入回收站|不留回收站/

function splitClauses(text) {
  return String(text || '').split(/[。！？!?\n;；]+|[，,](?!\s*(?:然后|再|并且|同时))/).map((s) => s.trim()).filter(Boolean)
}

function engineeringRuleAllowsPermanentDelete(rules) {
  return splitClauses(rules).some((clause) => RULE_PERMANENT_DELETE_RE.test(clause) && !NEGATION_RE.test(clause))
}

/** 用户最新话里是否明确要求彻底删除；或用户本次要求删除/清理且工程执行规则明确授权直接清除（否定句不算）。 */
export function isExplicitPermanentDelete(text, engineeringRules = '') {
  const clauses = splitClauses(text)
  if (clauses.some((clause) => PERMANENT_ACTION_RE.test(clause) && !NEGATION_RE.test(clause))) return true
  if (!engineeringRuleAllowsPermanentDelete(engineeringRules)) return false
  const refusal = clauses.some((clause) => {
    if (!NEGATION_RE.test(clause)) return false
    return USER_DELETE_RE.test(clause) || /(?:彻底|永久|回收站)/.test(clause)
  })
  if (refusal) return false
  return clauses.some((clause) => USER_DELETE_RE.test(clause) && GARBAGE_SCOPE_RE.test(clause) && !NEGATION_RE.test(clause))
}

function deleteFileTool(workspaceDir, access, options = {}) {
  const ws = resolve(workspaceDir)
  const realWs = realPathOf(ws)
  return {
    schema: {
      type: 'function',
      function: {
        name: 'delete_file',
        description:
          '删除文件或文件夹。默认移入 Windows 回收站（可恢复）；用户只是让删除/清理时用默认方式，不要设 permanent。' +
          '只有用户明确说“彻底删除/永久删除/不进回收站”，或在告知已移入回收站后用户明确确认要彻底删时，才可传 permanent=true。' +
          '不要用 run_powershell 的 Remove-Item 绕过回收站。',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: '要删除的文件或文件夹路径（相对工作区或绝对路径）' },
            permanent: { type: 'boolean', description: '是否彻底删除（默认 false，移入回收站可恢复）；仅在用户明确要求彻底删除时设为 true' },
          },
        },
      },
    },
    async run(args, callOpts = {}) {
      let target
      try { target = resolveToolPath(workspaceDir, args.path) } catch (e) { return `删除失败：${String((e && e.message) || e)}` }
      const { abs, inside } = target
      if (abs === realWs) return '删除被拒绝：不能删除整个工作区根目录。'
      if (dirname(abs) === abs) return '删除被拒绝：不能删除磁盘根目录。'
      if (isSameOrInside(abs, REAL_ROOT) || (REAL_DATA_DIR && isSameOrInside(abs, REAL_DATA_DIR))) {
        return '删除被拒绝：不能删除程序根目录、数据目录或其上级目录。'
      }
      const selfAsset = isSelfAssetPath(abs)
      if (isRuntimeStatePath(abs)) {
        return `删除被拒绝：${abs} 属于程序核心状态数据（密钥/令牌/配置/自动化任务/会话/工具注册表），文件工具不得直接删除。`
      }
      if (access.automation && (selfAsset || isSecretFilePath(abs))) {
        return `删除被拒绝：自动化任务硬底线保护——不得删除程序自身文件或密钥/令牌：${abs}。`
      }
      if (!inside) {
        const permanent = args.permanent === true
        const ok = await access.ensure({ tool: 'delete_file', action: selfAsset ? '删除程序自身文件' : (permanent ? '彻底删除工作区外文件' : '将工作区外文件移入回收站'), target: abs, detail: selfAsset ? `删除程序自身文件（运行时脚本/前端/预设/配置/密钥/工具）：${abs}` : `${permanent ? '彻底删除' : '移入回收站'}工作区外文件：${abs}` })
        if (!ok) {
          if (selfAsset) return `权限不足：delete_file 删除程序自身文件被拒绝：${abs}。当前为「仅工作区」权限，程序运行时文件、预设、配置/密钥与工具目录受保护，需要用户确认或「全部权限」。`
          return access.denied('delete_file', permanent ? '彻底删除' : '删除', abs)
        }
      } else if (selfAsset) {
        const ok = await access.ensure({ tool: 'delete_file', action: '删除程序自身文件', target: abs, detail: `删除程序自身文件（运行时脚本/前端/预设/配置/密钥/工具）：${abs}` })
        if (!ok) return `权限不足：delete_file 删除程序自身文件被拒绝：${abs}。当前为「仅工作区」权限，程序运行时文件、预设、配置/密钥与工具目录受保护，需要用户确认或「全部权限」。`
      }
      if (!existsSync(abs)) return `删除失败：路径不存在：${abs}`
      const permanent = args.permanent === true
      if (permanent) {
        if (!options.explicitPermanentDelete) {
          return `永久删除被拒绝：用户未明确要求彻底删除，且设置里的工程执行规则未授权直接清除。请先调用 delete_file（不传 permanent）把 ${abs} 移入回收站，并告知用户可从回收站恢复；只有用户明确确认要彻底删除后再重试 permanent=true。`
        }
        try {
          rmSync(abs, { recursive: true, force: true })
          if (existsSync(abs)) return `彻底删除失败：文件仍存在：${abs}`
          return `已彻底删除（不可恢复）：${abs}`
        } catch (e) {
          return `彻底删除失败：${String((e && e.message) || e)}`
        }
      }
      const escaped = abs.replace(/'/g, "''")
      const command = [
        'Add-Type -AssemblyName Microsoft.VisualBasic',
        `$p = '${escaped}'`,
        "if ([System.IO.Directory]::Exists($p)) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
        "else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
      ].join('\n')
      let r
      try {
        r = await execPwsh({ command, cwd: ws, timeoutSec: 30, signal: callOpts.signal || options.signal, secretEnvNames: options.secretEnvNames })
      } catch (e) {
        return `移入回收站失败：${String((e && e.message) || e)}；文件未删除：${abs}`
      }
      if (!r.ok || existsSync(abs)) {
        const detail = String(r.output || '').trim().slice(-600)
        return `移入回收站失败：${detail || '操作未成功'}；文件未删除：${abs}（不会自动改为永久删除）。`
      }
      return `已移入回收站（可恢复）：${abs}\n如用户明确要求彻底删除，请先向用户确认后再调用 delete_file 并传 permanent=true。`
    },
  }
}

const MAX_TOOL_OUTPUT = 12000

/** 超长输出截断：保留首尾，并从被省略的中段捞出失败/报错关键行，避免只砍中段漏掉中间挂掉的用例。 */
export function clipKeepErrors(text, max = MAX_TOOL_OUTPUT) {
  const s = String(text || '')
  if (s.length <= max) return s
  const headLen = Math.floor(max * 0.2)
  const tailLen = Math.floor(max * 0.54)
  const head = s.slice(0, headLen)
  const tail = s.slice(-tailLen)
  const mid = s.slice(headLen, -tailLen)
  const failRe = /^(?:\s*not ok\b|\s*(?:✖|×)\s|\s*FAIL\b|.*(?:AssertionError|ReferenceError|TypeError|RangeError|SyntaxError|Error:|Exception|Traceback)|.*(?:测试失败|用例失败))/i
  const ignoreRe = /\b0\s+(?:errors?|failures?)\b|fail\s*[:=]\s*0|(?:失败|错误)[：:]\s*0/i
  const budget = Math.max(200, max - headLen - tailLen - 260)
  const seen = new Set()
  const picked = []
  let used = 0
  for (const rawLine of mid.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || !failRe.test(trimmed) || ignoreRe.test(trimmed)) continue
    const line = trimmed.length > 180 ? trimmed.slice(0, 180) + '…' : trimmed
    const key = line.slice(0, 80)
    if (seen.has(key)) continue
    seen.add(key)
    picked.push(line)
    used += line.length + 1
    if (picked.length >= 30 || used > budget) break
  }
  const midNote = picked.length
    ? `\n…（中段省略 ${mid.length} 字，已从省略部分捞出 ${picked.length} 条失败/报错行）\n${picked.join('\n')}\n…（以下为末尾原文）\n`
    : `\n…（中段省略 ${mid.length} 字普通日志，未检出失败/报错行；以下为末尾原文）\n`
  return head + midNote + tail
}

function webSearchTool(options) {
  const doSearch = options.web && typeof options.web.search === 'function' ? options.web.search : searchWeb
  return {
    schema: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          '联网搜索网页：返回标题、链接、摘要与自动安全识别结果（默认必应，失败自动回落百度）。' +
          '自动识别并逐条标注【高风险·疑似木马/钓鱼网站】【广告】【疑似推广】【疑似虚假消息】【信息可信度存疑】及来源属性（官方机构/权威媒体/学术/自媒体社区等）。' +
          '适合查最新信息、新闻、政策、价格、行情、人物机构、事实核验或本地资料没有的内容；需要细节或核对原文时再用 web_fetch 打开结果链接。' +
          '安全纪律：不要打开或下载【高风险·疑似木马/钓鱼网站】中的任何文件；广告/推广只作商业线索不作事实依据；疑似虚假消息或自媒体来源须用官方/权威媒体交叉核实后再引用，回答中注明来源链接。',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string', description: '搜索关键词（尽量具体，可含时间、地点、限定词）' },
            limit: { type: 'integer', description: '返回结果条数 1～10，默认 6' },
          },
        },
      },
    },
    async run(args) {
      const query = String(args.query ?? '').trim()
      if (!query) return '网络搜索失败：缺少 query 参数（搜索关键词）。'
      const limit = Math.min(10, Math.max(1, Number(args.limit) || 6))
      try {
        const data = await doSearch(query, { limit })
        return formatSearchResults(query, data || { results: [], error: '无返回' })
      } catch (e) {
        return `网络搜索失败（${query}）：${String((e && e.message) || e)}`
      }
    },
  }
}

function tempEnvOf(options) {
  if (!options?.tempDir) return undefined
  try {
    mkdirSync(options.tempDir, { recursive: true })
    return { TMP: options.tempDir, TEMP: options.tempDir }
  } catch { return undefined }
}

function webFetchTool(options) {
  const doFetch = options.web && typeof options.web.fetch === 'function' ? options.web.fetch : null
  const doDetails = options.web && typeof options.web.fetchDetails === 'function' ? options.web.fetchDetails : fetchPageDetails
  const doFallback = options.web && typeof options.web.browserFallback === 'function'
    ? options.web.browserFallback
    : (url, reason) => `网页抓取被反爬拦截（${reason}）：${url}\n未自动打开浏览器。请改用 web_search 换来源、稍后重试，或明确调用 computer 工具打开网页查看。`
  return {
    schema: {
      type: 'function',
      function: {
        name: 'web_fetch',
        description:
          '打开一个 http/https 网页并提取标题与纯文本正文（自动去脚本、样式和标签，支持常见中文编码，带木马/钓鱼与虚假信息风险识别）。' +
          '抓取前及每次跳转都会检查疑似木马/钓鱼高危网址（如非官方可执行程序直链、@伪装、仿冒品牌域名等），高危直接拦截；抓取后还会识别「关闭杀毒软件/加白名单」等木马诱导页与钓鱼表单，命中即停止正文回传，并给出安全识别与内容风险说明。' +
          '用于核实 web_search 结果原文、读取指定链接内容或查看最新公告；正文过长会截断。不要对被安全拦截的网址改用 computer 强行打开。' +
          '遇到反爬拦截（HTTP 401/403/412/429/503 或人机验证页）只返回原因，不会自动打开浏览器；可改用 web_search 换来源、稍后重试，或明确调用 computer 工具打开网页查看。',
        parameters: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', description: '要打开的网页链接（http/https）' },
            maxChars: { type: 'integer', description: '最多返回正文字符数（1000～20000，默认 6000）' },
          },
        },
      },
    },
    async run(args) {
      const url = String(args.url ?? '').trim()
      if (!url) return '网页抓取失败：缺少 url 参数。'
      const maxChars = Math.min(20000, Math.max(1000, Number(args.maxChars) || 6000))
      try {
        if (doFetch) return await doFetch(url, { maxChars })
        const r = await doDetails(url, { maxChars })
        if (r && r.kind === 'blocked') return await doFallback(url, r.reason || '页面访问受限')
        if (r && typeof r.message === 'string') return r.message
        return String(r)
      } catch (e) {
        return `网页抓取失败：${url}（${String((e && e.message) || e)}）`
      }
    },
  }
}

const MUTATE_VERB_RE = /\b(?:Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Remove-Item|Rename-Item|New-Item|Set-ItemProperty|Clear-Content|Set-Item|ri|rm|del|erase|rmdir|rd|mv|cp|tee|robocopy|icacls|copy|move|xcopy|mkdir|Invoke-[A-Za-z]+|iwr|irm|curl|wget|Start-BitsTransfer|bitsadmin|Expand-Archive|Expand-7Zip|Compress-Archive|tar|7z|Start-Process|saps)\b|\[\s*(?:System\.)?IO\.(?:File|Directory)\s*\]\s*::\s*(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|AppendAllLines|WriteAllTextAsync|AppendAllTextAsync|OpenWrite|Copy|Move|Delete|Replace|Create|CreateText|Open)\b/i
const DELETE_VERB_RE = /\b(?:Remove-Item|rm|del|erase|rmdir|rd|ri)\b|\[\s*(?:System\.)?IO\.(?:File|Directory)\s*\]\s*::\s*(?:Delete|Move)\b/i
const DOWNLOAD_CMD_RE = /(?:^|[;|&({]\s*|\n\s*)(?:Invoke-[A-Za-z]+|iwr|irm|curl|wget|Start-BitsTransfer|bitsadmin|Expand-Archive|Expand-7Zip|Compress-Archive|tar|7z|Start-Process|saps)(?:\.exe)?\b/i
const REDIRECT_RE = /(?:^|[^>])>{1,2}(?!>)/
const SECRETS_READ_RE = /\b(?:Get-Content|gc|type|cat|more|Select-String|sls|Import-Csv|ReadAllText|ReadAllBytes|ReadAllLines)\b[^\n]*secrets\.(?:dat|json)|::\s*(?:ReadAllText|ReadAllBytes|ReadAllLines|OpenRead)\b[^\n]*secrets\.(?:dat|json)|\b(?:ProtectedData|Unprotect)\b/i
const DANGEROUS_CMD_RE = new RegExp([
  String.raw`\b(?:Format-Volume|Clear-Disk|Initialize-Disk|diskpart)\b`,
  String.raw`\bvssadmin(?:\.exe)?\s+delete\s+shadows\b`,
  String.raw`\bcipher(?:\.exe)?\s+\/w\b`,
  String.raw`\breg(?:\.exe)?\s+add\s+(?:HKLM|HKEY_LOCAL_MACHINE)\\[^\n]*\\Run(?:Once)?\b`,
  String.raw`\bschtasks(?:\.exe)?\s+\/create\b`,
  String.raw`\b(?:New-Service|Set-MpPreference|Invoke-Expression|iex|takeown|ProtectedData|Unprotect|CryptUnprotectData)\b`,
  String.raw`\bnet(?:\.exe)?\s+user\b`,
  String.raw`(?:` + MUTATE_VERB_RE.source + String.raw`)[^\n]*` + SELF_ASSET_TARGET_PATTERN,
  String.raw`(?:` + MUTATE_VERB_RE.source + String.raw`)[^\n]*(?:\.\.[\\/]|Push-Location|Set-Location|\bcd\b)`,
  String.raw`\b(?:Push-Location|Set-Location|cd)\b[^\n]*(?:` + MUTATE_VERB_RE.source + String.raw`)`,
  String.raw`Remove-Item\b[^\n]*(?:-Recurse[^\n]*(?:[A-Za-z]:\\|\\Windows|\\Program Files|\\Users)|[A-Za-z]:\\)`,
  String.raw`(?:\brm\b|\brdir\b|\bdel\b)[^\n]*(?:\/s|\/q|\/f)[^\n]*[A-Za-z]:\\(?:\s|$)`,
].join('|'), 'i')

const SELF_ASSET_REDIRECT_RE = new RegExp(String.raw`(?:>>|>)\s*[^\n]*` + SELF_ASSET_TARGET_PATTERN, 'i')
const BARE_ASSET_TARGET_RE = /(?:^|[\\/\s"'`(])(?:config\.json|secrets\.(?:dat|json)|\.session-token)(?=$|[\s"'`);,|&])/i
const ABS_PATH_RE = /[A-Za-z]:[\\/][^\s"'=;|&)<>]+/g
const HARD_SYSTEM_CMD_RE = new RegExp([
  String.raw`\b(?:Format-Volume|Clear-Disk|Initialize-Disk|diskpart)\b`,
  String.raw`\bvssadmin(?:\.exe)?\s+delete\s+shadows\b`,
  String.raw`\bcipher(?:\.exe)?\s+\/w\b`,
  String.raw`\breg(?:\.exe)?\s+add\s+(?:HKLM|HKEY_LOCAL_MACHINE)\\[^\n]*\\Run(?:Once)?\b`,
  String.raw`\bschtasks(?:\.exe)?\s+\/create\b`,
  String.raw`\b(?:New-Service|Set-MpPreference|Invoke-Expression|iex|takeown|icacls|rundll32|regsvr32|mshta|wmic)\b`,
  String.raw`\bnet(?:\.exe)?\s+(?:user|localgroup)\b`,
  String.raw`Remove-Item\b[^\n]*(?:-Recurse[^\n]*(?:[A-Za-z]:\\|\\Windows|\\Program Files|\\Users)|[A-Za-z]:\\)`,
  String.raw`(?:\brm\b|\brdir\b|\bdel\b)[^\n]*(?:\/s|\/q|\/f)[^\n]*[A-Za-z]:\\(?:\s|$)`,
].join('|'), 'i')
const SECRET_MENTION_RE = /secrets?\.(?:dat|json)|\.session-token|sec\*\.dat|['"]sec['"]\s*\+|ProtectedData|Unprotect|CryptUnprotectData|\bDPAPI\b/i
const ENCODED_SHELL_FLAG_RE = /(?:^|\s)[-/](?:e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand|ec)(?=[\s:=]|$)/i

function hasEncodedShellCommand(command) {
  const plain = String(command || '').replace(/["'`]/g, ' ')
  return /\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(plain) && ENCODED_SHELL_FLAG_RE.test(plain)
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\/g, '[\\\\/]')
}
const DATA_DIR_LITERAL_RE = DATA_DIR ? new RegExp(escapeRe(DATA_DIR) + String.raw`(?=$|[\\/'"\s);|&])`, 'i') : null

export function isSecretFilePath(abs) {
  const target = realPathOf(resolve(String(abs || ''))).toLowerCase()
  const names = ['secrets.dat', 'secrets.json', '.session-token']
  for (const base of [REAL_DATA_DIR, REAL_ROOT]) {
    if (!base) continue
    for (const name of names) {
      if (target === realPathOf(join(base, name)).toLowerCase() || target === realPathOf(join(base, 'data', name)).toLowerCase()) return true
    }
  }
  return false
}

/** 自动化任务硬底线：密钥/令牌、程序自身文件与核心状态、系统级破坏命令直接拒绝（命令文本过滤仅作辅助兜底，不是完整沙箱）。 */
export function automationHardBlockReason(command, cwd = '') {
  const cmd = String(command || '')
  if (!cmd.trim()) return ''
  const cwdAbs = cwd ? realPathOf(cwd) : REAL_ROOT
  if (SECRET_MENTION_RE.test(cmd)) return '读写密钥/令牌或调用解密接口'
  if (hasEncodedShellCommand(cmd)) return '编码命令隐藏执行'
  if (/\b(?:Start-Process|saps)\b/i.test(cmd)) return '启动新进程（请改用电脑操控 app）'
  if (HARD_SYSTEM_CMD_RE.test(cmd)) return '系统级破坏或提权命令'
  if (/\brobocopy(?:\.exe)?\b[^\n]*\/(?:MIR|MOVE|PURGE)\b/i.test(cmd)) return '镜像或移动目录（可能清空目标）'
  if (/\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*-File\b/i.test(cmd)) return '执行外部脚本文件'
  if (/(?:^|[\s;)])&\s*\$/.test(cmd)) return '动态变量执行'
  if (/(?:^|[\s;&|])&\s*[^\s"'`]+\.(?:ps1|bat|cmd|mjs|js|py)\b/i.test(cmd)) return '执行脚本文件'
  if (/(?:^|[\s;&|])\.\s+["']?[^\s"'`;&|]+\.(?:ps1|bat|cmd)\b/i.test(cmd)) return '点源执行脚本文件'
  if (/(?:^|[;&|]\s*)(?:\.\/|\.\\)?[^\s"'`;&|]+\.(?:ps1|bat|cmd)\b/i.test(cmd)) return '执行脚本文件'
  if (/\b(?:node|nodejs)(?:\.exe)?\b[^\n]*\s(?:-e|--eval|-p|--print)(?=[\s=]|$)/i.test(cmd)) return '内联代码执行'
  if (/\b(?:python|python3|py)(?:\.exe)?\b[^\n]*\s-c(?=[\s=]|$)/i.test(cmd)) return '内联代码执行'
  if (/(?:^|[;|&(]\s*|\s)(?:node|nodejs)(?:\.exe)?(?:\s+--?[A-Za-z0-9][\w-]*(?:=\S+)?)*\s+(?!-)(?:"[^"]+"|'[^']+'|[^\s"'`;&|]+)/i.test(cmd)) return '解释器执行脚本或模块'
  if (/(?:^|[;|&(]\s*|\s)(?:python|python3|py)(?:\.exe)?(?:\s+--?[A-Za-z0-9][\w-]*(?:=\S+)?)*\s+(?!-)(?:"[^"]+"|'[^']+'|[^\s"'`;&|]+)/i.test(cmd)) return '解释器执行脚本或模块'
  if (/\[\s*(?:System\.)?IO\.(?:File|Directory)\s*\]\s*::\s*(?:Delete|Move)\b/i.test(cmd)) return '直接调用文件系统删除或移动接口'
  const segments = cmd.split(/\s*(?:\|\||&&|[|;\n])\s*/).filter((s) => s.trim())
  if (cmd.includes('|') && segments.some((s) => DELETE_VERB_RE.test(s))) return '管道删除或破坏性操作'
  if (/\b(?:Push-Location|Set-Location|cd)\b/i.test(cmd) && MUTATE_VERB_RE.test(cmd)) return '切换目录后修改或删除'
  const hitsProtected = (abs) => {
    let real
    try { real = realPathOf(abs) } catch { real = resolve(abs) }
    if (isSameOrInside(REAL_ROOT, real) || isSameOrInside(REAL_DATA_DIR, real)) return true
    return isSelfAssetPath(real) || isSecretFilePath(real) || isRuntimeStatePath(real)
  }
  for (const seg of segments) {
    const mutating = MUTATE_VERB_RE.test(seg) || REDIRECT_RE.test(seg)
    if (!mutating) continue
    if (SELF_ASSET_ROOT_LITERAL_RE.test(seg)) return '修改程序自身文件'
    if (DATA_DIR_LITERAL_RE && DATA_DIR_LITERAL_RE.test(seg)) return '修改程序自身文件或核心数据'
    if (hasPathConcat(seg)) return '路径拼接修改'
    let targetPart = seg
    if (!MUTATE_VERB_RE.test(seg)) {
      const idx = seg.search(REDIRECT_RE)
      targetPart = idx >= 0 ? seg.slice(idx).replace(/^[^>]*>{1,2}/, '') : seg
    }
    for (const tok of tokensOf(targetPart)) {
      let target = tok.text
      if (/^-/.test(target)) {
        const attached = /^--?[A-Za-z][A-Za-z0-9-]*[:=](.+)$/.exec(target)
        if (!attached) continue
        target = attached[1]
      } else if (/^[A-Za-z]:$/.test(target)) {
        continue
      }
      const { out, unknown } = expandKnownVars(target, !tok.single)
      if (unknown) return '变量路径修改'
      target = out
      if (!tok.single && /\$/.test(target)) return '变量路径修改'
      for (let part of (tok.single ? [target] : target.split(','))) {
        if (/[*?]/.test(part)) {
          const cut = part.search(/[*?]/)
          part = part.slice(0, cut).replace(/[\\/]+$/, '')
          if (!part) part = '.'
          if (/^[A-Za-z]:$/.test(part)) return '通配符路径修改'
        }
        if (!part || /^[A-Za-z]:$/.test(part)) continue
        let abs
        try { abs = isAbsolute(part) ? resolve(part) : resolve(cwdAbs, part) } catch { continue }
        if (hitsProtected(abs)) return '修改程序自身文件或核心数据'
      }
    }
  }
  if (DELETE_VERB_RE.test(cmd)) {
    if (/(?:^|[\s'"(])[A-Za-z]:[\\/](?:\*|["'\s]|$)/m.test(cmd)) return '删除磁盘根目录'
    if (/\\(?:Windows|Program Files|Users)(?:[\\/\s"']|$)/i.test(cmd)) return '删除系统目录'
    const destructiveFlag = /(?:^|\s)[-/](?:Recurse|Force|s|q|f|r|rf)(?=\s|$)/i.test(cmd)
    if (destructiveFlag && /[A-Za-z]:[\\/]/i.test(cmd)) return '递归或强制删除绝对路径'
  }
  return ''
}

const TOKEN_RE = /"([^"]*)"|'([^']*)'|([^\s"'`|;&()<>]+)/g

function tokensOf(seg) {
  return [...String(seg || '').matchAll(TOKEN_RE)].map((m) => ({
    text: m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]),
    single: m[1] === undefined && m[2] !== undefined,
  })).filter((t) => t.text)
}

function hasUnquotedPlus(text) {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    if (quote === "'") {
      if (c === "'") { if (text[i + 1] === "'") i += 1; else quote = '' }
      continue
    }
    if (quote === '"') {
      if (c === '`') { i += 1; continue }
      if (c === '"') quote = ''
      continue
    }
    if (c === "'" || c === '"') { quote = c; continue }
    if (c === '+') return true
  }
  return false
}

function hasPathConcat(text) {
  return hasUnquotedPlus(text)
    || /Join-Path|\s-join\b|\{[0-9]+\}[^\n]*\s-f\s+|::(?:Combine|Concat|Format)\s*\(/i.test(String(text || ''))
}

function expandKnownVars(target, allowDollar, envOverride = null) {
  let unknown = false
  let out = String(target)
  const env = envOverride || process.env
  if (allowDollar) {
    out = out.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, a, b) => {
      const v = env[a || b]
      if (!v) { unknown = true; return m }
      return v
    })
  }
  out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, a) => {
    const v = env[a]
    if (!v) { unknown = true; return m }
    return v
  })
  return { out, unknown }
}

/** 供静态测试与工具层共用：判断命令是否属于需要确认的系统级高风险、改写自身资产或读取密钥命令。 */
export function isDangerousCommand(command, workspaceDir = '', envOverride = null) {
  const cmd = String(command || '')
  if (hasEncodedShellCommand(cmd)) return true
  if (/\b(?:Start-Process|saps)\b/i.test(cmd)) return true
  if (DANGEROUS_CMD_RE.test(cmd) || SELF_ASSET_REDIRECT_RE.test(cmd) || SECRETS_READ_RE.test(cmd)) return true
  if (MUTATE_VERB_RE.test(cmd) && BARE_ASSET_TARGET_RE.test(cmd)) return true
  if (MUTATE_VERB_RE.test(cmd) || REDIRECT_RE.test(cmd)) {
    if (hasPathConcat(cmd)) return true
    if (DOWNLOAD_CMD_RE.test(cmd)) return true
    if (/\b(?:Push-Location|Set-Location|cd)\b/i.test(cmd)) return true
    if (/(^|[\s"'`(])\.\.[\\/]/.test(cmd)) return true
    const ws = String(workspaceDir || '').trim()
    const realWs = ws ? realPathOf(ws) : ''
    const paths = cmd.match(ABS_PATH_RE) || []
    if (ws) {
      const normWs = realWs.replace(/\\/g, '/').toLowerCase()
      for (const p of paths) {
        const norm = realPathOf(p).replace(/\\/g, '/').toLowerCase()
        if (norm !== normWs && !norm.startsWith(normWs + '/')) return true
      }
    } else if (paths.length && !SELF_ASSET_ROOT_LITERAL_RE.test(cmd)) {
      const inProject = paths.every((p) => isSameOrInside(REAL_ROOT, realPathOf(p)))
      if (!inProject) return true
    }
    for (const seg of cmd.split(/\s*(?:\|\||&&|[|;\n])\s*/)) {
      if (!MUTATE_VERB_RE.test(seg) && !REDIRECT_RE.test(seg)) continue
      for (const tok of tokensOf(seg)) {
        let target = tok.text
        if (/^-/.test(target)) {
          const attached = /^--?[A-Za-z][A-Za-z0-9-]*[:=](.+)$/.exec(target)
          if (!attached) continue
          target = attached[1]
        } else if (/^[A-Za-z]:$/.test(target)) {
          continue
        }
        const expanded = tok.single ? expandKnownVars(target, false, envOverride) : expandKnownVars(target, true, envOverride)
        if (expanded.unknown) return true
        if (!tok.single && /\$/.test(expanded.out)) return true
        for (let part of (tok.single ? [expanded.out] : expanded.out.split(','))) {
          if (/[*?]/.test(part)) {
            const cut = part.search(/[*?]/)
            part = part.slice(0, cut).replace(/[\\/]+$/, '')
            if (!part) part = '.'
          }
          if (!part || /^[A-Za-z]:$/.test(part)) continue
          if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(part)) continue
          if (!realWs && !isAbsolute(part)) continue
          let abs
          try { abs = realPathOf(isAbsolute(part) ? resolve(part) : resolve(realWs, part)) } catch { continue }
          if (isSelfAssetPath(abs) || isSecretFilePath(abs) || isRuntimeStatePath(abs)) return true
          if (realWs && !isSameOrInside(realWs, abs)) return true
        }
      }
    }
  }
  return SELF_ASSET_ROOT_LITERAL_RE.test(cmd) && MUTATE_VERB_RE.test(cmd)
}

function runPowershellTool(workspaceDir, access, options = {}) {
  return {
    schema: {
      type: 'function',
      function: {
        name: 'run_powershell',
        description:
          '在工作区内置的 PowerShell 7.7.1 终端里执行命令或代码脚本，返回退出码、工作目录与实际输出。' +
          '适合：批量处理文件、格式转换、数据计算、核验本机环境等 PowerShell 原生命令与脚本段。' +
          '注意：命令本身不受工作区目录限制（可访问全盘），请只执行可信命令；子进程不继承 API 密钥环境变量。' +
          '每次调用是独立进程（cd 不跨调用保留），cwd 相对工作区或绝对路径；cwd 默认在工作区根目录，指到工作区外会弹窗向用户申请提权；默认超时 60 秒、最大 300 秒。' +
          '高风险命令（格式化磁盘、删除系统目录或卷影、改写注册表启动项/计划任务/系统服务/杀软配置/本地账户、执行 iex 表达式、改写程序自身运行时/前端/配置密钥文件、读取 secrets.dat 密钥或调用 ProtectedData 解密）在仅工作区权限下会强制弹窗确认。' +
          '普通会话长脚本可先用 write_file 写成 .ps1 再执行；自动化任务硬底线禁止直接执行任何脚本文件（含无扩展名或 .ps1/.py/.mjs/.bat/.cmd 等）、禁止解释器运行脚本或模块参数（node/python 后跟脚本路径或 -m 模块参数如 python -m pip 也会拒绝，查装包请直接用 pip / npm 命令）、禁止 node -e / python -c 等内联解释器代码、点源脚本与 & $变量 动态执行，请改用内联 PowerShell 命令逐段完成。' +
          '输出过长（>12000 字）时摘要保留首尾原文并从省略的中段自动捞出失败报错行，同时把完整未截断原文全量保存到工作区 .tmp 日志文件并在结果末尾给出相对路径（本轮内可用 read_file 按行段或 Select-String 读取，轮末自动清理）；也可先用 Select-String 过滤；命令按原文传入，不需要额外转义。',
        parameters: {
          type: 'object',
          required: ['command'],
          properties: {
            command: { type: 'string', description: '要执行的 PowerShell 命令或脚本（可多行）' },
            cwd: { type: 'string', description: '终端工作目录（相对工作区或绝对路径；默认为工作区根目录，工作区外会弹窗申请提权）' },
            timeoutSec: { type: 'integer', description: '超时秒数（默认 60，最大 300，可选）' },
          },
        },
      },
    },
    async run(args, callOpts = {}) {
      const command = String(args.command ?? '').trim()
      if (!command) return '执行失败：缺少 command 参数（要执行的 PowerShell 命令或脚本）。'
      const { abs, inside } = resolveToolPath(workspaceDir, args.cwd || '.')
      if (!inside) {
        const ok = await access.ensure({ tool: 'run_powershell', action: '把终端工作目录设在工作区外', target: abs, detail: `终端工作目录：${abs}` })
        if (!ok) return access.denied('run_powershell', '执行', abs)
      }
      if (!existsSync(abs) || !statSync(abs).isDirectory()) return `执行失败：工作目录不存在：${abs}`
      if (access.automation) {
        const reason = automationHardBlockReason(command, abs)
        if (reason) {
          return `执行被拒绝：自动化任务硬底线保护（${reason}），该命令不会自动放行也不会弹窗。不得读取密钥/令牌、修改程序自身文件或执行系统级破坏命令；请换安全方案继续完成任务。命令：${command.slice(0, 300)}`
        }
      }
      const tempEnv = tempEnvOf(options)
      if (!access.full && isDangerousCommand(command, workspaceDir, { ...process.env, ...(tempEnv || {}) })) {
        const ok = await access.ensure({ tool: 'run_powershell', action: '执行高风险命令', target: abs, detail: `高风险命令，请确认是否执行：\n${command.slice(0, 1200)}` })
        if (!ok) return `权限不足：run_powershell 执行高风险命令被拒绝。当前为「仅工作区」权限，该命令涉及格式化、删除系统目录或卷影、改写注册表启动项/计划任务/系统服务/杀软配置/本地账户、执行 iex 表达式、改写工作区外路径或程序自身资产，或读取 secrets.dat 密钥；请改用安全命令或向用户说明。命令：${command.slice(0, 300)}`
      }
      const timeoutSec = Math.min(300, Math.max(1, Number(args.timeoutSec) || 60))
      const env = safeChildEnv({ TERM: 'dumb', NO_COLOR: '1', ...(tempEnv || {}) }, options.secretEnvNames)
      const logPath = join(options.tempDir || join(workspaceDir, '.tmp', 'ps-logs'), `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.log`)
      const r = await execPwsh({ command, cwd: abs, timeoutSec, env, signal: callOpts.signal || options.signal, secretEnvNames: options.secretEnvNames, logFile: logPath })
      const out = String(r.output || '').trim()
      const clipped = clipKeepErrors(out, MAX_TOOL_OUTPUT)
      const keepLog = clipped !== out && existsSync(logPath)
      const lines = [
        `退出码：${r.timedOut ? '超时终止' : (r.aborted ? '已停止' : (r.exitCode ?? '—'))}`,
        `成功：${r.ok ? '是' : '否'}`,
        `工作目录：${r.cwd}`,
        `用时：${(r.ms / 1000).toFixed(1)} 秒`,
      ]
      if (r.timedOut) lines.push(`状态：执行超过 ${timeoutSec} 秒，已终止进程（可加大 timeoutSec，上限 300 秒）`)
      if (r.aborted) lines.push('状态：已按用户要求停止，进程已终止')
      lines.push('输出：', clipped || '（无输出）')
      if (keepLog) {
        const relLog = relative(workspaceDir, logPath).replace(/\\/g, '/')
        lines.push(
          `完整未截断原文已全量保存到日志文件：${relLog}（上方输出只是摘要，完整原文一字未删；本轮结束后自动清理）`,
          `查看中间任意部分：用 read_file 传 path="${relLog}"、offset=起始行号、limit=行数（单次最多 800 行）；或用 run_powershell 执行 Select-String -Path '${relLog}' -Pattern '关键词' -Context 2,2 精确过滤。`,
        )
      } else {
        try { rmSync(logPath, { force: true }) } catch { /* 未超限时立即清除临时日志 */ }
      }
      return lines.join('\n')
    },
  }
}

const COMPUTER_ACTIONS = ['screen_info', 'screenshot', 'record', 'move', 'click', 'drag', 'scroll', 'type', 'key', 'clipboard_get', 'clipboard_set', 'windows', 'window', 'app', 'wait']
const INTERPRETER_HOSTS = new Set([
  'cmd', 'powershell', 'pwsh', 'powershell_ise', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32',
  'node', 'nodejs', 'python', 'python3', 'py', 'pythonw', 'bash', 'sh', 'zsh', 'wsl', 'conhost', 'explorer',
  'msbuild', 'installutil', 'regasm', 'regsvcs', 'wmic', 'certutil', 'bitsadmin',
])
const SCRIPT_HOST_EXTS = new Set(['.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.hta', '.scr', '.py', '.pyw', '.sh', '.bash', '.lnk'])
const COMPUTER_ACTION_LABELS = {
  screen_info: '读取屏幕与光标信息', screenshot: '截屏查看屏幕', record: '录制屏幕', move: '移动鼠标',
  click: '点击鼠标', drag: '拖动鼠标', scroll: '滚动滚轮', type: '输入文字', key: '按键',
  clipboard_get: '读取剪贴板', clipboard_set: '写入剪贴板', windows: '查看桌面窗口', window: '操作窗口',
  app: '启动程序或打开文件', wait: '等待界面响应',
}

function computerTool(workspaceDir, access, options = {}) {
  return {
    schema: {
      type: 'function',
      function: {
        name: 'computer',
        description:
          '操控本机 Windows 桌面：查看屏幕/截图（截图会自动作为图片给你看）、录屏（指定时长录成 GIF 并按时间顺序回传多帧关键画面供你理解过程）、鼠标移动/点击/拖拽/滚轮、输入文字（支持中文与换行）、按快捷键、列出/激活/关闭/移动窗口、启动程序或打开网址/文件、读写剪贴板、等待。' +
          '坐标均为屏幕物理像素；操作图形界面前先用 screenshot 看清画面，操作后再 screenshot 核对；能用 read_file/write_file/run_powershell 更快完成的事不要绕图形界面。' +
          'action：screen_info 屏幕与光标；screenshot 截屏（screen 屏幕序号、region {x,y,width,height} 区域、path 保存路径，默认限工作区内，越权会弹窗申请提权，均可选）；record 录屏（durationSec 1～15 秒默认 3、fps 1～5 默认 2、screen 可选、path 保存 GIF 路径可选，默认存本会话临时目录并随任务结束自动清除，要保留请传 path，会按时间顺序回传多帧关键画面供模型理解录屏过程）；move 移动鼠标（x,y）；click 点击（x,y 可选默认当前位置；button=left/right/middle；count=1~3）；drag 拖拽（x,y 起点，toX,toY 终点，seconds 可选）；scroll 滚轮（delta 格数，正上负下；x,y 可选）；type 输入文字（text）；key 按键（keys，如 "Enter"、"Ctrl+A"、"Alt+Tab"，空格分隔多个依次按）；clipboard_get / clipboard_set（text）；windows 列出可见窗口；window（windowAction=activate/close/minimize/maximize/restore/move，title 或 handle，move 可带 x,y,width,height）；app 启动（target 程序/命令/URL/文件，args 可选，waitMs 可选）；wait 等待（ms，≤10000）。',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: COMPUTER_ACTIONS, description: '要执行的动作' },
            x: { type: 'integer', description: 'x 坐标（move/click/drag 起点/scroll 可选/window move）' },
            y: { type: 'integer', description: 'y 坐标（move/click/drag 起点/scroll 可选/window move）' },
            toX: { type: 'integer', description: 'drag 终点 x 坐标' },
            toY: { type: 'integer', description: 'drag 终点 y 坐标' },
            button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标按键，默认 left' },
            count: { type: 'integer', description: '点击次数 1~3，默认 1' },
            seconds: { type: 'number', description: 'drag 持续时间（秒），默认 0.5' },
            delta: { type: 'integer', description: 'scroll 滚轮格数，正数向上、负数向下' },
            text: { type: 'string', description: 'type 要输入的文字 / clipboard_set 要写入的文本' },
            keys: { type: 'string', description: 'key 要按的键，如 Enter、Tab、Esc、Ctrl+A、Ctrl+Shift+S、Alt+F4、Win+R；空格分隔多个依次按' },
            title: { type: 'string', description: 'window 目标窗口标题片段' },
            handle: { type: 'integer', description: 'window 目标窗口句柄（windows 返回的句柄，和 title 二选一）' },
            windowAction: { type: 'string', enum: ['activate', 'close', 'minimize', 'maximize', 'restore', 'move'], description: 'window 动作，默认 activate' },
            width: { type: 'integer', description: 'window move 的宽度' },
            height: { type: 'integer', description: 'window move 的高度' },
            target: { type: 'string', description: 'app 启动的程序路径、命令、URL 或文件路径' },
            args: { description: 'app 启动参数（字符串或字符串数组，可选）' },
            cwd: { type: 'string', description: 'app 工作目录（相对工作区，默认限工作区内，越权会弹窗申请提权，可选）' },
            waitMs: { type: 'integer', description: 'app 启动后等待毫秒数（≤10000），或 wait 的等待毫秒数' },
            ms: { type: 'integer', description: 'wait 等待毫秒数（≤10000）' },
            screen: { type: 'integer', description: 'screenshot 或 record 显示器序号（从 1 开始，默认主屏）' },
            region: { type: 'object', description: 'screenshot 截取区域 {x,y,width,height}（也兼容数组 [x,y,width,height]；屏幕像素，可选）', properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } } },
            path: { type: 'string', description: 'screenshot 保存 PNG 的路径 / record 保存 GIF 的路径（相对工作区，可选）' },
            durationSec: { type: 'number', description: 'record 录制时长（秒，1～15，默认 3）' },
            fps: { type: 'integer', description: 'record 每秒帧数（1～5，默认 2）' },
          },
        },
      },
    },
    async run(args, callOpts = {}) {
      const action = String(args.action || '').trim().toLowerCase()
      if (!COMPUTER_ACTIONS.includes(action)) {
        return `电脑操控失败：未知 action「${action}」；可用 action：${COMPUTER_ACTIONS.join(' / ')}`
      }
      const actionLabel = COMPUTER_ACTION_LABELS[action] || action
      const confirmText = String(args.target || args.title || args.path || '').trim()
        || (args.x !== undefined || args.y !== undefined ? `屏幕坐标 (${args.x ?? '当前'}, ${args.y ?? '当前'})` : '')
      const approved = await access.confirmComputer({
        tool: 'computer',
        action: `控制电脑：${actionLabel}`,
        target: confirmText || '本机桌面',
        detail: `助手请求控制你的电脑：${actionLabel}\n参数：${JSON.stringify(args).slice(0, 900)}`,
      })
      if (!approved) {
        return `电脑操控被拒绝：用户未允许控制电脑（${actionLabel}）。请向用户说明需要控制电脑完成的操作并等待确认，不要重复调用 computer。`
      }
      const req = { action }
      for (const key of ['x', 'y', 'toX', 'toY', 'button', 'count', 'seconds', 'delta', 'text', 'keys', 'title', 'handle', 'windowAction', 'target', 'args', 'waitMs', 'screen', 'ms', 'width', 'height', 'durationSec', 'fps']) {
        if (args[key] !== undefined) req[key] = args[key]
      }
      if (action === 'screenshot' || action === 'record') {
        let savePath
        if (args.path) {
          const r = resolveToolPath(workspaceDir, args.path)
          if (isRuntimeStatePath(r.abs) || (access.automation && isSelfAssetPath(r.abs))) {
            return `电脑操控失败：自动化任务硬底线保护，禁止把截图/录屏写入程序自身文件或核心数据：${r.abs}`
          }
          if (!r.inside) {
            const ok = await access.ensure({ tool: 'computer', action: action === 'record' ? '把录屏保存到工作区外' : '把截图保存到工作区外', target: r.abs, detail: `${action === 'record' ? '录屏' : '截图'}保存路径：${r.abs}` })
            if (!ok) return `电脑操控失败：${access.denied('computer', action === 'record' ? '保存录屏到' : '保存截图到', r.abs)}`
          }
          savePath = r.abs
        } else if (action === 'screenshot') {
          savePath = options.tempDir
            ? join(options.tempDir, `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
            : join(DATA_DIR, 'computer', 'shots', `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
        } else {
          savePath = options.tempDir
            ? join(options.tempDir, `rec-${new Date().toISOString().replace(/[:.]/g, '-')}.gif`)
            : join(DATA_DIR, 'computer', 'recordings', `rec-${new Date().toISOString().replace(/[:.]/g, '-')}.gif`)
        }
        mkdirSync(dirname(savePath), { recursive: true })
        req.path = savePath
        if (action === 'screenshot' && args.region) {
          if (Array.isArray(args.region) && args.region.length >= 4) {
            req.region = { x: Number(args.region[0]) || 0, y: Number(args.region[1]) || 0, width: Number(args.region[2]) || 0, height: Number(args.region[3]) || 0 }
          } else if (typeof args.region === 'object') {
            req.region = { x: Number(args.region.x) || 0, y: Number(args.region.y) || 0, width: Number(args.region.width) || 0, height: Number(args.region.height) || 0 }
          }
        }
      }
      if (action === 'app' && args.cwd) {
        const { abs, inside } = resolveToolPath(workspaceDir, args.cwd)
        if (access.automation && (isSelfAssetPath(abs) || isRuntimeStatePath(abs))) {
          return `电脑操控失败：自动化任务硬底线保护，禁止把程序工作目录指向程序自身或核心数据：${abs}`
        }
        if (!inside) {
          const ok = await access.ensure({ tool: 'computer', action: '把启动程序的工作目录设在工作区外', target: abs, detail: `启动程序工作目录：${abs}` })
          if (!ok) return `电脑操控失败：${access.denied('computer', '把工作目录设到', abs)}`
        }
        req.cwd = abs
      }
      if (action === 'app' && access.automation) {
        const rawTarget = String(args.target || '')
        const rawArgs = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [String(args.args || '')]
        const argText = rawArgs.join(' ')
        if (/[\r\n\0]/.test(rawTarget) || rawArgs.some((x) => /[\r\n\0]/.test(x))) {
          return `电脑操控失败：自动化任务硬底线保护（禁止换行或控制字符注入），禁止启动该程序或参数：${rawTarget.slice(0, 120)}`
        }
        const target = rawTarget.trim()
        let normalizedTarget = target.replace(/^["']+|["']+$/g, '').replace(/[. ]+$/g, '')
        const finalPart = normalizedTarget.split(/[\\/]/).pop() || ''
        if (finalPart.includes(':')) {
          return `电脑操控失败：自动化任务硬底线保护（禁止备用数据流或冒号路径），禁止启动：${target}`
        }
        let realTarget = normalizedTarget
        try { if (existsSync(normalizedTarget)) realTarget = realPathOf(normalizedTarget) } catch { /* 解析失败按原文本判定 */ }
        for (const candidate of [finalPart, realTarget.split(/[\\/]/).pop() || '']) {
          const base = candidate.toLowerCase().replace(/[. ]+$/g, '')
          const stem = base.replace(/\.(?:exe|com)$/i, '')
          if (SCRIPT_HOST_EXTS.has(extname(base))) {
            return `电脑操控失败：自动化任务硬底线保护（禁止直接执行脚本或快捷方式），禁止启动：${target}`
          }
          if (INTERPRETER_HOSTS.has(stem) || INTERPRETER_HOSTS.has(base)) {
            return `电脑操控失败：自动化任务硬底线保护（禁止启动解释器或脚本宿主），禁止启动：${target}`
          }
        }
        const reason = automationHardBlockReason(normalizedTarget, req.cwd || workspaceDir)
          || automationHardBlockReason(`${normalizedTarget} ${argText}`, req.cwd || workspaceDir)
        if (reason) return `电脑操控失败：自动化任务硬底线保护（${reason}），禁止启动该程序或参数：${target}`
      }
      if (access.automation && ['type', 'key'].includes(action)) {
        return '电脑操控被拒绝：自动化任务硬底线保护——自动化模式禁止模拟键盘输入（输入可被拆分成多步绕过命令检查），请改用可审计的文件或命令工具完成任务。'
      }
      if (access.automation && action === 'clipboard_set') {
        const inputText = String(args.text || '')
        const reason = automationHardBlockReason(inputText, workspaceDir)
        if (reason) return `电脑操控失败：自动化任务硬底线保护（${reason}），禁止通过键鼠或剪贴板输入该内容。`
      }
      if (action === 'app' && !access.full && !access.automation) {
        const target = String(args.target || '').trim()
        const argText = Array.isArray(args.args) ? args.args.map((x) => String(x)).join(' ') : String(args.args || '')
        const exeLike = /\.(?:exe|cmd|bat|ps1|com|msc|vbs|scr|psm1|lnk)$/i.test(target)
          || /^(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(target)
        if (exeLike || isDangerousCommand(target, workspaceDir) || isDangerousCommand(argText, workspaceDir)) {
          const ok = await access.ensure({ tool: 'computer', action: '启动可执行程序或脚本', target, detail: `启动程序：${target}\n参数：${argText.slice(0, 600)}` })
          if (!ok) return `电脑操控失败：${access.denied('computer', '启动程序', target)}`
        }
      }
      const r = await runComputer(req, { env: tempEnvOf(options), signal: callOpts.signal || options.signal, secretEnvNames: options.secretEnvNames })
      if (!r || !r.ok) return `电脑操控失败：${(r && r.error) || '未知错误'}`
      if (action === 'clipboard_get') return r.text ? `剪贴板文本：\n${r.text}` : '剪贴板没有文本内容'
      const text = String(r.message || '完成')
      const images = (Array.isArray(r.images) ? r.images : []).filter((u) => typeof u === 'string' && u.startsWith('data:image/'))
      return images.length ? { text, images } : text
    },
  }
}

const LOCAL_COMMANDS = ['node', 'npm', 'npx', 'python', 'python3', 'py', 'pwsh', 'powershell', 'git', 'ffmpeg', 'ffprobe', 'magick', 'pandoc', '7z', 'curl', 'wget', 'tar', 'rg', 'jq', 'sqlite3', 'tesseract', 'yt-dlp', 'soffice', 'gswin64c']
const SCRIPT_EXTS = new Set(['.ps1', '.py', '.js', '.mjs', '.cmd', '.bat', '.sh', '.exe'])

function scanLocalCommands() {
  const dirs = String(process.env.PATH || '').split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.ps1'] : ['']
  const found = []
  for (const name of LOCAL_COMMANDS) {
    let hit = ''
    for (const dir of dirs) {
      for (const ext of exts) {
        const p = join(dir, name + ext)
        if (existsSync(p)) { hit = p; break }
      }
      if (hit) break
    }
    if (hit) found.push(`${name}（${hit}）`)
  }
  const bundled = [
    ['随包 node', process.execPath],
    ['随包 pwsh', join(ROOT, 'runtime', 'pwsh', process.platform === 'win32' ? 'pwsh.exe' : 'pwsh')],
  ]
  for (const [label, p] of bundled) {
    if (p && existsSync(p) && !found.some((x) => x.includes(p))) found.unshift(`${label}（${p}）`)
  }
  return found
}

function scanWorkspaceScripts(workspaceDir) {
  const out = []
  const skip = new Set(['node_modules', '.git', '附件', '记录', '输出', '会话'])
  const walk = (dir, depth) => {
    if (out.length >= 30 || depth > 2) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (out.length >= 30) return
      if (skip.has(ent.name)) continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) { if (depth < 2) walk(full, depth + 1) }
      else if (SCRIPT_EXTS.has(extname(ent.name).toLowerCase())) out.push(`${relative(workspaceDir, full).split(sep).join('/')}（${basename(full)}）`)
    }
  }
  if (workspaceDir && existsSync(workspaceDir)) walk(workspaceDir, 1)
  return out
}

/** 内置测试执行计划：命令与工作目录完全由代码固定（项目根 + 随包 node --test），可选的 testFile 只允许 test/ 下已存在的测试文件名。 */
export function buildProjectTestPlan(testFile = '') {
  const bundled = join(ROOT, 'runtime', 'node', 'node.exe')
  const nodeExe = existsSync(bundled) ? bundled : process.execPath
  const q = (s) => String(s).replace(/'/g, "''")
  const raw = String(testFile || '').trim().replace(/\\/g, '/')
  let target = ''
  if (!existsSync(join(ROOT, 'test'))) throw new Error('缺少 test 目录，无法运行内置测试')
  if (raw) {
    const m = raw.match(/^(?:test\/)?([A-Za-z0-9_.-]+\.test\.mjs)$/)
    if (!m || m[1].startsWith('.') || m[1].includes('..')) throw new Error('testFile 只允许 test 目录下的单个 *.test.mjs 文件名（如 audit-v3.test.mjs），不能带路径穿越或其他参数')
    if (!existsSync(join(ROOT, 'test', m[1]))) throw new Error(`testFile 不存在：test/${m[1]}`)
    target = `test/${m[1]}`
  }
  return {
    command: target ? `& '${q(nodeExe)}' --test '${q(target)}'` : `& '${q(nodeExe)}' --test`,
    cwd: ROOT, nodeExe, testFile: target,
  }
}

function testSummaryOf(output) {
  const m = {}
  for (const match of String(output || '').matchAll(/^\u2139\s*(tests|pass|fail)\s+(\d+)/gm)) m[match[1]] = Number(match[2])
  if (m.tests == null) {
    const tapPlan = String(output || '').match(/^\s*1\.\.(\d+)\s*$/m)
    if (tapPlan) m.tests = Number(tapPlan[1])
  }
  if (m.tests == null) {
    const hash = String(output || '').match(/^#\s*tests\s+(\d+)\s*$/m)
    if (hash) m.tests = Number(hash[1])
  }
  return m.tests != null ? `tests=${m.tests} pass=${m.pass ?? '?'} fail=${m.fail ?? '?'}` : ''
}

async function defaultRunProjectTests(plan, options = {}, callOpts = {}) {
  let r
  try {
    r = await execPwsh({
      command: plan.command, cwd: plan.cwd, timeoutSec: 300,
      env: safeChildEnv({ TERM: 'dumb', NO_COLOR: '1', ...(tempEnvOf(options) || {}) }, options.secretEnvNames),
      signal: callOpts.signal || options.signal,
    })
  } catch (e) {
    return {
      ok: false, exitCode: null, timedOut: false, aborted: false, ms: 0,
      output: `测试执行出错：${String((e && e.message) || e)}`, kind: 'node-test', command: plan.command, cwd: plan.cwd,
    }
  }
  const output = String(r.output || '').trim()
  const m = {}
  for (const match of output.matchAll(/^\u2139\s*(tests|pass|fail)\s+(\d+)/gm)) m[match[1]] = Number(match[2])
  if (m.tests == null) {
    const tapPlan = output.match(/^\s*1\.\.(\d+)\s*$/m)
    if (tapPlan) m.tests = Number(tapPlan[1])
  }
  if (m.tests == null) {
    const hash = output.match(/^#\s*tests\s+(\d+)\s*$/m)
    if (hash) m.tests = Number(hash[1])
  }
  const testCount = Number.isFinite(m.tests) ? m.tests : 0
  const baseOk = Boolean(r.ok && r.exitCode === 0 && !r.timedOut && !r.aborted)
  return {
    ok: baseOk && testCount > 0,
    exitCode: r.exitCode ?? null, timedOut: Boolean(r.timedOut), aborted: Boolean(r.aborted),
    ms: Number(r.ms) || 0,
    output: baseOk && testCount <= 0 ? `${output}\n未发现任何测试用例（tests=0），不能判定通过。`.trim() : output,
    tests: testCount,
    kind: 'node-test', command: plan.command, cwd: plan.cwd, testFile: plan.testFile || '',
  }
}

async function runProjectTests(options, callOpts, testFile) {
  let plan
  try {
    plan = buildProjectTestPlan(testFile)
  } catch (e) {
    return { error: String((e && e.message) || e) }
  }
  const run = typeof options.testRunner === 'function'
    ? () => options.testRunner(plan, options, callOpts)
    : () => defaultRunProjectTests(plan, options, callOpts)
  const r = await run()
  return r ? { ...r, command: r.command || plan.command, cwd: r.cwd || plan.cwd, testFile: r.testFile || plan.testFile || '' } : r
}

/** 助手自我进化入口：先扫本地 → 再搜网络开源工具 → 最后才创建自定义工具并融入助手；并支持自我修复 BUG。 */
function toolManagerTool(workspaceDir, options, reload, access) {
  const builtinNames = ['knowledge_search', 'read_file', 'list_files', 'write_file', 'delete_file', 'run_powershell', 'computer', 'web_search', 'web_fetch', 'tool_manager', 'load_tools', ...OFFICE_TOOL_NAMES]
  const ownerKey = normalizeOwnerKey(options.toolOwner !== undefined ? options.toolOwner : 'master')
  const ownerLabel = String(options.toolOwner?.label || '').trim() || (ownerKey === 'master' ? '主助手' : ownerKey === 'shared' ? '公共共享' : ownerKey.slice(7))
  const toolTag = (t) => {
    const mine = toolVisibleToOwner(t, ownerKey)
    return `${t.name}（${t.language}｜归属：${t.ownerLabel}｜${mine ? '本助手可直接调用' : '归其他助手所有，本助手不可直接调用'}）：${t.description}`
  }
  return {
    schema: {
      type: 'function',
      function: {
        name: 'tool_manager',
        description:
          '助手自我进化、工具管理与自我修复 BUG。现有工具不够用时按顺序做：1) action=scan_local 扫本地已有（内置工具、已融合工具、工作区脚本、本机命令行）；2) action=search_open 搜网络开源工具（query 搜索关键词，优先可复用、可本地调用的项目；采用前必须先审核源码与来源，确认无恶意行为，不得直接下载运行未经审核的代码）；3) 都没有合适方案才 action=create 创建自定义工具。' +
          '自我修复 BUG：用户反馈软件故障/报错或发现工具缺陷时，先 action=report_bug 登记 title/symptom/steps/error（生成 BUG 编号并采集本机诊断）→ 在权限内定位根因并做最小修复（改源码/配置前先向用户汇报并获确认，用户明确说直接修除外，并补上对应回归测试；安装版程序目录运行期间只读锁定并带哈希基线，不能热改程序文件，源码修复需在源码目录完成并重新打包）→ action=run_tests 运行内置测试 → action=fix_bug 提交 id/rootCause/filesChanged/summary，由运行时自动在项目根执行内置 node --test，全部通过才标记 fixed。有 BUG 必须修完并闭环，不准用环境问题、与本次无关、测试本身问题、建议后续处理等理由跳过或留下失败，安装版与源码版测试差异也要修到全绿；失败保持 open 并返回输出，继续修到通过。fix_bug 不接受模型自填验证命令，不能靠 echo/exit 0 自证。' +
          '经验教训持久化：每次修好 BUG（fix_bug 成功会自动追加）、被用户纠正、踩坑或总结出可复用做法后，必须自己调用 action=record_lesson（title/lesson，可附 rootCause/filesChanged/verification）写入数据目录 经验教训.md，不要只留在对话里；开始相关任务前可用 action=list_lessons 查看已有教训。' +
          `创建/更新会写入数据目录 tools/ 并立即融入${ownerLabel}：自定义工具「谁创建归谁」——当前调用者「${ownerLabel}」创建的工具归${ownerLabel}专属（主助手创建的归主助手，某领域创建的归该领域，重启后保留，其他领域不能误用同名工具）；自定义工具以当前用户完整权限运行，可读写任意目录，普通权限下创建/更新/删除与执行都需要用户确认，自动化模式下禁止创建或执行自定义工具；不得用来修改预设、权限配置或底线规则，自我修复也不得借机改这些；改动 runtime/server/web 等程序自身文件会在 BUG 记录里写入 selfModified 留痕。`,
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['scan_local', 'search_open', 'list', 'create', 'delete', 'report_bug', 'list_bugs', 'run_tests', 'fix_bug', 'record_lesson', 'list_lessons'], description: '要执行的动作' },
            testFile: { type: 'string', description: 'run_tests 可选：只跑 test/ 下单个测试文件名（如 audit-v3.test.mjs），便于快速验证；不传则跑全量内置 node --test。路径与命令由代码校验，不接受任意路径或参数' },
            query: { type: 'string', description: 'search_open 的搜索关键词，例如“pdf 拆分 开源 CLI github”' },
            name: { type: 'string', description: 'create / delete 的工具名（小写字母开头，字母/数字/下划线，3～40 位）' },
            description: { type: 'string', description: 'create 的工具用途说明（模型据此知道何时调用）' },
            parameters: { type: 'object', description: 'create 的工具参数 JSON Schema（type=object，含 properties/required）' },
            language: { type: 'string', enum: ['powershell', 'node'], description: 'create 的脚本语言，默认 powershell' },
            script: { type: 'string', description: 'create 的脚本文本；从环境变量 TY_TOOL_ARGS 读取 JSON 参数（PowerShell: $env:TY_TOOL_ARGS，Node: process.env.TY_TOOL_ARGS），结果打印到标准输出' },
            source: { type: 'string', description: 'create 的复用来源备注（本地已有 / 开源项目地址 / 自写，可选）' },
            title: { type: 'string', description: 'report_bug 的 BUG 标题（一句话说明现象）' },
            symptom: { type: 'string', description: 'report_bug 的故障现象或报错信息' },
            steps: { type: 'string', description: 'report_bug 的复现步骤（可选）' },
            error: { type: 'string', description: 'report_bug 的报错原文/退出码（可选）' },
            id: { type: 'string', description: 'fix_bug 的 BUG 编号（如 bug-xxxx）' },
            rootCause: { type: 'string', description: 'fix_bug / record_lesson 的根因分析' },
            filesChanged: { type: 'string', description: 'fix_bug / record_lesson 的改动文件列表（逗号或换行分隔；命中程序自身文件会记录 selfModified）' },
            summary: { type: 'string', description: 'fix_bug 的修复说明' },
            lesson: { type: 'string', description: 'record_lesson 的经验教训正文（必填，写清根因、正确做法、下次如何避免）' },
          },
        },
      },
    },
    async run(args, callOpts = {}) {
      const action = String(args.action || '').trim().toLowerCase()
      if (access?.automation && (action === 'run_tests' || action === 'fix_bug')) {
        return `执行被拒绝：自动化任务硬底线保护——自动化模式禁止运行内置测试或提交自我修复（测试代码与自我修复可形成任意代码执行），该动作不会自动放行也不会弹窗。请换安全方案继续完成任务。`
      }
      if (action === 'scan_local') {
        const custom = listCustomTools()
        const scripts = scanWorkspaceScripts(workspaceDir)
        const cmds = scanLocalCommands()
        return [
          '【本地已有工具扫描】',
          '1. 内置工具：' + builtinNames.join(' / '),
          '2. 已融合自定义工具（谁创建归谁，只有标注「本助手可直接调用」的可直接调用）：' + (custom.length ? custom.map(toolTag).join('；') : '无'),
          '3. 工作区可复用脚本：' + (scripts.length ? scripts.join('、') : '无'),
          '4. 本机可用命令行：' + (cmds.length ? cmds.join('；') : '仅随包运行时'),
          '',
          '下一步：本地已有能满足需求就直接使用（已融合工具直接调用；本机命令行用 run_powershell 调用，需要反复复用时可用 action=create 封装成薄工具）；本地没有再用 action=search_open 搜网络开源工具；仍没有合适方案才 action=create 自己创建。',
        ].join('\n')
      }
      if (action === 'search_open') {
        const query = String(args.query || '').trim()
        if (!query) return '缺少 query 参数：请给出要找的开源工具关键词（例如“pdf 拆分 开源 CLI github”）。'
        const doSearch = options.web && typeof options.web.search === 'function' ? options.web.search : searchWeb
        try {
          const data = await doSearch(query, { limit: 6 })
          return '【网络开源工具搜索】\n' + formatSearchResults(query, data || { results: [], error: '无返回' }) +
            '\n提示：优先选许可清晰、可离线复用、可本地命令行调用的开源工具；下载或运行前必须先审核源码与来源（来源可信度、代码行为、网络请求、文件/系统权限、依赖脚本与许可），发现混淆、隐蔽外联、窃密、勒索、破坏等行为立即放弃并向用户说明；需要细节用 web_fetch 读项目页；采用后可用 action=create 把调用方式封装成自定义工具融入助手。'
        } catch (e) {
          return `网络开源工具搜索失败（${query}）：${String((e && e.message) || e)}`
        }
      }
      if (action === 'list') {
        const custom = listCustomTools()
        if (!custom.length) return '还没有已融合的自定义工具；可用 action=scan_local 扫本地，再 action=search_open 搜网络开源工具，最后 action=create 创建。'
        return '【已融合的自定义工具】\n' + custom.map((t) => `- ${toolTag(t)}${t.source ? `；来源：${t.source}` : ''}`).join('\n')
      }
      if (action === 'create') {
        if (access?.automation) return '创建被拒绝：自动化任务硬底线保护——自动化模式禁止创建、更新或执行自定义工具（自定义脚本以当前用户完整权限运行，无法静态审计，请改用内置工具与内联安全命令完成任务）。'
        const ok = await access.ensure({ tool: 'tool_manager', action: '创建或更新自定义工具', target: 'data/tools/', detail: '将写入数据目录 tools/ 并立即加载为可执行工具；自定义工具以当前用户完整权限运行，可读写任意目录。' })
        if (!ok) return '权限不足：tool_manager 创建/更新自定义工具被拒绝。自定义工具以当前用户完整权限运行，需要用户确认或「全部权限」。'
        try {
          const saved = saveCustomTool({
            name: args.name, description: args.description, parameters: args.parameters,
            language: args.language, script: args.script, source: args.source,
            owner: ownerKey, ownerLabel,
          })
          reload()
          const req = Array.isArray(saved.entry.parameters?.required) && saved.entry.parameters.required.length
            ? `必填参数：${saved.entry.parameters.required.join('、')}`
            : '参数按 JSON Schema 可选传入'
          return [
            `已${saved.updated ? '覆盖同名自定义工具（已更新）' : '创建'}并融入助手自定义工具「${saved.entry.name}」（${saved.entry.language}）`,
            `用途：${saved.entry.description}`,
            `归属：${ownerLabel}（谁创建归谁：主助手创建的归主助手，某领域创建的归该领域专属，不与其它领域共享同名工具）`,
            `脚本：${saved.scriptPath}`,
            `调用：直接调用函数 ${saved.entry.name}，${req}。`,
            `从现在起仅${ownerLabel}可直接调用本工具（公共共享工具各方均可见），重启后仍保留。本次只新增/更新数据目录 tools/ 下的工具，没有改动预设、权限设置或底线规则。`,
          ].join('\n')
        } catch (e) {
          return `创建自定义工具失败：${String((e && e.message) || e)}`
        }
      }
      if (action === 'delete') {
        if (access?.automation) return '删除被拒绝：自动化任务硬底线保护——自动化模式禁止创建、更新或执行自定义工具。'
        const allowed = await access.ensure({ tool: 'tool_manager', action: '删除自定义工具', target: 'data/tools/', detail: '将删除数据目录 tools/ 中的自定义工具脚本与注册表条目。' })
        if (!allowed) return '权限不足：tool_manager 删除自定义工具被拒绝，需要用户确认或「全部权限」。'
        try {
          const cleanName = String(args.name || '').trim().toLowerCase()
          const ok = deleteCustomTool(cleanName, ownerKey)
          if (!ok) {
            const others = listCustomTools().filter((t) => t.name === cleanName && !toolVisibleToOwner(t, ownerKey))
            if (others.length) return `拒绝删除：自定义工具「${cleanName}」归属于「${others.map((t) => t.ownerLabel).join('、')}」，不归当前助手（${ownerLabel}）所有；只能删除本助手自己创建的工具。`
            return `未找到自定义工具「${cleanName}」（归属：${ownerLabel}），请用 action=list 查看。`
          }
          reload()
          return `已删除归属「${ownerLabel}」的自定义工具「${cleanName}」及其脚本文件（不影响其他归属的同名工具）。`
        } catch (e) {
          return `删除自定义工具失败：${String((e && e.message) || e)}`
        }
      }
      if (action === 'report_bug') {
        try {
          const bug = createBugReport({
            title: args.title, symptom: args.symptom, steps: args.steps, error: args.error,
            diagnostics: { workspaceDir, permissionMode: access?.full ? 'full' : 'workspace' },
          })
          return [
            `已登记 BUG「${bug.id}」：${bug.title}`,
            `状态：${bug.status}`,
            `诊断：应用版本 ${bug.diagnostics.appVersion || '未知'} · Node ${bug.diagnostics.node} · ${bug.diagnostics.platform}/${bug.diagnostics.arch} · 权限 ${bug.diagnostics.permissionMode}`,
            '下一步：定位根因并做最小修复（修改源码/配置前先向用户汇报获确认，用户明确说直接修除外），补上对应回归测试后先 action=run_tests 自检，再调用 action=fix_bug 提交根因、改动文件与 summary；运行时会在项目根自动重跑内置 node --test，全部通过才标记 fixed。必须修到全量通过并闭环，不准找理由留下失败。',
          ].join('\n')
        } catch (e) {
          return `登记 BUG 失败：${String((e && e.message) || e)}`
        }
      }
      if (action === 'list_bugs') {
        const bugs = listBugReports(15)
        if (!bugs.length) return '还没有 BUG 修复记录；可用 action=report_bug 登记现象并进入自我修复流程。'
        return '【BUG 修复记录（最新在前）】\n' + bugs.map((b) => {
          const verify = b.verification ? `；验证：${b.verification.ok ? '通过' : '未通过'}（退出码 ${b.verification.exitCode ?? '—'}）` : ''
          const selfTag = b.selfModified ? '；改动自身文件（selfModified）' : ''
          return `- ${b.id} [${b.status === 'fixed' ? '已修复' : '待修复'}] ${b.title}${b.rootCause ? `；根因：${b.rootCause.slice(0, 120)}` : ''}${verify}${selfTag}`
        }).join('\n')
      }
      if (action === 'run_tests') {
        const testFile = args.testFile || args.filter || args.file || ''
        const r = await runProjectTests(options, callOpts, testFile)
        if (r?.error) return `内置测试未执行：${r.error}`
        const out = String(r.output || '').trim()
        const summary = testSummaryOf(out)
        const head = r.ok
          ? `内置测试通过（退出码 0，用时 ${((Number(r.ms) || 0) / 1000).toFixed(1)} 秒）。`
          : `内置测试未通过（退出码 ${r.exitCode ?? '—'}${r.timedOut ? '，超时' : ''}${r.aborted ? '，已停止' : ''}）。`
        return [
          head,
          `命令：${r.command || '内置 node --test'}（工作目录：${r.cwd || ROOT}；路径由代码固定，不接受模型自填命令${r.testFile ? `；本次只跑 ${r.testFile}` : '；本次全量'}）`,
          summary ? `结果：${summary}` : '',
          `输出：${out ? out.slice(-3000) : '（无输出）'}`,
        ].filter(Boolean).join('\n')
      }
      if (action === 'fix_bug') {
        const id = String(args.id || '').trim()
        const bug = getBugReport(id)
        if (!bug) return `未找到 BUG「${id || '（空）'}」，请先用 action=report_bug 登记或 action=list_bugs 查看编号。`
        const rootCause = String(args.rootCause || '').trim()
        const summary = String(args.summary || '').trim()
        if (!rootCause || !summary) return 'fix_bug 需要 id、rootCause、summary；改动文件请写 filesChanged。验证由运行时自动执行内置 node --test，不接受自填 verifyCommand。'
        const run = await runProjectTests(options, callOpts, '')
        if (run?.error) return `BUG 修复验证未执行：${run.error}`
        const r = run
        const out = String(r.output || '').trim()
        const verification = {
          kind: r.kind || 'node-test',
          command: r.command || '内置 node --test',
          cwd: r.cwd || ROOT,
          ok: Boolean(r.ok),
          exitCode: r.exitCode ?? null,
          timedOut: Boolean(r.timedOut),
          aborted: Boolean(r.aborted),
          ms: Number(r.ms) || 0,
          summary: testSummaryOf(out),
          output: out.slice(-2000),
          at: Date.now(),
        }
        const updated = markBugFixAttempt(id, { rootCause, filesChanged: args.filesChanged, summary, verification })
        if (!verification.ok) {
          return [
            `BUG「${id}」修复验证未通过（内置测试退出码 ${verification.exitCode ?? '—'}${verification.timedOut ? '，超时' : ''}），记录仍保持 open，未标记为已修复。`,
            `测试：${verification.summary || verification.command}（工作目录：${verification.cwd}）`,
            `输出：${out ? out.slice(-1500) : '（无输出）'}`,
            '继续定位修复并补/改回归测试，重新运行 action=run_tests 后再调用 fix_bug，直到全量测试通过并标记 fixed；不准以环境问题、与本次无关、测试本身问题、建议后续处理等理由停手或留下失败，不要假装修好，也不要用自填命令自证。',
          ].join('\n')
        }
        return [
          `BUG「${id}」修复验证通过，已标记 fixed。`,
          `根因：${rootCause.slice(0, 300)}`,
          `修复：${summary.slice(0, 300)}`,
          `改动文件：${(updated?.filesChanged || []).join('、') || '未填写'}${updated?.selfModified ? '（命中程序自身文件，已记录 selfModified）' : ''}`,
          `内置测试：${verification.summary || `退出码 ${verification.exitCode}`}，用时 ${((verification.ms || 0) / 1000).toFixed(1)} 秒`,
          `输出：${out ? out.slice(-800) : '（无输出）'}`,
        ].join('\n')
      }
      if (action === 'record_lesson') {
        try {
          const rec = recordLesson({
            title: args.title, lesson: args.lesson || args.summary, rootCause: args.rootCause,
            filesChanged: args.filesChanged, source: args.source || 'record_lesson', verification: args.verification || '',
          })
          return [
            rec.duplicate ? `该经验教训已存在，未重复写入：${LESSONS_FILE}` : `经验教训已写入持久化文件：${LESSONS_FILE}`,
            `标题：${rec.title}`,
          ].join('\n')
        } catch (e) {
          return `记录经验教训失败：${String((e && e.message) || e)}`
        }
      }
      if (action === 'list_lessons') {
        const text = readLessonsText(6000)
        return text || `还没有经验教训记录（${LESSONS_FILE}）；可用 action=record_lesson 记录。`
      }
      return `未知 action「${action}」；可用 action：scan_local / search_open / list / create / delete / report_bug / list_bugs / run_tests / fix_bug / record_lesson / list_lessons`
    },
  }
}

/** 内置工具集：返回 openai schema 列表与 call(name,args) 执行器（string 或 { text, images }）。
 *  options: { full?: boolean, mode?: 'workspace'|'full', requestPermission?: async (info) => boolean,
 *             web?: { search?: fn, fetch?: fn } 供测试替换网络实现 } */
export function createFileTools(workspaceDir, options = {}) {
  const access = createAccess(workspaceDir, options)
  const callerOwnerKey = normalizeOwnerKey(options.toolOwner !== undefined ? options.toolOwner : 'master')
  let impl = []
  let byName = new Map()
  let openaiSchemas = []
  let visibleCustom = []
  const reload = () => {
    const visible = listCustomTools().filter((t) => toolVisibleToOwner(t, callerOwnerKey)).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)))
    visibleCustom = visible.map((t) => ({ name: t.name, description: t.description || '', owner: normalizeOwnerKey(t.owner), ownerLabel: String(t.ownerLabel || '').trim() || defaultOwnerLabel(normalizeOwnerKey(t.owner)) }))
    const customImpl = visible.map((tool) => ({
      schema: { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters || { type: 'object', properties: {} } } },
      async run(args, callOpts = {}) {
        if (access.automation) return `执行被拒绝：自动化任务硬底线保护——自动化模式禁止执行自定义工具「${tool.name}」（任意脚本以当前用户完整权限运行，无法静态审计）。`
        const allowed = await access.ensure({ tool: tool.name, action: '执行自定义工具', target: tool.scriptPath, detail: `自定义工具「${tool.name}」以当前用户完整权限运行，可读写任意目录、不受工作区限制。` })
        if (!allowed) return `权限不足：自定义工具 ${tool.name} 执行被拒绝（以当前用户完整权限运行），需要用户确认或「全部权限」。`
        const r = await runCustomTool(tool, args, { workspaceDir, tempDir: options.tempDir, signal: callOpts.signal || options.signal, secretEnvNames: options.secretEnvNames })
        return formatCustomToolResult(tool.name, r)
      },
    }))
    impl = [
      ...(options.knowledgeDir ? [knowledgeTool({ knowledgeDir: options.knowledgeDir })] : []),
      readFileTool(workspaceDir, access),
      listFilesTool(workspaceDir, access),
      writeFileTool(workspaceDir, access),
      deleteFileTool(workspaceDir, access, options),
      runPowershellTool(workspaceDir, access, options),
      computerTool(workspaceDir, access, options),
      webSearchTool(options),
      webFetchTool(options),
      ...createOfficeTools({ workspaceDir, access, options, resolveToolPath }),
      toolManagerTool(workspaceDir, options, reload, access),
      ...customImpl,
    ]
    byName = new Map(impl.map((t) => [t.schema.function.name, t]))
    openaiSchemas = impl.map((t) => t.schema)
  }
  reload()
  return {
    get openai() { return openaiSchemas },
    get names() { return openaiSchemas.map((s) => s.function.name) },
    get customTools() { return visibleCustom.map((t) => ({ ...t })) },
    reload,
    async call(name, args, callOpts = {}) {
      const t = byName.get(name)
      if (!t) return `未知工具：${name}`
      return t.run(args && typeof args === 'object' ? args : {}, { signal: callOpts.signal || options.signal })
    },
  }
}

/* ───────── ask_user_question ───────── */

export const ASK_NAME = 'ask_user_question'
const ASK_DESCRIPTION =
  '向用户当面提问：把需要澄清的关键问题做成选项卡，用户点选或自行填写后把答案交回。' +
  '仅在信息缺失且会明显影响结果时使用，一次最多 3 题；每题给可选答案（推荐的放第一个）；同一批里 id 不能重复；' +
  'selected 为空且无 custom 表示用户跳过了该题，按合理默认继续，不要反复追问。'

const ASK_PARAMETERS = {
  type: 'object',
  required: ['questions'],
  properties: {
    questions: {
      type: 'array',
      description: '要问的问题（一次最多 3 题）',
      items: {
        type: 'object',
        required: ['id', 'question'],
        properties: {
          id: { type: 'string', description: '本题标识，同一批里不重复，答案按它回传' },
          question: { type: 'string', description: '直接问用户的话（自包含、口语、不引用内部名称）' },
          header: { type: 'string', description: '短标题（可选）' },
          options: {
            type: 'array',
            description: '可选答案；有推荐项就放第一个',
            items: {
              type: 'object',
              required: ['label'],
              properties: {
                label: { type: 'string', description: '选项短语' },
                description: { type: 'string', description: '一句话说明（可选）' },
              },
            },
          },
          multi_select: { type: 'boolean', description: '是否可多选，默认否' },
        },
      },
    },
  },
}

export function normalizeQuestions(raw) {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const out = []
  for (let i = 0; i < list.length && out.length < 3; i += 1) {
    const q = list[i]
    const question = String((q && q.question) || '').trim()
    if (!question) continue
    const baseId = String((q && q.id) || `q${i + 1}`).trim() || `q${i + 1}`
    let id = baseId
    for (let n = 2; seen.has(id); n += 1) id = `${baseId}_${n}`
    seen.add(id)
    const options = Array.isArray(q && q.options)
      ? q.options.map((o) => ({ label: String((o && o.label) || ''), description: o && o.description ? String(o.description) : '' })).filter((o) => o.label)
      : []
    out.push({ id, header: q && q.header ? String(q.header) : '', question, options, multiSelect: Boolean(q && (q.multi_select || q.multiSelect)) })
  }
  return out
}

export function createAskTool({ waitAnswer }) {
  return {
    openai: { type: 'function', function: { name: ASK_NAME, description: ASK_DESCRIPTION, parameters: ASK_PARAMETERS } },
    async *run(args, { sessionId, callId }) {
      const questions = normalizeQuestions(args && args.questions)
      if (!questions.length) {
        return JSON.stringify({ answers: [], note: '问题列表为空或缺少问题文字，本次未向用户提问。请检查 questions 参数（每项须含非空 question 文本，一次最多 3 题）后重调，或按已有信息继续。' })
      }
      const payload = await waitAnswer(sessionId, callId, questions)
      return JSON.stringify(payload)
    },
  }
}

/* ───────── dispatch_task（主助手派单工具 schema） ───────── */

export const DISPATCH_NAME = 'dispatch_task'
export const DISPATCH_TOOL = {
  type: 'function',
  function: {
    name: DISPATCH_NAME,
    description:
      '把一个自包含的子任务派给对应子领域专员独立执行，并拿回子任务回执（结论、交付文件、状态）。内置 9 个一级大类专家（优先用 id 或大类名，也可传其二级领域名自动归口；旧领域 id/名称会自动归口到合并后的大类）；遇到未内置的专业领域（如烹饪、汽车维修、咖啡烘焙等），直接把该领域名称传给 domain 即可，系统会自动组建同名动态专项专员执行，绝不因领域不在目录而拒绝或卡死；domain 留空时也会自动按任务标题组建动态专员。' +
      '子领域专员看不到当前对话历史，任务单 task 必须写清：背景与目标、具体要求与口径、输入资料（原文或文件绝对路径）、期望产出与格式、交付文件路径。' +
      'approvedExecution 必填：用户已明确确认执行（或直接要求执行、定时任务）传 true；仅让子领域先出计划、尚未获用户确认传 false，子助手工具层会拒绝写入/终端/电脑等执行工具并只返回计划。' +
      '可一次在同轮并行派发多个独立子任务（每个会话最多 8 个，同领域多个子任务也同样并行，不再排队）；' +
      '简单问答、一句话能说清的小事或单个简单 Office/日历文件生成（可直接用 office_*_create / calendar_ics_create）不必派单，直接调用工具或回答即可。',
    parameters: {
      type: 'object',
      required: ['task', 'approvedExecution'],
      properties: {
        domain: { type: 'string', description: '一级大类 id/名称或二级领域名（见系统提示词【子领域目录】），也可直接填任意未内置领域名称（自动生成动态专项专员）；留空按任务标题兜底' },
        title: { type: 'string', description: '子任务标题（10～20 字，概括这份子任务）' },
        task: { type: 'string', description: '完整任务单：背景/目标/具体要求/输入资料/交付物与格式/文件路径' },
        approvedExecution: { type: 'boolean', description: '用户是否已确认执行：确认后为 true；未确认、仅需先出计划为 false' },
      },
    },
  },
}

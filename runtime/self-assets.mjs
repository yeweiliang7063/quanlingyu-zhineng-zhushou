/**
 * 程序自身资产保护：运行时脚本、服务端、前端、预设、配置/密钥、核心数据状态与工具注册表。
 * 自动化模式下对自身资产与核心状态直接硬拒绝；普通仅工作区模式走确认弹窗；
 * 自我修复记录若改动这些文件，写入 selfModified 留痕。
 */
import { isAbsolute, relative, resolve } from 'node:path'
import { DATA_DIR, ROOT } from './paths.mjs'

const PROTECTED_TOP = new Set(['server.mjs', 'start.ps1', 'package.json'])
const PROTECTED_DIRS = ['runtime', 'builtin', 'web', 'shell', 'scripts', 'tools', 'desktop', 'test', 'test-lib']
const RUNTIME_DATA_FILES = new Set(['config.json', 'secrets.dat', 'secrets.json', '.session-token', 'automations.json', 'schedules.json', 'bugs.json'])
const RUNTIME_DATA_DIRS = ['tools', 'sessions', 'subtasks', 'changes']

function insideDir(base, abs) {
  const rel = relative(resolve(String(base || '')).toLowerCase(), resolve(String(abs || '')).toLowerCase()).replace(/\\/g, '/')
  if (!rel) return '.'
  return !rel.startsWith('..') && !isAbsolute(rel) ? rel : ''
}

/** 数据目录中的核心运行状态（密钥、令牌、配置、自动化任务、会话、工具注册表等），文件工具始终不得直接改写。 */
export function isRuntimeStatePath(target) {
  const raw = String(target || '').trim()
  if (!raw) return false
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(ROOT, raw)
  for (const base of [DATA_DIR, resolve(ROOT, 'data')]) {
    const rel = insideDir(base, abs)
    if (!rel) continue
    if (rel === '.') return true
    if (RUNTIME_DATA_FILES.has(rel)) return true
    const top = rel.split('/')[0]
    if (RUNTIME_DATA_DIRS.includes(top)) return true
  }
  return false
}

/** 绝对或相对路径是否命中程序自身资产。 */
export function isSelfAssetPath(target) {
  const raw = String(target || '').trim()
  if (!raw) return false
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(ROOT, raw)
  if (isRuntimeStatePath(abs)) return true
  const relRoot = insideDir(ROOT, abs)
  if (relRoot) {
    if (relRoot === '.') return true
    if (PROTECTED_TOP.has(relRoot)) return true
    const top = relRoot.split('/')[0]
    if (PROTECTED_DIRS.includes(top)) return true
  }
  const relData = insideDir(DATA_DIR, abs)
  if (relData === '.') return true
  if (relData && (relData === 'config.json' || relData === 'secrets.dat' || relData === 'secrets.json' || relData === '.session-token' || relData === 'automations.json' || relData.startsWith('tools/'))) return true
  return false
}

/** 正则转义后的程序根目录字面量（Windows 反斜杠兼容正斜杠）。 */
const ROOT_LITERAL_RE = ROOT
  .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  .replace(/\\\\/g, '[\\\\/]')
export const SELF_ASSET_ROOT_LITERAL_RE = new RegExp(ROOT_LITERAL_RE + String.raw`(?=$|[\\/'"\s);|&])`, 'i')

/** 供命令文本匹配的自身资产路径片段：只认带程序根目录绝对前缀的自身资产路径，不再用裸文件名误伤工作区同名文件。 */
export const SELF_ASSET_TARGET_PATTERN =
  String.raw`(?:` + ROOT_LITERAL_RE + String.raw`[\\/](?:runtime[\\/][^\s"'=;|&)<>]+|server\.mjs|start\.ps1|package\.json|data[\\/](?:config\.json|secrets\.(?:dat|json)|\.session-token|automations\.json|schedules\.json|bugs\.json|(?:tools|sessions|subtasks|changes)[\\/][^\s"'=;|&)<>]*)|builtin[\\/][^\s"'=;|&)<>]+|web[\\/][^\s"'=;|&)<>]+|shell[\\/][^\s"'=;|&)<>]+|scripts[\\/][^\s"'=;|&)<>]+|tools[\\/][^\s"'=;|&)<>]+|desktop[\\/][^\s"'=;|&)<>]+|test-lib[\\/][^\s"'=;|&)<>]+|test[\\/][^\s"'=;|&)<>]+))`

export function isSelfAssetReference(ref) {
  const raw = String(ref || '').trim()
  if (!raw) return false
  return isSelfAssetPath(raw)
}

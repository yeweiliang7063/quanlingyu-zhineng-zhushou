/**
 * 路径约定：工程根、数据目录、内置领域目录与工作区默认位置。
 * 环境变量可覆盖（测试用 TY_DATA_DIR / TY_WORKSPACE_DIR 隔离）。
 */
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DATA_DIR = resolve(process.env.TY_DATA_DIR || join(ROOT, 'data'))
/** 默认端口统一来自 runtime/defaults.json，供服务端、桌面壳与 start.ps1 共用。 */
export const DEFAULT_PORT = (() => {
  try {
    const n = Number(JSON.parse(readFileSync(join(ROOT, 'runtime', 'defaults.json'), 'utf8')).port)
    if (Number.isInteger(n) && n > 0 && n < 65536) return n
  } catch { /* 配置缺失时使用内置兜底 */ }
  return 8790
})()
export const BUILTIN_DIR = join(ROOT, 'builtin')
export const DOMAINS_DIR = join(BUILTIN_DIR, 'domains')
export const WEB_DIR = join(ROOT, 'web')
export const SESSIONS_DIR = join(DATA_DIR, 'sessions')
export const SUBTASKS_DIR = join(DATA_DIR, 'subtasks')
export const CONFIG_FILE = join(DATA_DIR, 'config.json')

const realDefaultWorkspace = join(homedir(), 'Documents', '全领域智能助手工作区')
const isolatedTestWs = Boolean(process.env.NODE_TEST_CONTEXT) && !process.env.TY_WORKSPACE_DIR

/** 工作区默认位置：会话记录在 <工作区>/记录，交付文件在 <工作区>/输出。 */
export const DEFAULT_WORKSPACE_DIR = resolve(
  process.env.TY_WORKSPACE_DIR || (isolatedTestWs ? join(tmpdir(), `ty-test-ws-${process.pid}`) : realDefaultWorkspace),
)
if (isolatedTestWs) {
  process.on('exit', () => { try { rmSync(DEFAULT_WORKSPACE_DIR, { recursive: true, force: true }) } catch { /* 忽略 */ } })
}
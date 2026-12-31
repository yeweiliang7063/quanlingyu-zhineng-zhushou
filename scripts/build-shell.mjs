/**
 * 生成全领域智能助手桌面壳：desktop\全领域智能助手.exe
 * 复用本机已装的 Electron 运行时（默认从候选目录里第一个存在的取，可用 --donor 指定），不联网下载。
 * 壳源码在 shell\，每次构建覆盖到 desktop\resources\app。
 * 用法：node scripts\build-shell.mjs [--donor <Electron 来源目录>] [--out <输出目录>]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const DONORS = ['D:\\中医岐黄源码\\desktop', 'D:\\中医经方学习版']
const donor = resolve(argOf('--donor', '') || DONORS.find((p) => existsSync(p)) || DONORS[0])
const out = resolve(argOf('--out', join(root, 'desktop')))
const appSrc = join(root, 'shell')
const appOut = join(out, 'resources', 'app')
const EXE_NAME = '全领域智能助手.exe'
const DONOR_EXE_CANDIDATES = ['electron.exe', '中医经方学习版.exe', EXE_NAME]
const SKIP_FILE = [/^unins/i, /^license\.dat$/i, /^config\.json$/i, /^tcm-config\.json$/i, /^免责声明/i, /^商业授权说明/i, /^debug\.log$/i, /^.*\.bak$/i]

const REQUIRED_SHELL_FILES = ['package.json', 'main.mjs', 'preload.cjs', 'mdstudio-window.mjs', 'registry-openwith.mjs', 'splash.html']
const pkg = JSON.parse(readFileSync(join(appSrc, 'package.json'), 'utf8'))

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

if (!existsSync(donor)) fail(`找不到 Electron 来源目录：${donor}（可用 --donor 指定）`)
const donorEntries = readdirSync(donor, { withFileTypes: true })
const donorExe = DONOR_EXE_CANDIDATES.map((name) => donorEntries.find((e) => e.isFile() && e.name === name)).find(Boolean)
  || donorEntries.find((e) => e.isFile() && e.name.toLowerCase().endsWith('.exe') && !/^unins/i.test(e.name))
if (!donorExe) fail(`来源目录里没找到 Electron 可执行文件：${donor}`)

mkdirSync(appOut, { recursive: true })

// 1. Electron 运行时文件（exe 单独改名处理，resources 不搬来源目录的）
let copied = 0
for (const entry of donorEntries) {
  const src = join(donor, entry.name)
  if (entry.isDirectory()) {
    if (entry.name !== 'locales') continue
    cpSync(src, join(out, 'locales'), { recursive: true, force: true })
    continue
  }
  if (entry.name.toLowerCase().endsWith('.exe') || SKIP_FILE.some((re) => re.test(entry.name))) continue
  cpSync(src, join(out, entry.name), { force: true })
  copied++
}

// 2. 主程序改名
try {
  cpSync(join(donor, donorExe.name), join(out, EXE_NAME), { force: true })
} catch (err) {
  fail(`写入 ${EXE_NAME} 失败（若正在运行请先关闭）：${err.message}`)
}

// 3. 写入图标与版本信息（rcedit 在 %LOCALAPPDATA%\qihuang-tools 下，可用 RCEEDIT 环境变量覆盖）
const rcedit = process.env.RCEEDIT || join(process.env.LOCALAPPDATA || '', 'qihuang-tools', 'rcedit-x64.exe')
const icon = join(root, 'icon.ico')
if (existsSync(rcedit) && existsSync(icon)) {
  const args = [
    join(out, EXE_NAME),
    '--set-icon', icon,
    '--set-file-version', `${pkg.version}.0`,
    '--set-product-version', pkg.version,
    '--set-version-string', 'ProductName', '全领域智能助手',
    '--set-version-string', 'FileDescription', '全领域智能助手 · 全领域工作助手',
    '--set-version-string', 'OriginalFilename', EXE_NAME,
    '--set-version-string', 'InternalName', pkg.name,
  ]
  let r = null
  for (let attempt = 0; attempt < 3; attempt++) {
    r = spawnSync(rcedit, args, { encoding: 'utf8' })
    if (r.status === 0) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800)
  }
  if (r.status !== 0) fail(`rcedit 写入图标/版本信息失败：${r.stderr || r.stdout || r.error}`)
} else {
  console.warn('提示：未找到 rcedit 或 icon.ico，已跳过图标/版本信息写入')
}

// 4. 覆盖壳源码（先校验必需文件，再整目录同步，避免新增文件漏拷；清掉旧 debug.log 垃圾）
for (const name of REQUIRED_SHELL_FILES) if (!existsSync(join(appSrc, name))) fail(`缺少壳源码文件：${join(appSrc, name)}`)
try { rmSync(join(out, 'debug.log'), { force: true }) } catch {}
rmSync(appOut, { recursive: true, force: true })
mkdirSync(appOut, { recursive: true })
for (const entry of readdirSync(appSrc, { withFileTypes: true })) {
  cpSync(join(appSrc, entry.name), join(appOut, entry.name), { recursive: true, force: true })
}

const exeStat = statSync(join(out, EXE_NAME))
console.log(`桌面壳已生成：${join(out, EXE_NAME)}（${(exeStat.size / 1048576).toFixed(1)} MB，运行时文件 ${copied} 个，Electron ${readFileSync(join(out, 'version'), 'utf8').trim()}）`)
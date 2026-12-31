import { resolvePwsh } from '../../../../runtime/terminal.mjs'
import * as deliver from '../../../../runtime/domain-deliverables.mjs'
import { readFileSync as __readArgsFile } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
const wsDir = () => process.env.TY_WORKSPACE || process.cwd()

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.tmp', '.cache', 'coverage', '__pycache__'])
const SECRET_FILE_RE = /secrets\.(dat|json)|\.session-token|\.server\.lock/i

function safeWsPath(p) {
  const ws = process.env.TY_WORKSPACE || process.cwd()
  const abs = path.resolve(ws, String(p || '.'))
  const rel = path.relative(ws, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径超出工作区范围：${p}`)
  if (SECRET_FILE_RE.test(rel)) throw new Error('禁止读取密钥或令牌文件')
  return abs
}

function collectFiles(rootAbs, maxFiles = 5000) {
  const out = []
  function walk(dir) {
    if (out.length >= maxFiles) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    for (const e of entries) {
      if (out.length >= maxFiles) return
      if (e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full); continue }
      if (e.isFile() && !SECRET_FILE_RE.test(e.name)) out.push(full)
    }
  }
  if (existsSync(rootAbs) && statSync(rootAbs).isDirectory()) walk(rootAbs)
  return out
}

const escapeReg = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function writeFileAtomic(target, text, hasBom) {
  const tmp = path.join(path.dirname(target), `.ty-edit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.tmp`)
  try {
    writeFileSync(tmp, (hasBom ? '\uFEFF' : '') + text, 'utf8')
    renameSync(tmp, target)
  } catch (e) {
    try { if (existsSync(tmp)) rmSync(tmp, { force: true }) } catch { /* 忽略临时文件清理异常 */ }
    throw e
  }
}

let cachedPython = null
function findPython() {
  if (cachedPython !== null) return cachedPython || null
  cachedPython = ''
  if (process.platform === 'win32') {
    const w = spawnSync('where.exe', ['python'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    for (const line of String(w.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (!/\\WindowsApps\\/i.test(line) && existsSync(line)) { cachedPython = line; break }
    }
  }
  return cachedPython || null
}

const handlers = {
...(() => {

    function syntaxCheck(a) {
      const paths = Array.isArray(a.paths) ? a.paths : a.path ? [a.path] : []
      if (!paths.length) throw new Error('paths 不能为空（支持 .js/.mjs/.cjs/.json/.ps1/.psm1/.psd1/.py/.ts 文件路径数组）')
      const list = paths.slice(0, 50).map((p) => ({ p: String(p), abs: safeWsPath(p) }))
      const psMap = new Map()
      const psTargets = list.filter(({ abs, p }) => /\.(ps1|psm1|psd1)$/i.test(p) && existsSync(abs))
      if (psTargets.length) {
        const script = "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; $files = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TY_PS_CHECK_FILES)) | ConvertFrom-Json; foreach ($f in $files) { $t = $null; $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile([string]$f, [ref]$t, [ref]$e); if ($e.Count -eq 0) { Write-Output ('OK' + [char]9 + $f) } else { $msg = (($e | Select-Object -First 3 | ForEach-Object { 'L' + $_.Extent.StartLineNumber + ':' + $_.Extent.StartColumnNumber + ' ' + $_.Message }) -join ' | '); Write-Output ('ERR' + [char]9 + $f + [char]9 + $msg) } }"
        const encoded = Buffer.from(script, 'utf16le').toString('base64')
        const b64 = Buffer.from(JSON.stringify(psTargets.map((x) => x.abs)), 'utf8').toString('base64')
        const r = spawnSync(resolvePwsh().path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
          encoding: 'utf8', timeout: 25000, windowsHide: true,
          env: { SystemRoot: process.env.SystemRoot || '', TEMP: process.env.TEMP || '', TMP: process.env.TMP || '', LOCALAPPDATA: process.env.LOCALAPPDATA || '', USERPROFILE: process.env.USERPROFILE || '', PATH: process.env.PATH || '', TY_PS_CHECK_FILES: b64 },
        })
        for (const line of String(r.stdout || '').split(/\r?\n/)) {
          const parts = line.split('\t')
          if (parts.length >= 2) psMap.set(path.resolve(parts[1]), parts[0] === 'OK' ? 'pass' : (parts.slice(2).join('\t').trim() || '语法错误'))
        }
      }
      const out = []
      for (const { p, abs } of list) {
        if (!existsSync(abs) || !statSync(abs).isFile()) { out.push(`- ${p}：未找到文件`); continue }
        if (/\.(js|mjs|cjs)$/i.test(p)) {
          const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 15000, windowsHide: true })
          if (r.status === 0) out.push(`- [通过] ${p}`)
          else out.push(`- [语法错误] ${p}：${String(r.stderr || r.stdout || '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 4).join(' | ')}`)
        } else if (/\.json$/i.test(p)) {
          try { JSON.parse(readFileSync(abs, 'utf8').replace(/^\uFEFF/, '')); out.push(`- [通过] ${p}（JSON）`) } catch (e) { out.push(`- [语法错误] ${p}（JSON）：${e.message}`) }
        } else if (/\.(ps1|psm1|psd1)$/i.test(p)) {
          const res = psMap.get(path.resolve(abs))
          if (res === 'pass') out.push(`- [通过] ${p}（PowerShell 语法树）`)
          else if (res) out.push(`- [语法错误] ${p}（PowerShell）：${String(res).replace(/\r?\n/g, ' ')}`)
          else out.push(`- ${p}：未完成解析（本机 pwsh 调用失败或无输出）`)
        } else if (/\.py$/i.test(p)) {
          const py = findPython()
          if (!py) { out.push(`- ${p}：跳过（本机未找到非商店占位的 Python 解释器）`); continue }
          const r = spawnSync(py, ['-c', 'import ast,sys\nwith open(sys.argv[1], encoding="utf-8-sig") as f: ast.parse(f.read(), filename=sys.argv[1])', abs], { encoding: 'utf8', timeout: 15000, windowsHide: true })
          if (r.status === 0) out.push(`- [通过] ${p}（Python AST）`)
          else {
            const errLines = String(r.stderr || '').split(/\r?\n/).filter((l) => l.trim())
            out.push(`- [语法错误] ${p}：${errLines.filter((l) => /line \d+|Error/.test(l)).slice(-3).join(' | ') || errLines.slice(-3).join(' | ')}`)
          }
        } else if (/\.ts$/i.test(p)) {
          const tscJs = path.join(wsDir(), 'node_modules', 'typescript', 'bin', 'tsc')
          if (!existsSync(tscJs)) { out.push(`- ${p}：跳过（工作区未本地安装 typescript，未离线查 .ts 语法）`); continue }
          const r = spawnSync(process.execPath, [tscJs, '--noEmit', '--skipLibCheck', '--target', 'es2022', '--module', 'esnext', abs], { encoding: 'utf8', timeout: 30000, windowsHide: true })
          if (r.status === 0) out.push(`- [通过] ${p}（tsc --noEmit）`)
          else out.push(`- [语法错误] ${p}：${String(r.stdout || r.stderr || '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 5).join(' | ')}`)
        } else out.push(`- ${p}：跳过（支持 .js/.mjs/.cjs/.json/.ps1/.psm1/.psd1/.py/.ts）`)
      }
      return out.join('\n')
    }

    function symbolScan(a) {
      const root = safeWsPath(a.path || '.')
      const kw = String(a.keyword || '').trim().toLowerCase()
      const maxResults = Math.min(500, Math.max(10, Number(a.maxResults) || 100))
      const exts = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.ps1'])
      const skipDirs = new Set(['node_modules', '.git', '.tmp', 'data', 'dist'])
      const files = []
      function walk(dir) {
        if (files.length >= 500) return
        let entries = []
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          if (files.length >= 500) return
          if (e.isSymbolicLink()) continue
          const full = path.join(dir, e.name)
          if (e.isDirectory()) { if (!skipDirs.has(e.name)) walk(full); continue }
          if (exts.has(path.extname(e.name).toLowerCase()) && statSync(full).size <= 1024 * 1024) files.push(full)
        }
      }
      if (existsSync(root) && statSync(root).isFile()) files.push(root)
      else walk(root)
      const patterns = [
        { type: 'function', re: /^\s*(?:export\s+(?:async\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/ },
        { type: 'class', re: /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/ },
        { type: 'const/export', re: /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(|function|async|[A-Za-z_$][\w$]*\s*=>)/ },
        { type: 'py-def/class', re: /^\s*(?:async\s+def|def|class)\s+([A-Za-z_][\w]*)/ },
        { type: 'ps-function', re: /^\s*function\s+([A-Za-z_-][\w-]*)/i },
      ]
      const wsRoot = process.env.TY_WORKSPACE || process.cwd()
      const hits = []
      for (const f of files) {
        let text = ''
        try { text = readFileSync(f, 'utf8') } catch { continue }
        const rel = path.relative(wsRoot, f).replace(/\\/g, '/')
        const lines = text.split(/\r?\n/)
        for (let i = 0; i < lines.length; i += 1) {
          for (const p of patterns) {
            const m = lines[i].match(p.re)
            if (!m) continue
            if (kw && !m[1].toLowerCase().includes(kw) && !rel.toLowerCase().includes(kw)) break
            hits.push(`- ${rel}:${i + 1} | ${p.type} | ${m[1]}`)
            break
          }
          if (hits.length >= maxResults) break
        }
        if (hits.length >= maxResults) break
      }
      return [`扫描源码文件数：${files.length}${kw ? `，过滤关键字：${kw}` : ''}，命中符号定义：${hits.length}${hits.length >= maxResults ? '（已达上限截断）' : ''}`, '', ...(hits.length ? hits : ['未匹配到符号定义'])].join('\n')
    }
    return { code_syntax_check: syntaxCheck, code_symbol_scan: symbolScan }
  })(),
  code_diff_apply: (a) => deliver.codeDiffApply(a, wsDir()),
...(() => {
    function steelConcrete(a) {
      const out = []
      if (Array.isArray(a.steelBars) && a.steelBars.length) {
        const rows = []
        let totalKg = 0
        for (const b of a.steelBars) {
          const d = Number(b.diameterMm), len = Number(b.lengthM), n = Number(b.count)
          if (!(d > 0 && len > 0 && n > 0)) throw new Error('steelBars 中 diameterMm、lengthM、count 必须为正数')
          const unitW = 0.0061654 * d * d
          const w = unitW * len * n
          totalKg += w
          rows.push(`| Φ${d} | ${len} | ${n} | ${unitW.toFixed(3)} | ${w.toFixed(1)} |`)
        }
        out.push('### 钢筋理论重量估算（公式：单重 kg/m = 0.0061654 × 直径mm²，未扣弯曲/搭接调整，结算以图纸翻样为准）',
          '| 规格 | 单根长度(m) | 根数 | 理论米重(kg/m) | 总重量(kg) |', '|---|---|---|---|---|', ...rows,
          `- **钢筋合计**：${totalKg.toFixed(1)} kg（约 ${(totalKg / 1000).toFixed(3)} 吨）`)
      }
      if (Array.isArray(a.concrete) && a.concrete.length) {
        const rows = []
        let sumNet = 0, sumGross = 0
        for (const c of a.concrete) {
          const l = Number(c.lengthM), w = Number(c.widthM), h = Number(c.heightM)
          if (!(l > 0 && w > 0 && h > 0)) throw new Error('concrete 中 lengthM、widthM、heightM 必须为正数')
          const loss = Number(c.wasteRate) || 0
          if (loss < 0 || loss > 0.5) throw new Error('损耗率 wasteRate 应在 0～0.5 之间（小数，如 3% 填 0.03）')
          const net = l * w * h
          const gross = net * (1 + loss)
          sumNet += net; sumGross += gross
          rows.push(`| ${l}×${w}×${h} | ${net.toFixed(2)} | ${(loss * 100).toFixed(1)}% | ${gross.toFixed(2)} |`)
        }
        out.push('### 混凝土方量计算', '| 长×宽×高(m) | 净体积(m³) | 损耗率 | 含损耗采购方量(m³) |', '|---|---|---|---|', ...rows,
          `- **混凝土合计**：净体积 ${sumNet.toFixed(2)} m³，含损耗建议备料 ${sumGross.toFixed(2)} m³`)
      }
      if (!out.length) throw new Error('请提供 steelBars 或 concrete 数组')
      return out.join('\n\n')
    }

    function powerCalc(a) {
      const p = Number(a.powerKw)
      if (!(p > 0)) throw new Error('powerKw（功率，kW）必须大于 0')
      const phase = Number(a.phase) === 1 ? 1 : 3
      const u = Number(a.voltageV) > 0 ? Number(a.voltageV) : (phase === 3 ? 380 : 220)
      const pf = Number(a.powerFactor) > 0 && Number(a.powerFactor) <= 1 ? Number(a.powerFactor) : 0.85
      const sf = Number(a.safetyFactor) > 0 ? Number(a.safetyFactor) : 1.25
      const current = phase === 3 ? (p * 1000) / (Math.sqrt(3) * u * pf) : (p * 1000) / (u * pf)
      const designCurrent = current * sf
      return [
        `- 负载有功功率：${p} kW，接线制：${phase === 3 ? '三相交流' : '单相交流'}，电压 U = ${u} V，功率因数 cosφ = ${pf}，安全系数 = ${sf}`,
        `- 计算公式：${phase === 3 ? 'I = P × 1000 / (√3 × U × cosφ)' : 'I = P × 1000 / (U × cosφ)'} = ${current.toFixed(2)} A`,
        `- **运行电流估算**：${current.toFixed(2)} A`,
        `- **按安全系数选型参考电流**（I × ${sf}）：${designCurrent.toFixed(2)} A（断路器整定与电缆载流量选型还应结合环境温度、敷设方式及当地电气规范修正，此处为估算参考）`,
      ].join('\n')
    }
    return { engineering_material_calc: steelConcrete, engineering_power_calc: powerCalc }
  })(),
  engineering_boq_sheet: (a) => deliver.engineeringBoqSheet(a, wsDir()),
  code_project_map: (a) => {
    const rawRoot = safeWsPath(a.path || '.')
    if (!existsSync(rawRoot)) throw new Error(`路径不存在：${a.path || '.'}`)
    const root = statSync(rawRoot).isDirectory() ? rawRoot : path.dirname(rawRoot)
    const ws = process.env.TY_WORKSPACE || process.cwd()
    const maxDepth = Math.min(6, Math.max(1, Number(a.maxDepth) || 3))
    const maxEntries = Math.min(800, Math.max(20, Number(a.maxEntries) || 200))
    const lines = [`目录树根：${path.relative(ws, root).replace(/\\/g, '/') || '.'}（深度上限 ${maxDepth}）`]
    let used = 0, truncated = false
    function walkTree(dir, depth) {
      if (truncated) return
      let entries = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
          .filter((e) => !e.isSymbolicLink() && (e.isDirectory() ? !SKIP_DIRS.has(e.name) : !SECRET_FILE_RE.test(e.name)))
          .sort((x, y) => (x.isDirectory() === y.isDirectory() ? x.name.localeCompare(y.name) : x.isDirectory() ? -1 : 1))
      } catch { return }
      for (const e of entries) {
        if (used >= maxEntries) { truncated = true; lines.push(`${'  '.repeat(depth)}…（达到条目上限 ${maxEntries} 已截断）`); return }
        used += 1
        const prefix = `${'  '.repeat(depth)}- `
        if (e.isDirectory()) {
          lines.push(`${prefix}${e.name}/`)
          if (depth + 1 < maxDepth) walkTree(path.join(dir, e.name), depth + 1)
          else lines.push(`${'  '.repeat(depth + 1)}…（子项略）`)
        } else lines.push(`${prefix}${e.name}`)
      }
    }
    walkTree(root, 1)

    const manifestNotes = []
    const pjPath = path.join(root, 'package.json')
    if (existsSync(pjPath)) {
      try {
        const pj = JSON.parse(readFileSync(pjPath, 'utf8'))
        const fmtDeps = (obj) => Object.entries(obj || {}).slice(0, 30).map(([k, v]) => `${k}@${v}`).join(', ')
        manifestNotes.push(`package.json：name=${pj.name || '-'} version=${pj.version || '-'} type=${pj.type || '-'} main=${pj.main || '-'}`)
        const scripts = Object.entries(pj.scripts || {}).slice(0, 20)
        if (scripts.length) manifestNotes.push('npm scripts：\n' + scripts.map(([k, v]) => `  - ${k}: ${v}`).join('\n'))
        if (Object.keys(pj.dependencies || {}).length) manifestNotes.push(`dependencies（前30）：${fmtDeps(pj.dependencies)}`)
        if (Object.keys(pj.devDependencies || {}).length) manifestNotes.push(`devDependencies（前30）：${fmtDeps(pj.devDependencies)}`)
      } catch (e) { manifestNotes.push(`package.json 解析失败：${e.message}`) }
    }
    for (const fname of ['requirements.txt', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'composer.json']) {
      const fp = path.join(root, fname)
      if (!existsSync(fp)) continue
      const body = readFileSync(fp, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#')).slice(0, 20)
      manifestNotes.push(`${fname}（前 20 行非注释内容）：\n${body.map((s) => '  ' + s).join('\n')}`)
    }
    const slnFiles = readdirSync(root).filter((n) => /\.(sln|slnx|csproj|fsproj)$/i.test(n))
    if (slnFiles.length) manifestNotes.push(`.NET 工程文件：${slnFiles.join(', ')}`)

    const files = collectFiles(root, 4000)
    const testRe = /(\.|-)(test|spec)\.(m?[jt]sx?|py)$/i
    const tests = files.filter((f) => testRe.test(path.basename(f)) || /^test_[^/\\]+\.py$/i.test(path.basename(f))).map((f) => path.relative(ws, f).replace(/\\/g, '/'))
    const entries = files.filter((f) => /^(main|index|app|server|cli|entry)\.(m?js|cjs|ts|py|go|rs)$/i.test(path.basename(f))).map((f) => path.relative(ws, f).replace(/\\/g, '/')).slice(0, 15)
    return [
      ...lines,
      '',
      '【技术栈与依赖清单】',
      ...(manifestNotes.length ? manifestNotes : ['未发现根目录常见依赖清单（package.json / requirements.txt / pyproject.toml / go.mod / Cargo.toml 等），纯脚本或轻量工程']),
      '',
      `【扫描概况】纳入统计源码/资源文件约 ${files.length} 个`,
      `候选入口文件（前 15）：${entries.length ? entries.join('、') : '未按常见命名识别到，请看目录树中的 src/bin 目录'}`,
      `测试文件（共识别 ${tests.length} 个，列前 15）：${tests.length ? tests.slice(0, 15).join('、') : '未发现 *.test.* / *.spec.* / test_*.py 文件'}`,
    ].join('\n')
  },
  code_search: (a) => {
    const pattern = String(a.pattern || a.query || '')
    if (!pattern.trim()) throw new Error('pattern（搜索关键字或正则）不能为空')
    const root = safeWsPath(a.path || '.')
    if (!existsSync(root)) throw new Error(`搜索路径不存在：${a.path || '.'}`)
    const flags = a.ignoreCase === true ? 'i' : ''
    let re
    try { re = new RegExp(a.regex === false ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern, flags) } catch (e) { throw new Error(`正则表达式无效：${e.message}（如需按普通文本查找请传 regex:false）`) }
    const exts = Array.isArray(a.exts) && a.exts.length ? new Set(a.exts.map((s) => { const v = String(s).trim().toLowerCase(); return v.startsWith('.') ? v : '.' + v }).filter(Boolean)) : null
    const contextLines = Math.min(5, Math.max(0, Number(a.contextLines) || 0))
    const maxResults = Math.min(500, Math.max(10, Number(a.maxResults) || 80))
    const allFiles = collectFiles(statSync(root).isDirectory() ? root : path.dirname(root), 6000).filter((f) => !exts || exts.has(path.extname(f).toLowerCase()))
    const candidates = existsSync(root) && statSync(root).isFile() ? [root] : allFiles
    const outLines = []
    let totalHits = 0, hitFiles = 0, scannedFiles = 0, returned = 0
    const hitLineIdx = new Set()
    let capped = false
    searchLoop:
    for (const f of candidates) {
      if (totalHits >= 50000 || outLines.length >= 2400) { capped = true; break }
      let st
      try { st = statSync(f) } catch { continue }
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
      let buf
      try { buf = readFileSync(f) } catch { continue }
      if (buf.subarray(0, 4096).includes(0)) continue
      scannedFiles += 1
      const lines = buf.toString('utf8').split(/\r?\n/)
      const matchedIdx = []
      for (let i = 0; i < lines.length; i += 1) {
        if (re.test(lines[i])) { matchedIdx.push(i); totalHits += 1 }
      }
      if (!matchedIdx.length) continue
      hitFiles += 1
      const rel = path.relative(process.env.TY_WORKSPACE || process.cwd(), f).replace(/\\/g, '/')
      hitLineIdx.clear()
      const mSet = new Set(matchedIdx)
      for (const idx of matchedIdx) {
        for (let k = Math.max(0, idx - contextLines); k <= Math.min(lines.length - 1, idx + contextLines); k += 1) hitLineIdx.add(k)
      }
      const sortedIdx = [...hitLineIdx].sort((x, y) => x - y)
      let prev = -2
      for (const idx of sortedIdx) {
        if (outLines.length >= 2400) { capped = true; break searchLoop }
        if (contextLines > 0 && prev !== -2 && idx > prev + 1) outLines.push('--')
        const tag = mSet.has(idx) ? ':' : '-'
        outLines.push(`${rel}${tag}${idx + 1}${tag} ${lines[idx].length > 200 ? lines[idx].slice(0, 200) + '…' : lines[idx]}`)
        prev = idx
        if (mSet.has(idx)) returned += 1
      }
      if (returned >= maxResults) { capped = true; break }
    }
    const head = `代码内容搜索：命中 ${totalHits} 处（分布在 ${hitFiles} 个文件，已扫描 ${scannedFiles} 个非二进制文本文件）${capped ? `，已按返回上限截断（仅列前 ${maxResults} 处匹配，含上下文）` : ''}`
    return [head, ...(outLines.length ? outLines : ['未命中匹配内容（可尝试 ignoreCase:true、放宽正则或换目录）'])].join('\n')
  },
  code_edit_file: (a) => {
    const rel = String(a.path || '').trim()
    if (!rel) throw new Error('path（要编辑的工作区文件相对路径）不能为空')
    const target = safeWsPath(rel)
    if (!existsSync(target) || !statSync(target).isFile()) throw new Error(`文件不存在或不是普通文件：${rel}`)
    const buf = readFileSync(target)
    if (buf.length > 5 * 1024 * 1024) throw new Error('文件超过 5MB，请用补丁工具或脚本分段处理')
    if (buf.subarray(0, 4096).includes(0)) throw new Error('文件为二进制内容，禁止按文本替换')
    const hasBom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF
    const raw = buf.toString('utf8').replace(/^\uFEFF/, '')
    const eol = raw.includes('\r\n') ? '\r\n' : '\n'
    const norm = (s) => String(s ?? '').replace(/\r?\n/g, eol)
    const list = Array.isArray(a.edits) && a.edits.length ? a.edits.slice(0, 50)
      : (a.oldText !== undefined ? [{ oldText: a.oldText, newText: a.newText, replaceAll: a.replaceAll }] : [])
    if (!list.length) throw new Error('edits 不能为空：每项传 { oldText, newText, replaceAll? }')
    let cur = raw
    const logs = []
    list.forEach((e, i) => {
      const oldT = norm(e.oldText), newT = norm(e.newText)
      if (!oldT) throw new Error(`第 ${i + 1} 段 oldText 为空（已整体取消，原文件未修改）`)
      if (oldT === newT) throw new Error(`第 ${i + 1} 段 oldText 与 newText 完全相同（已整体取消，原文件未修改）`)
      let count = 0, pos = 0
      while ((pos = cur.indexOf(oldT, pos)) !== -1) { count += 1; pos += oldT.length }
      if (count === 0) throw new Error(`第 ${i + 1} 段 oldText 未匹配到内容（已整体取消，原文件未修改；请先用 read_file 或 code_search 核对原文）`)
      if (count > 1 && e.replaceAll !== true) throw new Error(`第 ${i + 1} 段 oldText 匹配到 ${count} 处不唯一（已整体取消，原文件未修改；请扩大上下文行或设 replaceAll:true）`)
      const firstIdx = cur.indexOf(oldT)
      const lineNo = cur.slice(0, firstIdx).split(eol).length
      cur = e.replaceAll === true ? cur.split(oldT).join(newT) : cur.slice(0, firstIdx) + newT + cur.slice(firstIdx + oldT.length)
      logs.push(`- 第 ${i + 1} 段：替换 ${e.replaceAll === true ? count : 1} 处，首处起始原行号 L${lineNo}`)
    })
    const relOut = rel.replace(/\\/g, '/')
    if (a.dryRun === true) return `【预检通过，未写入文件】${relOut}\n${logs.join('\n')}`
    try { writeFileAtomic(target, cur, hasBom) } catch (e) { throw new Error(`原子写入失败：${e.message}`) }
    return `已原子写入 ${relOut}（${list.length} 段替换全部生效，无半截修改）\n${logs.join('\n')}\n后续请用 run_powershell 或 code_syntax_check 运行测试/语法验证。`
  },
  code_batch_replace: (a) => {
    const pattern = String(a.pattern ?? '')
    if (!pattern) throw new Error('pattern 不能为空')
    if (a.replacement === undefined) throw new Error('缺少 replacement 参数（如需删除原文本请显式传空字符串）')
    const replacement = String(a.replacement)
    const isRegex = a.regex === true
    const flags = 'gm' + (a.ignoreCase === true ? 'i' : '')
    try { if (new RegExp(isRegex ? pattern : escapeReg(pattern), 'gm').test('')) throw new Error('empty') } catch (e) {
      if (e.message === 'empty') throw new Error('pattern 会匹配空字符串，批量替换风险过高已拒绝（请给出非空锚定文本）')
      throw new Error(`正则表达式无效：${e.message}`)
    }
    const targetRoot = safeWsPath(a.path || '.')
    if (!existsSync(targetRoot)) throw new Error(`路径不存在：${a.path || '.'}`)
    const exts = Array.isArray(a.exts) && a.exts.length ? new Set(a.exts.map((s) => { const v = String(s).trim().toLowerCase(); return v.startsWith('.') ? v : '.' + v }).filter(Boolean)) : null
    const maxFiles = Math.min(300, Math.max(1, Number(a.maxFiles) || 100))
    const files = statSync(targetRoot).isFile() ? [targetRoot] : collectFiles(targetRoot, 8000)
    const ws = process.env.TY_WORKSPACE || process.cwd()
    const results = []
    let scanned = 0, fileLimitHit = false
    for (const f of files) {
      if (exts && !exts.has(path.extname(f).toLowerCase())) continue
      let st
      try { st = statSync(f) } catch { continue }
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
      const buf = readFileSync(f)
      if (buf.subarray(0, 4096).includes(0)) continue
      scanned += 1
      const hasBom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF
      const raw = buf.toString('utf8').replace(/^\uFEFF/, '')
      const eol = raw.includes('\r\n') ? '\r\n' : '\n'
      const pat = isRegex ? pattern : (eol === '\r\n' ? pattern.replace(/\r?\n/g, '\r\n') : pattern.replace(/\r\n/g, '\n'))
      const rep = isRegex ? replacement : (eol === '\r\n' ? replacement.replace(/\r?\n/g, '\r\n') : replacement.replace(/\r\n/g, '\n'))
      const re = new RegExp(pat, flags)
      const m = raw.match(re)
      if (!m || !m.length) continue
      const firstIdx = raw.search(new RegExp(pat, flags.replace('g', '')))
      const lineNo = raw.slice(0, Math.max(0, firstIdx)).split(eol).length
      const next = isRegex ? raw.replace(re, rep) : raw.replace(re, () => rep)
      results.push({ file: f, rel: path.relative(ws, f).replace(/\\/g, '/'), next, count: m.length, lineNo, hasBom })
      if (results.length >= maxFiles) { fileLimitHit = true; break }
    }
    const totalReps = results.reduce((s, r) => s + r.count, 0)
    const headLines = results.slice(0, 150).map((r) => `- ${r.rel}：替换 ${r.count} 处（首处行号 L${r.lineNo}）`)
    if (results.length > 150) headLines.push(`…其余 ${results.length - 150} 个匹配文件略`)
    const listBlock = headLines.length ? headLines.join('\n') : '未找到匹配内容（可检查 pattern、regex 或 exts 参数）'
    const capNote = fileLimitHit ? `（已达到单批文件上限 ${maxFiles}，其余未处理）` : ''
    if (a.dryRun !== false) return `【批量替换预检 dryRun，未写入任何文件】模式：${isRegex ? '正则' : '字面量'}，pattern=${pattern.slice(0, 60)}\n共匹配 ${results.length} 个文件、${totalReps} 处（已扫描 ${scanned} 个文本文件）${capNote}。确认清单后用相同参数加 dryRun:false 执行写入。\n${listBlock}`
    let written = 0
    const failed = []
    for (const r of results) {
      try { writeFileAtomic(r.file, r.next, r.hasBom); written += 1 } catch (e) { failed.push(`${r.rel}: ${e.message}`) }
    }
    if (failed.length) throw new Error(`部分写入未完成：已成功写入 ${written} 个文件（这些文件无需重做），${failed.length} 个失败原样未动：${failed.slice(0, 5).join('；')}`)
    return `已批量原子写入 ${written} 个文件（共 ${totalReps} 处替换，模式：${isRegex ? '正则' : '字面量'}）${capNote}\n${listBlock}\n后续请用 run_powershell 运行测试验证改动。`
  },
}

try {
  const rawArgs = process.env.TY_TOOL_ARGS_FILE ? __readArgsFile(process.env.TY_TOOL_ARGS_FILE, 'utf8') : (process.env.TY_TOOL_ARGS || '{}')
  const args = JSON.parse(rawArgs)
  const fn = handlers[process.env.TY_TOOL_NAME]
  if (!fn) throw new Error(`未知工具 ${process.env.TY_TOOL_NAME}`)
  console.log(fn(args))
} catch (e) {
  console.log(`执行失败：${e.message}`)
  process.exit(1)
}

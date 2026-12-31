import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  buildDocx, readDocx, replaceDocxText, buildXlsx, readXlsx, renderXlsxMarkdown,
  buildPptx, readPptx, buildOfficeProbeScript, buildOfficeConvertScript,
} from './office-suite.mjs'
import { isSelfAssetPath, isRuntimeStatePath } from './self-assets.mjs'

export const OFFICE_TOOL_NAMES = [
  'office_word_create', 'office_word_read', 'office_word_replace',
  'office_excel_create', 'office_excel_read', 'office_ppt_create', 'office_ppt_read',
  'office_app_check', 'office_convert', 'calendar_ics_create',
]
export const OFFICE_WRITE_TOOL_NAMES = [
  'office_word_create', 'office_word_replace', 'office_excel_create', 'office_ppt_create',
  'office_convert', 'calendar_ics_create',
]

const WIN_PS = (() => {
  const candidate = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : ''
  return candidate && existsSync(candidate) ? candidate : 'powershell.exe'
})()

function runPowerShellScript(script, { timeoutMs = 90000, signal } = {}) {
  const tmpScript = path.join(os.tmpdir(), `ty-office-tool-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.ps1`)
  writeFileSync(tmpScript, '﻿' + script, 'utf8')
  return new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false
    const child = spawn(WIN_PS, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', tmpScript], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const finish = (status, errMsg = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      try { rmSync(tmpScript, { force: true }) } catch { /* 忽略 */ }
      resolve({ status, stdout, stderr: errMsg || stderr })
    }
    const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } finish(null, `超时被终止（${timeoutMs}ms）\n${stderr}`) }, timeoutMs)
    const onAbort = () => { try { child.kill() } catch { /* 忽略 */ } finish(null, '操作已取消') }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.on('error', (e) => finish(null, e.message))
    child.on('close', (code) => finish(code))
  })
}

function fnSchema(name, description, required, properties) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', ...(required?.length ? { required } : {}), properties } } }
}

const ICS_ESC = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')

function foldIcsLine(line) {
  const out = []
  let cur = '', bytes = 0
  for (const ch of line) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (bytes + b > 74 && cur) { out.push(cur); cur = ' '; bytes = 1 }
    cur += ch
    bytes += b
  }
  out.push(cur)
  return out.join('\r\n')
}

function parseIcsDate(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/)
  if (!m) throw new Error(`日期时间格式无效：「${raw}」，应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm`)
  const pad = (n) => String(n).padStart(2, '0')
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > 31) throw new Error(`日期数值超出合理范围：${raw}`)
  if (!m[4]) return { dateOnly: true, compact: `${m[1]}${pad(mo)}${pad(d)}` }
  const h = Number(m[4]), mi = Number(m[5]), se = Number(m[6] || 0)
  if (h > 23 || mi > 59 || se > 59) throw new Error(`时间数值无效：${raw}`)
  return { dateOnly: false, compact: `${m[1]}${pad(mo)}${pad(d)}T${pad(h)}${pad(mi)}${pad(se)}` }
}

function nextDayCompact(compactDateOnly) {
  const dt = new Date(Date.UTC(Number(compactDateOnly.slice(0, 4)), Number(compactDateOnly.slice(4, 6)) - 1, Number(compactDateOnly.slice(6, 8)) + 1))
  return `${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, '0')}${String(dt.getUTCDate()).padStart(2, '0')}`
}

function plusMinutesCompact(compact, mins) {
  const dt = new Date(Date.UTC(Number(compact.slice(0, 4)), Number(compact.slice(4, 6)) - 1, Number(compact.slice(6, 8)), Number(compact.slice(9, 11)), Number(compact.slice(11, 13)) + mins, Number(compact.slice(13, 15))))
  const p = (n) => String(n).padStart(2, '0')
  return `${dt.getUTCFullYear()}${p(dt.getUTCMonth() + 1)}${p(dt.getUTCDate())}T${p(dt.getUTCHours())}${p(dt.getUTCMinutes())}${p(dt.getUTCSeconds())}`
}

export function buildIcsCalendar(events = []) {
  const list = (Array.isArray(events) ? events : []).filter((e) => e && e.title).slice(0, 500)
  if (!list.length) throw new Error('events 不能为空，每项至少包含 title 和 start')
  const now = new Date()
  const stamp = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}T${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}${String(now.getUTCSeconds()).padStart(2, '0')}Z`
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//全领域智能助手//Calendar Export 1.0//CN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH']
  for (const ev of list) {
    const s = parseIcsDate(ev.start)
    const e = ev.end ? parseIcsDate(ev.end) : (s.dateOnly ? { dateOnly: true, compact: nextDayCompact(s.compact) } : { dateOnly: false, compact: plusMinutesCompact(s.compact, 60) })
    lines.push('BEGIN:VEVENT', `UID:${randomUUID()}@assistant.local`, `DTSTAMP:${stamp}`)
    lines.push(s.dateOnly ? `DTSTART;VALUE=DATE:${s.compact}` : `DTSTART:${s.compact}`)
    lines.push(e.dateOnly ? `DTEND;VALUE=DATE:${e.compact}` : `DTEND:${e.compact}`)
    lines.push(`SUMMARY:${ICS_ESC(ev.title)}`)
    if (ev.location) lines.push(`LOCATION:${ICS_ESC(ev.location)}`)
    if (ev.description) lines.push(`DESCRIPTION:${ICS_ESC(ev.description)}`)
    const freq = { daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY', yearly: 'YEARLY' }[String(ev.repeat || '').toLowerCase()]
    if (freq) lines.push(`RRULE:FREQ=${freq};COUNT=${Math.min(500, Math.max(1, Number(ev.repeatCount) || 10))}`)
    const rem = Number(ev.reminderMinutes ?? 30)
    if (Number.isFinite(rem) && rem >= 0) lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${ICS_ESC(ev.title)}`, `TRIGGER:-PT${Math.round(rem)}M`, 'END:VALARM')
    lines.push('END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  return lines.map(foldIcsLine).join('\r\n') + '\r\n'
}

export function createOfficeTools({ workspaceDir, access, options = {}, resolveToolPath }) {
  const ensurePath = async (tool, rawPath, { ext = '', forWrite = false } = {}) => {
    const resolved = resolveToolPath(workspaceDir, rawPath)
    let abs = resolved.abs
    const selfAsset = isSelfAssetPath(abs)
    if (isRuntimeStatePath(abs)) throw new Error(`${abs} 属于程序核心状态数据（密钥/令牌/配置/自动化任务/会话），工具不得直接改写或读取`)
    if (access.automation && (selfAsset || (forWrite && isSelfAssetPath(abs)))) {
      throw new Error(`自动化任务硬底线保护——不得修改程序自身文件：${abs}`)
    }
    if (!insideWorkspace(abs) || selfAsset || (access.automation && forWrite && selfAsset)) {
      const ok = await access.ensure({
        tool, action: selfAsset ? '修改程序自身文件' : (forWrite ? '写入工作区外文件' : '读取工作区外文件'),
        target: abs, detail: `${forWrite ? '写入' : '读取'}${selfAsset ? '程序自身文件' : '工作区外文件'}：${abs}`,
      })
      if (!ok) throw new Error(access.denied(tool, forWrite ? '写入' : '读取', abs))
    }
    const curExt = path.extname(abs).toLowerCase()
    if (ext) {
      if (!curExt) abs += ext
      else if (curExt !== ext) throw new Error(`文件扩展名必须是 ${ext}：${rawPath}`)
    }
    return abs
  }
  const insideWorkspace = (abs) => {
    const ws = path.resolve(workspaceDir).toLowerCase()
    const p = path.resolve(abs).toLowerCase()
    return p === ws || p.startsWith(ws + path.sep)
  }

  const writeBinary = (abs, buf) => {
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, buf)
    return `已生成文件：${abs}\n相对工作区路径：${path.relative(path.resolve(workspaceDir), abs)}\n文件大小：${(statSync(abs).size / 1024).toFixed(1)} KB`
  }

  const wrap = (fn) => async (args, callOpts = {}) => {
    try { return await fn(args || {}, callOpts) } catch (e) { return `执行失败：${String(e?.message || e)}` }
  }

  return [
    {
      schema: fnSchema('office_word_create', '生成真正的 Word 文档（.docx，A4、正文宋体 12pt、标题黑体、带页码与表格），保存到工作区（默认 输出/ 目录），可在 Word/WPS 直接编辑。主助手与所有子助手通用。', ['path', 'blocks'], {
        path: { type: 'string', description: '保存路径（如 输出/报告.docx）' },
        title: { type: 'string', description: '文档大标题' },
        blocks: { type: 'array', description: '内容块数组：[{type:"heading1",text:"一、背景"},{type:"paragraph",text:"正文"},{type:"bullets",items:["要点1"]},{type:"table",headers:["列1","列2"],rows:[["a","b"]]},{type:"pagebreak"}]' },
      }),
      async: true,
      run: wrap(async (a) => {
        if (!Array.isArray(a.blocks) || !a.blocks.length) throw new Error('blocks 不能为空（支持 paragraph / heading1 / heading2 / heading3 / bullets / table / pagebreak）')
        if (a.blocks.length > 2000) throw new Error('单次生成块数上限 2000')
        const abs = await ensurePath('office_word_create', a.path, { ext: '.docx', forWrite: true })
        const buf = buildDocx({ title: String(a.title || ''), blocks: a.blocks })
        return `${writeBinary(abs, buf)}\n- 版式：A4 纸、正文宋体 12pt（1.5 倍行距）、标题黑体、页脚含自动页码域，可用 Word/WPS 直接编辑。\n- 内容块数：${a.blocks.length}`
      }),
    },
    {
      schema: fnSchema('office_word_read', '读取 .docx 文件的段落、表格与标题内容（Markdown），用于分析、审校或二次编辑。', ['path'], {
        path: { type: 'string', description: '要读取的 .docx 路径' },
        maxChars: { type: 'integer', description: '最大返回字数，默认 18000' },
      }),
      run: wrap(async (a) => {
        const abs = await ensurePath('office_word_read', a.path, { ext: '.docx', forWrite: false })
        const info = readDocx(readFileSync(abs))
        const maxChars = Math.min(22000, Math.max(1000, Number(a.maxChars) || 18000))
        const text = info.text.length > maxChars ? info.text.slice(0, maxChars) + `\n\n…（正文已截断至 ${maxChars} 字符）` : info.text
        return [`- 文件：${abs}`, `- 统计：${info.paragraphs} 个非空段落、${info.tables} 张表格、${info.headings.length} 个标题`, `- 页面：${info.page ? `${info.page.widthCm}cm × ${info.page.heightCm}cm` : '未显式设置'}；字体：${info.fonts.join('、') || '默认'}`, '', '### 文档内容（Markdown）', text || '（空文档）'].join('\n')
      }),
    },
    {
      schema: fnSchema('office_word_replace', '在已有 .docx 中按「原文→新文」批量替换文字并另存新文件（默认保留原件，不覆盖）。支持跨 run 拆分的文字。', ['path', 'replacements'], {
        path: { type: 'string', description: '原 .docx 路径' },
        replacements: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } }, description: '[{from:"原文", to:"新文字"}]' },
        outputPath: { type: 'string', description: '另存新文件路径（可选，默认原文件名加“-已替换”后缀，禁止与原件相同）' },
      }),
      run: wrap(async (a) => {
        const srcAbs = await ensurePath('office_word_replace', a.path, { ext: '.docx', forWrite: false })
        if (!Array.isArray(a.replacements) || !a.replacements.length) throw new Error('replacements 不能为空，格式 [{ from, to }]')
        const wsRelDir = path.dirname(path.relative(path.resolve(workspaceDir), srcAbs))
        const outArg = String(a.outputPath || '').trim() || path.join(wsRelDir, `${path.basename(srcAbs, '.docx')}-已替换.docx`)
        const outAbs = await ensurePath('office_word_replace', outArg, { ext: '.docx', forWrite: true })
        if (outAbs.toLowerCase() === srcAbs.toLowerCase()) throw new Error('outputPath 不能与原文档相同（默认保留原文件，请指定新路径）')
        const res = replaceDocxText(readFileSync(srcAbs), a.replacements)
        if (!res.totalHits) throw new Error('未在文档中找到任何 from 目标文字，未生成新文件（注意全半角与空格差异）')
        return [writeBinary(outAbs, res.buf), `- 原文档已保留未动：${srcAbs}`, `- 合计替换：${res.totalHits} 处（跨 run 拆分的文字也已合并匹配）`, ...res.counts.map((c) => `- 「${c.from}」→「${c.to}」：替换 ${c.count} 处`)].join('\n')
      }),
    },
    {
      schema: fnSchema('office_excel_create', '生成真正的 Excel 工作簿（.xlsx，多 Sheet、数值/公式/文本类型、冻结表头、自适应列宽），可直接用 Excel/WPS 打开编辑。', ['path', 'sheets'], {
        path: { type: 'string', description: '保存路径（如 输出/报表.xlsx）' },
        sheets: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, rows: { type: 'array' } } }, description: '[{name:"表名", rows:[[表头1,表头2],[数值1,2],["合计","=SUM(B2:B3)"]]}]' },
      }),
      run: wrap(async (a) => {
        if (!Array.isArray(a.sheets) || !a.sheets.length) throw new Error('sheets 不能为空，格式 [{ name, rows }]')
        for (const [i, s] of a.sheets.entries()) if (!Array.isArray(s?.rows) || !s.rows.length) throw new Error(`第 ${i + 1} 个工作表 rows 不能为空`)
        const abs = await ensurePath('office_excel_create', a.path, { ext: '.xlsx', forWrite: true })
        const buf = buildXlsx({ sheets: a.sheets })
        const info = readXlsx(buf, { maxRows: 1 }).map((s) => `${s.name}（${s.totalRows} 行 × ${s.colCount} 列）`).join('、')
        return `${writeBinary(abs, buf)}\n- 工作表：${info}\n- 说明：数值已写为数值类型，= 开头的字符串写为真公式，首行为表头并冻结窗格。`
      }),
    },
    {
      schema: fnSchema('office_excel_read', '读取 .xlsx 工作簿内容（Markdown 表格）并附数值列求和/均值/最值统计，公式与缓存值均按规则处理。', ['path'], {
        path: { type: 'string', description: '要读取的 .xlsx 路径' },
        sheetName: { type: 'string', description: '只读指定工作表名（可选）' },
        maxRows: { type: 'integer', description: '单表最多读取行数（默认 120，上限 500）' },
        showFormulas: { type: 'boolean', description: '是否优先显示公式文本（默认 false）' },
      }),
      run: wrap(async (a) => {
        const abs = await ensurePath('office_excel_read', a.path, { ext: '.xlsx', forWrite: false })
        const maxRows = Math.min(500, Math.max(10, Number(a.maxRows) || 120))
        const sheets = readXlsx(readFileSync(abs), { sheetName: a.sheetName ? String(a.sheetName) : '', maxRows, showFormulas: a.showFormulas === true })
        if (!sheets.length) throw new Error(`未找到指定工作表：${a.sheetName}`)
        const out = [renderXlsxMarkdown(sheets)]
        for (const s of sheets) {
          const nc = s.numericColumns.filter((c) => c.count > 0)
          if (nc.length) {
            out.push(`### 「${s.name}」数值列统计`, '| 列 | 表头 | 数值个数 | 求和 | 平均 | 最小 | 最大 |', '|---|---|---|---|---|---|---|')
            for (const c of nc) out.push(`| ${c.columnLetter} | ${c.header.replace(/\|/g, '/')} | ${c.count} | ${c.sum} | ${c.avg} | ${c.min} | ${c.max} |`)
            out.push('')
          }
        }
        let text = out.join('\n')
        if (text.length > 22000) text = text.slice(0, 22000) + '\n…（输出过长已截断，可缩小 maxRows 或用 sheetName 分表读取）'
        return `- 文件：${abs}\n\n${text}`
      }),
    },
    {
      schema: fnSchema('office_ppt_create', '生成真正的 PowerPoint 演示文稿（.pptx，16:9 宽屏、统一主题色），每个 slides 元素生成一页幻灯片：带 bullets 为要点页，仅 title/subtitle 为封面/章节页。', ['path', 'slides'], {
        path: { type: 'string', description: '保存路径（如 输出/汇报.pptx）' },
        title: { type: 'string', description: '文稿标题（写入文档元数据）' },
        themeColor: { type: 'string', description: '主色 HEX（如 #1F4E79，可选）' },
        slides: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, subtitle: { type: 'string' }, bullets: { type: 'array', items: { type: 'string' } } } }, description: '[{title:"封面",subtitle:"2026年度"},{title:"下步安排",bullets:["事项1","事项2"]}]' },
      }),
      run: wrap(async (a) => {
        if (!Array.isArray(a.slides) || !a.slides.length) throw new Error('slides 不能为空，格式 [{ title, subtitle?, bullets? }]')
        const abs = await ensurePath('office_ppt_create', a.path, { ext: '.pptx', forWrite: true })
        const buf = buildPptx({ title: String(a.title || ''), slides: a.slides, themeColor: a.themeColor ? String(a.themeColor).replace(/^#/, '') : '1F4E79' })
        return `${writeBinary(abs, buf)}\n- 规格：16:9 宽屏（${a.slides.length} 页）；带要点的页为标题+要点页，只有标题（可带 subtitle）的页为居中封面页；统一主色 ${a.themeColor || '#1F4E79'}，可用 PowerPoint/WPS 直接编辑。`
      }),
    },
    {
      schema: fnSchema('office_ppt_read', '读取 .pptx 每页的标题与文字内容，用于审阅汇报材料或提取要点。', ['path'], {
        path: { type: 'string', description: '要读取的 .pptx 路径' },
      }),
      run: wrap(async (a) => {
        const abs = await ensurePath('office_ppt_read', a.path, { ext: '.pptx', forWrite: false })
        const slides = readPptx(readFileSync(abs))
        const lines = [`- 文件：${abs}`, `- 幻灯片总数：${slides.length} 页`, '']
        for (const s of slides) lines.push(`### 第 ${s.index} 页：${s.title || '（无标题）'}`, s.text || '（无文字内容）', '')
        return lines.join('\n')
      }),
    },
    {
      schema: fnSchema('office_app_check', '检测本机安装的办公软件（Microsoft Office / WPS / LibreOffice）能否被自动化驱动（决定 office_convert 能否导出 PDF）。', [], {}),
      run: wrap(async () => {
        const r = await runPowerShellScript(buildOfficeProbeScript(), { timeoutMs: 30000 })
        if (r.status !== 0) throw new Error(`办公软件环境探测失败：${String(r.stderr || '').slice(0, 500)}`)
        const data = JSON.parse(String(r.stdout || '').trim() || '{}')
        const items = Array.isArray(data.items) ? data.items : (data.items ? [data.items] : [])
        const lines = ['| 办公软件 | 类型 | 可被 COM 自动化驱动 | 适用文档格式 |', '|---|---|---|---|']
        for (const it of items) lines.push(`| ${it.app} | ${it.kind} | ${it.comRegistered ? '是（已注册 ' + it.progid + '）' : '未注册'} | ${it.exts} |`)
        lines.push(`| LibreOffice | 跨平台办公套件（命令行转换） | ${data.libreOffice ? '是（检测到 soffice）' : '未检测到 soffice'} | docx / xlsx / pptx 等 |`, '')
        const comReady = items.filter((i) => i.comRegistered)
        if (comReady.length || data.libreOffice) {
          const names = comReady.map((i) => i.app).join('、') + (data.libreOffice ? (comReady.length ? '、' : '') + 'LibreOffice' : '')
          lines.push(`- 可用于自动导出/转换的本机软件：${names}。可直接调用 office_convert 把文档导出为 PDF 或转换格式（保留原可编辑文件）。`)
        } else {
          lines.push('- 当前机器未检测到已注册的 MS Office / WPS COM 组件或 LibreOffice：office_convert 暂时无法自动导出 PDF；但 office_word_create / office_excel_create / office_ppt_create 不依赖本机安装 Office 也能直接生成标准 .docx/.xlsx/.pptx 文件，生成后拷到装有办公软件的电脑即可打开编辑。')
        }
        lines.push('- 需要图形界面精细排版时，可在用户确认后通过 computer 工具操控本机已安装的办公软件。')
        return lines.join('\n')
      }),
    },
    {
      schema: fnSchema('office_convert', '用本机已安装的 Microsoft Office / WPS / LibreOffice 把 Office 文档导出为 PDF 或转换格式（保留原可编辑文件；未安装办公软件时如实报错，绝不伪造 PDF）。', ['path', 'format'], {
        path: { type: 'string', description: '源文件路径（doc/docx/wps/xls/xlsx/csv/ppt/pptx 等）' },
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx'], description: '目标格式' },
        outputPath: { type: 'string', description: '输出路径（可选，默认与源文件同目录换扩展名）' },
      }),
      run: wrap(async (a, callOpts) => {
        const srcAbs = await ensurePath('office_convert', a.path, { forWrite: false })
        const ext0 = path.extname(srcAbs).toLowerCase()
        if (!['.doc', '.docx', '.wps', '.rtf', '.odt', '.xls', '.xlsx', '.csv', '.et', '.ods', '.ppt', '.pptx', '.dps', '.odp'].includes(ext0)) throw new Error(`office_convert 仅支持 Office 文档，当前文件为 ${ext0}`)
        const targetFmt = String(a.format || '').trim().toLowerCase().replace(/^\./, '')
        if (!['pdf', 'docx', 'xlsx', 'pptx'].includes(targetFmt)) throw new Error('format 仅支持 pdf / docx / xlsx / pptx')
        const expectedTarget = { docx: '.docx', xlsx: '.xlsx', pptx: '.pptx', pdf: '.pdf' }[targetFmt]
        if (srcAbs.toLowerCase().endsWith(expectedTarget)) throw new Error(`源文件已是 ${expectedTarget} 格式，无需重复转换`)
        const defaultRel = path.join(path.dirname(path.relative(path.resolve(workspaceDir), srcAbs)), `${path.basename(srcAbs, path.extname(srcAbs))}.${targetFmt}`)
        const dstAbs = await ensurePath('office_convert', String(a.outputPath || '').trim() || defaultRel, { ext: expectedTarget, forWrite: true })
        if (dstAbs.toLowerCase() === srcAbs.toLowerCase()) throw new Error('输出路径不能与源文件相同')
        mkdirSync(path.dirname(dstAbs), { recursive: true })
        const r = await runPowerShellScript(buildOfficeConvertScript({ srcAbs, dstAbs }), { timeoutMs: 100000, signal: callOpts.signal })
        const out = String(r.stdout || '').trim(), err = String(r.stderr || '').trim()
        if (r.status === 0 && out.includes('OK\t') && existsSync(dstAbs) && statSync(dstAbs).size > 0) {
          const engine = (out.split('\n').find((l) => l.startsWith('OK\t')) || 'OK\tOffice').split('\t')[1]
          return `已通过本机办公软件完成转换（引擎：${engine}）：${dstAbs}\n- 文件大小：${(statSync(dstAbs).size / 1024).toFixed(1)} KB\n- 可修改源文件已保留：${srcAbs}`
        }
        if (existsSync(dstAbs) && targetFmt === 'pdf') { try { rmSync(dstAbs, { force: true }) } catch { /* 忽略 */ } }
        throw new Error(`导出/转换未成功（已检查 Office/WPS COM 与 LibreOffice）：${(err || out || `PowerShell 退出码 ${r.status}，或超时被终止`).slice(0, 800)}。源文件未受影响。`)
      }),
    },
    {
      schema: fnSchema('calendar_ics_create', '生成标准 .ics 日历文件（UTF-8、支持提醒 VALARM、重复 RRULE、全天日程），可直接双击导入 Outlook、手机或苹果日历。', ['path', 'events'], {
        path: { type: 'string', description: '保存路径（如 输出/日程.ics）' },
        events: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' } } }, description: '[{title:"会议",start:"2026-12-31 14:00",end:"2026-12-31 15:30",location:"会议室",description:"议题",reminderMinutes:30,repeat:"weekly",repeatCount:8}]；start 省略时间即为全天日程' },
      }),
      run: wrap(async (a) => {
        const abs = await ensurePath('calendar_ics_create', a.path, { ext: '.ics', forWrite: true })
        const ics = buildIcsCalendar(a.events)
        mkdirSync(path.dirname(abs), { recursive: true })
        writeFileSync(abs, ics, 'utf8')
        return `已生成文件：${abs}\n日程数量：${(a.events || []).length} 条。可直接双击或发送给用户导入系统日历/Outlook。`
      }),
    },
  ]
}

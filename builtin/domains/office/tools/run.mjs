import * as deliver from '../../../../runtime/domain-deliverables.mjs'
import { readFileSync as __readArgsFile } from 'node:fs'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { safeWorkspacePath, auditDocxStyle, readXlsx, renderXlsxMarkdown } from '../../../../runtime/office-suite.mjs'
import { assessSearchResult } from '../../../../runtime/web-guard.mjs'
const wsDir = () => process.env.TY_WORKSPACE || process.cwd()

const handlers = {
...(() => {
    function wsPath(p, exts) {
      const abs = safeWorkspacePath(process.env.TY_WORKSPACE || process.cwd(), p, { forWrite: false })
      const ext = path.extname(abs).toLowerCase()
      if (!exts.includes(ext)) throw new Error(`文件格式不符，需为 ${exts.join(' / ')}：${p}`)
      return abs
    }

    function readWsFile(p) {
      const abs = safeWorkspacePath(process.env.TY_WORKSPACE || process.cwd(), p, { forWrite: false })
      return readFileSync(abs, 'utf8').replace(/^﻿/, '')
    }

    function parseCsv(text, maxRows = 2000) {
      const rows = []
      let row = [], cur = '', inQ = false
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]
        if (inQ) {
          if (ch === '"') {
            if (text[i + 1] === '"') { cur += '"'; i += 1 } else inQ = false
          } else cur += ch
        } else if (ch === '"') inQ = true
        else if (ch === ',') { row.push(cur.trim()); cur = '' }
        else if (ch === '\n') { row.push(cur.trim()); rows.push(row); row = []; cur = ''; if (rows.length >= maxRows) break }
        else if (ch !== '\r') cur += ch
      }
      if (rows.length < maxRows && (cur !== '' || row.length)) { row.push(cur.trim()); rows.push(row) }
      return rows
    }

    function csvSchema(a) {
      const raw = a.csvText ? String(a.csvText) : readWsFile(a.path)
      const rows = parseCsv(raw)
      if (rows.length < 2) throw new Error('CSV 数据不足（需要表头行和至少一行数据）')
      const headers = rows[0].map((h, i) => h || `列${i + 1}`)
      const data = rows.slice(1).filter((r) => r.some((v) => v !== ''))
      const lines = [`- 数据行数：${data.length}（读取上限 2000 行），列数：${headers.length}`, '', '| 列名 | 推断类型 | 空值数 | 示例值（前3个非空） |', '|---|---|---|---|']
      headers.forEach((h, idx) => {
        const vals = data.map((r) => String(r[idx] ?? '').trim()).filter(Boolean)
        let type = '文本'
        if (vals.length && vals.every((v) => /^-?\d+$/.test(v))) type = '整数'
        else if (vals.length && vals.every((v) => /^-?(\d+\.?\d*|\.\d+)$/.test(v))) type = '小数/数值'
        else if (vals.length && vals.every((v) => /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(v))) type = '日期/时间'
        else if (vals.length && vals.every((v) => /^(true|false|是|否|Y|N)$/i.test(v))) type = '布尔/是非'
        const sample = vals.slice(0, 3).map((v) => v.slice(0, 20).replace(/\|/g, '/')).join('、')
        lines.push(`| ${h.replace(/\|/g, '/')} | ${type} | ${data.length - vals.length} | ${sample} |`)
      })
      return lines.join('\n')
    }

    const KNOWN_FUNCS = new Set(['SUM', 'AVERAGE', 'COUNT', 'COUNTA', 'COUNTIF', 'COUNTIFS', 'SUMIF', 'SUMIFS', 'IF', 'IFS', 'AND', 'OR', 'NOT', 'MAX', 'MIN', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'INT', 'ABS', 'VLOOKUP', 'HLOOKUP', 'XLOOKUP', 'INDEX', 'MATCH', 'LEFT', 'RIGHT', 'MID', 'LEN', 'TEXT', 'CONCAT', 'CONCATENATE', 'SUBSTITUTE', 'TRIM', 'UPPER', 'LOWER', 'DATE', 'YEAR', 'MONTH', 'DAY', 'TODAY', 'NOW', 'DATEDIF', 'EDATE', 'IFERROR', 'ISERROR', 'ISBLANK', 'SUMPRODUCT', 'RANK', 'LARGE', 'SMALL', 'MEDIAN', 'STDEV', 'FILTER', 'SORT', 'UNIQUE'])

    function formulaCheck(a) {
      const list = Array.isArray(a.formulas) ? a.formulas.map((f) => String(f || '').trim()).filter(Boolean) : []
      if (!list.length) throw new Error('formulas 不能为空')
      const out = []
      for (const f of list) {
        const issues = []
        if (!f.startsWith('=')) issues.push('公式未以 = 开头（在单元格直接输入时需带 =）')
        const stripped = f.replace(/"(?:[^"]|"")*"/g, '""')
        let depth = 0
        for (const ch of stripped) { if (ch === '(') depth += 1; else if (ch === ')') depth -= 1; if (depth < 0) break }
        if (depth !== 0) issues.push(`圆括号不配对（差额 ${depth}）`)
        const quotes = (f.match(/"/g) || []).length
        if (quotes % 2 !== 0) issues.push('英文双引号不配对（中文文本需用英文双引号包住）')
        const funcs = [...stripped.matchAll(/([A-Z][A-Z0-9.]{1,30})\s*\(/gi)].map((m) => m[1].toUpperCase())
        const unknown = [...new Set(funcs.filter((fn) => !KNOWN_FUNCS.has(fn)))]
        const notes = unknown.length ? `待核对函数名（不在常用函数表内，若是自定义或冷门函数可忽略）：${unknown.join('、')}` : ''
        out.push(`- \`${f.replace(/`/g, "'")}\` → ${issues.length ? issues.join('；') : '基础语法检查通过'}${notes ? '；' + notes : ''}`)
      }
      return out.join('\n')
    }

    function docxStyleAudit(a) {
      const abs = wsPath(a.path, ['.docx'])
      const info = auditDocxStyle(readFileSync(abs))
      const lines = [
        `- 审查文件：${abs}`,
        `- 结构统计：${info.paragraphs} 个非空段落、${info.tables} 张表格、${info.headings.length} 个标题`,
        `- 纸张：${info.page ? `${info.page.widthCm}cm × ${info.page.heightCm}cm` : '未设置'}；页边距(cm)：${info.marginsCm ? JSON.stringify(info.marginsCm) : '未设置'}`,
        `- 字体集合：${info.fonts.join('、') || '默认样式字体'}`,
      ]
      if (info.headings.length) lines.push(`- 标题结构：${info.headings.slice(0, 30).map((h) => `H${h.level}「${h.text.slice(0, 24)}」`).join('、')}${info.headings.length > 30 ? ' …' : ''}`)
      lines.push('', '### 发现的问题', ...(info.issues.length ? info.issues.map((i) => `- [需修改] ${i}`) : ['- 未发现 A4 纸张、艺术字/异形字、标题层级方面的硬性错误']), '', '### 版式核查提示', ...info.notes.map((n) => `- ${n}`))
      return lines.join('\n')
    }

    function sheetSummary(a) {
      const abs = wsPath(a.path, ['.xlsx'])
      const maxRows = Math.min(1000, Math.max(50, Number(a.maxRows) || 500))
      const sheets = readXlsx(readFileSync(abs), { sheetName: a.sheetName ? String(a.sheetName) : '', maxRows })
      const out = [renderXlsxMarkdown(sheets, 30)]
      out.push(`> 上方预览每表最多列前 30 行；下方数值统计基于前 ${maxRows} 行内的数值单元格（公式无缓存值或未算出的不计入）。`, '')
      for (const s of sheets) {
        out.push(`### 「${s.name}」汇总（共 ${s.totalRows} 行 × ${s.colCount} 列）`)
        const nc = s.numericColumns.filter((c) => c.count > 0)
        if (!nc.length) { out.push('- 未发现数值列', ''); continue }
        out.push('| 列 | 表头 | 数值个数 | 求和 | 平均值 | 最小值 | 最大值 |', '|---|---|---|---|---|---|---|')
        for (const c of nc) out.push(`| ${c.columnLetter} | ${c.header.replace(/\|/g, '/')} | ${c.count} | ${c.sum} | ${c.avg} | ${c.min} | ${c.max} |`)
        out.push('')
      }
      return out.join('\n')
    }
    return { office_csv_schema: csvSchema, office_formula_check: formulaCheck, office_docx_style_audit: docxStyleAudit, office_sheet_summary: sheetSummary }
  })(),
  ...(() => {
    const WEEK = ['日', '一', '二', '三', '四', '五', '六']
    const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

    function parseYmd(s) {
      const m = String(s || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
      if (!m) throw new Error(`日期格式应为 YYYY-MM-DD：${s}`)
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) throw new Error(`不存在的日期：${s}`)
      d.setHours(0, 0, 0, 0)
      return d
    }

    function hhmm(s) {
      const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})$/)
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`时间格式应为 HH:MM：${s}`)
      return Number(m[1]) * 60 + Number(m[2])
    }
    const toHm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

    function dateCalc(a) {
      const start = parseYmd(a.startDate)
      const lines = [`- 起始日期：${fmt(start)}（星期${WEEK[start.getDay()]}）`]
      if (a.endDate) {
        const end = parseYmd(a.endDate)
        const diff = Math.round((end - start) / 86400000)
        const absDays = Math.abs(diff)
        if (absDays > 3660) throw new Error('日期间隔过大，请限制在 10 年以内')
        let workdays = 0
        const dir = diff >= 0 ? 1 : -1
        for (let i = 0; i <= absDays; i += 1) {
          const cur = new Date(start.getTime() + dir * i * 86400000).getDay()
          if (cur >= 1 && cur <= 5) workdays += 1
        }
        lines.push(`- 结束日期：${fmt(end)}（星期${WEEK[end.getDay()]}）`)
        lines.push(`- 间隔自然日：${diff} 天（绝对值 ${absDays} 天）`)
        lines.push(`- 区间工作日（周一至周五，不含法定节假日调休）：约 ${diff >= 0 ? workdays : -workdays} 天`)
      }
      if (Number.isFinite(Number(a.addDays))) {
        const n = Number(a.addDays)
        const target = new Date(start.getTime() + n * 86400000)
        lines.push(`- 起算日期加 ${n} 天：${fmt(target)}（星期${WEEK[target.getDay()]}）`)
      }
      return lines.join('\n')
    }

    function scheduleCheck(a) {
      const list = Array.isArray(a.items) ? a.items.map((x) => ({ title: String(x.title || '未命名'), s: hhmm(x.start), e: hhmm(x.end) })) : []
      if (!list.length) throw new Error('items 不能为空')
      for (const it of list) if (it.e <= it.s) throw new Error(`「${it.title}」结束时间必须晚于开始时间`)
      const workS = a.workStart ? hhmm(a.workStart) : 9 * 60
      const workE = a.workEnd ? hhmm(a.workEnd) : 18 * 60
      const sorted = [...list].sort((x, y) => x.s - y.s)
      const lines = ['| 顺序 | 事项 | 时间段 | 时长(分钟) |', '|---|---|---|---|']
      sorted.forEach((it, i) => lines.push(`| ${i + 1} | ${it.title} | ${toHm(it.s)}–${toHm(it.e)} | ${it.e - it.s} |`))
      const problems = []
      for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i].s < sorted[i - 1].e) problems.push(`时间重叠：「${sorted[i - 1].title}」（至 ${toHm(sorted[i - 1].e)}）与「${sorted[i].title}」（${toHm(sorted[i].s)} 开始）重叠 ${sorted[i - 1].e - sorted[i].s} 分钟`)
      }
      for (const it of sorted) {
        if (it.s < workS || it.e > workE) problems.push(`超出工作时段（${toHm(workS)}–${toHm(workE)}）：「${it.title}」为 ${toHm(it.s)}–${toHm(it.e)}`)
      }
      const total = list.reduce((s, it) => s + (it.e - it.s), 0)
      lines.push('', `- 事项总占用时长：${total} 分钟（约 ${(total / 60).toFixed(2)} 小时）`)
      lines.push(`- 时间核对结论：${problems.length ? problems.join('；') : '无重叠、无超出工作时段，排期可执行'}`)
      return lines.join('\n')
    }
    return { office_date_calc: dateCalc, office_schedule_check: scheduleCheck }
  })(),
  ...(() => {
    const TYPES = ['决议', '决定', '命令', '公报', '公告', '通告', '意见', '通知', '通报', '报告', '请示', '批复', '议案', '函', '纪要']

    function formatCheck(a) {
      const text = String(a.text || '')
      if (!text.trim()) throw new Error('text 不能为空')
      const nonEmpty = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      const head = nonEmpty.slice(0, 4).join(' ')
      const titleHits = TYPES.filter((t) => head.includes(t))
      const bodyHits = TYPES.filter((t) => text.slice(0, 400).includes(t))
      const expected = String(a.expectedType || '').trim()
      const items = []
      const check = (ok, name, detail) => items.push(`- [${ok ? '通过' : '需修改'}] **${name}**：${detail}`)

      const matched = expected ? TYPES.includes(expected) : true
      check(matched, '指定文种合法性', expected ? (matched ? `「${expected}」属于 15 种法定公文文种` : `「${expected}」不在 15 种法定文种内（如总结、汇报、方案属事务文书而非法定文种）`) : '未指定预期文种，自动检测')
      check(titleHits.length > 0, '标题含法定文种', titleHits.length ? `前部标题行识别到：${titleHits.join('、')}` : '标题行未识别到 15 种法定文种，检查标题是否规范')
      if (titleHits.includes('请示') && titleHits.includes('报告')) {
        check(false, '文种混用', '标题同时出现「请示」和「报告」，请示与报告不得混用（请示要求批复，报告不要求批复）')
      }
      if (expected && titleHits.length) check(titleHits.includes(expected), '标题与指定文种一致', `标题识别文种为 ${titleHits.join('、')}，预期为 ${expected}`)

      const badBrackets = text.match(/[一-龥]{1,10}[（(\[]\s*\d{4}\s*[）)\]]\s*\d+\s*号/g) || []
      check(badBrackets.length === 0, '发文字号六角括号', badBrackets.length ? `发现非六角括号〔〕写法：${badBrackets.join('；')}（应改为如「×政发〔2026〕5号」）` : '发文字号括号形式未发现常见错误')
      const zeroPad = text.match(/〔\d{4}〕0+\d+号/g) || []
      check(zeroPad.length === 0, '发文字号不编虚位', zeroPad.length ? `发文字号序号编虚位（如加前导 0）：${zeroPad.join('、')}` : '序号未编虚位')
      const hashSign = text.match(/〔\d{4}〕第\s*\d+\s*号/g) || []
      check(hashSign.length === 0, '发文字号不加「第」字', hashSign.length ? `序号前多余「第」字：${hashSign.join('、')}` : '序号前未多加「第」字')

      const dates = [...text.matchAll(/\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/g)].map((m) => m[0])
      const zeroMonth = dates.filter((d) => /年0\d月/.test(d.replace(/\s/g, '')) || /月0\d日/.test(d.replace(/\s/g, '')))
      check(zeroMonth.length === 0, '成文日期月日不编虚位', zeroMonth.length ? `月或日编了虚位 0：${zeroMonth.join('、')}（规范写法如 2026年1月5日）` : (dates.length ? `识别到成文日期格式示例：${dates.slice(0, 3).join('、')}` : '未识别到阿拉伯数字成文日期，如落款处已含日期请核对'))

      const isQingshi = expected === '请示' || titleHits.includes('请示')
      if (isQingshi) {
        const hasClose = /妥否|请批示|请批复|特此请示/.test(text)
        check(hasClose, '请示结语', hasClose ? '包含常见请示结语（如妥否请批示）' : '请示缺少规范结语（建议结尾使用「妥否，请批示。」或「以上请示，请批复。」）')
        const multiTopics = (text.match(/[一二三四五六七八九十]+、/g) || []).length
        check(multiTopics <= 3, '请示事项聚焦', multiTopics > 3 ? `正文并列大标题达 ${multiTopics} 个，请确认是否为单一请示事项，避免一文多事` : '并列大标题数量未见明显一文多事特征')
      }
      void bodyHits
      return items.join('\n')
    }

    function typeSelect(a) {
      const text = String(a.purpose || a.text || '')
      if (!text.trim()) throw new Error('purpose（行文目的描述）不能为空')
      const rules = [
        { re: /批复|答复.*请示/, type: '批复', tip: '适用于答复下级机关请示事项' },
        { re: /请批|批准|拨款|增编|指示.*办|请示/, type: '请示', tip: '向上级请求指示、批准；一文一事，不得抄送下级机关' },
        { re: /汇报|报告|反映情况|回复.*询问/, type: '报告', tip: '向上级汇报工作、反映情况、回复询问；不得夹带请示事项' },
        { re: /不相隶属|商洽|外单位.*联系|询问.*外/, type: '函', tip: '适用于不相隶属机关之间商洽工作、询问和答复问题、请求批准和答复审批事项' },
        { re: /表彰|批评|典型|先进事迹|违规.*通报/, type: '通报', tip: '适用于表彰先进、批评错误、传达重要精神和告知重要情况' },
        { re: /会议.*记录|纪要|议定事项|专题会/, type: '纪要', tip: '适用于记载会议主要情况和议定事项' },
        { re: /方案|意见.*实施|指导意见/, type: '意见', tip: '适用于对重要问题提出见解和处理办法' },
        { re: /周知.*遵守|范围内公布/, type: '通告', tip: '适用于在一定范围内公布应当遵守或者周知的事项' },
        { re: /重大.*宣布|国内外宣布/, type: '公告', tip: '适用于向国内外宣布重要事项或者法定事项' },
        { re: /印发|转发|部署|通知|要求.*执行|召开/, type: '通知', tip: '适用于发布、传达要求下级机关执行和有关单位周知或者执行的事项，批转、转发公文' },
        { re: /人事任免|任免|决定/, type: '决定', tip: '适用于对重要事项作出决策和部署、奖惩有关单位和人员、变更或者撤销下级机关不适当的决定事项' },
      ]
      const hits = rules.filter((r) => r.re.test(text)).slice(0, 3)
      if (!hits.length) {
        return '未匹配到明确的唯一文种线索。请结合行文关系判断：上行请求批准用「请示」；上行汇报用「报告」；下行部署用「通知」；平级/不相隶属商洽用「函」；答复请示用「批复」。'
      }
      return ['根据行文目的推荐候选文种：', ...hits.map((h, i) => `${i + 1}. **${h.type}** — ${h.tip}`)].join('\n')
    }
    return { govdoc_format_check: formatCheck, govdoc_type_select: typeSelect }
  })(),
  ...(() => {
    const CLICHE_PHRASES = [
      '随着', '综上所述', '总而言之', '总的来说', '由此可见', '值得注意的是', '众所周知', '毫无疑问',
      '一言以蔽之', '归根结底', '不难看出', '需要指出的是', '让我们一起', '让我们携手', '在这个时代',
    ]
    const AI_BUZZWORDS = ['赋能', '抓手', '闭环', '颗粒度', '底层逻辑', '组合拳', '全方位', '多维度', '深度融合', '持续发力', '注入新动能', '提质增效', '降本增效', '赛道', '护城河', '顶层设计', '同频共振', '双向奔赴', '打造', '助力', '链路']
    const EXTREME_WORDS = ['国家级', '世界级', '最高级', '最佳', '第一品牌', '顶尖', '顶级', '极致', '史上最低', '绝对', '永久', '万能', '百分百', '100%', '包治', '根治', '无效退款', '稳赚不赔', '零风险', '全网最低', '销量第一', '遥遥领先']

    const TEMPLATE_RES = [
      { label: '时代背景开头', re: /随着[^，。！？\n]{1,20}的(?:不断|持续|快速|迅猛)?(?:发展|进步|推进|普及|变化)[，,]?/g },
      { label: '时代背景开头', re: /在当今[^，。！？\n]{0,15}(?:时代|社会)[，,]?/g },
      { label: '时代背景开头', re: /在这个[^，。！？\n]{1,20}的(?:时代|社会)[，,]?/g },
      { label: '宏观背景铺垫', re: /在[^，。！？\n]{2,25}(?:的大背景下|的背景下)[，,]?/g },
      { label: '总结套话', re: /(?:综上所述|总而言之|总的来说|一言以蔽之|归根结底|由此可见)[，,：:]?/g },
      { label: '点评套话', re: /(?:值得注意的是|需要指出的是|众所周知|毫无疑问|不难看出)[，,：:]?/g },
      { label: '空泛号召结尾', re: /让我们(?:一起|携手)[^。！？\n]{2,40}[。！!]?/g },
    ]

    const CONNECTOR_RE = /(^|\n|[。！？])\s*(?:首先|其次|再次|最后|第一|第二|第三|第四|最后一点)[，,]\s*/g

    const BUZZ_REPLACE = [
      [/形成(?:一个)?闭环/g, '走通整套流程'],
      [/完美闭环/g, '顺畅流程'],
      [/打造/g, '做出'],
      [/助力/g, '帮助'],
      [/赋能/g, '支持'],
      [/抓手/g, '切入点'],
      [/闭环/g, '完整流程'],
      [/颗粒度/g, '细致程度'],
      [/底层逻辑/g, '根本道理'],
      [/组合拳/g, '一套做法'],
      [/全方位/g, '各方面'],
      [/多维度/g, '多角度'],
      [/深度融合/g, '深入结合'],
      [/持续发力/g, '继续做'],
      [/注入新动能/g, '添把劲'],
      [/提质增效/g, '提高质量和效率'],
      [/降本增效/g, '省成本、提效率'],
      [/赛道/g, '方向'],
      [/护城河/g, '核心优势'],
      [/顶层设计/g, '整体规划'],
      [/同频共振/g, '步调一致'],
      [/双向奔赴/g, '互相配合'],
      [/拉通/g, '同步'],
      [/占领用户心智|占领心智/g, '让人记住'],
    ]

    const FILLER_RE = /(非常|极其|十分|显著地|极大地|有效地|进一步|不断地|切实地)/g

    function positions(text, needle) {
      const pos = []
      let idx = text.indexOf(needle)
      while (idx >= 0) {
        pos.push(`第${text.slice(0, idx).split('\n').length}行`)
        idx = text.indexOf(needle, idx + Math.max(1, needle.length))
      }
      return pos
    }

    function analyzeAiFlavor(text) {
      const noSpace = text.replace(/\s/g, '')
      const per1000 = (n) => noSpace.length ? (n / noSpace.length * 1000) : 0
      const found = { template: [], connector: [], buzz: [], filler: [] }
      for (const { label, re } of TEMPLATE_RES) {
        re.lastIndex = 0
        let m
        while ((m = re.exec(text)) !== null) {
          found.template.push({ label, text: m[0], line: text.slice(0, m.index).split('\n').length })
          if (m.index === re.lastIndex) re.lastIndex += 1
        }
      }
      CONNECTOR_RE.lastIndex = 0
      let cm
      while ((cm = CONNECTOR_RE.exec(text)) !== null) {
        found.connector.push({ text: cm[0].trim(), line: text.slice(0, cm.index).split('\n').length })
        if (cm.index === CONNECTOR_RE.lastIndex) CONNECTOR_RE.lastIndex += 1
      }
      for (const w of AI_BUZZWORDS) {
        for (const line of positions(text, w)) found.buzz.push({ text: w, line })
      }
      FILLER_RE.lastIndex = 0
      let fm
      while ((fm = FILLER_RE.exec(text)) !== null) {
        found.filler.push({ text: fm[0], line: text.slice(0, fm.index).split('\n').length })
        if (fm.index === FILLER_RE.lastIndex) FILLER_RE.lastIndex += 1
      }
      const notButCount = (text.match(/不是[^。！？\n]{1,40}[，,]而是/g) || []).length
      const dashCount = (text.match(/——/g) || []).length
      const boldCount = (text.match(/\*\*[^*\n]+\*\*/g) || []).length
      const emojiCount = (text.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) || []).length
      const longSentences = text.split(/[。！？!?]/).map((s) => s.trim()).filter((s) => [...s.replace(/\s/g, '')].length > 65).length
      const numberCount = (text.match(/\d+(?:\.\d+)?/g) || []).length
      const quoteCount = (text.match(/[“「『"]/g) || []).length

      const parts = [
        ['万能开头/总结/过渡套话', Math.min(40, Math.round(per1000(found.template.length) * 14)), found.template.length],
        ['机械序号连接（首先/其次/最后等）', Math.min(15, Math.round(per1000(found.connector.length) * 12)), found.connector.length],
        ['AI 高频黑话大词（赋能/抓手/打造等）', Math.min(25, Math.round(per1000(found.buzz.length) * 10)), found.buzz.length],
        ['空洞程度副词与虚词', Math.min(15, Math.round(per1000(found.filler.length) * 5)), found.filler.length],
      ]
      let score = parts.reduce((s, p) => s + p[1], 0)
      const styleNotes = []
      if (notButCount >= 2) { score += 5; styleNotes.push(`「不是…而是…」句式用了 ${notButCount} 次，纠偏腔过重`) }
      if (dashCount > Math.max(2, noSpace.length / 250)) { score += 5; styleNotes.push(`破折号「——」有 ${dashCount} 处，远超自然行文频率`) }
      if (boldCount > 5) { score += 5; styleNotes.push(`加粗 ${boldCount} 处，重点过密像 PPT 提纲`) }
      if (emojiCount > 4) { score += 4; styleNotes.push(`emoji 共 ${emojiCount} 个，堆砌痕迹明显`) }
      if (longSentences >= 2) { score += 5; styleNotes.push(`超过 65 字的长句有 ${longSentences} 句，呼吸感差、拗口`) }
      if (noSpace.length >= 150 && numberCount < 2 && quoteCount < 2) { score += 8; styleNotes.push('全文几乎没有具体数字或人物原话，偏空泛讲道理') }
      score = Math.min(100, score)
      const level = score >= 60 ? '重度 AI 腔' : score >= 35 ? '明显 AI 味' : score >= 15 ? '轻度 AI 腔' : '人味较足'
      return { score, level, parts, found, styleNotes, stats: { chars: noSpace.length, notButCount, dashCount, boldCount, emojiCount, longSentences, numberCount } }
    }

    function deaiClean(a) {
      const text = String(a.text || '')
      if (!text.trim()) throw new Error('text 不能为空')
      if (text.length > 80000) throw new Error('单次去AI味文本请控制在 8 万字符以内，可分章节处理')
      const mode = a.mode === 'diagnose' ? 'diagnose' : 'clean'
      const r = analyzeAiFlavor(text)
      const diagLines = [
        `- **AI 味指数：${r.score} / 100（${r.level}，分数越高 AI 腔越重）**`,
        ...r.parts.map(([label, pts, n]) => `- ${label}：${n} 处（该项扣分 ${pts}）`),
        ...r.styleNotes.map((s) => `- 句式/结构特征：${s}`),
      ]
      if (mode === 'diagnose') {
        const detail = [
          ...r.found.template.map((x) => `| 套话 | ${x.text.replace(/\|/g, '/')} | 第${x.line}行 | 删除开头铺垫或改写为具体场景 |`),
          ...r.found.connector.map((x) => `| 机械序号 | ${x.text.replace(/\|/g, '/')} | 第${x.line}行 | 删掉序号词让句子自然衔接，或改成小标题说结论 |`),
          ...r.found.buzz.map((x) => `| 黑话大词 | ${x.text} | ${x.line} | 换成具体动作或平实说法 |`),
          ...r.found.filler.map((x) => `| 虚词 | ${x.text} | 第${x.line}行 | 直接删除或换成可验证的事实 |`),
        ]
        return ['### 去AI味诊断（diagnose 模式，未改动原文）', ...diagLines, '', ...(detail.length ? ['| 类型 | 命中片段 | 位置 | 修改方向 |', '|---|---|---|---|', ...detail.slice(0, 120)] : ['未命中内置套话库，重点检查内容是否有真实细节与个人表达。'])]
          .join('\n')
      }

      let cleaned = text
      const changes = { removedTemplate: 0, removedConnector: 0, replacedBuzz: 0, removedFiller: 0, strippedBold: 0 }
      for (const { re } of TEMPLATE_RES) {
        cleaned = cleaned.replace(new RegExp(re.source, 'g'), (m) => { changes.removedTemplate += 1; return '' })
      }
      cleaned = cleaned.replace(CONNECTOR_RE, (_m, prefix) => { changes.removedConnector += 1; return prefix })
      for (const [re, rep] of BUZZ_REPLACE) {
        cleaned = cleaned.replace(re, () => { changes.replacedBuzz += 1; return rep })
      }
      cleaned = cleaned.replace(FILLER_RE, () => { changes.removedFiller += 1; return '' })
      cleaned = cleaned.replace(/\*\*([^*\n]+)\*\*/g, (_m, inner) => { changes.strippedBold += 1; return inner })
      cleaned = cleaned.replace(/^[ \t]+/gm, '').replace(/\n{3,}/g, '\n\n').replace(/^[，,；;]+(?=\S)/gm, '').replace(/。\s*。/g, '。').trim()

      const after = analyzeAiFlavor(cleaned)
      const stillHeavy = []
      if (after.stats.numberCount < 2 && cleaned.replace(/\s/g, '').length >= 120) stillHeavy.push('全文仍缺少具体时间、地点、数字或金额——请补 1～2 个真实细节（没有真实数据就写【待填：来源】，不要编数字）')
      if (after.stats.notButCount >= 2) stillHeavy.push('「不是…而是…」句式仍超过 1 处——只留最有力的一次，其余改成正面直陈')
      stillHeavy.push('把开头换成一个具体的人/场景/动作（谁在哪遇到了什么事），把每段第一句写成结论而不是概括性空话')
      stillHeavy.push('默读一遍：拗口、像汇报材料或 PPT 排比的地方，用平时跟同事说话的口吻重写')

      return [
        '### 去AI味诊断与清洗结果',
        ...diagLines,
        '',
        `### 自动清洗处理统计`,
        `- 删除万能套话 ${changes.removedTemplate} 处、删机械序号 ${changes.removedConnector} 处、大词平实化替换 ${changes.replacedBuzz} 处、删空洞虚词 ${changes.removedFiller} 处、去多余粗体 ${changes.strippedBold} 处`,
        `- AI 味指数变化：${r.score} → ${after.score}（注意：机械清洗只能去掉「腔调底稿」，真正去 AI 味还靠下面的细节与人话改写）`,
        '',
        '### 清洗后底稿（可直接在其上改稿，非最终交付稿）',
        cleaned,
        '',
        '### 改写定稿前必做的「加人味」动作',
        ...stillHeavy.map((s) => `- ${s}`),
      ].join('\n')
    }

    function textAudit(a) {
      const text = String(a.text || '')
      if (!text.trim()) throw new Error('text 不能为空')
      const noSpace = text.replace(/\s/g, '')
      const han = (text.match(/[一-龥]/g) || []).length
      const enWords = (text.match(/[A-Za-z][A-Za-z'-]*/g) || []).length
      const paras = text.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean).length
      const ai = analyzeAiFlavor(text)
      const lines = [
        `- 总字符数（不含空白）：${noSpace.length}`,
        `- 汉字数：${han}，英文单词数：${enWords}，自然段数：${paras}`,
        `- 预计阅读时长：约 ${Math.max(1, Math.round((han + enWords * 2) / 400 * 60))} 秒（按 400 字/分钟估算）`,
        `- **AI 味指数：${ai.score} / 100（${ai.level}）**`,
      ]
      const hitPhrases = []
      for (const { label, text: t, line } of ai.found.template) {
        hitPhrases.push(`- [${label}]「${t.trim()}」：第${line}行`)
      }
      for (const w of [...new Set(CLICHE_PHRASES.filter((w) => text.includes(w) && !TEMPLATE_RES.some((r) => r.re.test(w))))]) {
        for (const pos of positions(text, w)) hitPhrases.push(`- [套话词]「${w}」：${pos}`)
      }
      const buzzSummary = ai.found.buzz.map((b) => b.text)
      if (buzzSummary.length) lines.push('', `### AI 黑话大词命中（${buzzSummary.length} 处）`, [...new Set(buzzSummary)].map((w) => `- 「${w}」：${ai.found.buzz.filter((x) => x.text === w).length} 处`).join('\n'))
      const hitExtreme = []
      for (const w of EXTREME_WORDS) {
        const pos = positions(text, w)
        if (pos.length) hitExtreme.push(`- 「${w}」：${pos.length} 处（${pos.slice(0, 5).join('、')}）`)
      }
      lines.push('', `### AI 味套话扫描（命中 ${hitPhrases.length} 处）`, hitPhrases.length ? hitPhrases.slice(0, 40).join('\n') : '未命中常见 AI 味套话', '', `### 广告极限/绝对化用语扫描（命中 ${hitExtreme.length} 种）`, hitExtreme.length ? hitExtreme.join('\n') : '未命中常见广告极限词')
      return lines.join('\n')
    }

    function titleCompare(a) {
      const titles = Array.isArray(a.titles) ? a.titles.map((t) => String(t || '').trim()).filter(Boolean) : []
      if (titles.length < 2) throw new Error('titles 至少需要 2 个标题')
      const targetLen = Number(a.targetLen) > 0 ? Number(a.targetLen) : 20
      const hooks = [
        ['数字钩子', /\d/], ['疑问钩子', /[?？]|为什么|如何|怎么/], ['利益承诺', /省|赚|提升|搞定|轻松|免费|到手/],
        ['痛点共鸣', /焦虑|后悔|踩坑|避坑|崩溃|难|愁/], ['对比反差', /vs|对比|反而|却|不再|告别/i], ['身份代入', /新手|宝妈|学生|职场|打工人/],
      ]
      const lines = [`参考目标字数：${targetLen} 字`, '', '| 序号 | 标题 | 字数 | 命中钩子类型 | 长度提示 |', '|---|---|---|---|---|']
      titles.forEach((t, i) => {
        const len = [...t].length
        const tags = hooks.filter(([, re]) => re.test(t)).map(([name]) => name)
        const tip = len > targetLen * 1.4 ? '偏长，建议精简' : len < targetLen * 0.4 ? '偏短，信息可能不足' : '长度适中'
        lines.push(`| ${i + 1} | ${t.replace(/\|/g, '/')} | ${len} | ${tags.join('、') || '常规陈述'} | ${tip} |`)
      })
      return lines.join('\n')
    }
    return { copy_deai_clean: deaiClean, copy_text_audit: textAudit, copy_title_compare: titleCompare }
  })(),
  ...(() => {
    function hm(s) {
      const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})$/)
      return m && Number(m[1]) <= 23 && Number(m[2]) <= 59 ? Number(m[1]) * 60 + Number(m[2]) : null
    }

    function tripBudget(a) {
      const days = Array.isArray(a.days) ? a.days : []
      if (!days.length) throw new Error('days 不能为空')
      const budget = Number(a.budgetTotal) || 0
      const catTotals = new Map()
      const detailBlocks = [], conflicts = []
      let grandTotal = 0
      for (let di = 0; di < days.length; di += 1) {
        const d = days[di] || {}
        const items = Array.isArray(d.items) ? d.items : []
        const label = String(d.day || `第${di + 1}天`)
        let daySum = 0
        const rows = []
        const timed = []
        for (const it of items) {
          const cost = Number(it.cost) || 0
          const cat = String(it.type || '其他')
          daySum += cost
          catTotals.set(cat, (catTotals.get(cat) || 0) + cost)
          const timeLabel = it.start ? `${it.start}${it.end ? '–' + it.end : ''}` : '待定'
          rows.push(`| ${timeLabel} | ${String(it.title || '未命名').replace(/\|/g, '/')} | ${cat} | ${cost.toFixed(2)} |`)
          const s = hm(it.start), e = hm(it.end)
          if (s !== null && e !== null && e > s) timed.push({ title: String(it.title || '未命名'), s, e })
          else if (it.start) conflicts.push(`${label}「${it.title}」时间格式无效（需 HH:MM 且结束晚于开始）`)
        }
        timed.sort((x, y) => x.s - y.s)
        for (let i = 1; i < timed.length; i += 1) {
          if (timed[i].s < timed[i - 1].e) conflicts.push(`${label}时间重叠：「${timed[i - 1].title}」与「${timed[i].title}」重叠 ${timed[i - 1].e - timed[i].s} 分钟（未计入路途缓冲）`)
        }
        grandTotal += daySum
        detailBlocks.push(`### ${label}（当日小计：${daySum.toFixed(2)}）\n| 时间 | 安排 | 分类 | 费用预估 |\n|---|---|---|---|\n${rows.join('\n')}`)
      }
      const diff = budget - grandTotal
      return [
        '### 分项预算汇总',
        '| 费用分类 | 金额 | 占总预算比例 |',
        '|---|---|---|',
        ...[...catTotals.entries()].map(([k, v]) => `| ${k} | ${v.toFixed(2)} | ${budget > 0 ? (v / budget * 100).toFixed(1) + '%' : '—'} |`),
        `| **总计** | **${grandTotal.toFixed(2)}** | ${budget > 0 ? '100%' : '—'} |`,
        '',
        `- 总预算：${budget > 0 ? budget.toFixed(2) : '未设置'}`,
        `- 预算核对结论：${budget > 0 ? (diff >= 0 ? `预算内结余 ${diff.toFixed(2)}（占预算 ${(diff / budget * 100).toFixed(1)}%）` : `超预算 ${(-diff).toFixed(2)}（超出预算 ${(-diff / budget * 100).toFixed(1)}%），建议压缩部分非必要开销或上调预算`) : '请设置 budgetTotal 以核对预算结余'}`,
        '',
        '### 行程时间表冲突检查',
        conflicts.length ? conflicts.map((c) => `- ${c}`).join('\n') : '已提供 HH:MM 起止时间的活动无重叠（跨地点移动时间请在安排之间预留足够空档）',
        '',
        ...detailBlocks,
      ].join('\n')
    }
    return { life_trip_budget: tripBudget }
  })(),
  govdoc_redhead_docx: (a) => deliver.govdocRedheadDocx(a, wsDir()),
...(() => {
    const AD_WORDS = ['国家级', '世界级', '最高级', '最高端', '最佳', '最好', '第一品牌', '全国第一', '全网第一', '销量第一', '顶尖', '顶级', '极致', '至尊', '王牌', '史上最低', '全网最低', '绝对', '永久', '万能', '包治', '根治', '药到病除', '保证治愈', '百分百', '100%', '稳赚不赔', '保本保息', '零风险', '保收益', '无效退款', '假一赔命', '错过再等一百年']

    function funnelCalc(a) {
      const budget = Number(a.budget)
      const hasBudget = Number.isFinite(budget) && budget > 0
      let impressions = Number(a.impressions)
      const cpm = Number(a.cpm)
      if ((!Number.isFinite(impressions) || impressions <= 0) && hasBudget && cpm > 0) impressions = budget / cpm * 1000
      if (!Number.isFinite(impressions) || impressions <= 0) throw new Error('请提供 impressions（曝光量），或同时提供 budget（预算）与 cpm（千次曝光成本）')
      const ctr = Number(a.ctr)
      const cvr = Number(a.cvr)
      if (!(ctr > 0 && ctr <= 1) || !(cvr > 0 && cvr <= 1)) throw new Error('ctr（点击率）与 cvr（转化率）必须为 0～1 之间的小数（如 2% 填 0.02）')
      const aov = Number(a.aov)
      const clicks = impressions * ctr
      const orders = clicks * cvr
      const spend = hasBudget ? budget : (cpm > 0 ? impressions / 1000 * cpm : 0)
      const revenue = orders * (Number.isFinite(aov) ? aov : 0)
      const cpc = clicks > 0 && spend > 0 ? spend / clicks : null
      const cpa = orders > 0 && spend > 0 ? spend / orders : null
      const roas = spend > 0 && revenue > 0 ? revenue / spend : null
      const lines = [
        '| 漏斗层级/指标 | 测算值 |',
        '|---|---|',
        `| 曝光量 Impressions | ${Math.round(impressions).toLocaleString('en-US')} |`,
        `| 点击量 Clicks（CTR=${(ctr * 100).toFixed(2)}%） | ${Math.round(clicks).toLocaleString('en-US')} |`,
        `| 转化订单 Orders（CVR=${(cvr * 100).toFixed(2)}%） | ${orders.toFixed(1)} |`,
        `| 投入成本 Spend | ${spend.toFixed(2)} |`,
        `| 预计成交额 Revenue（客单价 ${aov || 0}） | ${revenue.toFixed(2)} |`,
        `| CPC（单次点击成本） | ${cpc !== null ? cpc.toFixed(2) : '—'} |`,
        `| CPA（单均获客成本） | ${cpa !== null ? cpa.toFixed(2) : '—'} |`,
        `| ROAS（投入产出比） | ${roas !== null ? roas.toFixed(2) : '—'} |`,
      ]
      if (Number.isFinite(Number(a.targetRevenue)) && aov > 0) {
        const target = Number(a.targetRevenue)
        const needOrders = target / aov
        const needImpressions = needOrders / (ctr * cvr)
        const needBudget = cpm > 0 ? needImpressions / 1000 * cpm : (cpa !== null ? needOrders * cpa : null)
        lines.push('', `目标营收 ${target} 反推：需要订单约 ${needOrders.toFixed(1)} 单、曝光约 ${Math.round(needImpressions).toLocaleString('en-US')} 次${needBudget !== null ? `、预算约 ${needBudget.toFixed(2)}` : ''}${hasBudget ? `（与当前预算差额：${(needBudget !== null ? needBudget - budget : 0).toFixed(2)}）` : ''}`)
      }
      return lines.join('\n')
    }

    function complianceScan(a) {
      const text = String(a.text || '')
      if (!text.trim()) throw new Error('text 不能为空')
      const lines = text.split(/\r?\n/)
      const found = []
      for (const w of AD_WORDS) {
        lines.forEach((line, idx) => {
          const pos = line.indexOf(w)
          if (pos >= 0) {
            const ctx = line.trim().slice(Math.max(0, pos - 8), Math.min(line.length, pos + w.length + 12))
            found.push(`| ${w} | 第${idx + 1}行 | …${ctx.replace(/\|/g, '/')}… |`)
          }
        })
      }
      const uniq = new Set(found.map((r) => r.split('|')[1].trim()))
      return [
        `扫描字数：${[...text].length} 字；命中敏感极限词种类：${uniq.size} 种，共 ${found.length} 处位置。`,
        uniq.size ? '提示：以上词库覆盖常见绝对化用语、虚假承诺与收益承诺敏感表述（非完整广告法禁用词表），建议删除或替换为客观可验证的事实描述。' : '未命中内置常见广告极限词库；仍需结合具体行业监管规定（医疗、金融、教育等）人工复核。',
        '',
        ...(found.length ? ['| 命中词 | 位置 | 上下文片段 |', '|---|---|---|', ...found.slice(0, 80)] : []),
      ].join('\n')
    }
    return { marketing_funnel_calc: funnelCalc, marketing_compliance_scan: complianceScan }
  })(),
  ...(() => {
    function hexToRgb(hex) {
      const m = String(hex || '').trim().replace(/^#/, '').match(/^([0-9a-f]{3}|[0-9a-f]{6})$/i)
      if (!m) throw new Error(`无效的 HEX 颜色：${hex}（应为 #RRGGBB 或 #RGB）`)
      let s = m[1]
      if (s.length === 3) s = s.split('').map((c) => c + c).join('')
      return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
    }
    const toHex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
    const rgbToHex = (r, g, b) => `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`.toUpperCase()

    function luminance([r, g, b]) {
      const f = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) }
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
    }

    function contrast(fgHex, bgHex) {
      const l1 = luminance(hexToRgb(fgHex))
      const l2 = luminance(hexToRgb(bgHex))
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      return {
        ratio,
        normalAA: ratio >= 4.5,
        normalAAA: ratio >= 7,
        largeAA: ratio >= 3,
      }
    }

    function rgbToHsl(r, g, b) {
      r /= 255; g /= 255; b /= 255
      const max = Math.max(r, g, b), min = Math.min(r, g, b)
      let h = 0, s = 0
      const l = (max + min) / 2
      if (max !== min) {
        const d = max - min
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
        if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
        else if (max === g) h = (b - r) / d + 2
        else h = (r - g) / d + 4
        h /= 6
      }
      return [h * 360, s, l]
    }

    function hslToHex(h, s, l) {
      h = ((h % 360) + 360) % 360 / 360
      const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1
        if (t > 1) t -= 1
        if (t < 1 / 6) return p + (q - p) * 6 * t
        if (t < 1 / 2) return q
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
        return p
      }
      if (s === 0) { const v = l * 255; return rgbToHex(v, v, v) }
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s
      const p = 2 * l - q
      return rgbToHex(hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255)
    }

    function contrastCheck(a) {
      const pairs = []
      if (a.foreground && a.background) pairs.push({ foreground: a.foreground, background: a.background, label: '主配色对' })
      if (Array.isArray(a.pairs)) for (const p of a.pairs.slice(0, 30)) if (p.foreground && p.background) pairs.push(p)
      if (!pairs.length) throw new Error('请提供 foreground/background 颜色对或 pairs 数组')
      const out = ['| 说明 | 前景色 | 背景色 | 对比度 | 正文 AA(≥4.5) | 正文 AAA(≥7) | 大字号/图形 AA(≥3) |', '|---|---|---|---|---|---|---|']
      for (const p of pairs) {
        const c = contrast(p.foreground, p.background)
        out.push(`| ${String(p.label || '配色').replace(/\|/g, '/')} | ${String(p.foreground).toUpperCase()} | ${String(p.background).toUpperCase()} | ${c.ratio.toFixed(2)}:1 | ${c.normalAA ? '通过' : '未达标'} | ${c.normalAAA ? '通过' : '未达标'} | ${c.largeAA ? '通过' : '未达标'} |`)
      }
      return out.join('\n')
    }

    function paletteSuggest(a) {
      const hex = String(a.baseColor || '').trim()
      const [r, g, b] = hexToRgb(hex)
      const [h, s, l] = rgbToHsl(r, g, b)
      const scheme = String(a.scheme || 'analogous')
      let specs = []
      if (scheme === 'complementary') specs = [['主色', h, s, l], ['互补色', h + 180, Math.min(0.85, s + 0.05), Math.min(0.85, l + 0.05)], ['互补浅色', h + 180, s * 0.5, 0.94], ['深色文字色', h, Math.min(1, s * 0.6), 0.2]]
      else if (scheme === 'triadic') specs = [['主色', h, s, l], ['三角配色 1', h + 120, s, l], ['三角配色 2', h + 240, s, l], ['浅底色', h + 120, s * 0.4, 0.94]]
      else if (scheme === 'monochromatic') specs = [['深强调', h, s, Math.max(0.18, l - 0.25)], ['主色', h, s, l], ['中间过渡', h, Math.max(0.1, s - 0.1), Math.min(0.85, l + 0.15)], ['浅底背景', h, Math.max(0.05, s * 0.5), 0.95]]
      else specs = [['主色', h, s, l], ['类似色 1', h + 30, s, l], ['类似色 2', h - 30, s, l], ['对比点缀色', h + 180, Math.min(0.9, s * 0.8), l]]
      const lines = [`基础色 ${hex.toUpperCase()}（HSL：${Math.round(h)}°, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%），方案：${scheme}`, '', '| 角色 | HEX | 与白底文字对比参考 | 与白底对比比 |', '|---|---|---|---|']
      for (const [label, hh, ss, ll] of specs) {
        const cHex = hslToHex(hh, Math.max(0, Math.min(1, ss)), Math.max(0, Math.min(1, ll)))
        const cWhite = contrast(cHex, '#FFFFFF')
        lines.push(`| ${label} | ${cHex} | ${cWhite.ratio.toFixed(2)}:1 | ${cWhite.normalAA ? '可用于白底正文' : '仅建议作背景/图形/大标题'} |`)
      }
      return lines.join('\n')
    }
    return { design_contrast_check: contrastCheck, design_palette_suggest: paletteSuggest }
  })(),
  marketing_plan_deck: (a) => deliver.marketingPlanDeck(a, wsDir()),
  design_poster_render: (a) => deliver.designPosterRender(a, wsDir()),
...(() => {
    function readWsFile(p) {
      const ws = process.env.TY_WORKSPACE || process.cwd()
      const abs = path.resolve(ws, String(p || ''))
      const rel = path.relative(ws, abs)
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('文件必须位于工作区内（相对工作区路径）')
      if (/secrets\.(dat|json)|\.session-token|\.server\.lock/i.test(rel)) throw new Error('禁止读取密钥或令牌文件')
      return readFileSync(abs, 'utf8').replace(/^﻿/, '')
    }

    function parseCsv(text, maxRows = 20000) {
      const rows = []
      let row = [], cur = '', inQ = false
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]
        if (inQ) {
          if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i += 1 } else inQ = false } else cur += ch
        } else if (ch === '"') inQ = true
        else if (ch === ',') { row.push(cur.trim()); cur = '' }
        else if (ch === '\n') { row.push(cur.trim()); rows.push(row); row = []; cur = ''; if (rows.length >= maxRows) break }
        else if (ch !== '\r') cur += ch
      }
      if (rows.length < maxRows && (cur !== '' || row.length)) { row.push(cur.trim()); rows.push(row) }
      return rows
    }
    const r2 = (n) => Number.isFinite(n) ? Number(n.toFixed(2)) : '—'

    function profileCsv(a) {
      const raw = a.csvText ? String(a.csvText) : readWsFile(a.path)
      const rows = parseCsv(raw)
      if (rows.length < 2) throw new Error('CSV 需要表头行和至少一行数据')
      const headers = rows[0].map((h, i) => h || `列${i + 1}`)
      const data = rows.slice(1).filter((r) => r.some((v) => v !== ''))
      const uniq = new Set(data.map((r) => r.join('')))
      const out = [`- 总行数：${data.length}，列数：${headers.length}，完全重复行数：${data.length - uniq.size}（占 ${data.length ? r2((data.length - uniq.size) / data.length * 100) : 0}%）`]

      const numCols = []
      const catCols = []
      headers.forEach((h, idx) => {
        const vals = data.map((r) => String(r[idx] ?? '').trim()).filter(Boolean)
        const nums = vals.map(Number)
        const isNum = vals.length > 0 && vals.filter((v) => v !== '' && Number.isFinite(Number(v))).length / vals.length >= 0.85 && vals.every((v) => Number.isFinite(Number(v)) || v === '')
        if (isNum) {
          const s = nums.filter((_, i) => Number.isFinite(nums[i])).sort((x, y) => x - y)
          const n = s.length
          const mean = s.reduce((a, b) => a + b, 0) / n
          const variance = n > 1 ? s.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0
          const q = (p) => s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))] : NaN
          numCols.push(`| ${h} | ${n} | ${data.length - n} | ${r2(mean)} | ${r2(Math.sqrt(variance))} | ${r2(s[0])} | ${r2(q(0.5))} | ${r2(q(0.9))} | ${r2(s[n - 1])} | ${r2(s.reduce((a, b) => a + b, 0))} |`)
        } else {
          const freq = new Map()
          for (const v of vals) freq.set(v, (freq.get(v) || 0) + 1)
          const top = [...freq.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k, c]) => `${k.slice(0, 16)}(${c})`).join('、')
          catCols.push(`| ${h} | ${vals.length} | ${data.length - vals.length} | ${freq.size} | ${top.replace(/\|/g, '/')} |`)
        }
      })
      if (numCols.length) out.push('', '### 数值列统计（样本标准差，P50/P90 为分位数）', '| 列名 | 有效数 | 缺失数 | 均值 | 标准差 | 最小值 | P50 | P90 | 最大值 | 合计 |', '|---|---|---|---|---|---|---|---|---|---|', ...numCols)
      if (catCols.length) out.push('', '### 分类/文本列统计', '| 列名 | 非空数 | 缺失数 | 去重值个数 | Top5 高频值(次数) |', '|---|---|---|---|---|', ...catCols)
      return out.join('\n')
    }

    function periodCompare(a) {
      const prev = Array.isArray(a.previous) ? a.previous.map(Number) : [Number(a.previous)]
      const curr = Array.isArray(a.current) ? a.current.map(Number) : [Number(a.current)]
      if (prev.some((v) => !Number.isFinite(v)) || curr.some((v) => !Number.isFinite(v))) throw new Error('previous 与 current 必须为有效数值或数值数组')
      const labels = Array.isArray(a.labels) ? a.labels : curr.map((_, i) => `第${i + 1}项`)
      const rows = []
      const n = Math.max(prev.length, curr.length)
      for (let i = 0; i < n; i += 1) {
        const p = prev[i], c = curr[i]
        const diff = c - p
        const rate = p !== 0 ? (diff / Math.abs(p)) * 100 : null
        rows.push(`| ${String(labels[i] || `第${i + 1}项`).replace(/\|/g, '/')} | ${r2(p)} | ${r2(c)} | ${r2(diff)} | ${rate === null ? '基期为 0 不可算百分比' : r2(rate) + '%'} |`)
      }
      const sumP = prev.reduce((x, y) => x + y, 0)
      const sumC = curr.reduce((x, y) => x + y, 0)
      const totalRate = sumP !== 0 ? r2((sumC - sumP) / Math.abs(sumP) * 100) + '%' : '基期合计为 0'
      return [
        '| 项目 | 上期/基期 | 本期 | 增减额 | 增长率 |',
        '|---|---|---|---|---|',
        ...rows,
        `| **合计** | **${r2(sumP)}** | **${r2(sumC)}** | **${r2(sumC - sumP)}** | **${totalRate}** |`,
      ].join('\n')
    }
    return { data_profile_csv: profileCsv, data_period_compare: periodCompare }
  })(),
  ...(() => {
    function hostInfo(urlStr) {
      let u
      try { u = new URL(String(urlStr || '')) } catch { return { host: '', root: '', https: false, valid: false } }
      const host = u.hostname.toLowerCase()
      const parts = host.split('.')
      let root = host
      if (parts.length >= 3 && ['com', 'org', 'net', 'gov', 'edu', 'ac'].includes(parts[parts.length - 2]) && parts[parts.length - 1] === 'cn') root = parts.slice(-3).join('.')
      else if (parts.length >= 2) root = parts.slice(-2).join('.')
      return { host, root, https: u.protocol === 'https:', valid: true }
    }

    function tierOf(host) {
      if (/(^|\.)(gov\.cn|gov)$/i.test(host) || host.endsWith('.gov')) return 'A 官方政府/公共部门'
      if (/\.(edu|ac)(\.cn)?$/i.test(host)) return 'A- 高校/科研机构'
      if (/news\.|cctv\.com|xinhuanet\.com|people\.com\.cn|thepaper\.cn|caixin\.com/i.test(host)) return 'B+ 主流新闻媒体'
      if (/zhihu|weixin\.qq|mp\.weixin|csdn|bilibili|douyin|weibo|toutiao|reddit|medium|baijiahao/i.test(host)) return 'C 社区/自媒体/内容平台'
      return 'B 企业/机构官网或一般网站'
    }

    function sourceAudit(a) {
      const sources = Array.isArray(a.sources) ? a.sources : []
      if (!sources.length) throw new Error('sources 不能为空')
      const keyClaims = Array.isArray(a.keyClaims) ? a.keyClaims.map(String).filter(Boolean) : []
      const enriched = sources.map((s, i) => {
        const h = hostInfo(s.url)
        const normHost = h.host.replace(/^www\./, '')
        const claims = Array.isArray(s.claims) ? s.claims.map(String) : []
        const sec = assessSearchResult({ title: s.title || '', url: String(s.url || ''), snippet: claims.join(' ') })
        return { id: i + 1, title: String(s.title || '未命名').replace(/\|/g, '/').slice(0, 60), url: String(s.url || ''), publisher: String(s.publisher || h.root || '—'), ...h, normHost, tier: h.valid ? tierOf(h.host) : '链接无效', claims, sec }
      })
      const roots = new Set(enriched.filter((x) => x.valid).map((x) => x.root))
      const hosts = new Set(enriched.filter((x) => x.valid).map((x) => x.normHost))
      const out = [
        `来源总数：${enriched.length}，不同主域名数：${roots.size}，不同站点主机数：${hosts.size}${enriched.length > roots.size ? '（注意：同一主域名下多个子页/子站不算独立来源）' : ''}`,
        '',
        '| # | 标题 | 发布方 | 主域名 | 协议安全 | 证据等级参考 | 木马/广告/虚假消息识别 |',
        '|---|---|---|---|---|---|---|',
        ...enriched.map((e) => `| ${e.id} | ${e.title} | ${e.publisher.replace(/\|/g, '/')} | ${e.root || '—'} | ${e.valid ? (e.https ? 'HTTPS' : 'HTTP 明文(建议核实)') : '无效 URL'} | ${e.tier} | ${e.sec.tags.slice(0, 4).join('')} |`),
      ]
      if (keyClaims.length) {
        out.push('', '### 关键主张交叉核验（按不同主域名去重统计）')
        for (const claim of keyClaims) {
          const supporters = enriched.filter((e) => e.claims.some((c) => c === claim || (c.length >= 4 && claim.includes(c)) || (claim.length >= 4 && c.includes(claim))))
          const supportRoots = new Set(supporters.map((s) => s.root))
          const level = supportRoots.size >= 2 ? `有 ${supportRoots.size} 个独立主域名支持（满足双源交叉参考）` : supportRoots.size === 1 ? `仅 1 个主域名支持（来源单一，需补充独立来源或标注单一信源）` : '0 个来源标注支持（请在 sources[].claims 中填入该主张对应的支持来源，或补充检索）'
          out.push(`- **${claim}**：${level}`)
        }
      } else {
        out.push('', '提示：传入 keyClaims 并在各 source.claims 标注该来源支持的主张，可自动核验每个主张是否有 ≥2 个不同主域名支持。')
      }
      return out.join('\n')
    }
    return { research_source_audit: sourceAudit }
  })(),
  data_pivot_export: (a) => deliver.dataPivotExport(a, wsDir()),
  data_chart_render: (a) => deliver.dataChartRender(a, wsDir()),
  research_report_docx: (a) => deliver.researchReportDocx(a, wsDir()),
...(() => {
    const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v))
    const pct = (v) => (Number.isFinite(v) ? (v * 100).toFixed(2) + '%' : '—')

    function ratios(a) {
      const revenue = num(a.revenue)
      const cogs = num(a.cogs)
      const netProfit = num(a.netProfit)
      const totalAssets = num(a.totalAssets)
      const currentAssets = num(a.currentAssets)
      const inventory = num(a.inventory) || 0
      const currentLiabilities = num(a.currentLiabilities)
      const totalLiabilities = num(a.totalLiabilities)
      const equity = num(a.equity) ?? (totalAssets !== null && totalLiabilities !== null ? totalAssets - totalLiabilities : null)
      const rows = []
      const add = (name, formula, value, inputDesc) => rows.push(`| ${name} | ${formula} | ${value} | ${inputDesc} |`)
      if (revenue && cogs !== null) add('毛利率', '(营业收入 - 营业成本) / 营业收入', pct((revenue - cogs) / revenue), `(${revenue} - ${cogs}) / ${revenue}`)
      if (revenue && netProfit !== null) add('销售净利率', '净利润 / 营业收入', pct(netProfit / revenue), `${netProfit} / ${revenue}`)
      if (currentAssets !== null && currentLiabilities) add('流动比率', '流动资产 / 流动负债', (currentAssets / currentLiabilities).toFixed(2), `${currentAssets} / ${currentLiabilities}`)
      if (currentAssets !== null && currentLiabilities) add('速动比率', '(流动资产 - 存货) / 流动负债', ((currentAssets - inventory) / currentLiabilities).toFixed(2), `(${currentAssets} - ${inventory}) / ${currentLiabilities}`)
      if (totalAssets && totalLiabilities !== null) add('资产负债率', '总负债 / 总资产', pct(totalLiabilities / totalAssets), `${totalLiabilities} / ${totalAssets}`)
      if (totalAssets && netProfit !== null) add('总资产净利率 ROA', '净利润 / 期末总资产（注：精确口径建议用平均总资产）', pct(netProfit / totalAssets), `${netProfit} / ${totalAssets}`)
      if (equity && netProfit !== null) add('净资产收益率 ROE', '净利润 / 期末股东权益（注：精确口径建议用平均净资产）', pct(netProfit / equity), `${netProfit} / ${equity}`)
      if (!rows.length) throw new Error('输入的字段不足，至少提供 revenue/cogs、currentAssets/currentLiabilities、totalAssets/totalLiabilities 或 revenue/netProfit 之一组数据')
      return ['| 指标 | 计算公式 | 结果 | 代入数值 |', '|---|---|---|---|', ...rows].join('\n')
    }

    function npvRate(rate, flows) {
      let sum = 0
      for (let t = 0; t < flows.length; t += 1) sum += flows[t] / Math.pow(1 + rate, t)
      return sum
    }

    function cashflowNpv(a) {
      const flows = Array.isArray(a.cashFlows) ? a.cashFlows.map(Number) : []
      if (flows.length < 2 || flows.some((v) => !Number.isFinite(v))) throw new Error('cashFlows 至少包含 2 期有效数值（第 0 期通常为初始投资负数）')
      const rate = Number(a.discountRate)
      if (!Number.isFinite(rate) || rate <= -1) throw new Error('discountRate 必须为大于 -1 的小数（如年化 8% 填 0.08）')
      const npv = npvRate(rate, flows)
      let lo = -0.99, hi = 10
      let irr = null
      const nLo = npvRate(lo, flows), nHi = npvRate(hi, flows)
      if (Number.isFinite(nLo) && Number.isFinite(nHi) && nLo * nHi <= 0) {
        for (let i = 0; i < 200; i += 1) {
          const mid = (lo + hi) / 2
          if (npvRate(lo, flows) * npvRate(mid, flows) <= 0) hi = mid
          else lo = mid
        }
        irr = (lo + hi) / 2
      }
      let cum = 0, payback = '未在期限内收回'
      for (let t = 0; t < flows.length; t += 1) {
        const prev = cum
        cum += flows[t]
        if (cum >= 0 && prev < 0 && t > 0) {
          payback = `${(t - 1 + Math.abs(prev) / flows[t]).toFixed(2)} 期（未折现静态口径）`
          break
        } else if (t === 0 && cum >= 0) payback = '0 期（初始即为正）'
      }
      const outflows = flows[0] < 0 ? Math.abs(flows[0]) : flows.reduce((s, v) => s + (v < 0 ? -v / Math.pow(1 + rate, flows.indexOf(v)) : 0), 0)
      const inflowsPv = flows.reduce((s, v, t) => s + (v > 0 ? v / Math.pow(1 + rate, t) : 0), 0)
      return [
        `- 现金流序列：${flows.join(', ')}`,
        `- 折现率：${pct(rate)}`,
        `- **净现值 NPV**：${npv.toFixed(2)}（${npv >= 0 ? '大于等于 0，按该折现率测算具备财务可行性参考' : '小于 0，按该折现率测算收益不足'}）`,
        `- **内部收益率 IRR**：${irr !== null ? pct(irr) : '未在 -99%～1000% 常规区间找到单一实根（现金流符号多次反转时可能多解）'}`,
        `- **静态投资回收期**：${payback}`,
        `- 未来正向流入现值合计：${inflowsPv.toFixed(2)}；初始净流出参考：${outflows.toFixed(2)}`,
      ].join('\n')
    }
    return { finance_ratios: ratios, finance_cashflow_npv: cashflowNpv }
  })(),
  ...(() => {
    const BIAS_RULES = [
      ['性别限制/倾向', /(限男性|仅限男性|男性优先|男士优先|限女性|仅限女性|女性优先|女士优先|男士勿扰|女士勿扰|要求性别|性别：\s*(男|女)(?!性))/g, '建议删除性别限定，除非属于国家明确规定的特殊岗位范围。'],
      ['婚育状况要求', /(已婚已育|已婚未育|未生育|近期无生育计划|三年内不生育|要求.*生育|生孩子.*后|不招.*未婚)/g, '婚育状况属于个人隐私，招聘广告不得限制或询问婚育计划，建议改为岗位能力要求。'],
      ['年龄硬限制', /(\d{2}\s*周岁?\s*(以下|以内)|年龄\s*(不超过|≤|<)\s*\d{2}|35\s*岁以下|30\s*岁以下)/g, '非特殊法定岗位建议避免硬性年龄上限表述，改为描述体能/经验/工作强度等实际岗位要求。'],
      ['地域/户籍歧视', /(本地户口|本地户籍|限本市|限本省|不招.{0,6}(河南|东北|广东|江苏|山东|安徽|四川|湖北|湖南|广西|山西|陕西)|外地人员勿扰)/g, '不得设置户籍限制或地域歧视条件，建议删除。'],
      ['学历院校歧视性表述', /(非985.*勿扰|非211.*勿扰|只要985|只要211|仅限双一流|二本勿扰|大专勿扰)/g, '建议改为「本科及以上学历（或大专及以上）」「具备××专业知识背景」，避免绝对化院校门槛引发争议。'],
    ]

    function jdCompliance(a) {
      const text = String(a.text || '')
      if (!text.trim()) throw new Error('text 不能为空')
      const lines = text.split(/\r?\n/)
      const rows = []
      for (const [name, re, tip] of BIAS_RULES) {
        lines.forEach((line, idx) => {
          re.lastIndex = 0
          if (re.test(line)) rows.push(`| ${name} | 第${idx + 1}行 | ${line.trim().slice(0, 70).replace(/\|/g, '/')} | ${tip} |`)
        })
      }
      return [
        rows.length ? `检出 ${rows.length} 处招聘合规风险表述：` : '未检出内置常见就业歧视/婚育/年龄敏感表述。',
        '',
        ...(rows.length ? ['| 风险类型 | 位置 | 原文片段 | 合规改写建议 |', '|---|---|---|---|', ...rows] : []),
      ].join('\n')
    }

    function weightedScore(a) {
      const dims = Array.isArray(a.dimensions) ? a.dimensions : []
      const candidates = Array.isArray(a.candidates) ? a.candidates : (Array.isArray(a.items) ? a.items : [])
      if (!dims.length || !candidates.length) throw new Error('dimensions 与 candidates 均不能为空')
      const wSum = dims.reduce((s, d) => s + Number(d.weight || 0), 0)
      if (!(wSum > 0)) throw new Error('权重之和必须大于 0')
      const dropExtreme = Boolean(a.dropExtreme)
      const agg = (vals) => {
        let arr = vals.map(Number).filter((v) => Number.isFinite(v))
        if (!arr.length) return 0
        if (dropExtreme && arr.length >= 3) arr = [...arr].sort((x, y) => x - y).slice(1, -1)
        return arr.reduce((x, y) => x + y, 0) / arr.length
      }
      const ranked = candidates.map((c) => {
        let total = 0
        const parts = []
        dims.forEach((d, i) => {
          const w = Number(d.weight || 0) / wSum
          const raw = c.scores?.[d.name] ?? c.scores?.[i]
          const vals = Array.isArray(raw) ? raw : [Number(raw ?? 0)]
          const v = agg(vals)
          const norm = (v / (Number(d.maxScore) > 0 ? Number(d.maxScore) : 5)) * 100
          total += norm * w
          parts.push(`${d.name}:${v.toFixed(2)}`)
        })
        return { name: String(c.name || '候选人'), total, parts: parts.join('；') }
      }).sort((x, y) => y.total - x.total)
      return [
        `评分说明：权重和已归一化为 100%（原权重和 ${wSum}）；${dropExtreme ? '多人评分已去掉一个最高分、一个最低分后取均值；' : '多人评分取算术平均值；'}每项得分折算为百分制后加权。`,
        '',
        '| 排名 | 候选人 | 加权总分 | 各维度原始均分 |',
        '|---|---|---|---|',
        ...ranked.map((r, i) => `| ${i + 1} | ${r.name.replace(/\|/g, '/')} | ${r.total.toFixed(2)} | ${r.parts} |`),
      ].join('\n')
    }
    return { hr_jd_compliance: jdCompliance, hr_weighted_score: weightedScore }
  })(),
  finance_loan_schedule: (a) => deliver.financeLoanSchedule(a, wsDir()),
  hr_payroll_sheet: (a) => deliver.hrPayrollSheet(a, wsDir()),
...(() => {
    const RISK_RULES = [
      { key: '定金/订金混用风险', re: /(定金|订金)[^\n。；]{0,20}(定金|订金)|(定金|订金)/g, note: '核对金额与性质：定金适用定金罚则（一般不得超过主合同标的额20%，超出部分不产生定金效力），订金通常作为预付款处理；注意同一合同中是否两种写法混用。' },
      { key: '自动续约/自动展期条款', re: /(自动续约|自动展期|默认续签|视为续签)[^\n。；]{0,30}/g, note: '核对提前异议通知期限与解约窗口，避免合同期满被自动锁定延长。' },
      { key: '单方解除权约定', re: /(单方解除|有权随时解除|无需承担任何违约责任)[^\n。；]{0,30}/g, note: '核对解除权是否对等（双方是否均可行使），还是仅赋予一方且附带过重免责。' },
      { key: '争议解决管辖约定', re: /(仲裁委员会|仲裁|人民法院|管辖|争议解决)[^\n。；]{0,50}/g, note: '核对约定的是仲裁还是诉讼（仲裁需明确具体仲裁机构，或裁或诉约定无效风险）；管辖法院是否与合同有实际联系。' },
      { key: '违约金比例/金额表述', re: /(违约金|滞纳金|逾期付款)[^\n。；]{0,40}/g, note: '核对违约金比例是否明显偏高（如日千分之几换算年化可能超合理上限）或过低，注意「滞纳金」民事合同中建议表述为「违约金」。' },
      { key: '不可抗力条款', re: /不可抗力[^\n。；]{0,40}/g, note: '核对通知义务、证明文件提供期限与持续多久可解除合同。' },
      { key: '保密义务与期限', re: /(保密期限|保密义务|永久保密)[^\n。；]{0,30}/g, note: '核对保密范围界定与期限合理性（商业核心秘密可长期，一般信息通常约定固定年限）。' },
      { key: '知识产权归属', re: /(知识产权|著作权|所有权归属|职务成果)[^\n。；]{0,40}/g, note: '委托开发/设计类合同需明确成果归属、源代码交付与使用权范围。' },
      { key: '验收标准与异议期', re: /(验收标准|验收期限|视为验收合格|逾期未提出异议)[^\n。；]{0,40}/g, note: '注意「逾期未提异议视为验收合格」条款对交付方有利、对接收方需留足合理检验期。' },
    ]

    const ESSENTIALS = [
      ['签约主体（甲方/乙方）', /甲\s*方|乙\s*方/],
      ['主体身份标识（统一社会信用代码/身份证号）', /统一社会信用代码|身份证号|身份证|纳税人识别号/],
      ['合同价款或报酬金额', /(金额|价款|报酬|费用)[^\n]{0,30}\d/],
      ['大写金额（核对与数字金额一致）', /[壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元]元/],
      ['签订日期', /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/],
      ['签署或盖章位置提示', /(签字|签章|盖章)/],
    ]

    function clauseScan(a) {
      const text = String(a.text || '')
      if (text.trim().length < 20) throw new Error('合同文本过短，请传入完整合同正文 text')
      const lines = text.split(/\r?\n/)
      const out = ['### 风险与重点条款线索扫描（供法律审核定位参考，非法律结论）']
      let totalHits = 0
      for (const r of RISK_RULES) {
        const hits = []
        lines.forEach((line, idx) => {
          if (!line.trim()) return
          r.re.lastIndex = 0
          if (r.re.test(line)) hits.push(`  - 第${idx + 1}行：${line.trim().slice(0, 90)}`)
        })
        if (hits.length) {
          totalHits += hits.length
          out.push(`\n**${r.key}**（命中 ${hits.length} 处）\n  审核提示：${r.note}\n${hits.slice(0, 6).join('\n')}`)
        }
      }
      out.push('', `### 合同基础要素关键词完整性核对`, ...ESSENTIALS.map(([label, re]) => `- [${re.test(text) ? '已检出关键词' : '未检出，需人工确认'}] ${label}`))
      out.push('', `汇总：共定位 ${totalHits} 处重点条款线索。请结合合同性质、谈判地位与现行法律逐条审核。`)
      return out.join('\n')
    }
    return { legal_clause_scan: clauseScan }
  })(),
  legal_revision_table: (a) => deliver.legalRevisionTable(a, wsDir()),
...(() => {
    const DIFFS = ['易', '中', '难']

    function blueprintCheck(a) {
      const items = Array.isArray(a.items) ? a.items : []
      if (!items.length) throw new Error('items 不能为空（每项含 knowledge/type/difficulty/count/scorePerItem）')
      const targetTotal = Number(a.targetTotal) > 0 ? Number(a.targetTotal) : 100
      const rows = []
      const byDiff = { 易: { score: 0, count: 0 }, 中: { score: 0, count: 0 }, 难: { score: 0, count: 0 } }
      let totalScore = 0, totalCount = 0
      const unknownDiff = []
      for (const it of items) {
        const count = Number(it.count)
        const sp = Number(it.scorePerItem)
        if (!(count > 0) || !(sp > 0)) throw new Error(`题目「${it.knowledge || it.type || '?'}」的题量 count 与单题分值 scorePerItem 必须大于 0`)
        const d = String(it.difficulty || '中').trim()
        const score = count * sp
        totalScore += score
        totalCount += count
        if (byDiff[d]) { byDiff[d].score += score; byDiff[d].count += count }
        else unknownDiff.push(d)
        rows.push(`| ${String(it.knowledge || '—').replace(/\|/g, '/')} | ${String(it.type || '—').replace(/\|/g, '/')} | ${d} | ${count} | ${sp} | ${score} | ${(score / targetTotal * 100).toFixed(1)}% |`)
      }
      const ratioTarget = a.targetRatio && typeof a.targetRatio === 'object' ? a.targetRatio : null
      const diffTable = DIFFS.map((d) => {
        const curRatio = byDiff[d].score / targetTotal
        const t = ratioTarget && Number.isFinite(Number(ratioTarget[d])) ? Number(ratioTarget[d]) : null
        const tScore = t !== null ? Math.round(t * targetTotal * 10) / 10 : null
        const gap = tScore !== null ? `偏差 ${(byDiff[d].score - tScore >= 0 ? '+' : '') + (byDiff[d].score - tScore).toFixed(1)} 分` : ''
        return `| ${d} | ${byDiff[d].count} | ${byDiff[d].score} | ${(curRatio * 100).toFixed(1)}% | ${t !== null ? (t * 100).toFixed(0) + '%（约 ' + tScore + ' 分）' : '—'} | ${gap} |`
      })
      const sumOk = Math.abs(totalScore - targetTotal) < 0.001
      return [
        `总题量：${totalCount} 题；合计总分：${totalScore} 分；目标满分：${targetTotal} 分 → **${sumOk ? '总分核对一致' : `总分不一致（相差 ${(totalScore - targetTotal > 0 ? '+' : '') + (totalScore - targetTotal).toFixed(2)} 分）`}**`,
        unknownDiff.length ? `提示：存在非标准难度标签「${[...new Set(unknownDiff)].join('、')}」（难度统计未计入，建议统一用 易/中/难）` : '',
        '',
        '### 双向细目明细',
        '| 知识点/模块 | 题型 | 难度 | 题量 | 单题分值 | 小计分值 | 分值占比(按目标满分) |',
        '|---|---|---|---|---|---|---|',
        ...rows,
        '',
        '### 难度结构核对',
        '| 难度 | 题量 | 分值 | 分值占比 | 目标占比 | 与目标差额 |',
        '|---|---|---|---|---|---|',
        ...diffTable,
      ].filter(Boolean).join('\n')
    }

    function rubricScore(a) {
      const dims = Array.isArray(a.dimensions) ? a.dimensions : []
      if (!dims.length) throw new Error('dimensions 不能为空')
      let wSum = dims.reduce((s, d) => s + Number(d.weight || 0), 0)
      if (!(wSum > 0)) throw new Error('维度权重之和必须大于 0')
      const items = Array.isArray(a.items) ? a.items : [{ name: '本次对象', scores: a.scores || [] }]
      const results = items.map((it) => {
        let total = 0
        const details = []
        dims.forEach((d, i) => {
          const w = Number(d.weight || 0) / wSum
          const raw = Array.isArray(it.scores?.[i]) ? it.scores[i].map(Number) : [Number(it.scores?.[i] ?? 0)]
          const avg = raw.reduce((x, y) => x + y, 0) / raw.length
          const maxScore = Number(d.maxScore) > 0 ? Number(d.maxScore) : 5
          const scaled = (avg / maxScore) * 100
          total += scaled * w
          details.push(`${d.name || `维度${i + 1}`}:${avg.toFixed(2)}/${maxScore}`)
        })
        return { name: String(it.name || '未命名'), total, details: details.join('；') }
      }).sort((x, y) => y.total - x.total)
      return [
        `权重合计已自动归一化（原权重和 ${wSum}，折算为百分制总分），维度：${dims.map((d) => `${d.name}(权重${((Number(d.weight || 0) / wSum) * 100).toFixed(1)}%)`).join('、')}`,
        '',
        '| 名次 | 名称 | 百分制加权总分 | 各维度得分明细 |',
        '|---|---|---|---|',
        ...results.map((r, i) => `| ${i + 1} | ${r.name.replace(/\|/g, '/')} | ${r.total.toFixed(2)} | ${r.details} |`),
      ].join('\n')
    }
    return { edu_blueprint_check: blueprintCheck, edu_rubric_score: rubricScore }
  })(),
  edu_exam_pack: (a) => deliver.eduExamPack(a, wsDir())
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

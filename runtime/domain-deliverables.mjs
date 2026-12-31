import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  safeWorkspacePath, buildDocx, readXlsx, buildXlsx, buildPptx, buildGovdocDocx,
} from './office-suite.mjs'
import { buildChartSvg, buildPosterSvg, renderSvgWithBrowser } from './visual-render.mjs'
import { assessSearchResult } from './web-guard.mjs'

function saveBinary(wsDir, rawPath, ext, buf) {
  const p = String(rawPath || '').trim()
  const target = p.toLowerCase().endsWith(ext) ? p : `${p}${ext}`
  const abs = safeWorkspacePath(wsDir, target, { forWrite: true })
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, buf)
  const size = readFileSync(abs).length
  return { abs, size, kb: (size / 1024).toFixed(1) }
}

function safeFileName(s) {
  return String(s || '').replace(/[<>:"/\\|?*\r\n]/g, '_').trim().slice(0, 60) || '交付文件'
}

function csvParse(text) {
  const src = String(text || '').replace(/^﻿/, '')
  const rows = []
  let row = [], field = '', inQ = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inQ) {
      if (ch === '"') { if (src[i + 1] === '"') { field += '"'; i += 1 } else inQ = false } else field += ch
    } else if (ch === '"' && field === '') inQ = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1
      row.push(field); rows.push(row); row = []; field = ''
    } else field += ch
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''))
}

function loadTableRows(wsDir, relPath, sheetName = '') {
  const abs = safeWorkspacePath(wsDir, relPath, { forWrite: false })
  const ext = path.extname(abs).toLowerCase()
  let headers = [], rows = []
  if (ext === '.xlsx') {
    const sheets = readXlsx(readFileSync(abs), { sheetName: sheetName || undefined, maxRows: 50000 })
    const sheet = sheets[0]
    if (!sheet || !sheet.rows.length) throw new Error('表格为空或找不到指定 Sheet')
    headers = sheet.rows[0].map((x) => String(x ?? '').trim())
    rows = sheet.rows.slice(1).map((r) => headers.map((_, i) => r[i] ?? ''))
  } else if (ext === '.csv' || ext === '.txt') {
    const raw = csvParse(readFileSync(abs, 'utf8'))
    headers = (raw[0] || []).map((x) => String(x).trim())
    rows = raw.slice(1).map((r) => headers.map((_, i) => r[i] ?? ''))
  } else throw new Error(`仅支持读取 .xlsx 或 .csv 文件，当前为 ${ext}`)
  return { abs, headers, rows }
}

function passFilter(cell, op, target) {
  const s = String(cell ?? '').trim()
  const n = Number(s), t = Number(target)
  switch (String(op || 'eq')) {
    case 'eq': return s === String(target) || (s !== '' && target !== '' && n === t)
    case 'neq': return !(s === String(target))
    case 'gt': return Number.isFinite(n) && Number.isFinite(t) && n > t
    case 'gte': return Number.isFinite(n) && Number.isFinite(t) && n >= t
    case 'lt': return Number.isFinite(n) && Number.isFinite(t) && n < t
    case 'lte': return Number.isFinite(n) && Number.isFinite(t) && n <= t
    case 'contains': return s.includes(String(target))
    default: throw new Error(`不支持的筛选操作符 op：${op}（支持 eq/neq/gt/gte/lt/lte/contains）`)
  }
}

/* ── 1. 公文：GB/T 9704 红头公文 Word ── */
export function govdocRedheadDocx(a, wsDir) {
  if (!a.title || !String(a.title).trim()) throw new Error('缺少公文标题 title')
  if (!Array.isArray(a.blocks) || !a.blocks.length) throw new Error('正文 blocks 不能为空')
  const blocks = a.blocks.map((b) => (typeof b === 'string' ? { type: 'paragraph', text: b } : b))
  const buf = buildGovdocDocx({
    issuer: String(a.issuer || '').replace(/文件$/, ''),
    docNumber: String(a.docNumber || ''),
    title: String(a.title),
    recipients: String(a.recipients || ''),
    blocks, signoff: String(a.signoff || a.issuer || ''),
    dateText: String(a.dateText || ''), cc: String(a.cc || ''), printer: String(a.printer || ''),
  })
  const out = saveBinary(wsDir, a.path || '输出/红头公文.docx', '.docx', buf)
  return [
    `已生成红头公文 Word 文件：${out.abs}`,
    `- 文件大小：${out.kb} KB（标准 A4、公文版心页边距：上 3.7cm 下 3.5cm 左 2.8cm 右 2.6cm）`,
    `- 版式要素：红色发文机关标志、发文字号（六角括号〔〕自动规范）、红色分隔线、二号黑体居中标题、三号仿宋正文（固定行距 28.8 磅、首行缩进 2 字符）、一级黑体/二级楷体标题、右对齐落款成文日期、版记${a.cc || a.printer ? '已含抄送/印发栏' : '（可选抄送与印发信息）'}。`,
    `- 提示：未安装仿宋_GB2312/方正小标宋的电脑会使用系统标准仿宋与黑体渲染，均为可修改标准字体。`,
  ].join('\n')
}

/* ── 2. 法律：合同审查修订对照表 Word ── */
export function legalRevisionTable(a, wsDir) {
  const items = Array.isArray(a.items) ? a.items : []
  if (!items.length) throw new Error('items 不能为空，每项需含 original / issue / suggestion')
  const rows = items.map((it, i) => [
    String(it.clause || `条款 ${i + 1}`),
    String(it.original || ''),
    `【${it.riskLevel || '中'}风险】${it.issue || ''}`,
    String(it.suggestion || ''),
  ])
  const blocks = []
  if (a.partyInfo) blocks.push({ type: 'paragraph', text: `审查对象：${a.partyInfo}` })
  if (a.summary) blocks.push({ type: 'heading1', text: '一、整体审查结论' }, { type: 'paragraph', text: String(a.summary) })
  blocks.push({ type: 'heading1', text: '二、逐条修订对照（原条款 → 风险分析 → 建议修订后条款）' }, { type: 'table', headers: ['条款位置', '原条款原文', '风险与问题分析', '建议修订后条款'], rows })
  const buf = buildDocx({ title: `${a.contractTitle || '合同'}修订对照表`, blocks })
  const out = saveBinary(wsDir, a.path || `输出/${safeFileName(a.contractTitle || '合同')}修订对照表.docx`, '.docx', buf)
  const counts = { 高: 0, 中: 0, 低: 0 }
  for (const it of items) counts[it.riskLevel === '高' || it.riskLevel === '低' ? it.riskLevel : '中'] += 1
  return `已生成合同修订对照 Word：${out.abs}\n- 文件大小：${out.kb} KB；共 ${items.length} 条修订建议（高风险 ${counts['高']}、中风险 ${counts['中']}、低风险 ${counts['低']}）。\n- 文档可直接在 Word/WPS 中打开编辑，逐条与对方核对谈判。`
}

/* ── 3. 数据分析：分组汇总透视出 Excel + 图表 PNG/SVG ── */
export function dataPivotExport(a, wsDir) {
  const { abs: srcAbs, headers, rows } = loadTableRows(wsDir, a.path, a.sheetName)
  const colIndex = (name) => {
    const idx = headers.indexOf(String(name))
    if (idx < 0) throw new Error(`找不到列「${name}」，现有列名：${headers.join('、')}`)
    return idx
  }
  const filters = Array.isArray(a.filters) ? a.filters : []
  const groupCols = Array.isArray(a.groupBy) ? a.groupBy.map(String) : []
  const metrics = Array.isArray(a.metrics) && a.metrics.length ? a.metrics : [{ column: headers[0], agg: 'count' }]
  for (const m of metrics) if (m.agg !== 'count') colIndex(m.column)
  const mLabels = metrics.map((m) => String(m.name || `${m.column || '记录'}_${m.agg || 'count'}`))
  const filtered = rows.filter((r) => filters.every((f) => passFilter(r[colIndex(f.column)], f.op, f.value)))

  let summaryRows = [], headersOut = []
  if (groupCols.length) {
    const gIdx = groupCols.map(colIndex)
    const groups = new Map()
    for (const r of filtered) {
      const key = gIdx.map((i) => String(r[i] ?? '')).join('\u0000')
      if (!groups.has(key)) groups.set(key, { keys: gIdx.map((i) => r[i]), items: [] })
      groups.get(key).items.push(r)
    }
    summaryRows = [...groups.values()].map((g) => [...g.keys, ...metrics.map((m) => {
      const vals = m.agg === 'count' ? g.items.map(() => 1) : g.items.map((r) => Number(r[colIndex(m.column)])).filter(Number.isFinite)
      if (!vals.length) return 0
      if (m.agg === 'avg') return Number((vals.reduce((s, x) => s + x, 0) / vals.length).toFixed(4))
      if (m.agg === 'max') return Math.max(...vals)
      if (m.agg === 'min') return Math.min(...vals)
      return Number(vals.reduce((s, x) => s + x, 0).toFixed(4))
    })])
    headersOut = [...groupCols, ...mLabels]
    if (a.sortBy) {
      const sIdx = headersOut.indexOf(String(a.sortBy))
      if (sIdx >= 0) summaryRows.sort((x, y) => Number(y[sIdx]) - Number(x[sIdx]))
    }
  } else {
    headersOut = mLabels
    summaryRows = [metrics.map((m) => {
      const vals = m.agg === 'count' ? filtered.map(() => 1) : filtered.map((r) => Number(r[colIndex(m.column)])).filter(Number.isFinite)
      if (!vals.length) return 0
      if (m.agg === 'avg') return Number((vals.reduce((s, x) => s + x, 0) / vals.length).toFixed(4))
      if (m.agg === 'max') return Math.max(...vals)
      if (m.agg === 'min') return Math.min(...vals)
      return Number(vals.reduce((s, x) => s + x, 0).toFixed(4))
    })]
  }
  const detailLimit = Math.min(10000, filtered.length)
  const buf = buildXlsx({ sheets: [
    { name: '分组汇总结果', rows: [headersOut, ...summaryRows] },
    { name: `筛选明细(${detailLimit}行)`, rows: [headers, ...filtered.slice(0, detailLimit)] },
  ] })
  const out = saveBinary(wsDir, a.outputPath || '输出/数据汇总结果.xlsx', '.xlsx', buf)
  const preview = [headersOut.join(' | '), ...summaryRows.slice(0, 12).map((r) => r.join(' | '))].join('\n')
  return `已完成筛选与分组汇总并生成 Excel：${out.abs}\n- 源文件：${srcAbs}；原始 ${rows.length} 行 → 筛选后 ${filtered.length} 行 → 汇总 ${summaryRows.length} 组（明细 Sheet 写入前 ${detailLimit} 行）\n- 文件大小：${out.kb} KB\n\n前 ${Math.min(12, summaryRows.length)} 行预览：\n${preview}`
}

export function dataChartRender(a, wsDir) {
  const svg = buildChartSvg({ type: a.type || 'bar', title: a.title, labels: a.labels, values: a.values, series: a.series, seriesName: a.seriesName, width: a.width || 1200, height: a.height || 760 })
  const m = svg.match(/width="(\d+)" height="(\d+)"/)
  const W = Number(m[1]), H = Number(m[2])
  const baseRaw = String(a.outputPath || '输出/图表').replace(/\.(svg|png)$/i, '')
  const svgAbs = safeWorkspacePath(wsDir, baseRaw + '.svg', { forWrite: true })
  const pngAbs = safeWorkspacePath(wsDir, baseRaw + '.png', { forWrite: true })
  const r = renderSvgWithBrowser(svg, svgAbs, pngAbs, { width: W, height: H })
  const lines = [
    `已生成数据图表（${a.type || 'bar'}）：${a.title || ''}`,
    `- 矢量 SVG 源稿：${svgAbs}（可无限放大、可在浏览器/设计软件打开）`,
    r.pngRendered
      ? `- 高清 PNG 图片：${r.pngPath}（由 ${r.renderer} 渲染，尺寸 ${W}×${H}，可直接插入 Word/PPT 或发消息）`
      : '- PNG 未生成：本机未找到可用的 Edge/Chrome 渲染器或渲染超时，已交付矢量 SVG（可在浏览器打开后另存图片）。',
  ]
  return lines.join('\n')
}

/* ── 4. 设计：海报 SVG + PNG ── */
export function designPosterRender(a, wsDir) {
  if (!a.title || !String(a.title).trim()) throw new Error('海报主标题 title 不能为空')
  const svg = buildPosterSvg({ title: a.title, subtitle: a.subtitle, points: a.points, badge: a.badge, footer: a.footer, size: a.size || 'xhs', palette: a.palette || 'ocean', layout: a.layout || 'bold', width: a.width, height: a.height })
  const m = svg.match(/width="(\d+)" height="(\d+)"/)
  const W = Number(m[1]), H = Number(m[2])
  const baseRaw = String(a.outputPath || `输出/海报-${safeFileName(a.title).slice(0, 12)}`).replace(/\.(svg|png)$/i, '')
  const svgAbs = safeWorkspacePath(wsDir, baseRaw + '.svg', { forWrite: true })
  const pngAbs = safeWorkspacePath(wsDir, baseRaw + '.png', { forWrite: true })
  const r = renderSvgWithBrowser(svg, svgAbs, pngAbs, { width: W, height: H })
  return [
    `已完成海报设计与排版，生成文件：`,
    `- 尺寸与风格：${W}×${H}（${a.size || 'xhs'} 预设），配色 ${a.palette || 'ocean'}，版式 ${a.layout || 'bold'}`,
    `- 矢量设计源稿 SVG：${svgAbs}（可导入 Figma/Illustrator/浏览器继续修改文字与颜色）`,
    r.pngRendered
      ? `- 成品 PNG 图片：${r.pngPath}（由 ${r.renderer} 高清渲染，可直接发布使用）`
      : '- PNG 未生成：未检测到 Edge/Chrome 渲染器，已交付矢量 SVG 源稿（可用浏览器打开截图导出 PNG）。',
  ].join('\n')
}

/* ── 5. 教育：试卷 + 答案解析 Word + 题型统计 Excel ── */
const QTYPE_LABEL = { single: '单选题', multi: '多选题', judge: '判断题', fill: '填空题', short: '简答题', essay: '论述题' }
export function eduExamPack(a, wsDir) {
  const qs = Array.isArray(a.questions) ? a.questions : []
  if (!qs.length) throw new Error('questions 不能为空')
  for (const [i, q] of qs.entries()) if (!q.stem || !(Number(q.score) > 0)) throw new Error(`第 ${i + 1} 题缺少题干 stem 或有效分值 score`)
  const dirRaw = String(a.outputDir || `输出/${safeFileName(a.title || '试卷')}`).trim()
  const outDirAbs = path.dirname(safeWorkspacePath(wsDir, path.join(dirRaw, '试卷占位.txt'), { forWrite: true }))
  mkdirSync(outDirAbs, { recursive: true })
  const baseName = safeFileName(a.title || '考试试卷')
  const actualScore = qs.reduce((s, q) => s + Number(q.score), 0)
  const totalScore = Number(a.totalScore) > 0 ? Number(a.totalScore) : actualScore
  const duration = Number(a.durationMin) || 90

  const paperBlocks = [
    { type: 'paragraph', text: `科目：${a.subject || '综合'}　　考试时间：${duration} 分钟　　满分：${actualScore} 分` },
    { type: 'paragraph', text: '姓名：______________　　班级：______________　　准考证号：______________' },
  ]
  const optLetter = (i) => String.fromCharCode(65 + i)
  qs.forEach((q, i) => {
    const label = QTYPE_LABEL[q.type] || '题目'
    paperBlocks.push({ type: 'paragraph', text: `${i + 1}.（${label}，${q.score} 分）${q.stem}` })
    if (Array.isArray(q.options)) q.options.forEach((op, oi) => paperBlocks.push({ type: 'paragraph', text: `${optLetter(oi)}. ${op}` }))
    else if (q.options && typeof q.options === 'object') for (const [k, v] of Object.entries(q.options)) paperBlocks.push({ type: 'paragraph', text: `${k}. ${v}` })
    if (q.type === 'short' || q.type === 'essay') paperBlocks.push({ type: 'paragraph', text: '' }, { type: 'paragraph', text: '' })
  })

  const ansBlocks = [{ type: 'paragraph', text: `适用试卷：${a.title || '考试试卷'}（满分 ${actualScore} 分）` }, { type: 'heading1', text: '一、答案速查' }]
  ansBlocks.push({ type: 'table', headers: ['题号', '题型', '分值', '参考答案'], rows: qs.map((q, i) => [String(i + 1), QTYPE_LABEL[q.type] || String(q.type || '题目'), String(q.score), String(q.answer ?? '')]) })
  ansBlocks.push({ type: 'heading1', text: '二、逐题解析' })
  qs.forEach((q, i) => {
    ansBlocks.push({ type: 'heading3', text: `第 ${i + 1} 题（${q.score} 分）` }, { type: 'paragraph', text: `答案：${q.answer ?? ''}` })
    if (q.analysis) ansBlocks.push({ type: 'paragraph', text: `解析：${q.analysis}` })
    if (q.knowledge) ansBlocks.push({ type: 'paragraph', text: `考查知识点：${q.knowledge}` })
  })

  const byType = new Map()
  qs.forEach((q) => {
    const label = QTYPE_LABEL[q.type] || String(q.type || '题目')
    const cur = byType.get(label) || { count: 0, score: 0 }
    cur.count += 1; cur.score += Number(q.score)
    byType.set(label, cur)
  })
  const paperBuf = buildDocx({ title: a.title || '考试试卷', blocks: paperBlocks })
  const ansBuf = buildDocx({ title: `${a.title || '考试试卷'}·参考答案与解析`, blocks: ansBlocks })
  const statBuf = buildXlsx({ sheets: [
    { name: '题型分值统计', rows: [['题型', '题量', '分值合计', '分值占比'], ...[...byType.entries()].map(([k, v]) => [k, v.count, v.score, `${((v.score / actualScore) * 100).toFixed(1)}%`]), ['合计', qs.length, actualScore, '100.0%']] },
    { name: '逐题双向细目', rows: [['题号', '题型', '知识点', '分值', '参考答案'], ...qs.map((q, i) => [i + 1, QTYPE_LABEL[q.type] || String(q.type || ''), q.knowledge || '未标注', Number(q.score), String(q.answer ?? '')])] },
  ] })

  const writeLocal = (fileName, buf) => {
    const abs = safeWorkspacePath(wsDir, path.relative(path.resolve(wsDir), path.join(outDirAbs, fileName)), { forWrite: true })
    writeFileSync(abs, buf)
    return abs
  }
  const p1 = writeLocal(`${baseName}-学生试卷.docx`, paperBuf)
  const p2 = writeLocal(`${baseName}-答案与解析（教师用）.docx`, ansBuf)
  const p3 = writeLocal(`${baseName}-题型与细目统计.xlsx`, statBuf)
  const mismatch = Number(a.totalScore) > 0 && Math.abs(actualScore - Number(a.totalScore)) > 1e-6
  return [
    `已生成整套试卷文件（共 3 个可编辑文件）：`,
    `- 学生试卷 Word：${p1}（卷头信息栏、题型分值、选项、简答题留白齐全，A4 可直接打印）`,
    `- 教师答案与解析 Word：${p2}（答案速查表 + 逐题答案/解析/知识点）`,
    `- 题型与细目统计 Excel：${p3}（题型分值占比与双向细目表）`,
    `- 实际题目分值合计：${actualScore} 分（${qs.length} 题）。${mismatch ? `【注意】题目分值合计 ${actualScore} 与设定满分 ${a.totalScore} 不一致，卷面满分已按实际分值 ${actualScore} 印制，请核对各题 score！` : '分值核对一致。'}`,
  ].join('\n')
}

/* ── 6. 财务：贷款还款计划表 Excel ── */
export function financeLoanSchedule(a, wsDir) {
  const P = Number(a.principal), ratePct = Number(a.annualRatePct), n = Math.round(Number(a.months))
  if (!(P > 0) || !Number.isFinite(ratePct) || ratePct < 0 || !(n >= 1 && n <= 600)) throw new Error('请提供有效参数：principal>0、annualRatePct>=0、months 为 1～600 的整数')
  const method = a.method === 'equal_principal' ? 'equal_principal' : 'equal_payment'
  const r = ratePct / 100 / 12
  const r2 = (x) => Math.round(x * 100) / 100

  const simulate = (m) => {
    let remain = P, totalInt = 0
    const rows = []
    const pmtFixed = r > 0 ? P * r * Math.pow(1 + r, n) / (Math.pow(1 + r, n) - 1) : P / n
    for (let k = 1; k <= n; k += 1) {
      const interest = r2(remain * r)
      let principalPay = m === 'equal_principal' ? P / n : pmtFixed - interest
      if (k === n || principalPay > remain) principalPay = remain
      principalPay = r2(principalPay)
      const payment = r2(principalPay + interest)
      remain = r2(Math.max(0, remain - principalPay))
      totalInt = r2(totalInt + interest)
      let dateLabel = ''
      if (a.startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(a.startDate))) {
        const d = new Date(`${a.startDate}T00:00:00Z`)
        d.setUTCMonth(d.getUTCMonth() + k)
        dateLabel = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
      }
      rows.push([k, dateLabel, payment, principalPay, interest, remain, totalInt])
    }
    return { rows, totalInt, totalPay: r2(P + totalInt), firstPay: rows[0][2], lastPay: rows[rows.length - 1][2] }
  }
  const cur = simulate(method)
  const other = simulate(method === 'equal_payment' ? 'equal_principal' : 'equal_payment')
  const otherName = method === 'equal_payment' ? '等额本金' : '等额本息'
  const curName = method === 'equal_payment' ? '等额本息' : '等额本金'
  const sumRows = ['合计', '', r2(cur.rows.reduce((s, r) => s + r[2], 0)), r2(cur.rows.reduce((s, r) => s + r[3], 0)), r2(cur.rows.reduce((s, r) => s + r[4], 0)), cur.rows[cur.rows.length - 1][5], cur.rows[cur.rows.length - 1][6]]

  const summaryRows = [
    ['项目', '数值'],
    ['贷款本金（元）', P], ['年利率（%）', ratePct], ['还款期数（期）', n], ['还款方式', curName],
    [method === 'equal_payment' ? '每月固定月供（元）' : '首月月供（元）', cur.firstPay],
    ...(method === 'equal_principal' ? [['末月月供（元）', cur.lastPay]] : []),
    ['总利息（元）', cur.totalInt], ['本息合计（元）', cur.totalPay],
    ['— 方案对比 —', ''],
    [`若改用${otherName}：总利息（元）`, other.totalInt],
    [method === 'equal_payment' ? `改用等额本金可少付利息（元）` : `当前等额本金比等额本息少付利息（元）`, r2(other.totalInt < cur.totalInt ? cur.totalInt - other.totalInt : other.totalInt - cur.totalInt)],
  ]
  const detailRows = [['期次', '还款日期', '月供（元）', '还本（元）', '还息（元）', '剩余本金（元）', '累计利息（元）'], ...cur.rows, sumRows]
  const buf = buildXlsx({ sheets: [{ name: '贷款方案汇总', rows: summaryRows }, { name: '逐期还款计划', rows: detailRows }] })
  const out = saveBinary(wsDir, a.path || '输出/贷款还款计划.xlsx', '.xlsx', buf)
  return `已生成还款计划表 Excel：${out.abs}\n- 本金 ${P} 元、年利率 ${ratePct}%、${n} 期（${curName}）：${method === 'equal_payment' ? `月供 ${cur.firstPay} 元` : `首月月供 ${cur.firstPay} 元、逐月递减至 ${cur.lastPay} 元`}\n- 总利息 ${cur.totalInt} 元，本息合计 ${cur.totalPay} 元。\n- 对比参考：同条件下${otherName}总利息为 ${other.totalInt} 元。明细表共 ${cur.rows.length} 期，含剩余本金与累计利息列，末期待还差已调平。`
}

/* ── 7. 人力：工资表与个税测算 Excel ── */
export function hrPayrollSheet(a, wsDir) {
  const list = Array.isArray(a.employees) ? a.employees : []
  if (!list.length) throw new Error('employees 不能为空')
  const brackets = [[3000, 0.03, 0], [12000, 0.1, 210], [25000, 0.2, 1410], [35000, 0.25, 2660], [55000, 0.3, 4410], [80000, 0.35, 7160], [Infinity, 0.45, 15160]]
  const taxOf = (t) => {
    if (t <= 0) return 0
    const b = brackets.find((x) => t <= x[0])
    return Math.round((t * b[1] - b[2]) * 100) / 100
  }
  const r2 = (x) => Math.round(x * 100) / 100
  const rows = list.map((e) => {
    const base = Number(e.baseSalary) || 0
    const bonus = Number(e.bonus) || 0, allow = Number(e.allowance) || 0
    const rate = e.overtimeRate != null ? Number(e.overtimeRate) : 1.5
    const ot = r2((Number(e.overtimeHours) || 0) * (base / 21.75 / 8) * rate)
    const gross = r2(base + bonus + allow + ot)
    const si = r2(Number(e.socialInsurance) || 0), hf = r2(Number(e.housingFund) || 0), sp = r2(Number(e.specialDeduction) || 0)
    const taxable = r2(Math.max(0, gross - si - hf - 5000 - sp))
    const tax = taxOf(taxable)
    const net = r2(gross - si - hf - tax)
    return [String(e.name || '未命名'), base, bonus, allow, ot, gross, si, hf, sp, taxable, tax, net]
  })
  const totals = rows[0].map((_, i) => i === 0 ? '合计' : r2(rows.reduce((s, r) => s + Number(r[i] || 0), 0)))
  const buf = buildXlsx({ sheets: [{
    name: `${a.month || '月度'}工资表`,
    rows: [[`${a.month || ''} 工资表（个税按月税率表简化测算：应纳税所得额=应发-个人社保-个人公积金-5000起征点-专项附加扣除）`], ['姓名', '基本工资', '绩效奖金', '补贴', '加班费', '应发合计', '个人社保', '个人公积金', '专项附加扣除', '应纳税所得额', '个税（元）', '实发工资（元）'], ...rows, totals],
  }] })
  const out = saveBinary(wsDir, a.path || `输出/工资表-${safeFileName(a.month || '月度')}.xlsx`, '.xlsx', buf)
  return `已生成工资与个税测算 Excel：${out.abs}\n- 人数：${rows.length}；应发合计 ${totals[5]} 元，个税合计 ${totals[10]} 元，实发合计 ${totals[11]} 元。\n- 加班费按 baseSalary/21.75/8×加班小时×倍率（默认 1.5）计算；个税按月税率表测算（未按年度累计预扣，如用于正式发薪申报请按累计预扣口径复核）。`
}

/* ── 8. 营销：方案 PPT + 渠道预算测算 Excel ── */
export function marketingPlanDeck(a, wsDir) {
  const budget = Number(a.budget) || 0
  const channels = Array.isArray(a.channels) ? a.channels : []
  if (!a.campaign || !channels.length) throw new Error('campaign（活动主题）与 channels（渠道列表）不能为空')
  let allocated = 0
  const calc = channels.map((c) => {
    const amount = c.budget != null ? Number(c.budget) : (budget * (Number(c.sharePct) || 0) / 100)
    allocated += amount
    const cpm = Number(c.cpm) > 0 ? Number(c.cpm) : 50
    const ctr = (c.ctrPct != null ? Number(c.ctrPct) : 2) / 100
    const cvr = (c.cvrPct != null ? Number(c.cvrPct) : 3) / 100
    const impressions = Math.round((amount / cpm) * 1000)
    const clicks = Math.round(impressions * ctr)
    const orders = Math.round(clicks * cvr)
    const cpa = orders > 0 ? Number((amount / orders).toFixed(2)) : 0
    return { name: String(c.name || '渠道'), amount: Math.round(amount * 100) / 100, cpm, ctrPct: ctr * 100, cvrPct: cvr * 100, impressions, clicks, orders, cpa }
  })
  const phases = Array.isArray(a.phases) ? a.phases : []
  const slides = [
    { title: String(a.campaign), subtitle: `${a.objective || '营销活动方案'} · 总预算 ¥${budget}` },
    { title: '一、核心目标与策略', bullets: [a.objective || '提升品牌曝光与有效转化', `预算总盘子：¥${budget}，当前渠道分配：¥${calc.reduce((s, x) => s + x.amount, 0)}`, `覆盖渠道：${calc.map((c) => c.name).join('、')}`] },
    { title: '二、渠道预算与效果测算', bullets: calc.map((c) => `${c.name}：预算 ¥${c.amount}，预估曝光 ${c.impressions.toLocaleString()}、订单/线索 ${c.orders}，预估单客成本 ¥${c.cpa}`) },
    ...(phases.length ? [{ title: '三、执行节奏与排期', bullets: phases.map((p) => `${p.name}（${p.timeRange || ''}）：${p.actions || ''}`) }] : []),
    { title: '风险与合规要点', bullets: ['素材发布前排查极限词与绝对化用语，避免夸大宣传', '密切关注 CPM/CVR 实际偏离度，首日小预算测试后再放量', '落地页链接与二维码投放前做安全与跳转链路核查'] },
  ]
  const dirRaw = String(a.outputDir || `输出/${safeFileName(a.campaign)}`).trim()
  const dirAbs = path.dirname(safeWorkspacePath(wsDir, path.join(dirRaw, '方案占位.txt'), { forWrite: true }))
  mkdirSync(dirAbs, { recursive: true })
  const writeLocal = (name, buf) => {
    const abs = safeWorkspacePath(wsDir, path.relative(path.resolve(wsDir), path.join(dirAbs, name)), { forWrite: true })
    writeFileSync(abs, buf)
    return abs
  }
  const pptAbs = writeLocal(`${safeFileName(a.campaign)}-营销方案.pptx`, buildPptx({ title: a.campaign, slides, themeColor: '1F4E79' }))
  const xlsxAbs = writeLocal(`${safeFileName(a.campaign)}-预算与测算.xlsx`, buildXlsx({ sheets: [
    { name: '渠道预算测算', rows: [['渠道', '预算(元)', 'CPM(元)', '点击率(%)', '转化率(%)', '预估曝光', '预估点击', '预估转化数', '单客成本CPA(元)'], ...calc.map((c) => [c.name, c.amount, c.cpm, c.ctrPct, c.cvrPct, c.impressions, c.clicks, c.orders, c.cpa]), ['合计', calc.reduce((s, c) => s + c.amount, 0), '', '', '', calc.reduce((s, c) => s + c.impressions, 0), calc.reduce((s, c) => s + c.clicks, 0), calc.reduce((s, c) => s + c.orders, 0), '']] },
    ...(phases.length ? [{ name: '执行排期', rows: [['阶段', '时间范围', '关键动作'], ...phases.map((p) => [String(p.name || ''), String(p.timeRange || ''), String(p.actions || '')])] }] : []),
  ] }))
  return `已生成营销方案 PPT 与预算测算 Excel：\n- 方案汇报 PPT（${slides.length} 页，16:9 可编辑）：${pptAbs}\n- 预算与渠道测算 Excel：${xlsxAbs}\n- 渠道预算合计 ¥${calc.reduce((s, c) => s + c.amount, 0)}（设定总预算 ¥${budget}${Math.abs(calc.reduce((s, c) => s + c.amount, 0) - budget) > 1 ? '，注意两者不完全相等' : ''}），预估总曝光 ${calc.reduce((s, c) => s + c.impressions, 0)} 次、总转化 ${calc.reduce((s, c) => s + c.orders, 0)} 次（按给定 CPM/CTR/CVR 估算，非实际承诺值）。`
}

/* ── 9. 编程：unified diff 补丁校验与应用 ── */
function parseUnifiedDiff(patch) {
  const src = String(patch || '').replace(/\r\n/g, '\n')
  const lines = src.endsWith('\n') ? src.slice(0, -1).split('\n') : src.split('\n')
  const files = []
  let cur = null, hunk = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      cur = { oldPath: line.slice(4).trim(), newPath: lines[i + 1].slice(4).trim(), hunks: [] }
      files.push(cur); i += 1; hunk = null
    } else if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
      if (!m) throw new Error(`无法解析 hunk 头：${line}`)
      if (!cur) throw new Error(`hunk 缺少所属文件头（--- / +++）：${line}`)
      hunk = { oldStart: Number(m[1]), oldLeft: m[2] != null ? Number(m[2]) : 1, newLeft: m[4] != null ? Number(m[4]) : 1, lines: [] }
      cur.hunks.push(hunk)
    } else if (hunk && hunk.oldLeft + hunk.newLeft > 0 && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-') || line === '')) {
      const tag = line === '' ? ' ' : line[0]
      hunk.lines.push(line === '' ? ' ' : line)
      if (tag === ' ') { hunk.oldLeft -= 1; hunk.newLeft -= 1 }
      else if (tag === '-') hunk.oldLeft -= 1
      else if (tag === '+') hunk.newLeft -= 1
      if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) hunk = null
    }
  }
  return files.filter((f) => f.hunks.length)
}

export function codeDiffApply(a, wsDir) {
  const files = parseUnifiedDiff(a.patch)
  if (!files.length) throw new Error('未在 patch 中解析到有效的 unified diff 文件块（需要 --- / +++ 与 @@ 头）')
  const dryRun = a.dryRun !== false
  const results = []
  for (const f of files) {
    let rel = (f.newPath === '/dev/null' ? f.oldPath : f.newPath).replace(/^"|"$/g, '')
    if (rel.startsWith('a/') || rel.startsWith('b/')) rel = rel.slice(2)
    rel = rel.split('\t')[0]
    try {
      const isNew = f.oldPath === '/dev/null'
      const abs = safeWorkspacePath(wsDir, rel, { forWrite: true })
      if (!isNew && !existsSync(abs)) { results.push(`- ${rel}：失败——原文件不存在`); continue }
      const original = isNew ? '' : readFileSync(abs, 'utf8')
      const hadCrlf = original.includes('\r\n')
      const origLines = original ? original.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []
      const out = []
      let cursor = 0
      for (const [hi, h] of f.hunks.entries()) {
        const baseIdx = Math.max(0, (h.oldStart || 1) - 1)
        const ctx = h.lines.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => l.slice(1))
        let chosen = -1
        for (const delta of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 8, -8, 10, -10]) {
          const cand = baseIdx + delta
          if (cand < cursor || cand + ctx.length > origLines.length) continue
          if (ctx.every((c, ci) => origLines[cand + ci] === c)) { chosen = cand; break }
        }
        if (chosen < 0) throw new Error(`第 ${hi + 1} 个 hunk 上下文与原文件不匹配（起始行 ${baseIdx + 1} 附近 ±10 行内未找到对应原文）`)
        while (cursor < chosen) out.push(origLines[cursor++])
        for (const raw of h.lines) {
          const tag = raw[0], text = raw.slice(1)
          if (tag === ' ') out.push(origLines[cursor++])
          else if (tag === '-') cursor += 1
          else if (tag === '+') out.push(text)
        }
      }
      while (cursor < origLines.length) out.push(origLines[cursor++])
      const nextText = out.join('\n') + (out.length ? '\n' : '')
      const finalText = hadCrlf ? nextText.replace(/\n/g, '\r\n') : nextText
      if (!dryRun) { mkdirSync(path.dirname(abs), { recursive: true }); writeFileSync(abs, finalText, 'utf8') }
      const added = f.hunks.reduce((s, h) => s + h.lines.filter((l) => l[0] === '+').length, 0)
      const removed = f.hunks.reduce((s, h) => s + h.lines.filter((l) => l[0] === '-').length, 0)
      results.push(`- ${rel}：${dryRun ? '校验通过（dryRun，未写入）' : isNew ? '已新建写入' : '已成功打补丁' }（+${added} / -${removed} 行）`)
    } catch (e) {
      results.push(`- ${rel}：失败——${e.message}（该文件未做任何修改）`)
    }
  }
  const okCount = results.filter((r) => !r.includes('：失败')).length
  const head = okCount < files.length
    ? `执行失败：补丁未全部${dryRun ? '通过预检' : '成功应用'}（成功/可应用 ${okCount}/${files.length} 个文件；失败文件未做任何修改）`
    : `补丁处理${dryRun ? '预检（dryRun=true，未落盘；确认无误后传 dryRun=false 执行写入）' : '执行结果'}：成功/可应用 ${okCount}/${files.length} 个文件。`
  return [head, ...results].join('\n')
}

/* ── 10. 调研：带信源核验附录的正式报告 Word ── */
export function researchReportDocx(a, wsDir) {
  const blocks = []
  if (a.summary) blocks.push({ type: 'heading1', text: '一、核心结论摘要' }, { type: 'paragraph', text: String(a.summary) })
  let secIdx = a.summary ? 2 : 1
  const cnNums = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']
  for (const s of Array.isArray(a.sections) ? a.sections : []) {
    blocks.push({ type: 'heading1', text: `${cnNums[secIdx - 1] || secIdx}、${s.heading || '章节'}` })
    for (const p of s.paragraphs || []) blocks.push({ type: 'paragraph', text: String(p) })
    if (s.bullets?.length) blocks.push({ type: 'bullets', items: s.bullets.map(String) })
    if (s.table?.headers) blocks.push({ type: 'table', headers: s.table.headers.map(String), rows: (s.table.rows || []).map((r) => r.map((x) => String(x))) })
    secIdx += 1
  }
  const sources = Array.isArray(a.sources) ? a.sources : []
  let highRisk = 0
  if (sources.length) {
    blocks.push({ type: 'heading1', text: `${cnNums[secIdx - 1] || secIdx}、信源与可信度核验附录` }, { type: 'paragraph', text: '以下来源在入库时自动进行木马/钓鱼链接、广告推广与疑似虚假消息规则核验；标签仅表示规则初筛结果，正文引用仍以交叉核实结论为准。' })
    const rows = sources.map((s, i) => {
      const g = assessSearchResult({ title: s.title, url: s.url, snippet: s.note || s.summary || '' })
      if (g.malwareLevel === 'high') highRisk += 1
      const flags = [g.malwareLevel === 'high' ? '高风险·疑似恶意网站' : g.malwareLevel === 'warn' ? '链接风险提醒' : '链接未见高危规则', g.isAd ? '广告' : g.softAd ? '疑似推广' : '', `来源:${g.sourceCategory}`].filter(Boolean).join('；')
      return [String(i + 1), String(s.title || '未命名来源'), String(s.publisher || (() => { try { return new URL(s.url).hostname } catch { return '未知域名' } })()), String(s.url || ''), flags]
    })
    blocks.push({ type: 'table', headers: ['序号', '信源标题', '发布方/域名', '链接 URL', '安全与来源标签'], rows })
  }
  const buf = buildDocx({ title: a.title || '调研报告', blocks })
  const out = saveBinary(wsDir, a.path || `输出/${safeFileName(a.title || '调研报告')}.docx`, '.docx', buf)
  return `已生成正式调研报告 Word：${out.abs}\n- 文件大小：${out.kb} KB；章节 ${Math.max(0, secIdx - 1)} 个；附信源核验表 ${sources.length} 条。${highRisk ? `\n【提醒】其中 ${highRisk} 条信源命中高风险/疑似木马钓鱼规则，已在表格「安全与来源标签」列明确标注「高风险·疑似恶意网站」，建议正文不要采信！` : ''}`
}

/* ── 11. 工程制造：工程量清单计价 Excel ── */
export function engineeringBoqSheet(a, wsDir) {
  const items = Array.isArray(a.items) ? a.items : []
  if (!items.length) throw new Error('items 工程量清单不能为空')
  const r2 = (x) => Math.round(x * 100) / 100
  const taxRate = a.taxRatePct != null ? Number(a.taxRatePct) : 9
  const rows = items.map((it, i) => {
    const qty = Number(it.quantity), up = Number(it.unitPrice)
    if (!Number.isFinite(qty) || !Number.isFinite(up)) throw new Error(`第 ${i + 1} 项工程量 quantity 或综合单价 unitPrice 非有效数字`)
    return [i + 1, String(it.code || ''), String(it.name || `项目${i + 1}`), String(it.unit || '项'), qty, r2(up), r2(qty * up), String(it.note || '')]
  })
  const subtotal = r2(rows.reduce((s, r) => s + r[6], 0))
  const tax = r2(subtotal * taxRate / 100)
  const total = r2(subtotal + tax)
  const buf = buildXlsx({ sheets: [{ name: '工程量清单计价表', rows: [
    [`${a.project || '工程项目'} 工程量清单与计价表（金额单位：人民币元）`],
    ['序号', '项目编码', '项目名称', '计量单位', '工程量', '综合单价(元)', '合价(元)', '备注'],
    ...rows,
    ['', '', '分部分项工程费合计', '', '', '', subtotal, ''],
    ['', '', `税金（税率 ${taxRate}%）`, '', '', '', tax, ''],
    ['', '', '含税工程总造价', '', '', '', total, ''],
  ] }] })
  const out = saveBinary(wsDir, a.path || '输出/工程量清单计价表.xlsx', '.xlsx', buf)
  return `已生成工程量清单计价 Excel：${out.abs}\n- 清单项数：${rows.length}；分部分项合计 ${subtotal} 元，税金（${taxRate}%）${tax} 元，含税总造价 ${total} 元。`
}

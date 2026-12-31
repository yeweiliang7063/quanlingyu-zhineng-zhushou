import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'

const tmp = mkdtempSync(join(tmpdir(), 'ty-office-tools-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'

const { buildDocx, readDocx, replaceDocxText, buildXlsx, readXlsx, buildPptx, readPptx, validatePptxStructure, zipRead, zipWrite, buildOfficeConvertScript, buildOfficeProbeScript } = await import('../runtime/office-suite.mjs')
const { resolveDomain } = await import('../runtime/domains.mjs')
const { buildDomainToolset } = await import('../runtime/domain-tools.mjs')
const { detectToolFailure } = await import('../runtime/failure-guard.mjs')
const { runSubAgent } = await import('../runtime/subagent.mjs')
const { createFileTools } = await import('../runtime/tools.mjs')
const { OFFICE_WRITE_TOOL_NAMES, OFFICE_TOOL_NAMES } = await import('../runtime/office-tools.mjs')

const shared = createFileTools(wsDir, { mode: 'workspace', requestPermission: async () => false })
const general = buildDomainToolset(resolveDomain('general'), { workspaceDir: wsDir })
const officeDom = buildDomainToolset(resolveDomain('office'), { workspaceDir: wsDir })

after(() => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响断言 */ }
})

test('Office 引擎：XML 特殊字符转义、跨 run 替换另存且不动原件、保留原压缩包其它部件', () => {
  const special = 'A & B <报告> "引号"'
  const buf = buildDocx({ title: `标题 ${special}`, blocks: [{ type: 'heading1', text: '一、概述' }, { type: 'paragraph', text: special }] })
  const info = readDocx(buf)
  assert.ok(info.text.includes(special), '特殊字符在 XML 转义与解码后原样还原')
  assert.ok(info.text.includes('# 一、概述'))
  assert.equal(info.page.widthCm, 21)

  const zip = zipRead(buf)
  let xml = zip.get('word/document.xml').toString('utf8')
  xml = xml.replace('A &amp; B &lt;报告&gt;', 'A &amp; B</w:t></w:r><w:r><w:t> &lt;报告&gt;')
  const multiRun = zipWrite([...zip.entries()].map(([name, data]) => ({ name, data: name === 'word/document.xml' ? Buffer.from(xml) : data })))
  const rep = replaceDocxText(multiRun, [{ from: 'A & B <报告>', to: '新名称 <甲>' }])
  assert.equal(rep.totalHits, 2, '大标题与正文各命中 1 处')
  assert.ok(readDocx(rep.buf).text.includes('新名称 <甲>'))
  assert.ok(zipRead(rep.buf).has('word/styles.xml'), '替换后保留原文档 styles 等部件')
})

test('Excel 引擎：读取共享字符串、跳列定位（A1 后直接 C1）与公式单元格', () => {
  const base = buildXlsx({ sheets: [{ name: '默认', rows: [['x']] }] })
  const zip = zipRead(base)
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>7.5</v></c><c r="D2"><f>A2</f><v>7.5</v></c></row></sheetData></worksheet>`
  const ssXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>名称</t></si><si><r><t>金</t></r><r><t>额</t></r></si><si><t>苹果</t></si></sst>`
  const custom = zipWrite([
    ...[...zip.entries()].filter(([n]) => n !== 'xl/worksheets/sheet1.xml' && n !== 'xl/sharedStrings.xml').map(([name, data]) => ({ name, data })),
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    { name: 'xl/sharedStrings.xml', data: ssXml },
  ])
  const sheets = readXlsx(custom, { maxRows: 10 })
  assert.equal(sheets[0].rows[0][0], '名称')
  assert.equal(sheets[0].rows[0][1], '', 'B1 跳过的空列应为空字符串')
  assert.equal(sheets[0].rows[0][2], '金额', '富文本共享字符串拼接并落到 C1')
  assert.equal(sheets[0].rows[1][2], 7.5)
  const colC = sheets[0].numericColumns.find((c) => c.columnLetter === 'C')
  const colD = sheets[0].numericColumns.find((c) => c.columnLetter === 'D')
  assert.equal(colC.sum, 7.5)
  assert.equal(colD.sum, 7.5, 'D2 公式缓存值计入 D 列数值统计')
})

test('PPT 引擎：生成 16:9 演示文稿并读取每页标题与要点，PowerShell 脚本通过语法解析', () => {
  const ppt = buildPptx({ themeColor: '#2B6CB0', slides: [{ title: '封面结论', subtitle: '2027 规划' }, { title: '增长目标', bullets: ['营收 +30%', '成本 -10%'] }] })
  assert.equal(validatePptxStructure(ppt).has16x9, true)
  assert.equal(validatePptxStructure(ppt).slideCount, 2)
  const pages = readPptx(ppt)
  assert.equal(pages[0].title, '封面结论')
  assert.ok(pages[1].text.includes('营收 +30%'))

  const pwsh = process.platform === 'win32' ? join(import.meta.dirname, '..', 'runtime', 'pwsh', 'pwsh.exe') : ''
  if (pwsh && existsSync(pwsh)) {
    for (const [name, src] of [['probe', buildOfficeProbeScript()], ['convert', buildOfficeConvertScript({ srcAbs: "D:\\测试 目录\\a'b.docx", dstAbs: 'D:\\测试 目录\\a.pdf' })]]) {
      const f = join(tmp, `ast-${name}.ps1`)
      writeFileSync(f, '﻿' + src, 'utf8')
      const r = spawnSync(pwsh, ['-NoProfile', '-Command', `$t=$null;$e=$null;[System.Management.Automation.Language.Parser]::ParseFile('${f}',[ref]$t,[ref]$e)|Out-Null; if($e.Count -gt 0){ $e | ForEach-Object { $_.Message }; exit 1 }`], { encoding: 'utf8', timeout: 20000 })
      assert.equal(r.status, 0, `${name} PowerShell 脚本语法错误：${r.stdout} ${r.stderr}`)
      assert.ok(!src.includes('Invoke-WebRequest') && !src.includes('EncodedCommand'), 'COM 转换脚本不得含联网下载或混淆编码调用')
    }
  }
})

test('全助手共享 Office 工具：主/子 fileTools 均可调用，Word/Excel/PPT 生成、读取、替换与本机软件检测', async () => {
  for (const n of OFFICE_TOOL_NAMES) assert.ok(shared.names.includes(n), `共享 fileTools 必须包含 ${n}`)
  assert.equal(general.names.includes('office_word_create'), false, 'Office 文件工具已提升为通用工具，不再占领域专属名额')

  const w1 = await shared.call('office_word_create', { path: '输出/会议纪要.docx', title: '周例会纪要', blocks: [{ type: 'heading1', text: '一、结论' }, { type: 'paragraph', text: '北京团队下月交付。' }, { type: 'table', headers: ['事项', '负责人'], rows: [['上线', '张三']] }] })
  assert.ok(w1.includes('已生成文件') && w1.includes('文件大小'), w1.slice(0, 200))
  assert.equal(detectToolFailure('office_word_create', w1), null)
  assert.ok(OFFICE_WRITE_TOOL_NAMES.includes('office_word_create'))
  assert.ok(!OFFICE_WRITE_TOOL_NAMES.includes('office_word_read'))

  const r1 = await shared.call('office_word_read', { path: '输出/会议纪要.docx' })
  assert.ok(r1.includes('周例会纪要') && r1.includes('北京团队下月交付') && r1.includes('张三'), 'docx 正文与表格都能读出')

  const rep = await shared.call('office_word_replace', { path: '输出/会议纪要.docx', replacements: [{ from: '北京团队', to: '上海团队' }] })
  assert.ok(rep.includes('上海团队') || rep.includes('1 处'), rep.slice(0, 300))
  assert.ok(rep.includes('替换 1 处'))
  assert.ok(readFileSync(join(wsDir, '输出/会议纪要.docx')).length > 1000)
  const srcAfter = await shared.call('office_word_read', { path: '输出/会议纪要.docx' })
  assert.ok(srcAfter.includes('北京团队下月交付'), '原文档未被替换覆盖')
  const overwrite = await shared.call('office_word_replace', { path: '输出/会议纪要.docx', outputPath: '输出/会议纪要.docx', replacements: [{ from: '北京', to: '天津' }] })
  assert.ok(overwrite.startsWith('执行失败：'), '禁止 outputPath 覆盖原文档')

  const ex = await shared.call('office_excel_create', { path: '输出/预算表.xlsx', sheets: [{ name: '预算', rows: [['项目', '预算(万)'], ['研发', 120], ['市场', 80], ['合计', '=SUM(B2:B3)']] }] })
  assert.ok(ex.includes('已生成文件'), ex.slice(0, 200))
  const er = await shared.call('office_excel_read', { path: '输出/预算表.xlsx' })
  assert.ok(er.includes('研发') && er.includes('120') && er.includes('=SUM(B2:B3)'))
  const sum = await officeDom.call('office_sheet_summary', { path: '输出/预算表.xlsx' })
  assert.ok(sum.includes('执行完成') && sum.includes('200'), `office 领域 sheet_summary 汇总数值：${sum.slice(0, 300)}`)

  const au = await officeDom.call('office_docx_style_audit', { path: '输出/会议纪要.docx' })
  assert.ok(au.includes('执行完成') && au.includes('A4'), au.slice(0, 250))

  const p1 = await shared.call('office_ppt_create', { path: '输出/汇报.pptx', slides: [{ title: '年度汇报封面', subtitle: '综合部' }, { title: '下步安排', bullets: ['完成系统升级', '组织全员培训'] }] })
  assert.ok(p1.includes('已生成文件'), p1.slice(0, 200))
  const pr = await shared.call('office_ppt_read', { path: '输出/汇报.pptx' })
  assert.ok(pr.includes('年度汇报封面') && pr.includes('组织全员培训'))

  const app = await shared.call('office_app_check', {})
  assert.ok(app.includes('WPS') && app.includes('办公软件'), app.slice(0, 250))

  for (const [ts, name, args] of [
    [shared, 'office_word_create', { path: '../escape-out.docx', blocks: [{ type: 'paragraph', text: 'x' }] }],
    [shared, 'office_excel_create', { path: join(tmp, 'abs-escape.xlsx'), sheets: [{ name: 's', rows: [['a'], [1]] }] }],
    [shared, 'office_ppt_create', { path: '../escape-ppt.pptx', slides: [{ title: 'x' }] }],
    [officeDom, 'office_sheet_summary', { path: '../escape.xlsx' }],
  ]) {
    const out = await ts.call(name, args)
    assert.ok(out.startsWith('执行失败：'), `${name} 越界路径必须拒绝`)
  }
  assert.equal(existsSync(join(tmp, 'escape-out.docx')), false)
  assert.equal(existsSync(join(tmp, 'escape-ppt.pptx')), false)
})

test('office_convert 导出 PDF：装有办公软件时产出真 PDF 并保留源文件，未装时明确报错不伪造', async () => {
  const bad = await shared.call('office_convert', { path: '输出/会议纪要.docx', format: 'docx' })
  assert.ok(bad.startsWith('执行失败：') && bad.includes('无需重复转换'), '相同格式转换直接拒绝')
  const badFmt = await shared.call('office_convert', { path: '输出/会议纪要.docx', format: 'exe' })
  assert.ok(badFmt.startsWith('执行失败：'), '不支持的目标格式拒绝')

  const out = await shared.call('office_convert', { path: '输出/会议纪要.docx', format: 'pdf' })
  const pdfPath = join(wsDir, '输出', '会议纪要.pdf')
  if (!out.startsWith('执行失败：')) {
    const buf = readFileSync(pdfPath)
    assert.ok(buf.subarray(0, 5).toString() === '%PDF-', '导出产物确实是 PDF 二进制')
    assert.ok(existsSync(join(wsDir, '输出', '会议纪要.docx')), '可编辑源文件保留')
    assert.equal(detectToolFailure('office_convert', out), null)
  } else {
    assert.ok(detectToolFailure('office_convert', out), '失败输出须能被失败守卫识别')
    assert.equal(existsSync(pdfPath), false, '未导出成功时绝不留伪造 PDF')
  }
})

test('子助手权限链路：approvedExecution=false 拦截 writes 专属工具、放行只读专属工具；approvedExecution=true 正常写文件', async () => {
  let srv = null
  const captured = []
  try {
    srv = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
      const toolMsgs = JSON.parse(Buffer.concat(chunks).toString('utf8')).messages.filter((m) => m.role === 'tool')
      if (toolMsgs.length > 0) captured.push(toolMsgs.map((m) => String(m.content)))
      if (toolMsgs.length === 0) {
        send({ choices: [{ delta: { tool_calls: [
          { index: 0, id: 'w1', type: 'function', function: { name: 'office_word_create', arguments: JSON.stringify({ path: '输出/perm-test.docx', blocks: [{ type: 'paragraph', text: '权限验证正文' }] }) } },
          { index: 1, id: 'r1', type: 'function', function: { name: 'office_word_read', arguments: JSON.stringify({ path: 'sample-for-perm.docx' }) } },
        ] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        send({ choices: [{ delta: { content: '处理完毕，结果已汇总。' }, finish_reason: 'stop' }] })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    writeFileSync(join(wsDir, 'sample-for-perm.docx'), buildDocx({ blocks: [{ type: 'paragraph', text: '只读文件正文 ABC' }] }))

    const filePath = join(wsDir, '输出', 'perm-test.docx')
    for (const approved of [false, true]) {
      rmSync(filePath, { force: true })
      captured.length = 0
      const iter = runSubAgent({
        domain: resolveDomain('general'), title: 'Office 权限验证', task: '生成 Word 并读取参考文件', callId: 'c-perm-' + approved, sessionId: 's-perm-' + approved,
        profile: { provider: 'fake', name: '假模型', protocol: 'openai', baseUrl: `http://127.0.0.1:${srv.address().port}`, model: 'fake-1', contextWindow: 100000, maxTokens: 8000, apiKey: 'x' },
        inherited: false, signal: new AbortController().signal, workspaceDir: wsDir,
        permissionOptions: { mode: 'workspace', requestPermission: async () => false },
        approvedExecution: approved, contextCfg: { autoCompact: false },
      })[Symbol.asyncIterator]()
      for (let step = await iter.next(); ; step = await iter.next()) if (step.done) break
      assert.equal(existsSync(filePath), approved, `approvedExecution=${approved} 时文件是否写入应符合预期`)
      const joined = captured.flat().join('\n')
      if (approved) assert.ok(joined.includes('已生成文件'), '已确认执行阶段写工具应真正生成文件')
      else assert.ok(joined.includes('尚未获得用户确认'), '未确认执行阶段写工具应返回未确认拒绝原因')
      assert.ok(joined.includes('只读文件正文 ABC'), `approvedExecution=${approved} 阶段只读 office_word_read 应正常执行`)
    }
  } finally {
    if (srv) await new Promise((r) => srv.close(r))
  }
})

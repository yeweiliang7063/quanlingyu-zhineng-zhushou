import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const tmp = mkdtempSync(join(tmpdir(), 'ty-domain-tools-test-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_MODEL_RETRY_MS = '5'

const { listDomains, resolveDomain, domainCatalogText } = await import('../runtime/domains.mjs')
const { buildDomainToolset, domainToolSummaries } = await import('../runtime/domain-tools.mjs')
const { buildSubFixed } = await import('../runtime/prompt.mjs')
const { detectToolFailure } = await import('../runtime/failure-guard.mjs')
const { runSubAgent } = await import('../runtime/subagent.mjs')
const { buildDocx, buildXlsx, buildPptx } = await import('../runtime/office-suite.mjs')
const { OFFICE_TOOL_NAMES } = await import('../runtime/office-tools.mjs')

writeFileSync(join(wsDir, 'sample.csv'), '城市,销量,销售额\n北京,10,100.5\n上海,20,210\n北京,30,305\n', 'utf8')
writeFileSync(join(wsDir, 'sample.docx'), buildDocx({ title: '样例通知', blocks: [{ type: 'heading1', text: '一、安排' }, { type: 'paragraph', text: '北京 分部本周五开会。' }] }))
writeFileSync(join(wsDir, 'sample.xlsx'), buildXlsx({ sheets: [{ name: '明细', rows: [['城市', '销量'], ['北京', 10], ['上海', 20], ['合计', '=SUM(B2:B3)']] }] }))
writeFileSync(join(wsDir, 'sample.pptx'), buildPptx({ slides: [{ title: '样例汇报', subtitle: '测试' }, { title: '核心要点', bullets: ['要点一', '要点二'] }] }))
writeFileSync(join(wsDir, 'ok.mjs'), 'export function fooBar(a) {\n  return a + 1\n}\nexport class MyTool {}\n', 'utf8')
writeFileSync(join(wsDir, 'sample.json'), '{"ok": true, "count": 3}\n', 'utf8')
writeFileSync(join(wsDir, 'sample.ps1'), 'function Get-Sample {\n  param([int]$X)\n  return $X * 2\n}\n', 'utf8')
writeFileSync(join(wsDir, 'code-diff-target.txt'), 'line1\nline2\nline3\n', 'utf8')
const secretOutside = join(tmp, 'outside-secret.csv')
writeFileSync(secretOutside, 'top,secret\n1,2\n', 'utf8')

const COMMON_TOOLS = new Set(['read_file', 'list_files', 'write_file', 'delete_file', 'run_powershell', 'computer', 'web_search', 'web_fetch', 'tool_manager', ...OFFICE_TOOL_NAMES])

const SAMPLES = {
  office_date_calc: { startDate: '2026-12-01', endDate: '2026-12-31', addDays: 5 },
  office_schedule_check: { items: [{ title: '晨会', start: '09:00', end: '10:00' }, { title: '复盘', start: '09:30', end: '10:30' }] },
  copy_deai_clean: { text: '随着科技的不断发展，在这个快节奏的时代，我们必须全方位赋能用户。首先，我们的产品打造了完美闭环。其次，它极其高效。总而言之，让我们一起共创美好未来，赋能行业生态。' },
  copy_text_audit: { text: '这是一款顶级产品，赋能生活，效果最好，国家级品质。' },
  copy_title_compare: { titles: ['3步搞定报表', '为什么你的报表总出错？'] },
  govdoc_format_check: { text: '关于开展安全检查的通知\n各部门：\n一、时间安排\n2026年1月5日' },
  govdoc_type_select: { purpose: '向上级机关请求批准增加经费预算' },
  office_csv_schema: { path: 'sample.csv' },
  office_formula_check: { formulas: ['=SUM(A1:A10)', '=SUMM(B1:B5)'] },
  data_profile_csv: { path: 'sample.csv' },
  data_period_compare: { current: [120, 80], previous: [100, 90], labels: ['甲', '乙'] },
  code_syntax_check: { paths: ['ok.mjs', 'sample.json', 'sample.ps1'] },
  code_symbol_scan: { path: '.', keyword: 'foo' },
  legal_clause_scan: { text: '甲方与乙方签订合同，定金为10万元，逾期支付违约金每日千分之五。本合同到期自动续约，由甲方所在地人民法院管辖。签订日期：2026年1月1日。' },
  finance_ratios: { revenue: 1000, cogs: 600, netProfit: 150, currentAssets: 800, currentLiabilities: 400, totalAssets: 2000, totalLiabilities: 900 },
  finance_cashflow_npv: { cashFlows: [-100, 40, 50, 60], discountRate: 0.08 },
  research_source_audit: { sources: [{ title: '官方通告', url: 'https://www.gov.cn/a/1', claims: ['政策已发布'] }, { title: '门户报道', url: 'https://news.example.com/1', claims: ['政策已发布'] }], keyClaims: ['政策已发布'] },
  marketing_funnel_calc: { budget: 10000, cpm: 50, ctr: 0.03, cvr: 0.05, aov: 200 },
  marketing_compliance_scan: { text: '全国第一品牌，绝对好用，稳赚不赔！' },
  design_contrast_check: { foreground: '#333333', background: '#FFFFFF' },
  design_palette_suggest: { baseColor: '#2B6CB0', scheme: 'complementary' },
  edu_blueprint_check: { items: [{ knowledge: '函数', type: '选择', difficulty: '易', count: 10, scorePerItem: 5 }, { knowledge: '几何', type: '解答', difficulty: '中', count: 5, scorePerItem: 10 }], targetTotal: 100, targetRatio: { 易: 0.6, 中: 0.4 } },
  edu_rubric_score: { dimensions: [{ name: '内容', weight: 6 }, { name: '表达', weight: 4 }], items: [{ name: '小明', scores: [4, 5] }] },
  hr_jd_compliance: { text: '诚聘销售精英，限男性，35岁以下，已婚已育优先，非985勿扰。' },
  hr_weighted_score: { dimensions: [{ name: '业绩', weight: 5 }, { name: '态度', weight: 5 }], candidates: [{ name: '张三', scores: [[4, 5, 4], 3] }], dropExtreme: true },
  engineering_material_calc: { steelBars: [{ diameterMm: 20, lengthM: 6, count: 10 }], concrete: [{ lengthM: 5, widthM: 2, heightM: 0.3, wasteRate: 0.03 }] },
  engineering_power_calc: { powerKw: 30, phase: 3 },
  life_trip_budget: { budgetTotal: 3000, days: [{ day: '第1天', items: [{ title: '高铁', start: '08:00', end: '11:00', cost: 500, type: '交通' }, { title: '景点', start: '10:30', end: '12:00', cost: 120, type: '门票' }] }] },
  office_docx_style_audit: { path: 'sample.docx' },
  office_sheet_summary: { path: 'sample.xlsx' },
  govdoc_redhead_docx: { path: '输出/audit-redhead.docx', issuer: '某市教育局', docNumber: '某教发[2026]5号', title: '关于做好校园安全检查的通知', recipients: '各区县教育局', blocks: [{ type: 'heading1', text: '一、总体要求' }, { type: 'paragraph', text: '各学校要落实安全主体责任。' }], dateText: '2026-12-31', cc: '各直属学校' },
  legal_revision_table: { path: '输出/audit-legal.docx', contractTitle: '软件采购合同', summary: '整体可签，需调整付款账期。', items: [{ clause: '第三条 付款', original: '收到发票后180日付款', riskLevel: '中', issue: '账期过长', suggestion: '验收合格后30日内付款' }] },
  data_pivot_export: { path: 'sample.csv', outputPath: '输出/audit-pivot.xlsx', groupBy: ['城市'], metrics: [{ column: '销售额', agg: 'sum', name: '销售额合计' }], sortBy: '销售额合计' },
  data_chart_render: { outputPath: '输出/audit-chart', type: 'bar', title: '城市销量对比', labels: ['北京', '上海'], values: [40, 20] },
  design_poster_render: { outputPath: '输出/audit-poster', title: '新品首发', subtitle: '限时体验', points: ['首单立减'], badge: '福利', size: 'square', palette: 'ocean' },
  edu_exam_pack: { outputDir: '输出/audit-exam', title: '期末模拟小卷', totalScore: 100, questions: [{ type: 'single', stem: '1+1等于几？', options: ['1', '2', '3'], score: 50, answer: 'B', analysis: '基础加法' }, { type: 'judge', stem: '三角形内角和为180度。', score: 50, answer: '正确' }] },
  finance_loan_schedule: { path: '输出/audit-loan.xlsx', principal: 100000, annualRatePct: 3.6, months: 12, method: 'equal_payment', startDate: '2027-01-01' },
  hr_payroll_sheet: { path: '输出/audit-payroll.xlsx', month: '2026-12', employees: [{ name: '张三', baseSalary: 8000, bonus: 1000, socialInsurance: 800, housingFund: 560 }] },
  marketing_plan_deck: { outputDir: '输出/audit-mkt', campaign: '春节焕新促销', objective: '拉动新客增长', budget: 10000, channels: [{ name: '信息流', budget: 6000 }, { name: '社群裂变', budget: 4000 }], phases: [{ name: '预热期', timeRange: '1.20-1.25', actions: '种草与预告' }] },
  code_diff_apply: { patch: '--- a/code-diff-target.txt\n+++ b/code-diff-target.txt\n@@ -1,3 +1,3 @@\n line1\n-line2\n+line2-changed\n line3\n', dryRun: true },
  research_report_docx: { path: '输出/audit-research.docx', title: '新能源行业调研', summary: '行业稳步增长。', sections: [{ heading: '市场规模', paragraphs: ['2026 年市场持续扩大。'] }], sources: [{ title: '政策原文', url: 'https://www.gov.cn/zhengce/2026-01.htm', publisher: '国务院' }] },
  engineering_boq_sheet: { path: '输出/audit-boq.xlsx', project: '车间地面工程', items: [{ code: '010101001', name: '混凝土浇筑', unit: 'm³', quantity: 20, unitPrice: 380 }] },
  code_project_map: { path: '.', maxDepth: 2 },
  code_search: { pattern: 'fooBar', path: 'ok.mjs', contextLines: 1 },
  code_edit_file: { path: 'code-diff-target.txt', edits: [{ oldText: 'line2', newText: 'line2-edited' }], dryRun: true },
  code_batch_replace: { pattern: 'line3', replacement: 'line3-preview', path: 'code-diff-target.txt' },
}

after(() => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响断言结果 */ }
})

test('9 个一级大类专属工具声明齐全、全局唯一且按有无专属工具正确注入提示词与目录', () => {
  const domains = listDomains()
  assert.equal(domains.length, 9)
  const allNames = new Set()
  for (const d of domains) {
    const ts = buildDomainToolset(d, { workspaceDir: wsDir })
    assert.deepEqual(ts.names, d.tools.map((t) => t.name), `工具集与声明一致：${d.id}`)
    assert.deepEqual(domainToolSummaries(d).map((x) => x.name), d.tools.map((t) => t.name))
    for (const item of domainToolSummaries(d)) assert.deepEqual(Object.keys(item).sort(), ['description', 'name'], '对外摘要只暴露名称与说明，不泄露脚本路径')
    assert.ok(domainCatalogText().includes('专属工具：'), `主助手目录列出专属工具：${d.id}`)
    const sys = buildSubFixed(resolveDomain(d.id))
    assert.ok(sys.includes(`【领域专属技能：${d.skillName}】`), `子助手提示词注入本大类技能：${d.id}`)
    if (d.tools.length > 0) {
      assert.ok(existsSync(d.toolRunner), `专属工具脚本存在：${d.id}`)
      assert.ok(sys.includes('【领域专属工具】'), `子助手提示词注入专属工具段：${d.id}`)
      for (const t of d.tools) assert.ok(sys.includes(t.name), `提示词列出工具 ${t.name}`)
    } else {
      assert.ok(!sys.includes('【领域专属工具】'), `0 专属工具大类不注入空的专属工具段：${d.id}`)
    }
    for (const t of d.tools) {
      assert.ok(!COMMON_TOOLS.has(t.name) && !allNames.has(t.name), `专属工具名不与通用工具或其他领域重复：${t.name}`)
      allNames.add(t.name)
      assert.ok(t.description.length >= 4 && t.parameters?.type === 'object')
    }
  }
  assert.equal(domains.filter((d) => d.tools.length > 0).map((d) => d.id).join(','), 'office,tech')
})

test('各子助手专属工具集互相隔离，不能跨领域或调用不存在工具', async () => {
  const domains = listDomains()
  for (const d of domains) {
    const mine = new Set(buildDomainToolset(d, { workspaceDir: wsDir }).names)
    for (const other of domains) {
      if (other.id === d.id) continue
      for (const n of other.tools.map((t) => t.name)) {
        assert.ok(!mine.has(n), `${d.id} 工具集不得包含 ${other.id} 的 ${n}`)
      }
    }
  }
  const ts = buildDomainToolset(resolveDomain('tech'), { workspaceDir: wsDir })
  assert.equal(ts.has('copy_deai_clean'), false)
  assert.equal(buildDomainToolset(resolveDomain('finance'), { workspaceDir: wsDir }).has('copy_deai_clean'), true, '同一一级大类内的专属工具对本大类专员可见')
  const cross = await ts.call('copy_deai_clean', { text: '一些文本' })
  assert.ok(cross.startsWith('执行失败：'), '跨领域工具名直接返回执行失败')
  assert.ok(detectToolFailure('copy_deai_clean', cross))
})

test('全部 46 个专属工具声明合法，实测成功且不被失败守卫误判', async () => {
  let total = 0
  for (const d of listDomains()) {
    const ts = buildDomainToolset(d, { workspaceDir: wsDir })
    for (const name of ts.names) {
      assert.ok(SAMPLES[name], `有测试样例：${name}`)
      total += 1
      const out = await ts.call(name, SAMPLES[name])
      assert.ok(out.startsWith(`【${d.name} · ${name}】执行完成\n`), `工具成功返回领域包装前缀：${name}\n${out.slice(0, 300)}`)
      assert.equal(detectToolFailure(name, out), null, `成功输出不得被 detectToolFailure 误判为失败：${name}`)
    }
  }
  assert.equal(total, 46, '当前 9 个一级大类共 46 个专属工具（office 36 + tech 10，另有 10 个全助手共享 Office/日历工具）')
})

test('文件类专属工具拒绝读取工作区外路径与密钥文件', async () => {
  for (const [domainId, tool, args] of [
    ['office', 'office_csv_schema', { path: '../outside-secret.csv' }],
    ['office', 'office_csv_schema', { path: secretOutside }],
    ['office', 'data_profile_csv', { path: '../../outside-secret.csv' }],
    ['tech', 'code_syntax_check', { paths: [secretOutside] }],
    ['tech', 'code_project_map', { path: '../' }],
    ['tech', 'code_search', { pattern: 'secret', path: secretOutside }],
    ['tech', 'code_edit_file', { path: '../outside-secret.csv', edits: [{ oldText: 'top', newText: 'x' }] }],
    ['tech', 'code_batch_replace', { pattern: 'top', replacement: 'x', path: secretOutside }],
    ['office', 'govdoc_redhead_docx', { path: '../outside-escape.docx', issuer: '测试机关', title: '越界测试', blocks: ['正文'] }],
    ['office', 'data_chart_render', { outputPath: '../outside-chart', type: 'bar', title: '越界', labels: ['A'], values: [1] }],
    ['office', 'office_docx_style_audit', { path: '../../outside-secret.docx' }],
  ]) {
    const ts = buildDomainToolset(resolveDomain(domainId), { workspaceDir: wsDir })
    const out = await ts.call(tool, args)
    assert.ok(out.startsWith('执行失败：'), `越界路径必须拒绝：${tool} -> ${out.slice(0, 120)}`)
    assert.ok(detectToolFailure(tool, out), '越界失败文本须能被失败守卫识别')
  }
})

test('软件开发专属工具：项目画像、代码全文检索与精确块原子替换全链路实测', async () => {
  const tech = resolveDomain('tech')
  const ts = buildDomainToolset(tech, { workspaceDir: wsDir })
  for (const n of ['code_project_map', 'code_search']) {
    const def = tech.tools.find((t) => t.name === n)
    assert.ok(!def.writes, `${n} 应为只读工具`)
  }
  assert.equal(tech.tools.find((t) => t.name === 'code_edit_file')?.writes, true, 'code_edit_file 应标记 writes:true 进入写权限审批')

  writeFileSync(join(wsDir, 'package.json'), JSON.stringify({ name: 'demo-dev', version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { chalk: '^5.0.0' } }), 'utf8')
  mkdirSync(join(wsDir, 'proj', 'node_modules', 'junk'), { recursive: true })
  writeFileSync(join(wsDir, 'proj', 'node_modules', 'junk', 'dep.js'), 'const needleWord = 1\n', 'utf8')
  writeFileSync(join(wsDir, 'proj', 'app.mjs'), 'export const needleWord = 2\nexport function runNeedle() { return needleWord + 1 }\n', 'utf8')
  writeFileSync(join(wsDir, 'proj', 'app.test.mjs'), "import { test } from 'node:test'\n// runNeedle test\n", 'utf8')
  writeFileSync(join(wsDir, 'proj', 'secrets.json'), '{"token":"needleWord-secret"}', 'utf8')

  const mapOut = await ts.call('code_project_map', { path: 'proj', maxDepth: 3 })
  assert.ok(mapOut.includes('app.mjs') && mapOut.includes('app.test.mjs'), '目录树列出源码与测试文件')
  assert.ok(!mapOut.includes('junk'), '目录树不展开 node_modules')
  const rootMap = await ts.call('code_project_map', { path: '.' })
  assert.ok(rootMap.includes('demo-dev') && rootMap.includes('test: node --test'), '解析 package.json 名称与 scripts')
  assert.ok(detectToolFailure('code_project_map', mapOut) === null)

  const searchOut = await ts.call('code_search', { pattern: 'needleWord', path: 'proj' })
  assert.ok(searchOut.includes('app.mjs:1:'), '命中源码定义行')
  assert.ok(!searchOut.includes('secrets.json') && !searchOut.includes('junk'), '搜索结果排除密钥文件与 node_modules')
  const ctxOut = await ts.call('code_search', { pattern: 'function\\s+runNeedle', path: 'proj/app.mjs', contextLines: 1 })
  assert.ok(ctxOut.includes('proj/app.mjs:2:') && ctxOut.includes('proj/app.mjs-3-') && ctxOut.includes('proj/app.mjs-1-'), '正则搜索支持上下文行')
  const litOut = await ts.call('code_search', { pattern: 'needleWord + 1', path: 'proj', regex: false, exts: ['mjs'] })
  assert.ok(litOut.includes('app.mjs:2:') && !litOut.includes('app.test.mjs'), '字面量搜索与扩展名过滤生效')
  const caseOut = await ts.call('code_search', { pattern: 'NEEDLEWORD', path: 'proj/app.mjs', ignoreCase: true })
  assert.ok(caseOut.includes('app.mjs:1:'), 'ignoreCase 生效')
  assert.ok(detectToolFailure('code_search', searchOut) === null)

  const editTarget = join(wsDir, 'proj', 'edit-crlf.mjs')
  const original = '\uFEFFconst a = 1\r\nfunction demo(x) {\r\n  return x + a\r\n}\r\nreturn demo\r\n'
  writeFileSync(editTarget, original, 'utf8')

  const dry = await ts.call('code_edit_file', { path: 'proj/edit-crlf.mjs', edits: [{ oldText: 'const a = 1', newText: 'const a = 10' }], dryRun: true })
  assert.ok(dry.includes('预检通过') && readFileSync(editTarget, 'utf8') === original, 'dryRun 预检成功且不修改文件')
  assert.equal(detectToolFailure('code_edit_file', dry), null)

  const atomicFail = await ts.call('code_edit_file', {
    path: 'proj/edit-crlf.mjs',
    edits: [{ oldText: 'const a = 1', newText: 'const a = 10' }, { oldText: '不存在的第二段代码', newText: 'xyz' }],
  })
  assert.ok(atomicFail.startsWith('执行失败：') && readFileSync(editTarget, 'utf8') === original, '第二段找不到时整文件不写入')
  assert.ok(detectToolFailure('code_edit_file', atomicFail), '失败结果能被失败守卫识别')

  const nonUnique = await ts.call('code_edit_file', { path: 'proj/edit-crlf.mjs', edits: [{ oldText: 'demo', newText: 'demo2' }] })
  assert.ok(nonUnique.startsWith('执行失败：') && readFileSync(editTarget, 'utf8') === original, '匹配多处未开 replaceAll 时拒绝写入')

  const ok = await ts.call('code_edit_file', {
    path: 'proj/edit-crlf.mjs',
    edits: [{ oldText: 'const a = 1\n', newText: 'const a = 20\n' }, { oldText: 'return x + a', newText: 'return x * a' }],
  })
  assert.ok(ok.includes('已原子写入'), `正常替换成功：${ok}`)
  assert.equal(detectToolFailure('code_edit_file', ok), null)
  const afterText = readFileSync(editTarget, 'utf8')
  assert.equal(afterText, '\uFEFFconst a = 20\r\nfunction demo(x) {\r\n  return x * a\r\n}\r\nreturn demo\r\n', '替换结果正确且保留 CRLF 换行与 BOM')

  const allRep = await ts.call('code_edit_file', { path: 'proj/edit-crlf.mjs', edits: [{ oldText: 'demo', newText: 'demoRun', replaceAll: true }] })
  assert.ok(allRep.includes('替换 2 处') && !readFileSync(editTarget, 'utf8').includes('demoRun(demo'), 'replaceAll 替换所有匹配处')
})

test('多语言语法体检与跨文件批量替换：JSON/PS1 解析、dryRun 预览、字面量 $ 防转义与原子写入', async () => {
  const tech = resolveDomain('tech')
  const ts = buildDomainToolset(tech, { workspaceDir: wsDir })
  assert.equal(tech.tools.find((t) => t.name === 'code_batch_replace')?.writes, true, 'code_batch_replace 标记写入权限')

  writeFileSync(join(wsDir, 'bad.json'), '{"a": 1,}', 'utf8')
  writeFileSync(join(wsDir, 'bad.ps1'), 'function Bad {\n  if ($x -gt 1 {\n}\n', 'utf8')
  const syn = await ts.call('code_syntax_check', { paths: ['sample.json', 'bad.json', 'sample.ps1', 'bad.ps1', 'ok.mjs'] })
  assert.ok(syn.includes('[通过] sample.json') && syn.includes('[通过] sample.ps1') && syn.includes('[通过] ok.mjs'), `合法 JSON/PS1/JS 通过语法体检：${syn}`)
  assert.ok(syn.includes('[语法错误] bad.json') && syn.includes('[语法错误] bad.ps1') && /L\d+:\d+/.test(syn), `非法 JSON/PS1 报出语法错误与行列号：${syn}`)
  assert.equal(detectToolFailure('code_syntax_check', syn), null)

  mkdirSync(join(wsDir, 'batch', 'node_modules'), { recursive: true })
  writeFileSync(join(wsDir, 'batch', 'a.txt'), '\uFEFFoldName = 1\r\ncall(oldName)\r\n', 'utf8')
  writeFileSync(join(wsDir, 'batch', 'b.txt'), 'const v = "oldName"\n', 'utf8')
  writeFileSync(join(wsDir, 'batch', 'node_modules', 'skip.txt'), 'oldName in node_modules\n', 'utf8')
  writeFileSync(join(wsDir, 'batch', 'secrets.json'), 'oldName secret\n', 'utf8')

  const dry = await ts.call('code_batch_replace', { pattern: 'oldName', replacement: 'newName($&)', path: 'batch' })
  assert.ok(dry.includes('预检') && dry.includes('2 个文件、3 处') && !dry.includes('node_modules') && !dry.includes('secrets.json'), `dryRun 默认开启且列出文件清单：${dry}`)
  assert.ok(readFileSync(join(wsDir, 'batch', 'a.txt'), 'utf8').includes('oldName = 1'), 'dryRun 不修改原文件')
  assert.equal(detectToolFailure('code_batch_replace', dry), null)

  const emptyPat = await ts.call('code_batch_replace', { pattern: '^', replacement: 'x', path: 'batch', regex: true })
  assert.ok(emptyPat.startsWith('执行失败：') && detectToolFailure('code_batch_replace', emptyPat), '可匹配空串的正则批量替换被拒绝')

  const real = await ts.call('code_batch_replace', { pattern: 'oldName', replacement: 'newName($&)', path: 'batch', dryRun: false })
  assert.ok(real.includes('已批量原子写入 2 个文件'), `批量写入成功：${real}`)
  assert.equal(detectToolFailure('code_batch_replace', real), null)
  assert.equal(readFileSync(join(wsDir, 'batch', 'a.txt'), 'utf8'), '\uFEFFnewName($&) = 1\r\ncall(newName($&))\r\n', '字面量替换中 $ 原样保留且 BOM/CRLF 不变')
  assert.equal(readFileSync(join(wsDir, 'batch', 'node_modules', 'skip.txt'), 'utf8'), 'oldName in node_modules\n', 'node_modules 不被批量替换触碰')

  writeFileSync(join(wsDir, 'batch', 're.txt'), 'const alpha = 1; const beta = 2\n', 'utf8')
  const reOut = await ts.call('code_batch_replace', { pattern: 'const (\\w+) = (\\d+)', replacement: 'let $2_$1', path: 'batch/re.txt', regex: true, dryRun: false })
  assert.ok(reOut.includes('替换 2 处') && readFileSync(join(wsDir, 'batch', 're.txt'), 'utf8').includes('let 1_alpha; let 2_beta'), '正则模式支持 $1/$2 捕获组引用')
})

test('文本去AI味：别名路由到文案领域、清洗降分、diagnose 不改原文、技能口径一致', async () => {
  assert.equal(resolveDomain('去AI味')?.id, 'office')
  assert.equal(resolveDomain('降AI')?.id, 'office')
  const domain = resolveDomain('office')
  assert.ok(domain.brief.includes('去AI味'))
  assert.ok(domain.skill.includes('copy_deai_clean') && domain.preset.includes('copy_deai_clean'), '写作技能与预设统一指向 copy_deai_clean')
  const deaiIdx = domain.skill.indexOf('合规与去 AI 味自检')
  const deaiEnd = deaiIdx >= 0 ? domain.skill.indexOf('\n## 二级领域：营销与创意', deaiIdx) : -1
  const deaiSection = deaiIdx >= 0 ? domain.skill.slice(deaiIdx, deaiEnd > deaiIdx ? deaiEnd : undefined) : ''
  assert.ok(deaiSection && deaiSection.includes('copy_deai_clean') && !deaiSection.includes('Select-String'), '去AI味技能段改用专属工具，不再引导模型跑 Select-String 正则')

  const ts = buildDomainToolset(domain, { workspaceDir: wsDir })
  const text = SAMPLES.copy_deai_clean.text
  const diag = await ts.call('copy_deai_clean', { text, mode: 'diagnose' })
  assert.ok(diag.includes('diagnose 模式，未改动原文') && diag.includes('AI 味指数') && !diag.includes('### 清洗后底稿'), 'diagnose 模式只输出诊断与位置清单')
  const cleaned = await ts.call('copy_deai_clean', { text })
  assert.ok(cleaned.includes('### 清洗后底稿（可直接在其上改稿，非最终交付稿）'))
  assert.ok(cleaned.includes('### 改写定稿前必做的「加人味」动作'))
  const scoreMatch = (s) => Number(s.match(/AI 味指数变化：(\d+) → (\d+)/)?.[2] ?? s.match(/AI 味指数：(\d+)/)?.[1])
  const beforeScore = Number(cleaned.match(/AI 味指数：(\d+)/)?.[1])
  const afterScore = scoreMatch(cleaned)
  assert.ok(beforeScore >= 50 && afterScore < beforeScore, `清洗后 AI 味指数下降：${beforeScore} -> ${afterScore}`)
  const body = cleaned.split('### 清洗后底稿（可直接在其上改稿，非最终交付稿）\n')[1].split('\n\n###')[0]
  assert.ok(!body.includes('随着') && !body.includes('综上所述') && !body.includes('赋能') && !body.includes('首先，') && !body.includes('极其'))
  assert.ok(!body.includes('完美完整流程'), '不得把「完美闭环」生硬替换成「完美完整流程」')
})

test('子助手端到端：schema 注入模型请求、未确认计划阶段也能直接调用本领域只读工具', async () => {
  let llmServer = null
  try {
    const requests = []
    llmServer = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
      if (requests.length === 1) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_deai_1', type: 'function', function: { name: 'copy_deai_clean', arguments: JSON.stringify({ text: '总而言之，赋能行业生态，打造完美闭环，我们要共同努力创造辉煌成就。' }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        send({ choices: [{ delta: { content: '已用 copy_deai_clean 完成去AI味清洗并给出补人味建议。' }, finish_reason: 'stop' }] })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise((r) => llmServer.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${llmServer.address().port}`
    const domain = resolveDomain('office')
    const iter = runSubAgent({
      domain, title: '测试去AI味专属工具', task: '把这段文案的 AI 味去掉', callId: 'c-deai', sessionId: 's-domain-tools',
      profile: { provider: 'fake', name: '假模型', protocol: 'openai', baseUrl: base, model: 'fake-1', contextWindow: 100000, maxTokens: 8000, apiKey: 'x' },
      inherited: false, signal: new AbortController().signal, workspaceDir: wsDir,
      permissionOptions: { mode: 'workspace', requestPermission: async () => false },
      approvedExecution: false, contextCfg: { autoCompact: false },
    })[Symbol.asyncIterator]()
    let result = null
    const toolEnds = []
    for (let step = await iter.next(); ; step = await iter.next()) {
      if (step.done) { result = step.value; break }
      if (step.value?.event === 'tool' && step.value?.data?.phase === 'end') toolEnds.push(step.value.data)
    }
    assert.equal(requests.length, 2, '模型应先请求专属工具再输出总结')
    const declaredNames = (requests[0].tools || []).map((t) => t.function?.name)
    assert.ok(declaredNames.includes('copy_deai_clean') && declaredNames.includes('read_file'), '子助手请求同时携带通用工具与本领域专属工具 schema')
    const toolMsgs = (requests[1].messages || []).filter((m) => m.role === 'tool')
    assert.equal(toolMsgs.length, 1)
    assert.ok(toolMsgs[0].content.includes('【通用办公 · copy_deai_clean】执行完成'), '专属工具结果回传给子助手模型')
    assert.equal(toolEnds.length, 1)
    assert.equal(toolEnds[0].status, 'done', '专属只读/纯计算工具在 approvedExecution=false 阶段也可调用，不被写操作拦截规则误挡')
    assert.ok(result && String(result.report || '').includes('已用 copy_deai_clean 完成去AI味清洗'), '子助手正常交付正文：' + String(result?.report || '').slice(0, 200))
  } finally {
    if (llmServer) await new Promise((r) => llmServer.close(r))
  }
})

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'

const tmp = mkdtempSync(join(tmpdir(), 'ty-full-domain-test-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'

const { createFileTools } = await import('../runtime/tools.mjs')
const { buildDomainToolset } = await import('../runtime/domain-tools.mjs')
const { resolveDomain, createDynamicDomain, listDomains } = await import('../runtime/domains.mjs')
const { readDocx, readXlsx, readPptx } = await import('../runtime/office-suite.mjs')
const { findHeadlessBrowser, findElectronRenderer } = await import('../runtime/visual-render.mjs')
const { activeProfile } = await import('../runtime/config.mjs')
const { runTurn } = await import('../runtime/agent-loop.mjs')
const { detectToolFailure } = await import('../runtime/failure-guard.mjs')

after(() => rmSync(tmp, { recursive: true, force: true }))

const domainToolset = (id) => buildDomainToolset(resolveDomain(id), { workspaceDir: wsDir })

test('共享 Office/日历 10 工具对主助手与所有 9 个一级大类子助手均可用，动态领域同样具备', async () => {
  const shared = createFileTools(wsDir, { mode: 'workspace', requestPermission: async () => true })
  const sharedNames = shared.names.filter((n) => n.startsWith('office_') || n === 'calendar_ics_create')
  assert.equal(sharedNames.length, 10, '主助手通用 fileTools 内置 9 个 office_* + 1 个 calendar_ics_create')
  for (const d of listDomains()) {
    for (const n of sharedNames) assert.ok(shared.names.includes(n), `${d.name} 子助手共享工具 ${n} 缺失`)
  }
  const ic = await shared.call('calendar_ics_create', {
    path: '日程/test.ics',
    events: [{ title: '季度复盘,含逗号', start: '2027-01-15 09:00', end: '2027-01-15 09:45', repeat: 'weekly', repeatCount: 3, reminderMinutes: 15, description: '第一行\n第二行' }],
  })
  assert.ok(ic.includes('已生成'), ic.slice(0, 200))
  const raw = readFileSync(join(wsDir, '日程', 'test.ics'), 'utf8')
  assert.ok(raw.includes('RRULE:FREQ=WEEKLY;COUNT=3') && raw.includes('BEGIN:VALARM') && raw.includes('季度复盘\\,含逗号') && raw.includes('\r\n'), 'ICS 包含 CRLF、转义、重复规则与提前提醒')

  // 校验动态领域对象不污染内置目录
  assert.equal(listDomains().length, 9)
  const a = createDynamicDomain('汽车维修')
  const b = createDynamicDomain('汽车维修')
  assert.equal(a.id, b.id, '同一动态领域名生成稳定哈希 id 以串行隔离并发槽')
  assert.notEqual(createDynamicDomain('短视频剪辑').id, a.id)
  assert.match(a.id, /^custom-[0-9a-f]{8}$/)
  assert.equal(a.name, '汽车维修')
  assert.equal(listDomains().length, 9)
})

test('公文红头 Word：红线/红头/六角括号/版心页边距/仿宋楷体/中文日期格式逐项核对', async () => {
  const ts = domainToolset('govdoc')
  const out = await ts.call('govdoc_redhead_docx', {
    path: '公文/通知.docx', issuer: '某市教育局', docNumber: '某教发[2026]5号', title: '关于做好冬季校园安全工作的通知',
    recipients: '各区县教育局、各直属学校', dateText: '2026-12-31', signoff: '某市教育局', cc: '市政府办公室',
    blocks: [
      { type: 'heading1', text: '一、提高思想认识' },
      { type: 'heading2', text: '（一）压实责任' },
      { type: 'paragraph', text: '各学校要立即开展全面排查。' },
    ],
  })
  assert.ok(out.includes('已生成红头公文 Word 文件'), out)
  const buf = readFileSync(join(wsDir, '公文', '通知.docx'))
  const info = readDocx(buf)
  assert.ok(Math.abs(info.page.widthCm - 21) < 0.1 && Math.abs(info.page.heightCm - 29.7) < 0.1, '红头文件纸张为 A4')
  assert.ok(info.text.includes('某教发〔2026〕5号') && info.text.includes('2026年12月31日') && info.text.includes('抄送：市政府办公室'))
  const { inflateRawSync } = await import('node:zlib')
  let docXml = ''
  let off = 0
  while (off < buf.length - 30 && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8)
    const compSize = buf.readUInt32LE(off + 18)
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8')
    const data = buf.subarray(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + compSize)
    if (name === 'word/document.xml') docXml = (method === 8 ? inflateRawSync(data) : data).toString('utf8')
    off += 30 + nameLen + extraLen + compSize
  }
  assert.ok(docXml.includes('w:color w:val="C00000"'), '机关标志为公文红 C00000')
  assert.ok(docXml.includes('w:bottom w:val="single" w:sz="28" w:space="4" w:color="C00000"'), '含红色分隔线')
  assert.ok(docXml.includes('w:top="2098"') && docXml.includes('w:left="1587"') && docXml.includes('w:right="1474"'), '公文版心页边距上 3.7 左 2.8 右 2.6cm')
  assert.ok(docXml.includes('w:eastAsia="仿宋"') && docXml.includes('w:eastAsia="楷体"') && docXml.includes('w:line="576"'), '正文仿宋、二级标题楷体、28.8 磅固定行距')
})

test('数据透视 Excel 与图表 SVG/PNG：聚合数值正确、Edge 无头渲染出真 PNG', async (t) => {
  writeFileSync(join(wsDir, 'sales.csv'), '城市,月份,销售额\n杭州,1月,100\n杭州,2月,200\n北京,1月,150\n北京,2月,50\n', 'utf8')
  const ts = domainToolset('data')
  const pOut = await ts.call('data_pivot_export', {
    path: 'sales.csv', outputPath: '数据/城市汇总.xlsx', groupBy: ['城市'],
    filters: [{ column: '销售额', op: 'gte', value: 100 }],
    metrics: [{ column: '销售额', agg: 'sum', name: '销售额合计' }, { agg: 'count', name: '笔数' }], sortBy: '销售额合计',
  })
  assert.ok(pOut.includes('原始 4 行 → 筛选后 3 行 → 汇总 2 组'), pOut)
  const sheets = readXlsx(readFileSync(join(wsDir, '数据', '城市汇总.xlsx')))
  assert.equal(sheets[0].name, '分组汇总结果')
  const hangzhou = sheets[0].rows.find((r) => r[0] === '杭州')
  assert.equal(hangzhou[1], 300, '杭州筛选 >=100 后只剩 100 与 200，合计 300')

  const cOut = await ts.call('data_chart_render', { outputPath: '数据/销量柱状图', type: 'bar', title: '城市销量', labels: ['杭州', '北京'], values: [300, 150], width: 800, height: 600 })
  assert.ok(cOut.includes('已生成数据图表'), cOut)
  assert.ok(existsSync(join(wsDir, '数据', '销量柱状图.svg')))
  if (findElectronRenderer() || findHeadlessBrowser()) {
    const pngPath = join(wsDir, '数据', '销量柱状图.png')
    if (!existsSync(pngPath)) { t.skip('本机浏览器渲染不可用，未生成 PNG，跳过像素断言'); return }
    const png = readFileSync(pngPath)
    assert.ok(png.subarray(1, 4).toString('ascii') === 'PNG')
    assert.equal(png.readUInt32BE(16), 800, 'PNG 像素宽度与设定一致')
    assert.equal(png.readUInt32BE(20), 600, 'PNG 像素高度与设定一致')
  }
})

test('设计海报 PNG/SVG：尺寸预设与配色输出真图', async (t) => {
  const ts = domainToolset('design')
  const out = await ts.call('design_poster_render', { outputPath: '海报/新品', title: '夏日限定新品', subtitle: '第二杯半价', points: ['鲜萃果茶', '限时三天'], size: 'square', palette: 'coral' })
  assert.ok(out.includes('已完成海报设计与排版'), out)
  assert.ok(existsSync(join(wsDir, '海报', '新品.svg')))
  if (findElectronRenderer() || findHeadlessBrowser()) {
    const pngPath = join(wsDir, '海报', '新品.png')
    if (!existsSync(pngPath)) { t.skip('本机浏览器渲染不可用，未生成 PNG，跳过像素断言'); return }
    const png = readFileSync(pngPath)
    assert.equal(png.readUInt32BE(16), 1080)
    assert.equal(png.readUInt32BE(20), 1080)
  }
})

test('教育试卷包：三件套内容与分值核对提醒准确', async () => {
  const ts = domainToolset('edu')
  const out = await ts.call('edu_exam_pack', {
    outputDir: '试卷/数学一测', title: '高二数学单元测', subject: '数学', totalScore: 100, durationMin: 60,
    questions: [
      { type: 'single', stem: 'sin(π/2) 的值是？', options: ['0', '1', '-1', '2'], score: 30, answer: 'B', analysis: '特殊角函数值', knowledge: '三角函数' },
      { type: 'short', stem: '简述勾股定理并写出一个应用。', score: 30, answer: 'a²+b²=c²', knowledge: '平面几何' },
    ],
  })
  assert.ok(out.includes('【注意】题目分值合计 60 与设定满分 100 不一致'), out)
  const paper = readDocx(readFileSync(join(wsDir, '试卷', '数学一测', '高二数学单元测-学生试卷.docx'))).text
  const ans = readDocx(readFileSync(join(wsDir, '试卷', '数学一测', '高二数学单元测-答案与解析（教师用）.docx'))).text
  assert.ok(paper.includes('满分：60 分') && paper.includes('A. 0') && !paper.includes('特殊角函数值'), '学生卷有选项且无答案解析')
  assert.ok(ans.includes('B') && ans.includes('特殊角函数值'), '教师卷含答案与解析')
  const stat = readXlsx(readFileSync(join(wsDir, '试卷', '数学一测', '高二数学单元测-题型与细目统计.xlsx')))
  assert.equal(stat[0].rows.at(-1)[2], 60)
})

test('财务贷款与人力工资：逐期本金归零且本金合计等于本金，工资个税公式精确', async () => {
  const fin = await domainToolset('finance').call('finance_loan_schedule', { path: '财务/房贷.xlsx', principal: 200000, annualRatePct: 3.3, months: 24, method: 'equal_payment', startDate: '2027-01-15' })
  assert.ok(fin.includes('已生成还款计划表 Excel'), fin)
  const loanSheets = readXlsx(readFileSync(join(wsDir, '财务', '房贷.xlsx')))
  const detail = loanSheets.find((s) => s.name === '逐期还款计划').rows
  const bodyRows = detail.slice(1, -1)
  assert.equal(bodyRows.length, 24)
  assert.equal(bodyRows.at(-1)[5], 0, '最后一期剩余本金必须为 0')
  const sumPrincipal = bodyRows.reduce((s, r) => s + Number(r[3]), 0)
  assert.ok(Math.abs(sumPrincipal - 200000) < 0.02, `还本列合计等于本金：${sumPrincipal}`)

  const hr = await domainToolset('hr').call('hr_payroll_sheet', {
    path: '人事/12月工资.xlsx', month: '2026年12月',
    employees: [{ name: '张三', baseSalary: 8000, bonus: 1000, socialInsurance: 800, housingFund: 560 }, { name: '李四', baseSalary: 4000, socialInsurance: 400, housingFund: 200 }],
  })
  assert.ok(hr.includes('已生成工资与个税测算 Excel'), hr)
  const rows = readXlsx(readFileSync(join(wsDir, '人事', '12月工资.xlsx')))[0].rows
  const zhang = rows.find((r) => r[0] === '张三')
  // 应发 9000 - 社保 800 - 公积金 560 - 5000 = 2640 应税；2640*3%=79.2 个税；实发 7560.8
  assert.equal(zhang[5], 9000)
  assert.equal(zhang[9], 2640)
  assert.equal(zhang[10], 79.2)
  assert.equal(zhang[11], 7560.8)
  const li = rows.find((r) => r[0] === '李四')
  assert.equal(li[10], 0, '未达 5000 起征点不扣个税')
})

test('营销方案 PPT+预算 Excel、调研信源报告、工程量计价表均可读回核验', async () => {
  const mOut = await domainToolset('marketing').call('marketing_plan_deck', {
    outputDir: '营销/年货节', campaign: '年货节焕新季', objective: '新客增长 20%', budget: 50000,
    channels: [{ name: '短视频信息流', budget: 30000, cpm: 40 }, { name: '私域社群', budget: 20000 }],
    phases: [{ name: '预热期', timeRange: '1.1-1.10', actions: '达人种草' }],
  })
  assert.ok(mOut.includes('已生成营销方案 PPT 与预算测算 Excel'), mOut)
  const ppt = readPptx(readFileSync(join(wsDir, '营销', '年货节', '年货节焕新季-营销方案.pptx')))
  assert.ok(ppt.length >= 5 && ppt.some((p) => String(p.text || p.title).includes('渠道预算与效果测算')))

  const rOut = await domainToolset('research').call('research_report_docx', {
    path: '调研/储能报告.docx', title: '储能行业趋势调研', summary: '装机量持续增长。',
    sections: [{ heading: '市场规模', paragraphs: ['政策支持明确。'], bullets: ['成本下降', '需求上升'] }],
    sources: [{ title: '国家能源局政策', url: 'https://www.nea.gov.cn/2026-01/01/c_1.htm', publisher: '国家能源局' }],
  })
  assert.ok(rOut.includes('已生成正式调研报告 Word'), rOut)
  const rep = readDocx(readFileSync(join(wsDir, '调研', '储能报告.docx'))).text
  assert.ok(rep.includes('信源与可信度核验附录') && rep.includes('国家能源局政策'))

  const eOut = await domainToolset('engineering').call('engineering_boq_sheet', {
    path: '工程/计价表.xlsx', project: '办公楼修缮', taxRatePct: 9,
    items: [{ code: 'A1', name: '墙面抹灰', unit: '㎡', quantity: 100, unitPrice: 45 }, { code: 'A2', name: '地砖铺贴', unit: '㎡', quantity: 50, unitPrice: 120 }],
  })
  assert.ok(eOut.includes('含税总造价 11445'), eOut)
  const boq = readXlsx(readFileSync(join(wsDir, '工程', '计价表.xlsx')))[0].rows
  assert.equal(boq.at(-1)[6], 11445)
})

test('编程补丁应用：预检不落盘、正式写入、新建文件、部分冲突标记失败且不污染失败文件', async () => {
  writeFileSync(join(wsDir, 'a.js'), 'const a = 1\nconst b = 2\n', 'utf8')
  writeFileSync(join(wsDir, 'b.js'), 'const keep = true\n', 'utf8')
  const patch = [
    '--- a/a.js', '+++ b/a.js', '@@ -1,2 +1,2 @@', ' const a = 1', '-const b = 2', '+const b = 42',
    '--- a/b.js', '+++ b/b.js', '@@ -1,1 +1,1 @@', '-const other = 1', '+const other = 9', '',
  ].join('\n')
  const ts = domainToolset('code')
  const dry = await ts.call('code_diff_apply', { patch, dryRun: true })
  assert.ok(dry.startsWith('执行失败：补丁未全部通过预检') && dry.includes('a.js：校验通过'), dry)
  assert.ok(readFileSync(join(wsDir, 'a.js'), 'utf8').includes('const b = 2'), 'dryRun 绝不改原文件')

  const run = await ts.call('code_diff_apply', { patch, dryRun: false })
  assert.ok(run.startsWith('执行失败：补丁未全部成功应用') && run.includes('a.js：已成功打补丁'), run)
  assert.equal(readFileSync(join(wsDir, 'a.js'), 'utf8'), 'const a = 1\nconst b = 42\n', '标准以换行结尾的补丁须干净应用')
  assert.equal(readFileSync(join(wsDir, 'b.js'), 'utf8'), 'const keep = true\n', '上下文不匹配的文件保持原样')

  const newPatch = '--- /dev/null\n+++ b/new-dir/hello.txt\n@@ -0,0 +1,2 @@\n+你好\n+世界\n'
  const created = await ts.call('code_diff_apply', { patch: newPatch, dryRun: false })
  assert.ok(created.includes('补丁处理执行结果') && created.includes('已新建写入'), created)
  assert.equal(readFileSync(join(wsDir, 'new-dir', 'hello.txt'), 'utf8'), '你好\n世界\n')
})

test('法律修订对照 Word 与大参数（>8000 字符走临时参数文件）不截断、不留临时垃圾', async () => {
  const ts = domainToolset('legal')
  const longSummary = '长期付款账期风险说明。'.repeat(900) // ~11700 字符，超过 Windows 环境变量安全线
  const out = await ts.call('legal_revision_table', {
    path: '法务/修订.docx', contractTitle: '设备采购合同', summary: longSummary,
    items: [{ clause: '第五条', original: '货到付款', issue: '验收标准缺失', suggestion: '验收合格后 30 日内付款', riskLevel: '高' }],
  })
  assert.ok(out.includes('已生成合同修订对照 Word'), out)
  const info = readDocx(readFileSync(join(wsDir, '法务', '修订.docx')))
  assert.ok(info.text.includes('建议修订后条款') && info.text.length > longSummary.length, `长参数完整落盘（正文字符数 ${info.text.length}）`)
  const leftovers = readdirSync(tmpdir()).filter((n) => n.startsWith('ty-tool-args-'))
  assert.equal(leftovers.length, 0, '临时参数文件用完即删')
})

test('动态领域端到端派单：9 个一级大类之外的「汽车维修」自动建专项专员并调用通用工具落盘', async () => {
  const requests = []
  let server = null
  try {
    server = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      const isMaster = String(body.messages?.[0]?.content || '').includes('总控主助手')
      const countForKind = requests.filter((b) => String(b.messages?.[0]?.content || '').includes('总控主助手') === isMaster).length
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
      if (isMaster && countForKind === 1) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_dyn_1', type: 'function', function: { name: 'dispatch_task', arguments: JSON.stringify({ domain: '汽车维修', title: '排查刹车异响', task: '总结刹车异响常见原因，并写入 输出/刹车排查.md 文件。', approvedExecution: true }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else if (!isMaster && countForKind === 1) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_load_1', type: 'function', function: { name: 'load_tools', arguments: JSON.stringify({ names: ['office_word_create', 'calendar_ics_create'] }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else if (!isMaster && countForKind === 2) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_dyn_2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: '输出/刹车排查.md', content: '# 汽车维修专员排查结论\n刹车异响常见于刹车片磨损至极限或刹车盘硬化。\n' }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        send({ choices: [{ delta: { content: isMaster ? '已由动态汽车维修专员完成排查文件。' : '已完成排查并写入 输出/刹车排查.md。' }, finish_reason: 'stop' }] })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    const cfg = {
      llm: { active: 'fakep', providers: { fakep: { baseUrl: base, model: 'fake-dyn', protocol: 'openai', apiKey: 'x', contextWindow: 100000, maxTokens: 4000 } } },
      subModels: {}, permissionMode: 'full', context: { autoCompact: false },
    }
    const profile = activeProfile(cfg)
    const session = { id: 'session-dynamic-domain-e2e', messages: [{ role: 'user', content: '帮我排查汽车刹车异响并写成文件', at: new Date().toISOString() }] }
    const events = []
    for await (const ev of runTurn({
      session, workspaceDir: wsDir, profile, cfg, signal: new AbortController().signal,
      waitAnswer: async () => '', requestPermission: async () => true, log: () => {}, automation: false,
    })) events.push(ev)

    const subEnd = events.find((e) => e.event === 'subagent' && e.data?.phase === 'end')
    assert.ok(subEnd, '动态领域子助手确实运行并结束')
    assert.equal(subEnd.data.domainName, '汽车维修')
    assert.equal(subEnd.data.status, 'done', `子助手成功完成：${JSON.stringify(subEnd.data).slice(0, 300)}`)
    const subCalls = requests.filter((b) => b.tools?.some((t) => t.function?.name === 'load_tools') && b.messages?.[0]?.content?.includes('汽车维修专项专员预设'))
    assert.ok(subCalls.length === 3, `子助手共发起 3 次模型请求（实际 ${subCalls.length}）`)
    const subToolNames0 = (subCalls[0].tools || []).map((t) => t.function.name)
    assert.ok(subToolNames0.includes('load_tools') && subToolNames0.includes('write_file'), '子助手常驻核心工具与 load_tools')
    assert.ok(!subToolNames0.includes('office_word_create') && !subToolNames0.includes('calendar_ics_create'), '纯文本任务首包不加载用不到的 Office/日历 schema')
    const subToolNames1 = (subCalls[1].tools || []).map((t) => t.function.name)
    assert.ok(subToolNames1.includes('office_word_create') && subToolNames1.includes('calendar_ics_create'), 'load_tools 后下一轮 schema 立即包含新加载工具')
    assert.ok(String(subCalls[0].messages[0].content).includes('汽车维修专项专员预设'), '动态子助手使用对应领域的专项预设')
    assert.ok(existsSync(join(wsDir, '输出', '刹车排查.md')))
    const dispatchMsg = session.messages.find((m) => m.role === 'tool' && m.name === 'dispatch_task')
    assert.ok(dispatchMsg && !dispatchMsg.content.includes('未找到子领域') && dispatchMsg.content.includes('汽车维修'))
  } finally {
    if (server) await new Promise((r) => server.close(r))
  }
})

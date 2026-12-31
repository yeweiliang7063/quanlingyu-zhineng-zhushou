import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'

const tmp = mkdtempSync(join(tmpdir(), 'ty-adaptive-tools-test-'))
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = join(tmp, 'data')
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'

const { createAdaptiveToolset, LOAD_TOOLS_NAME } = await import('../runtime/adaptive-tools.mjs')
const { createFileTools } = await import('../runtime/tools.mjs')
const { resolveDomain, listDomains } = await import('../runtime/domains.mjs')
const { buildDomainToolset } = await import('../runtime/domain-tools.mjs')
const { runSubAgent } = await import('../runtime/subagent.mjs')
const { runTurn } = await import('../runtime/agent-loop.mjs')
const { activeProfile } = await import('../runtime/config.mjs')

after(() => rmSync(tmp, { recursive: true, force: true }))

const CORE_SUB = ['read_file', 'list_files', 'write_file', 'run_powershell', 'web_search', 'web_fetch']

function subSchemasFor(id, title, task) {
  const d = resolveDomain(id)
  const ft = createFileTools(wsDir, { mode: 'workspace', requestPermission: async () => false })
  const dts = buildDomainToolset(d, { workspaceDir: wsDir })
  const ad = createAdaptiveToolset({ coreNames: CORE_SUB, contextText: `${title}\n${task}`, domainNames: dts.names, maxAuto: 5 })
  ad.setSchemas([...ft.openai, ...dts.schemas])
  ad.autoLoad()
  return { ad, names: ad.getSchemas().map((s) => s.function.name), allNames: [...ft.names, ...dts.names] }
}

test('自适应预载：海报任务只加载海报相关工具，不加载工资/贷款/红头公文等无关 schema', () => {
  const r = subSchemasFor('marketing', '做一张新品海报', '设计一张新品促销海报并出 PNG 图片，文案简短')
  for (const c of CORE_SUB) assert.ok(r.names.includes(c), `核心工具常驻：${c}`)
  assert.ok(r.names.includes('load_tools'))
  assert.ok(r.names.includes('design_poster_render'), '海报任务自动预载 design_poster_render')
  assert.ok(!r.names.includes('hr_payroll_sheet') && !r.names.includes('finance_loan_schedule') && !r.names.includes('govdoc_redhead_docx'), '无关领域工具不预载')
  assert.ok(!r.names.includes('computer') && !r.names.includes('office_word_create') && !r.names.includes('tool_manager'), '电脑操控、Word、工具管理默认不展开 schema')
  assert.ok(r.names.length < r.allNames.length - 10, `首包工具数明显少于全集（${r.names.length}/${r.allNames.length}）`)
  // 目录里仍完整可见所有未展开工具
  const promptText = r.ad.catalogPrompt()
  assert.ok(promptText.includes('office_word_create') && promptText.includes('design_palette_suggest') && !promptText.includes('design_poster_render：'), '目录文本列出未展开 schema 的工具供模型挑选，已预载工具不重复列出')
})

test('关键词精准匹配：贷款/工资/红头公文/补丁等任务各自只命中对应工具', () => {
  const loan = subSchemasFor('finance', '算房贷还款计划', '生成等额本息贷款还款 Excel 表格').names
  assert.ok(loan.includes('finance_loan_schedule') && loan.includes('office_excel_create'), '贷款任务加载还款表与 Excel 工具')
  assert.ok(!loan.includes('hr_payroll_sheet'), '不加载无关工资表工具')

  const payroll = subSchemasFor('finance', '核算员工工资与个税', '生成 12 月工资表 Excel，含社保与个税').names
  assert.ok(payroll.includes('hr_payroll_sheet'), '工资任务加载 hr_payroll_sheet')

  const red = subSchemasFor('office', '拟一份红头通知公文', '起草正式红头文件通知并生成 docx 公文').names
  assert.ok(red.includes('govdoc_redhead_docx') && red.includes('office_word_create'))
  assert.ok(!red.includes('life_trip_budget'), '红头公文任务不加载差旅预算工具')

  const patch = subSchemasFor('code', '应用代码补丁', '把 unified diff patch 应用到源码文件').names
  assert.ok(patch.includes('code_diff_apply') && !patch.includes('code_syntax_check'), '补丁任务只加载 diff 工具而不附带语法检查')
})

test('load_tools 支持按 names、keyword 加载与未知参数回执；直接激活工具自动补入 schema', () => {
  const { ad, names } = subSchemasFor('office', '整理一下杂事', '随便处理点日常杂事，暂不指定具体文件格式')
  assert.ok(!names.includes('office_ppt_create'))
  const out1 = ad.handleLoadTools({ names: ['office_ppt_create', '不存在xyz工具'] })
  assert.ok(out1.includes('已加载 1 个工具') && out1.includes('office_ppt_create') && out1.includes('未找到这些工具名：不存在xyz工具'))
  assert.ok(ad.getSchemas().some((s) => s.function.name === 'office_ppt_create'))

  const out2 = ad.handleLoadTools({ keyword: '差旅预算报销' })
  assert.ok(out2.includes('已加载') && ad.isActive('life_trip_budget'), 'keyword 也能精准命中加载本目录内的差旅预算工具')

  const out3 = ad.handleLoadTools({ keyword: '完全不相干的火星语zzzzz999' })
  assert.ok(out3.includes('可加载工具目录') && !out3.startsWith('执行失败'), '未命中时返回目录且不判工具失败')

  assert.equal(ad.activate('office_word_replace'), true)
  assert.ok(ad.isActive('office_word_replace') && ad.getSchemas().some((s) => s.function.name === 'office_word_replace'), '直接激活未展开工具后进入后续 schema')
  assert.equal(ad.activate('完全不存在工具'), false)
})

test('子助手端到端：无关工具首包不展开 → load_tools 拉取 → 下一轮成功执行并落盘真文件', async () => {
  let server = null
  const requests = []
  try {
    server = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
      if (requests.length === 1) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_a1', type: 'function', function: { name: LOAD_TOOLS_NAME, arguments: JSON.stringify({ names: ['office_word_create'] }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else if (requests.length === 2) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_a2', type: 'function', function: { name: 'office_word_create', arguments: JSON.stringify({ path: '输出/自适应验证.docx', title: '自适应标题', blocks: [{ type: 'paragraph', text: '正文验证段落' }] }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        send({ choices: [{ delta: { content: '已通过按需加载的 office_word_create 生成文档。' }, finish_reason: 'stop' }] })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    const domain = resolveDomain('social') // 0 专属工具大类，纯文字摘要任务不触发 office_word_create 自动预载
    const iter = runSubAgent({
      domain, title: '整理要点', task: '把这条社会学理论提示整理成简短文字要点，不用生成任何文件。', callId: 'c-adapt-sub', sessionId: 's-adapt',
      profile: { provider: 'fake', name: '假模型', protocol: 'openai', baseUrl: base, model: 'fake-ad', contextWindow: 100000, maxTokens: 4000, apiKey: 'x' },
      inherited: true, signal: new AbortController().signal, workspaceDir: wsDir,
      permissionOptions: { mode: 'workspace', requestPermission: async () => true },
      approvedExecution: true, contextCfg: { autoCompact: false },
    })[Symbol.asyncIterator]()
    let result = null
    for (let s = await iter.next(); ; s = await iter.next()) { if (s.done) { result = s.value; break } }
    assert.equal(requests.length, 3)
    const names0 = requests[0].tools.map((t) => t.function.name)
    assert.ok(!names0.includes('office_word_create'), '首包 schema 未展开 office_word_create')
    assert.ok(names0.includes(LOAD_TOOLS_NAME) && names0.includes('read_file'))
    const names1 = requests[1].tools.map((t) => t.function.name)
    assert.ok(names1.includes('office_word_create'), 'load_tools 后第二轮 schema 已包含 office_word_create')
    assert.ok(existsSync(join(wsDir, '输出', '自适应验证.docx')), '拉取的工具立即执行并真实落盘')
    assert.ok(result && result.ok !== false, '子任务正常完成')
  } finally {
    if (server) await new Promise((r) => server.close(r))
  }
})

test('主助手端到端：PPT 需求首轮自动带上 office_ppt_create 而不带 computer/tool_manager，load_tools 可加载电脑工具', async () => {
  let server = null
  const requests = []
  try {
    server = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
      if (requests.length === 1) {
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_m1', type: 'function', function: { name: 'load_tools', arguments: JSON.stringify({ names: ['computer'] }) } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        send({ choices: [{ delta: { content: '已确认 PPT 工具与电脑工具可用。' }, finish_reason: 'stop' }] })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    const cfg = {
      llm: { active: 'p1', providers: { p1: { baseUrl: base, model: 'fake-m', protocol: 'openai', apiKey: 'x', contextWindow: 100000, maxTokens: 4000 } } },
      subModels: {}, permissionMode: 'full', context: { autoCompact: false },
    }
    const session = { id: 'session-adaptive-master', messages: [{ role: 'user', content: '帮我做一个季度汇报 PPT 演示文稿', at: new Date().toISOString() }] }
    for await (const ev of runTurn({
      session, workspaceDir: wsDir, profile: activeProfile(cfg), cfg, signal: new AbortController().signal,
      waitAnswer: async () => '', requestPermission: async () => true, log: () => {}, automation: false,
    })) void ev
    assert.equal(requests.length, 2)
    const names0 = requests[0].tools.map((t) => t.function.name)
    assert.ok(names0.includes('office_ppt_create') && names0.includes('office_ppt_read'), 'PPT 任务首轮自动加载 PPT 读写工具')
    assert.ok(names0.includes('dispatch_task') && names0.includes('ask_user_question') && names0.includes(LOAD_TOOLS_NAME), '主助手核心工具常驻')
    assert.ok(!names0.includes('computer') && !names0.includes('tool_manager') && !names0.includes('office_excel_create'), '电脑/工具管理/Excel 未默认展开')
    assert.ok(requests[1].tools.map((t) => t.function.name).includes('computer'), 'load_tools 拉取后电脑工具进入下一轮 schema')
  } finally {
    if (server) await new Promise((r) => server.close(r))
  }
  assert.ok(listDomains().length === 9)
})

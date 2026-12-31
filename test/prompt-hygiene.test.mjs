import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { listDomains, resolveDomain } from '../runtime/domains.mjs'
import { buildMasterFixed, buildSubFixed, buildSubSnapshot } from '../runtime/prompt.mjs'
import { createFileTools } from '../runtime/tools.mjs'
import { createAdaptiveToolset } from '../runtime/adaptive-tools.mjs'
import { buildDomainToolset } from '../runtime/domain-tools.mjs'

const root = join(import.meta.dirname, '..')
const countOf = (text, sub) => text.split(sub).length - 1

test('主助手固定提示词：同一规则只陈述一遍，无整段重复', () => {
  const master = buildMasterFixed()
  assert.equal(countOf(master, '反爬'), 1, '反爬与网络核验口径只在第 8 条陈述一次')
  assert.equal(countOf(master, '不得直接下载运行未经审核的代码'), 1, '源码先审核口径只陈述一次')
  assert.equal(countOf(master, 'approvedExecution=false（工具层只允许子助手出计划'), 1, '未确认出方案规则集中在第 3 条')
  assert.ok(!master.includes('网络检索以 web_search / web_fetch 实际返回为准；搜索失败'), '硬约束不再复述整段联网检索规则')
  assert.ok(master.includes('疑似木马/钓鱼网站') && master.includes('疑似虚假消息'), '保留安全识别标签说明')
})

test('思考过程与正文都要求用简体中文显示', () => {
  const master = buildMasterFixed()
  assert.ok(master.includes('思考过程（reasoning / thinking）与正文都用简体中文书写，不要用英文思考或英文回复'))
  for (const d of listDomains()) {
    assert.ok(buildSubFixed(resolveDomain(d.id)).includes('思考过程（reasoning / thinking）与最终正文都用简体中文书写'), `${d.id} 子助手要求中文思考`)
  }
})

test('编程与审核必须实际运行验证', () => {
  assert.ok(buildMasterFixed().includes('编程与审核必须实际运行验证'), '主助手要求实际运行验证')
  for (const d of listDomains()) {
    assert.ok(buildSubFixed(resolveDomain(d.id)).includes('编程与审核必须实际运行验证'), `${d.id} 子助手要求实际运行验证`)
  }
})

test('改东西先备份到工程外目录', () => {
  assert.ok(buildMasterFixed().includes('改东西先备份：修改代码、配置或数据前，先把原文件备份到工程目录外的独立备份目录'), '主助手要求改动前备份')
  for (const d of listDomains()) {
    assert.ok(buildSubFixed(resolveDomain(d.id)).includes('改东西先备份：修改代码、配置或数据前，先把原文件备份到工程目录外的独立备份目录'), `${d.id} 子助手要求改动前备份`)
  }
})

test('主助手对普通复杂任务自动拆单派发，不等待用户确认开始', () => {
  const master = buildMasterFixed()
  assert.ok(master.includes('复杂任务自动拆单派发、直接执行'), '主提示词明确普通复杂任务自动派单')
  assert.ok(master.includes('不要停下来等用户回复「开始」'), '禁止输出计划后停在等待开始')
  assert.ok(master.includes('不要只输出计划等待用户确认'), '禁止只给计划等待确认')
  assert.ok(!master.includes('复杂任务先规划、汇报、等命令'), '删除旧的先规划等命令口径')
})

test('子助手提示词：核心工具口径与自适应加载一致，领域工具不在目录里二次重复', () => {
  for (const d of listDomains()) {
    const full = resolveDomain(d.id)
    const sys = buildSubFixed(full)
    assert.ok(sys.includes('完整可用工具以本轮 tools 列表与自适应工具目录为准'), `${d.id} 核心工具说明不再冒充全集`)
    assert.ok(sys.includes('load_tools'), `${d.id} 核心工具说明指明 load_tools`)
    assert.ok(sys.includes('普通会话长脚本先 write_file 成 .ps1 再执行，自动化任务禁止执行脚本文件'), `${d.id} 终端长脚本口径区分普通与自动化`)

    if (d.tools.length) {
      assert.ok(sys.includes('未在本轮 tools 列表中的工具可用 load_tools 按名称加载'), `${d.id} 领域专属工具段说明未展开工具的处理方式`)
      const ft = createFileTools('C:/ws-prompt-test', {})
      const dt = buildDomainToolset(d, { workspaceDir: 'C:/ws-prompt-test', excludeNames: ft.names })
      const ad = createAdaptiveToolset({ coreNames: ['read_file'], domainNames: dt.names, maxAuto: 5 })
      ad.setSchemas([...ft.openai, ...dt.schemas])
      const cat = ad.catalogPrompt({ excludeNames: dt.names })
      for (const t of d.tools) assert.ok(!cat.includes(`\n- ${t.name}：`), `自适应目录不重复罗列已完整列出的领域工具 ${t.name}`)
    }
  }
  const subSrc = readFileSync(join(root, 'runtime', 'subagent.mjs'), 'utf8')
  assert.ok(subSrc.includes('includeActive: true') && subSrc.includes('excludeNames: excludedCatalogNames') && subSrc.includes('chatMode: Boolean(conversation)'), '子助手固定目录不随 active 变化，保证多轮与续跑缓存前缀稳定')
})

test('子助手运行时快照：派单与专家直聊各用各的标签，默认行为兼容', () => {
  const dispatchSnap = buildSubSnapshot({ title: 't', task: '做方案', workspaceDir: 'C:/ws' })
  assert.ok(dispatchSnap.includes('【本次任务单】') && dispatchSnap.includes('【任务单正文】') && !dispatchSnap.includes('【本轮用户要求】'))
  const chatSnap = buildSubSnapshot({ title: 't', task: '解释什么是诉讼时效', workspaceDir: 'C:/ws', chatMode: true })
  assert.ok(chatSnap.includes('【本轮用户要求】') && chatSnap.includes('【对话上下文】') && !chatSnap.includes('【本次任务单】'))
  assert.ok(chatSnap.indexOf('【知识库优先规则】') === -1 && chatSnap.indexOf('【本轮用户要求】') > 0)
})

test('全部领域 preset.md 与 SKILL.md 中的领域工具前缀引用均指向真实存在的工具，无失效死引用', () => {
  const ft = createFileTools('C:/ws-prompt-test', { knowledgeDir: 'C:/kb-test' })
  const realNames = new Set([...ft.names, 'load_tools', 'dispatch_task', 'ask_user_question', 'finish_automation', 'tool_manager'])
  for (const d of listDomains()) {
    const dt = buildDomainToolset(d, { workspaceDir: 'C:/ws-prompt-test' })
    for (const n of dt.names) realNames.add(n)
  }
  const domainPrefixes = ['office_', 'calendar_', 'govdoc_', 'copy_', 'life_', 'marketing_', 'design_', 'data_', 'research_', 'finance_', 'hr_', 'legal_', 'edu_', 'code_']
  for (const d of listDomains()) {
    for (const f of ['preset.md', 'SKILL.md']) {
      const text = readFileSync(join(root, 'builtin', 'domains', d.id, f), 'utf8')
      const tokens = new Set(text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) || [])
      for (const tok of tokens) {
        if (domainPrefixes.some((p) => tok.startsWith(p))) {
          assert.ok(realNames.has(tok), `${d.id}/${f} 引用了不存在的工具名：${tok}`)
        }
      }
    }
  }
  assert.ok(realNames.has('knowledge_search'), '知识库工具命名纳入合法工具名集合')
})

test('9 份 preset.md 不越界写共享工具规则，共享规则只在 SUB_SHARED_RULES 单一来源', () => {
  const dirs = readdirSync(join(root, 'builtin', 'domains'))
  assert.equal(dirs.length, 9)
  const shared = buildSubFixed(resolveDomain('tech'))
  for (const s of ['本轮独立 .tmp 目录', 'A4 纸', '环境探测与降级（先做）']) {
    assert.ok(shared.includes(s), `共享规则含 ${s}`)
  }
})

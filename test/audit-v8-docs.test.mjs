import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8')
const { listDomains, resolveDomain } = await import('../runtime/domains.mjs')
const { buildSubFixed } = await import('../runtime/prompt.mjs')

test('9 个内置一级大类技能不再使用自动化禁止的解释器探测命令', () => {
  const dirs = readdirSync(join(root, 'builtin', 'domains'), { withFileTypes: true }).filter((e) => e.isDirectory())
  assert.equal(dirs.length, 9)
  const forbidden = /\b(?:python3?|py)(?:\.exe)?\s+(?:-[\w-]+\s+)*-(?:c|m)\b/i
  for (const d of dirs) {
    const text = read('builtin', 'domains', d.name, 'SKILL.md')
    assert.ok(!forbidden.test(text), `${d.name} 技能不应出现 python -c / python -m 探测`)
  }

  const office = read('builtin', 'domains', 'office', 'SKILL.md')
  assert.ok(office.includes('Get-Command python, py, node, pip, pandoc, soffice, ffmpeg, 7z'), 'office 保留非内置覆盖二进制的 Get-Command 探测')
  assert.ok(office.includes('office_docx_style_audit') && office.includes('office_sheet_summary'), 'office 内置专属工具审查/汇总')
  assert.ok(office.includes('office_word_create') && office.includes('office_excel_create') && office.includes('office_ppt_create') && office.includes('office_convert'), '合并后的 office 技能含全套共享 Office 文件工具与转换说明')
  assert.ok(office.includes('内置专属与共享工具直接出成品，不做 Python/pip 探测') && office.includes('不在生成 `.docx`/`.xlsx` 前要求先装 `python-docx`'), '内置 Office 工具直接出成品，禁止要求先探测 python-docx')
  assert.ok(office.includes('自动化任务下同样只用 `Get-Command` / `pip show` 探测'), 'office 应说明自动化下只用 Get-Command / pip show')
  const probeBlocks = office.split('\n').filter((l) => l.startsWith('```powershell') || l.includes('Get-Command python, py, node'))
  assert.ok(probeBlocks.length === 1, 'office SKILL 全文只保留一处统一环境探测命令，不再多处重复矛盾')

  const shared = buildSubFixed(resolveDomain('office'))
  assert.ok(shared.includes('Get-Command python, py, node, pip, pandoc, soffice, ffmpeg, 7z -ErrorAction SilentlyContinue'), '共享规则应统一用 Get-Command 探测')
  assert.ok(shared.includes('pip show python-docx openpyxl python-pptx matplotlib pandas'), '共享规则应统一用 pip show 探测')
  assert.ok(shared.includes('自动化任务下同样只用这两种方式探测'), '共享规则应说明自动化下同样只用这两种探测方式')
})

test('合并后的子助手提示统一包含文档硬规则', () => {
  for (const d of listDomains()) {
    const fixed = buildSubFixed(resolveDomain(d.id))
    for (const kw of ['A4', '简体中文', '宋体', '仿宋', '黑体', '异形字', '艺术字', '繁体', '可修改源文件', '.docx', '只交 PDF 不算完成']) {
      assert.ok(fixed.includes(kw), `${d.name} 子助手合并提示应包含文档硬规则：${kw}`)
    }
  }
})

test('README 与写作技能 AI 腔禁词口径一致', () => {
  const readme = read('README.md')
  const skill = read('builtin', 'domains', 'office', 'SKILL.md')
  const phrases = ['随着……的发展', '在当今……时代', '在这个快节奏的时代', '综上所述', '总而言之', '由此可见', '值得注意的是', '让我们一起……']
  const vague = ['赋能', '抓手', '闭环', '生态', '打造', '助力', '全方位', '多维度', '深度融合', '持续发力', '注入新动能']
  for (const p of [...phrases, ...vague]) {
    assert.ok(readme.includes(p), `README 应列出禁词：${p}`)
    assert.ok(skill.includes(p), `写作技能应列出禁词：${p}`)
  }
  for (const [name, text] of [['README', readme], ['写作技能', skill]]) {
    assert.ok(text.includes('不是……而是……'), `${name} 应说明「不是……而是……」口径`)
    assert.ok(text.includes('偶发单次可用'), `${name} 应说明「不是……而是……」偶发单次可用`)
    assert.ok(text.includes('连续') && text.includes('模板化'), `${name} 应只禁连续/模板化套用`)
  }
  assert.ok(!/禁用[^。\n]*「不是…而是…」/.test(readme), 'README 不得再把「不是…而是…」列为绝对禁用')
  assert.ok(!skill.includes('「不是……而是……」纠偏式\n'), '写作技能不应无条件推荐「不是……而是……」句式')
})

test('TY_DATA_DIR 说明与桌面壳实际默认一致', () => {
  const readme = read('README.md')
  const row = readme.split('\n').find((l) => l.startsWith('| `TY_DATA_DIR` |'))
  assert.ok(row, 'README 环境变量表应有 TY_DATA_DIR')
  assert.ok(row.includes('桌面端与网页版默认共用工程 `data\\`'), 'README 应写清桌面端与网页版默认共用 data\\')
  assert.ok(row.includes('userData\\data') && row.includes('迁移源'), 'README 应写清旧 userData\\data 仅作迁移源')
  assert.ok(!row.includes('桌面端默认 Electron userData'), 'README 不应再写桌面端默认 userData\\data')

  const main = read('shell', 'main.mjs')
  assert.ok(main.includes("process.env.TY_DATA_DIR || path.join(APP_ROOT, 'data')"), '桌面壳默认数据目录应为工程 data\\')
  assert.ok(main.includes("path.join(app.getPath('userData'), 'data')"), '桌面壳应保留旧 userData\\data 作为迁移源')
})

test('audit-v3 不再读取工程运行态 config.json', () => {
  const auditV3 = read('test', 'audit-v3.test.mjs')
  assert.ok(!auditV3.includes("read('data', 'config.json')"), 'audit-v3 不应再读工程 data/config.json')
  assert.ok(!/['"]data['"]\s*,\s*['"]config/.test(auditV3), 'audit-v3 不应直接拼工程 data 配置路径')
  assert.ok(auditV3.includes('normalizeConfig({})'), 'audit-v3 应断言 default/normalizeConfig 的工程规则为空')
  assert.ok(auditV3.includes('loadConfig()'), 'audit-v3 应从临时数据目录读回规则验证')
  assert.ok(auditV3.includes("process.env.TY_DATA_DIR = dataDir"), 'audit-v3 应使用临时数据目录')
})

test('README 接口与目录树口径同步', () => {
  const readme = read('README.md')
  assert.ok(readme.includes('/api/health` 只返回启动探测所需的最小字段'), 'README 应写 health 只返回启动探测最小字段')
  assert.ok(readme.includes('/api/status'), 'README 应补鉴权状态接口')
  assert.ok(!readme.includes('`/api/health` 只返回 `dataDirHash`'), 'README 不应再写 health 只返回 dataDirHash')
  assert.ok(readme.includes('`GET /api/health`（启动探测最小字段）'), 'README 接口章节 health 口径应同步')
  for (const p of ['GET/POST /api/automations', 'PUT/DELETE /api/automations/:id', 'POST /api/secrets/export', 'POST /api/secrets/import', 'POST /api/shutdown', 'x-shutdown-token']) {
    assert.ok(readme.includes(p), `README 接口章节应包含 ${p}`)
  }
  assert.ok(!readme.includes('只带文件工具'), 'README 架构图不应写子领域只带文件工具')
  assert.ok(readme.includes('文件、终端、电脑操控、联网、tool_manager'), 'README 架构图应写实际工具范围')
  assert.equal(readme.split('\n').filter((l) => l.includes('custom-tools.mjs')).length, 1, 'README 目录树不应重复 custom-tools.mjs')
  assert.ok(readme.includes('env.mjs kill.mjs text-decode.mjs'), 'README 目录树应补 env.mjs / kill.mjs / text-decode.mjs')
  assert.ok(readme.includes('以 test\\*.test.mjs 为准'), 'README 测试清单应以 test\\*.test.mjs 为准')
})

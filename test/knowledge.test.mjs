import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'ty-kb-test-'))
const dataDir = join(tmp, 'data')
const wsDir = join(tmp, 'ws')
const kbDir = join(tmp, 'knowledge')
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
mkdirSync(join(kbDir, '专题'), { recursive: true })
mkdirSync(join(kbDir, 'node_modules', 'x'), { recursive: true })

process.env.TY_DATA_DIR = dataDir
process.env.TY_WORKSPACE_DIR = wsDir
process.env.TY_SECRETS_MEMORY_ONLY = '1'
process.env.TY_OPEN_BROWSER = '0'
delete process.env.TY_SESSION_TOKEN

const 白术Card = [
  '# 白术药卡',
  '',
  '白术：苦、甘，温。归脾、胃经。',
  '功效：健脾益气，燥湿利水，止汗，安胎。',
  '用法注意：气滞胀闷者不宜纯补，邪实而正气未虚者慎用。',
].join('\n')
writeFileSync(join(kbDir, '药-白术.md'), 白术Card, 'utf8')
writeFileSync(join(kbDir, '药-茯苓.md'), '# 茯苓药卡\n\n茯苓：甘、淡，平。利水渗湿，健脾，宁心。阴虚而无湿热、虚寒精滑者忌服。\n', 'utf8')
writeFileSync(join(kbDir, '专题', '禁忌汇总.txt'), '配伍禁忌速查：十八反、十九畏清单见本文件。\n', 'utf8')
// 桂(B9 F0) 枝(D6 A6)：GBK 编码字节，测试无 BOM 中文 GBK 自动回退解码
writeFileSync(join(kbDir, 'gbk-桂枝.txt'), Buffer.from([0xB9, 0xF0, 0xD6, 0xA6, 0x20, 0x3A, 0x20, 0xB7, 0xA2, 0xBA, 0xB9]))
writeFileSync(join(kbDir, 'secrets.json'), '{"apiKey":"sk-secret-must-never-appear-998877"}', 'utf8')
writeFileSync(join(kbDir, 'node_modules', 'x', 'readme.md'), '白术 依赖目录噪声不应被搜到\n', 'utf8')
writeFileSync(join(tmp, 'outside.txt'), '外部机密无关文件\n', 'utf8')

const { loadConfig, saveConfig, normalizeConfig, knowledgeDirOf, checkKnowledgeDir, DEFAULT_CONFIG } = await import('../runtime/config.mjs')
const { searchKnowledge, formatKnowledgeHits, knowledgeTool, countKnowledgeFiles, knowledgeRuleBlock } = await import('../runtime/knowledge.mjs')
const { createFileTools } = await import('../runtime/tools.mjs')
const { buildMasterSystemParts, buildSubSnapshot } = await import('../runtime/prompt.mjs')
const { rawFetch } = await import('../test-lib/http-helpers.mjs')

after(() => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

test('知识库配置：默认空、去引号规范化、局部更新保留、路径校验', () => {
  assert.equal(DEFAULT_CONFIG.knowledgeDir, '')
  const base = normalizeConfig({ knowledgeDir: `  "${kbDir}"  ` }, { ...DEFAULT_CONFIG })
  assert.equal(base.knowledgeDir, resolve(kbDir))
  assert.equal(knowledgeDirOf(base), resolve(kbDir))
  const kept = normalizeConfig({ engineeringRules: '新规则' }, base)
  assert.equal(kept.knowledgeDir, resolve(kbDir), '局部更新其它字段时保留已配置的知识库')
  const cleared = normalizeConfig({ knowledgeDir: '' }, base)
  assert.equal(knowledgeDirOf(cleared), '', '显式传空字符串清空停用知识库')

  assert.equal(checkKnowledgeDir('').ok, true)
  assert.equal(checkKnowledgeDir('   ').ok, true)
  assert.equal(checkKnowledgeDir(kbDir).ok, true)
  const missing = checkKnowledgeDir(join(tmp, 'no-such-kb-dir'))
  assert.equal(missing.ok, false)
  assert.match(missing.error, /不存在/)
  assert.equal(checkKnowledgeDir(join(ROOT, 'builtin')).ok, false, '拒绝把知识库指到程序目录内')
})

test('知识库检索：中文关键词抽取、正文片段带行号、GBK 解码、排除密钥与依赖目录', () => {
  const res = searchKnowledge(kbDir, '白术有什么功效和用法注意？')
  assert.ok(res.exists)
  assert.ok(res.terms.includes('白术'), '抽取药名主词，实际词：' + res.terms.join(','))
  assert.ok(res.hits.some((h) => h.rel === '药-白术.md'), '命中白术药卡')
  const fuling = searchKnowledge(kbDir, '茯苓禁忌是什么')
  assert.equal(fuling.hits[0].rel, '药-茯苓.md', '茯苓问题首条命中茯苓药卡')
  const formatted = formatKnowledgeHits(fuling)
  assert.match(formatted, /### 资料 1：药-茯苓\.md/)
  assert.match(formatted, /L\d+：/)
  assert.ok(!formatted.includes('sk-secret'), '不泄露 secrets.json 内容')

  const gbk = searchKnowledge(kbDir, '桂枝')
  assert.ok(gbk.hits.some((h) => h.rel === 'gbk-桂枝.txt'), 'GBK 编码 txt 可被正确检索')
  const nm = searchKnowledge(kbDir, '依赖目录噪声')
  assert.ok(!nm.hits.some((h) => h.rel.includes('node_modules')), '跳过 node_modules')

  const none = searchKnowledge(kbDir, '量子引力波超导碰撞机xyz')
  assert.equal(none.hits.length, 0)
  assert.match(formatKnowledgeHits(none), /未在知识库中检索到/)
  assert.match(formatKnowledgeHits(searchKnowledge(join(tmp, 'missing-kb'), '白术')), /知识库目录不存在/)

  const cnt = countKnowledgeFiles(kbDir)
  assert.equal(cnt.exists, true)
  assert.equal(cnt.files, 4, '只统计可检索文本文件，不含 secrets.json 与 node_modules')

  // 检索不改变知识库内文件
  assert.equal(readFileSync(join(kbDir, '药-白术.md'), 'utf8'), 白术Card)
})

test('knowledge_search 工具与快照注入：搜索/读全文/防越界/主助手术快照', async () => {
  const plainTools = createFileTools(wsDir, {})
  assert.ok(!plainTools.names.includes('knowledge_search'), '未配置知识库时不挂载 knowledge_search')
  const noKbOut = await knowledgeTool({ knowledgeDir: '' }).run({ query: '白术' })
  assert.match(noKbOut, /未在设置中配置知识库目录/)

  const kbTools = createFileTools(wsDir, { knowledgeDir: kbDir, toolOwner: { key: 'master', label: '主助手' } })
  assert.ok(kbTools.names.includes('knowledge_search'), '配置知识库后通用工具集包含 knowledge_search')
  assert.ok(kbTools.openai.some((t) => t.function && t.function.name === 'knowledge_search'))

  const searched = String(await kbTools.call('knowledge_search', { query: '白术 功效' }))
  assert.match(searched, /药-白术\.md/)
  assert.match(searched, /燥湿利水/)

  const full = String(await kbTools.call('knowledge_search', { file: '药-白术.md' }))
  assert.ok(full.includes(白术Card), 'file 参数返回知识库内文件完整原文')

  const traversal = String(await kbTools.call('knowledge_search', { file: '../outside.txt' }))
  assert.match(traversal, /路径不合法|文件不存在/, '拒绝用 ../ 读取知识库根目录外文件')
  assert.ok(!traversal.includes('外部机密无关文件'))

  const toolOnly = knowledgeTool({ knowledgeDir: kbDir })
  assert.equal(toolOnly.schema.function.name, 'knowledge_search')
  assert.equal(typeof toolOnly.run, 'function')

  const rule = knowledgeRuleBlock(kbDir, formatKnowledgeHits(searchKnowledge(kbDir, '白术')))
  const master = buildMasterSystemParts({ workspaceDir: wsDir, session: null, knowledgeRuleText: rule })
  assert.match(master.snapshot, /【知识库优先规则】/)
  assert.match(master.snapshot, /【本轮知识库自动预检索结果】/)
  assert.match(master.snapshot, /knowledge_search/)
  assert.ok(!buildMasterSystemParts({ workspaceDir: wsDir, session: null }).snapshot.includes('【知识库优先规则】'), '无知识库时快照不带知识库规则')

  const sub = buildSubSnapshot({ title: 't', task: '查白术', workspaceDir: wsDir, knowledgeRuleText: rule })
  assert.match(sub, /【知识库优先规则】/)
  assert.ok(sub.indexOf('【知识库优先规则】') < sub.indexOf('【任务单正文】'), '知识库规则放在任务单正文之前')

  const loopSrc = readFileSync(join(ROOT, 'runtime', 'agent-loop.mjs'), 'utf8')
  const subSrc = readFileSync(join(ROOT, 'runtime', 'subagent.mjs'), 'utf8')
  const expertSrc = readFileSync(join(ROOT, 'runtime', 'expert-chat.mjs'), 'utf8')
  assert.ok(loopSrc.includes('knowledgeDir: kbDir') && loopSrc.includes('knowledgeRuleText: kbRuleText'))
  assert.ok(subSrc.includes('knowledgeDir,\n') && subSrc.includes('knowledgeRuleText: kbRuleText'))
  assert.ok(expertSrc.includes('knowledgeDir: knowledgeDirOf(cfg)'))

  // 知识库文件未被改动，工作区无知识库副本写入
  assert.deepEqual(readdirSync(wsDir).filter((n) => n.endsWith('.md')), [])
})

test('端到端链路：/api/config 校验知识库，模型首包带预检索与常驻工具，调 knowledge_search 读原文后作答', async (t) => {
  await t.test('saveConfig 原配置恢复前先确认无残留配置', () => {
    saveConfig({ ...loadConfig(), knowledgeDir: '', workspaceDir: wsDir })
  })

  const llmBodies = []
  const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
  const sseEnd = (res) => { res.write('data: [DONE]\n\n'); res.end() }
  const fakeLlm = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'fake-kb' }] }))
      return
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      llmBodies.push(body)
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const toolMsg = msgs.filter((m) => m && m.role === 'tool').pop()
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (!toolMsg) {
        sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'kb_call_1', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ file: '药-白术.md' }) } }] } }] })
        sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        sse(res, { choices: [{ delta: { content: `根据知识库《药-白术.md》：${String(toolMsg.content).includes('燥湿利水') ? '健脾益气，燥湿利水。' : '（工具未返回原文）'}` }, finish_reason: 'stop' }] })
      }
      sseEnd(res)
    })
  })
  await new Promise((r) => fakeLlm.listen(0, '127.0.0.1', r))
  const llmPort = fakeLlm.address().port

  const { createApp } = await import('../server.mjs')
  const app = createApp()
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${app.server.address().port}`
  const headers = { authorization: `Bearer ${app.token}` }
  const api = async (pathname, method = 'GET', body) => {
    const h = { ...headers }
    if (body !== undefined) h['content-type'] = 'application/json'
    const res = await rawFetch(base + pathname, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined })
    const text = await res.text()
    try { return { status: res.status, data: JSON.parse(text) } } catch { return { status: res.status, data: text } }
  }

  try {
    const putCfg = await api('/api/config', 'PUT', {
      workspaceDir: wsDir,
      knowledgeDir: '',
      llm: {
        active: 'fake',
        providers: {
          fake: { name: '假模型', protocol: 'openai', baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: 'fake-kb', models: [{ id: 'fake-kb', contextWindow: 100000, maxTokens: 8000 }], apiKeyEnv: '' },
        },
      },
    })
    assert.equal(putCfg.status, 200, JSON.stringify(putCfg.data))

    const bad = await api('/api/config', 'PUT', { knowledgeDir: join(tmp, 'definitely-missing-kb') })
    assert.equal(bad.status, 400, '保存不存在的知识库路径必须返回 400')
    assert.match(String(bad.data.error || ''), /知识库目录/)

    const ok = await api('/api/config', 'PUT', { knowledgeDir: kbDir })
    assert.equal(ok.status, 200, JSON.stringify(ok.data))
    assert.equal(ok.data.knowledgeDir, kbDir)

    const st = await api('/api/knowledge/status')
    assert.equal(st.status, 200)
    assert.equal(st.data.exists, true)
    assert.equal(st.data.files, 4)
    assert.equal(st.data.dir, kbDir)

    const s = await api('/api/sessions', 'POST', { title: '知识库测试会话' })
    assert.equal(s.status, 200)
    const chatRes = await rawFetch(`${base}/api/sessions/${s.data.id}/chat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '白术的功效是什么？' }),
    })
    assert.equal(chatRes.status, 200)
    const sseText = await chatRes.text()

    assert.equal(llmBodies.length, 2, '应完成「首包 → knowledge_search 工具调用 → 次包带工具结果」两轮模型请求，实际次数 ' + llmBodies.length)
    const firstBody = llmBodies[0]
    assert.ok(Array.isArray(firstBody.tools) && firstBody.tools.some((t) => t.function && t.function.name === 'knowledge_search'), '知识库启用时模型首包工具表常驻 knowledge_search')
    const msgText = firstBody.messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')).join('\n')
    assert.ok(msgText.includes('【知识库优先规则】'), '运行时快照含知识库优先规则')
    assert.ok(msgText.includes('【本轮知识库自动预检索结果】') && msgText.includes('药-白术.md'), '运行时快照已预注入白术药卡检索命中结果')

    const toolMsg = llmBodies[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'kb_call_1')
    assert.ok(toolMsg && String(toolMsg.content).includes('燥湿利水'), '工具结果完整回传给模型')
    assert.ok(sseText.includes('健脾益气，燥湿利水'), '模型最终回答基于知识库原文生成')

    // 清空知识库后状态与工具立即回落
    const clearRes = await api('/api/config', 'PUT', { knowledgeDir: '' })
    assert.equal(clearRes.status, 200)
    assert.equal(clearRes.data.knowledgeDir, '')
    const stAfter = await api('/api/knowledge/status')
    assert.equal(stAfter.data.files, 0)
  } finally {
    await app.close().catch(() => {})
    await new Promise((r) => fakeLlm.close(r))
  }
})

test('前端设置弹窗：知识库输入框、浏览双模式与保存字段齐全', () => {
  const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8')
  const appJs = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8')
  for (const id of ['cfgKnowledgeDir', 'browseKnowledgeDirBtn', 'clearKnowledgeDirBtn', 'knowledgeStatusTip', 'kbBrowseTitle', 'kbBrowseFootTip']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 包含 #${id}`)
  }
  assert.ok(html.includes('<legend>知识库（选填）</legend>'))
  assert.ok(appJs.includes("knowledgeDir: val('cfgKnowledgeDir')"), 'saveSettings 提交 knowledgeDir')
  assert.ok(appJs.includes("$('cfgKnowledgeDir').value = c.knowledgeDir || ''"), 'fillSettings 回填 knowledgeDir')
  assert.ok(appJs.includes("openKbBrowser('knowledge')") && appJs.includes("openKbBrowser('workspace')"), '工作区与知识库共用目录浏览弹窗且各自传入模式')
})

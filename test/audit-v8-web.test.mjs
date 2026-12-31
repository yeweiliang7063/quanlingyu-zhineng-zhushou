import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const appPath = join(root, 'web', 'app.js')
const appSource = readFileSync(appPath, 'utf8')
const htmlSource = readFileSync(join(root, 'web', 'index.html'), 'utf8')
const cssSource = readFileSync(join(root, 'web', 'style.css'), 'utf8')

function makeFakeDocument() {
  const byId = new Map()
  const doc = { activeElement: null, hidden: false }

  const makeEl = (tag = 'div', id = '') => {
    const classes = new Set()
    const attrs = new Map()
    const listeners = new Map()
    const el = {
      tagName: String(tag).toUpperCase(), id, value: '', textContent: '', innerHTML: '', title: '', type: '', placeholder: '',
      disabled: false, open: false, checked: false, scrollTop: 0, scrollHeight: 0, clientHeight: 0, files: null,
      style: { setProperty() {}, height: '' }, dataset: {}, children: [], parentNode: null, tabIndex: -1,
      onclick: null, onchange: null, oninput: null, onkeydown: null,
      classList: {
        add(...names) { for (const n of names) if (n) classes.add(n) },
        remove(...names) { for (const n of names) classes.delete(n) },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force)
          if (on) classes.add(name)
          else classes.delete(name)
          return on
        },
        contains(name) { return classes.has(name) },
      },
      get className() { return [...classes].join(' ') },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c) },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') el.id = String(v) },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
      hasAttribute(k) { return attrs.has(k) },
      appendChild(child) {
        if (!child) return child
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = el
        el.children.push(child)
        return child
      },
      append(...nodes) { for (const n of nodes) if (n) el.appendChild(n) },
      removeChild(child) { el.children = el.children.filter((c) => c !== child); child.parentNode = null },
      remove() { if (el.parentNode) el.parentNode.removeChild(el) },
      replaceWith(node) {
        if (!el.parentNode) return
        const p = el.parentNode
        const i = p.children.indexOf(el)
        if (i >= 0) { node.parentNode = p; p.children[i] = node }
        el.parentNode = null
      },
      querySelector() { return null },
      querySelectorAll() { return [] },
      getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 } },
      focus() { doc.activeElement = el },
      blur() { if (doc.activeElement === el) doc.activeElement = null },
      contains(other) { return other === el || el.children.some((c) => c.contains && c.contains(other)) },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn) },
      removeEventListener(type, fn) { const list = listeners.get(type) || []; listeners.set(type, list.filter((x) => x !== fn)) },
      dispatch(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ target: el, preventDefault() {}, ...event }) },
      click() { if (typeof el.onclick === 'function') el.onclick({ target: el, preventDefault() {}, stopPropagation() {} }) },
      closest() { return null },
    }
    Object.defineProperty(el, 'previousElementSibling', {
      get() {
        if (!el.parentNode) return null
        const i = el.parentNode.children.indexOf(el)
        return i > 0 ? el.parentNode.children[i - 1] : null
      },
    })
    return el
  }

  doc.createElement = (tag) => makeEl(tag)
  doc.createElementNS = (_ns, tag) => makeEl(tag)
  doc.createTextNode = (text) => { const n = makeEl('#text'); n.textContent = String(text); return n }
  doc.getElementById = (id) => {
    if (!byId.has(id)) byId.set(id, makeEl('div', id))
    return byId.get(id)
  }
  doc.querySelector = () => null
  doc.querySelectorAll = () => []
  doc.documentElement = makeEl('html')
  doc.body = makeEl('body')
  doc.contains = (node) => {
    if (!node) return false
    if (node === doc.body || node === doc.documentElement) return true
    for (const el of byId.values()) if (el === node || el.contains(node)) return true
    return false
  }
  return { doc, byId }
}

function makeApp() {
  const { doc, byId } = makeFakeDocument()
  let timerId = 0
  const cleared = []
  const copied = []
  const context = vm.createContext({
    document: doc,
    window: { tyDesktop: null, addEventListener() {} },
    navigator: { clipboard: { async writeText(text) { copied.push(String(text)) } } },
    renderMarkdown: (text) => `<div class="rendered">${String(text || '')}</div>`,
    console,
    localStorage: {
      store: new Map(),
      getItem(key) { return this.store.has(key) ? this.store.get(key) : null },
      setItem(key, value) { this.store.set(key, String(value)) },
    },
    URL: { createObjectURL: () => 'blob:unit-test', revokeObjectURL() {} },
    fetch: async () => { throw new Error('fetch should be stubbed by the test') },
    setTimeout: () => ++timerId,
    clearTimeout: () => {},
    setInterval: () => ++timerId,
    clearInterval: (id) => { cleared.push(id) },
    requestAnimationFrame: (cb) => { cb(); return 0 },
    cancelAnimationFrame: () => {},
    TextDecoder, TextEncoder, AbortController, Blob,
    confirm: () => true,
  })
  const stripped = appSource.replace(/^import .*$/m, '').replace(/\nboot\(\)\s*$/, '\n')
  const exposure = `
globalThis.__webTest = {
  state,
  getOpenSeq: () => openSeq,
  getSettingsDirty: () => settingsDirty,
  setSettingsDirty: (v) => { settingsDirty = v },
  getPermReq: () => permReq,
  getPermQueueLength: () => permQueue.length,
  isBadResult, cacheHitPercent, modelDeletePlan, shouldCaptureFilePaste, shouldResumeLivePoll,
  normalizeQuestions, pendingAskData, pendingPermissionData, rememberPendingAsk, rememberPendingPermission,
  forgetPendingAsk, forgetPendingPermission, clearLivePending, pendingAsksForRestore,
  pendingPermissionsForRestore, reconcilePendingFromServer, pendingVersion,
  newLive, disposeLive, saveComposerDraft, showComposerDraft, nextNewDraftKey, restoreLiveTurn,
  showPermissionRequest, closePermModal, dropPendingPermissions, fillSettings, refreshHealth, openSession,
  refreshSessions, bindActivation, closeAskCards, sendMessage, handleSse, sessionUiSignature, renderAskCard, buildAskCard,
  renderAssistantIdentity, assistantDisplayName, renderSubDock, renderMainPlan, toggleMainPlan, subDock, syncSessionTitle,
  returnToMain, selectBranch, resetBranchView, branchView, loadSubDockFromSession, toggleSubDock,
  deleteSubTaskUI, renderBranchView,
  newSession, toggleSessionSelectMode, toggleSessionSelection, deleteSelectedSessionsUI, renderSessionList, sessionSourceBadge, stopSession,
  renderExpertsGrid, renderStored, renderSubModels, PRIMARY_DOMAIN_IDS,
  updateSessionUsage, sessionTotals, formatPerfTokens, renderStoredAsk, formatPerfSegments, contextUsageText, rememberTurnStats,
  renderToolsModal, deleteBugRecordUI, clearBugRecordsUI, bugFixPrompt, startBugFixUI,
  addMd, copyPlainText, formatStepMs, formatDuration,
}
`
  vm.runInContext(stripped + exposure, context, { filename: 'web/app.js' })
  return { app: context.__webTest, ctx: context, doc, byId, cleared, copied }
}

test('领域专家弹窗与首页副标题固定按 9 个一级领域口径，不受旧目录混入的扁平域干扰', () => {
  const { app, ctx } = makeApp()
  const legacy = [{ id: 'general', name: '通用办公' }, { id: 'writing', name: '文案写作' }, { id: 'govdoc', name: '公文写作' }]
  app.state.domains = [
    ...app.PRIMARY_DOMAIN_IDS.map((id) => ({ id, name: `一级-${id}`, subFields: [], tools: [] })),
    ...legacy,
  ]
  assert.equal(app.PRIMARY_DOMAIN_IDS.length, 9)
  const grid = ctx.document.getElementById('expertsGrid')
  app.renderExpertsGrid()
  assert.equal(grid.children.length, 9, '专家弹窗只渲染 9 张一级大类卡片')
  const titles = grid.children.map((c) => c.children[0].children[0].textContent)
  assert.equal(JSON.stringify(titles), JSON.stringify(app.PRIMARY_DOMAIN_IDS.map((id) => `一级-${id}`)))

  app.renderExpertsGrid()
  assert.equal(grid.children.length, 9, '重复渲染不叠加卡片')
  app.renderSubModels({ subModels: {}, resolved: {}, llm: { providers: {} } })
  assert.equal(ctx.document.getElementById('subModelList').children.length, 9, '设置页子助手模型列表也只列 9 个一级大类')
  app.state.current = null
  app.renderStored()
  const texts = []
  const walk = (n) => { if (n.textContent) texts.push(n.textContent); for (const c of n.children || []) walk(c) }
  for (const c of ctx.document.getElementById('messages').children) walk(c)
  assert.ok(texts.some((t) => t.includes('9 个一级领域专家子助手')), `首页第三行应为 9 个一级领域，实际：${texts.join(' | ')}`)
  assert.ok(!texts.some((t) => t.includes('12 个一级领域')), '不得按扁平域总数显示一级领域数')
  assert.match(cssSource, /\.main-plan-result summary \{[^}]*white-space:\s*nowrap;/)
})

test('本会话模型累计用量条：独立一行显示总用量/输入/输出/缓存命中/模型调用并支持开关与实时叠加', () => {
  const { app, ctx } = makeApp()
  const innerStart = htmlSource.indexOf('class="composer-inner"')
  const usageIdx = htmlSource.indexOf('id="sessionUsage"')
  assert.ok(usageIdx > innerStart && usageIdx < htmlSource.indexOf('id="inputBox"'), '用量条放在输入框卡片正上方独立一行，不挤 composer-bar 按钮')
  assert.equal(htmlSource.lastIndexOf('id="sessionUsage"'), usageIdx, 'sessionUsage 只保留一处挂载')

  const box = ctx.document.getElementById('sessionUsage')
  app.updateSessionUsage()
  assert.ok(!box.classList.contains('hidden'), '未对话时默认也可见，避免找不到入口')
  const pairText = () => box.children.filter((c) => c.className.includes('usage-item')).map((c) => c.children.map((x) => x.textContent).join(' '))
  assert.ok(pairText().includes('总用量 0 tok'), '初始总用量显示 0 tok')

  app.state.current = {
    messages: [
      { role: 'user', content: '一' },
      { role: 'assistant', content: '答一', stats: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 400, modelCalls: 2, steps: 3, durationMs: 4000 } },
      { role: 'assistant', content: '答二', stats: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 500, modelCalls: 1, steps: 1, durationMs: 1000 } },
    ],
  }
  app.updateSessionUsage()
  const pairs = pairText()
  assert.ok(pairs.includes(`总用量 ${app.formatPerfTokens(1800)} tok`), '总用量=输入1500+输出300=1800')
  assert.ok(pairs.includes(`输入 ${app.formatPerfTokens(1500)} tok`))
  assert.ok(pairs.includes(`输出 ${app.formatPerfTokens(300)} tok`))
  assert.ok(pairs.includes('缓存命中 60.0%'), '(400+500)/1500 = 60%')
  assert.ok(pairs.includes('模型调用 3 次'))
  assert.ok(box.title.includes('非缓存输入 600 tok'))

  app.updateSessionUsage({ inputTokens: 100, outputTokens: 20, modelCalls: 1, steps: 1, durationMs: 500 })
  assert.ok(pairText().includes(`总用量 ${app.formatPerfTokens(1920)} tok`), '运行中传入 liveStats 应叠加到累计值')

  app.state.config = { ...(app.state.config || {}), ui: { showUsage: false } }
  app.updateSessionUsage()
  assert.ok(box.classList.contains('hidden') && box.children.length === 0, '设置关闭显示模型性能用量时隐藏且清空')
})

test('本会话累计用量优先读会话级 usageTurns，不与助手消息 stats 重复计数', () => {
  const { app } = makeApp()
  app.state.current = {
    id: 's-usage-turns',
    usageTurns: [{ turnId: 't1', inputTokens: 100, outputTokens: 20, modelCalls: 1, steps: 1 }],
    messages: [{ role: 'assistant', turnId: 't1', content: '答', stats: { inputTokens: 100, outputTokens: 20, modelCalls: 1, steps: 1 } }],
  }
  const t1 = app.sessionTotals()
  assert.equal(t1.turns, 1)
  assert.equal(t1.totalTokens, 120, '同一轮只算一次，不因消息也带 stats 重复累加')
  app.state.current.extraStats = [{ turnId: 't2', inputTokens: 10, outputTokens: 5, modelCalls: 1 }]
  const t2 = app.sessionTotals()
  assert.equal(t2.turns, 2)
  assert.equal(t2.totalTokens, 135, '正在进行的轮次仍可叠加到会话累计')
})

const ask = (callId, question = '选哪个方案？') => ({
  callId,
  questions: [{ id: 'q1', header: '方案', question, options: [{ label: 'A', description: '方案 A' }, { label: 'B' }], multi_select: true }],
})
const permission = (requestId, extra = {}) => ({
  requestId, kind: 'computer', tool: 'computer', action: '点击按钮', target: '窗口', detail: '详情', workspaceDir: 'D:\\ws', ...extra,
})

test('isBadResult 只看固定错误前缀与状态，正常报告含“失败/故障”不误报', () => {
  const { app } = makeApp()
  for (const text of [
    '工具执行出错：boom', '工具参数不是合法 JSON（x）', '权限不足：路径在工作区外', '派单失败：x',
    '子任务未正常完成：x', '读取失败：x', '写入被拒绝：x', '查看被拒绝：x', '未知工具：x',
  ]) assert.equal(app.isBadResult(text), true, `应判定失败：${text}`)
  assert.equal(app.isBadResult('工具执行出错：x', false, 'done'), true, '错误前缀不能因 done 状态被吞掉')
  assert.equal(app.isBadResult('正常正文里的失败/故障复盘报告', false, 'done'), false)
  assert.equal(app.isBadResult('失败并不可怕，这是复盘结论', false, 'done'), false)
  assert.equal(app.isBadResult('正常报告', false, 'fail'), true)
  assert.equal(app.isBadResult('正常报告', true), true)
  assert.equal(app.isBadResult('报告：存在权限不足的风险', false, 'done'), false)
})

test('缓存命中率分母使用总输入 token，inputTokens=0 时用 cacheRead 兜底', () => {
  const { app } = makeApp()
  assert.equal(app.cacheHitPercent(1000, 400), 40)
  assert.equal(app.cacheHitPercent(0, 400), 100)
  assert.equal(app.cacheHitPercent(0, 0), null)
  assert.equal(app.cacheHitPercent(1000, 0), 0)
  assert.equal(app.cacheHitPercent(1000, 2000), 100)
})

test('模型删除只基于已保存 models 计算补丁，不被表单未保存模型污染', () => {
  const { app } = makeApp()
  const saved = { model: 'a', reasoningEffort: 'high', models: ['a', { id: 'b', contextWindow: 10 }, { id: 'c' }] }
  const p1 = app.modelDeletePlan(saved, 'a')
  assert.deepEqual(p1.models.map((m) => (typeof m === 'string' ? m : m.id)), ['b', 'c'])
  assert.equal(p1.model, 'b')
  assert.equal(p1.reasoningEffort, 'high')
  assert.equal(saved.models.length, 3, '不得修改已保存列表')
  const p2 = app.modelDeletePlan(saved, 'b')
  assert.deepEqual(p2.models.map((m) => (typeof m === 'string' ? m : m.id)), ['a', 'c'])
  assert.equal('model' in p2, false)
})

test('SSE 恢复判定：无 done 且会话 active 才恢复轮询，本地停止/插队不恢复', () => {
  const { app } = makeApp()
  assert.equal(app.shouldResumeLivePoll({ sawDone: false, aborted: false, active: true }), true)
  assert.equal(app.shouldResumeLivePoll({ sawDone: true, aborted: false, active: true }), false)
  assert.equal(app.shouldResumeLivePoll({ sawDone: false, aborted: true, active: true }), false)
  assert.equal(app.shouldResumeLivePoll({ sawDone: false, aborted: false, active: false }), false)
})

test('全局粘贴只在聊天输入区、无模态框、无 text/plain 时接管文件', () => {
  const { app } = makeApp()
  assert.equal(app.shouldCaptureFilePaste({ inComposer: true, modalOpen: false, files: [{}], text: '' }), true)
  assert.equal(app.shouldCaptureFilePaste({ inComposer: true, modalOpen: false, files: [{}], text: '普通文本' }), false, '有文本时让浏览器默认粘贴')
  assert.equal(app.shouldCaptureFilePaste({ inComposer: true, modalOpen: true, files: [{}], text: '' }), false, '设置/目录/权限等模态框打开时不接管')
  assert.equal(app.shouldCaptureFilePaste({ inComposer: false, modalOpen: false, files: [{}], text: '' }), false)
  assert.equal(app.shouldCaptureFilePaste({ inComposer: true, modalOpen: false, files: [], text: '' }), false)
})

test('待回答与待确认字段解析、按会话缓存、服务端优先且保留请求期间的新事件', () => {
  const { app } = makeApp()
  const sid = 's1'
  app.rememberPendingAsk(sid, ask('c1'))
  const base = app.pendingVersion(sid)
  app.rememberPendingAsk(sid, ask('c2', '第二个问题'))
  app.rememberPendingPermission(sid, permission('p0'))
  app.reconcilePendingFromServer({
    id: sid, active: true,
    liveTurn: { pendingAsks: [ask('c1'), ask('c3')], pendingPermissions: [permission('p1')] },
  }, base)
  assert.deepEqual(Array.from(app.pendingAsksForRestore(sid, null), (x) => x.callId), ['c1', 'c3', 'c2'])
  assert.equal(app.state.livePending.get(sid).asks.get('c2').questions[0].multiSelect, true)
  assert.deepEqual(Array.from(app.pendingPermissionsForRestore(sid, null), (x) => x.requestId), ['p1', 'p0'])
  assert.equal(app.state.livePending.get(sid).permissions.get('p1').workspaceDir, 'D:\\ws')

  const base2 = app.pendingVersion(sid)
  app.reconcilePendingFromServer({ id: sid, active: true, liveTurn: { pendingAsks: [ask('c3')], pendingPermissions: [] } }, base2)
  assert.deepEqual(Array.from(app.pendingAsksForRestore(sid, null), (x) => x.callId), ['c3'], '无并发事件时以服务端列表为准')
  assert.equal(app.pendingPermissionsForRestore(sid, null).length, 0)
  app.forgetPendingAsk(sid, 'c3')
  assert.equal(app.pendingAsksForRestore(sid, null).length, 0)
  app.reconcilePendingFromServer({ id: sid, active: false, liveTurn: null }, 0)
  assert.equal(app.state.livePending.get(sid).asks.size, 0)
  assert.equal(app.state.livePending.get(sid).permissions.size, 0)
})

test('restoreLiveTurn 用 liveTurn.pendingAsks/pendingPermissions 创建交互卡与权限弹窗并去重', () => {
  const { app, byId } = makeApp()
  app.state.current = { id: 's1', title: 'T', messages: [] }
  app.rememberPendingAsk('s1', ask('c1'))
  const s = {
    id: 's1', title: 'T', active: true,
    liveTurn: { pendingAsks: [ask('c1'), ask('c2')], pendingPermissions: [permission('p1')], tools: [], segments: [], audits: [] },
  }
  app.restoreLiveTurn(s)
  const live = app.state.restoredLive
  assert.ok(live && live.turn)
  assert.deepEqual([...live.askCards.keys()].sort(), ['c1', 'c2'])
  assert.equal(live.askCards.get('c1').dataset.callId, 'c1')
  assert.equal(live.askCards.get('c1').tagName, 'DETAILS')
  assert.equal(live.askBatch, 2)
  assert.equal(app.getPermReq().requestId, 'p1')
  assert.equal(byId.get('permTitle').textContent, '请求控制电脑')
  assert.match(byId.get('permText').textContent, /操作：点击按钮/)
  assert.match(byId.get('permText').textContent, /位置：窗口/)
  assert.equal(app.state.livePending.get('s1').permissions.get('p1').kind, 'computer')
  app.disposeLive(live)
})

test('权限弹窗按 requestId 去重排队，停止/失效可整体清理', () => {
  const { app, byId } = makeApp()
  app.state.current = { id: 's1', messages: [] }
  const p1 = permission('p1')
  const p2 = { requestId: 'p2', tool: 'read_file', action: '读取', target: 'x', detail: '' }
  app.showPermissionRequest(p1, 's1')
  app.showPermissionRequest(p1, 's1')
  app.showPermissionRequest(p2, 's1')
  app.showPermissionRequest(p2, 's1')
  assert.equal(app.getPermReq().requestId, 'p1')
  assert.equal(app.getPermQueueLength(), 1)
  assert.equal(byId.get('permTitle').textContent, '请求控制电脑')
  assert.equal(app.state.livePending.get('s1').permissions.size, 2)
  app.dropPendingPermissions('s1')
  assert.equal(app.getPermReq(), null)
  assert.equal(app.getPermQueueLength(), 0)
  assert.equal(app.state.livePending.get('s1').permissions.size, 0)
  assert.equal(byId.get('permMask').classList.contains('hidden'), true)
})

test('草稿与附件按会话隔离，新会话使用独立草稿键', () => {
  const { app, ctx, doc } = makeApp()
  const input = doc.getElementById('input')
  ctx.renderFilePreview = () => {}
  const fileA = { file: {}, name: 'a.txt', mime: 'text/plain', size: 1, previewUrl: 'blob:a', image: false }
  const fileB = { file: {}, name: 'b.txt', mime: 'text/plain', size: 1, previewUrl: 'blob:b', image: false }
  app.state.current = { id: 'A', messages: [] }
  app.state.currentDraftKey = 'session:A'
  input.value = 'A 的草稿'
  app.state.pendingFiles = [fileA]
  app.saveComposerDraft()
  app.state.current = { id: 'B', messages: [] }
  app.state.currentDraftKey = 'session:B'
  input.value = 'B 的草稿'
  app.state.pendingFiles = [fileB]
  app.saveComposerDraft()
  app.showComposerDraft('session:A')
  assert.equal(input.value, 'A 的草稿')
  assert.deepEqual(Array.from(app.state.pendingFiles, (f) => f.name), ['a.txt'])
  assert.notEqual(app.state.pendingFiles, app.state.drafts.get('session:A').files)
  app.showComposerDraft('session:B')
  assert.equal(input.value, 'B 的草稿')
  assert.deepEqual(Array.from(app.state.pendingFiles, (f) => f.name), ['b.txt'])
  const k1 = app.nextNewDraftKey()
  const k2 = app.nextNewDraftKey()
  assert.notEqual(k1, k2)
  assert.match(k1, /^new:\d+$/)
})

test('disposeLive 清理 work 计时器和新增 timers 集合且可重复调用', () => {
  const { app, cleared } = makeApp()
  const live = app.newLive()
  assert.equal(live.timers.size, 1)
  const workTimer = live.works[0].timer
  live.timers.add(999)
  app.disposeLive(live)
  assert.equal(live.disposed, true)
  assert.equal(live.timers.size, 0)
  assert.equal(live.works[0].timer, null)
  assert.ok(cleared.includes(workTimer))
  assert.ok(cleared.includes(999))
  const count = cleared.length
  app.disposeLive(live)
  assert.equal(cleared.length, count)
})

test('openSession 的 openSeq 丢弃先发后到的切换结果，只渲染最新会话', async () => {
  const { app, ctx } = makeApp()
  const pending = new Map()
  ctx.api = (path) => new Promise((resolve) => { pending.set(path.split('/').pop(), resolve) })
  let renders = 0
  const polls = []
  ctx.saveComposerDraft = () => {}
  ctx.showComposerDraft = () => {}
  ctx.stopLivePoll = () => {}
  ctx.renderStored = () => { renders += 1 }
  ctx.renderSessionList = () => {}
  ctx.syncBusy = () => {}
  ctx.startLivePoll = (sid) => { polls.push(sid) }
  ctx.dropPendingPermissions = () => {}
  const pa = ctx.openSession('a')
  const pb = ctx.openSession('b')
  pending.get('b')({ id: 'b', active: false, messages: [], title: 'B' })
  await pb
  pending.get('a')({ id: 'a', active: false, messages: [], title: 'A' })
  await pa
  assert.equal(app.state.current.id, 'b')
  assert.equal(renders, 1)
  assert.equal(app.getOpenSeq(), 2)
  assert.deepEqual(polls, [])
})

test('sendMessage 新建会话后被用户切走不会把消息发到错误会话，并清理空会话', async () => {
  const { app, ctx, doc } = makeApp()
  doc.getElementById('input').value = '这条要发到新会话'
  app.state.current = null
  app.state.currentDraftKey = 'new:1'
  const newS = { id: 'newS', active: false, title: '新会话', messages: [] }
  let listStartedResolve
  const listStarted = new Promise((resolve) => { listStartedResolve = resolve })
  let listResolve
  const deleted = []
  const chatCalls = []
  ctx.fetch = async (url) => { chatCalls.push(String(url)); throw new Error('不应发送') }
  ctx.api = (path, opts = {}) => {
    if (path === '/api/sessions' && opts && opts.method === 'POST') return Promise.resolve(newS)
    if (path === '/api/sessions') {
      return new Promise((resolve) => { listResolve = resolve; listStartedResolve() })
    }
    if (path === '/api/sessions/a') return Promise.resolve({ id: 'a', active: false, title: 'A', messages: [] })
    if (path === '/api/sessions/newS' && opts && opts.method === 'DELETE') {
      deleted.push('newS')
      return Promise.resolve({ ok: true })
    }
    return Promise.reject(new Error('unexpected api ' + path))
  }
  ctx.renderStored = () => {}
  ctx.renderSessionList = () => {}
  ctx.syncBusy = () => {}
  ctx.stopLivePoll = () => {}
  ctx.startLivePoll = () => {}
  ctx.dropPendingPermissions = () => {}
  const sending = ctx.sendMessage()
  await listStarted
  await ctx.openSession('a')
  listResolve({ sessions: [{ id: 'a', title: 'A' }] })
  await sending
  assert.equal(app.state.current.id, 'a')
  assert.deepEqual(chatCalls, [])
  assert.deepEqual(deleted, ['newS'])
  assert.equal(app.state.drafts.get('new:1').text, '这条要发到新会话')
})

test('refreshSessions 在切换代次变化后丢弃过期列表，不渲染旧侧栏', async () => {
  const { app, ctx } = makeApp()
  let resolveList
  ctx.api = (path) => {
    if (path === '/api/sessions') return new Promise((resolve) => { resolveList = resolve })
    return Promise.resolve({ id: 'b', active: false, title: 'B', messages: [] })
  }
  let renders = 0
  ctx.saveComposerDraft = () => {}
  ctx.showComposerDraft = () => {}
  ctx.stopLivePoll = () => {}
  ctx.renderStored = () => {}
  ctx.renderSessionList = () => { renders += 1 }
  ctx.syncBusy = () => {}
  ctx.dropPendingPermissions = () => {}
  const stale = ctx.refreshSessions()
  await ctx.openSession('b')
  const beforeStaleResolve = renders
  resolveList({ sessions: [{ id: 'old', title: '旧列表' }] })
  assert.equal(await stale, false)
  assert.equal(app.state.sessions.length, 0)
  assert.equal(renders, beforeStaleResolve)
})

test('fillSettings 在有未保存编辑时拒绝覆盖；refreshHealth 只请求 /api/status 并更新 domains/kbHint', async () => {
  const { app, ctx, byId } = makeApp()
  app.setSettingsDirty(true)
  const input = ctx.document.getElementById('cfgWorkspaceDir')
  input.value = '本地未保存路径'
  app.state.config = { workspaceDir: 'server-ws', resolved: { workspaceDir: 'server-ws', outputsDir: 'out', recordsDir: 'rec' } }
  assert.equal(ctx.fillSettings(), false)
  assert.equal(input.value, '本地未保存路径')

  app.state.config = null
  app.state.domains = []
  const paths = []
  ctx.api = async (path) => {
    paths.push(path)
    return { domains: [{ id: 'd1', name: '领域一' }], workspaceDir: 'D:\\ws-status' }
  }
  await ctx.refreshHealth()
  assert.deepEqual(paths, ['/api/status'])
  assert.equal(app.state.domains.length, 1)
  assert.match(ctx.document.getElementById('kbHint').textContent, /D:\\ws-status/)
  assert.match(ctx.document.getElementById('kbHint').title, /D:\\ws-status/)
  assert.equal(ctx.document.getElementById('subDockCount').textContent, '0')
})

test('SSE 提前 EOF 且会话 active 时保留运行状态并启动轮询；发送成功后才清空输入', async () => {
  const { app, ctx, doc } = makeApp()
  const input = doc.getElementById('input')
  input.value = '继续处理'
  app.state.current = { id: 's1', active: false, title: 'T', messages: [] }
  app.state.currentDraftKey = 'session:s1'
  app.saveComposerDraft()
  let sessionFetches = 0
  ctx.fetch = async () => {
    let reads = 0
    return {
      ok: true,
      body: {
        getReader() {
          return {
            async read() {
              reads += 1
              return reads === 1 ? { done: false, value: new TextEncoder().encode(': ping\n\n') } : { done: true }
            },
          }
        },
      },
    }
  }
  ctx.api = async (path) => {
    assert.equal(path, '/api/sessions/s1')
    sessionFetches += 1
    return {
      id: 's1', active: true, title: 'T', messages: [{ role: 'user', content: '继续处理' }],
      liveTurn: { text: '', pendingAsks: [], pendingPermissions: [], tools: [], segments: [], audits: [] },
    }
  }
  const polls = []
  ctx.renderStored = () => {}
  ctx.refreshSessions = async () => true
  ctx.syncBusy = () => {}
  ctx.startLivePoll = (sid) => { polls.push(sid) }
  await ctx.sendMessage()
  assert.equal(input.value, '')
  assert.equal(app.state.pendingFiles.length, 0)
  assert.equal(app.state.drafts.has('session:s1'), false)
  assert.equal(app.state.current.active, true)
  assert.equal(app.state.streams.size, 0)
  assert.equal(sessionFetches, 1)
  assert.deepEqual(polls, ['s1'])
  assert.match(doc.getElementById('toast').textContent, /连接中断，正在恢复现场/)
})

test('发送失败保留输入、附件草稿并可重试；新建空会话被拒绝时清理并保留草稿', async () => {
  {
    const { app, ctx, doc } = makeApp()
    const input = doc.getElementById('input')
    input.value = '保留这段'
    app.state.current = { id: 's1', active: false, title: 'T', messages: [] }
    app.state.currentDraftKey = 'session:s1'
    app.state.pendingFiles = [{ file: {}, name: 'a.txt', mime: 'text/plain', size: 2, previewUrl: 'blob:a', image: false }]
    app.saveComposerDraft()
    ctx.readFileAsDataUrl = async () => 'data:text/plain;base64,YS0='
    ctx.fetch = async () => ({ ok: false, status: 500, body: null, json: async () => ({ error: 'boom' }) })
    ctx.api = async () => ({ id: 's1', active: false, title: 'T', messages: [{ role: 'user', content: 'old' }] })
    ctx.renderStored = () => {}
    ctx.refreshSessions = async () => true
    ctx.syncBusy = () => {}
    ctx.startLivePoll = () => { throw new Error('失败不应启动轮询') }
    await ctx.sendMessage()
    assert.equal(input.value, '保留这段')
    assert.deepEqual(Array.from(app.state.pendingFiles, (f) => f.name), ['a.txt'])
    const draft = app.state.drafts.get('session:s1')
    assert.equal(draft.text, '保留这段')
    assert.deepEqual(Array.from(draft.files, (f) => f.name), ['a.txt'])
  }
  {
    const { app, ctx, doc } = makeApp()
    const input = doc.getElementById('input')
    input.value = '新任务'
    app.state.current = null
    app.state.currentDraftKey = 'new:0'
    app.saveComposerDraft()
    let deleted = ''
    ctx.fetch = async () => ({ ok: false, status: 400, body: null, json: async () => ({ error: '拒绝' }) })
    ctx.api = async (path, { method = 'GET' } = {}) => {
      if (path === '/api/sessions' && method === 'POST') return { id: 'c1', active: false, title: '新会话', messages: [] }
      if (path === '/api/sessions/c1' && method === 'GET') return { id: 'c1', active: false, messages: [] }
      if (path === '/api/sessions/c1' && method === 'DELETE') { deleted = path; return { ok: true } }
      throw new Error('unexpected api ' + method + ' ' + path)
    }
    ctx.renderStored = () => {}
    ctx.refreshSessions = async () => true
    ctx.syncBusy = () => {}
    ctx.startLivePoll = () => { throw new Error('拒绝不应启动轮询') }
    await ctx.sendMessage()
    assert.equal(deleted, '/api/sessions/c1')
    assert.equal(app.state.current, null)
    assert.equal(input.value, '新任务')
    assert.equal(app.state.drafts.has('session:c1'), false)
    const moved = app.state.drafts.get(app.state.currentDraftKey)
    assert.ok(moved)
    assert.equal(moved.text, '新任务')
  }
})

test('bindActivation 为 div 类节点补齐键盘 Enter/Space 并忽略子控件冒泡', () => {
  const { app } = makeApp()
  const node = {
    attrs: new Map(),
    listeners: {},
    tabIndex: -1,
    setAttribute(k, v) { this.attrs.set(k, String(v)) },
    hasAttribute(k) { return this.attrs.has(k) },
    addEventListener(type, fn) { this.listeners[type] = fn },
  }
  let calls = 0
  app.bindActivation(node, () => { calls += 1 })
  assert.equal(node.attrs.get('role'), 'button')
  assert.equal(node.tabIndex, 0)
  const enter = { key: 'Enter', target: node, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  node.listeners.keydown(enter)
  assert.equal(calls, 1)
  assert.equal(enter.defaultPrevented, true)
  const space = { key: ' ', target: node, preventDefault() {} }
  node.listeners.keydown(space)
  assert.equal(calls, 2)
  node.listeners.keydown({ key: 'Enter', target: {}, preventDefault() {} })
  assert.equal(calls, 2, '嵌套删除按钮等子控件不触发整行打开')
})

test('前端静态约束：旧健康接口与 LLM 鉴权字段不再发送，键盘/焦点/aria 接线齐全', () => {
  assert.ok(!appSource.includes('/api/health'), 'refreshHealth 必须只用 /api/status')
  assert.ok(appSource.includes("api('/api/status')"))
  assert.ok(!/getForm:\s*\(\)\s*=>\s*\([^\n]*apiKeyEnv/.test(appSource), '新提供商获取模型的请求体不再带 apiKeyEnv')
  assert.ok(!/getForm:\s*\(\)\s*=>\s*\{[^\n]*apiKeyEnv/.test(appSource), '现有提供商获取/测试连接的请求体不再带 apiKeyEnv')
  assert.ok(appSource.includes('disposeLive(prev.live)') && appSource.includes('if (prev.ctrl) prev.ctrl.abort()'))
  assert.ok(appSource.includes('if (!cur || cur.seq !== mySeq)') && appSource.includes('disposeLive(live)'))
  assert.ok(appSource.includes('if (mySeq !== openSeq || !state.current || state.current.id !== sid || state.streams.has(sid))'), '轮询返回后必须校验会话代次')
  assert.ok(appSource.includes('bindActivation(item, () => { if (state.sessionSelectMode) toggleSessionSelection(s.id); else openSession(s.id) })'))
  assert.ok(appSource.includes('bindActivation(summary, toggle)'))
  assert.ok(appSource.includes('bindActivation(row, () => loadKbDir(item.path))'))
  assert.ok(appSource.includes('closeAskCards(live, \'（已停止）\')'))
  assert.ok(appSource.includes('if (!$(\'settingsMask\').classList.contains(\'hidden\')) { closeSettings(); return }'))
  assert.ok(appSource.includes('if (!$(\'imgViewer\').classList.contains(\'hidden\')) { closeImageViewer(); return }'))
  assert.ok(appSource.includes('respondPermission(false, \'once\')'))
  assert.ok(cssSource.includes('.session-item:focus-within .s-del') && cssSource.includes('@media (hover: none), (pointer: coarse)'))
  assert.match(htmlSource, /<div id="toast"[^>]*role="status"[^>]*aria-live="polite"/)
  assert.match(htmlSource, /<div id="imgViewer"[^>]*tabindex="-1"/)
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(htmlSource), 'index.html 不应依赖内联脚本')
  assert.match(htmlSource, /<aside id="sidebar"[\s\S]*id="kbHint"[\s\S]*<\/aside>/, '工作区显示必须在左侧面板')
  const headerHtml = htmlSource.match(/<header id="chatHeader">[\s\S]*?<\/header>/)[0]
  assert.ok(!headerHtml.includes('kbHint'), '顶部栏不再显示工作区')
})

test('主会话名称固定为助手身份不随会话切换；顶部栏右侧只折叠显示本会话调用的子领域详情', () => {
  const { app, ctx, byId } = makeApp()
  const brandEl = ctx.document.getElementById('brandName')
  brandEl.textContent = '全领域智能助手'
  app.state.config = { assistantIdentity: '' }
  ctx.renderAssistantIdentity()
  assert.equal(brandEl.textContent, '全领域智能助手')
  assert.equal(byId.get('assistantHeaderName').textContent, '全领域智能助手')
  assert.equal(app.assistantDisplayName(), '全领域智能助手')

  app.state.config = { assistantIdentity: '小岐\n说话直接' }
  ctx.renderAssistantIdentity()
  assert.equal(brandEl.textContent, '全领域智能助手', '左侧品牌固定不变')
  assert.equal(byId.get('assistantHeaderName').textContent, '小岐')
  assert.equal(app.assistantDisplayName(), '小岐')
  assert.ok(!appSource.includes("$('brandName').textContent ="), '左侧品牌固定不随身份改写')
  assert.ok(!appSource.includes('document.title'), '窗口标题固定不随身份改写')
  assert.match(htmlSource, /<title>全领域智能助手<\/title>/)
  assert.ok(!appSource.includes('chatTitle'), '切换/新建会话不会改写顶部主会话名称')

  app.state.domains = [
    { id: 'code', name: '编程开发', brief: '代码编写与调试' },
    { id: 'legal', name: '法律合规', brief: '合同与法规审查' },
    { id: 'writing', name: '文案写作', brief: '新媒体文案' },
  ]
  const mkTask = (domain, domainName, title, status, createdAt) => ({
    taskId: domain + title, callId: '', domain, domainName, title, status, model: '', providerName: '',
    steps: 1, ms: 100, files: [], result: '', error: '', createdAt, tools: [],
  })
  app.subDock.tasks = [
    mkTask('code', '编程开发', '写脚本', 'done', 1),
    mkTask('code', '编程开发', '修脚本', 'running', 3),
    mkTask('legal', '法律合规', '查合同', 'done', 2),
  ]
  app.subDock.open = false
  ctx.document.getElementById('subDockBody').children = []
  ctx.renderSubDock()
  assert.equal(byId.get('subDockCount').textContent, '3', '每个并行子任务各计一个子领域，未调用的文案写作不计入')
  assert.ok(ctx.document.getElementById('subDock').classList.contains('hidden'))
  assert.ok(ctx.document.getElementById('subDockBody').classList.contains('hidden'))
  assert.equal(byId.get('subDockToggle').getAttribute('aria-expanded'), 'false')

  app.subDock.open = true
  ctx.document.getElementById('subDockBody').children = []
  ctx.renderSubDock()
  assert.ok(!ctx.document.getElementById('subDock').classList.contains('hidden'))
  assert.ok(!ctx.document.getElementById('subDockBody').classList.contains('hidden'))
  assert.equal(byId.get('subDockToggle').getAttribute('aria-expanded'), 'true')
  const list = ctx.document.getElementById('subDockBody').children.find((c) => c.className.includes('domain-name-list'))
  assert.equal(list.children.length, 3)
  const names = list.children.map((item) => item.children.find((n) => n.className === 'domain-item-name').textContent)
  assert.deepEqual(names, ['编程开发 · 写脚本', '编程开发 · 修脚本', '法律合规 · 查合同'], '同领域并行任务逐个列出并可分别进入分会话')
  assert.ok(!collectText(ctx.document.getElementById('subDockBody')).includes('代码编写与调试'), '子领域列表不再显示简介与任务卡片')

  // 新会话/未调用子领域时计数为 0，展开显示提示
  app.subDock.tasks = []
  app.subDock.open = true
  ctx.document.getElementById('subDockBody').children = []
  ctx.renderSubDock()
  assert.equal(byId.get('subDockCount').textContent, '0')
  assert.equal(ctx.document.getElementById('subDockBody').children[0].textContent, '本会话暂未调用子领域')

  assert.match(htmlSource, /id="brandName"[^>]*>全领域智能助手</)
  assert.match(htmlSource, /<header id="chatHeader">[\s\S]*id="assistantHeaderName"[^>]*>全领域智能助手[\s\S]*id="subDockToggle"[\s\S]*<\/header>/)
  assert.ok(htmlSource.includes('本会话子领域'))
  assert.ok(!htmlSource.includes('id="subDockAssistant"'), '助手身份不再重复显示在子领域面板内')
  assert.ok(!htmlSource.includes('id="chatTitle"'), '顶部栏不再显示会话标题')
  assert.match(htmlSource, /id="cfgAssistantIdentity"[^>]*placeholder="默认：全领域智能助手/)
  assert.ok(!htmlSource.includes('默认留空。例如：助手如何自称'))
})

const collectText = (node) => {
  if (!node) return ''
  let out = String(node.textContent || '')
  for (const c of node.children || []) out += '\n' + collectText(c)
  return out
}

test('左主会话右子会话：主界面显示主会话，点击右侧子领域才显示分会话', async () => {
  const { app, ctx } = makeApp()
  const doc = ctx.document
  const btn = doc.getElementById('sessionSwitcherBtn')
  const branchEl = doc.getElementById('branchView')
  const messages = doc.getElementById('messages')
  const composer = doc.getElementById('composer')
  app.state.config = { assistantIdentity: '全领域智能助手' }
  app.state.current = { id: 's1', title: '主会话标题' }
  const mkTask = (taskId, domain, domainName, title, task, status, createdAt) => ({
    taskId, callId: '', domain, domainName, title, task, status, model: 'fake-model', providerName: '',
    steps: 1, ms: 1200, files: ['out/result.txt'], result: '子领域初版结论', error: '', createdAt,
    tools: [{ id: 'x1', name: 'write_file', args: { path: 'out/result.txt' }, status: 'done', ms: 30, result: '写入成功' }],
  })
  app.subDock.tasks = [
    mkTask('t-1', 'code', '编程开发', '写脚本', '请写一个脚本', 'done', 1),
    mkTask('t-2', 'legal', '法律合规', '查合同', '请审查合同风险', 'running', 2),
  ]
  app.subDock.open = false
  doc.getElementById('subDockBody').children = []
  let stopped = false
  ctx.toggleSubDock({ stopPropagation() { stopped = true } })
  assert.equal(stopped, true, '点击右侧子领域按钮不能冒泡到文档把面板立刻关掉')
  assert.equal(app.subDock.open, true)
  const list = doc.getElementById('subDockBody').children.find((c) => c.className.includes('domain-name-list'))
  assert.equal(list.children.length, 2)
  const legalHead = list.children[1]
  assert.match(legalHead.className, /domain-name-item/)

  const transcript = {
    taskId: 't-2', title: '查合同', task: '请审查合同风险', domain: 'legal', domainName: '法律合规', status: 'done',
    model: 'fake-model', steps: 2, ms: 2500, files: ['out/review.md'], result: '合同风险已审查完毕',
    reasoning: '先核对违约责任条款，再检查管辖约定',
    tools: [{ name: 'read_file', args: { path: 'contract.txt' }, status: 'done', ms: 12, result: '读取合同正文' }],
  }
  ctx.api = async (path) => {
    if (String(path).includes('/subtasks/t-2')) return transcript
    if (String(path) === '/api/sessions/s2') return { id: 's2', active: false, title: '会话二', messages: [], subagents: [] }
    throw new Error('unexpected api ' + path)
  }

  // 点击右侧“法律合规”子领域，进入对应分会话
  legalHead.click()
  await new Promise((r) => setImmediate(r))
  assert.equal(app.branchView.taskId, 't-2')
  assert.ok(!branchEl.classList.contains('hidden'), '子领域分会话视图显示')
  assert.ok(messages.classList.contains('hidden'), '主会话消息区隐藏但保留')
  assert.ok(composer.classList.contains('hidden'), '主会话输入框隐藏')
  assert.equal(app.subDock.open, false, '进入分会话后收起子领域列表')
  assert.ok(btn.classList.contains('viewing-sub'), '顶部主会话按钮标记正在查看子会话')
  const branchText = collectText(branchEl)
  assert.match(branchText, /法律合规 · 查合同/)
  assert.match(branchText, /请审查合同风险/)
  assert.match(branchText, /read_file/)
  assert.match(branchText, /读取合同正文/)
  assert.match(branchText, /合同风险已审查完毕/)
  assert.match(branchText, /思考过程/)
  assert.match(branchText, /先核对违约责任条款/)
  assert.ok(branchText.indexOf('先核对违约责任条款') < branchText.indexOf('read_file'), '思考过程排在工作步骤前')
  assert.match(branchText, /out\/review\.md/)

  // 分会话内“返回主会话”
  const backBtn = branchEl.children[0].children.find((c) => c.tagName === 'BUTTON')
  backBtn.onclick()
  assert.equal(app.branchView.taskId, '')
  assert.ok(branchEl.classList.contains('hidden'))
  assert.ok(!messages.classList.contains('hidden'))
  assert.ok(!composer.classList.contains('hidden'))
  assert.ok(!btn.classList.contains('viewing-sub'))

  // 点子领域名字进入指定分会话，再点击顶部主会话名称返回
  app.subDock.open = true
  doc.getElementById('subDockBody').children = []
  ctx.renderSubDock()
  const codeNameBtn = doc.getElementById('subDockBody').children.find((c) => c.className.includes('domain-name-list')).children[0]
  codeNameBtn.click()
  await new Promise((r) => setImmediate(r))
  assert.equal(app.branchView.taskId, 't-1')
  assert.ok(collectText(branchEl).includes('请写一个脚本'))
  ctx.returnToMain()
  assert.equal(app.branchView.taskId, '')
  assert.ok(branchEl.classList.contains('hidden'))
  assert.ok(!messages.classList.contains('hidden'))
  assert.ok(!composer.classList.contains('hidden'))

  // 查看分会话时切换会话自动回到主会话
  app.subDock.tasks = [mkTask('t-1', 'code', '编程开发', '写脚本', '请写一个脚本', 'done', 1)]
  app.state.current = { id: 's1', title: '主会话标题' }
  ctx.selectBranch('t-1')
  await new Promise((r) => setImmediate(r))
  assert.equal(app.branchView.taskId, 't-1')
  ctx.saveComposerDraft = () => {}
  ctx.showComposerDraft = () => {}
  ctx.stopLivePoll = () => {}
  ctx.renderStored = () => {}
  ctx.renderSessionList = () => {}
  ctx.syncBusy = () => {}
  ctx.startLivePoll = () => {}
  ctx.dropPendingPermissions = () => {}
  await ctx.openSession('s2')
  assert.equal(app.branchView.taskId, '', '切换会话回到主会话')
  assert.ok(branchEl.classList.contains('hidden'))
  assert.ok(!messages.classList.contains('hidden'))
  assert.ok(!composer.classList.contains('hidden'))

  assert.match(htmlSource, /<button id="sessionSwitcherBtn"[\s\S]*id="assistantHeaderName"[\s\S]*<\/button>/)
  assert.ok(!appSource.includes('sessionSwitcherMenu') && !appSource.includes('renderSessionSwitcher'))
  assert.ok(htmlSource.includes('id="branchView"'))
  assert.ok(cssSource.includes('.branch-view'))
  assert.match(appSource, /\$\('sessionSwitcherBtn'\)\.onclick = \(e\) => \{[\s\S]*?returnToMain\(\)/)
})

test('左侧会话列表实时同步会话标题', () => {
  const { app, ctx } = makeApp()
  const doc = ctx.document
  app.state.sessions = [
    { id: 's-live', title: '新会话', active: true },
    { id: 's-other', title: '另一个会话', active: false },
  ]
  app.state.current = { id: 's-live', title: '新会话', messages: [] }
  ctx.renderSessionList()
  const box = doc.getElementById('sessionList')
  assert.match(collectText(box), /新会话/)
  assert.match(collectText(box), /另一个会话/)

  box.children = []
  app.syncSessionTitle('s-live', '帮我审查采购合同')
  assert.equal(app.state.current.title, '帮我审查采购合同')
  assert.equal(app.state.sessions.find((s) => s.id === 's-live').title, '帮我审查采购合同')
  assert.match(collectText(box), /帮我审查采购合同/)
  assert.ok(!collectText(box).includes('新会话'))
  assert.equal(app.state.sessions.find((s) => s.id === 's-other').title, '另一个会话')

  box.children = []
  ctx.handleSse('event: meta\ndata: {"sessionId":"s-live","title":"采购合同审查结果"}', { live: {} })
  assert.match(collectText(box), /采购合同审查结果/)
  assert.ok(appSource.includes('syncSessionTitle(sid, s.title)'), '打开/轮询会话时同步左侧标题')
})

test('顶栏计划与执行胶囊：默认折叠不占正文空间，点击展开面板、再点收起', () => {
  const { app, ctx, doc } = makeApp()
  const panel = doc.getElementById('mainPlan')
  const toggleBtn = doc.getElementById('mainPlanToggle')
  app.branchView.taskId = ''
  app.subDock.planOpen = false
  app.subDock.tasks = [
    {
      taskId: 't-plan-1', callId: 'call-plan-1', domain: 'code', domainName: '编程开发', title: '实现导出功能',
      task: '读取 sales.csv，生成按月汇总并导出 输出/汇总.xlsx', status: 'running', model: 'fake-model', providerName: '',
      steps: 3, ms: 4200, files: ['输出/汇总.xlsx'], result: '已写出初版汇总', error: '', createdAt: 1,
      tools: [
        { id: 'x1', name: 'read_file', args: { path: 'sales.csv' }, status: 'done', ms: 20, result: '读取成功' },
        { id: 'x2', name: 'write_file', args: { path: '输出/汇总.xlsx' }, status: 'running', ms: 0, result: '' },
      ],
    },
    {
      taskId: 't-plan-2', callId: 'call-plan-2', domain: 'legal', domainName: '法律合规', title: '核对合同条款',
      task: '核对付款与违约条款', status: 'done', model: 'fake-model', providerName: '',
      steps: 2, ms: 1800, files: [], result: '合同条款核对完成', error: '', createdAt: 2, tools: [],
    },
  ]
  ctx.renderSubDock()
  assert.ok(panel.classList.contains('hidden'), '默认折叠时计划面板隐藏不占位')
  assert.equal(panel.children.length, 0, '默认折叠不渲染详情卡片')
  assert.equal(doc.getElementById('mainPlanCount').textContent, '2', '顶栏计划与执行胶囊显示任务数')
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
  assert.ok(!collectText(doc.getElementById('subDockBody')).includes('计划详情'), '子领域列表不再混入计划与执行卡片')

  app.toggleMainPlan({ stopPropagation() {} })
  assert.equal(app.subDock.planOpen, true)
  assert.ok(!panel.classList.contains('hidden'), '点击顶栏计划与执行胶囊展开面板')
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
  const text = collectText(panel)
  assert.match(text, /计划与执行/)
  assert.match(text, /计划详情/)
  assert.match(text, /执行情况/)
  assert.match(text, /派发任务详情/)
  assert.match(text, /实现导出功能/)
  assert.match(text, /读取 sales\.csv，生成按月汇总/)
  assert.match(text, /运行中 1/)
  assert.match(text, /完成 1/)
  assert.match(text, /当前工具：write_file（运行中）/)
  assert.match(text, /子任务编号：t-plan-1/)
  assert.match(text, /派单调用：call-plan-1/)
  assert.match(text, /输出\/汇总\.xlsx/)
  assert.match(text, /合同条款核对完成/)
  assert.match(text, /进入分会话/)

  app.toggleMainPlan({ stopPropagation() {} })
  assert.equal(app.subDock.planOpen, false, '再次点击收起面板')
  assert.ok(panel.classList.contains('hidden'))
  assert.equal(panel.children.length, 0)

  app.subDock.planOpen = true
  app.branchView.taskId = 't-plan-1'
  ctx.renderSubDock()
  assert.ok(panel.classList.contains('hidden'), '进入分会话视图时隐藏计划面板')
  assert.match(htmlSource, /id="subDockToggle"[\s\S]*id="mainPlanToggle"[\s\S]*<\/header>/)
  assert.ok(htmlSource.includes('id="mainPlan"'))
})

test('用量统计跨交互保留，性能条显示速度与上下文用量', () => {
  const { app, ctx } = makeApp()
  app.state.config = { resolved: { contextWindow: 128000 } }
  app.state.current = { id: 's-usage', messages: [] }
  const done = {
    inputTokens: 12000, outputTokens: 800, cacheReadTokens: 2000, modelCalls: 1, steps: 1,
    durationMs: 6000, ttftMs: 1000, genMs: 4000, contextTokens: 12800, contextWindow: 128000,
  }
  app.rememberTurnStats('s-usage', done)
  app.updateSessionUsage()
  const box = ctx.document.getElementById('sessionUsage')
  const text = () => box.children.filter((c) => c.className.includes('usage-item')).map((c) => c.children.map((x) => x.textContent).join(' ')).join(' | ')
  assert.match(text(), /总用量 12\.8K tok/)
  assert.match(text(), /速度 200\.0 tok\/s/, '速度只用模型生成耗时 genMs，不把工具等待算进去')
  assert.match(text(), /上下文 12\.8K \/ 128K tok \(10\.0%\)/)

  app.updateSessionUsage()
  assert.match(text(), /总用量 12\.8K tok/, '再次交互刷新用量条不得从零开始')
  assert.equal(app.sessionTotals().turns, 1, '累计轮次应保留')
  const segs = app.formatPerfSegments(done)
  assert.ok(segs.some(([k, v]) => k === '速度' && v === '200.0 tok/s'))
  assert.ok(segs.some(([k, v]) => k === '上下文' && v === '12.8K / 128K tok (10.0%)'))
})

test('提问卡出现后不自动消失：提交、超时与历史回放都保持展开', async () => {
  const { app, ctx, doc } = makeApp()
  const findEl = (node, cls) => {
    if (!node) return null
    if (node.classList && node.classList.contains(cls)) return node
    for (const child of node.children || []) {
      const hit = findEl(child, cls)
      if (hit) return hit
    }
    return null
  }
  ctx.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) })
  const questions = [{ id: 'q1', header: '方案', question: '选哪个方案？', options: [{ label: 'A', description: '' }], multiSelect: false }]
  const card = app.buildAskCard('call-1', questions, 1, null, 's-ask')
  assert.equal(card.open, true, '新提问卡默认展开')
  const submit = findEl(card, 'ask-submit')
  assert.ok(submit, '提问卡应有提交按钮')
  await submit.onclick()
  assert.equal(card.open, true, '提交回答后提问卡不得自动收起/消失')
  assert.ok(card.classList.contains('answered'))

  const parent = doc.createElement('div')
  app.renderStoredAsk(parent, questions, '{"answers":[{"id":"q1","selected":["A"]}]}', 1)
  assert.equal(findEl(parent, 'ask-card').open, true, '历史回放提问卡也保持展开可见')
  assert.ok(appSource.includes('card.open = true'), '超时/停止关闭提问卡时应保持展开不消失')
})

test('左侧运行中的会话可直接停止且不切换当前会话', async () => {
  const { app, ctx, doc } = makeApp()
  const calls = []
  ctx.fetch = async (path, opts = {}) => {
    calls.push({ path, method: opts.method || 'GET' })
    return { ok: true, json: async () => ({ ok: true, running: true }) }
  }
  app.state.sessions = [
    { id: 's-live', title: '后台运行任务', active: true },
    { id: 's-cur', title: '当前会话', active: false },
  ]
  app.state.current = { id: 's-cur', title: '当前会话', messages: [] }
  ctx.renderSessionList()
  const box = doc.getElementById('sessionList')
  const liveItem = box.children.find((item) => collectText(item).includes('后台运行任务'))
  assert.ok(liveItem, '应渲染运行中的会话')
  const stopBtn = liveItem.children.find((c) => c.classList.contains('s-stop'))
  assert.ok(stopBtn, '运行中的会话项应有停止按钮')
  assert.equal(stopBtn.title, '停止运行（不切换当前会话）')

  await stopBtn.onclick({ stopPropagation() {}, target: stopBtn })
  assert.ok(calls.some((c) => c.path === '/api/sessions/s-live/stop' && c.method === 'POST'), '应停止该运行中会话')
  assert.equal(app.state.current.id, 's-cur', '停止后台会话后仍停留在当前会话')
  assert.ok(!calls.some((c) => c.path === '/api/sessions/s-live'), '不应打开被停止的会话')
  assert.equal(app.state.sessions.find((s) => s.id === 's-live').active, false)
})

test('撤掉删除所有会话入口；会话来源徽标带具体来源名，普通会话不带徽标/磁盘标', () => {
  assert.ok(!htmlSource.includes('id="deleteAllSessions"'), '左侧不应再有删除所有会话按钮')
  assert.ok(!htmlSource.includes('>删除所有会话<'), '不应再出现删除所有会话文案')
  assert.ok(!appSource.includes('deleteAllSessionsUI'), '前端不保留一键清空函数')
  for (const id of ['toggleSessionSelect', 'sessionSelectBar', 'selectAllSessions', 'deleteSelectedSessions', 'cancelSessionSelect']) {
    assert.ok(htmlSource.includes(`id="${id}"`), `缺多选控件 ${id}`)
  }
  assert.match(appSource, /await refreshSessions\(\)[\s\S]*?await newSession\(\)\s*\}\s*boot\(\)/, '启动时先刷新会话列表再默认进入新会话')

  const { app, doc } = makeApp()
  assert.equal(app.sessionSourceBadge({ title: '普通问题' }), null)
  assert.equal(app.sessionSourceBadge({ title: '[定时] 每日简报' }).text, '定时')
  const expBadge = app.sessionSourceBadge({ expert: { key: 'office', name: '通用办公' } })
  assert.equal(expBadge.text, '通用办公')
  assert.equal(expBadge.cls, 's-expert-badge')

  app.state.sessions = [
    { id: 's-main', title: '普通会话' },
    { id: 's-exp', title: '专家会话', expert: { key: 'office', name: '通用办公' } },
  ]
  app.renderSessionList()
  const items = doc.getElementById('sessionList').children
  assert.equal(items.length, 2)
  assert.ok(!items[0].children.some((c) => c.classList.contains('s-expert-badge') || c.classList.contains('s-origin-badge')), '普通会话不带来源徽标')
  const badgeNode = items[1].children.find((c) => c.classList.contains('s-expert-badge'))
  assert.ok(badgeNode && badgeNode.textContent === '通用办公', '专家会话徽标显示来源专家名')
})

test('会话多选删除：只删勾选的 ids、清理对应草稿并退出多选；运行中不可勾选', async () => {
  const { app, ctx, doc } = makeApp()
  const calls = []
  let remaining = [
    { id: 's-keep', title: '保留会话' },
    { id: 's-run', title: '运行会话', active: true },
  ]
  const jsonRes = (data) => ({ ok: true, json: async () => data })
  ctx.fetch = async (path, opts = {}) => {
    calls.push({ path, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null })
    if (path === '/api/sessions' && opts.method === 'DELETE') {
      const ids = JSON.parse(opts.body).ids || []
      remaining = remaining.filter((s) => !ids.includes(s.id))
      return jsonRes({ ok: true, deleted: ids.length, skipped: 0, remaining: remaining.length })
    }
    if (path === '/api/sessions') return jsonRes({ sessions: remaining })
    return jsonRes({})
  }
  app.state.sessions = [
    { id: 's-a', title: '会话 A' },
    { id: 's-b', title: '会话 B', expert: { key: 'office', name: '通用办公' } },
    ...remaining,
  ]
  app.state.current = { id: 's-a', title: '会话 A', messages: [] }
  app.state.drafts.set('session:s-a', { text: '旧草稿', files: [] })
  doc.getElementById('input').value = '旧输入'

  app.toggleSessionSelectMode(true)
  assert.equal(app.state.sessionSelectMode, true)
  assert.ok(!doc.getElementById('sessionSelectBar').classList.contains('hidden'), '多选操作条应显示')
  assert.ok(doc.getElementById('sessionList').children.every((it) => it.children.some((c) => c.classList.contains('s-check'))), '多选模式下每项都有复选框')

  app.toggleSessionSelection('s-a')
  app.toggleSessionSelection('s-b')
  app.toggleSessionSelection('s-run')
  assert.deepEqual([...app.state.selectedSessionIds].sort(), ['s-a', 's-b'], '运行中的会话不能被勾选')

  await app.deleteSelectedSessionsUI()
  const delCall = calls.find((c) => c.path === '/api/sessions' && c.method === 'DELETE')
  assert.ok(delCall && Array.isArray(delCall.body.ids), '应通过 DELETE /api/sessions 传 ids')
  assert.deepEqual([...delCall.body.ids].sort(), ['s-a', 's-b'])
  assert.deepEqual(app.state.sessions.map((s) => s.id), ['s-keep', 's-run'], '未勾选会话保留')
  assert.equal(app.state.drafts.has('session:s-a'), false)
  assert.equal(app.state.sessionSelectMode, false, '删除后退出多选')
  assert.equal(app.state.selectedSessionIds.size, 0)
  assert.equal(doc.getElementById('input').value, '', '删掉当前会话后进入新会话页清空输入')
})

test('点顶部主会话名称：从专家会话和专家草稿切回主会话', async () => {
  const { app, ctx, doc } = makeApp()
  app.state.config = { assistantIdentity: '全领域智能助手' }
  const mainSession = { id: 'main-1', title: '主会话标题', messages: [], subagents: [] }
  app.state.sessions = [
    { id: 'main-1', title: '主会话标题' },
    { id: 'exp-1', title: '通用办公专家对话', expert: { key: 'office', name: '通用办公' } },
  ]
  ctx.api = async (path) => {
    if (path === '/api/sessions/main-1') return mainSession
    if (path === '/api/sessions/exp-1') return { ...mainSession, id: 'exp-1', title: '通用办公专家对话', expert: { key: 'office', name: '通用办公' } }
    throw new Error('unexpected api ' + path)
  }

  await app.openSession('main-1')
  assert.equal(app.state.lastMainSessionId, 'main-1', '打开普通会话记录为最近主会话')

  await app.openSession('exp-1')
  assert.equal(doc.getElementById('assistantHeaderName').textContent, '通用办公 · 专家对话')
  const btn = doc.getElementById('sessionSwitcherBtn')
  assert.equal(btn.title, '点击返回主会话')
  assert.ok(btn.classList.contains('viewing-sub'))
  await app.returnToMain()
  assert.equal(app.state.current.id, 'main-1', '专家会话点主会话名切回主会话')
  assert.equal(doc.getElementById('assistantHeaderName').textContent, '全领域智能助手')
  assert.ok(!btn.classList.contains('viewing-sub'))

  app.state.pendingExpert = { key: 'tech', name: '工程与技术' }
  app.state.current = null
  doc.getElementById('assistantHeaderName').textContent = '工程与技术 · 专家对话'
  await app.returnToMain()
  assert.equal(app.state.pendingExpert, null, '专家草稿点主会话名退出专家草稿')
  assert.equal(app.state.current.id, 'main-1')

  app.state.pendingExpert = { key: 'tech', name: '工程与技术' }
  app.state.lastMainSessionId = ''
  app.state.sessions = [{ id: 'exp-1', title: '专家会话', expert: { key: 'office', name: '通用办公' } }]
  await app.returnToMain()
  assert.equal(app.state.pendingExpert, null)
  assert.equal(app.state.current, null, '没有历史主会话时退回空白主会话')
  assert.equal(doc.getElementById('assistantHeaderName').textContent, '全领域智能助手')
})

test('自我进化：BUG 修复/改进记录支持单条删除与清空记录（带确认框，取消不删）', async () => {
  const { app, ctx, doc } = makeApp()
  doc.getElementById('toolsMask').classList.remove('hidden')
  app.state.tools = []
  app.state.bugs = [
    { id: 'b1', title: '改进记录甲', status: 'fixed', createdAt: 1700000000000 },
    { id: 'b2', title: '改进记录乙', status: 'open', createdAt: 1700000100000 },
  ]

  let confirmAnswer = false
  const confirmMsgs = []
  ctx.confirm = (m) => { confirmMsgs.push(m); return confirmAnswer }
  const calls = []
  ctx.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: String(opts.method || 'GET') })
    if (url === '/api/bugs' && opts.method === 'DELETE') return { ok: true, json: async () => ({ ok: true, deleted: app.state.bugs.length, bugs: [] }) }
    const m = String(url).match(/^\/api\/bugs\/(.+)$/)
    if (m && opts.method === 'DELETE') {
      const id = decodeURIComponent(m[1])
      app.state.bugs = app.state.bugs.filter((b) => b.id !== id)
      return { ok: true, json: async () => ({ ok: true, bugs: app.state.bugs }) }
    }
    throw new Error('意外请求：' + url)
  }

  app.renderToolsModal()
  const clearBtn = doc.getElementById('clearBugRecordsBtn')
  assert.equal(clearBtn.classList.contains('hidden'), false, '有记录时显示「清空记录」按钮')
  const bugsBox = doc.getElementById('bugsList')
  assert.equal(bugsBox.children.length, 2)
  const card0 = bugsBox.children[0]
  const findDel = (node) => {
    for (const c of (node.children || [])) {
      if (c.tagName === 'BUTTON' && c.textContent === '删除') return c
      const r = findDel(c)
      if (r) return r
    }
    return null
  }
  const delBtn = findDel(card0)
  assert.ok(delBtn, '每条修复记录卡应有「删除」按钮')
  const findFix = (node) => {
    for (const c of (node.children || [])) {
      if (c.tagName === 'BUTTON' && c.textContent === '修复') return c
      const r = findFix(c)
      if (r) return r
    }
    return null
  }
  assert.ok(findFix(card0), '已修复记录卡应有「修复」按钮')
  assert.ok(findFix(bugsBox.children[1]), '待修复记录卡应有「修复」按钮')
  const promptText = app.bugFixPrompt({ id: 'b2', title: '改进记录乙', symptom: '启动报错', rootCause: '作用域错配' })
  assert.match(promptText, /b2/)
  assert.match(promptText, /action=fix_bug/)
  assert.match(appSource, /fixBtn\.onclick = \(\) => startBugFixUI\(b\)/, '修复按钮应触发生成修复任务并发起对话')

  await delBtn.onclick()
  assert.equal(calls.length, 0, '取消确认时不发删除请求')
  assert.match(confirmMsgs[0], /不会撤销已修改的程序代码/)

  confirmAnswer = true
  await app.deleteBugRecordUI('b1', '改进记录甲')
  assert.equal(calls[0].url, '/api/bugs/b1')
  assert.equal(calls[0].method, 'DELETE')
  assert.equal(app.state.bugs.length, 1)
  assert.equal(app.state.bugs[0].id, 'b2', '只删指定记录，保留其它记录')

  assert.ok(appSource.includes("$('clearBugRecordsBtn').onclick = () => clearBugRecordsUI()"), 'boot 应将「清空记录」按钮绑定到 clearBugRecordsUI')
  confirmAnswer = false
  const cancelOk = await app.clearBugRecordsUI()
  assert.equal(cancelOk, false)
  assert.equal(calls.length, 1, '取消确认清空时不发请求')

  confirmAnswer = true
  const ok = await app.clearBugRecordsUI()
  assert.equal(ok, true)
  assert.equal(calls[1].url, '/api/bugs')
  assert.equal(calls[1].method, 'DELETE')
  assert.equal(app.state.bugs.length, 0)
  assert.equal(clearBtn.classList.contains('hidden'), true, '清空后「清空记录」按钮自动隐藏')
})

test('助手正文带复制按钮，点击后复制完整正文', async () => {
  const { app, doc, copied } = makeApp()
  const parent = doc.createElement('div')
  const raw = '## 结论\n\n正文第一段，含 **重点**。\n\n- 条目一\n- 条目二'
  const md = app.addMd(parent, raw)
  assert.equal(md.dataset.copyText, raw, '正文块保留原始 Markdown 文本供复制')
  const findCopy = (node) => {
    if (node.classList && node.classList.contains('md-copy')) return node
    for (const c of node.children || []) {
      const hit = findCopy(c)
      if (hit) return hit
    }
    return null
  }
  const btn = findCopy(md)
  assert.ok(btn, '助手正文应带「复制」按钮')
  const bar = btn.parentNode
  assert.equal(md.children[md.children.length - 1], bar, '复制条放在正文末尾，报告出完即可看到')
  assert.equal(btn.textContent, '复制')
  await btn.onclick({ stopPropagation() {} })
  assert.deepEqual(copied, [raw], '点击复制应把正文原文写入剪贴板')
  assert.equal(btn.textContent, '已复制')
  assert.match(cssSource, /\.assistant-turn \.md-copy\b/, '复制按钮应有样式')
})

test('过程正文与思考、工具调用按时间顺序收进工作步骤：出报告前不折叠，出报告时一起折叠', () => {
  const { app } = makeApp()
  app.state.current = { id: 's-fold', messages: [] }
  const live = app.newLive()
  live.sid = 's-fold'
  const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
  const find = (node, cls, out = []) => {
    if (node && node.classList && node.classList.contains(cls)) out.push(node)
    for (const c of node?.children || []) find(c, cls, out)
    return out
  }
  app.handleSse(ev('reasoning', { text: '先想一下' }), live)
  app.handleSse(ev('delta', { text: '先查一下端口，再继续验证。' }), live)
  app.handleSse(ev('segment', { text: '先查一下端口，再继续验证。' }), live)
  const workBox = find(live.turn, 'work-steps')[0]
  assert.ok(workBox && !workBox.classList.contains('collapsed'), '还没出最终正文前，工作步骤保持展开不折叠')
  assert.equal(find(live.turn, 'md').length, 1, '过程正文流式阶段先作为正文显示')

  app.handleSse(ev('tool', { phase: 'start', id: 't1', name: 'run_powershell', args: { command: 'echo ok' } }), live)
  app.handleSse(ev('tool', { phase: 'end', id: 't1', name: 'run_powershell', status: 'done', result: 'ok', ms: 120 }), live)
  assert.equal(find(live.turn, 'md').length, 0, '进入下一步工具调用时过程正文不再散落在正文区')
  const list = find(live.turn, 'work-list')[0]
  assert.deepEqual(list.children.map((x) => x.className.split(' ').slice(-1)[0]), ['step-think', 'step-content', 'done'], '思考、过程正文、工具调用严格按发生顺序排列')
  const contentHead = list.children[1].children[0].children.map((x) => x.textContent).join(' ')
  assert.ok(contentHead.includes('正文') && contentHead.includes('先查一下端口'), '过程正文保留自己的正文类型，不改写成思考')

  app.handleSse(ev('delta', { text: '最终报告正文' }), live)
  app.handleSse(ev('segment', { text: '最终报告正文' }), live)
  assert.ok(!workBox.classList.contains('collapsed'), '最终正文生成中仍不折叠')
  app.handleSse(ev('done', {}), live)
  assert.ok(workBox.classList.contains('collapsed'), '最终报告出来后工作步骤才折叠')
  const finalMds = find(live.turn, 'md')
  assert.equal(finalMds.length, 1, '最终正文单独留在工作步骤外')
  assert.equal(finalMds[0].dataset.copyText, '最终报告正文')
})

test('子领域工具步骤只进子领域面板，不混进主会话工作步骤', () => {
  const { app, ctx } = makeApp()
  app.state.current = { id: 's-substep', messages: [] }
  const live = app.newLive()
  live.sid = 's-substep'
  const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
  const find = (node, cls, out = []) => {
    if (node && node.classList && node.classList.contains(cls)) out.push(node)
    for (const c of node?.children || []) find(c, cls, out)
    return out
  }
  const listEl = find(live.turn, 'work-list')[0]
  app.handleSse(ev('subagent', { phase: 'start', taskId: 'sub-1', callId: 'c1', domain: 'general', domainName: '通用办公', title: '市场分析' }), live)
  app.handleSse(ev('reasoning', { taskId: 'sub-1', callId: 'c1', domain: 'general', domainName: '通用办公', text: '子助手思考中：先搜索' }), live)
  assert.equal(listEl.children.length, 0, '子助手思考不混进主会话工作步骤')
  assert.ok(app.subDock.tasks[0].reasoning.includes('子助手思考中：先搜索'), '子助手思考记录到对应子任务')
  app.branchView.taskId = 'sub-1'
  app.handleSse(ev('reasoning', { taskId: 'sub-1', callId: 'c1', domain: 'general', domainName: '通用办公', text: '；再核对资料' }), live)
  assert.ok(collectText(ctx.document.getElementById('branchView')).includes('子助手思考中：先搜索；再核对资料'), '子领域分会话实时显示子助手思考')
  app.branchView.taskId = ''
  app.handleSse(ev('tool', { phase: 'start', id: 'st1', name: 'web_search', rawName: 'web_search', taskId: 'sub-1', domain: 'general', domainName: '通用办公', args: { query: 'test' } }), live)
  app.handleSse(ev('tool', { phase: 'end', id: 'st1', name: 'web_search', rawName: 'web_search', taskId: 'sub-1', domain: 'general', domainName: '通用办公', status: 'done', result: 'ok', ms: 20 }), live)
  app.handleSse(ev('reasoning', { taskId: 'sub-1', callId: 'c1', domain: 'general', domainName: '通用办公', text: '；搜索后再核对结论' }), live)
  assert.equal(app.subDock.tasks[0].timeline.map((e) => e.type).join(','), 'think,tool,think', '子助手思考与工作步骤按时间顺序记录')
  app.branchView.taskId = 'sub-1'
  app.handleSse(ev('reasoning', { taskId: 'sub-1', callId: 'c1', domain: 'general', domainName: '通用办公', text: '' }), live)
  const orderedBranch = collectText(ctx.document.getElementById('branchView'))
  assert.ok(orderedBranch.indexOf('先搜索') < orderedBranch.indexOf('web_search') && orderedBranch.indexOf('web_search') < orderedBranch.indexOf('搜索后再核对结论'), '子领域分会话中思考与工具步骤按顺序排列')
  app.branchView.taskId = ''
  assert.equal(listEl.children.length, 0, '只有子领域工具事件时主会话工作步骤列表不新增步骤')
  assert.equal(app.subDock.tasks.length, 1, '子领域任务已记录到子领域面板')
  assert.equal(app.subDock.tasks[0].tools.length, 1, '子领域工具步骤落在子领域任务里')
  assert.equal(app.subDock.tasks[0].tools[0].status, 'done')

  app.handleSse(ev('tool', { phase: 'start', id: 'mt1', name: 'dispatch_task', args: { domain: 'general' } }), live)
  assert.equal(listEl.children.length, 1, '主助手自己的工具调用仍进入主会话工作步骤')
  assert.match(live.work.subSpan.textContent, /等待结果中/, '派发任务后主会话状态显示等待结果中')
  app.handleSse(ev('tool', { phase: 'end', id: 'mt1', name: 'dispatch_task', status: 'done', result: '子任务完成', ms: 100 }), live)
  assert.doesNotMatch(live.work.subSpan.textContent, /等待结果中/, '派单返回后不再显示等待结果中')
  app.disposeLive(live)
})

test('已停止子任务继续运行时，子领域分会话标题状态立即从已停止更新为运行中', () => {
  const { app, ctx } = makeApp()
  app.state.current = { id: 's-resume-status', messages: [] }
  const live = app.newLive()
  live.sid = 's-resume-status'
  const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
  const base = { taskId: 'sub-r', callId: 'c-r', domain: 'tech', domainName: '工程与技术', title: '代码质量审核' }
  app.handleSse(ev('subagent', { ...base, phase: 'start' }), live)
  app.handleSse(ev('subagent', { ...base, phase: 'end', status: 'stopped', stopped: true, ok: false, result: '' }), live)
  assert.equal(app.subDock.tasks[0].status, 'stopped')
  app.branchView.taskId = 'sub-r'
  app.branchView.data = { ...base, status: 'stopped', tools: [], timeline: [], reasoning: '旧思考' }
  app.handleSse(ev('subagent', { ...base, phase: 'start', resume: true, status: 'running', tools: [], timeline: [{ type: 'think', text: '旧思考' }], reasoning: '旧思考' }), live)
  assert.equal(app.subDock.tasks[0].status, 'running', '子任务状态应切回运行中')
  assert.equal(app.branchView.data.status, 'running', '已打开的分会话详情状态同步更新为运行中')
  const text = collectText(ctx.document.getElementById('branchView'))
  assert.match(text, /运行中/)
  assert.doesNotMatch(text, /已停止/)
  app.disposeLive(live)
})

test('子助手可删除：从子领域面板和会话子任务列表移除，正在运行的不可删', async () => {
  const { app, ctx } = makeApp()
  app.state.current = { id: 's-del', messages: [] }
  const mk = (taskId, title, status) => ({ taskId, callId: '', domain: 'tech', domainName: '工程与技术', title, task: '任务说明', status, createdAt: 1, tools: [], files: [], timeline: [] })
  app.subDock.tasks = [mk('t-del', '重复子助手', 'done'), mk('t-keep', '保留子助手', 'done')]
  app.subDock.open = true
  app.renderSubDock()
  const find = (node, cls, out = []) => {
    if (node && node.classList && node.classList.contains(cls)) out.push(node)
    for (const c of node.children || []) find(c, cls, out)
    return out
  }
  assert.equal(find(ctx.document.getElementById('subDockBody'), 'sub-del-btn').length, 2, '每个子助手条目都有删除按钮')
  let deletedPath = ''
  let deletedMethod = ''
  ctx.api = async (path, opts = {}) => { deletedPath = path; deletedMethod = opts.method || 'GET'; return { ok: true } }
  await app.deleteSubTaskUI(app.subDock.tasks[0])
  assert.equal(deletedPath, '/api/sessions/s-del/subtasks/t-del')
  assert.equal(deletedMethod, 'DELETE')
  assert.deepEqual(app.subDock.tasks.map((t) => t.taskId), ['t-keep'], '删除后只移除目标任务，其他子助手保留')
  const before = deletedPath
  await app.deleteSubTaskUI(mk('t-run', '运行中子助手', 'running'))
  assert.equal(deletedPath, before, '运行中的子助手不发起删除请求')
})

test('步骤详情面板避开桌面标题栏，关闭按钮不被遮挡', () => {
  assert.match(cssSource, /html\.desktop \.work-panel\s*\{\s*top:\s*36px;\s*\}/, '桌面模式下步骤详情面板从标题栏下方开始')
  assert.match(appSource, /work-panel-close/, '步骤详情面板保留关闭按钮')
})

test('运行中会话刷新恢复时，过程正文也收进工作步骤且不折叠', () => {
  const { app } = makeApp()
  app.state.current = { id: 's-restore', messages: [] }
  app.restoreLiveTurn({ id: 's-restore', active: true, liveTurn: { tools: [], segments: ['刷新前的过程正文'], audits: [] } })
  const live = app.state.restoredLive
  const find = (node, cls, out = []) => {
    if (node && node.classList && node.classList.contains(cls)) out.push(node)
    for (const c of node?.children || []) find(c, cls, out)
    return out
  }
  assert.equal(find(live.turn, 'md').length, 0, '恢复时不把过程正文散落在正文区')
  const contentSteps = find(live.turn, 'step-content')
  assert.equal(contentSteps.length, 1)
  assert.match(contentSteps[0].children[0].children.map((x) => x.textContent).join(' '), /刷新前的过程正文/)
  assert.ok(!find(live.turn, 'work-steps')[0].classList.contains('collapsed'), '没有最终正文前不折叠')
  app.disposeLive(live)
})

test('任务步骤计时按时间单位递进：ms → s → 分秒 → 小时分', () => {
  const { app } = makeApp()
  assert.equal(app.formatStepMs(0), '0 ms')
  assert.equal(app.formatStepMs(999), '999 ms')
  assert.equal(app.formatStepMs(1000), '1.00 s')
  assert.equal(app.formatStepMs(59999), '59.99 s')
  assert.equal(app.formatStepMs(60000), '1 分')
  assert.equal(app.formatStepMs(61000), '1 分 1 秒')
  assert.equal(app.formatStepMs(3661000), '1 小时 1 分')
  assert.equal(app.formatDuration(6000), '6.0 s')
  assert.equal(app.formatDuration(60000), '1 分')
  assert.equal(app.formatDuration(61000), '1 分 1 秒')
  assert.equal(app.formatDuration(3600000), '1 小时')
  assert.equal(app.formatDuration(7320000), '2 小时 2 分')
})


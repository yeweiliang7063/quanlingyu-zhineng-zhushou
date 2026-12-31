import { renderMarkdown } from '/md.js'

const $ = (id) => document.getElementById(id)
const msgBox = $('messages')
const inputEl = $('input')
const DEFAULT_INPUT_PLACEHOLDER = inputEl.placeholder
const state = { config: null, sessions: [], sessionSelectMode: false, selectedSessionIds: new Set(), schedules: [], scheduleEditId: '', automations: [], automationEditId: '', tools: [], bugs: [], domains: [], current: null, pendingExpert: null, lastMainSessionId: '', streaming: false, streams: new Map(), livePoll: new Map(), restoredLive: null, removedProviders: new Set(), pendingFiles: [], liveUrls: [], drafts: new Map(), currentDraftKey: 'new:0', newDraftSeq: 0, livePending: new Map(), pollSig: new Map() }
const MAX_FILES = 8
const MAX_FILE_BYTES = 20 * 1024 * 1024
const PREVIEW_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/bmp', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/avif'])
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i
let openSeq = 0
let settingsDirty = false

const el = (tag, cls) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  return n
}
const elText = (tag, cls, text) => {
  const n = el(tag, cls)
  n.textContent = text
  return n
}

const DEFAULT_ASSISTANT_IDENTITY = '全领域智能助手'

function assistantIdentityText() {
  const raw = state.config && typeof state.config.assistantIdentity === 'string' ? state.config.assistantIdentity.trim() : ''
  return raw || DEFAULT_ASSISTANT_IDENTITY
}

function assistantDisplayName() {
  return assistantIdentityText().split(/\r?\n/).map((s) => s.trim()).find(Boolean) || DEFAULT_ASSISTANT_IDENTITY
}

function renderAssistantIdentity() {
  const name = assistantDisplayName()
  if (!state.current?.expert && !state.pendingExpert) $('assistantHeaderName').textContent = name
  $('assistantHeaderName').title = assistantIdentityText()
  syncExpertChrome()
  updateMainButtonState()
}

function currentExpertInfo() {
  return state.current?.expert || state.pendingExpert || null
}

function syncExpertChrome() {
  const exp = currentExpertInfo()
  const head = $('assistantHeaderName')
  const badge = $('expertHeaderBadge')
  if (badge) badge.classList.toggle('hidden', !exp)
  const headerBar = $('chatHeader')
  if (headerBar) headerBar.classList.toggle('is-expert', Boolean(exp))
  if (exp) {
    if (head) head.textContent = `${exp.name} · 专家对话`
    inputEl.placeholder = `向「${exp.name}」专家直接提问或发布任务（Enter 发送，可连续追问）`
  } else {
    if (head) head.textContent = assistantDisplayName()
    inputEl.placeholder = DEFAULT_INPUT_PLACEHOLDER
  }
  updateMainButtonState()
}

function bindActivation(node, activate) {
  if (!node) return
  node.setAttribute('role', 'button')
  if (!node.hasAttribute('tabindex')) node.tabIndex = 0
  node.addEventListener('keydown', (e) => {
    if (e.target !== node || (e.key !== 'Enter' && e.key !== ' ')) return
    e.preventDefault()
    activate(e)
  })
}

function shouldCaptureFilePaste({ inComposer, modalOpen, files, text }) {
  if (!inComposer || modalOpen) return false
  if (!files || !files.length) return false
  return !String(text || '').trim()
}

function shouldResumeLivePoll({ sawDone = false, aborted = false, active = false } = {}) {
  if (sawDone || aborted) return false
  return Boolean(active)
}

async function api(path, { method = 'GET', body } = {}) {
  const verb = String(method || 'GET').toUpperCase()
  const headers = body !== undefined || (verb !== 'GET' && verb !== 'HEAD') ? { 'content-type': 'application/json' } : undefined
  const opts = { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }
  
  // 重试逻辑：网络错误时自动重试最多 3 次
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(path, opts)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`)
      return data
    } catch (err) {
      lastErr = err
      // 只在网络错误时重试，HTTP 错误不重试
      if (err.name === 'TypeError' && err.message.includes('fetch')) {
        if (attempt < 2) {
          await new Promise(r => setTimeout(r, 500 * (attempt + 1)))
          continue
        }
        // 3 次都失败，尝试拉起后端
        if (window.tyDesktop && typeof window.tyDesktop.restartServer === 'function') {
          toast('连接中断，正在重启后端服务…', 4000)
          try {
            const result = await window.tyDesktop.restartServer()
            if (result.ok) {
              toast('后端服务已重启', 3000)
              // 重试一次
              const res = await fetch(path, opts)
              const data = await res.json().catch(() => ({}))
              if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`)
              return data
            }
          } catch (restartErr) {
            console.error('重启后端失败:', restartErr)
          }
        }
      }
      throw err
    }
  }
  throw lastErr
}
let toastTimer = null
function toast(msg, ms = 2600) {
  const t = $('toast')
  t.textContent = msg
  t.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms)
}

/* ───────── 侧栏与会话 ───────── */

function nextNewDraftKey() {
  state.newDraftSeq += 1
  return 'new:' + state.newDraftSeq
}

function resizeComposerInput() {
  if (!inputEl) return
  inputEl.style.height = 'auto'
  inputEl.style.height = Math.min(180, inputEl.scrollHeight) + 'px'
}

function saveComposerDraft() {
  if (!state.currentDraftKey) state.currentDraftKey = nextNewDraftKey()
  if (!inputEl.value && !state.pendingFiles.length) {
    state.drafts.delete(state.currentDraftKey)
    return
  }
  state.drafts.set(state.currentDraftKey, { text: inputEl.value, files: state.pendingFiles.slice() })
}

function showComposerDraft(key) {
  state.currentDraftKey = key
  const d = state.drafts.get(key)
  inputEl.value = d && typeof d.text === 'string' ? d.text : ''
  state.pendingFiles = d && Array.isArray(d.files) ? d.files.slice() : []
  renderFilePreview()
  resizeComposerInput()
}

function clearSubmittedComposer(sid, draftKey, rawText, files) {
  state.drafts.delete(draftKey)
  if (!state.current || state.current.id !== sid || state.currentDraftKey !== draftKey) return
  if (inputEl.value === rawText) {
    inputEl.value = ''
    resizeComposerInput()
  }
  const sent = new Set(files || [])
  state.pendingFiles = state.pendingFiles.filter((f) => !sent.has(f))
  renderFilePreview()
  saveComposerDraft()
}

function disposeAllLiveTimers() {
  for (const entry of state.streams.values()) if (entry.live) disposeLive(entry.live)
  if (state.restoredLive) disposeLive(state.restoredLive)
}

function sessionUiSignature(s) {
  const lt = (s && s.liveTurn) || null
  return JSON.stringify(lt ? {
    active: Boolean(s.active), title: s.title || '', messages: (s.messages || []).length,
    turnId: lt.turnId || '', text: lt.text || '', reasoning: lt.reasoning || '',
    segments: lt.segments || [], audits: lt.audits || [], tools: lt.tools || [],
    pendingAsks: (lt.pendingAsks || []).map((x) => [x.callId, x.questions]),
    pendingPermissions: (lt.pendingPermissions || []).map((x) => x.requestId),
    stats: lt.stats || null,
  } : { active: Boolean(s && s.active), title: (s && s.title) || '', messages: (s && s.messages || []).length })
}

async function refreshSessions() {
  const seq = openSeq
  const out = await api('/api/sessions')
  if (seq !== openSeq) return false
  state.sessions = out.sessions || []
  renderSessionList()
  return true
}

function syncSessionTitle(sid, title) {
  const next = String(title || '').trim()
  if (!sid || !next) return false
  let changed = false
  if (state.current && state.current.id === sid && state.current.title !== next) {
    state.current.title = next
    changed = true
  }
  const item = (state.sessions || []).find((s) => s.id === sid)
  if (item && item.title !== next) {
    item.title = next
    changed = true
  }
  if (changed) renderSessionList()
  return changed
}

function isSessionRunning(s) {
  return Boolean(s && (s.active || state.streams.has(s.id)))
}

function sessionSourceBadge(s) {
  if (!s) return null
  if (s.expert && s.expert.name) {
    return { text: String(s.expert.name), cls: 's-expert-badge', title: '来源：领域专家「' + s.expert.name + '」' }
  }
  if (String(s.title || '').startsWith('[定时]')) {
    return { text: '定时', cls: 's-origin-badge', title: '来源：定时任务' }
  }
  return null
}

function renderSessionSelectBar() {
  const bar = $('sessionSelectBar')
  const inMode = Boolean(state.sessionSelectMode)
  const n = state.selectedSessionIds.size
  const toggleBtn = $('toggleSessionSelect')
  const countLabel = $('sessionCountLabel')
  if (toggleBtn) {
    toggleBtn.classList.toggle('active', inMode)
    toggleBtn.textContent = inMode ? '退出' : '多选'
  }
  if (countLabel) countLabel.classList.toggle('hidden', inMode)
  if (!bar) return
  bar.classList.toggle('hidden', !inMode)
  const countEl = $('sessionSelectedCount')
  if (countEl) countEl.textContent = '已选 ' + n
  const delBtn = $('deleteSelectedSessions')
  if (delBtn) delBtn.disabled = n === 0
}

function toggleSessionSelectMode(force) {
  state.sessionSelectMode = force === undefined ? !state.sessionSelectMode : Boolean(force)
  state.selectedSessionIds.clear()
  renderSessionSelectBar()
  renderSessionList()
}

function toggleSessionSelection(id) {
  const s = state.sessions.find((x) => x.id === id)
  if (!s) return
  if (state.selectedSessionIds.has(id)) {
    state.selectedSessionIds.delete(id)
  } else {
    if (isSessionRunning(s)) return toast('该会话正在运行，先停止再删除')
    state.selectedSessionIds.add(id)
  }
  renderSessionSelectBar()
  renderSessionList()
}

function selectAllSessions() {
  const selectable = state.sessions.filter((s) => !isSessionRunning(s)).map((s) => s.id)
  const allSelected = selectable.length > 0 && selectable.every((id) => state.selectedSessionIds.has(id))
  state.selectedSessionIds = allSelected ? new Set() : new Set(selectable)
  renderSessionSelectBar()
  renderSessionList()
}

async function deleteSelectedSessionsUI() {
  const ids = [...state.selectedSessionIds].filter((id) => state.sessions.some((s) => s.id === id) && !isSessionRunning(state.sessions.find((s) => s.id === id)))
  if (!ids.length) return toast('请先勾选要删除的会话')
  if (!confirm(`确定删除选中的 ${ids.length} 个会话？会话记录、子任务记录和归档记录都会删除，不可恢复。`)) return
  try {
    const r = await api('/api/sessions', { method: 'DELETE', body: { ids } })
    for (const id of ids) {
      state.drafts.delete('session:' + id)
      stopLivePoll(id)
    }
    const currentDeleted = Boolean(state.current && ids.includes(state.current.id))
    if (currentDeleted) {
      if (state.restoredLive) { disposeLive(state.restoredLive); state.restoredLive = null }
      state.current = null
      state.currentDraftKey = nextNewDraftKey()
      state.pendingFiles = []
      inputEl.value = ''
      renderFilePreview()
      resizeComposerInput()
    }
    state.sessionSelectMode = false
    state.selectedSessionIds.clear()
    renderSessionSelectBar()
    const fresh = await refreshSessions()
    if (currentDeleted) await newSession()
    const n = Number(r.deleted) || 0
    toast('已删除 ' + n + ' 个会话' + (r.skipped ? '，' + r.skipped + ' 个运行中已跳过' : ''), 3000)
  } catch (err) {
    toast('删除失败：' + String((err && err.message) || err), 5000)
  }
}

function renderSessionList() {
  const box = $('sessionList')
  box.innerHTML = ''
  renderSessionSelectBar()
  const countLabel = $('sessionCountLabel')
  if (countLabel) countLabel.textContent = state.sessions && state.sessions.length ? String(state.sessions.length) : ''
  for (const s of state.sessions) {
    const running = isSessionRunning(s)
    const selecting = Boolean(state.sessionSelectMode)
    const selected = state.selectedSessionIds.has(s.id)
    const item = el('div', 'session-item' + (state.current && state.current.id === s.id && !selecting ? ' active' : '') + (selecting ? ' selecting' : '') + (selecting && selected ? ' selected' : ''))
    if (selecting) {
      const cb = el('input', 's-check')
      cb.type = 'checkbox'
      cb.checked = selected
      cb.disabled = running
      cb.title = running ? '运行中的会话先停止再删除' : '勾选此会话'
      cb.onclick = (e) => { if (e) e.stopPropagation(); toggleSessionSelection(s.id) }
      item.appendChild(cb)
    } else {
      const src = sessionSourceBadge(s)
      if (src) {
        const badge = elText('span', src.cls, src.text)
        badge.title = src.title
        item.appendChild(badge)
      }
    }
    item.append(elText('span', 's-title', (s.title || '新会话') + (running ? ' · 运行中' : '')))
    bindActivation(item, () => { if (state.sessionSelectMode) toggleSessionSelection(s.id); else openSession(s.id) })
    if (!selecting) {
      if (running) {
        const stop = elText('button', 's-stop', '停止')
        stop.type = 'button'
        stop.title = '停止运行（不切换当前会话）'
        stop.onclick = async (e) => {
          e.stopPropagation()
          await stopSession(s.id, stop)
        }
        item.append(stop)
      }
      const del = elText('button', 's-del', '×')
      del.type = 'button'
      del.title = '删除会话'
      del.onclick = async (e) => {
        e.stopPropagation()
        if (running) return toast('该会话本轮还在进行，先停止再删')
        if (!confirm(`删除会话「${s.title || '新会话'}」？`)) return
        try {
          await api('/api/sessions/' + s.id, { method: 'DELETE' })
          state.drafts.delete('session:' + s.id)
          if (state.current && state.current.id === s.id) {
            stopLivePoll(s.id)
            if (state.restoredLive) { disposeLive(state.restoredLive); state.restoredLive = null }
            state.current = null
            state.currentDraftKey = nextNewDraftKey()
          }
          const fresh = await refreshSessions()
          if (!fresh) return
          if (!state.current) {
            if (state.sessions.length) await openSession(state.sessions[0].id)
            else await newSession()
          }
        } catch (err) {
          toast(String(err.message || err))
        }
      }
      item.append(del)
    }
    item.onclick = (e) => {
      if (selecting) { toggleSessionSelection(s.id); return }
      if (e.target && e.target.closest && e.target.closest('.s-del, .s-stop')) return
      openSession(s.id)
    }
    box.append(item)
  }
}

async function newSession() {
  // 只进入空白新建状态，先在本地停留；输入框真正发出第一条消息后才创建并落盘会话
  openSeq += 1
  followOutput = true
  saveComposerDraft()
  stopLivePoll()
  for (const entry of state.streams.values()) if (entry.live) disposeLive(entry.live)
  state.current = null
  state.pendingExpert = null
  const orphan = [...state.drafts.keys()].filter((key) => /^new:\d+$/.test(key)).sort((a, b) => Number(b.slice(4)) - Number(a.slice(4)))[0]
  state.currentDraftKey = orphan || nextNewDraftKey()
  resetBranchView()
  showComposerDraft(state.currentDraftKey)
  renderStored()
  syncExpertChrome()
  renderSessionList()
  syncBusy()
  inputEl.focus()
}

async function stopSession(id, btn = null) {
  const sid = String(id || '')
  if (!sid) return false
  const s = state.sessions.find((x) => x.id === sid)
  const running = Boolean(state.streams.has(sid) || (s && s.active) || (state.current && state.current.id === sid && state.current.active))
  if (!running) return false
  if (btn) { btn.disabled = true; btn.textContent = '停止中…' }
  try {
    await api(`/api/sessions/${sid}/stop`, { method: 'POST', body: {} })
    if (state.current && state.current.id === sid) {
      const live = (state.streams.get(sid) && state.streams.get(sid).live) || state.restoredLive
      closeAskCards(live, '（已停止）')
      clearLivePending(sid)
      dropPendingPermissions(sid)
      if (!state.streams.has(sid)) { state.current.active = false; syncBusy() }
    }
    if (s) s.active = false
    if (!state.streams.has(sid)) {
      renderSessionList()
      if (state.current && state.current.id === sid) setTimeout(() => { pollRunningSession(sid) }, 300)
      else setTimeout(() => { refreshSessions().catch(() => {}) }, 300)
    }
    return true
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = '停止' }
    toast(String(err.message || err))
    return false
  }
}

function stopLivePoll(id = '') {
  if (id) {
    const timer = state.livePoll.get(id)
    if (timer) clearInterval(timer)
    state.livePoll.delete(id)
    return
  }
  for (const timer of state.livePoll.values()) clearInterval(timer)
  state.livePoll.clear()
}

async function pollRunningSession(sid) {
  if (!state.current || state.current.id !== sid || state.streams.has(sid)) { stopLivePoll(sid); return }
  const mySeq = openSeq
  const pendingVer = pendingVersion(sid)
  try {
    const s = await api('/api/sessions/' + sid)
    if (mySeq !== openSeq || !state.current || state.current.id !== sid || state.streams.has(sid)) { stopLivePoll(sid); return }
    const unchanged = state.pollSig.get(sid) === sessionUiSignature(s)
    state.current = s
    syncSessionTitle(sid, s.title)
    if (!s.active || !unchanged) {
      reconcilePendingFromServer(s, pendingVer)
      if (!s.active) dropPendingPermissions(sid)
      renderStored()
    }
    syncBusy()
    if (!s.active) {
      stopLivePoll(sid)
      await refreshSessions()
    }
  } catch { /* 轮询失败保留当前画面，下个周期重试 */ }
}

function startLivePoll(sid) {
  stopLivePoll()
  const timer = setInterval(() => { pollRunningSession(sid) }, 1500)
  state.livePoll.set(sid, timer)
}

async function openSession(id) {
  const mySeq = ++openSeq
  saveComposerDraft()
  const pendingVer = pendingVersion(id)
  let s
  try {
    s = await api('/api/sessions/' + id)
  } catch (err) {
    if (mySeq === openSeq && state.current && state.current.active && !state.streams.has(state.current.id)) startLivePoll(state.current.id)
    throw err
  }
  if (mySeq !== openSeq) return false
  saveComposerDraft()
  followOutput = true
  stopLivePoll()
  for (const entry of state.streams.values()) if (entry.live) disposeLive(entry.live)
  reconcilePendingFromServer(s, pendingVer)
  if (!s.active) dropPendingPermissions(id)
  state.current = s
  state.pendingExpert = null
  if (!s.expert) state.lastMainSessionId = s.id
  state.currentDraftKey = 'session:' + id
  syncSessionTitle(id, s.title)
  syncExpertChrome()
  resetBranchView()
  showComposerDraft(state.currentDraftKey)
  renderStored()
  renderSessionList()
  syncBusy()
  if (s.active && !state.streams.has(id)) startLivePoll(id)
  return true
}

function disposeLive(live) {
  if (!live) return
  live.disposed = true
  if (live.timers) {
    for (const timer of live.timers) clearInterval(timer)
    live.timers.clear()
  }
  for (const w of live.works || []) {
    if (w) w.stopTimer()
  }
}

function restoreLiveTurn(s) {
  const lt = s && s.liveTurn
  const stream = state.streams.get(s.id)
  if (!lt && !stream) return
  const live = newLive()
  live.sid = s.id
  if (lt) {
    const work = live.ensureWork()
    if (lt.reasoning) addStepThink(work, lt.reasoning, { ms: Number(lt.reasoningMs) || 0 })
    for (const text of Array.isArray(lt.audits) ? lt.audits : []) {
      work.list.appendChild(elText('div', 'audit-line', '〔提示〕' + text))
    }
    for (const t of Array.isArray(lt.tools) ? lt.tools : []) {
      const done = t.status !== 'running'
      const resultText = String(t.result || '')
      const rec = appendStepItem(work, {
        id: t.id, name: t.name, args: t.args !== undefined ? t.args : undefined,
        resultText, done, fail: done && isBadResult(resultText, false, t.status), ms: Number(t.ms) || 0,
      })
      if (rec) {
        live.steps.set(t.id, rec)
        if (!done) rec.item.classList.add('running')
      }
      if (!done && rec) {
        work.refreshHead(t.name === 'dispatch_task' ? '等待结果中' : `正在调用 ${toolStepTitle(t.name, t.args)}…`)
      }
    }
    for (const text of Array.isArray(lt.segments) ? lt.segments : []) addStepContent(work, text, { ms: Number(lt.contentMs) || 0 })
    if (lt.text) {
      const seg = createMdBlock('md live-seg', lt.text)
      live.seg = { text: lt.text, el: seg.el, body: seg.body }
      live.turn.append(live.seg.el)
    }
    const prevTurn = live.wrap.previousElementSibling && live.wrap.previousElementSibling.querySelector('.assistant-turn')
    live.askBatch = prevTurn ? prevTurn.querySelectorAll('.ask-card').length : 0
    for (const item of pendingAsksForRestore(s.id, lt)) renderAskCard(live, item)
    for (const item of pendingPermissionsForRestore(s.id, lt)) showPermissionRequest(item, s.id)
  }
  applyReplyKeepToTurn(live.turn)
  state.restoredLive = live
  if (stream) stream.live = live
}

/* ───────── 待回答 / 待确认状态缓存与恢复 ───────── */

function pendingAskData(item) {
  const callId = String((item && item.callId) || '')
  if (!callId) return null
  const questions = normalizeQuestions(item.questions || [])
  if (!questions.length) return null
  return { callId, questions }
}

function pendingPermissionData(item) {
  if (!item || !item.requestId) return null
  return { ...item, requestId: String(item.requestId) }
}

function livePendingFor(sid) {
  let cache = state.livePending.get(sid)
  if (!cache) {
    cache = { asks: new Map(), permissions: new Map(), version: 0 }
    state.livePending.set(sid, cache)
  }
  return cache
}

function pendingVersion(sid) {
  const cache = state.livePending.get(sid)
  return cache ? cache.version : 0
}

function samePendingData(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

function rememberPendingAsk(sid, data) {
  const item = pendingAskData(data)
  if (!sid || !item) return
  const cache = livePendingFor(sid)
  const prev = cache.asks.get(item.callId)
  if (prev && samePendingData(prev, item)) return
  cache.asks.set(item.callId, item)
  cache.version += 1
}

function rememberPendingPermission(sid, data) {
  const item = pendingPermissionData(data)
  if (!sid || !item) return
  const cache = livePendingFor(sid)
  const prev = cache.permissions.get(item.requestId)
  if (prev && samePendingData(prev, item)) return
  cache.permissions.set(item.requestId, item)
  cache.version += 1
}

function forgetPendingAsk(sid, callId) {
  if (!sid || !callId) return
  const cache = state.livePending.get(sid)
  if (!cache || !cache.asks.has(String(callId))) return
  cache.asks.delete(String(callId))
  cache.version += 1
}

function forgetPendingPermission(sid, requestId) {
  if (!sid || !requestId) return
  const cache = state.livePending.get(sid)
  if (!cache || !cache.permissions.has(String(requestId))) return
  cache.permissions.delete(String(requestId))
  cache.version += 1
}

function clearLivePending(sid) {
  const cache = state.livePending.get(sid)
  if (!cache) return
  if (!cache.asks.size && !cache.permissions.size) return
  cache.asks.clear()
  cache.permissions.clear()
  cache.version += 1
}

function pendingAsksForRestore(sid, liveTurn) {
  const map = new Map()
  for (const item of (liveTurn && Array.isArray(liveTurn.pendingAsks) ? liveTurn.pendingAsks : [])) {
    const d = pendingAskData(item)
    if (d) map.set(d.callId, d)
  }
  const cache = state.livePending.get(sid)
  if (cache) for (const [callId, item] of cache.asks) map.set(callId, item)
  return [...map.values()]
}

function pendingPermissionsForRestore(sid, liveTurn) {
  const map = new Map()
  for (const item of (liveTurn && Array.isArray(liveTurn.pendingPermissions) ? liveTurn.pendingPermissions : [])) {
    const d = pendingPermissionData(item)
    if (d) map.set(d.requestId, d)
  }
  const cache = state.livePending.get(sid)
  if (cache) for (const [requestId, item] of cache.permissions) map.set(requestId, item)
  return [...map.values()]
}

function reconcilePendingFromServer(s, baseVersion = 0) {
  const sid = s && s.id
  if (!sid) return
  if (s.active === false) {
    clearLivePending(sid)
    return
  }
  const lt = s.liveTurn
  if (!lt) return
  const cache = livePendingFor(sid)
  const newer = cache.version > baseVersion
  if (Array.isArray(lt.pendingAsks)) {
    const fresh = new Map()
    for (const item of lt.pendingAsks) {
      const d = pendingAskData(item)
      if (d) fresh.set(d.callId, d)
    }
    if (newer) for (const [callId, item] of cache.asks) fresh.set(callId, item)
    cache.asks = fresh
  }
  if (Array.isArray(lt.pendingPermissions)) {
    const fresh = new Map()
    for (const item of lt.pendingPermissions) {
      const d = pendingPermissionData(item)
      if (d) fresh.set(d.requestId, d)
    }
    if (newer) for (const [requestId, item] of cache.permissions) fresh.set(requestId, item)
    cache.permissions = fresh
    permQueue = permQueue.filter((q) => q.sid !== sid || fresh.has(q.data.requestId))
    if (permReq && permReq.sid === sid && !fresh.has(permReq.requestId)) closePermModal(sid)
  }
  cache.version += 1
}

/* ───────── 已存消息渲染 ───────── */

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result || ''))
    r.onerror = () => reject(new Error('读取文件失败'))
    r.readAsDataURL(file)
  })
}

function fileExt(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''))
  return m ? m[1].toUpperCase() : 'FILE'
}

function formatFileSize(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}

function isImageAttachment(name, mime) {
  const m = String(mime || '').toLowerCase()
  return m.startsWith('image/') || IMAGE_EXT_RE.test(String(name || ''))
}

function canPreviewImage(name, mime) {
  const m = String(mime || '').toLowerCase()
  if (m && !PREVIEW_IMAGE_TYPES.has(m)) return false
  return m.startsWith('image/') || IMAGE_EXT_RE.test(String(name || ''))
}

function fileBadge(name) {
  return elText('span', 'file-ext', fileExt(name))
}

function clearLiveUrls() {
  const keep = new Set(state.pendingFiles.map((f) => f.previewUrl))
  for (const u of state.liveUrls) {
    if (keep.has(u)) continue
    try { URL.revokeObjectURL(u) } catch { /* 忽略 */ }
  }
  state.liveUrls = state.liveUrls.filter((u) => keep.has(u))
}

function addFiles(fileList) {
  const files = [...(fileList || [])].filter(Boolean)
  if (!files.length) return
  const room = MAX_FILES - state.pendingFiles.length
  if (room <= 0) return toast(`一次最多发送 ${MAX_FILES} 个附件`)
  if (files.length > room) toast(`一次最多 ${MAX_FILES} 个附件，已只加入前 ${room} 个`)
  for (const f of files.slice(0, room)) {
    if (f.size > MAX_FILE_BYTES) {
      toast(`文件过大（单个不超过 ${MAX_FILE_BYTES / 1024 / 1024}MB）：${f.name || '文件'}`)
      continue
    }
    const name = f.name || '未命名文件'
    const mime = f.type || ''
    state.pendingFiles.push({ file: f, name, mime, size: f.size, previewUrl: URL.createObjectURL(f), image: canPreviewImage(name, mime) })
  }
  renderFilePreview()
  saveComposerDraft()
}

function renderFilePreview() {
  const box = $('imgPreview')
  if (!box) return
  box.innerHTML = ''
  box.classList.toggle('hidden', !state.pendingFiles.length)
  state.pendingFiles.forEach((f, i) => {
    const wrap = el('div', 'pending-file')
    wrap.title = `${f.name}（${formatFileSize(f.size)}）`
    if (f.image) {
      const img = document.createElement('img')
      img.className = 'pending-file-thumb'
      img.src = f.previewUrl
      img.alt = f.name
      img.onerror = () => { img.replaceWith(fileBadge(f.name)) }
      wrap.append(img)
    } else {
      wrap.append(fileBadge(f.name))
    }
    wrap.append(elText('span', 'pending-file-name', f.name), elText('span', 'pending-file-size', formatFileSize(f.size)))
    const rm = elText('button', 'pending-file-rm', '×')
    rm.type = 'button'
    rm.title = '移除这个附件'
    rm.onclick = () => {
      const [removed] = state.pendingFiles.splice(i, 1)
      if (removed) { try { URL.revokeObjectURL(removed.previewUrl) } catch { /* 忽略 */ } }
      renderFilePreview()
      saveComposerDraft()
    }
    wrap.append(rm)
    box.append(wrap)
  })
}

let imgViewerReturnFocus = null

function closeImageViewer() {
  const v = $('imgViewer')
  if (!v || v.classList.contains('hidden')) return
  v.classList.add('hidden')
  const target = imgViewerReturnFocus
  imgViewerReturnFocus = null
  restoreFocus(target)
}

function openImageViewer(src) {
  const v = $('imgViewer')
  if (!v) return
  if (v.classList.contains('hidden')) imgViewerReturnFocus = document.activeElement || null
  v.querySelector('img').src = src
  v.classList.remove('hidden')
  restoreFocus(v)
}

function normalizeDisplayAttachments(list) {
  const out = []
  for (const a of Array.isArray(list) ? list : []) {
    if (typeof a === 'string') {
      const m = /^data:([^;,]+)/.exec(a)
      out.push({ name: '图片', mime: m ? m[1] : 'image/*', size: 0, url: a })
    } else if (a && typeof a === 'object') {
      const url = a.url || a.dataUrl || ''
      if (url) out.push({ name: a.name || '附件', mime: a.mime || '', size: a.size || 0, url })
    }
  }
  return out
}

function appendUser(text, attachments = []) {
  const wrap = el('div', 'msg user')
  const list = normalizeDisplayAttachments(attachments)
  const imgs = list.filter((a) => canPreviewImage(a.name, a.mime))
  const docs = list.filter((a) => !imgs.includes(a))
  if (imgs.length) {
    const grid = el('div', 'bubble-imgs')
    for (const a of imgs) {
      const img = document.createElement('img')
      img.src = a.url
      img.alt = a.name || '发送的图片'
      img.loading = 'lazy'
      img.onclick = () => openImageViewer(a.url)
      grid.append(img)
    }
    wrap.append(grid)
  }
  if (docs.length) {
    const box = el('div', 'bubble-files')
    for (const a of docs) {
      const link = el('a', 'bubble-file')
      link.href = a.url
      link.download = a.name || ''
      link.rel = 'noopener'
      link.title = `下载 ${a.name}`
      link.append(fileBadge(a.name), elText('span', 'bubble-file-name', a.name), elText('span', 'bubble-file-size', formatFileSize(a.size)))
      box.append(link)
    }
    wrap.append(box)
  }
  if (text) wrap.append(elText('div', 'bubble', text))
  msgBox.append(wrap)
}

function storedAttachments(m, sid) {
  const out = []
  if (Array.isArray(m.images)) for (const url of m.images) out.push({ name: '图片', mime: 'image/*', url })
  if (Array.isArray(m.attachments)) {
    for (const a of m.attachments) {
      if (!a || !a.file) continue
      out.push({ name: a.name || '附件', mime: a.mime || '', size: a.size || 0, url: `/api/sessions/${encodeURIComponent(sid)}/attachments/${encodeURIComponent(a.file)}` })
    }
  }
  return out
}

const DEFAULT_UI_PREFS = { showUsage: true, stepDetail: 'detailed', replyKeep: 'all', themeTransparency: 25 }
function uiPrefs() {
  return { ...DEFAULT_UI_PREFS, ...((state.config && state.config.ui) || {}) }
}

const THEME_TRANSPARENCY_MAX = 80
function clampThemeTransparency(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(THEME_TRANSPARENCY_MAX, Math.max(0, Math.round(n))) : DEFAULT_UI_PREFS.themeTransparency
}
function applyTheme(value = uiPrefs().themeTransparency) {
  const pct = clampThemeTransparency(value)
  // 默认 25% 对应原观感（倍数 1），0% 完全不透明，越大越透出星空与旋转阴阳鱼
  document.documentElement.style.setProperty('--theme-k', ((1 - pct / 100) / (1 - DEFAULT_UI_PREFS.themeTransparency / 100)).toFixed(4))
  const slider = $('uiThemeTransparency')
  if (slider) slider.value = String(pct)
  const label = $('uiThemePercent')
  if (label) label.textContent = pct + '%'
}

function argSummary(args) {
  if (typeof args === 'string') {
    const s = args.trim()
    if (!s) return ''
    try { args = JSON.parse(s) } catch { return s.slice(0, 60) }
  }
  if (!args || typeof args !== 'object') return ''
  for (const k of ['query', 'path', 'dir', 'contains', 'body', 'item', 'name', 'file', 'url', 'pattern']) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 60)
  }
  if (Array.isArray(args.questions) && args.questions.length) {
    const q = args.questions.map((x) => x && (x.question || x.text) || '').filter(Boolean).join(' / ')
    if (q) return q.slice(0, 60)
  }
  const keys = Object.keys(args)
  if (!keys.length) return ''
  return keys.slice(0, 2).map((k) => `${k}: ${typeof args[k] === 'object' ? JSON.stringify(args[k]) : String(args[k])}`).join('，').slice(0, 60)
}

const TOOL_LABELS = { dispatch_task: '派单', resume_subtask: '继续子任务', read_file: '读文件', list_files: '列目录', write_file: '写文件', delete_file: '删除文件', run_powershell: '终端', computer: '电脑', web_search: '网络搜索', web_fetch: '读网页', ask_user_question: '提问', tool_manager: '自我进化', load_tools: '加载工具' }
function webBrief(args) {
  let a = args
  if (typeof a === 'string') { try { a = JSON.parse(a || '{}') } catch { a = {} } }
  if (!a || typeof a !== 'object') return ''
  return String(a.query || a.url || '').replace(/\s+/g, ' ').trim().slice(0, 60)
}
function termCommand(args) {
  let a = args
  if (typeof a === 'string') { try { a = JSON.parse(a || '{}') } catch { a = {} } }
  if (!a || typeof a !== 'object') return ''
  return String(a.command || '').replace(/\s+/g, ' ').trim().slice(0, 60)
}
function computerBrief(args) {
  let a = args
  if (typeof a === 'string') { try { a = JSON.parse(a || '{}') } catch { a = {} } }
  if (!a || typeof a !== 'object') return ''
  const action = String(a.action || '')
  if (!action) return ''
  const parts = [action]
  if (action === 'record') {
    if (a.durationSec) parts.push(`${a.durationSec}秒`)
    return parts.join(' ')
  }
  if (a.x !== undefined && a.y !== undefined) parts.push(action === 'drag' ? `(${a.x},${a.y})→(${a.toX},${a.toY})` : `(${a.x},${a.y})`)
  if (a.title) parts.push(String(a.title).slice(0, 24))
  else if (a.target) parts.push(String(a.target).slice(0, 36))
  else if (a.text) parts.push(String(a.text).replace(/\s+/g, ' ').slice(0, 24))
  else if (a.keys) parts.push(String(a.keys).slice(0, 24))
  return parts.join(' ')
}
function toolStepTitle(name, args) {
  const rawName = String(name || '')
  if (rawName.startsWith('【')) {
    const end = rawName.indexOf('】')
    if (end > 0) {
      const base = rawName.slice(end + 1)
      if (base === 'run_powershell') {
        const cmd = termCommand(args)
        return rawName.slice(0, end + 1) + '终端' + (cmd ? ' · ' + cmd : '')
      }
      if (base === 'computer') {
        const brief = computerBrief(args)
        return rawName.slice(0, end + 1) + '电脑' + (brief ? ' · ' + brief : '')
      }
      if (base === 'web_search' || base === 'web_fetch') {
        const brief = webBrief(args)
        const label = TOOL_LABELS[base]
        return rawName.slice(0, end + 1) + label + (brief ? ' · ' + brief : '')
      }
      const baseLabel = TOOL_LABELS[base]
      if (baseLabel) {
        let brief = ''
        if (base === 'tool_manager') {
          let a = args
          if (typeof a === 'string') { try { a = JSON.parse(a || '{}') } catch { a = {} } }
          brief = String((a && a.action) || '').trim()
        }
        return rawName.slice(0, end + 1) + baseLabel + (brief ? ' · ' + brief : '')
      }
    }
    return rawName
  }
  if (name === 'run_powershell') {
    const cmd = termCommand(args)
    return cmd ? '终端 · ' + cmd : '终端'
  }
  if (name === 'computer') {
    const brief = computerBrief(args)
    return brief ? '电脑 · ' + brief : '电脑'
  }
  if (name === 'web_search' || name === 'web_fetch') {
    const brief = webBrief(args)
    return TOOL_LABELS[name] + (brief ? ' · ' + brief : '')
  }
  if (name === 'resume_subtask') {
    let a = args
    if (typeof a === 'string') { try { a = JSON.parse(a || '{}') } catch { a = {} } }
    if (!a || typeof a !== 'object') a = {}
    const dom = String(a.domain || '').trim()
    const title = String(a.title || '').trim()
    return '继续子任务 → ' + [dom, title].filter(Boolean).join(' · ').slice(0, 70)
  }
  if (name === 'dispatch_task') {
    let a = args
    if (typeof a === 'string') { try { a = JSON.parse(a || '{}') } catch { a = {} } }
    if (!a || typeof a !== 'object') a = {}
    const dom = String(a.domain || '').trim()
    const title = String(a.title || '').trim()
    return '派单 → ' + [dom, title].filter(Boolean).join(' · ').slice(0, 70)
  }
  const tool = TOOL_LABELS[name] || name || '工具调用'
  const brief = argSummary(args)
  return brief ? `${tool} · ${brief}` : tool
}

function makeThinkIcon() {
  const wrap = el('span', 'step-think-icon')
  wrap.setAttribute('aria-hidden', 'true')
  const dragon = el('img', 'step-think-dragon')
  dragon.src = '/dragon-ring.png?v=7'
  dragon.alt = ''
  const taiji = el('img', 'step-think-taiji')
  taiji.src = '/brand.png'
  taiji.alt = ''
  wrap.append(dragon, taiji)
  return wrap
}
function formatArgsText(args) {
  if (args === undefined || args === null) return ''
  if (typeof args === 'string') {
    try { return JSON.stringify(JSON.parse(args), null, 2) } catch { return args }
  }
  try { return JSON.stringify(args, null, 2) } catch { return String(args) }
}

function fmtInt(n) {
  return (Number(n) || 0).toLocaleString('en-US')
}

function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0)
  const s = n / 1000
  if (s < 60) return s.toFixed(1) + ' s'
  return formatLargeDuration(Math.floor(n / 1000))
}

function formatLargeDuration(totalSec) {
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60)
    const sec = totalSec % 60
    return sec ? `${m} 分 ${sec} 秒` : `${m} 分`
  }
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`
}

function formatStepMs(ms) {
  const n = Math.max(0, Number(ms) || 0)
  if (n < 1000) return Math.round(n) + ' ms'
  const totalSec = Math.floor(n / 1000)
  if (totalSec < 60) return (Math.floor(n / 10) / 100).toFixed(2) + ' s'
  return formatLargeDuration(totalSec)
}

function formatPerfTokens(n) {
  const v = Number(n) || 0
  if (v >= 1e6) return (v / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K'
  return String(Math.round(v))
}

function cacheHitPercent(inputTokens, cacheReadTokens) {
  const input = Number(inputTokens) || 0
  const cached = Number(cacheReadTokens) || 0
  if (!(input > 0) && !(cached > 0)) return null
  const denom = input > 0 ? input : cached
  return Math.min(100, Math.max(0, cached / denom * 100))
}

function contextUsageText(p) {
  const used = Number(p && p.contextTokens) || 0
  const win = Number(p && p.contextWindow) || Number(state.config && state.config.resolved && state.config.resolved.contextWindow) || 0
  if (!(used > 0) || !(win > 0)) return ''
  return `${formatPerfTokens(used)} / ${formatPerfTokens(win)} tok (${(used / win * 100).toFixed(1)}%)`
}

function speedText(outputTokens, genMs) {
  const out = Number(outputTokens) || 0
  const sec = (Number(genMs) || 0) / 1000
  if (!(out > 0) || !(sec > 0)) return ''
  return (out / Math.max(0.2, sec)).toFixed(1) + ' tok/s'
}

function formatPerfSegments(p) {
  if (!p) return []
  const segs = []
  if (p.inputTokens || p.outputTokens) segs.push(['输入', formatPerfTokens(p.inputTokens) + ' tok'], ['输出', formatPerfTokens(p.outputTokens) + ' tok'])
  if (p.cacheReadTokens) segs.push(['缓存读取', formatPerfTokens(p.cacheReadTokens) + ' tok'])
  const hit = cacheHitPercent(p.inputTokens, p.cacheReadTokens)
  if (hit !== null) segs.push(['缓存命中', hit.toFixed(1) + '%'])
  if (p.turn) segs.push(['轮次', fmtInt(p.turn)])
  if (p.steps) segs.push(['步数', fmtInt(p.steps) + ' 步'])
  if (p.durationMs) segs.push(['用时', formatDuration(p.durationMs)])
  if (p.ttftMs) segs.push(['首字', p.ttftMs < 1000 ? Math.round(p.ttftMs) + ' ms' : (p.ttftMs / 1000).toFixed(1) + ' s'])
  const genMs = Number(p.genMs) > 0 ? Number(p.genMs) : (p.durationMs ? Math.max(200, Number(p.durationMs) - (Number(p.ttftMs) || 0)) : 0)
  const speed = speedText(p.outputTokens, genMs)
  if (speed) segs.push(['速度', speed])
  const ctx = contextUsageText(p)
  if (ctx) segs.push(['上下文', ctx])
  return segs
}

function sessionTotals(extra) {
  const sum = { turns: 0, steps: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, durationMs: 0, genMs: 0, modelCalls: 0, contextTokens: 0, contextWindow: 0 }
  let lastInput = 0
  const add = (p) => {
    if (!p) return
    sum.turns += 1
    sum.steps += Number(p.steps) || 0
    sum.inputTokens += Number(p.inputTokens) || 0
    sum.outputTokens += Number(p.outputTokens) || 0
    sum.cacheReadTokens += Number(p.cacheReadTokens) || 0
    sum.cacheCreationTokens += Number(p.cacheCreationTokens) || 0
    sum.durationMs += Number(p.durationMs) || 0
    sum.genMs += Number(p.genMs) > 0 ? Number(p.genMs) : Math.max(0, (Number(p.durationMs) || 0) - (Number(p.ttftMs) || 0))
    sum.modelCalls += Number(p.modelCalls) || 0
    if (Number(p.inputTokens)) lastInput = Number(p.inputTokens) || 0
    if (Number(p.contextTokens)) sum.contextTokens = Number(p.contextTokens) || 0
    if (Number(p.contextWindow)) sum.contextWindow = Number(p.contextWindow) || 0
  }
  const cur = state.current
  const seen = new Set()
  const consume = (p) => {
    if (!p || seen.has(p)) return
    seen.add(p)
    add(p)
  }
  const msgs = (cur && cur.messages) || []
  const usageTurns = cur && Array.isArray(cur.usageTurns) ? cur.usageTurns : null
  if (usageTurns && usageTurns.length) {
    for (const p of usageTurns) consume(p)
  } else {
    for (const m of msgs) {
      if (m && m.stats && !m.stats.live) consume(m.stats)
    }
  }
  if (cur && Array.isArray(cur.extraStats)) for (const p of cur.extraStats) consume(p)
  if (extra) consume(extra)
  if (!sum.contextTokens && lastInput) sum.contextTokens = lastInput
  if (!sum.contextWindow) sum.contextWindow = Number(state.config && state.config.resolved && state.config.resolved.contextWindow) || 0
  sum.totalTokens = sum.inputTokens + sum.outputTokens
  return sum
}

function rememberTurnStats(sid, stats) {
  const cur = state.current
  if (!stats || !cur || cur.id !== sid) return
  if (!Array.isArray(cur.extraStats)) cur.extraStats = []
  if (!cur.extraStats.includes(stats)) cur.extraStats.push(stats)
}

function updateSessionUsage(liveStats) {
  const box = $('sessionUsage')
  if (!box) return
  clearNodeChildren(box)
  if (!uiPrefs().showUsage) {
    box.classList.add('hidden')
    return
  }
  const s = sessionTotals(liveStats)
  const hit = cacheHitPercent(s.inputTokens, s.cacheReadTokens)
  const segs = [
    ['总用量', formatPerfTokens(s.totalTokens) + ' tok', true],
    ['输入', formatPerfTokens(s.inputTokens) + ' tok'],
    ['输出', formatPerfTokens(s.outputTokens) + ' tok'],
    ['缓存读取', formatPerfTokens(s.cacheReadTokens) + ' tok'],
    ['缓存命中', hit !== null ? hit.toFixed(1) + '%' : '—'],
  ]
  if (s.turns) {
    segs.push(['轮次', fmtInt(s.turns)], ['步数', fmtInt(s.steps)])
  }
  if (s.modelCalls) segs.push(['模型调用', fmtInt(s.modelCalls) + ' 次'])
  if (s.durationMs) segs.push(['用时', formatDuration(s.durationMs)])
  const speed = speedText(s.outputTokens, s.genMs)
  if (speed) segs.push(['速度', speed])
  const ctxUsage = contextUsageText(s)
  if (ctxUsage) segs.push(['上下文', ctxUsage])
  box.appendChild(elText('span', 'session-usage-tag', '本会话累计'))
  for (const [k, v, isTotal] of segs) {
    const item = el('span', 'usage-item')
    item.append(elText('span', 'usage-k', k), elText('b', 'usage-v' + (isTotal ? ' usage-total' : ''), v))
    box.appendChild(item)
  }
  const nonCachedInput = Math.max(0, s.inputTokens - s.cacheReadTokens)
  box.title = `本会话累计模型用量（含子助手派单消耗）\n总用量 = 输入 + 输出；非缓存输入 ${fmtInt(nonCachedInput)} tok` +
    (s.cacheCreationTokens ? `；缓存写入 ${fmtInt(s.cacheCreationTokens)} tok` : '') + '。速度 = 输出 token ÷ 各次模型生成耗时之和（只算首字到结束，不含工具与命令等待）；模型下拉菜单与单条回复下方另有单轮性能条。'
  box.classList.remove('hidden')
}

function appendPerfBar(parent, stats) {
  if (!uiPrefs().showUsage || !stats) return null
  const segs = formatPerfSegments(stats)
  if (!segs.length) return null
  const bar = el('div', 'perf-usage')
  for (const [k, v] of segs) {
    const s = el('span')
    s.append(k + ' ', elText('b', '', v))
    bar.appendChild(s)
  }
  parent.appendChild(bar)
  return bar
}

let activeWorkStep = null

function syncWorkPanelHead(step) {
  const panel = $('workPanel')
  if (!panel || !panel._ui || activeWorkStep !== step) return
  const b = step.getBadge()
  panel._ui.badge.className = b.cls || 'step-badge'
  panel._ui.badge.textContent = b.text
  const icon = step.getIcon ? step.getIcon() : ''
  panel._ui.icon.hidden = !icon
  panel._ui.title.textContent = step.getTitle()
  panel._ui.ms.textContent = step.getMs()
}

function ensureWorkPanel() {
  let panel = $('workPanel')
  if (panel) return panel
  panel = el('aside', 'work-panel')
  panel.id = 'workPanel'
  panel.setAttribute('aria-label', '步骤详情')
  const head = el('div', 'work-panel-head')
  const icon = makeThinkIcon()
  icon.hidden = true
  const badge = elText('span', 'step-badge', '')
  const title = elText('span', 'work-panel-title', '')
  const ms = elText('span', 'work-panel-ms', '')
  const close = elText('button', 'work-panel-close', '×')
  close.type = 'button'
  close.title = '关闭'
  close.onclick = closeWorkPanel
  head.append(icon, badge, title, ms, close)
  const body = el('div', 'work-panel-body')
  panel.append(head, body)
  panel._ui = { icon, badge, title, ms, body }
  document.body.appendChild(panel)
  return panel
}

function closeWorkPanel() {
  const panel = $('workPanel')
  if (!panel) return
  if (activeWorkStep) {
    activeWorkStep.item.classList.remove('active')
    if (activeWorkStep.detail.parentNode !== activeWorkStep.item) activeWorkStep.item.appendChild(activeWorkStep.detail)
  }
  activeWorkStep = null
  panel.remove()
}

function openWorkStep(step) {
  const panel = ensureWorkPanel()
  const ui = panel._ui
  if (activeWorkStep) {
    activeWorkStep.item.classList.remove('active')
    if (activeWorkStep.detail.parentNode !== activeWorkStep.item) activeWorkStep.item.appendChild(activeWorkStep.detail)
  }
  activeWorkStep = step
  step.item.classList.add('active')
  ui.body.replaceChildren(step.detail)
  syncWorkPanelHead(step)
}

function createStepTimer(work, head, { ms = 0, running = false, startedAt = 0 } = {}) {
  const span = elText('span', 'step-ms', '')
  head.appendChild(span)
  const record = {
    span, startedAt: 0, endedAt: 0, running: false,
    tick(now) {
      if (this.running) this.span.textContent = formatStepMs(Math.max(0, now - this.startedAt))
    },
    start(at = Date.now()) {
      this.startedAt = Number(at) || Date.now()
      this.running = true
      this.span.textContent = formatStepMs(0)
      work.activeSteps.add(this)
      work.startTimer()
      this.tick(Date.now())
    },
    finish(v) {
      const hasV = v !== undefined && v !== null && Number.isFinite(Number(v)) && Number(v) > 0
      const end = hasV ? Number(v) : (this.running ? Math.max(0, Date.now() - this.startedAt) : 0)
      this.running = false
      this.endedAt = end
      work.activeSteps.delete(this)
      this.span.textContent = end > 0 || hasV ? formatStepMs(end) : ''
    },
  }
  if (running) record.start(startedAt || Date.now())
  else if (Number(ms) > 0) record.finish(Number(ms))
  return record
}

function createWorkBox(turnEl, { open = false } = {}) {
  const box = el('div', 'work-steps' + (open ? '' : ' collapsed') + (uiPrefs().stepDetail === 'simple' ? ' simple' : ''))
  const summary = el('div', 'ws-head')
  summary.title = '点击折叠或展开工作步骤'
  const toggle = () => {
    box.classList.toggle('collapsed')
    summary.setAttribute('aria-expanded', String(!box.classList.contains('collapsed')))
  }
  summary.onclick = toggle
  bindActivation(summary, toggle)
  summary.setAttribute('aria-expanded', String(open))
  const titleSpan = elText('span', 'ws-title', '工作步骤')
  const subSpan = elText('span', 'ws-sub', '')
  const timeSpan = elText('span', 'ws-time', '')
  summary.append(titleSpan, subSpan, timeSpan)
  const list = el('div', 'work-list')
  box.append(summary, list)
  // 按消息时间顺序追加到当前末尾；提问批次的折叠块由调用处挪到回答之后，不再统一置顶。
  turnEl.appendChild(box)

  const stateObj = { root: box, summary, subSpan, timeSpan, list, toolCount: 0, thinkCount: 0, contentCount: 0, failCount: 0, activeDispatch: 0, startAt: Date.now(), timer: null, activeSteps: new Set() }
  stateObj.tick = () => {
    const now = Date.now()
    stateObj.timeSpan.textContent = formatDuration(now - stateObj.startAt)
    for (const rec of stateObj.activeSteps) rec.tick(now)
  }
  stateObj.startTimer = () => {
    if (stateObj.timer) return
    stateObj.tick()
    stateObj.timer = setInterval(stateObj.tick, 100)
  }
  stateObj.stopTimer = () => {
    if (!stateObj.timer) return
    clearInterval(stateObj.timer)
    stateObj.timer = null
  }
  stateObj.refreshHead = (runningText) => {
    const parts = []
    if (stateObj.toolCount) parts.push(`${stateObj.toolCount} 次工具`)
    if (stateObj.thinkCount) parts.push(`${stateObj.thinkCount} 段思考`)
    if (stateObj.contentCount) parts.push(`${stateObj.contentCount} 段正文`)
    if (stateObj.failCount) parts.push(`${stateObj.failCount} 次报错`)
    if (!runningText && stateObj.activeDispatch > 0) runningText = '等待结果中'
    subSpan.textContent = runningText ? ' · ' + runningText : (parts.length ? ' · ' + parts.join(' · ') : '')
    if (runningText) box.classList.add('running')
    box.classList.toggle('has-fail', stateObj.failCount > 0)
  }
  return stateObj
}

function addStepThink(work, text, { streaming = false, ms = 0 } = {}) {
  work.thinkCount += 1
  const item = el('div', 'step-item' + (streaming ? ' running' : '') + ' step-think')
  const head = el('div', 'step-head')
  head.append(makeThinkIcon(), elText('span', 'step-badge', streaming ? '思考中' : '思考'), elText('span', 'step-name', '思考过程'))
  const timer = createStepTimer(work, head, { ms, running: streaming })
  const detail = el('div', 'step-detail')
  const pre = elText('pre', 'step-code', text || '')
  detail.appendChild(pre)
  item.append(head, detail)
  work.list.appendChild(item)
  pre._stepTimer = timer
  const record = {
    item, detail,
    getBadge: () => ({ text: item.classList.contains('running') ? '思考中' : '思考', cls: 'step-badge' }),
    getTitle: () => '思考过程',
    getIcon: () => 'think',
    getMs: () => timer.span.textContent,
  }
  item.addEventListener('click', () => openWorkStep(record))
  bindActivation(item, () => openWorkStep(record))
  work.refreshHead(streaming ? '正在思考…' : '')
  return pre
}

function addStepContent(work, text, { ms = 0 } = {}) {
  const raw = String(text || '').trim()
  if (!raw) return null
  work.contentCount += 1
  const item = el('div', 'step-item step-content')
  const head = el('div', 'step-head')
  const preview = raw.replace(/\s+/g, ' ').slice(0, 80)
  head.append(elText('span', 'step-badge', '正文'), elText('span', 'step-name', preview))
  const timer = createStepTimer(work, head, { ms })
  const detail = el('div', 'step-detail')
  const body = el('div', 'md-body step-md')
  body.innerHTML = renderMarkdown(raw)
  detail.appendChild(body)
  item.append(head, detail)
  work.list.appendChild(item)
  const record = {
    item, detail,
    getBadge: () => ({ text: '正文', cls: 'step-badge' }),
    getTitle: () => preview,
    getIcon: () => '',
    getMs: () => timer.span.textContent,
  }
  item.addEventListener('click', () => openWorkStep(record))
  bindActivation(item, () => openWorkStep(record))
  work.refreshHead()
  return item
}

const TOOL_FAILURE_PREFIX = /^(?:尚未获得用户确认|工具执行出错|工具参数不是合法 JSON|电脑操控失败|网页抓取失败|网络搜索失败|读取失败|写入被拒绝|查看被拒绝|删除失败|彻底删除失败|移入回收站失败|删除被拒绝|永久删除被拒绝|执行失败|创建自定义工具失败|自定义工具 .* 执行失败|派单失败|子任务未正常完成|文件过大|目录不存在|文件不存在|路径不存在|路径不合法|权限不足|未知工具|子领域只能使用|已拒绝)/

function isBadResult(text, interrupted = false, status = '') {
  if (interrupted) return true
  if (status === 'fail' || status === 'error') return true
  return TOOL_FAILURE_PREFIX.test(String(text || '').trimStart())
}

function appendStepItem(work, { id, name, args, argsRaw, resultText, done = false, fail = false, ms = 0 }) {
  work.toolCount += 1
  const item = el('div', 'step-item ' + (done ? (fail ? 'fail' : 'done') : 'running'))
  item.dataset.stepId = id || ''
  const stepTitle = toolStepTitle(name, args !== undefined ? args : argsRaw)
  const head = el('div', 'step-head')
  const badge = elText('span', 'step-badge', done ? (fail ? '失败' : '完成') : '执行中')
  head.append(badge, elText('span', 'step-name', stepTitle))
  const timer = createStepTimer(work, head, { ms, running: !done })
  item.appendChild(head)

  const detail = el('div', 'step-detail')
  const argsText = formatArgsText(args !== undefined ? args : argsRaw)
  if (argsText) {
    const aWrap = el('div')
    aWrap.append(elText('div', 'step-sub-label', '调用参数'), elText('pre', 'step-code', argsText))
    detail.appendChild(aWrap)
  }
  let resultPre = null
  let expandBtn = null
  const renderResultInto = (txt, isBad) => {
    if (!resultPre) {
      const rWrap = el('div')
      resultPre = elText('pre', 'step-code', '')
      rWrap.append(elText('div', 'step-sub-label', '返回结果'), resultPre)
      detail.appendChild(rWrap)
    }
    const full = String(txt || '')
    const LIMIT = 700
    if (expandBtn) expandBtn.remove()
    if (full.length > LIMIT) {
      let expanded = false
      const apply = () => { resultPre.textContent = expanded ? full : full.slice(0, LIMIT) + `…\n（已省略 ${full.length - LIMIT} 字）` }
      apply()
      expandBtn = elText('button', 'step-expand', `展开全文（共 ${fmtInt(full.length)} 字）`)
      expandBtn.type = 'button'
      expandBtn.onclick = () => { expanded = !expanded; apply(); expandBtn.textContent = expanded ? '收起' : `展开全文（共 ${fmtInt(full.length)} 字）` }
      detail.appendChild(expandBtn)
    } else {
      resultPre.textContent = full
    }
    resultPre.style.color = isBad ? 'var(--warn)' : ''
  }
  if (done || resultText !== undefined) renderResultInto(resultText || '', fail)
  item.appendChild(detail)
  work.list.appendChild(item)
  if (done && fail) work.failCount += 1
  const isDispatch = name === 'dispatch_task'
  let dispatchCounted = false
  if (!done && isDispatch) {
    work.activeDispatch = (Number(work.activeDispatch) || 0) + 1
    dispatchCounted = true
  }
  work.refreshHead(done ? '' : (isDispatch ? '等待结果中' : `正在调用 ${stepTitle}…`))
  const record = {
    item, detail,
    getBadge: () => ({ text: badge.textContent, cls: badge.className }),
    getTitle: () => stepTitle,
    getIcon: () => '',
    getMs: () => timer.span.textContent,
  }
  item.addEventListener('click', () => openWorkStep(record))
  bindActivation(item, () => openWorkStep(record))

  return {
    item, badge, msSpan: timer.span,
    finish({ result, preview, ms: endMs, interrupted, status }) {
      const txt = result !== undefined && result !== '' ? result : (preview || '')
      const bad = fail || isBadResult(txt, interrupted, status)
      if (bad) work.failCount += 1
      if (dispatchCounted) {
        dispatchCounted = false
        work.activeDispatch = Math.max(0, (Number(work.activeDispatch) || 0) - 1)
      }
      item.classList.remove('running')
      item.classList.add(bad ? 'fail' : 'done')
      badge.textContent = interrupted ? '已中断' : (bad ? '报错' : '完成')
      timer.finish(Number(endMs) > 0 ? Number(endMs) : undefined)
      renderResultInto(txt, bad)
      work.refreshHead()
      syncWorkPanelHead(record)
    },
  }
}

function applyReplyKeepToTurn(turnEl) {
  if (!turnEl) return
  const keep = uiPrefs().replyKeep
  const mds = [...turnEl.querySelectorAll(':scope > .md')].filter((m) => !m.classList.contains('md-hidden'))
  mds.forEach((m, idx) => {
    const shouldHide = keep === 'final' && idx < mds.length - 1
    m.classList.toggle('reply-dim', shouldHide)
  })
}

function finishLiveSteps(work) {
  if (!work || !work.activeSteps) return
  for (const rec of [...work.activeSteps]) rec.finish()
}

function maybeCollapseWork(work) {
  if (!work) return
  if (work.toolCount === 0 && work.thinkCount === 0 && (Number(work.contentCount) || 0) === 0 && !work.list.children.length) {
    work.stopTimer()
    work.root.remove()
    return
  }
  finishLiveSteps(work)
  work.root.classList.remove('running')
  work.stopTimer()
  work.timeSpan.textContent = formatDuration(Date.now() - work.startAt)
  work.refreshHead()
}

function finishStoredWork(work) {
  if (!work) return
  work.root.classList.remove('running')
  work.stopTimer()
  work.refreshHead()
}

function appendGlobalWorkStats(turnEl, works) {
  const list = (works || []).filter(Boolean)
  const tools = list.reduce((n, w) => n + (Number(w.toolCount) || 0), 0)
  const thinks = list.reduce((n, w) => n + (Number(w.thinkCount) || 0), 0)
  const contents = list.reduce((n, w) => n + (Number(w.contentCount) || 0), 0)
  const fails = list.reduce((n, w) => n + (Number(w.failCount) || 0), 0)
  if (!tools && !thinks && !contents) return null
  const box = el('div', 'work-total')
  box.title = '本轮全局统计'
  box.append(
    elText('span', 'ws-title', '工作步骤'),
    elText('span', 'ws-sub', ` · ${tools} 次工具 · ${thinks} 段思考` + (contents ? ` · ${contents} 段正文` : '') + (fails ? ` · ${fails} 次报错` : '')),
  )
  turnEl.appendChild(box)
  return box
}

function addThinking(parent, text) {
  const d = el('details', 'thinking')
  d.append(elText('summary', '', '思考过程'))
  d.append(elText('pre', '', text))
  parent.append(d)
}

function makeMdCopyBar(md) {
  const bar = el('div', 'md-copy-bar')
  const btn = elText('button', 'md-copy', '复制')
  btn.type = 'button'
  btn.title = '复制正文'
  if (btn.setAttribute) btn.setAttribute('aria-label', '复制正文')
  let timer = null
  btn.onclick = async (e) => {
    if (e && e.stopPropagation) e.stopPropagation()
    const ok = await copyPlainText((md && md.dataset && md.dataset.copyText) || '')
    btn.textContent = ok ? '已复制' : '复制失败'
    if (btn.classList) btn.classList.toggle('copied', ok)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { btn.textContent = '复制'; if (btn.classList) btn.classList.remove('copied') }, 1400)
  }
  bar.append(btn)
  return bar
}

async function copyPlainText(text) {
  const s = String(text || '')
  if (!s) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(s)
      return true
    }
  } catch { /* 剪贴板 API 不可用时回退 */ }
  try {
    if (typeof document === 'undefined' || !document.body) return false
    const ta = document.createElement('textarea')
    ta.value = s
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    ta.remove()
    return Boolean(ok)
  } catch { return false }
}

function createMdBlock(cls, text, { markdown = false } = {}) {
  const d = el('div', cls || 'md')
  d.dataset.copyText = String(text || '')
  const body = el('div', 'md-body')
  if (markdown) body.innerHTML = renderMarkdown(text)
  else body.textContent = String(text || '')
  d.append(body)
  d.append(makeMdCopyBar(d))
  return { el: d, body }
}

function addMd(parent, text) {
  const d = createMdBlock('md', text, { markdown: true }).el
  parent.append(d)
  return d
}

function normalizeQuestions(raw) {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const out = []
  for (let i = 0; i < list.length && out.length < 12; i += 1) {
    const q = list[i]
    const question = String((q && q.question) || '').trim()
    if (!question) continue
    const baseId = String((q && q.id) || `q${i + 1}`).trim() || `q${i + 1}`
    let id = baseId
    for (let n = 2; seen.has(id); n += 1) id = `${baseId}_${n}`
    seen.add(id)
    const options = Array.isArray(q && q.options)
      ? q.options.map((o) => ({ label: String((o && o.label) || ''), description: (o && o.description) || '' }))
      : []
    out.push({ id, header: (q && q.header) || '', question, options, multiSelect: Boolean(q && (q.multi_select || q.multiSelect)) })
  }
  return out
}

function parseQuestions(rawArgs) {
  try {
    const obj = JSON.parse(rawArgs || '{}')
    return normalizeQuestions(obj.questions)
  } catch {
    return []
  }
}

function askBatchTopics(questions) {
  const topics = []
  for (const q of questions || []) {
    const h = String((q && q.header) || '').trim()
    if (h && !topics.includes(h)) topics.push(h)
  }
  if (!topics.length) {
    for (const q of questions || []) {
      const t = String((q && q.question) || '').replace(/\s+/g, '').slice(0, 10)
      if (t && !topics.includes(t)) topics.push(t)
    }
  }
  return topics.slice(0, 8).join('/')
}

function askQuestionSummary(questions, batchNo) {
  return `第${batchNo}批·提问卡（${(questions || []).length}题）`
}

function askAnswerSummary(questions, batchNo) {
  const topics = askBatchTopics(questions)
  return topics ? `第${batchNo}批·${topics}` : `第${batchNo}批·回答（${(questions || []).length}题）`
}

function parseStoredAnswers(resultContent) {
  try {
    const obj = JSON.parse(resultContent || '')
    return Array.isArray(obj && obj.answers) ? obj.answers : null
  } catch {
    return null
  }
}

function renderAskAnswerFold(parent, questions, answers, batchNo) {
  const card = el('details', 'ask-answer')
  card.append(elText('summary', 'ask-summary', askAnswerSummary(questions, batchNo)))
  const body = el('div', 'ask-body')
  const list = Array.isArray(answers) ? answers : null
  for (const q of questions || []) {
    const a = list ? (list.find((x) => x && x.id === q.id) || { selected: [] }) : null
    const item = el('div', 'ask-q')
    const head = el('div', 'ask-head')
    if (q.header) head.append(elText('span', 'ask-header', q.header))
    head.append(document.createTextNode(q.question))
    item.append(head)
    let text = '（未提交）'
    if (a) {
      const chosen = [...(a.selected || [])]
      if (a.custom) chosen.push(a.custom)
      text = '已答：' + (chosen.length ? chosen.join('、') : '（跳过）')
    }
    item.append(elText('div', 'ask-answered-list', text))
    body.append(item)
  }
  card.append(body)
  parent.append(card)
  return card
}

function renderStoredAsk(parent, questions, resultContent, batchNo) {
  const askCard = el('details', 'ask-card answered')
  askCard.open = true
  const qSummary = askQuestionSummary(questions, batchNo)
  let timedOut = false
  try { timedOut = Boolean(JSON.parse(String(resultContent || ''))?.timedOut) } catch { /* 忽略解析失败 */ }
  const title = qSummary + (timedOut ? '（已超时，未作答）' : '')
  askCard.dataset.askTitle = title
  askCard.append(elText('summary', 'ask-summary', title))
  const qBody = el('div', 'ask-body')
  for (const q of questions || []) {
    const item = el('div', 'ask-q')
    const head = el('div', 'ask-head')
    if (q.header) head.append(elText('span', 'ask-header', q.header))
    head.append(document.createTextNode(q.question))
    item.append(head)
    if (q.options && q.options.length) {
      item.append(elText('div', 'ask-answered-list', '选项：' + q.options.map((o) => o.label).join(' / ')))
    }
    qBody.append(item)
  }
  askCard.append(qBody)
  parent.append(askCard)
  renderAskAnswerFold(parent, questions, parseStoredAnswers(resultContent), batchNo)
}

function errorNoticeEl(text) {
  const n = el('div', 'notice-error')
  n.setAttribute('role', 'alert')
  n.textContent = '⚠ ' + String(text || '出错')
  return n
}

const PRIMARY_DOMAIN_IDS = ['office', 'tech', 'science', 'health', 'humanities', 'social', 'public', 'frontier', 'culture']

function renderStored({ preserveScrollTop = null } = {}) {
  closeWorkPanel()
  if (state.restoredLive) { disposeLive(state.restoredLive); state.restoredLive = null }
  clearLiveUrls()
  clearNodeChildren(msgBox)
  const s = state.current
  loadSubDockFromSession(s)
  const msgs = (s && s.messages) || []
  if (!msgs.some((m) => m.role === 'user')) {
    const hint = el('div', 'empty-hint' + (currentExpertInfo() ? ' expert-hint' : ' hero-lines'))
    const exp = currentExpertInfo()
    if (exp) {
      const d = (Array.isArray(state.domains) ? state.domains : []).find((x) => x.id === exp.key || x.name === exp.name)
      hint.appendChild(elText('div', 'expert-kicker', '领域专家直聊'))
      hint.appendChild(elText('div', 'empty-title', exp.name))
      hint.appendChild(elText('p', 'empty-desc', d ? d.brief : `动态专项专家：直接承接 ${exp.name} 领域的专业任务，具备通用工具、共享 Office 工具与自适应加载。`))
      const fields = d && Array.isArray(d.subFields) && d.subFields.length ? d.subFields : (d ? [] : [exp.name])
      if (fields.length) {
        const chips = el('div', 'expert-welcome-chips')
        for (const f of fields) chips.appendChild(elText('span', 'expert-chip', f))
        hint.appendChild(chips)
      }
      hint.appendChild(elText('div', 'expert-meta', `专属工具 ${d && d.tools ? d.tools.length : 0} 个 + 共享 Office/日历 10 个 · 自我进化创建的工具归本专家专属`))
      const examples = expertExamplePrompts(exp.name, d)
      if (examples.length) {
        const exBox = el('div', 'expert-examples')
        for (const q of examples) {
          const b = el('button', 'expert-example-card')
          b.type = 'button'
          b.append(elText('span', 'ex-tag', '示例'), elText('span', 'ex-q', q))
          b.onclick = () => { inputEl.value = q; resizeComposerInput(); inputEl.focus() }
          exBox.appendChild(b)
        }
        hint.appendChild(exBox)
      }
    } else {
      hint.append(
        elText('div', 'hero-line hero-name', assistantDisplayName()),
        elText('div', 'hero-line hero-main', '任何任务都接，能不能执行交给模型判断。'),
        elText('div', 'hero-line hero-sub', `主助手分析拆单，${PRIMARY_DOMAIN_IDS.length} 个一级领域专家子助手与动态专项专员干活，结果汇总交付。`),
      )
    }
    msgBox.append(hint)
    updateSessionUsage()
    if (s) state.pollSig.set(s.id, sessionUiSignature(s))
    return
  }
  const results = new Map()
  for (const m of msgs) if (m.role === 'tool') results.set(m.tool_call_id, m)
  let finalAssistantIdx = -1
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]
    if (m.role === 'assistant' && String(m.content || '').trim() && !(Array.isArray(m.tool_calls) && m.tool_calls.length)) { finalAssistantIdx = i; break }
  }
  // 按消息时间正序渲染：提问卡 → 回答 → 该轮工作步骤；最后正文 → 全局统计。
  let group = null
  let turnNo = 0
  const ensureGroup = () => {
    if (group) return group
    const wrap = el('div', 'msg assistant')
    const turn = el('div', 'assistant-turn')
    wrap.append(turn)
    msgBox.append(wrap)
    group = { turn, work: null, works: [], stats: null, turnNo, askBatch: 0 }
    return group
  }
  const ensureGroupWork = () => {
    const g = ensureGroup()
    if (!g.work) {
      g.work = createWorkBox(g.turn, { open: false })
      g.works.push(g.work)
    }
    return g.work
  }
  const flushGroup = () => {
    if (!group) return
    finishStoredWork(group.work)
    group.work = null
    if (group.stats) appendPerfBar(group.turn, { ...group.stats, turn: group.stats.turn || group.turnNo })
    applyReplyKeepToTurn(group.turn)
    appendGlobalWorkStats(group.turn, group.works)
    group = null
  }

  for (let mi = 0; mi < msgs.length; mi += 1) {
    const m = msgs[mi]
    if (m.role === 'user') {
      flushGroup()
      turnNo += 1
      appendUser(m.content || '', storedAttachments(m, s.id))
    } else if (m.role === 'assistant') {
      const hasContent = m.content && m.content.trim()
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : []
      const isFinalReport = mi === finalAssistantIdx
      if (!hasContent && !tcs.length && !m.reasoning) continue
      const g = ensureGroup()
      if (m.reasoning) {
        const work = ensureGroupWork()
        work.timeSpan.textContent = ''
        addStepThink(work, m.reasoning, { ms: Number(m.reasoningMs) || 0 })
      }
      if (hasContent && !isFinalReport) {
        const work = ensureGroupWork()
        work.timeSpan.textContent = ''
        addStepContent(work, m.content, { ms: Number(m.contentMs) || 0 })
      }
      for (const tc of tcs) {
        const name = tc.function?.name || ''
        const res = results.get(tc.id)
        if (name === 'ask_user_question') {
          const qs = parseQuestions(tc.function?.arguments)
          if (qs.length) {
            g.askBatch += 1
            renderStoredAsk(g.turn, qs, res?.content, g.askBatch)
            if (g.work) {
              finishStoredWork(g.work)
              g.turn.appendChild(g.work.root)
              g.work = null
            }
          }
          continue
        }
        const work = ensureGroupWork()
        const interrupted = res && String(res.content || '').startsWith('（本轮已停止或会话中断')
        const resultText = res ? String(res.content || '') : '（未拿到结果）'
        const st = appendStepItem(work, {
          id: tc.id, name, argsRaw: tc.function?.arguments,
          resultText,
          done: true,
          fail: isBadResult(resultText, interrupted),
          ms: (res && Number(res.ms)) || 0,
        })
        if (st) st.item.classList.remove('running')
      }
      if (g.work) { g.work.timeSpan.textContent = ''; g.work.root.classList.remove('running'); g.work.refreshHead() }
      if (hasContent && isFinalReport) addMd(g.turn, m.content)
      if (m.stats) g.stats = m.stats
    } else if (m.role === 'notice') {
      if (m.kind === 'error' || !m.kind) {
        ensureGroup().turn.append(errorNoticeEl(m.content))
      }
    }
  }
  flushGroup()
  restoreLiveTurn(s)
  updateSessionUsage()
  if (s) state.pollSig.set(s.id, sessionUiSignature(s))
  if (preserveScrollTop !== null && !followOutput) {
    const maxTop = Math.max(0, msgBox.scrollHeight - msgBox.clientHeight)
    msgBox.scrollTop = Math.min(preserveScrollTop, maxTop)
  } else {
    msgBox.scrollTop = msgBox.scrollHeight
  }
}

/* ───────── 发送与流式渲染 ───────── */

function buildAskCard(callId, questions, batchNo = 1, onAnswered = null, sid = '') {
  const card = el('details', 'ask-card')
  card.open = true
  card.dataset.callId = String(callId || '')
  const questionTitle = askQuestionSummary(questions, batchNo)
  card.dataset.askTitle = questionTitle
  const summary = elText('summary', 'ask-summary', questionTitle)
  summary.title = '点击折叠或展开'
  const body = el('div', 'ask-body')
  const selections = new Map()
  for (const q of questions) {
    const s = { selected: new Set(), custom: '' }
    selections.set(q.id, s)
    const item = el('div', 'ask-q')
    const head = el('div', 'ask-head')
    if (q.header) head.append(elText('span', 'ask-header', q.header))
    head.append(document.createTextNode(q.question))
    item.append(head)
    if (q.options && q.options.length) {
      const opts = el('div', 'ask-options')
      for (const opt of q.options) {
        const b = elText('button', 'ask-opt', opt.label)
        b.type = 'button'
        if (opt.description) b.title = opt.description
        b.onclick = () => {
          if (q.multiSelect) {
            if (s.selected.has(opt.label)) { s.selected.delete(opt.label); b.classList.remove('selected') }
            else { s.selected.add(opt.label); b.classList.add('selected') }
          } else {
            const was = s.selected.has(opt.label)
            s.selected.clear()
            opts.querySelectorAll('.ask-opt.selected').forEach((x) => x.classList.remove('selected'))
            if (!was) { s.selected.add(opt.label); b.classList.add('selected') }
          }
        }
        opts.append(b)
      }
      item.append(opts)
    }
    const ta = document.createElement('textarea')
    ta.className = 'ask-custom'
    ta.rows = 1
    ta.placeholder = '都不合适？在这里自己写（选填）'
    ta.oninput = () => { s.custom = ta.value }
    item.append(ta)
    body.append(item)
  }
  const btn = elText('button', 'btn primary small ask-submit', '提交回答')
  const errLine = elText('div', 'ask-error hidden', '')
  btn.type = 'button'
  btn.onclick = async () => {
    btn.disabled = true
    const answers = questions.map((q) => {
      const s = selections.get(q.id)
      const a = { id: q.id, selected: [...s.selected] }
      const c = s.custom.trim()
      if (c) a.custom = c
      return a
    })
    try {
      const ownerSid = sid || (state.current && state.current.id) || ''
      if (!ownerSid) throw new Error('会话已切换，请重新打开该会话')
      await api(`/api/sessions/${encodeURIComponent(ownerSid)}/answer`, { method: 'POST', body: { callId, answers } })
      card.classList.add('answered')
      card.querySelectorAll('button, textarea').forEach((x) => { x.disabled = true })
      btn.textContent = '已提交'
      errLine.classList.add('hidden')
      card.open = true
      summary.textContent = questionTitle
      if (typeof onAnswered === 'function') onAnswered(answers)
      followOutput = true
      scrollBottom()
    } catch (err) {
      btn.disabled = false
      errLine.textContent = '提交失败：' + String(err.message || err)
      errLine.classList.remove('hidden')
      toast('提交失败：' + String(err.message || err), 4000)
    }
  }
  body.append(errLine, btn)
  card.append(summary, body)
  return card
}

function settleAskWork(live) {
  const pending = live.work
  if (pending) {
    const empty = pending.toolCount === 0 && pending.thinkCount === 0 && (Number(pending.contentCount) || 0) === 0 && !pending.list.children.length
    if (empty) {
      if (pending.timer) {
        clearInterval(pending.timer)
        if (live.timers) live.timers.delete(pending.timer)
      }
      pending.root.remove()
      live.works = live.works.filter((w) => w !== pending)
    } else {
      maybeCollapseWork(pending)
      live.turn.appendChild(pending.root)
    }
  }
  live.work = null
  live.steps = new Map()
  live.thinkingPre = null
}

function renderAskCard(live, data) {
  const item = pendingAskData(data)
  if (!live || !item) return null
  if (live.askSeen.has(item.callId)) return live.askCards.get(item.callId) || null
  live.askSeen.add(item.callId)
  live.askBatch += 1
  const batchNo = live.askBatch
  const { callId, questions } = item
  const card = buildAskCard(callId, questions, batchNo, (answers) => {
    forgetPendingAsk(live.sid, callId)
    live.askCards.delete(callId)
    renderAskAnswerFold(live.turn, questions, answers, batchNo)
    settleAskWork(live)
    // 回答后从 askDock 移除
    const dock = document.getElementById('askDock')
    if (dock && card.parentNode === dock) dock.removeChild(card)
  }, live.sid)
  live.askCards.set(callId, card)
  // 渲染到 #askDock（输入框上方）而不是消息流
  const dock = document.getElementById('askDock')
  if (dock) {
    dock.appendChild(card)
  } else {
    live.turn.append(card)
    if (live.work) live.turn.appendChild(live.work.root)
  }
  requestAnimationFrame(() => {
    const boxRect = msgBox.getBoundingClientRect()
    const cardRect = card.getBoundingClientRect()
    msgBox.scrollTop = Math.max(0, msgBox.scrollTop + cardRect.top - boxRect.top - 12)
  })
  return card
}

function newLive() {
  const turn = el('div', 'assistant-turn')
  const wrap = el('div', 'msg assistant')
  wrap.append(turn)
  msgBox.append(wrap)
  const live = {
    wrap, turn, work: null, works: [], seg: null, steps: new Map(),
    thinkingPre: null, turnStats: null, askBatch: 0, globalShown: false,
    pendingSegs: [],
    timers: new Set(), disposed: false, askSeen: new Set(), askCards: new Map(),
  }
  live.ensureWork = () => {
    if (live.work) return live.work
    const work = createWorkBox(live.turn, { open: true })
    work.timeSpan.textContent = '0.0 s'
    if (!live.disposed) {
      work.startTimer()
      if (work.timer) live.timers.add(work.timer)
    }
    live.work = work
    live.works.push(work)
    return work
  }
  live.ensureWork()
  return live
}

/* ───────── 助手身份、子领域面板与分会话切换 ───────── */
const subDock = { tasks: [], open: false, planOpen: false }
const branchView = { taskId: '', loading: false, data: null, seq: 0, renderQueued: false }

const SUB_STATUS_LABEL = { running: '运行中', done: '完成', fail: '失败', stopped: '已停止', pending: '待确认' }

function normalizeTimeline(list) {
  return Array.isArray(list) ? list.map((e) => (e && e.type === 'think' ? { type: 'think', text: String(e.text || '') } : { type: 'tool', id: String((e && e.id) || '') })) : []
}

function appendTimelineThink(tl, text, reset = false) {
  if (!Array.isArray(tl)) return
  if (reset) {
    if (tl[tl.length - 1]?.type === 'think') tl.pop()
    return
  }
  const chunk = String(text || '')
  if (!chunk) return
  const last = tl[tl.length - 1]
  if (last && last.type === 'think') last.text += chunk
  else tl.push({ type: 'think', text: chunk })
}

function normalizeSubTask(a) {
  const tools = Array.isArray(a.tools) ? a.tools.map((t) => ({ id: String(t.id || ''), name: String(t.name || ''), args: t.args, status: String(t.status || 'done'), ms: Number(t.ms) || 0, result: String(t.result || '') })) : []
  return {
    taskId: String(a.taskId || ''), callId: String(a.callId || ''), domain: String(a.domain || ''), domainName: String(a.domainName || a.domain || '子领域'),
    title: String(a.title || '未命名子任务'), task: String(a.task || ''), status: String(a.status || 'running'), model: String(a.model || ''), providerName: String(a.providerName || ''),
    steps: Number(a.steps) || 0, ms: Number(a.ms) || 0, files: Array.isArray(a.files) ? a.files.slice() : [],
    result: String(a.result || ''), error: String(a.error || ''), reasoning: String(a.reasoning || ''), createdAt: Number(a.createdAt) || Date.now(),
    tools,
    timeline: Array.isArray(a.timeline) && a.timeline.length ? normalizeTimeline(a.timeline) : normalizeTimeline([...(String(a.reasoning || '').trim() ? [{ type: 'think', text: String(a.reasoning) }] : []), ...tools.map((t) => ({ type: 'tool', id: t.id }))]),
  }
}

function ensureSubTask(ev) {
  let task = subDock.tasks.find((t) => t.taskId && t.taskId === ev.taskId)
  if (!task) {
    task = normalizeSubTask(ev)
    subDock.tasks.push(task)
  }
  return task
}

function updateSubTaskFromEvent(data) {
  if (data.phase === 'start') {
    const task = ensureSubTask(data)
    task.callId = String(data.callId || task.callId || '')
    task.domain = String(data.domain || task.domain)
    task.domainName = String(data.domainName || data.domain || task.domainName)
    task.title = String(data.title || task.title)
    if (data.task) task.task = String(data.task)
    task.model = String(data.model || task.model)
    task.status = 'running'
    task.createdAt = Number(data.createdAt) || task.createdAt || Date.now()
    if (Array.isArray(data.tools)) task.tools = normalizeSubTask({ tools: data.tools }).tools
    if (Array.isArray(data.timeline)) task.timeline = normalizeTimeline(data.timeline)
    if (data.resume && typeof data.reasoning === 'string') task.reasoning = data.reasoning
    if (branchView.data && branchView.data.taskId === data.taskId) {
      branchView.data.status = 'running'
      branchView.data.error = ''
      branchView.data.result = ''
      branchView.data.title = task.title
      branchView.data.domainName = task.domainName
      branchView.data.model = task.model
      branchView.data.tools = task.tools
      branchView.data.timeline = task.timeline
      branchView.data.reasoning = task.reasoning
    }
  } else if (data.phase === 'end') {
    const task = ensureSubTask(data)
    task.status = String(data.status || (data.ok ? 'done' : 'fail'))
    task.steps = Number(data.steps) || task.steps
    task.ms = Number(data.ms) || task.ms
    task.files = Array.isArray(data.files) ? data.files : task.files
    task.result = String(data.result || '')
    task.error = String(data.error || '')
    task.model = String(data.model || task.model)
    if (data.reasoning) task.reasoning = String(data.reasoning)
    if (Array.isArray(data.timeline)) task.timeline = normalizeTimeline(data.timeline)
    if (branchView.data && branchView.data.taskId === data.taskId) {
      branchView.data.status = task.status
      branchView.data.result = task.result
      branchView.data.error = task.error
      branchView.data.tools = task.tools
      branchView.data.timeline = task.timeline
    }
  }
  if (branchView.taskId && branchView.taskId === data.taskId) {
    if (data.phase === 'end') selectBranch(data.taskId)
    else renderBranchOpen()
  }
}

function updateSubReasoningFromEvent(data) {
  if (!data.taskId) return false
  const task = ensureSubTask({
    taskId: data.taskId, callId: data.callId || '', domain: data.domain || '', domainName: data.domainName || data.domain || '',
    title: '子任务', status: 'running', createdAt: Date.now(),
  })
  if (data.callId && !task.callId) task.callId = String(data.callId)
  if (data.domain) task.domain = String(data.domain)
  if (data.domainName || data.domain) task.domainName = String(data.domainName || data.domain)
  if (!Array.isArray(task.timeline)) task.timeline = []
  appendTimelineThink(task.timeline, data.text, Boolean(data.reset))
  if (data.reset) task.reasoning = ''
  else task.reasoning = String(task.reasoning || '') + String(data.text || '')
  if (branchView.data && branchView.data.taskId === data.taskId) {
    if (!Array.isArray(branchView.data.timeline)) branchView.data.timeline = task.timeline.map((e) => ({ ...e }))
    else appendTimelineThink(branchView.data.timeline, data.text, Boolean(data.reset))
    branchView.data.reasoning = task.reasoning
  }
  if (branchView.taskId === data.taskId) scheduleBranchRender()
  return true
}

function updateSubToolFromEvent(data) {
  if (!data.taskId || !data.domain) return false
  const task = ensureSubTask({
    taskId: data.taskId, callId: data.callId || '', domain: data.domain, domainName: data.domainName || data.domain,
    title: '子任务', status: 'running', createdAt: Date.now(),
  })
  task.domain = String(data.domain || task.domain)
  task.domainName = String(data.domainName || data.domain || task.domainName)
  if (!Array.isArray(task.timeline)) task.timeline = []
  if (task.status !== 'running' && data.phase === 'start') task.status = 'running'
  const id = String(data.id || '')
  let tool = task.tools.find((t) => t.id === id)
  const rawName = String(data.rawName || data.name || '').replace(/^【.*?】/, '')
  if (data.phase === 'start') {
    if (!tool) {
      tool = { id, name: rawName, args: data.args, status: 'running', ms: 0, result: '' }
      task.tools.push(tool)
    } else {
      tool.name = rawName || tool.name
      tool.args = data.args
      tool.status = 'running'
    }
  } else if (data.phase === 'end') {
    if (!tool) {
      tool = { id, name: rawName, args: undefined, status: 'done', ms: 0, result: '' }
      task.tools.push(tool)
    }
    tool.name = rawName || tool.name
    tool.status = String(data.status || (String(data.result || '').startsWith('工具执行出错') ? 'fail' : 'done'))
    tool.ms = Number(data.ms) || 0
    tool.result = String(data.result || data.preview || '')
  }
  if (!task.timeline.some((e) => e.type === 'tool' && e.id === id)) task.timeline.push({ type: 'tool', id })
  if (branchView.data && branchView.data.taskId === data.taskId) {
    branchView.data.tools = task.tools
    branchView.data.timeline = task.timeline.map((e) => ({ ...e }))
  }
  if (branchView.taskId && branchView.taskId === data.taskId) renderBranchOpen()
  return true
}

function loadSubDockFromSession(s) {
  subDock.tasks = []
  const list = s && Array.isArray(s.subagents) ? s.subagents : []
  subDock.tasks = list.map(normalizeSubTask).sort((a, b) => a.createdAt - b.createdAt)
  renderSubDock()
  if (branchView.taskId) {
    const task = subDock.tasks.find((t) => t.taskId === branchView.taskId)
    if (task) renderBranchView(task, branchView.data && branchView.data.taskId === task.taskId ? branchView.data : null)
    else resetBranchView()
  }
}

function prettyToolArgs(args) {
  if (args === undefined || args === null) return '（无参数）'
  if (typeof args === 'string') {
    try { return JSON.stringify(JSON.parse(args), null, 2) } catch { return args }
  }
  try { return JSON.stringify(args, null, 2) } catch { return String(args) }
}

function clearNodeChildren(node) {
  if (!node) return
  for (const c of [...(node.children || [])]) node.removeChild(c)
  node.innerHTML = ''
}

function renderMainPlan() {
  const panel = $('mainPlan')
  const countEl = $('mainPlanCount')
  if (countEl) countEl.textContent = String(subDock.tasks.length)
  const mpToggle = $('mainPlanToggle')
  if (mpToggle) mpToggle.setAttribute('aria-expanded', String(Boolean(subDock.planOpen)))
  const mpArrow = $('mainPlanArrow')
  if (mpArrow) mpArrow.classList.toggle('open', Boolean(subDock.planOpen))
  if (!panel) return
  if (branchView.taskId || !subDock.planOpen) {
    panel.classList.add('hidden')
    clearNodeChildren(panel)
    return
  }
  panel.classList.remove('hidden')
  clearNodeChildren(panel)
  const counts = {}
  for (const task of subDock.tasks) counts[task.status] = (counts[task.status] || 0) + 1
  const head = el('div', 'main-plan-head')
  head.append(elText('span', 'main-plan-title', '计划与执行'))
  const summaryParts = [`共 ${subDock.tasks.length} 项`]
  if (counts.running) summaryParts.push(`运行中 ${counts.running}`)
  if (counts.done) summaryParts.push(`完成 ${counts.done}`)
  if ((counts.fail || 0) + (counts.stopped || 0)) summaryParts.push(`失败/停止 ${(counts.fail || 0) + (counts.stopped || 0)}`)
  if (counts.pending) summaryParts.push(`待确认 ${counts.pending}`)
  head.append(elText('span', 'main-plan-summary', summaryParts.join(' · ')))
  panel.append(head)
  if (!subDock.tasks.length) {
    panel.append(elText('div', 'domain-empty', '本会话暂未派发子领域计划'))
    return
  }
  const list = el('div', 'main-plan-list')
  subDock.tasks.forEach((task, index) => {
    const card = el('div', 'main-plan-item')
    const top = el('div', 'main-plan-item-head')
    top.append(elText('span', 'main-plan-index', String(index + 1)))
    top.append(elText('span', 'main-plan-item-title', task.title))
    top.append(elText('span', 'main-plan-domain', task.domainName + (task.domain ? `（${task.domain}）` : '')))
    top.append(elText('span', 'sub-badge ' + task.status, SUB_STATUS_LABEL[task.status] || task.status))
    const openBtn = elText('button', 'sub-open-btn', '进入分会话 ›')
    openBtn.type = 'button'
    openBtn.onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); selectBranch(task.taskId) }
    top.append(openBtn)
    const delPlanBtn = elText('button', 'btn ghost small sub-del-btn', '删除')
    delPlanBtn.type = 'button'
    delPlanBtn.title = task.status === 'running' ? '子助手正在运行，先停止再删除' : '删除该子助手记录'
    delPlanBtn.disabled = task.status === 'running'
    delPlanBtn.onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); deleteSubTaskUI(task) }
    top.append(delPlanBtn)
    card.append(top)

    const planRow = el('div', 'main-plan-row')
    planRow.append(elText('span', 'main-plan-label', '计划详情'))
    planRow.append(elText('div', 'main-plan-text', String(task.task || '（任务说明为空）')))
    card.append(planRow)

    const execParts = [`状态：${SUB_STATUS_LABEL[task.status] || task.status}`]
    if (task.model) execParts.push(`模型：${task.model}`)
    if (task.steps) execParts.push(`${task.steps} 步`)
    if (task.ms) execParts.push(formatDuration(task.ms))
    execParts.push(`交付文件：${task.files.length ? task.files.join('、') : '无'}`)
    if (task.tools.length) {
      const closed = task.tools.filter((t) => t.status !== 'running')
      const current = task.tools.find((t) => t.status === 'running') || closed[closed.length - 1] || task.tools[task.tools.length - 1]
      const stateText = current.status === 'running' ? '运行中' : (current.status === 'fail' ? '失败' : '完成')
      execParts.push(`${current.status === 'running' ? '当前工具' : '最近工具'}：${current.name}（${stateText}）；工具共 ${task.tools.length} 次`)
    }
    const execRow = el('div', 'main-plan-row')
    execRow.append(elText('span', 'main-plan-label', '执行情况'))
    execRow.append(elText('div', 'main-plan-text', execParts.join('；')))
    card.append(execRow)

    const detailParts = []
    if (task.taskId) detailParts.push(`子任务编号：${task.taskId}`)
    if (task.callId) detailParts.push(`派单调用：${task.callId}`)
    detailParts.push(`子领域：${task.domainName}${task.domain ? `（${task.domain}）` : ''}`)
    if (task.model) detailParts.push(`模型：${task.model}`)
    const detailRow = el('div', 'main-plan-row')
    detailRow.append(elText('span', 'main-plan-label', '派发任务详情'))
    detailRow.append(elText('div', 'main-plan-text', detailParts.join('；')))
    if (task.error) detailRow.append(elText('div', 'main-plan-error', '错误：' + task.error))
    if (String(task.result || '').trim()) {
      const det = document.createElement('details')
      det.className = 'main-plan-result'
      const sum = document.createElement('summary')
      sum.textContent = '子领域返回正文'
      det.append(sum)
      det.append(elText('pre', 'sub-tool-code', String(task.result)))
      detailRow.append(det)
    }
    card.append(detailRow)
    list.append(card)
  })
  panel.append(list)
}

function toggleMainPlan(event) {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
  subDock.planOpen = !subDock.planOpen
  renderMainPlan()
}

function renderSubDock() {
  renderMainPlan()
  const dock = $('subDock')
  if (!dock) return
  const tasks = subDock.tasks.filter((task) => String(task.domain || task.domainName || '').trim())
  $('subDockCount').textContent = String(tasks.length)
  const toggle = $('subDockToggle')
  if (toggle) toggle.setAttribute('aria-expanded', String(Boolean(subDock.open)))
  $('subDockArrow').classList.toggle('open', Boolean(subDock.open))
  const body = $('subDockBody')
  const clearBody = () => clearNodeChildren(body)
  if (!subDock.open) {
    dock.classList.add('hidden')
    body.classList.add('hidden')
    clearBody()
    return
  }
  dock.classList.remove('hidden')
  body.classList.remove('hidden')
  clearBody()
  if (!tasks.length) {
    body.append(elText('div', 'domain-empty', '本会话暂未调用子领域'))
    return
  }
  const list = el('div', 'domain-name-list')
  for (const task of tasks) {
    const name = String(task.domainName || task.domain || '子领域').trim()
    const title = String(task.title || '').trim()
    const label = title && title !== name ? `${name} · ${title}` : name
    const item = el('div', 'domain-name-item')
    item.setAttribute('role', 'button')
    item.tabIndex = 0
    item.title = '点击进入子领域分会话'
    item.append(el('span', 'sub-dock-dot ' + (task.status || 'done')))
    item.append(elText('span', 'domain-item-name', label))
    item.onclick = () => selectBranch(task.taskId)
    const delBtn = elText('button', 'icon-btn sub-del-btn')
    delBtn.type = 'button'
    delBtn.title = task.status === 'running' ? '子助手正在运行，先停止再删除' : '删除该子助手记录'
    delBtn.disabled = task.status === 'running'
    delBtn.setAttribute('aria-label', '删除子助手')
    delBtn.innerHTML = TRASH_SVG
    delBtn.onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); deleteSubTaskUI(task) }
    item.append(delBtn)
    list.append(item)
  }
  body.append(list)
}

async function deleteSubTaskUI(task) {
  if (!task || !task.taskId) return
  const sid = state.current && state.current.id
  if (!sid) return
  const label = `${task.domainName || task.domain || '子领域'} · ${task.title || '未命名子任务'}`
  if (task.status === 'running') return toast('该子助手正在运行，先停止再删除')
  if (!confirm(`删除子助手「${label}」？\n只删除该子助手的思考、工具步骤与会话记录，不影响主会话正文。`)) return
  try {
    await api(`/api/sessions/${encodeURIComponent(sid)}/subtasks/${encodeURIComponent(task.taskId)}`, { method: 'DELETE', body: {} })
    subDock.tasks = subDock.tasks.filter((t) => t.taskId !== task.taskId)
    if (state.current && Array.isArray(state.current.subagents)) {
      state.current.subagents = state.current.subagents.filter((t) => t && t.taskId !== task.taskId)
    }
    if (branchView.taskId === task.taskId) resetBranchView()
    else renderSubDock()
    toast('已删除子助手记录')
  } catch (err) {
    toast('删除失败：' + String((err && err.message) || err), 4200)
  }
}

function toggleSubDock(event) {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
  subDock.open = !subDock.open
  renderSubDock()
}

function updateMainButtonState() {
  const btn = $('sessionSwitcherBtn')
  if (!btn) return
  const canReturn = Boolean(branchView.taskId || currentExpertInfo())
  btn.title = canReturn ? '点击返回主会话' : `主会话：${assistantDisplayName()}`
  btn.classList.toggle('viewing-sub', canReturn)
}

function returnToMain() {
  if (branchView.taskId) { selectBranch(''); return Promise.resolve() }
  if (!state.pendingExpert && !state.current?.expert) {
    if (subDock.open) { subDock.open = false; renderSubDock() }
    return Promise.resolve()
  }
  const target = state.lastMainSessionId && state.sessions.some((s) => s.id === state.lastMainSessionId && !s.expert)
    ? state.lastMainSessionId
    : ''
  if (!target) return newSession()
  return openSession(target).catch(() => { state.lastMainSessionId = ''; return newSession() })
}

function resetBranchView() {
  branchView.taskId = ''
  branchView.loading = false
  subDock.planOpen = false
  branchView.data = null
  branchView.seq += 1
  const bv = $('branchView')
  if (bv) {
    bv.classList.add('hidden')
    bv.innerHTML = ''
  }
  const msgs = $('messages')
  if (msgs) msgs.classList.remove('hidden')
  const composer = $('composer')
  if (composer) composer.classList.remove('hidden')
  renderSubDock()
  updateMainButtonState()
}

function scheduleBranchRender() {
  if (!branchView.taskId || branchView.renderQueued) return
  branchView.renderQueued = true
  const run = () => {
    branchView.renderQueued = false
    if (branchView.taskId) renderBranchOpen()
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  else run()
}

function renderBranchOpen() {
  if (!branchView.taskId) return
  const task = subDock.tasks.find((t) => t.taskId === branchView.taskId)
  if (!task) return
  const info = branchView.data && branchView.data.taskId === task.taskId ? branchView.data : null
  renderBranchView(task, info)
}

async function selectBranch(taskId) {
  const id = String(taskId || '')
  if (!id) { resetBranchView(); return }
  const task = subDock.tasks.find((t) => t.taskId === id)
  if (!task) { toast('该子领域分会话不存在或已清除'); resetBranchView(); return }
  if (subDock.open) {
    subDock.open = false
    renderSubDock()
  }
  branchView.taskId = id
  branchView.loading = true
  branchView.data = null
  const seq = ++branchView.seq
  const bv = $('branchView')
  const msgs = $('messages')
  const composer = $('composer')
  if (bv) { bv.classList.remove('hidden'); bv.scrollTop = 0 }
  if (msgs) msgs.classList.add('hidden')
  if (composer) composer.classList.add('hidden')
  renderSubDock()
  renderBranchView(task, null)
  updateMainButtonState()
  const sid = state.current && state.current.id
  if (!sid) { branchView.loading = false; return }
  try {
    const tr = await api(`/api/sessions/${encodeURIComponent(sid)}/subtasks/${encodeURIComponent(id)}`)
    if (branchView.seq !== seq || branchView.taskId !== id) return
    branchView.data = tr && typeof tr === 'object' ? { ...tr, taskId: tr.taskId || id } : null
    branchView.loading = false
    renderBranchView(task, branchView.data)
  } catch {
    if (branchView.seq !== seq || branchView.taskId !== id) return
    branchView.loading = false
    renderBranchView(task, null)
  }
}

function buildBranchToolDetail(t, taskRunning) {
  const det = document.createElement('details')
  det.className = 'sub-tool'
  if (taskRunning && t.status === 'running') det.open = true
  const sum = document.createElement('summary')
  sum.append(elText('span', 'sub-dock-dot ' + (t.status === 'running' ? 'running' : (t.status === 'fail' ? 'fail' : 'done'))))
  sum.append(elText('span', 'sub-tool-name', t.name || '工具'))
  if (t.ms) sum.append(elText('span', 'sub-tool-ms', `${t.ms} ms`))
  det.append(sum)
  const detail = el('div', 'sub-tool-detail')
  detail.append(elText('div', 'step-sub-label', '参数'))
  detail.append(elText('pre', 'sub-tool-code', prettyToolArgs(t.args)))
  if (t.result !== undefined && t.result !== null && t.result !== '') {
    detail.append(elText('div', 'step-sub-label', '返回'))
    detail.append(elText('pre', 'sub-tool-code', String(t.result)))
  }
  det.append(detail)
  return det
}

function renderBranchView(task, transcript) {
  const bv = $('branchView')
  if (!bv) return
  const info = transcript && typeof transcript === 'object' ? transcript : {}
  const title = String(info.title || task.title || '未命名子任务')
  const domainName = String(info.domainName || task.domainName || task.domain || '子领域')
  const status = String(task && task.status === 'running' ? 'running' : (info.status || task.status || 'running'))
  const running = status === 'running'
  const prevTop = bv.scrollTop
  bv.innerHTML = ''
  const head = el('div', 'branch-head')
  const back = elText('button', 'btn ghost small', '← 返回主会话')
  back.type = 'button'
  back.onclick = () => selectBranch('')
  head.append(back)
  head.append(elText('span', 'branch-title', `${domainName} · ${title}`))
  head.append(elText('span', 'sub-badge ' + status, SUB_STATUS_LABEL[status] || status))
  const meta = []
  if (info.model || task.model) meta.push(info.model || task.model)
  const steps = Number(info.steps || task.steps) || 0
  const ms = Number(info.ms || task.ms) || 0
  if (steps) meta.push(`${steps} 步`)
  if (ms) meta.push(formatDuration(ms))
  if (meta.length) head.append(elText('span', 'sub-task-meta', meta.join(' · ')))
  const delBtn = elText('button', 'btn ghost small sub-del-btn branch-del-btn', '删除子助手')
  delBtn.type = 'button'
  delBtn.disabled = task.status === 'running'
  delBtn.title = task.status === 'running' ? '子助手正在运行，先停止再删除' : '删除该子助手记录'
  delBtn.onclick = () => deleteSubTaskUI(task)
  head.append(delBtn)
  bv.append(head)

  const thread = el('div', 'branch-thread')
  const prompt = String(info.task || task.task || '').trim()
  const userMsg = el('div', 'branch-msg user')
  userMsg.textContent = prompt || `任务：${title}`
  thread.append(userMsg)

  let reasoningText = String(info.reasoning || task.reasoning || '').trim()
  if (!reasoningText && Array.isArray(info.messages)) {
    reasoningText = info.messages.filter((m) => m && m.role === 'assistant' && String(m.reasoning || '').trim()).map((m) => String(m.reasoning).trim()).join('\n\n')
  }
  const tools = Array.isArray(info.tools) && info.tools.length ? info.tools : (Array.isArray(task.tools) ? task.tools : [])
  const toolMap = new Map(tools.map((t) => [String(t.id || ''), t]))
  const rawTimeline = Array.isArray(info.timeline) && info.timeline.length
    ? info.timeline
    : (Array.isArray(task.timeline) && task.timeline.length ? task.timeline : null)
  const timeline = rawTimeline
    ? rawTimeline
    : [...(reasoningText ? [{ type: 'think', text: reasoningText }] : []), ...tools.map((t) => ({ type: 'tool', id: t.id }))]
  let renderedItems = 0
  for (const entry of timeline) {
    if (!entry) continue
    if (entry.type === 'think') {
      const text = String(entry.text || '').trim()
      if (!text) continue
      const det = document.createElement('details')
      det.className = 'sub-tool branch-think'
      det.open = true
      det.append(elText('summary', '', `思考过程（${text.length} 字）`))
      det.append(elText('pre', 'branch-reasoning-code', text))
      thread.append(det)
      renderedItems += 1
    } else if (entry.type === 'tool') {
      const t = toolMap.get(String(entry.id || ''))
      if (!t) continue
      thread.append(buildBranchToolDetail(t, running))
      renderedItems += 1
    }
  }
  if (!renderedItems && running) {
    const det = document.createElement('details')
    det.className = 'sub-tool branch-think'
    det.open = true
    det.append(elText('summary', '', '子助手思考过程（等待中）'))
    det.append(elText('pre', 'branch-reasoning-code', ''))
    thread.append(det)
  }

  let resultText = String(info.result || task.result || '').trim()
  if (!resultText && Array.isArray(info.conversation)) {
    const last = [...info.conversation].reverse().find((m) => m && m.role === 'assistant' && String(m.content || '').trim())
    if (last) resultText = String(last.content).trim()
  }
  const ans = el('div', 'branch-msg assistant')
  ans.append(elText('div', 'branch-msg-role', `${domainName} 子助手${running ? '（执行中）' : ''}`))
  if (resultText) ans.append(elText('div', '', resultText))
  else ans.append(elText('div', 'branch-empty', running ? '子领域正在执行，工作步骤会实时更新…' : '该子领域尚未返回结论'))
  thread.append(ans)

  const errText = String(info.error || task.error || '').trim()
  if (errText) thread.append(elText('div', 'notice-error', errText))

  const files = Array.isArray(info.files) && info.files.length ? info.files : (Array.isArray(task.files) ? task.files : [])
  if (files.length) {
    const box = el('div', 'branch-files')
    box.append(elText('div', 'sub-result-label', `交付文件（${files.length}）`))
    for (const f of files) box.append(elText('div', '', String(f)))
    thread.append(box)
  }
  bv.append(thread)
  bv.scrollTop = prevTop
}

function finalizeLive(live) {
  if (live.work) {
    maybeCollapseWork(live.work)
    live.work = null
  }
  if (live.turnStats) updateSessionUsage(live.turnStats)
  if (!live.globalShown) {
    live.globalShown = true
    appendGlobalWorkStats(live.turn, live.works)
  }
}

let scrollQueued = false
let followOutput = true

// 按消息区是否贴底自动跟随：往上滚离开底部暂停，滚回底部自动恢复
msgBox.addEventListener('scroll', () => {
  const gap = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight
  followOutput = gap < 40
}, { passive: true })

function scrollBottom() {
  if (!followOutput) return
  // 合并同一帧内的多次滚动请求，流式输出时跟着新内容顺序向上走
  if (scrollQueued) return
  scrollQueued = true
  requestAnimationFrame(() => {
    scrollQueued = false
    if (!followOutput) return
    msgBox.scrollTop = msgBox.scrollHeight
  })
}

let permReq = null
let permQueue = []
let permReturnFocus = null

function restoreFocus(target) {
  if (!target || typeof target.focus !== 'function') return
  if (typeof document.contains === 'function' && !document.contains(target)) return
  try { target.focus() } catch { /* 忽略 */ }
}

function focusModal(mask, preferred) {
  const target = preferred || (mask && mask.querySelector ? mask.querySelector('.modal') : null)
  if (!target) return
  if (preferred) { restoreFocus(preferred); return }
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
  restoreFocus(target)
}

function closePermModal(sid, { dropQueued = false } = {}) {
  if (sid && dropQueued) {
    permQueue = permQueue.filter((q) => q.sid !== sid)
    const cache = state.livePending.get(sid)
    if (cache && cache.permissions.size) {
      cache.permissions.clear()
      cache.version += 1
    }
  }
  if (permReq && (!sid || permReq.sid === sid)) {
    forgetPendingPermission(permReq.sid, permReq.requestId)
    $('permMask').classList.add('hidden')
    permReq = null
  }
  if (permReq) return
  showNextPermission()
  if (!permReq && permReturnFocus) {
    const target = permReturnFocus
    permReturnFocus = null
    restoreFocus(target)
  }
}
function showNextPermission() {
  if (permReq || !permQueue.length) return
  const next = permQueue.shift()
  showPermissionRequest(next.data, next.sid)
}

function dropPendingPermissions(sid) {
  if (!sid) return
  closePermModal(sid, { dropQueued: true })
}

function showPermissionRequest(data, sid) {
  data = pendingPermissionData(data) || data || {}
  const req = { requestId: String(data.requestId || ''), sid: String(sid || (state.current ? state.current.id : '')) }
  rememberPendingPermission(req.sid, data)
  if (permReq && permReq.requestId === req.requestId) return
  if (permReq) {
    if (!permQueue.some((q) => q.sid === req.sid && q.data.requestId === req.requestId)) permQueue.push({ data, sid: req.sid })
    return
  }
  if (!permReturnFocus) permReturnFocus = document.activeElement || null
  permReq = req
  for (const id of ['permDeny', 'permOnce', 'permSession']) $(id).disabled = false
  const isComputer = data.kind === 'computer'
  $('permTitle').textContent = isComputer ? '请求控制电脑' : '权限不足，申请提权'
  $('permOnce').textContent = isComputer ? '允许本轮' : '允许本次'
  $('permSession').textContent = isComputer ? '本会话允许控制电脑' : '本会话全部允许'
  $('permTip').textContent = isComputer
    ? '助手即将控制你的鼠标、键盘、窗口或启动本机软件。选择「允许本轮」后本轮后续电脑操作不再重复提示；选择「本会话允许控制电脑」仅放行电脑控制，不会把文件权限改成全部权限；定时任务无人值守时不会弹窗，电脑控制会被直接拒绝。'
    : '当前权限仅限工作区。允许后本次操作可继续；选择「本会话全部允许」会在本会话剩余时间改为全部权限（不改全局设置），之后可在「设置 → 权限」改回仅工作区。'
  const lines = []
  if (data.action) lines.push('操作：' + data.action)
  if (data.target) lines.push('位置：' + data.target)
  if (data.detail) lines.push('详情：' + data.detail)
  if (data.tool) lines.push('工具：' + data.tool)
  $('permText').textContent = lines.join('\n') || (isComputer ? '助手请求控制电脑，请确认是否允许。' : '助手需要访问工作区外的位置，请确认是否允许。')
  $('permMask').classList.remove('hidden')
  focusModal($('permMask'))
}

async function respondPermission(allow, scope = 'once') {
  const req = permReq
  if (!req || !req.requestId || !req.sid) return
  const ids = ['permDeny', 'permOnce', 'permSession']
  for (const id of ids) $(id).disabled = true
  try {
    await api(`/api/sessions/${encodeURIComponent(req.sid)}/permission`, { method: 'POST', body: { requestId: req.requestId, allow, scope } })
    closePermModal(req.sid)
  } catch (err) {
    const msg = String(err.message || err)
    toast('确认响应失败：' + msg, 4000)
    if (msg.includes('失效')) closePermModal(req.sid)
  } finally {
    if (permReq === req) for (const id of ids) $(id).disabled = false
  }
}

function finishThinking(live) {
  const pre = live && live.thinkingPre
  if (!pre) return
  if (pre._stepTimer) {
    pre._stepTimer.finish()
    const item = pre.closest && pre.closest('.step-item')
    if (item) {
      item.classList.remove('running')
      const badge = item.querySelector('.step-badge')
      if (badge) badge.textContent = '思考'
    }
  }
  live.thinkingPre = null
}

function handleSse(raw, live) {
  let event = 'message'
  const dataLines = []
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  if (!dataLines.length) return ''
  let data
  try { data = JSON.parse(dataLines.join('\n')) } catch { return '' }
  if (event === 'ask') rememberPendingAsk(live.sid, data)
  else if (event === 'permission') rememberPendingPermission(live.sid, data)
  else if (event === 'ask-timeout') forgetPendingAsk(live.sid, data.callId)
  else if (event === 'done' || event === 'error' || event === 'stopped') {
    clearLivePending(live.sid)
    dropPendingPermissions(live.sid)
  }
  const visible = !live.sid || (state.current && state.current.id === live.sid)
  if (!visible) {
    if (event === 'permission') {
      finishThinking(live)
      showPermissionRequest(data, live.sid)
      return event
    }
    if ((event === 'usage' || event === 'done' || event === 'error' || event === 'stopped') && data && data.stats) live.turnStats = data.stats
    return event
  }

  if (event === 'preempted') {
    toast(data.message || '已插队：优先处理新指令', 3000)
  } else if (event === 'meta') {
    const sid = data.sessionId || (state.current && state.current.id)
    if (data.title) syncSessionTitle(sid, data.title)
  } else if (event === 'reasoning') {
    if (data.taskId) updateSubReasoningFromEvent(data)
    else {
      if (!live.thinkingPre) live.thinkingPre = addStepThink(live.ensureWork(), '', { streaming: true })
      live.thinkingPre.textContent += data.text || ''
    }
  } else if (event === 'reset') {
    if (live.seg) {
      live.seg.el.remove()
      live.seg = null
    }
    if (live.thinkingPre) {
      const pre = live.thinkingPre
      finishThinking(live)
      pre.remove?.()
    }
    applyReplyKeepToTurn(live.turn)
  } else if (event === 'delta') {
    if (!live.seg) {
      finishThinking(live)
      const seg = createMdBlock('md live-seg', '')
      live.seg = { text: '', el: seg.el, body: seg.body, startAt: Date.now() }
      live.turn.append(live.seg.el)
      applyReplyKeepToTurn(live.turn)
    }
    live.seg.text += data.text || ''
    live.seg.el.dataset.copyText = live.seg.text
    live.seg.body.textContent = live.seg.text
  } else if (event === 'segment') {
    const text = data.text || ''
    if (live.seg) {
      if (!text.trim()) {
        live.seg.el.remove()
      } else {
        live.seg.el.classList.remove('live-seg')
        live.seg.el.dataset.copyText = text
        live.seg.body.innerHTML = renderMarkdown(text)
        live.seg.el._stepMs = Number(data.ms) || Math.max(0, Date.now() - (live.seg.startAt || Date.now()))
        live.pendingSegs.push(live.seg.el)
      }
      live.seg = null
    } else if (text.trim()) {
      const md = addMd(live.turn, text)
      if (md) {
        md._stepMs = Number(data.ms) || 0
        live.pendingSegs.push(md)
      }
    }
    finishThinking(live)
    applyReplyKeepToTurn(live.turn)
  } else if (event === 'audit') {
    // 出口核实等过程说明收进工作步骤里展示，不混进正式回复
    live.ensureWork().list.appendChild(elText('div', 'audit-line', '〔提示〕' + (data.text || '')))
  } else if (event === 'subagent') {
    updateSubTaskFromEvent(data)
    renderSubDock()
  } else if (event === 'tool') {
    updateSubToolFromEvent(data)
    if (data.taskId) {
      // 子领域自己的工具步骤只进子领域面板，不混进主会话工作步骤
      if (data.domain) renderSubDock()
    } else if (data.phase === 'start') {
      const work = live.ensureWork()
      finishThinking(live)
      for (const segEl of live.pendingSegs) {
        if (!segEl) continue
        addStepContent(work, segEl.dataset?.copyText || segEl.body?.textContent || segEl.textContent || '', { ms: Number(segEl._stepMs) || 0 })
        segEl.remove()
      }
      live.pendingSegs = []
      const rec = appendStepItem(work, { id: data.id, name: data.name, args: data.args })
      live.steps.set(data.id, rec)
      work.refreshHead(data.name === 'dispatch_task' ? '等待结果中' : `正在调用 ${toolStepTitle(data.name, data.args)}…`)
    } else if (data.phase === 'end') {
      const rec = live.steps.get(data.id)
      if (rec) rec.finish(data)
      if (live.work) live.work.refreshHead()
    }
  } else if (event === 'permission') {
    finishThinking(live)
    showPermissionRequest(data, live.sid)
  } else if (event === 'ask') {
    finishThinking(live)
    renderAskCard(live, data)
  } else if (event === 'ask-timeout') {
    const callId = String(data.callId || '')
    const card = live.askCards.get(callId) || [...live.turn.querySelectorAll('.ask-card:not(.answered)')].find((c) => c.dataset.callId === callId)
    if (card) {
      card.classList.add('answered', 'timed-out')
      card.querySelectorAll('button, textarea').forEach((x) => { x.disabled = true })
      const sum = card.querySelector('.ask-summary')
      if (sum) sum.textContent = (card.dataset.askTitle || '提问卡') + '（已超时，未作答）'
      card.open = true
      toast(data.message || '提问等待超时，已按默认假设继续', 4000)
      live.askCards.delete(callId)
      settleAskWork(live)
    }
  } else if (event === 'usage') {
    live.turnStats = data && data.stats ? data.stats : null
    updateSessionUsage(live.turnStats)
  } else if (event === 'done') {
    if (data && data.stats) {
      live.turnStats = data.stats
      rememberTurnStats(live.sid, data.stats)
      updateSessionUsage(data.stats)
    }
    live.pendingSegs = []
    finishThinking(live)
    for (const w of live.works) {
      if (!w || !w.root) continue
      w.root.classList.add('collapsed')
      w.summary?.setAttribute?.('aria-expanded', 'false')
    }
    applyReplyKeepToTurn(live.turn)
    if (uiPrefs().showUsage && data && data.stats) appendPerfBar(live.turn, data.stats)
    finalizeLive(live)
  } else if (event === 'error') {
    const msg = data.message || '出错'
    finishThinking(live)
    live.turn.append(errorNoticeEl(msg))
    finalizeLive(live)
    toast('出错：' + msg, 5000)
  } else if (event === 'stopped') {
    if (data && data.stats) {
      live.turnStats = data.stats
      rememberTurnStats(live.sid, data.stats)
      updateSessionUsage(data.stats)
    }
    finishThinking(live)
    finalizeLive(live)
  }
  if (event !== 'ask') scrollBottom()
  return event
}

let sendSeq = 0

function setBusy(busy) {
  state.streaming = busy
  $('send').disabled = false
  $('input').disabled = false
  $('send').textContent = '发送'
  $('send').title = '发送'
  $('send').classList.toggle('hidden', busy)
  $('stop').classList.toggle('hidden', !busy)
  $('stop').disabled = false
  $('stop').textContent = '停止'
  $('stop').title = '停止当前正在执行的任务'
}

function syncBusy() {
  const sid = state.current && state.current.id
  setBusy(Boolean(sid && (state.streams.has(sid) || state.current.active)))
}

function adoptComposerDraftForSession(sid) {
  const target = 'session:' + sid
  if (state.currentDraftKey === target) return
  const prev = state.currentDraftKey
  const d = state.drafts.get(prev)
  state.currentDraftKey = target
  if (d) state.drafts.set(target, d)
  state.drafts.delete(prev)
}

function closeAskCards(live, label) {
  if (!live || !live.askCards) return
  for (const card of live.askCards.values()) {
    if (!card || card.classList.contains('answered')) continue
    card.classList.add('answered')
    card.open = true
    const sum = card.querySelector('.ask-summary')
    if (sum) sum.textContent = (card.dataset.askTitle || '提问卡') + label
    card.querySelectorAll('button, textarea').forEach((x) => { x.disabled = true })
  }
  live.askCards.clear()
}

function appendReconnectNotice(live) {
  if (!live || !live.turn) return
  if (live.turn.querySelector('.notice-reconnect')) return
  live.turn.append(elText('div', 'notice-reconnect', '连接中断，正在恢复现场…'))
}

let sendPreparing = false

async function sendMessage(opts = {}) {
  const auto = opts && opts.automation ? opts.automation : null
  if (auto && state.current && state.streams.has(state.current.id)) {
    return toast('当前会话正在运行，请先等待结束或停止后再执行自动化任务')
  }
  const rawText = auto ? String(auto.displayText || '') : inputEl.value
  const text = auto ? rawText : rawText.trim()
  const pending = auto ? [] : state.pendingFiles.slice()
  if (!text && !pending.length) return
  if (sendPreparing) return
  sendPreparing = true
  const startSid = state.current ? state.current.id : ''
  const needsCreate = !state.current || Boolean(auto)
  const sendOpenSeq = needsCreate ? ++openSeq : 0
  saveComposerDraft()
  const payloadAttachments = []
  try {
    for (const f of pending) {
      const dataUrl = await readFileAsDataUrl(f.file)
      payloadAttachments.push({ name: f.name, mime: f.mime || '', dataUrl })
    }
  } catch (err) {
    sendPreparing = false
    return toast('读取附件失败：' + String(err.message || err))
  }
  if (needsCreate && openSeq !== sendOpenSeq) {
    sendPreparing = false
    return
  }
  if (!needsCreate && (!state.current || state.current.id !== startSid)) {
    sendPreparing = false
    return toast('当前会话已切换，消息未发送')
  }
  const displayAttachments = pending.map((f) => ({ name: f.name, mime: f.mime, size: f.size, url: f.previewUrl }))
  const mySeq = ++sendSeq
  const prevSid = startSid
  if (!auto && prevSid && state.streams.has(prevSid)) {
    // 插队发送：先断开本地旧流读取，作废未答选项卡，由后端等旧轮落盘清洗后立即执行本条新指令
    const prev = state.streams.get(prevSid)
    disposeLive(prev.live)
    closeAskCards(prev.live, '（已跳过）')
    clearLivePending(prevSid)
    dropPendingPermissions(prevSid)
    if (prev.ctrl) prev.ctrl.abort()
  }
  let createdHere = false
  let createdSession = null
  let sid = ''
  if (needsCreate) {
    let s
    try {
      s = await api('/api/sessions', { method: 'POST', body: auto ? { title: auto.sessionTitle } : (state.pendingExpert ? { expertKey: state.pendingExpert.key, title: `${state.pendingExpert.name}专家对话` } : {}) })
    } catch (err) {
      sendPreparing = false
      return toast(String(err.message || err))
    }
    createdHere = true
    createdSession = s
    if (openSeq !== sendOpenSeq) {
      sendPreparing = false
      api('/api/sessions/' + s.id, { method: 'DELETE' }).catch(() => {})
      return
    }
    if (auto) {
      stopLivePoll()
      for (const entry of state.streams.values()) if (entry.live) disposeLive(entry.live)
      state.current = s
      state.currentDraftKey = 'session:' + s.id
      showComposerDraft(state.currentDraftKey)
      renderStored()
    } else {
      state.current = s
    }
    state.pendingExpert = null
    syncExpertChrome()
    sid = s.id
    try { await refreshSessions() } catch { /* 列表刷新失败不阻断发送 */ }
    if (openSeq !== sendOpenSeq || !state.current || state.current.id !== sid) {
      sendPreparing = false
      if (createdSession) api('/api/sessions/' + createdSession.id, { method: 'DELETE' }).catch(() => {})
      return
    }
    if (!auto) adoptComposerDraftForSession(sid)
  } else {
    if (!state.current || state.current.id !== startSid) {
      sendPreparing = false
      return toast('当前会话已切换，消息未发送')
    }
    sid = startSid
  }
  const draftKeyForSend = state.currentDraftKey
  for (const a of displayAttachments) state.liveUrls.push(a.url)
  const hint = msgBox.querySelector('.empty-hint')
  if (hint) hint.remove()
  appendUser(text, displayAttachments)
  updateSessionUsage()
  followOutput = true
  scrollBottom()

  const live = newLive()
  live.sid = sid
  scrollBottom()
  stopLivePoll(sid)
  const ctrl = new AbortController()
  state.streams.set(sid, { ctrl, seq: mySeq, live })
  sendPreparing = false
  setBusy(true)
  let sawDone = false
  let lostConnection = false
  let abortedLocally = false
  let rejected = false
  let accepted = false
  const readLive = () => (state.streams.get(sid) && state.streams.get(sid).live) || live
  const feed = (raw) => {
    const ev = handleSse(raw, readLive())
    if (ev === 'done' || ev === 'error' || ev === 'stopped') sawDone = true
  }
  try {
    const res = await fetch(`/api/sessions/${sid}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(auto ? { automationId: auto.id, acceptAutomationRisk: true } : { text, attachments: payloadAttachments }),
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) {
      const e = await res.json().catch(() => ({ error: `请求失败 ${res.status}` }))
      const msg = e.error || '请求失败'
      rejected = true
      readLive().turn.append(errorNoticeEl(msg))
      toast('出错：' + msg, 5000)
    } else {
      accepted = true
      if (!auto) clearSubmittedComposer(sid, draftKeyForSend, rawText, pending)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let idx
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          feed(raw)
        }
      }
      if (buf.trim()) feed(buf)
      if (!sawDone && !ctrl.signal.aborted) {
        lostConnection = true
        appendReconnectNotice(readLive())
        toast('连接中断，正在恢复现场…', 4000)
      }
    }
  } catch (err) {
    if ((err && err.name === 'AbortError') || ctrl.signal.aborted) {
      abortedLocally = true
    } else {
      lostConnection = true
      const msg = String(err.message || err)
      if (accepted) {
        appendReconnectNotice(readLive())
        toast('连接中断，正在恢复现场…', 4000)
      } else {
        readLive().turn.append(errorNoticeEl(msg))
        appendReconnectNotice(readLive())
        toast('连接中断，正在恢复现场…', 4000)
      }
    }
  } finally {
    const cur = state.streams.get(sid)
    if (!cur || cur.seq !== mySeq) {
      disposeLive(live)
      if (state.restoredLive === live) state.restoredLive = null
      return // 已被同一会话的新一次插队发送接管状态与画面
    }
    state.streams.delete(sid)
    const attached = cur.live || live
    disposeLive(attached)
    if (state.restoredLive === attached) state.restoredLive = null
    const isCurrent = Boolean(state.current && state.current.id === sid)
    if (!isCurrent) {
      renderSessionList()
      return
    }
    const keepScrollTop = followOutput ? null : msgBox.scrollTop
    inputEl.focus()
    if (abortedLocally) {
      syncBusy()
      return
    }
    if (lostConnection) {
      state.current.active = true
      syncBusy()
    }
    if (rejected && createdHere) {
      try {
        const info = await api('/api/sessions/' + sid)
        const hasUser = Array.isArray(info.messages) && info.messages.some((m) => m.role === 'user')
        if (state.current && state.current.id === sid && !info.active && !hasUser) {
          await api('/api/sessions/' + sid, { method: 'DELETE' })
          if (state.current && state.current.id === sid) {
            const oldKey = state.currentDraftKey
            const nextKey = nextNewDraftKey()
            const d = state.drafts.get(oldKey)
            if (d) state.drafts.set(nextKey, d)
            state.drafts.delete(oldKey)
            state.current = null
            state.currentDraftKey = nextKey
            renderStored()
            syncBusy()
          }
          await refreshSessions()
          return
        }
      } catch { /* 清理空会话失败则继续按会话真实状态恢复 */ }
    }
    const pendingVer = pendingVersion(sid)
    try {
      const s = await api('/api/sessions/' + sid)
      if (!state.current || state.current.id !== sid) return
      reconcilePendingFromServer(s, pendingVer)
      if (!s.active) dropPendingPermissions(sid)
      state.current = s
      renderStored({ preserveScrollTop: keepScrollTop })
      syncBusy()
      if (shouldResumeLivePoll({ sawDone, aborted: abortedLocally, active: Boolean(s.active) }) && !state.streams.has(sid)) startLivePoll(sid)
      await refreshSessions()
    } catch {
      if (lostConnection) {
        if (state.current && state.current.id === sid) {
          state.current.active = true
          syncBusy()
          if (shouldResumeLivePoll({ sawDone, aborted: abortedLocally, active: true }) && !state.streams.has(sid)) startLivePoll(sid)
          const liveNow = (state.streams.get(sid) && state.streams.get(sid).live) || state.restoredLive
          appendReconnectNotice(liveNow)
        }
      } else {
        if (state.current && state.current.id === sid) {
          state.current.active = false
          syncBusy()
        }
        renderSessionList()
      }
    }
  }
}

async function stopTurn() {
  const sid = state.current && state.current.id
  if (!sid) return
  const stream = state.streams.get(sid)
  if (!stream && !state.current.active) return
  $('stop').disabled = true
  $('stop').textContent = '停止中…'
  try {
    await api(`/api/sessions/${sid}/stop`, { method: 'POST', body: {} })
    if (state.current && state.current.id === sid) {
      const live = (state.streams.get(sid) && state.streams.get(sid).live) || state.restoredLive
      closeAskCards(live, '（已停止）')
      clearLivePending(sid)
      dropPendingPermissions(sid)
    }
    if (!state.streams.has(sid)) setTimeout(() => { pollRunningSession(sid) }, 300)
  } catch (err) {
    if (state.streams.has(sid)) {
      $('stop').disabled = false
      $('stop').textContent = '停止'
    }
    toast(String(err.message || err))
  }
}

/* ───────── 设置 ───────── */

const PROTOCOL_OPTIONS = [
  ['openai', 'OpenAI Chat Completions'],
  ['openai-responses', 'OpenAI Responses'],
  ['anthropic', 'Anthropic Messages'],
  ['gemini', 'Gemini API'],
]
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'off']
const TRASH_SVG = '<svg viewBox="0 0 24 24" class="trash-svg"><path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14"/></svg>'

function fieldLabel(text, control) {
  const label = el('label')
  label.append(text)
  label.appendChild(control)
  return label
}

function modelIdOf(m) {
  return typeof m === 'string' ? m : (m && m.id) || ''
}

function modelObj(m) {
  if (typeof m === 'string') return { id: m }
  if (!m || typeof m !== 'object') return {}
  const out = { ...m }
  if (m.reasoningEfforts && typeof m.reasoningEfforts === 'object') out.reasoningEfforts = { ...m.reasoningEfforts }
  return out
}

function modelDeletePlan(prov, id) {
  const saved = Array.isArray(prov && prov.models) ? prov.models : []
  const savedIds = saved.map(modelIdOf)
  const nextModels = saved.filter((m) => modelIdOf(m) !== id)
  const curModel = savedIds.includes(prov && prov.model) && prov.model !== id ? prov.model : (nextModels[0] ? modelIdOf(nextModels[0]) : '')
  const patch = { models: nextModels }
  if (curModel !== (prov && prov.model)) patch.model = curModel
  if (prov && prov.model === id) patch.reasoningEffort = prov.reasoningEffort || 'off'
  return patch
}

function parseTokens(raw) {
  const t = String(raw || '').trim()
  if (!t) return 0
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(t)
  if (!m) return NaN
  const u = m[2].toLowerCase()
  return Math.round(Number(m[1]) * (u === 'm' ? 1000000 : (u === 'k' ? 1000 : 1)))
}

function formatTokens(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return ''
  if (v % 1000000 === 0) return (v / 1000000) + 'M'
  if (v % 1000 === 0) return (v / 1000) + 'K'
  return String(v)
}

function defaultProtocolUrl(protocol) {
  if (protocol === 'anthropic') return 'https://api.example.com/anthropic'
  if (protocol === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta'
  return 'https://gateway.example/v1'
}

function protocolSelect(current) {
  const sel = el('select')
  sel.dataset.field = 'protocol'
  for (const [v, t] of PROTOCOL_OPTIONS) { const o = el('option'); o.value = v; o.textContent = t; sel.appendChild(o) }
  sel.value = PROTOCOL_OPTIONS.some(([v]) => v === current) ? current : 'openai'
  return sel
}

const EFFORT_SEL_LABELS = { off: 'off（关闭思考 / 端点默认）', low: 'low（低）', medium: 'medium（中）', high: 'high（高，默认）', xhigh: 'xhigh（超高）', max: 'max（最高）' }
function effortSelect(current, levels) {
  const sel = el('select')
  sel.dataset.field = 'reasoningEffort'
  const list = Array.isArray(levels) && levels.length ? levels : ['off', 'low', 'medium', 'high', 'xhigh', 'max']
  for (const lv of list) { const o = el('option'); o.value = lv; o.textContent = EFFORT_SEL_LABELS[lv] || lv; sel.appendChild(o) }
  sel.value = list.includes(current) ? current : (list.includes('high') ? 'high' : list[0])
  return sel
}

/** 模型行组件：模型 ID + 显示名称 + 展开/删除；展开后为上下文窗口、最大输出、输入类型与推理等级档位映射。 */
function createModelRow(mRaw, { expanded = false, onChange, onRemove, newModel = false, protocol = 'openai' } = {}) {
  const m = modelObj(mRaw)
  const row = el('div', 'model-row' + (expanded ? ' is-open' : ''))

  const head = el('div', 'model-row-head')
  const idInput = el('input'); idInput.type = 'text'; idInput.dataset.mf = 'id'; idInput.placeholder = '模型 ID'; idInput.value = m.id || ''
  const nameInput = el('input'); nameInput.type = 'text'; nameInput.dataset.mf = 'name'; nameInput.placeholder = '显示名称'; nameInput.value = m.name || ''
  const toggleBtn = elText('button', 'icon-btn model-toggle', '⌄'); toggleBtn.type = 'button'; toggleBtn.title = '模型选项'
  const delBtn = el('button', 'icon-btn model-del'); delBtn.type = 'button'; delBtn.title = '删除模型'; delBtn.innerHTML = TRASH_SVG
  head.append(idInput, nameInput, toggleBtn, delBtn)
  row.appendChild(head)

  toggleBtn.onclick = () => row.classList.toggle('is-open')
  idInput.addEventListener('input', () => onChange && onChange())
  idInput.addEventListener('change', () => { onChange && onChange(); fillMetaFromModel(idInput.value.trim()) })
  delBtn.onclick = async () => {
    if (onRemove) {
      delBtn.disabled = true
      try { await onRemove(row) } finally { delBtn.disabled = false }
      return
    }
    row.remove()
    onChange && onChange()
  }

  const body = el('div', 'model-row-body')
  const grid1 = el('div', 'grid-2')
  const cwInput = el('input'); cwInput.type = 'text'; cwInput.dataset.mf = 'contextWindow'; cwInput.placeholder = '按模型自动识别'; cwInput.value = formatTokens(m.contextWindow)
  const mtInput = el('input'); mtInput.type = 'text'; mtInput.dataset.mf = 'maxTokens'; mtInput.placeholder = '按模型自动识别'; mtInput.value = formatTokens(m.maxTokens)
  let cwDirty = false
  let mtDirty = false
  cwInput.addEventListener('input', () => { cwDirty = true })
  mtInput.addEventListener('input', () => { mtDirty = true })
  grid1.append(fieldLabel('上下文窗口', cwInput), fieldLabel('最大输出 token 数', mtInput))
  body.appendChild(grid1)

  const inputTypes = Array.isArray(m.input) && m.input.length ? m.input : ['text']
  const typeRow = el('div', 'input-type-row')
  typeRow.appendChild(elText('span', 'lbl', '输入类型'))
  const textChk = el('input'); textChk.type = 'checkbox'; textChk.dataset.minput = 'text'; textChk.checked = inputTypes.includes('text')
  const imgChk = el('input'); imgChk.type = 'checkbox'; imgChk.dataset.minput = 'image'; imgChk.checked = inputTypes.includes('image')
  const guardOne = (self, other) => { if (!self.checked && !other.checked) { self.checked = true; toast('输入类型至少保留一种') } }
  let inputDirty = false
  textChk.onchange = () => { inputDirty = true; guardOne(textChk, imgChk) }
  imgChk.onchange = () => { inputDirty = true; guardOne(imgChk, textChk) }
  const lbl1 = el('label', 'chk'); lbl1.append(textChk, '文本')
  const lbl2 = el('label', 'chk'); lbl2.append(imgChk, '图片')
  typeRow.append(lbl1, lbl2)
  body.appendChild(typeRow)

  const rHead = el('div', 'reasoning-head')
  const rTitle = el('span'); rTitle.append('推理等级')
  const q = elText('span', 'q-mark', '?')
  q.title = '左列是界面上的推理档位，右列是发给模型的 API 参数值（填数字可作为思考预算 token 数）；off 留空表示不提供关闭档。开关关闭表示不单独声明档位、沿用提供商推理强度。'
  rTitle.appendChild(q)
  const explicitMap = m.reasoningEfforts && typeof m.reasoningEfforts === 'object' ? m.reasoningEfforts : null
  const switchOn = Boolean(explicitMap)
  let reasoningDirty = false
  const sw = el('button', 'switch' + (switchOn ? ' on' : ''))
  sw.type = 'button'; sw.setAttribute('role', 'switch')
  rHead.append(rTitle, sw)
  body.appendChild(rHead)

  const rBody = el('div', 'reasoning-body' + (switchOn ? ' show' : ''))
  const cols = el('div', 'effort-grid effort-grid-head')
  cols.append(elText('span', '', '档位'), elText('span', '', 'API 参数值'), el('span'))
  rBody.appendChild(cols)
  const effRowsBox = el('div')
  rBody.appendChild(effRowsBox)

  function usedLevels(except) {
    const set = new Set()
    for (const r of effRowsBox.querySelectorAll('.effort-row')) if (r !== except) set.add(r.querySelector('[data-rlevel]').value)
    return set
  }
  function syncEffortSelects() {
    for (const r of effRowsBox.querySelectorAll('.effort-row')) {
      const sel = r.querySelector('[data-rlevel]')
      const cur = sel.value
      const used = usedLevels(r)
      sel.innerHTML = ''
      for (const lv of EFFORT_ORDER) if (lv === cur || !used.has(lv)) { const o = el('option'); o.value = lv; o.textContent = lv; sel.appendChild(o) }
      sel.value = cur
    }
  }
  function addEffortRow(lv, val) {
    const r = el('div', 'effort-row effort-grid')
    const sel = el('select'); sel.dataset.rlevel = '1'
    sel.addEventListener('change', () => {
      reasoningDirty = true
      syncEffortSelects()
      const inp = r.querySelector('[data-rvalue]')
      inp.placeholder = sel.value === 'off' ? '可选' : sel.value
    })
    const inp = el('input'); inp.type = 'text'; inp.dataset.rvalue = '1'; inp.value = val || ''
    inp.addEventListener('input', () => { reasoningDirty = true })
    inp.placeholder = lv === 'off' ? '可选' : lv
    const del = el('button', 'icon-btn'); del.type = 'button'; del.title = '删除档位'; del.innerHTML = TRASH_SVG
    del.onclick = () => {
      reasoningDirty = true
      r.remove()
      syncEffortSelects()
      if (row.closest && row.closest('#providerCards')) settingsDirty = true
    }
    r.append(sel, inp, del)
    effRowsBox.appendChild(r)
    for (const l of EFFORT_ORDER) { const o = el('option'); o.value = l; o.textContent = l; sel.appendChild(o) }
    sel.value = lv
    syncEffortSelects()
  }

  if (explicitMap) {
    for (const lv of EFFORT_ORDER) if (Object.prototype.hasOwnProperty.call(explicitMap, lv)) addEffortRow(lv, explicitMap[lv])
  }

  sw.onclick = () => {
    const on = !sw.classList.contains('on')
    reasoningDirty = true
    sw.classList.toggle('on', on)
    rBody.classList.toggle('show', on)
    if (row.closest && row.closest('#providerCards')) settingsDirty = true
  }
  const addBtn = elText('button', 'btn ghost small eff-add', '＋ 添加档位')
  addBtn.type = 'button'
  addBtn.onclick = () => {
    const used = usedLevels(null)
    const next = EFFORT_ORDER.find((lv) => !used.has(lv))
    if (!next) return toast('所有档位已添加完')
    reasoningDirty = true
    addEffortRow(next, next === 'off' ? '' : next)
    if (row.closest && row.closest('#providerCards')) settingsDirty = true
  }
  rBody.appendChild(addBtn)
  body.appendChild(rBody)
  row.appendChild(body)

  async function fillMetaFromModel(modelId) {
    if (!modelId) return
    if (!cwDirty) cwInput.value = ''
    if (!mtDirty) mtInput.value = ''
    if (!reasoningDirty) { effRowsBox.innerHTML = ''; sw.classList.remove('on'); rBody.classList.remove('show') }
    let meta = null
    try { if (typeof api === 'function') meta = await api('/api/llm/meta', { method: 'POST', body: { model: modelId, protocol } }) } catch { /* 未登录/离线时由保存配置兜底推断 */ }
    if (!meta || idInput.value.trim() !== modelId) return
    if (!cwDirty) cwInput.value = formatTokens(meta.contextWindow)
    if (!mtDirty) mtInput.value = formatTokens(meta.maxTokens)
    if (!inputDirty && Array.isArray(meta.input) && meta.input.length) {
      textChk.checked = meta.input.includes('text')
      imgChk.checked = meta.input.includes('image')
      if (!textChk.checked && !imgChk.checked) textChk.checked = true
    }
    if (!reasoningDirty) {
      const map = meta.reasoningEfforts && typeof meta.reasoningEfforts === 'object' ? meta.reasoningEfforts : null
      if (map && Object.keys(map).length) {
        sw.classList.add('on'); rBody.classList.add('show')
        for (const lv of EFFORT_ORDER) if (Object.prototype.hasOwnProperty.call(map, lv) && map[lv]) addEffortRow(lv, map[lv])
      } else {
        sw.classList.remove('on'); rBody.classList.remove('show')
      }
    }
    onChange && onChange()
  }
  return row
}

function collectModelRows(listEl, strict) {
  const out = []
  const seen = new Set()
  for (const rowEl of listEl.querySelectorAll('.model-row')) {
    const q = (mf) => rowEl.querySelector('[data-mf="' + mf + '"]')
    const id = q('id').value.trim()
    const name = q('name').value.trim()
    const cwRaw = q('contextWindow').value.trim()
    const mtRaw = q('maxTokens').value.trim()
    if (!id && !name && !cwRaw && !mtRaw) continue
    if (!id) {
      if (strict) throw new Error('有模型行未填写模型 ID，请补全或删除该行')
      continue
    }
    if (seen.has(id)) {
      if (strict) throw new Error(`模型 ID「${id}」重复了，请去重`)
      continue
    }
    seen.add(id)
    const m = { id }
    if (name) m.name = name
    for (const [raw, key, label] of [[cwRaw, 'contextWindow', '上下文窗口'], [mtRaw, 'maxTokens', '最大输出 token 数']]) {
      const n = parseTokens(raw)
      if (raw && !(n > 0)) {
        if (strict) throw new Error(`模型「${id}」的${label}格式不对（可填纯数字或 1M、128K）`)
        continue
      }
      if (n > 0) m[key] = n
    }
    const input = [...rowEl.querySelectorAll('[data-minput]')].filter((c) => c.checked).map((c) => c.dataset.minput)
    m.input = input.length ? input : ['text']
    if (rowEl.querySelector('.switch').classList.contains('on')) {
      const map = {}
      for (const er of rowEl.querySelectorAll('.effort-row')) {
        const lv = er.querySelector('[data-rlevel]').value
        const val = er.querySelector('[data-rvalue]').value.trim()
        if (lv && val) map[lv] = val
      }
      m.reasoningEfforts = map
    }
    out.push(m)
  }
  return out
}

function readProviderFromCard(card, strict) {
  const field = (name) => card.querySelector('[data-field="' + name + '"]')
  const cwRaw = field('contextWindow').value.trim()
  const mtRaw = field('maxTokens').value.trim()
  const p = {
    name: field('name').value.trim(),
    baseUrl: field('baseUrl').value.trim(),
    apiKeyEnv: field('apiKeyEnv').value.trim(),
    protocol: field('protocol').value,
    apiKey: field('apiKey').value.trim(),
    model: field('model').value.trim(),
    reasoningEffort: field('reasoningEffort').value,
    models: collectModelRows(card.querySelector('.models-list'), strict),
  }
  for (const [raw, key, label] of [[cwRaw, 'contextWindow', '默认上下文窗口'], [mtRaw, 'maxTokens', '默认最大输出']]) {
    const n = parseTokens(raw)
    if (raw && !(n >= 0)) {
      if (strict) throw new Error(`提供商的${label}格式不对（0 或留空表示不指定）`)
      p[key] = Number(p[key]) || 0
    } else {
      p[key] = n >= 0 ? n : 0
    }
  }
  if (p.models.length && !p.models.some((m) => m.id === p.model)) p.model = p.models[0].id
  return p
}

function collectProviders(strict = false) {
  const providers = {}
  for (const card of document.querySelectorAll('#providerCards .provider-card')) {
    providers[card.dataset.key] = readProviderFromCard(card, strict)
  }
  return providers
}

function markCurrentRow(card) {
  const cur = card.querySelector('select[data-field="model"]').value
  for (const row of card.querySelectorAll('.models-list .model-row')) {
    row.classList.toggle('is-current', row.querySelector('[data-mf="id"]').value.trim() === cur)
  }
}

function syncCardEffortSelect(card) {
  const sel = card.querySelector('select[data-field="model"]')
  const effort = card.querySelector('select[data-field="reasoningEffort"]')
  if (!sel || !effort) return
  const id = sel.value
  const row = [...card.querySelectorAll('.models-list .model-row')].find((r) => r.querySelector('[data-mf="id"]').value.trim() === id)
  if (!row) return
  const sw = row.querySelector('.switch')
  const levels = []
  if (sw && sw.classList.contains('on')) {
    for (const er of row.querySelectorAll('.effort-row')) {
      const lv = er.querySelector('[data-rlevel]').value
      const val = er.querySelector('[data-rvalue]').value.trim()
      if (lv && val && !levels.includes(lv)) levels.push(lv)
    }
  }
  const ordered = EFFORT_ORDER.filter((lv) => levels.includes(lv))
  const prev = effort.value
  effort.innerHTML = ''
  if (!ordered.length) {
    const o = el('option'); o.value = 'off'; o.textContent = '默认（未声明推理档位）'; effort.appendChild(o)
    effort.value = 'off'
    effort.disabled = true
    return
  }
  effort.disabled = false
  for (const lv of ordered) { const o = el('option'); o.value = lv; o.textContent = EFFORT_SEL_LABELS[lv] || lv; effort.appendChild(o) }
  effort.value = ordered.includes(prev) ? prev : (ordered.includes('high') ? 'high' : ordered[0])
}

function refreshCardModelSelect(card) {
  const sel = card.querySelector('select[data-field="model"]')
  const cur = sel.value
  const ids = []
  for (const row of card.querySelectorAll('.models-list .model-row')) {
    const id = row.querySelector('[data-mf="id"]').value.trim()
    if (id && !ids.includes(id)) ids.push(id)
  }
  sel.innerHTML = ''
  for (const id of (cur && !ids.includes(cur) ? [cur, ...ids] : ids)) { const o = el('option'); o.value = id; o.textContent = id; sel.appendChild(o) }
  sel.value = cur || ids[0] || ''
  markCurrentRow(card)
  syncCardEffortSelect(card)
}

/** 「获取可用模型」按钮与候选勾选面板：provider cards 与自定义创建表单共用。 */
function bindFetchModels({ btn, panel, tipEl, listEl, getForm, onAdded }) {
  btn.onclick = async () => {
    const oldText = btn.textContent
    btn.disabled = true
    btn.textContent = '获取中…'
    tipEl.className = 'tip fetch-tip'
    tipEl.textContent = ''
    panel.classList.add('hidden')
    try {
      const res = await api('/api/llm/models', { method: 'POST', body: getForm() })
      const models = Array.isArray(res.models) ? res.models : []
      if (!models.length) {
        tipEl.textContent = '接口返回了 0 个模型（部分网关不提供列表接口，可手动点「添加模型」填写）。'
        return
      }
      tipEl.className = 'tip fetch-tip ok'
      tipEl.textContent = `已获取 ${models.length} 个模型，勾选要添加的项：`
      renderFetchPicker({ panel, models, listEl, onAdded })
      panel.classList.remove('hidden')
    } catch (e) {
      tipEl.className = 'tip fetch-tip err'
      tipEl.textContent = '获取失败：' + String(e.message || e)
    } finally {
      btn.disabled = false
      btn.textContent = oldText
    }
  }
}

function renderFetchPicker({ panel, models, listEl, onAdded }) {
  panel.innerHTML = ''
  const existing = new Set([...listEl.querySelectorAll('.model-row [data-mf="id"]')].map((i) => i.value.trim()).filter(Boolean))
  const toolbar = el('div', 'fetch-toolbar')
  const search = el('input'); search.type = 'text'; search.placeholder = '搜索模型 ID 或名称…'
  const selAll = elText('button', 'btn ghost small', '全选可见'); selAll.type = 'button'
  const selNone = elText('button', 'btn ghost small', '取消全选'); selNone.type = 'button'
  toolbar.append(search, selAll, selNone)

  const listBox = el('div', 'fetch-list')
  const rows = []
  for (const m of models) {
    const label = el('label', 'fetch-item')
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !existing.has(m.id)
    const idSpan = elText('span', '', m.id)
    label.append(cb, idSpan)
    if (m.name && m.name !== m.id) label.appendChild(elText('span', 'f-name', m.name))
    if (existing.has(m.id)) label.appendChild(elText('span', 'f-exist', '已在列表'))
    if (m.contextWindow) label.appendChild(elText('span', 'f-name', '窗 ' + formatTokens(m.contextWindow)))
    label.title = m.name || m.id
    listBox.appendChild(label)
    rows.push({ label, cb, text: (m.id + ' ' + (m.name || '')).toLowerCase() })
  }
  const applyFilter = () => {
    const q = search.value.trim().toLowerCase()
    for (const r of rows) r.label.classList.toggle('hidden', Boolean(q) && !r.text.includes(q))
  }
  search.oninput = applyFilter
  selAll.onclick = () => { for (const r of rows) if (!r.label.classList.contains('hidden')) r.cb.checked = true }
  selNone.onclick = () => { for (const r of rows) if (!r.label.classList.contains('hidden')) r.cb.checked = false }

  const foot = el('div', 'fetch-foot')
  const btns = el('div', 'btns')
  const okBtn = elText('button', 'btn primary small', '添加所选'); okBtn.type = 'button'
  const cancelBtn = elText('button', 'btn ghost small', '取消'); cancelBtn.type = 'button'
  const hint = elText('span', 'tip', '已添加过的模型不会重复添加')
  okBtn.onclick = () => {
    let n = 0
    for (let i = 0; i < rows.length; i += 1) {
      if (!rows[i].cb.checked) continue
      const m = models[i]
      if (existing.has(m.id)) continue
      existing.add(m.id)
      const rowModel = { id: m.id, ...(m.name ? { name: m.name } : {}) }
      for (const k of ['contextWindow', 'maxTokens', 'input', 'reasoning', 'reasoningEfforts']) if (m[k] !== undefined) rowModel[k] = m[k]
      listEl.appendChild(createModelRow(rowModel, { expanded: false, onChange: onAdded }))
      n += 1
    }
    panel.classList.add('hidden')
    onAdded && onAdded()
    toast(n ? `已加入 ${n} 个模型到列表` : '没有需要新添加的模型')
  }
  cancelBtn.onclick = () => panel.classList.add('hidden')
  btns.append(okBtn, cancelBtn)
  foot.append(hint, btns)
  panel.append(toolbar, listBox, foot)
}

function bindTestConnection(btn, tipEl, getForm) {
  btn.onclick = async () => {
    btn.disabled = true
    const old = btn.textContent
    btn.textContent = '测试中…'
    tipEl.className = 'tip fetch-tip'
    tipEl.textContent = ''
    try {
      const res = await api('/api/llm/test', { method: 'POST', body: getForm() })
      tipEl.className = 'tip fetch-tip ok'
      tipEl.textContent = `连接成功（${res.ms} ms）${res.reply ? '：' + res.reply : ''}`
    } catch (e) {
      tipEl.className = 'tip fetch-tip err'
      tipEl.textContent = '连接失败：' + String(e.message || e)
    } finally {
      btn.disabled = false
      btn.textContent = old
    }
  }
}

/** 删除提供商：立即写服务端并落盘 config.json（记录 removed），重启不再出现。 */
function confirmSettingsEdit(action) {
  if (!settingsDirty) return true
  return confirm(`设置中有未保存的修改。${action}会立即生效，未保存的修改会保留在表单中（被删除/被覆盖的字段除外）。是否继续？`)
}

async function deleteProviderNow(key, btn) {
  const p = (state.config.llm.providers || {})[key]
  const label = (p && p.name) || key
  if (!confirmSettingsEdit(`删除提供商「${label}」`)) return
  btn.disabled = true
  btn.textContent = '删除中…'
  try {
    state.config = await api('/api/providers/' + encodeURIComponent(key), { method: 'DELETE' })
    renderModelPicker()
    syncProviderCardsFromConfig()
    await refreshHealth()
    toast(`已删除提供商「${label}」，重开不再出现`, 4000)
  } catch (err) {
    btn.disabled = false
    btn.textContent = '删除'
    toast('删除失败：' + String(err.message || err), 4500)
  }
}

/** 设为当前提供商：立即落盘。 */
async function persistActiveProvider(key) {
  if (!confirmSettingsEdit('切换当前提供商')) return false
  state.config = await api('/api/config', { method: 'PUT', body: { llm: { active: key } } })
  renderModelPicker()
  syncProviderCardsFromConfig()
  await refreshHealth()
  return true
}

/** 删除模型行：从未落盘的新行直接移除；已保存的模型立即从该提供商的 models 中删掉并写盘。 */
async function removeModelRowNow(card, rowEl) {
  const key = card.dataset.key
  const prov = (state.config.llm.providers || {})[key]
  if (!prov) { rowEl.remove(); return }
  const id = rowEl.querySelector('[data-mf="id"]').value.trim()
  const savedIds = (Array.isArray(prov.models) ? prov.models : []).map(modelIdOf)
  if (!savedIds.includes(id)) {
    rowEl.remove()
    refreshCardModelSelect(card)
    return
  }
  if (!confirmSettingsEdit(`删除已保存模型「${id}」`)) return
  const patch = modelDeletePlan(prov, id)
  try {
    state.config = await api('/api/config', { method: 'PUT', body: { llm: { providers: { [key]: patch } } } })
    renderModelPicker()
    await refreshHealth()
    rowEl.remove()
    refreshCardModelSelect(card)
    toast(`已删除模型「${id}」并保存`)
  } catch (err) {
    toast('删除模型失败：' + String(err.message || err), 4000)
  }
}

function buildProviderActions(key, c) {
  const actions = el('span', 'provider-actions')
  if (c.llm.active === key) {
    actions.appendChild(elText('span', 'badge small-badge', '当前使用'))
  } else {
    const useBtn = elText('button', 'btn ghost small', '设为当前')
    useBtn.type = 'button'
    useBtn.onclick = async () => {
      useBtn.disabled = true
      try {
        const ok = await persistActiveProvider(key)
        if (!ok) useBtn.disabled = false
      } catch (err) {
        toast('切换失败：' + String(err.message || err), 4000)
        useBtn.disabled = false
      }
    }
    actions.appendChild(useBtn)
  }
  const del = elText('button', 'btn ghost small', '删除')
  del.type = 'button'
  del.onclick = () => deleteProviderNow(key, del)
  actions.appendChild(del)
  return actions
}

function buildProviderCard(key, p, c) {
  const card = el('div', 'provider-card' + (c.llm.active === key ? ' is-active' : ''))
  card.dataset.key = key

  const head = el('div', 'provider-head')
  head.append(elText('span', 'provider-name', p.name || key), elText('span', 'provider-id', key))
  head.appendChild(buildProviderActions(key, c))
  card.appendChild(head)

  const keyRow = el('div', 'key-row')
  const keyInput = el('input')
  keyInput.type = 'password'
  keyInput.dataset.field = 'apiKey'
  keyInput.value = ''
  keyInput.autocomplete = 'off'
  keyInput.placeholder = p.hasKey ? '已配置密钥，留空则不修改' : `填入 API 密钥，保存后写入环境变量（${p.apiKeyEnv || '自动生成'}）`
  const showBtn = elText('button', 'icon-btn', '显示'); showBtn.type = 'button'
  showBtn.onclick = () => { keyInput.type = keyInput.type === 'password' ? 'text' : 'password'; showBtn.textContent = keyInput.type === 'password' ? '显示' : '隐藏' }
  keyRow.append(keyInput, showBtn)
  card.appendChild(fieldLabel('API 密钥（DPAPI 加密存入 data\\secrets.dat，不写配置和系统环境变量）', keyRow))

  const envName = p.apiKeyEnv || '保存时自动生成环境变量名'
  const health = (state.config && state.config.secretsHealth) || {}
  let tipText = `未检测到密钥。请填写 API 密钥后点「保存」，会加密存入 data\\secrets.dat（进程内环境变量名 ${envName}）。`
  let tipClass = 'missing'
  if (health.decryptFailed) {
    tipText = '密钥文件 data\\secrets.dat 在当前电脑无法解密（可能换机/重装）。请在「密钥与备份」导入口令备份，或重新填写 API 密钥并保存。'
  } else if (p.envDetected || p.hasKey) {
    tipText = `已配置密钥：DPAPI 加密保存在 data\\secrets.dat（运行时同步到进程环境变量 ${envName}，不写配置和系统环境变量，留空即保持原密钥）`
    tipClass = 'ok'
  }
  card.appendChild(elText('div', 'tip env-tip ' + tipClass, tipText))

  const grid1 = el('div', 'grid-2')
  const baseUrl = el('input'); baseUrl.type = 'text'; baseUrl.dataset.field = 'baseUrl'; baseUrl.value = p.baseUrl || ''; baseUrl.placeholder = defaultProtocolUrl(p.protocol)
  const protocol = protocolSelect(p.protocol)
  protocol.onchange = () => { baseUrl.placeholder = defaultProtocolUrl(protocol.value) }
  grid1.append(fieldLabel('API 地址', baseUrl), fieldLabel('API 协议', protocol))
  card.appendChild(grid1)

  const grid2 = el('div', 'grid-2')
  const modelSel = el('select'); modelSel.dataset.field = 'model'
  modelSel.onchange = () => { markCurrentRow(card); syncCardEffortSelect(card) }
  const effort = effortSelect(p.reasoningEffort)
  grid2.append(fieldLabel('当前模型', modelSel), fieldLabel('推理强度（模型不支持时自动用其支持档位）', effort))
  card.appendChild(grid2)

  const adv = el('details', 'provider-advanced')
  adv.appendChild(elText('summary', '', '自定义设置（名称 / 环境变量 / 默认容量）'))
  const advGrid = el('div', 'grid-2')
  const name = el('input'); name.type = 'text'; name.dataset.field = 'name'; name.value = p.name || ''
  const apiKeyEnv = el('input'); apiKeyEnv.type = 'text'; apiKeyEnv.dataset.field = 'apiKeyEnv'; apiKeyEnv.value = p.apiKeyEnv || ''
  advGrid.append(fieldLabel('显示名称 name', name), fieldLabel('密钥环境变量名 apiKeyEnv', apiKeyEnv))
  const advGrid2 = el('div', 'grid-2')
  const cw = el('input'); cw.type = 'text'; cw.dataset.field = 'contextWindow'; cw.placeholder = '留空按模型自动'; cw.value = formatTokens(p.contextWindow)
  const maxTokens = el('input'); maxTokens.type = 'text'; maxTokens.dataset.field = 'maxTokens'; maxTokens.placeholder = '留空按模型自动'; maxTokens.value = formatTokens(p.maxTokens)
  advGrid2.append(fieldLabel('提供商默认上下文窗口', cw), fieldLabel('提供商默认最大输出', maxTokens))
  adv.append(advGrid, advGrid2)
  card.appendChild(adv)

  const sec = el('div', 'model-section')
  const secHead = el('div', 'model-sec-head')
  secHead.appendChild(elText('span', 'model-sec-title', '模型'))
  const rightTools = el('span', 'right-tools')
  const fetchBtn = elText('button', 'btn ghost small', '获取可用模型'); fetchBtn.type = 'button'
  const testBtn = elText('button', 'btn ghost small', '测试连接'); testBtn.type = 'button'
  rightTools.append(fetchBtn, testBtn)
  secHead.appendChild(rightTools)
  sec.appendChild(secHead)
  const fetchTip = el('div', 'tip fetch-tip')
  const fetchPanel = el('div', 'fetch-panel hidden')
  const listEl = el('div', 'models-list')
  for (const m of (Array.isArray(p.models) ? p.models : [])) listEl.appendChild(createModelRow(m, { protocol: p.protocol || 'openai', onChange: () => refreshCardModelSelect(card), onRemove: (rowEl) => removeModelRowNow(card, rowEl) }))
  const foot = el('div')
  const addBtn = elText('button', 'btn ghost small add-model-btn', '＋ 添加模型'); addBtn.type = 'button'
  addBtn.onclick = () => {
    listEl.appendChild(createModelRow({}, { expanded: true, newModel: true, protocol: protocol.value, onChange: () => refreshCardModelSelect(card) }))
    refreshCardModelSelect(card)
    settingsDirty = true
  }
  foot.appendChild(addBtn)
  sec.append(fetchTip, fetchPanel, listEl, foot)
  card.appendChild(sec)

  bindFetchModels({
    btn: fetchBtn, panel: fetchPanel, tipEl: fetchTip, listEl,
    getForm: () => { const v = readProviderFromCard(card, false); return { key, protocol: v.protocol, baseUrl: v.baseUrl, apiKey: v.apiKey } },
    onAdded: () => { refreshCardModelSelect(card); settingsDirty = true },
  })
  bindTestConnection(testBtn, fetchTip, () => { const v = readProviderFromCard(card, false); return { key, protocol: v.protocol, baseUrl: v.baseUrl, apiKey: v.apiKey, model: v.model } })
  refreshCardModelSelect(card)
  return card
}

function renderProviderCards(c) {
  const box = $('providerCards')
  box.innerHTML = ''
  for (const [key, p] of Object.entries(c.llm.providers || {})) {
    box.appendChild(buildProviderCard(key, p, c))
  }
}

function syncProviderCardsFromConfig() {
  const c = state.config
  if (!c || !c.llm) return
  const box = $('providerCards')
  const providers = c.llm.providers || {}
  for (const card of [...box.children]) {
    if (!providers[card.dataset.key]) card.remove()
  }
  for (const [key, p] of Object.entries(providers)) {
    let card = [...box.children].find((x) => x.dataset.key === key)
    if (!card) {
      box.appendChild(buildProviderCard(key, p, c))
      continue
    }
    card.classList.toggle('is-active', c.llm.active === key)
    const nameEl = card.querySelector('.provider-name')
    if (nameEl) nameEl.textContent = p.name || key
    const actions = card.querySelector('.provider-actions')
    if (actions) actions.replaceWith(buildProviderActions(key, c))
  }
  renderActiveOptions(c)
}

function renderActiveOptions(c) {
  const sel = $('cfgActiveProvider')
  sel.innerHTML = ''
  for (const [key, p] of Object.entries(c.llm.providers || {})) {
    const o = el('option')
    o.value = key
    o.textContent = `${p.name || key}（${key}）`
    sel.appendChild(o)
  }
  sel.value = c.llm.providers && c.llm.providers[c.llm.active] ? c.llm.active : ''
  const row = $('activeProviderRow')
  if (row) row.classList.toggle('hidden', Object.keys(c.llm.providers || {}).length === 0)
}

function renderSubModels(c) {
  const box = $('subModelList')
  if (!box) return
  clearNodeChildren(box)
  const domains = (Array.isArray(state.domains) ? state.domains : []).filter((d) => PRIMARY_DOMAIN_IDS.includes(d.id))
  if (!domains.length) { box.appendChild(elText('div', 'tip', '暂无子领域')); return }
  const r = c.resolved || {}
  const defLabel = `跟随主模型（${r.name || r.provider || '未配置'} · ${r.model || '未配置'}）`
  for (const d of domains) {
    const row = el('div', 'sub-model-row')
    const info = el('div', 'sub-model-info')
    info.append(elText('span', 'sub-model-name', d.name), elText('span', 'provider-id', d.id))
    if (d.skillName) info.append(elText('span', 'provider-id', `专属技能：${d.skillName}`))
    if (Array.isArray(d.subFields) && d.subFields.length) info.append(elText('span', 'provider-id', `二级领域：${d.subFields.join('、')}`))
    if (Array.isArray(d.tools) && d.tools.length) {
      const tip = elText('span', 'provider-id', `专属工具（${d.tools.length}）：${d.tools.map((t) => t.name).join('、')}`)
      tip.title = d.tools.map((t) => `${t.name}：${t.description || ''}`).join('\n')
      info.append(tip)
    }
    const sel = el('select', 'sub-model-select')
    sel.dataset.domain = d.id
    const def = el('option')
    def.value = ''
    def.textContent = defLabel
    sel.appendChild(def)
    for (const [key, p] of Object.entries(c.llm.providers || {})) {
      const ids = []
      for (const m of p.models || []) if (m && m.id && !ids.includes(m.id)) ids.push(m.id)
      if (p.model && !ids.includes(p.model)) ids.push(p.model)
      if (!ids.length) continue
      const og = el('optgroup')
      og.label = `${p.name || key}（${key}）`
      for (const id of ids) {
        const o = el('option')
        o.value = JSON.stringify([key, id])
        o.textContent = id
        og.appendChild(o)
      }
      sel.appendChild(og)
    }
    const saved = c.subModels && c.subModels[d.id]
    if (saved && saved.provider && saved.model) sel.value = JSON.stringify([saved.provider, saved.model])
    if (!sel.value) sel.value = ''
    row.append(info, sel)
    box.appendChild(row)
  }
}

function collectSubModels() {
  const out = {}
  for (const sel of document.querySelectorAll('#subModelList select[data-domain]')) {
    if (!sel.value) continue
    try {
      const [provider, model] = JSON.parse(sel.value)
      if (provider && model) out[sel.dataset.domain] = { provider, model }
    } catch { /* 忽略坏值 */ }
  }
  return out
}

function renderSecretsHealth() {
  const tip = $('secretsHealthTip')
  if (!tip) return
  const h = (state.config && state.config.secretsHealth) || {}
  if (h.decryptFailed) {
    tip.className = 'tip env-tip missing'
    tip.textContent = '⚠ 密钥文件无法在当前电脑解密（可能换机或重装）。请用口令导入此前的密钥备份，或重新填写各提供商的 API 密钥并保存。'
  } else if (h.fileExists) {
    tip.className = 'tip env-tip ok'
    tip.textContent = '密钥文件 data\\secrets.dat 已存在并可用（Windows DPAPI 加密，仅本机当前用户可解密）。'
  } else {
    tip.className = 'tip env-tip'
    tip.textContent = '尚未保存密钥。填写 API 密钥并保存后会加密写入 data\\secrets.dat；更换电脑前请先导出加密备份。'
  }
}

async function exportSecretsBackupUI() {
  const pass = String($('secretsBackupPass').value || '')
  if (pass.length < 4) return toast('请先填写至少 4 位的备份口令', 3500)
  try {
    const r = await api('/api/secrets/export', { method: 'POST', body: { passphrase: pass } })
    const blob = new Blob([r.backup || ''], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `全领域智能助手-密钥备份-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    toast('密钥备份已导出，请妥善保存备份文件和口令', 4000)
  } catch (err) { toast('导出失败：' + String((err && err.message) || err), 4500) }
}

async function importSecretsBackupUI() {
  const fileInput = $('secretsImportFile')
  const file = fileInput && fileInput.files && fileInput.files[0]
  if (!file) return
  const pass = String($('secretsBackupPass').value || '')
  if (pass.length < 4) { fileInput.value = ''; return toast('请先在备份口令里填写导出时设置的口令', 3500) }
  if (settingsDirty && !confirm('导入密钥备份会刷新设置表单，当前未保存的修改将丢失。是否继续？')) {
    fileInput.value = ''
    return
  }
  try {
    const backup = await file.text()
    const r = await api('/api/secrets/import', { method: 'POST', body: { passphrase: pass, backup } })
    state.config = await api('/api/config')
    fillSettings({ force: true })
    await refreshHealth()
    toast(`已导入 ${Number(r.count) || 0} 条密钥备份`, 4000)
  } catch (err) { toast('导入失败：' + String((err && err.message) || err), 5000) } finally { fileInput.value = '' }
}

async function refreshProtectionStatus() {
  const tip = $('protectionTip')
  const btn = $('protectionRollbackBtn')
  if (!tip) return
  try {
    const s = await api('/api/protection')
    if (!s.sealed) {
      tip.textContent = '尚未建立程序文件保护基线：安装包安装完成后会自动建立；当前未启用哈希校验与只读锁定。' + (s.error && !/尚未建立/.test(s.error) ? '（' + s.error + '）' : '')
      if (btn) btn.disabled = true
      return
    }
    const mismatches = Array.isArray(s.mismatches) ? s.mismatches : []
    const state = s.ok ? '正常' : `检测到 ${mismatches.length} 处改动（${mismatches.slice(0, 3).map((m) => m.path).join('、')}${mismatches.length > 3 ? '…' : ''}）`
    const when = s.sealedAt ? new Date(s.sealedAt).toLocaleString('zh-CN', { hour12: false }) : '未知'
    tip.textContent = `保护基线：${Number(s.fileCount) || 0} 个文件（${when} 建立）；当前状态：${state}；目录只读：${s.locked ? '已锁定' : '未锁定'}；备份：${s.backupHealthy === false ? '不完整' : '可用'}。`
    if (btn) btn.disabled = false
  } catch (err) {
    tip.textContent = '读取程序文件保护状态失败：' + String((err && err.message) || err)
  }
}

async function rollbackProgramFilesUI() {
  if (!confirm('确定从保护备份回滚程序文件？程序自身代码与前端会恢复到保护基线，新增文件会被移除；用户数据、配置、密钥与工作区不受影响。回滚后需要重启软件生效。')) return
  try {
    const r = await api('/api/protection/rollback', { method: 'POST', body: {} })
    toast(`已回滚程序文件（恢复 ${(r.restored || []).length} 个，移除 ${(r.removed || []).length} 个），请重启软件生效`, 5000)
    await refreshProtectionStatus()
  } catch (err) { toast('回滚失败：' + String((err && err.message) || err), 5000) }
}

function isSettingsDraftControl(target) {
  if (!target || !target.closest) return false
  if (!target.closest('#settingsMask')) return false
  if (target.closest('#addProviderForm, .fetch-panel')) return false
  const id = target.id || ''
  if (['uiThemeTransparency', 'uiShowUsage', 'uiStepDetail', 'uiReplyKeep', 'secretsBackupPass', 'secretsImportFile', 'cfgActiveProvider', 'protectionRefreshBtn', 'protectionRollbackBtn'].includes(id)) return false
  return true
}

function fillSettings({ force = false } = {}) {
  const c = state.config
  if (!c) return false
  if (settingsDirty && !force) return false
  $('cfgWorkspaceDir').value = c.workspaceDir || ''
  $('cfgKnowledgeDir').value = c.knowledgeDir || ''
  refreshKnowledgeStatusTip()
  $('cfgEngineeringRules').value = c.engineeringRules || ''
  $('cfgUserIdentity').value = c.userIdentity || ''
  $('cfgAssistantIdentity').value = c.assistantIdentity || ''
  $('cfgPort').value = c.port || 8790
  $('cfgPermission').value = c.permissions && c.permissions.mode === 'full' ? 'full' : 'workspace'
  const ctx = c.context || {}
  $('cfgAutoCompact').checked = ctx.autoCompact !== false
  const cp = Number(ctx.compactPercent) || 80
  $('cfgCompactPercent').value = String(cp)
  $('cfgCompactPercentVal').textContent = cp + '%'
  renderActiveOptions(c)
  renderProviderCards(c)
  renderSubModels(c)
  renderSecretsHealth()
  renderAssistantIdentity()
  const ui = uiPrefs()
  applyTheme(ui.themeTransparency)
  $('uiShowUsage').checked = ui.showUsage !== false
  $('uiStepDetail').value = ui.stepDetail || 'detailed'
  $('uiReplyKeep').value = ui.replyKeep || 'all'
  $('kbResolvedTip').textContent = '当前生效：工作区 ' + c.resolved.workspaceDir + '；交付目录 ' + (c.resolved.outputsDir || '')
  if ($('kbCasesTip')) $('kbCasesTip').textContent = '记录自动归档目录：' + (c.resolved.recordsDir || '')
  $('settingsMsg').textContent = ''
  settingsDirty = false
  return true
}

async function saveUiPrefs() {
  const ui = {
    showUsage: $('uiShowUsage').checked,
    stepDetail: $('uiStepDetail').value,
    replyKeep: $('uiReplyKeep').value,
    themeTransparency: clampThemeTransparency($('uiThemeTransparency').value),
  }
  try {
    state.config = await api('/api/config', { method: 'PUT', body: { ui } })
    applyTheme()
    toast('展示设置已生效')
    if (!state.streaming && state.current) {
      const sid = state.current.id
      const seq = openSeq
      const pendingVer = pendingVersion(sid)
      try {
        const s = await api('/api/sessions/' + sid)
        if (seq !== openSeq || !state.current || state.current.id !== sid) return
        reconcilePendingFromServer(s, pendingVer)
        if (!s.active) dropPendingPermissions(sid)
        state.current = s
        renderStored()
      } catch {
        if (seq === openSeq && state.current && state.current.id === sid) renderStored()
      }
    }
  } catch (err) {
    applyTheme()
    toast('保存展示设置失败：' + String(err.message || err), 4000)
  }
}

function openAddForm() {
  const box = $('newProvModels')
  if (!box.children.length) box.appendChild(createModelRow({}, { expanded: true, newModel: true, protocol: $('newProvProtocol').value }))
  $('addProviderForm').classList.remove('hidden')
  $('newProvFetchPanel').classList.add('hidden')
  $('newProvFetchTip').textContent = ''
}

/* ───────── 定时任务 ───────── */

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const SCHEDULE_STATUS_LABEL = { success: '上次成功', error: '上次失败', running: '运行中' }

function fmtScheduleTime(ts) {
  if (!ts) return '—'
  const d = new Date(Number(ts))
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function toLocalDatetimeValue(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

function scheduleDesc(sc) {
  if (!sc || typeof sc !== 'object') return ''
  if (sc.type === 'once') return `${fmtScheduleTime(sc.at)} 执行一次`
  if (sc.type === 'daily') return `每天 ${sc.time}`
  if (sc.type === 'weekly') return `每${WEEKDAY_NAMES[Number(sc.weekday) || 0]} ${sc.time}`
  if (sc.type === 'interval') {
    const n = Number(sc.minutes) || 0
    if (n % 1440 === 0) return `每 ${n / 1440} 天`
    if (n % 60 === 0) return `每 ${n / 60} 小时`
    return `每 ${n} 分钟`
  }
  return ''
}

function updateScheduleBadge() {
  const enabled = state.schedules.filter((s) => s.enabled || s.running).length
  const badge = $('scheduleBadge')
  badge.textContent = String(enabled)
  badge.classList.toggle('hidden', !enabled)
}

async function refreshSchedules() {
  const out = await api('/api/schedules')
  state.schedules = Array.isArray(out.schedules) ? out.schedules : []
  updateScheduleBadge()
  if (!$('scheduleMask').classList.contains('hidden')) renderScheduleList()
}

function openSchedulesModal() {
  $('scheduleMask').classList.remove('hidden')
  $('scheduleEditor').classList.add('hidden')
  state.scheduleEditId = ''
  $('scheduleList').innerHTML = '<div class="schedule-empty">正在读取定时任务…</div>'
  refreshSchedules().catch((err) => {
    $('scheduleList').innerHTML = ''
    $('scheduleList').appendChild(elText('div', 'schedule-empty', '读取失败：' + String((err && err.message) || err)))
  })
}

function closeSchedulesModal() {
  $('scheduleMask').classList.add('hidden')
  $('scheduleEditor').classList.add('hidden')
  state.scheduleEditId = ''
}

/* ───────── 自动化任务 ───────── */

const AUTO_RUN_CONFIRM = '即将开启并执行自动化任务。\n\n运行期间不再弹窗请求授权：助手可直接读写工作区外文件、执行终端命令、控制电脑（含任意软件的键鼠与剪贴板操作）并启动本机软件；连续失败也不会自动停止，只有点「停止」或任务完成才结束。\n\n密钥、程序自身文件、系统级破坏命令等硬底线仍会被拒绝。只运行你信任的任务。确认开启并执行？'

function updateAutomationBadge() {
  const badge = $('automationBadge')
  if (!badge) return
  const n = state.automations.length
  badge.textContent = String(n)
  badge.classList.toggle('hidden', !n)
}

async function refreshAutomations() {
  const out = await api('/api/automations')
  state.automations = Array.isArray(out.automations) ? out.automations : []
  updateAutomationBadge()
  if (!$('automationMask').classList.contains('hidden')) renderAutomationList()
}

function openAutomationModal() {
  $('automationMask').classList.remove('hidden')
  $('automationEditor').classList.add('hidden')
  state.automationEditId = ''
  $('automationList').innerHTML = '<div class="schedule-empty">正在读取自动化任务…</div>'
  refreshAutomations().catch((err) => {
    $('automationList').innerHTML = ''
    $('automationList').appendChild(elText('div', 'schedule-empty', '读取失败：' + String((err && err.message) || err)))
  })
}

function closeAutomationModal() {
  $('automationMask').classList.add('hidden')
  $('automationEditor').classList.add('hidden')
  state.automationEditId = ''
}

function openAutomationEditor(task) {
  state.automationEditId = task ? task.id : ''
  $('autoTitle').value = task?.title || ''
  $('autoPlan').value = task?.plan || ''
  $('autoRules').value = task?.rules || ''
  $('autoAcceptance').value = task?.acceptance || ''
  $('automationEditor').classList.remove('hidden')
  $('automationEditor').scrollIntoView({ block: 'nearest' })
  $('autoTitle').focus()
}

async function saveAutomationEditor({ closeEditor = true, silent = false } = {}) {
  const title = $('autoTitle').value.trim()
  const plan = $('autoPlan').value.trim()
  const rules = $('autoRules').value.trim()
  const acceptance = $('autoAcceptance').value.trim()
  if (!title) { toast('请填写任务名称'); return null }
  if (!plan) { toast('请填写任务计划'); return null }
  const body = { title, plan, rules, acceptance }
  const btn = $('autoSaveBtn')
  btn.disabled = true
  try {
    const out = state.automationEditId
      ? await api('/api/automations/' + encodeURIComponent(state.automationEditId), { method: 'PUT', body })
      : await api('/api/automations', { method: 'POST', body })
    state.automations = Array.isArray(out.automations) ? out.automations : state.automations
    const saved = out.automation
    state.automationEditId = saved?.id || ''
    updateAutomationBadge()
    renderAutomationList()
    if (closeEditor) {
      $('automationEditor').classList.add('hidden')
      state.automationEditId = ''
    }
    if (!silent) toast('自动化任务已保存')
    return saved
  } catch (err) {
    toast('保存自动化任务失败：' + String((err && err.message) || err), 4500)
    return null
  } finally {
    btn.disabled = false
  }
}

function automationDisplayText(t) {
  if (t && t.displayText) return t.displayText
  const parts = [`【自动化任务】${t.title}`, '', '【任务计划】', t.plan]
  if (t.rules) parts.push('', '【操作规程】', t.rules)
  if (t.acceptance) parts.push('', '【交付与验收要求】', t.acceptance)
  return parts.join('\n')
}

async function confirmAutomationRisk() {
  if (!confirm(AUTO_RUN_CONFIRM)) return false
  toast('已开启自动化执行：本轮运行期间不再弹窗请求授权，点会话里的「停止」可终止', 4200)
  return true
}

async function launchAutomationTask(t) {
  if (!(await confirmAutomationRisk())) return
  closeAutomationModal()
  await sendMessage({
    automation: {
      id: t.id,
      sessionTitle: '[自动化] ' + t.title,
      displayText: automationDisplayText(t),
    },
  })
}

async function executeSavedAutomation(t) {
  await launchAutomationTask(t)
}

async function runAutomationFromEditor() {
  const saved = await saveAutomationEditor({ closeEditor: false, silent: true })
  if (!saved) return
  await launchAutomationTask(saved)
}

function renderAutomationList() {
  const box = $('automationList')
  if (!box || $('automationMask').classList.contains('hidden')) return
  box.innerHTML = ''
  if (!state.automations.length) {
    box.appendChild(elText('div', 'schedule-empty', '还没有自动化任务，点击「＋ 新建自动化任务」填写任务计划与操作规程。'))
    return
  }
  for (const t of state.automations.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    const card = el('div', 'schedule-card')
    const head = el('div', 'schedule-head')
    head.append(elText('span', 'schedule-title', t.title || '未命名任务'), elText('span', 'schedule-status', t.runCount ? `已执行 ${t.runCount} 次` : '未执行'))
    card.appendChild(head)
    const meta = elText('div', 'schedule-meta', t.lastRunAt ? `上次执行：${fmtScheduleTime(t.lastRunAt)}` : `创建时间：${fmtScheduleTime(t.createdAt)}`)
    card.appendChild(meta)
    const preview = [`任务计划：${t.plan}`]
    if (t.rules) preview.push(`操作规程：${t.rules}`)
    if (t.acceptance) preview.push(`验收要求：${t.acceptance}`)
    card.appendChild(elText('div', 'schedule-prompt', preview.join('\n')))
    const actions = el('div', 'schedule-actions')
    const runBtn = elText('button', 'btn primary small', '执行')
    runBtn.type = 'button'
    runBtn.onclick = () => executeSavedAutomation(t)
    const editBtn = elText('button', 'btn ghost small', '编辑')
    editBtn.type = 'button'
    editBtn.onclick = () => openAutomationEditor(t)
    const delBtn = elText('button', 'btn ghost small', '删除')
    delBtn.type = 'button'
    delBtn.onclick = async () => {
      if (!confirm(`删除自动化任务「${t.title}」？已生成的会话记录不会被删除。`)) return
      try {
        const out = await api('/api/automations/' + encodeURIComponent(t.id), { method: 'DELETE' })
        state.automations = Array.isArray(out.automations) ? out.automations : state.automations.filter((x) => x.id !== t.id)
        updateAutomationBadge()
        renderAutomationList()
        toast('已删除自动化任务')
      } catch (err) {
        toast('删除失败：' + String((err && err.message) || err), 4000)
      }
    }
    actions.append(runBtn, editBtn)
    if (t.lastSessionId) {
      const viewBtn = elText('button', 'btn ghost small', '查看上次会话')
      viewBtn.type = 'button'
      viewBtn.onclick = async () => {
        closeAutomationModal()
        try { await openSession(t.lastSessionId) } catch (err) { toast('上次会话不存在：' + String((err && err.message) || err), 3600) }
      }
      actions.appendChild(viewBtn)
    }
    actions.appendChild(delBtn)
    card.appendChild(actions)
    box.appendChild(card)
  }
}

/* ───────── 自我进化：自定义工具与 BUG 修复记录 ───────── */

function updateToolsBadge() {
  const badge = $('toolsBadge')
  if (!badge) return
  const n = state.tools.length
  badge.textContent = String(n)
  badge.classList.toggle('hidden', !n)
}

async function refreshTools() {
  const [t, b] = await Promise.all([api('/api/tools'), api('/api/bugs')])
  state.tools = Array.isArray(t.tools) ? t.tools : []
  state.bugs = Array.isArray(b.bugs) ? b.bugs : []
  updateToolsBadge()
  if (!$('toolsMask').classList.contains('hidden')) renderToolsModal()
}

function openToolsModal() {
  $('toolsMask').classList.remove('hidden')
  $('toolsList').innerHTML = '<div class="schedule-empty">正在读取自定义工具…</div>'
  $('bugsList').innerHTML = '<div class="schedule-empty">正在读取 BUG 修复记录…</div>'
  refreshTools().catch((err) => {
    const msg = '读取失败：' + String((err && err.message) || err)
    $('toolsList').innerHTML = ''
    $('bugsList').innerHTML = ''
    $('toolsList').appendChild(elText('div', 'schedule-empty', msg))
  })
}

function closeToolsModal() {
  $('toolsMask').classList.add('hidden')
}

function expertExamplePrompts(name, d) {
  const map = {
    office: ['起草一份关于开展冬季安全大检查的通知红头公文并导出 Word', '把这段宣传文案用工具去AI味并改得更自然：随着科技的发展，我们赋能行业…'],
    tech: ['写一个 Node 脚本解析日志统计错误数，先做语法检查并告诉我用法', '计算一间办公室照明插座电力负荷并出计算表'],
    science: ['推导并计算一道概率统计题，给出公式步骤并用脚本数值验证', '查 NASA 最新火星探测公开数据并整理成对比表'],
    health: ['查最新版高血压防治指南要点，整理成带信源链接的健康科普表（非个人处方）', '设计一周常见作物病虫害排查清单与低毒药剂安全间隔期 Excel'],
    social: ['用博弈论框架分析一家连锁店定价策略并给量化支付矩阵', '设计一份李克特量表的社会调查问卷并说明抽样与样本量'],
    humanities: ['考证一个唐诗名句的权威原文与版本出处，并做文学赏析', '写一段 3 分钟短片剧本并用 Excel 拆分镜表'],
    frontier: ['追踪近期多模态模型前沿论文（核对 arXiv 原文链接）并做基准对比表', '评估 AI+医疗 交叉方向的技术成熟度与落地瓶颈'],
    public: ['查一份现行有效国家政策原文（核对文号与施行日期）并做新旧对比表', '编制一份社区防汛应急预案与物资清单 Excel'],
    culture: ['设计 3 条周末短途文化游线路并做门票交通预算表', '整理 5 项国家级非遗项目信息（核对官网批次名录）成 Word 图录'],
  }
  if (map[d?.id]) return map[d.id]
  if (d && Array.isArray(d.subFields) && d.subFields.length) {
    return [
      `请作为${name}专家，围绕「${d.subFields[0]}」帮我出一份专业方案并导出 Word 到 输出/ 目录。`,
      `帮我解答${name}领域中关于「${d.subFields[1] || d.subFields[0]}」的具体问题：`,
    ]
  }
  return [
    `你是${name}领域专家，请帮我出一份本领域的专业方案，给清核心结论、具体执行步骤并导出 Word 到 输出/ 目录。`,
    `帮我解答${name}领域的这个问题：`,
  ]
}

function renderExpertsGrid() {
  const grid = $('expertsGrid')
  if (!grid) return
  clearNodeChildren(grid)
  const kw = String($('expertFilterInput')?.value || '').trim().toLowerCase()
  const all = (Array.isArray(state.domains) ? state.domains : []).filter((d) => PRIMARY_DOMAIN_IDS.includes(d.id))
  const list = all.filter((d) => {
    if (!kw) return true
    const hay = [d.name, d.id, d.brief, ...(d.subFields || []), ...(d.tools || []).map((t) => `${t.name} ${t.description || ''}`)].join(' ').toLowerCase()
    return hay.includes(kw)
  })
  if (!list.length) {
    grid.appendChild(elText('div', 'schedule-empty', all.length ? '没有匹配的内置大类专家，可在下方「动态专项专家」输入该领域名称直接与专家对话。' : '正在加载专家目录，请稍候…'))
    return
  }
  for (const d of list) {
    const card = el('div', 'schedule-card expert-card')
    const head = el('div', 'schedule-head')
    const title = elText('span', 'schedule-title', d.name)
    title.style.flex = '1'
    head.append(title, elText('span', 'schedule-status', `${(d.tools || []).length} 个专属工具`))
    card.appendChild(head)
    card.appendChild(elText('div', 'expert-brief', d.brief || ''))
    if (Array.isArray(d.subFields) && d.subFields.length) {
      const chips = el('div', 'expert-chips')
      for (const s of d.subFields.slice(0, 8)) chips.appendChild(elText('span', 'expert-chip', s))
      if (d.subFields.length > 8) chips.appendChild(elText('span', 'expert-chip', `等 ${d.subFields.length} 个`))
      card.appendChild(chips)
    }
    const actions = el('div', 'schedule-actions')
    const btn = elText('button', 'btn primary small', '进入专家对话')
    btn.type = 'button'
    btn.onclick = (e) => { e.stopPropagation(); enterExpertDraft(d.id, d.name) }
    actions.appendChild(btn)
    card.appendChild(actions)
    card.onclick = () => enterExpertDraft(d.id, d.name)
    card.style.cursor = 'pointer'
    grid.appendChild(card)
  }
}

function openExpertsModal() {
  const mask = $('expertsMask')
  if (!mask) return
  mask.classList.remove('hidden')
  renderExpertsGrid()
  api('/api/status').then((h) => {
    if (Array.isArray(h?.domains)) state.domains = h.domains
    if (!mask.classList.contains('hidden')) renderExpertsGrid()
  }).catch(() => {})
}

function closeExpertsModal() {
  const mask = $('expertsMask')
  if (mask) mask.classList.add('hidden')
}

function enterExpertDraft(expertKey, expertName) {
  const key = String(expertKey || '').trim()
  if (!key) return
  const d = (Array.isArray(state.domains) ? state.domains : []).find((x) => x.id === key || x.name === key) || null
  const label = String(expertName || (d && d.name) || key).trim()
  openSeq += 1
  followOutput = true
  saveComposerDraft()
  stopLivePoll()
  for (const entry of state.streams.values()) if (entry.live) disposeLive(entry.live)
  state.current = null
  state.pendingExpert = { key, name: label }
  state.currentDraftKey = nextNewDraftKey()
  resetBranchView()
  showComposerDraft(state.currentDraftKey)
  renderStored()
  renderSessionList()
  syncBusy()
  syncExpertChrome()
  closeExpertsModal()
  inputEl.focus()
}

function startCustomExpertFromModal() {
  const v = String($('customExpertInput')?.value || '').trim()
  if (!v) { toast('请先输入一个领域名称（如 汽车维修、咖啡烘焙）', 3000); return }
  enterExpertDraft(v, v)
}

function bugFixPrompt(b) {
  const id = String(b?.id || '')
  const lines = [`请自我修复 BUG ${id}「${b?.title || '未命名 BUG'}」。`]
  if (b?.symptom) lines.push(`现象：${b.symptom}`)
  if (b?.steps) lines.push(`复现步骤：${b.steps}`)
  if (b?.error) lines.push(`报错：${b.error}`)
  if (b?.rootCause) lines.push(`已有根因记录：${b.rootCause}`)
  lines.push('请先在源码目录核对当前代码与修复状态：已修好就直接调用 tool_manager action=fix_bug 提交 id、rootCause、filesChanged、summary 闭环；未修好则在权限内定位根因、做最小修复并补对应回归测试，再调用 fix_bug 由运行时自动跑全量内置测试验证。')
  return lines.join('\n')
}

function startBugFixUI(b) {
  if (!b || !b.id) return false
  closeToolsModal()
  inputEl.value = bugFixPrompt(b)
  if (typeof resizeComposerInput === 'function') resizeComposerInput()
  inputEl.focus()
  sendMessage()
  return true
}

async function deleteBugRecordUI(id, title, btn) {
  if (!confirm(`删除这条修复记录「${title || id}」？\n只删除历史记录，不会撤销已修改的程序代码或已创建的工具。`)) return false
  if (btn) btn.disabled = true
  try {
    const out = await api('/api/bugs/' + encodeURIComponent(id), { method: 'DELETE' })
    state.bugs = Array.isArray(out.bugs) ? out.bugs : state.bugs.filter((x) => x.id !== id)
    renderToolsModal()
    toast('已删除这条修复记录')
    return true
  } catch (err) {
    toast('删除失败：' + String((err && err.message) || err), 4200)
    if (btn) btn.disabled = false
    return false
  }
}

async function clearBugRecordsUI() {
  if (!state.bugs.length) return false
  if (!confirm(`确定清空全部 ${state.bugs.length} 条 BUG 修复记录？\n只删除历史记录，不会撤销已修改的程序代码或已创建的工具。`)) return false
  try {
    const out = await api('/api/bugs', { method: 'DELETE' })
    state.bugs = Array.isArray(out.bugs) ? out.bugs : []
    renderToolsModal()
    toast('已清空 BUG 修复记录')
    return true
  } catch (err) {
    toast('清空失败：' + String((err && err.message) || err), 4200)
    return false
  }
}

function renderToolsModal() {
  const toolsBox = $('toolsList')
  const bugsBox = $('bugsList')
  if (!toolsBox || !bugsBox || $('toolsMask').classList.contains('hidden')) return
  clearNodeChildren(toolsBox)
  clearNodeChildren(bugsBox)
  $('clearBugRecordsBtn').classList.toggle('hidden', !state.bugs.length)
  if (!state.tools.length) {
    toolsBox.appendChild(elText('div', 'schedule-empty', '执行任务中遇到缺工具时，助手会自动先扫本地 / 搜开源再创建自定义工具；当前还没有已创建的工具。'))
  } else {
    for (const t of state.tools) {
      const card = el('div', 'schedule-card')
      const head = el('div', 'schedule-head')
      head.append(
        elText('span', 'schedule-title', t.name),
        elText('span', 'schedule-status', t.language === 'node' ? 'Node' : 'PowerShell'),
      )
      card.appendChild(head)
      const meta = el('div', 'schedule-meta')
      meta.textContent = `归属：${t.ownerLabel || (t.owner === 'master' ? '主助手' : '公共共享')}\n用途：${t.description || '—'}${t.source ? `\n来源：${t.source}` : ''}\n更新时间：${new Date(Number(t.updatedAt) || Date.now()).toLocaleString('zh-CN', { hour12: false })}`
      card.appendChild(meta)
      const actions = el('div', 'schedule-actions')
      const delBtn = elText('button', 'btn ghost small', '删除')
      delBtn.type = 'button'
      delBtn.style.color = 'var(--danger)'
      delBtn.onclick = async () => {
        if (!confirm(`删除归属「${t.ownerLabel || ''}」的自定义工具「${t.name}」？其脚本文件也会一并删除（不影响其他归属的同名工具）。`)) return
        delBtn.disabled = true
        try {
          const ownerQ = t.owner ? '?owner=' + encodeURIComponent(t.owner) : ''
          const out = await api('/api/tools/' + encodeURIComponent(t.name) + ownerQ, { method: 'DELETE' })
          state.tools = Array.isArray(out.tools) ? out.tools : state.tools.filter((x) => x.name !== t.name)
          updateToolsBadge()
          renderToolsModal()
          toast('已删除自定义工具')
        } catch (err) {
          toast('删除失败：' + String((err && err.message) || err), 4200)
          delBtn.disabled = false
        }
      }
      actions.appendChild(delBtn)
      card.appendChild(actions)
      toolsBox.appendChild(card)
    }
  }
  if (!state.bugs.length) {
    bugsBox.appendChild(elText('div', 'schedule-empty', '执行任务中遇到软件 BUG 时，助手会自动登记、定位修复并跑回归验证；当前还没有修复记录。'))
    return
  }
  for (const b of state.bugs) {
    const fixed = b.status === 'fixed'
    const card = el('div', 'schedule-card' + (fixed ? '' : ' off'))
    const head = el('div', 'schedule-head')
    head.append(
      elText('span', 'schedule-title', b.title || '未命名 BUG'),
      elText('span', 'schedule-status' + (fixed ? ' success' : ''), fixed ? '已修复' : '待修复'),
    )
    card.appendChild(head)
    const meta = el('div', 'schedule-meta')
    let metaText = `编号：${b.id} · 登记：${new Date(Number(b.createdAt) || Date.now()).toLocaleString('zh-CN', { hour12: false })}`
    if (Array.isArray(b.filesChanged) && b.filesChanged.length) metaText += `\n改动文件：${b.filesChanged.join('、')}`
    if (b.verification) metaText += `\n验证：${b.verification.ok ? '通过' : '未通过'}（退出码 ${b.verification.exitCode ?? '—'}）`
    const metaEl = elText('div', 'schedule-meta', metaText)
    card.appendChild(metaEl)
    const detail = []
    if (b.symptom) detail.push('现象：' + b.symptom)
    if (b.rootCause) detail.push('根因：' + b.rootCause)
    if (b.summary) detail.push('修复：' + b.summary)
    if (detail.length) card.appendChild(elText('div', 'schedule-prompt', detail.join('\n')))
    const actions = el('div', 'schedule-actions')
    const fixBtn = elText('button', 'btn ' + (fixed ? 'ghost' : 'primary') + ' small', '修复')
    fixBtn.type = 'button'
    fixBtn.title = fixed ? '重新发起这个 BUG 的核查与修复闭环' : '让助手定位并修复这个 BUG，全部测试通过后自动标记已修复'
    fixBtn.onclick = () => startBugFixUI(b)
    const delBtn = elText('button', 'btn ghost small', '删除')
    delBtn.type = 'button'
    delBtn.style.color = 'var(--danger)'
    delBtn.title = '只删除这条历史记录，不回滚已修改的代码'
    delBtn.onclick = () => deleteBugRecordUI(b.id, b.title, delBtn)
    actions.append(fixBtn, delBtn)
    card.appendChild(actions)
    bugsBox.appendChild(card)
  }
}

function scheduleStatusText(s) {
  if (s.running) return { text: '运行中', cls: 'running' }
  if (!s.enabled) return { text: s.schedule?.type === 'once' && s.lastStatus === 'success' ? '已完成' : '已暂停', cls: '' }
  if (s.lastStatus === 'success') return { text: '上次成功', cls: 'success' }
  if (s.lastStatus === 'error') return { text: '上次失败', cls: 'error' }
  return { text: '待执行', cls: '' }
}

function renderScheduleList() {
  const box = $('scheduleList')
  if (!box || $('scheduleMask').classList.contains('hidden')) return
  box.innerHTML = ''
  if (!state.schedules.length) {
    box.appendChild(elText('div', 'schedule-empty', '还没有定时任务，点击「＋ 新建定时任务」创建第一个。'))
    return
  }
  for (const s of state.schedules) {
    const card = el('div', 'schedule-card' + (s.enabled || s.running ? '' : ' off'))
    const head = el('div', 'schedule-head')
    const st = scheduleStatusText(s)
    head.append(elText('span', 'schedule-title', s.title || '未命名任务'), elText('span', 'schedule-status' + (st.cls ? ' ' + st.cls : ''), st.text))
    card.appendChild(head)

    const meta = el('div', 'schedule-meta')
    meta.textContent = `调度：${scheduleDesc(s.schedule)}`
    if (s.enabled) meta.textContent += s.nextRunAt ? ` · 下次执行：${fmtScheduleTime(s.nextRunAt)}` : ' · 下次执行：未排期'
    else if (s.schedule?.type !== 'once') meta.textContent += ' · 已暂停'
    if (s.lastRunAt) meta.textContent += `\n上次执行：${fmtScheduleTime(s.lastRunAt)} · ${s.lastStatus === 'error' ? '失败' : s.lastStatus === 'success' ? '成功' : '—'}${s.runCount ? ` · 累计 ${s.runCount} 次` : ''}`
    else if (s.runCount) meta.textContent += `\n累计执行 ${s.runCount} 次`
    card.appendChild(meta)

    if (s.lastError) {
      const errLine = elText('div', 'schedule-meta', '最近错误：' + s.lastError)
      errLine.style.color = 'var(--danger)'
      card.appendChild(errLine)
    }
    if (s.prompt) card.appendChild(elText('div', 'schedule-prompt', s.prompt))

    const actions = el('div', 'schedule-actions')
    const runBtn = elText('button', 'btn ghost small', s.running ? '执行中…' : '立即执行')
    runBtn.type = 'button'
    runBtn.disabled = Boolean(s.running)
    runBtn.onclick = async () => {
      runBtn.disabled = true
      try {
        await api('/api/schedules/' + encodeURIComponent(s.id) + '/run', { method: 'POST' })
        toast(`已开始执行定时任务「${s.title}」，结果会写进固定的 [定时] 会话里`, 3600)
        await refreshSchedules()
        setTimeout(() => { refreshSchedules().catch(() => {}); if (!state.streams.size) refreshSessions().catch(() => {}) }, 1800)
        setTimeout(() => { refreshSchedules().catch(() => {}); if (!state.streams.size) refreshSessions().catch(() => {}) }, 6000)
      } catch (err) {
        toast('执行失败：' + String((err && err.message) || err), 4200)
        await refreshSchedules().catch(() => {})
      }
    }
    actions.appendChild(runBtn)

    const editBtn = elText('button', 'btn ghost small', '编辑')
    editBtn.type = 'button'
    editBtn.onclick = () => openScheduleEditor(s)
    actions.appendChild(editBtn)

    const toggleBtn = elText('button', 'btn ghost small', s.enabled ? '暂停' : '启用')
    toggleBtn.type = 'button'
    toggleBtn.disabled = Boolean(s.running)
    toggleBtn.onclick = async () => {
      toggleBtn.disabled = true
      try {
        await api('/api/schedules/' + encodeURIComponent(s.id), { method: 'PUT', body: { enabled: !s.enabled } })
        toast(s.enabled ? '已暂停定时任务' : '已启用定时任务')
        await refreshSchedules()
      } catch (err) {
        toast('操作失败：' + String((err && err.message) || err), 4200)
        await refreshSchedules().catch(() => {})
      }
    }
    actions.appendChild(toggleBtn)

    if (s.lastSessionId) {
      const openBtn = elText('button', 'btn ghost small', '打开结果会话')
      openBtn.type = 'button'
      openBtn.onclick = async () => {
        const sid = s.lastSessionId
        closeSchedulesModal()
        try { await openSession(sid) } catch (err) { toast('打开会话失败：' + String((err && err.message) || err), 4200) }
      }
      actions.appendChild(openBtn)
    }

    const delBtn = elText('button', 'btn ghost small', '删除')
    delBtn.type = 'button'
    delBtn.disabled = Boolean(s.running)
    delBtn.style.color = 'var(--danger)'
    delBtn.onclick = async () => {
      if (!confirm(`删除定时任务「${s.title}」？已生成的会话记录不会被删除。`)) return
      try {
        const out = await api('/api/schedules/' + encodeURIComponent(s.id), { method: 'DELETE' })
        state.schedules = Array.isArray(out.schedules) ? out.schedules : state.schedules.filter((x) => x.id !== s.id)
        updateScheduleBadge()
        renderScheduleList()
        toast('已删除定时任务')
      } catch (err) {
        toast('删除失败：' + String((err && err.message) || err), 4200)
      }
    }
    actions.appendChild(delBtn)
    card.appendChild(actions)
    box.appendChild(card)
  }
}

function syncScheduleRows() {
  const type = $('schType').value
  $('schWeekdayRow').classList.toggle('hidden', type !== 'weekly')
  $('schTimeRow').classList.toggle('hidden', type === 'once' || type === 'interval')
  $('schAtRow').classList.toggle('hidden', type !== 'once')
  $('schMinutesRow').classList.toggle('hidden', type !== 'interval')
}

function openScheduleEditor(s) {
  state.scheduleEditId = s ? s.id : ''
  const sc = s?.schedule || { type: 'daily', time: '09:00' }
  $('schTitle').value = s?.title || ''
  $('schPrompt').value = s?.prompt || ''
  $('schType').value = sc.type || 'daily'
  $('schTime').value = sc.time || '09:00'
  $('schWeekday').value = String(sc.weekday ?? 1)
  $('schMinutes').value = String(sc.minutes || 60)
  $('schAt').value = sc.type === 'once' && sc.at ? toLocalDatetimeValue(sc.at) : toLocalDatetimeValue(Date.now() + 3600 * 1000)
  $('schEnabled').checked = s ? s.enabled !== false : true
  syncScheduleRows()
  $('scheduleEditor').classList.remove('hidden')
  $('scheduleEditor').scrollIntoView({ block: 'nearest' })
  $('schTitle').focus()
}

async function saveScheduleEditor() {
  const title = $('schTitle').value.trim()
  const prompt = $('schPrompt').value.trim()
  const type = $('schType').value
  if (!title) return toast('请填写任务名称')
  if (!prompt) return toast('请填写任务内容')
  const schedule = { type }
  if (type === 'once') {
    const at = new Date($('schAt').value).getTime()
    if (!Number.isFinite(at) || at <= Date.now() + 500) return toast('请选择晚于当前时间的执行时间')
    schedule.at = at
  } else if (type === 'daily') {
    const time = $('schTime').value.trim()
    if (!/^\d{2}:\d{2}$/.test(time)) return toast('请填写执行时间')
    schedule.time = time
  } else if (type === 'weekly') {
    const time = $('schTime').value.trim()
    if (!/^\d{2}:\d{2}$/.test(time)) return toast('请填写执行时间')
    schedule.weekday = Number($('schWeekday').value)
    schedule.time = time
  } else if (type === 'interval') {
    const minutes = Number($('schMinutes').value)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) return toast('间隔分钟数需为 1～525600 的整数')
    schedule.minutes = minutes
  }
  const body = { title, prompt, enabled: $('schEnabled').checked, schedule }
  const btn = $('schSaveBtn')
  btn.disabled = true
  try {
    const out = state.scheduleEditId
      ? await api('/api/schedules/' + encodeURIComponent(state.scheduleEditId), { method: 'PUT', body })
      : await api('/api/schedules', { method: 'POST', body })
    state.schedules = Array.isArray(out.schedules) ? out.schedules : state.schedules
    state.scheduleEditId = ''
    $('scheduleEditor').classList.add('hidden')
    updateScheduleBadge()
    renderScheduleList()
    toast('定时任务已保存')
  } catch (err) {
    toast('保存失败：' + String((err && err.message) || err), 4500)
  } finally {
    btn.disabled = false
  }
}

let settingsReturnFocus = null

function openSettings() {
  state.removedProviders.clear()
  $('addProviderForm').classList.add('hidden')
  if ($('settingsMask').classList.contains('hidden')) {
    settingsDirty = false
    settingsReturnFocus = document.activeElement || null
  }
  fillSettings()
  refreshHealth()
  refreshProtectionStatus()
  $('settingsMask').classList.remove('hidden')
  focusModal($('settingsMask'), $('cfgWorkspaceDir'))
}

function closeSettings({ force = false } = {}) {
  const mask = $('settingsMask')
  if (!force && !mask.classList.contains('hidden') && settingsDirty && !confirm('设置有未保存的修改，确定关闭并放弃这些修改？')) return false
  settingsDirty = false
  mask.classList.add('hidden')
  const target = settingsReturnFocus
  settingsReturnFocus = null
  restoreFocus(target)
  return true
}

/* ───────── 工作区本地目录浏览 ───────── */

let kbBrowseCur = { current: '', parent: null, homeDir: '', defaultPath: '' }

function renderKbBrowseData(d) {
  kbBrowseCur = { current: d.current || '', parent: d.parent || null, homeDir: d.homeDir || '', defaultPath: d.defaultPath || '' }
  $('kbBrowsePathInput').value = d.current || ''
  $('kbBrowseCurrent').textContent = d.current || ''
  $('kbUpBtn').disabled = !d.parent
  $('kbBrowsePick').disabled = !d.current
  $('kbBrowseApply').disabled = !d.current

  const drivesRow = $('kbDrivesRow')
  drivesRow.innerHTML = ''
  if (Array.isArray(d.drives) && d.drives.length) {
    drivesRow.classList.remove('hidden')
    const curDrive = (d.current || '').slice(0, 3).toLowerCase()
    for (const drv of d.drives) {
      const chip = elText('button', 'drive-chip' + (drv.slice(0, 3).toLowerCase() === curDrive ? ' current' : ''), drv)
      chip.type = 'button'
      chip.onclick = () => loadKbDir(drv)
      drivesRow.appendChild(chip)
    }
  } else {
    drivesRow.classList.add('hidden')
  }

  const list = $('kbDirList')
  list.innerHTML = ''
  for (const item of d.dirs || []) {
    const row = el('div', 'kb-dir-item')
    row.title = item.path
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    icon.setAttribute('viewBox', '0 0 24 24')
    icon.setAttribute('class', 'dir-icon')
    const pathNode = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    pathNode.setAttribute('d', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z')
    icon.appendChild(pathNode)
    row.append(icon, elText('span', 'dir-name', item.name), elText('span', 'dir-go', '›'))
    row.onclick = () => loadKbDir(item.path)
    bindActivation(row, () => loadKbDir(item.path))
    list.appendChild(row)
  }
  if (!(d.dirs && d.dirs.length)) list.appendChild(elText('div', 'kb-dir-empty', '（此目录下没有子文件夹）'))
  $('kbBrowseTip').textContent = `共 ${(d.dirs || []).length} 个子文件夹，点击文件夹进入` + (d.truncated ? '（目录较大，仅显示前 1000 个）' : '')
}

async function loadKbDir(p) {
  $('kbBrowseTip').textContent = '正在读取目录…'
  try {
    const d = await api('/api/fs/browse' + (p ? '?path=' + encodeURIComponent(p) : ''))
    renderKbBrowseData(d)
    return true
  } catch (err) {
    $('kbBrowseTip').textContent = String((err && err.message) || err)
    return false
  }
}

let kbBrowseMode = 'workspace'

async function openKbBrowser(mode = 'workspace') {
  kbBrowseMode = mode === 'knowledge' ? 'knowledge' : 'workspace'
  const isKb = kbBrowseMode === 'knowledge'
  $('kbBrowseMask').classList.remove('hidden')
  $('kbNewFolderName').value = ''
  if ($('kbBrowseTitle')) $('kbBrowseTitle').textContent = isKb ? '浏览本地目录（选择知识库）' : '浏览本地目录（选择工作区）'
  if ($('kbBrowseFootTip')) $('kbBrowseFootTip').textContent = isKb ? '当前目录（将设为知识库目录，只读检索）：' : '当前目录（将设为工作区，无目录时自动创建 记录\\ 与 输出\\）：'
  if ($('kbDefaultDirBtn')) $('kbDefaultDirBtn').style.display = isKb ? 'none' : ''
  const typed = isKb ? $('cfgKnowledgeDir').value.trim() : $('cfgWorkspaceDir').value.trim()
  const ok = await loadKbDir(typed)
  if (!ok) await loadKbDir('')
}

function closeKbBrowser() {
  $('kbBrowseMask').classList.add('hidden')
}

function updateKbTipPending(text) {
  $('kbResolvedTip').textContent = text
}

function updateKnowledgeTipPending(text) {
  if ($('knowledgeStatusTip')) $('knowledgeStatusTip').textContent = text
}

async function refreshKnowledgeStatusTip() {
  if (!$('knowledgeStatusTip')) return
  const inputVal = $('cfgKnowledgeDir') ? $('cfgKnowledgeDir').value.trim() : ''
  const savedDir = (state.config && state.config.knowledgeDir) || ''
  if (!inputVal && !savedDir) { updateKnowledgeTipPending('当前未启用知识库。'); return }
  if (inputVal !== savedDir) { updateKnowledgeTipPending('未保存的知识库：' + (inputVal || '（清空停用）') + '（点底部「保存」后生效）'); return }
  updateKnowledgeTipPending('正在统计知识库文件…')
  try {
    const st = await api('/api/knowledge/status')
    if ($('cfgKnowledgeDir') && $('cfgKnowledgeDir').value.trim() !== savedDir) return
    updateKnowledgeTipPending(st.exists
      ? '当前生效：' + st.dir + '（共 ' + st.files + ' 个可检索文本资料文件，只读检索）'
      : '知识库目录当前不可访问：' + st.dir)
  } catch {
    updateKnowledgeTipPending('知识库已配置：' + savedDir)
  }
}

async function applyBrowseKbNow() {
  const target = kbBrowseCur.current
  if (!target) return
  const isKb = kbBrowseMode === 'knowledge'
  const btn = $('kbBrowseApply')
  btn.disabled = true
  btn.textContent = '正在保存…'
  try {
    state.config = await api('/api/config', { method: 'PUT', body: isKb ? { knowledgeDir: target } : { workspaceDir: target } })
    if (isKb) {
      $('cfgKnowledgeDir').value = state.config.knowledgeDir || ''
      await refreshKnowledgeStatusTip()
      closeKbBrowser()
      toast('知识库已保存并生效：' + target, 3500)
    } else {
      $('cfgWorkspaceDir').value = state.config.workspaceDir || ''
      const r = state.config.resolved
      updateKbTipPending('当前生效：工作区 ' + r.workspaceDir + '；交付目录 ' + (r.outputsDir || '') + '；记录目录 ' + (r.recordsDir || ''))
      if ($('kbCasesTip')) $('kbCasesTip').textContent = '记录自动归档目录：' + (r.recordsDir || '')
      closeKbBrowser()
      await refreshHealth()
      toast('工作区已保存并生效：' + target, 3500)
    }
  } catch (err) {
    toast((isKb ? '保存知识库失败：' : '保存工作区失败：') + String((err && err.message) || err), 4500)
  } finally {
    btn.disabled = false
    btn.textContent = '使用此目录并立即保存'
  }
}

async function createKbSubfolder() {
  const name = $('kbNewFolderName').value.trim()
  if (!name) return toast('请先输入要新建的文件夹名称')
  if (!kbBrowseCur.current) return toast('请先进入一个目录')
  const btn = $('kbMkdirBtn')
  btn.disabled = true
  try {
    const d = await api('/api/fs/mkdir', { method: 'POST', body: { path: kbBrowseCur.current, name } })
    renderKbBrowseData(d)
    $('kbNewFolderName').value = ''
    toast('已新建文件夹：' + d.current)
  } catch (err) {
    toast(String((err && err.message) || err), 4000)
  } finally {
    btn.disabled = false
  }
}

async function saveSettings() {
  const val = (id) => $(id).value.trim()
  $('settingsMsg').textContent = '保存中…'
  try {
    const providers = collectProviders(true)
    const body = {
      workspaceDir: val('cfgWorkspaceDir'),
      knowledgeDir: val('cfgKnowledgeDir'),
      engineeringRules: val('cfgEngineeringRules'),
      userIdentity: val('cfgUserIdentity'),
      assistantIdentity: val('cfgAssistantIdentity'),
      port: Number(val('cfgPort')) || 8790,
      permissions: { mode: $('cfgPermission').value === 'full' ? 'full' : 'workspace' },
      context: { autoCompact: $('cfgAutoCompact').checked, compactPercent: Number($('cfgCompactPercent').value) || 80 },
      llm: { active: $('cfgActiveProvider').value, providers, removed: [...state.removedProviders] },
      subModels: collectSubModels(),
    }
    $('saveSettings').disabled = true
    state.config = await api('/api/config', { method: 'PUT', body })
    state.removedProviders.clear()
    fillSettings({ force: true })
    renderModelPicker()
    closeSettings({ force: true })
    await refreshHealth()
    toast('设置已保存')
  } catch (err) {
    $('settingsMsg').textContent = '保存失败：' + String(err.message || err)
  } finally {
    $('saveSettings').disabled = false
  }
}

async function createProvider() {
  const val = (id) => $(id).value.trim()
  const key = val('newProvId').toLowerCase()
  const msg = (t) => { $('settingsMsg').textContent = t; toast(t, 4000) }
  $('settingsMsg').textContent = ''
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(key)) return msg('Provider ID 需以小写字母开头，只能用小写字母、数字、- 或 _（不超过 32 位）')
  const curProviders = (state.config && state.config.llm && state.config.llm.providers) || {}
  if (curProviders[key]) return msg(`标识「${key}」已存在`)
  const protocol = $('newProvProtocol').value
  const baseUrl = val('newProvUrl')
  if (!/^https?:\/\//i.test(baseUrl)) return msg('请填写以 http:// 或 https:// 开头的 API 地址')
  let models
  try { models = collectModelRows($('newProvModels'), true) } catch (e) { return msg(e.message) }
  if (!models.length) return msg('请至少填写一个模型 ID（或用「获取可用模型」拉取）')
  const first = models[0]
  const map = first.reasoningEfforts
  const effort = first.reasoning === false || !map ? 'off' : (map.high ? 'high' : Object.keys(map)[0] || 'off')
  const provider = {
    name: val('newProvName') || key,
    id: key,
    protocol,
    baseUrl,
    apiKey: val('newProvKey'),
    apiKeyEnv: '',
    model: first.id,
    contextWindow: first.contextWindow || 0,
    reasoningEffort: effort || 'off',
    maxTokens: first.maxTokens || 0,
    models,
  }
  const nextProviders = { ...curProviders, [key]: provider }
  state.removedProviders.delete(key)
  const btn = $('confirmAddProvider')
  btn.disabled = true
  try {
    state.config = await api('/api/config', {
      method: 'PUT',
      body: { llm: { active: key, providers: nextProviders } },
    })
    syncProviderCardsFromConfig()
    renderModelPicker()
    await refreshHealth()
    $('addProviderForm').classList.add('hidden')
    $('newProvModels').innerHTML = ''
    for (const id of ['newProvId', 'newProvName', 'newProvUrl', 'newProvKey']) $(id).value = ''
    $('newProvFetchTip').textContent = ''
    $('newProvFetchPanel').classList.add('hidden')
    toast(`已创建提供商「${provider.name}」`)
  } catch (e) {
    msg('创建保存失败：' + String(e.message || e))
  } finally {
    btn.disabled = false
  }
}

/* ───────── 输入区模型切换 ───────── */

const EFFORT_LABEL = { off: 'Off', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' }

const THINK_SPIN = { off: ['4s', 'paused'], low: ['8s', 'running'], medium: ['5s', 'running'], high: ['4s', 'running'], xhigh: ['2.4s', 'running'], max: ['1.4s', 'running'] }
function applyThinkEffort(r) {
  const key = r && r.supportsReasoning !== false ? String(r.reasoningEffort || 'high') : 'off'
  const [dur, play] = THINK_SPIN[key] || THINK_SPIN.high
  document.documentElement.style.setProperty('--think-spin-duration', dur)
  document.documentElement.style.setProperty('--think-spin-state', play)
}

function renderModelPicker() {
  const r = state.config && state.config.resolved
  if (!r) return
  applyThinkEffort(r)
  if (!r.model) {
    $('modelPickerLabel').textContent = '＋ 添加自定义模型'
    return
  }
  const effort = r.supportsReasoning ? ' ' + (EFFORT_LABEL[r.reasoningEffort] || r.reasoningEffort || '') : ''
  $('modelPickerLabel').textContent = (r.model || '未配置') + effort
}

function supportedEffortsOfModel(p, modelId) {
  const list = Array.isArray(p.models) ? p.models : []
  const cur = list.map(modelObj).find((m) => modelIdOf(m) === modelId)
  if (cur && cur.reasoning === false) return []
  if (cur && cur.reasoningEfforts && typeof cur.reasoningEfforts === 'object') {
    const sup = EFFORT_ORDER.filter((k) => typeof cur.reasoningEfforts[k] === 'string' && cur.reasoningEfforts[k])
    return sup
  }
  return []
}

async function switchModel(key, model) {
  $('modelMenu').classList.add('hidden')
  if (state.streaming) return toast('本轮还在进行，结束后再切换')
  const c = state.config
  const p = c.llm.providers[key]
  const patch = { model }
  if (p) {
    const sup = supportedEffortsOfModel(p, model)
    const curEff = key === (c.resolved && c.resolved.provider) ? c.resolved.reasoningEffort : p.reasoningEffort
    if (sup.length && !sup.includes(curEff)) patch.reasoningEffort = sup.includes('high') ? 'high' : sup[0]
  }
  try {
    state.config = await api('/api/config', { method: 'PUT', body: { llm: { active: key, providers: { [key]: patch } } } })
    renderModelPicker()
    await refreshHealth()
    toast(`已切换到 ${model}`)
  } catch (err) {
    toast('切换失败：' + String(err.message || err))
  }
}

async function switchEffort(effort) {
  $('modelMenu').classList.add('hidden')
  if (state.streaming) return toast('本轮还在进行，结束后再切换')
  const key = state.config && state.config.resolved && state.config.resolved.provider
  if (!key) return
  try {
    state.config = await api('/api/config', {
      method: 'PUT',
      body: { llm: { providers: { [key]: { reasoningEffort: effort } } } },
    })
    renderModelPicker()
    await refreshHealth()
    toast(`推理强度已切到 ${EFFORT_LABEL[effort] || effort}`)
  } catch (err) {
    toast('切换失败：' + String(err.message || err))
  }
}

function buildModelMenu() {
  const c = state.config
  const menu = $('modelMenu')
  menu.innerHTML = ''
  if (!c) return
  const r = c.resolved || {}
  menu.appendChild(elText('div', 'menu-title', '切换模型'))
  const seen = new Set()
  let listed = 0
  for (const [key, p] of Object.entries(c.llm.providers || {})) {
    const models = Array.isArray(p.models) ? [...p.models] : []
    if (p.model && !models.some((m) => modelIdOf(m) === p.model)) models.unshift(p.model)
    for (const m of models) {
      const id = modelIdOf(m)
      if (!id) continue
      const dedup = key + ' ' + id
      if (seen.has(dedup)) continue
      seen.add(dedup)
      const item = el('button', 'menu-item' + (key === r.provider && id === r.model ? ' active' : ''))
      item.type = 'button'
      item.append(elText('span', '', id), elText('span', 'sub', `${p.name || key} · ${key}`))
      item.onclick = () => switchModel(key, id)
      menu.appendChild(item)
      listed += 1
    }
  }
  if (!listed) {
    menu.appendChild(elText('div', 'menu-usage-tip', '尚未添加自定义模型，模型设置仅保存在本电脑。'))
    const addBtn = elText('button', 'btn primary small', '＋ 添加自定义模型')
    addBtn.type = 'button'
    addBtn.style.margin = '4px 12px 8px'
    addBtn.onclick = () => {
      toggleModelMenu(false)
      openSettings()
      openAddForm()
    }
    menu.appendChild(addBtn)
  }
  if (listed && r.supportsReasoning !== false) {
    const sup = Array.isArray(r.supportedEfforts) && r.supportedEfforts.length ? r.supportedEfforts : ['off', 'low', 'medium', 'high', 'max']
    menu.appendChild(el('div', 'menu-sep'))
    menu.appendChild(elText('div', 'menu-title', '推理强度'))
    const row = el('div', 'effort-row')
    for (const eff of sup) {
      const b = elText('button', 'effort-btn' + (r.reasoningEffort === eff ? ' active' : ''), EFFORT_LABEL[eff] || eff)
      b.type = 'button'
      b.onclick = () => switchEffort(eff)
      row.appendChild(b)
    }
    menu.appendChild(row)
  }
}

function toggleModelMenu(show) {
  const menu = $('modelMenu')
  const open = show === undefined ? menu.classList.contains('hidden') : show
  if (!open) {
    menu.classList.add('hidden')
    return
  }
  buildModelMenu()
  menu.classList.remove('hidden')
}

/* ───────── 启动 ───────── */

async function refreshHealth() {
  try {
    const h = await api('/api/status')
    state.domains = Array.isArray(h.domains) ? h.domains : []
    const workspaceDir = h.workspaceDir || (state.config && state.config.workspaceDir) || ''
    const kbHint = $('kbHint')
    kbHint.textContent = `工作区：${workspaceDir}`
    kbHint.title = workspaceDir ? `当前工作区：${workspaceDir}` : '当前工作区'
    renderSubDock()
    if (state.config && !settingsDirty) renderSubModels(state.config)
  } catch { /* 忽略 */ }
}

async function boot() {
  if (window.tyDesktop && window.tyDesktop.isDesktop) document.documentElement.classList.add('desktop')
  $('newChat').onclick = () => newSession()
  $('toggleSessionSelect').onclick = () => toggleSessionSelectMode()
  $('cancelSessionSelect').onclick = () => toggleSessionSelectMode(false)
  $('selectAllSessions').onclick = selectAllSessions
  $('deleteSelectedSessions').onclick = deleteSelectedSessionsUI
  $('send').onclick = sendMessage
  $('stop').onclick = stopTurn
  $('refreshBtn').onclick = () => location.reload()
  $('restartBtn').onclick = async () => {
    if (window.tyDesktop && typeof window.tyDesktop.restartServer === 'function') {
      $('restartBtn').disabled = true
      $('restartBtn').textContent = '重启中…'
      try {
        const result = await window.tyDesktop.restartServer()
        if (result.ok) {
          toast('后端服务已重启', 3000)
          setTimeout(() => location.reload(), 1000)
        } else {
          toast('重启失败：' + (result.error || '未知错误'), 5000)
        }
      } catch (err) {
        toast('重启失败：' + err.message, 5000)
      } finally {
        $('restartBtn').disabled = false
        $('restartBtn').textContent = '⚡ 重启'
      }
    } else {
      toast('当前环境不支持重启后端（非桌面应用）', 4000)
    }
  }
  $('permDeny').onclick = () => respondPermission(false, 'once')
  $('permOnce').onclick = () => respondPermission(true, 'once')
  $('permSession').onclick = () => respondPermission(true, 'session')
  $('attachBtn').onclick = () => $('imgInput').click()
  $('imgInput').onchange = (e) => {
    const files = [...(e.target.files || [])]
    e.target.value = ''
    addFiles(files)
  }
  document.addEventListener('paste', (e) => {
    if (e.defaultPrevented) return
    const items = [...(e.clipboardData?.items || [])]
    const files = items.filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean)
    const active = document.activeElement
    const inputBox = $('inputBox')
    const inComposer = Boolean(active && (active === inputEl || (inputBox && inputBox.contains(active))))
    const modalOpen = Boolean(document.querySelector('.mask:not(.hidden), .img-viewer:not(.hidden)'))
    let text = ''
    try { text = (e.clipboardData && typeof e.clipboardData.getData === 'function' && e.clipboardData.getData('text/plain')) || '' } catch { /* 忽略 */ }
    if (!shouldCaptureFilePaste({ inComposer, modalOpen, files, text })) return
    e.preventDefault()
    addFiles(files)
  })
  const composerInner = document.querySelector('.composer-inner')
  composerInner.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types || [])].includes('Files')) {
      e.preventDefault()
      composerInner.classList.add('dragover')
    }
  })
  composerInner.addEventListener('dragleave', (e) => {
    if (!composerInner.contains(e.relatedTarget)) composerInner.classList.remove('dragover')
  })
  composerInner.addEventListener('drop', (e) => {
    e.preventDefault()
    composerInner.classList.remove('dragover')
    const files = [...(e.dataTransfer?.files || [])]
    if (files.length) addFiles(files)
  })
  $('imgViewer').onclick = closeImageViewer
  $('subDockToggle').onclick = toggleSubDock
  $('mainPlanToggle').onclick = toggleMainPlan
  $('openSettings').onclick = openSettings
  $('openSchedules').onclick = openSchedulesModal
  $('closeSchedules').onclick = closeSchedulesModal
  $('scheduleMask').onclick = (e) => { if (e.target === $('scheduleMask')) closeSchedulesModal() }
  $('openTools').onclick = openToolsModal
  $('closeTools').onclick = closeToolsModal
  $('toolsMask').onclick = (e) => { if (e.target === $('toolsMask')) closeToolsModal() }
  if ($('openExperts')) $('openExperts').onclick = openExpertsModal
  if ($('closeExperts')) $('closeExperts').onclick = closeExpertsModal
  if ($('expertsMask')) $('expertsMask').onclick = (e) => { if (e.target === $('expertsMask')) closeExpertsModal() }
  if ($('expertFilterInput')) $('expertFilterInput').oninput = renderExpertsGrid
  if ($('startCustomExpertBtn')) $('startCustomExpertBtn').onclick = startCustomExpertFromModal
  if ($('customExpertInput')) $('customExpertInput').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); startCustomExpertFromModal() } }
  $('refreshToolsBtn').onclick = () => refreshTools().catch((err) => toast('刷新失败：' + String((err && err.message) || err), 4200))
  $('clearBugRecordsBtn').onclick = () => clearBugRecordsUI()
  $('newScheduleBtn').onclick = () => openScheduleEditor(null)
  $('schType').onchange = syncScheduleRows
  $('schCancelBtn').onclick = () => { $('scheduleEditor').classList.add('hidden'); state.scheduleEditId = '' }
  $('schSaveBtn').onclick = saveScheduleEditor
  $('openAutomation').onclick = openAutomationModal
  $('closeAutomation').onclick = closeAutomationModal
  $('automationMask').onclick = (e) => { if (e.target === $('automationMask')) closeAutomationModal() }
  $('newAutomationBtn').onclick = () => openAutomationEditor(null)
  $('autoCancelBtn').onclick = () => { $('automationEditor').classList.add('hidden'); state.automationEditId = '' }
  $('autoSaveBtn').onclick = () => saveAutomationEditor()
  $('autoRunBtn').onclick = runAutomationFromEditor
  if (window.tyDesktop && typeof window.tyDesktop.openMarkdownEditor === 'function') {
    const mdBtn = $('openMdEditor')
    mdBtn.classList.remove('hidden')
    mdBtn.onclick = () => window.tyDesktop.openMarkdownEditor('')
  }
  $('closeSettings').onclick = () => closeSettings()
  $('saveSettings').onclick = saveSettings
  $('secretsExportBtn').onclick = exportSecretsBackupUI
  $('secretsImportBtn').onclick = () => $('secretsImportFile').click()
  $('protectionRefreshBtn').onclick = refreshProtectionStatus
  $('protectionRollbackBtn').onclick = rollbackProgramFilesUI
  $('secretsImportFile').onchange = importSecretsBackupUI
  for (const id of ['uiShowUsage', 'uiStepDetail', 'uiReplyKeep']) {
    $(id).addEventListener('change', saveUiPrefs)
  }
  const markSettingsDirty = (e) => {
    if (isSettingsDraftControl(e.target)) settingsDirty = true
  }
  $('settingsMask').addEventListener('input', markSettingsDirty)
  $('settingsMask').addEventListener('change', markSettingsDirty)
  const themeSlider = $('uiThemeTransparency')
  themeSlider.addEventListener('input', () => applyTheme(themeSlider.value))
  themeSlider.addEventListener('change', saveUiPrefs)
  const compactSlider = $('cfgCompactPercent')
  compactSlider.addEventListener('input', () => { $('cfgCompactPercentVal').textContent = compactSlider.value + '%' })
  $('addProviderBtn').onclick = () => { if ($('addProviderForm').classList.contains('hidden')) openAddForm(); else $('addProviderForm').classList.add('hidden') }
  $('cancelAddProvider').onclick = () => $('addProviderForm').classList.add('hidden')
  $('confirmAddProvider').onclick = createProvider
  $('newProvAddModel').onclick = () => $('newProvModels').appendChild(createModelRow({}, { expanded: true, newModel: true, protocol: $('newProvProtocol').value }))
  $('newProvProtocol').onchange = () => { $('newProvUrl').placeholder = defaultProtocolUrl($('newProvProtocol').value) }
  bindFetchModels({
    btn: $('newProvFetchBtn'), panel: $('newProvFetchPanel'), tipEl: $('newProvFetchTip'), listEl: $('newProvModels'),
    getForm: () => ({ key: $('newProvId').value.trim(), protocol: $('newProvProtocol').value, baseUrl: $('newProvUrl').value.trim(), apiKey: $('newProvKey').value.trim() }),
  })
  $('cfgActiveProvider').onchange = async (e) => {
    const active = e.target.value
    try {
      const ok = await persistActiveProvider(active)
      if (!ok) renderActiveOptions(state.config)
    } catch (err) {
      toast('切换失败：' + String(err.message || err), 4000)
      renderActiveOptions(state.config)
    }
  }
  $('settingsMask').onclick = (e) => { if (e.target === $('settingsMask')) closeSettings() }
  $('browseKbBtn').onclick = () => openKbBrowser('workspace')
  $('browseKnowledgeDirBtn').onclick = () => openKbBrowser('knowledge')
  $('clearKnowledgeDirBtn').onclick = () => {
    $('cfgKnowledgeDir').value = ''
    updateKnowledgeTipPending('知识库将清空停用（点底部「保存」后生效）')
  }
  $('cfgKnowledgeDir').addEventListener('input', () => {
    const v = $('cfgKnowledgeDir').value.trim()
    if (state.config && v === (state.config.knowledgeDir || '')) refreshKnowledgeStatusTip()
    else updateKnowledgeTipPending('未保存的知识库：' + (v || '（清空停用）') + '（点底部「保存」后生效）')
  })
  $('defaultKbBtn').onclick = () => {
    $('cfgWorkspaceDir').value = ''
    updateKbTipPending('已恢复为默认工作区（文档\\全领域智能助手工作区），点底部「保存」后生效')
  }
  $('cfgWorkspaceDir').addEventListener('input', () => {
    const v = $('cfgWorkspaceDir').value.trim()
    if (state.config && v === (state.config.workspaceDir || '')) updateKbTipPending('当前生效：工作区 ' + state.config.resolved.workspaceDir)
    else updateKbTipPending('未保存的工作区：' + (v || '（平台默认）') + '（点底部「保存」后生效）')
  })
  $('closeKbBrowse').onclick = closeKbBrowser
  $('kbBrowseCancel').onclick = closeKbBrowser
  $('kbBrowseMask').onclick = (e) => { if (e.target === $('kbBrowseMask')) closeKbBrowser() }
  $('kbUpBtn').onclick = () => { if (kbBrowseCur.parent) loadKbDir(kbBrowseCur.parent) }
  $('kbHomeBtn').onclick = () => { if (kbBrowseCur.homeDir) loadKbDir(kbBrowseCur.homeDir) }
  $('kbDefaultDirBtn').onclick = () => loadKbDir(kbBrowseCur.defaultPath || '')
  $('kbBrowseGoBtn').onclick = () => { const v = $('kbBrowsePathInput').value.trim(); if (v) loadKbDir(v) }
  $('kbBrowsePathInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('kbBrowseGoBtn').click() } })
  $('kbBrowsePick').onclick = () => {
    if (!kbBrowseCur.current) return
    if (kbBrowseMode === 'knowledge') {
      $('cfgKnowledgeDir').value = kbBrowseCur.current
      updateKnowledgeTipPending('已选择知识库：' + kbBrowseCur.current + '（点底部「保存」后生效）')
      closeKbBrowser()
      toast('已填入知识库路径，点设置底部「保存」生效')
      return
    }
    $('cfgWorkspaceDir').value = kbBrowseCur.current
    updateKbTipPending('已选择工作区：' + kbBrowseCur.current + '（点底部「保存」后生效）')
    closeKbBrowser()
    toast('已填入工作区路径，点设置底部「保存」生效')
  }
  $('kbBrowseApply').onclick = applyBrowseKbNow
  $('kbMkdirBtn').onclick = createKbSubfolder
  $('kbNewFolderName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createKbSubfolder() } })
  $('modelPickerBtn').onclick = (e) => {
    e.stopPropagation()
    toggleModelMenu()
  }
  $('sessionSwitcherBtn').onclick = (e) => {
    e.stopPropagation()
    returnToMain()
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.model-picker')) toggleModelMenu(false)
    const dock = $('subDock')
    const toggle = $('subDockToggle')
    if (subDock.open && dock && !dock.contains(e.target) && !(toggle && toggle.contains(e.target))) {
      subDock.open = false
      renderSubDock()
    }
    const mp = $('mainPlan')
    const mpToggle = $('mainPlanToggle')
    if (subDock.planOpen && mp && !mp.contains(e.target) && !(mpToggle && mpToggle.contains(e.target))) {
      subDock.planOpen = false
      renderMainPlan()
    }
  })
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (!$('permMask').classList.contains('hidden')) {
      if (permReq) respondPermission(false, 'once')
      return
    }
    if (!$('kbBrowseMask').classList.contains('hidden')) { closeKbBrowser(); return }
    if ($('expertsMask') && !$('expertsMask').classList.contains('hidden')) { closeExpertsModal(); return }
    if (!$('toolsMask').classList.contains('hidden')) { closeToolsModal(); return }
    if (!$('automationMask').classList.contains('hidden')) { closeAutomationModal(); return }
    if (!$('scheduleMask').classList.contains('hidden')) { closeSchedulesModal(); return }
    if (!$('settingsMask').classList.contains('hidden')) { closeSettings(); return }
    if (!$('imgViewer').classList.contains('hidden')) { closeImageViewer(); return }
    if (subDock.planOpen) { subDock.planOpen = false; renderMainPlan() }
    toggleModelMenu(false)
  })
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.repeat) {
      e.preventDefault()
      sendMessage()
    }
  })
  inputEl.addEventListener('input', () => {
    resizeComposerInput()
    saveComposerDraft()
  })
  window.addEventListener('beforeunload', () => {
    stopLivePoll()
    disposeAllLiveTimers()
  })

  try {
    state.config = await api('/api/config')
    if (state.config && state.config.resolved && state.config.resolved.workspaceFallback) {
      const r = state.config.resolved
      toast(`原工作区不可用（${r.requestedWorkspaceDir || '路径失效'}），已临时回退到：${r.workspaceDir}，请在设置中重新选择工作区`, 8000)
    }
    applyTheme()
    renderAssistantIdentity()
    renderModelPicker()
    await refreshHealth()
    await refreshSessions()
    await refreshSchedules().catch(() => {})
    await refreshTools().catch(() => {})
    setInterval(async () => {
      if (document.hidden) return
      try {
        await refreshSchedules()
        if (!state.streams.size) await refreshSessions()
      } catch { /* 忽略轮询失败 */ }
    }, 10000)
  } catch (err) {
    toast('后端连接失败：' + String(err.message || err), 6000)
    return
  }
  await newSession()
}

boot()

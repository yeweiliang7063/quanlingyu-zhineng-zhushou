/**
 * 主助手的一轮工具循环：发请求 → 流式收文本 → 执行工具（文件 / 提问 / 派单给子领域）→ 回填结果 → 直到模型不再调工具。
 * 对外是事件生成器：yield { event, data }，由 server.mjs 写成 SSE 给网页。
 * 子领域派单（dispatch_task）会在同一轮内嵌套执行子领域专员循环，并把子领域的工具步骤与用量实时并入事件流。
 */
import { randomUUID } from 'node:crypto'
import { streamChat, normalizeUsage } from './llm.mjs'
import { buildMasterSystemParts } from './prompt.mjs'
import { activeProfile, subProfileFor, permissionModeOf, knowledgeDirOf } from './config.mjs'
import { searchKnowledge, formatKnowledgeHits, knowledgeRuleBlock } from './knowledge.mjs'
import { createFileTools, createAskTool, normalizeQuestions, isExplicitPermanentDelete, ASK_NAME, DISPATCH_NAME, DISPATCH_TOOL } from './tools.mjs'
import { resolveDomain, createDynamicDomain } from './domains.mjs'
import { runSubAgent, listSubtaskTranscripts } from './subagent.mjs'
import { saveSession, appendWorklog, INTERRUPTED_TOOL_NOTE, recordTurnStats } from './sessions.mjs'
import { compactSessionIfNeeded, contextMessagesOf, contextLimitError } from './context.mjs'
import { ensureTurnTempDir, cleanTurnTempDir } from './cleanup.mjs'
import { createFailureGuard, SAME_FAILURE_LIMIT } from './failure-guard.mjs'
import { isProgressToolResult, noProgressReminder } from './loop-limits.mjs'
import { createAdaptiveToolset, LOAD_TOOLS_NAME } from './adaptive-tools.mjs'

const MAX_ARG_CHARS = 2000
const MAX_TOOL_DETAIL_CHARS = 12000
const MAX_TRANSIENT_RETRIES = 3
const REASONING_PROTOCOLS = new Set(['anthropic', 'openai-responses', 'gemini'])
export const MAX_PARALLEL_SUBAGENTS = 8
const FINISH_AUTOMATION_TOOL = {
  type: 'function',
  function: {
    name: 'finish_automation',
    description: '自动化任务专用：确认任务计划与验收要求已全部完成时调用，提交最终总结后本轮自动化任务才会结束。仅当任务确实完成时调用。',
    parameters: { type: 'object', required: ['summary'], properties: { summary: { type: 'string', description: '任务完成总结：实际完成内容、生成或修改的文件路径与验收结果' } } },
  },
}

function retryableModelError(e) {
  if (e && e.retryable === false) return false
  const msg = String((e && e.message) || e || '')
  if (/模型接口返回 (?:401|403)\b/.test(msg)) return false
  if (/模型接口返回 (?:400|404|413|422)\b/.test(msg)) return false
  return true
}
function retryDelayMs(attempt, automation) {
  const override = Number(process.env.TY_MODEL_RETRY_MS)
  if (Number.isFinite(override) && override >= 0) return override
  const steps = automation ? [5000, 15000, 30000, 60000] : [800, 2000, 4000]
  return steps[Math.min(steps.length - 1, Math.max(0, attempt - 1))]
}
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || new Error('已停止')); return }
    if (!ms) { resolve(); return }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = () => { cleanup(); reject(signal.reason || new Error('已停止')) }
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// 每会话子任务并行槽：最多 8 个同时运行，同领域多个子任务也并行执行。
const sessionPools = new Map()

function getPool(sessionId) {
  let pool = sessionPools.get(sessionId)
  if (!pool) {
    pool = { active: new Set(), waiters: new Set() }
    sessionPools.set(sessionId, pool)
  }
  return pool
}

async function acquireSubSlot(sessionId, slotId, signal) {
  const pool = getPool(sessionId)
  while (true) {
    if (signal?.aborted) throw signal.reason || new Error('已停止')
    if (!pool.active.has(slotId) && pool.active.size < MAX_PARALLEL_SUBAGENTS) {
      pool.active.add(slotId)
      return () => {
        pool.active.delete(slotId)
        for (const wake of [...pool.waiters]) wake()
        if (!pool.active.size && !pool.waiters.size) sessionPools.delete(sessionId)
      }
    }
    await new Promise((resolve, reject) => {
      const wake = () => { cleanup(); resolve() }
      const onAbort = () => { cleanup(); reject(signal.reason || new Error('已停止')) }
      const cleanup = () => {
        pool.waiters.delete(wake)
        signal?.removeEventListener('abort', onAbort)
      }
      pool.waiters.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }
}

function clipArgs(raw) {
  const text = String(raw || '')
  return text.length > MAX_ARG_CHARS ? text.slice(0, MAX_ARG_CHARS) + '…' : text
}

export async function* runTurn({ session, workspaceDir, profile, cfg, signal, waitAnswer, requestPermission, requestComputerControl, log = () => {}, scheduled = false, automation = false }) {
  const mainProfile = profile || activeProfile(cfg)
  const withThinking = REASONING_PROTOCOLS.has(mainProfile.protocol)
  const sessionId = session.id
  const turnId = randomUUID().slice(0, 12)
  const turnStart = Date.now()
  const stats = {
    turn: session.messages.filter((m) => m.role === 'user').length || 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    modelCalls: 0,
    toolCount: 0,
    subCount: 0,
    genMs: 0,
    ttftMs: 0,
    durationMs: 0,
    contextTokens: 0,
    contextWindow: Number(mainProfile.contextWindow) || 0,
  }
  const liveStats = () => {
    stats.durationMs = Math.max(0, Date.now() - turnStart)
    return { ...stats }
  }
  let lastAssistantMsg = null
  let turnFinished = false
  let stepCount = 0
  const finishStats = (reason, steps) => {
    turnFinished = true
    stats.durationMs = Math.max(0, Date.now() - turnStart)
    stats.steps = steps
    recordTurnStats(session, turnId, stats)
    if (lastAssistantMsg) lastAssistantMsg.stats = { ...stats }
    try { saveSession(session) } catch { /* 落盘统计失败不阻断 */ }
    return { reason, steps, turnId, stats: { ...stats } }
  }

  const lastUser = [...session.messages].reverse().find((m) => m.role === 'user')
  const lastUserText = typeof lastUser?.content === 'string'
    ? lastUser.content
    : Array.isArray(lastUser?.content) ? lastUser.content.map((c) => c?.text || c?.content || '').join('\n') : ''
  const tempDir = ensureTurnTempDir(workspaceDir, sessionId, turnId)
  const permissionOptions = {
    full: permissionModeOf(cfg) === 'full',
    automation,
    requestPermission,
    requestComputer: requestComputerControl,
    tempDir,
    signal,
    secretEnvNames: Object.values(cfg?.llm?.providers || {}).map((p) => String(p?.apiKeyEnv || '').trim()).filter(Boolean),
    explicitPermanentDelete: isExplicitPermanentDelete(lastUserText, cfg.engineeringRules),
  }
  const kbDir = knowledgeDirOf(cfg)
  const kbRuleText = kbDir ? knowledgeRuleBlock(kbDir, formatKnowledgeHits(searchKnowledge(kbDir, lastUserText, { maxFiles: 4 }))) : ''
  const fileTools = createFileTools(workspaceDir, { ...permissionOptions, knowledgeDir: kbDir, toolOwner: { key: 'master', label: '主助手' } })
  const askTool = createAskTool({ waitAnswer })
  const masterAdaptive = createAdaptiveToolset({
    coreNames: ['dispatch_task', 'ask_user_question', 'read_file', 'list_files', 'write_file', 'run_powershell', 'web_search', 'web_fetch', ...(kbDir ? ['knowledge_search'] : []), ...(automation ? ['finish_automation'] : [])],
    contextText: lastUserText,
    maxAuto: 5,
  })
  const buildAllMasterSchemas = () => [...fileTools.openai, askTool.openai, DISPATCH_TOOL, ...(automation ? [FINISH_AUTOMATION_TOOL] : [])]
  masterAdaptive.setSchemas(buildAllMasterSchemas())
  // 本会话首次预载后固定工具集并落盘，跨轮、跨步骤保持 tools 与系统提示词前缀一致，避免每次请求都冲掉模型缓存。
  if (Array.isArray(session.activeTools) && session.activeTools.length) {
    for (const name of session.activeTools) masterAdaptive.activate(name)
  } else {
    masterAdaptive.autoLoad()
  }
  const syncActiveTools = () => {
    session.activeTools = masterAdaptive.getSchemas().map((s) => s.function.name)
  }
  syncActiveTools()
  const masterCatalogPrompt = masterAdaptive.catalogPrompt({ includeActive: true, excludeNames: fileTools.customTools.map((t) => t.name) })
  let compactBlocked = false
  const failureGuard = createFailureGuard(SAME_FAILURE_LIMIT)
  let failureStop = null
  let pendingApprovalStop = null
  let noProgressSteps = 0
  let pendingProgressReminder = ''
  let automationFinished = false
  let automationSummary = ''
  let lastPlainText = ''
  let plainTextRepeats = 0
  let plainTextRounds = 0
  const buildSystem = () => {
    const parts = buildMasterSystemParts({
      workspaceDir, session, permissionMode: permissionModeOf(cfg),
      engineeringRules: cfg.engineeringRules, userIdentity: cfg.userIdentity, assistantIdentity: cfg.assistantIdentity, tempDir, scheduled, automation, knowledgeRuleText: kbRuleText,
      customTools: fileTools.customTools,
    })
    return { ...parts, fixed: parts.fixed + '\n\n' + masterCatalogPrompt }
  }
  // 静态 persona 固定放 system 以复用跨轮前缀缓存；运行时快照随当轮用户消息一起持久化，
  // 历史轮次保持原样不重写，后续请求是上一次请求的严格追加前缀，跨轮也能命中缓存。
  let sysParts = buildSystem()
  let system = sysParts.fixed
  const syncTurnRuntimeContext = () => {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const m = session.messages[i]
      if (m && m.role === 'user') { m.runtimeContext = sysParts.snapshot; return m }
    }
    return null
  }
  syncTurnRuntimeContext()
  const snapshotAwareMessages = (msgs) => {
    const arr = []
    let attached = false
    for (const m of msgs) {
      if (m && m.role === 'user' && typeof m.runtimeContext === 'string' && m.runtimeContext.trim()) {
        const { runtimeContext, ...clean } = m
        arr.push({ role: 'user', content: runtimeContext })
        arr.push(clean)
        attached = true
      } else {
        arr.push(m)
      }
    }
    if (!attached && sysParts.snapshot) arr.push({ role: 'user', content: sysParts.snapshot })
    return arr
  }

  try {
  yield { event: 'turn', data: { turnId } }
  const continueText = String(lastUserText || '').trim()
  const canAutoResume = !automation && !scheduled && continueText.length <= 30 && /^(继续|接着|恢复|continue|resume)/i.test(continueText)
  if (canAutoResume) {
    let restoredAny = false
    const jobsList = []
    for (const tr of listSubtaskTranscripts(sessionId)) {
      if (!tr || !tr.callId) continue
      const tm = [...session.messages].reverse().find((m) => m.role === 'tool' && m.tool_call_id === tr.callId && String(m.content || '').startsWith('（本轮已停止或会话中断'))
      if (!tm) continue
      if (tr.stopped) jobsList.push({ tr, tm })
      else if (tr.ok || tr.pendingApproval) {
        tm.content = String(tr.report || tr.finalText || '')
        tm.at = Date.now()
        if (Number(tr.ms)) tm.ms = Number(tr.ms)
        restoredAny = true
      }
    }
    if (jobsList.length) {
      yield { event: 'audit', data: { text: `检测到上一轮有 ${jobsList.length} 个未完成子任务：从各自原有上下文继续执行，不重新派新任务。` } }
      const liveEvents = []
      let notify = null
      const pushLive = (ev) => { liveEvents.push(ev); if (notify) { const n = notify; notify = null; n() } }
      const jobs = jobsList.map(({ tr, tm }) => (async () => {
        const evId = 'resume-' + String(tr.taskId || '')
        const domName = tr.domainName || tr.domain || '子领域'
        const t0 = Date.now()
        pushLive({ event: 'tool', data: { phase: 'start', id: evId, name: 'resume_subtask', args: { domain: domName, title: tr.title || '' } } })
        let report = ''
        let status = 'done'
        try {
          const domain = resolveDomain(tr.domain) || resolveDomain(tr.domainName) || createDynamicDomain(tr.domainName || tr.domain || tr.title || '专项子任务')
          const subPick = cfg ? subProfileFor(cfg, domain.id) : { profile: mainProfile, inherited: true }
          const run = runSubAgent({
            domain, title: tr.title || '专项子任务', task: tr.task || '', callId: tr.callId, sessionId,
            profile: subPick.profile, inherited: subPick.inherited, signal, workspaceDir,
            permissionOptions: { ...permissionOptions, agentKey: 'sub:' + String(tr.callId) },
            log, approvedExecution: tr.approvedExecution !== false, automation: false,
            engineeringRules: cfg.engineeringRules, userIdentity: cfg.userIdentity, assistantIdentity: cfg.assistantIdentity,
            tempDir, knowledgeDir: kbDir, contextCfg: cfg.context, resume: tr,
          })
          let res = null
          for (let s = await run.next(); ; s = await run.next()) {
            if (s.done) { res = s.value; break }
            const ev = s.value
            if (ev && ev.event === 'sub-usage') {
              stats.inputTokens += ev.data.inputTokens || 0
              stats.outputTokens += ev.data.outputTokens || 0
              stats.cacheReadTokens += ev.data.cacheReadTokens || 0
              stats.cacheCreationTokens += ev.data.cacheCreationTokens || 0
              stats.modelCalls += ev.data.modelCalls || 0
              stats.genMs += Number(ev.data.genMs) || 0
              pushLive({ event: 'usage', data: { stats: liveStats() } })
            } else if (ev) pushLive(ev)
          }
          if (res?.stopped || signal?.aborted) {
            status = 'stopped'
            report = INTERRUPTED_TOOL_NOTE
            tm.content = INTERRUPTED_TOOL_NOTE
            tm.at = Date.now()
            saveSession(session)
          } else {
            report = res?.report || '子任务继续执行后未返回结果。'
            status = res?.ok ? 'done' : 'fail'
            tm.content = report
            tm.ms = Number(res?.ms) || (Date.now() - t0)
            tm.at = Date.now()
            saveSession(session)
          }
        } catch (e) {
          if (signal?.aborted) { report = INTERRUPTED_TOOL_NOTE; status = 'stopped' }
          else { report = '工具执行出错：' + String((e && e.message) || e); status = 'fail' }
        }
        pushLive({
          event: 'tool',
          data: {
            phase: 'end', id: evId, name: 'resume_subtask', ms: Date.now() - t0, status,
            preview: report.replace(/\s+/g, ' ').slice(0, 160),
            result: report.length > MAX_TOOL_DETAIL_CHARS ? report.slice(0, MAX_TOOL_DETAIL_CHARS) + '\n…（内容过长已截断显示）' : report,
          },
        })
        return { ok: status === 'done', stopped: status === 'stopped' }
      })())
      let results = null
      Promise.all(jobs).then((r) => { results = r; if (notify) { const n = notify; notify = null; n() } })
      for (;;) {
        while (liveEvents.length) yield liveEvents.shift()
        if (results !== null) break
        await new Promise((resolve) => { notify = resolve; if (liveEvents.length || results !== null) { const n = notify; notify = null; n() } })
      }
      while (liveEvents.length) yield liveEvents.shift()
      if (signal?.aborted) throw signal.reason || new Error('已停止')
      saveSession(session)
    }
    if (restoredAny) saveSession(session)
  }
  for (let step = 1; ; step += 1) {
    stepCount = step
    if (signal?.aborted) throw signal.reason || new Error('已停止')
    fileTools.reload?.()
    masterAdaptive.setSchemas(buildAllMasterSchemas())
    syncActiveTools()
    const tools = masterAdaptive.getSchemas()
    let modelMessages = contextMessagesOf(session, withThinking)

    // 上下文达到阈值（默认 80%）：先总结交接摘要，再注入摘要并继续当前任务。
    if (cfg?.context?.autoCompact !== false && !compactBlocked) {
      try {
        const cr = await compactSessionIfNeeded({ session, profile: mainProfile, cfg, system: system + '\n\n' + sysParts.snapshot, tools, modelMessages, signal })
        if (cr.compacted) {
          if (cr.usage) {
            stats.inputTokens += cr.usage.input || 0
            stats.outputTokens += cr.usage.output || 0
            stats.cacheReadTokens += cr.usage.cacheRead || 0
            stats.cacheCreationTokens += cr.usage.cacheCreation || 0
            yield { event: 'usage', data: { stats: liveStats() } }
          }
          saveSession(session)
          yield {
            event: 'audit',
            data: { text: `上下文已自动压缩（第 ${cr.count} 次，阈值 ${cr.percent}%）：总结 ${cr.coveredMessages} 条历史消息，保留最近 ${cr.keptMessages} 条，约 ${cr.beforeTokens} → ${cr.afterTokens} tokens；摘要已注入，继续当前任务。` },
          }
          sysParts = buildSystem()
          system = sysParts.fixed
          syncTurnRuntimeContext()
          modelMessages = contextMessagesOf(session, withThinking)
          if (cr.afterTokens >= cr.thresholdTokens) {
            compactBlocked = true
            yield { event: 'audit', data: { text: '压缩后上下文仍接近或超过阈值（系统提示/摘要本身较大），本轮不再重复压缩；请调低阈值或换更大上下文窗口模型。' } }
          }
        }
      } catch (e) {
        if (signal?.aborted) throw signal.reason || e
        compactBlocked = true
        yield { event: 'audit', data: { text: `上下文自动压缩失败（${String((e && e.message) || e)}），本轮继续使用原上下文；可稍后重试或调低上下文窗口/提高阈值。` } }
      }
    }
    let requestMessages = snapshotAwareMessages(modelMessages)
    if (pendingProgressReminder) {
      requestMessages = [...requestMessages, { role: 'user', content: pendingProgressReminder }]
      pendingProgressReminder = ''
    }
    let messages = [{ role: 'system', content: sysParts.fixed }, ...requestMessages]

    const toolCalls = new Map()
    let liveText = ''
    let reasoningText = ''
    let reasoningBuf = ''
    const reasoningBlocks = []
    const flushReasoning = (signature, target) => {
      const sig = String(signature || '')
      if (!sig) return
      if (target === 'content') { reasoningBlocks.push({ text: '', signature: sig }); return }
      reasoningBlocks.push({ text: reasoningBuf, signature: sig })
      reasoningBuf = ''
    }
    let finishReason = null
    let usageData = null
    let attemptStart = 0
    let firstDeltaAt = 0
    let reasoningMs = 0
    let contentMs = 0
    let retryAttempt = 0
    let contextRetried = false

    for (;;) {
      try {
        attemptStart = Date.now()
        firstDeltaAt = 0
        let attemptReasoningStart = 0
        let attemptReasoningEnd = 0
        let attemptContentStart = 0
        for await (const ev of streamChat({ profile: mainProfile, messages, systemParts: [sysParts.fixed], tools, signal, cacheKey: sessionId, idleTimeoutMs: mainProfile.idleTimeoutMs })) {
          if (ev.type === 'content-delta') {
            if (!firstDeltaAt) firstDeltaAt = Date.now()
            if (!attemptContentStart) attemptContentStart = Date.now()
            liveText += ev.text
            yield { event: 'delta', data: { text: ev.text } }
          } else if (ev.type === 'reasoning-delta') {
            if (!firstDeltaAt) firstDeltaAt = Date.now()
            reasoningText += ev.text || ''
            reasoningBuf += ev.text || ''
            if (ev.text) {
              if (!attemptReasoningStart) attemptReasoningStart = Date.now()
              attemptReasoningEnd = Date.now()
              yield { event: 'reasoning', data: { text: ev.text } }
            }
          } else if (ev.type === 'reasoning-signature') {
            flushReasoning(ev.signature, ev.target)
          } else if (ev.type === 'tool-call-delta') {
            const ent = toolCalls.get(ev.index) || { id: '', name: '', arguments: '', thoughtSignature: '' }
            if (ev.id) ent.id = ev.id
            if (ev.name) ent.name = ev.name
            if (ev.args) ent.arguments += ev.args
            if (ev.thoughtSignature) ent.thoughtSignature = ev.thoughtSignature
            toolCalls.set(ev.index, ent)
          } else if (ev.type === 'done') {
            finishReason = ev.finishReason
            usageData = ev.usage || usageData
          }
        }
        if (attemptReasoningStart) reasoningMs += Math.max(0, attemptReasoningEnd - attemptReasoningStart)
        if (attemptContentStart) contentMs += Math.max(0, Date.now() - attemptContentStart)
        break
      } catch (e) {
        if (signal?.aborted) throw signal.reason || e
        const errMsg = String((e && e.message) || e)
        if (contextLimitError(e)) {
          if (contextRetried) {
            throw new Error(`模型接口上下文持续超限，强制压缩后仍失败，${automation ? '自动化任务已终止并告警' : '本轮已停止'}：${errMsg.slice(0, 300)}`)
          }
          contextRetried = true
          yield { event: 'audit', data: { text: `模型接口提示上下文超限（${errMsg.slice(0, 160)}），${automation ? '自动化模式' : ''}尝试强制压缩上下文后继续。` } }
          let compacted = false
          try {
            const cr = await compactSessionIfNeeded({ session, profile: mainProfile, cfg, system: system + '\n\n' + sysParts.snapshot, tools, modelMessages, signal, force: true })
            if (cr.compacted) {
              compacted = true
              if (cr.usage) {
                stats.inputTokens += cr.usage.input || 0
                stats.outputTokens += cr.usage.output || 0
                stats.cacheReadTokens += cr.usage.cacheRead || 0
                stats.cacheCreationTokens += cr.usage.cacheCreation || 0
                yield { event: 'usage', data: { stats: liveStats() } }
              }
              saveSession(session)
              sysParts = buildSystem()
              system = sysParts.fixed
              syncTurnRuntimeContext()
              modelMessages = contextMessagesOf(session, withThinking)
              requestMessages = snapshotAwareMessages(modelMessages)
              messages = [{ role: 'system', content: sysParts.fixed }, ...requestMessages]
              yield { event: 'audit', data: { text: `上下文已强制压缩并继续任务（保留最近 ${cr.keptMessages} 条）。` } }
            }
          } catch (ce) {
            if (signal?.aborted) throw signal.reason || ce
            yield { event: 'audit', data: { text: `强制压缩失败：${String((ce && ce.message) || ce)}` } }
          }
          if (!compacted) {
            throw new Error(`模型接口上下文超限且无法继续压缩，${automation ? '自动化任务已终止并告警' : '本轮已停止'}：${errMsg.slice(0, 300)}`)
          }
        } else if (!retryableModelError(e)) {
          throw automation ? new Error(`模型接口不可自愈错误，自动化任务已终止并告警：${errMsg}`) : e
        } else {
          if (!automation && retryAttempt >= MAX_TRANSIENT_RETRIES) {
            throw new Error(`模型接口暂时异常，已重试 ${MAX_TRANSIENT_RETRIES} 次仍未恢复，本轮已停止：${errMsg.slice(0, 300)}`)
          }
          retryAttempt += 1
          if (liveText || reasoningText) yield { event: 'reset', data: { reason: '模型输出中断，已撤回未完成的半截内容后重试' } }
          toolCalls.clear(); liveText = ''; reasoningText = ''; reasoningBuf = ''; reasoningBlocks.length = 0; finishReason = null; usageData = null
          const waitMs = retryDelayMs(retryAttempt, automation)
          const tail = automation ? '；自动化任务不会停止，只有你点击「停止」才终止。' : `（最多 ${MAX_TRANSIENT_RETRIES} 次）。`
          yield { event: 'audit', data: { text: `模型接口暂时异常（${errMsg.slice(0, 160)}），约 ${(waitMs / 1000).toFixed(1)} 秒后进行第 ${retryAttempt} 次重试${tail}` } }
          await sleepAbortable(waitMs, signal)
          continue
        }
        if (liveText || reasoningText) yield { event: 'reset', data: { reason: '模型输出中断，已撤回未完成的半截内容后重试' } }
        toolCalls.clear(); liveText = ''; reasoningText = ''; reasoningBuf = ''; reasoningBlocks.length = 0; finishReason = null; usageData = null
        await sleepAbortable(retryDelayMs(1, automation), signal)
      }
    }

    const u = normalizeUsage(usageData)
    stats.inputTokens += u.input
    stats.outputTokens += u.output
    stats.cacheReadTokens += u.cacheRead
    stats.cacheCreationTokens += u.cacheCreation
    stats.modelCalls += 1
    if (!stats.ttftMs && firstDeltaAt) stats.ttftMs = Math.max(0, firstDeltaAt - attemptStart)
    stats.genMs += Math.max(0, Date.now() - (firstDeltaAt || attemptStart))
    stats.contextTokens = (u.input || 0) + (u.output || 0)
    yield { event: 'usage', data: { stats: liveStats() } }

    const finalText = liveText
    yield { event: 'segment', data: { text: finalText, ms: contentMs } }

    const tcs = [...toolCalls.values()]
      .filter((t) => t && t.name)
      .map((t) => ({
        id: t.id || 'call_' + randomUUID().slice(0, 8),
        type: 'function',
        function: { name: t.name, arguments: t.arguments || '{}' },
        ...(t.thoughtSignature ? { thoughtSignature: t.thoughtSignature } : {}),
      }))

    const messageReasoningBlocks = reasoningBlocks.filter((b) => b.text || b.signature)
    const assistantMsg = { role: 'assistant', content: finalText || '', at: Date.now(), turnId }
    if (finishReason) assistantMsg.finishReason = finishReason
    if (reasoningText) assistantMsg.reasoning = reasoningText
    if (reasoningMs > 0) assistantMsg.reasoningMs = reasoningMs
    if (contentMs > 0) assistantMsg.contentMs = contentMs
    if (messageReasoningBlocks.length) {
      assistantMsg.reasoningBlocks = messageReasoningBlocks
      assistantMsg.reasoningProtocol = mainProfile.protocol
      if (messageReasoningBlocks.length === 1 && messageReasoningBlocks[0].signature) assistantMsg.reasoningSignature = messageReasoningBlocks[0].signature
    }
    if (tcs.length) assistantMsg.tool_calls = tcs
    if (assistantMsg.content.trim() || tcs.length) {
      session.messages.push(assistantMsg)
      if (assistantMsg.content.trim()) appendWorklog(session, { kind: 'assistant', text: assistantMsg.content.trim().slice(0, 1200) })
      lastAssistantMsg = assistantMsg
      saveSession(session)
    }

    if (!tcs.length) {
      if (finishReason === 'length') {
        if (automation) {
          yield { event: 'audit', data: { text: '本轮输出达到 maxTokens 上限被截断，自动化模式自动继续完成剩余内容。' } }
          session.messages.push({ role: 'user', content: '上次输出因达到单次长度上限被截断，请继续完成未完成的部分，不要重复已完成内容；这是自动化任务，不要停止，只有用户点击停止才终止。', at: Date.now() })
          saveSession(session)
          continue
        }
        yield { event: 'audit', data: { text: '本轮输出达到 maxTokens 上限被截断，内容可能未写完；可回复「继续」让模型接着写。' } }
      }
      if (automation) {
        const plain = String(assistantMsg.content || '').trim()
        plainTextRounds += 1
        if (plain && plain === lastPlainText) plainTextRepeats += 1
        else { lastPlainText = plain; plainTextRepeats = plain ? 1 : 0 }
        if ((plain && plainTextRepeats >= 3) || plainTextRounds >= 5) {
          yield { event: 'audit', data: { text: '模型连续多轮只输出文字且没有新的工具动作，视为已完成任务并结束本轮（未调用 finish_automation）。' } }
          yield { event: 'done', data: finishStats('automation-complete', step) }
          return
        }
        yield { event: 'audit', data: { text: '自动化任务尚未收到完成确认：已提醒模型继续按验收要求推进，全部完成后调用 finish_automation。' } }
        session.messages.push({ role: 'user', content: '自动化任务尚未收到完成确认。请继续按任务计划与验收要求推进，不要停下来汇报完就结束；若确已全部完成，请明确调用 finish_automation 工具提交完成总结。', at: Date.now() })
        saveSession(session)
        continue
      }
      yield { event: 'done', data: finishStats(finishReason || 'stop', step) }
      return
    }

    const fillCancelledFrom = (fromIdx) => {
      for (let j = fromIdx; j < tcs.length; j += 1) {
        const left = tcs[j]
        session.messages.push({ role: 'tool', tool_call_id: left.id, name: left.function.name, content: INTERRUPTED_TOOL_NOTE, at: Date.now() })
      }
      saveSession(session)
    }

    const parsed = tcs.map((tc, idx) => {
      const name = tc.function.name
      let args = {}
      let argErr = ''
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数应为 JSON 对象')
      } catch (e) {
        argErr = String((e && e.message) || e)
        args = {}
      }
      return { tc, idx, name, args, argErr }
    })

    const finishTool = (entry, resultText, resultImages, toolMs, opts = {}) => {
      stats.toolCount += 1
      const fullResult = String(resultText ?? '')
      const toolMsg = { role: 'tool', tool_call_id: entry.tc.id, name: entry.name, content: fullResult, at: Date.now(), ms: toolMs }
      if (resultImages.length) {
        toolMsg.images = resultImages
        const withImgs = session.messages.filter((m) => m.role === 'tool' && Array.isArray(m.images) && m.images.length)
        for (const old of withImgs.slice(0, Math.max(0, withImgs.length - 2))) delete old.images
      }
      session.messages.push(toolMsg)
      const failureHit = failureGuard.record(entry.name, fullResult, entry.argErr || '', { batchKey: opts.batchKey || '' })
      if (failureHit?.reached && !failureStop && !automation) failureStop = failureHit
      if (failureHit?.reached && automation && failureHit.count % failureHit.limit === 0) {
        pendingProgressReminder = `刚才同一操作已连续失败 ${failureHit.count} 次（${failureHit.label}）。这是自动化任务：不得停止或等待确认，请分析原因并换用其他方法继续完成任务；只有用户点击停止才终止。`
      }
      try {
        const rawArgs = entry.args ? JSON.stringify(entry.args) : (entry.tc.function.arguments || '')
        appendWorklog(session, {
          kind: entry.name === DISPATCH_NAME ? 'dispatch' : 'tool',
          name: entry.name,
          status: failureHit || entry.argErr ? 'error' : 'done',
          text: `${clipArgs(rawArgs)} → ${fullResult.replace(/\s+/g, ' ').slice(0, 500)}`,
        })
      } catch { /* 进程记录失败不阻断工具结果 */ }
      saveSession(session)
      return {
        event: 'tool',
        data: {
          phase: 'end',
          id: entry.tc.id,
          name: entry.name,
          ms: toolMs,
          preview: fullResult.replace(/\s+/g, ' ').slice(0, 160),
          result: fullResult.length > MAX_TOOL_DETAIL_CHARS ? fullResult.slice(0, MAX_TOOL_DETAIL_CHARS) + '\n…（内容过长已截断显示）' : fullResult,
        },
      }
    }

    let stepProgress = false
    for (let i = 0; i < parsed.length; ) {
      const entry = parsed[i]
      if (signal?.aborted) {
        fillCancelledFrom(entry.idx)
        throw signal.reason || new Error('已停止')
      }

      // 连续多个 dispatch_task：同领域与其他领域都按并行执行（每会话最多 8 个同时运行）
      if (entry.name === DISPATCH_NAME) {
        let j = i
        while (j < parsed.length && parsed[j].name === DISPATCH_NAME) j += 1
        const group = parsed.slice(i, j)
        for (const g of group) {
          yield { event: 'tool', data: { phase: 'start', id: g.tc.id, name: g.name, args: g.argErr ? clipArgs(g.tc.function.arguments) : g.args } }
        }
        const groupStart = Date.now()
        const liveEvents = []
        let notify = null
        const pushLive = (ev) => {
          liveEvents.push(ev)
          if (notify) { const r = notify; notify = null; r() }
        }
        let groupResults = null
        const tasks = group.map((g) => {
          const taskStart = Date.now()
          const runOne = (async () => {
            if (g.argErr) return { text: `工具参数不是合法 JSON（${g.argErr}）：请重新调用 ${g.name}，给出合法的 JSON 对象参数。`, ms: 0 }
            const domainKey = String(g.args.domain || '').trim()
            const taskText = String(g.args.task || '').trim() || String(g.args.title || '').trim()
            const title = String(g.args.title || domainKey || '专项子任务').trim()
            if (!taskText) {
              return { text: '派单参数缺少任务内容：请在 task 里写明任务单（domain 可填一级大类名、二级领域名或任意新领域名，留空会按标题动态组建专员）。', ms: 0 }
            }
            const domain = resolveDomain(domainKey) || createDynamicDomain(domainKey || title)
            let release = null
            try {
              release = await acquireSubSlot(sessionId, String(g.tc.id || `sub-${Date.now()}-${Math.random()}`), signal)
              stats.subCount += 1
              const subPick = cfg ? subProfileFor(cfg, domain.id) : { profile: mainProfile, inherited: true }
              const approvedExecution = g.args.approvedExecution === true
              const run = runSubAgent({
                domain, title, task: taskText, callId: g.tc.id, sessionId, profile: subPick.profile, inherited: subPick.inherited,
                signal, workspaceDir, permissionOptions: { ...permissionOptions, agentKey: 'sub:' + String(g.tc.id || '') }, log, approvedExecution, automation,
                engineeringRules: cfg.engineeringRules, userIdentity: cfg.userIdentity, assistantIdentity: cfg.assistantIdentity, tempDir,
                knowledgeDir: kbDir, contextCfg: cfg.context,
              })
              let res = null
              for (let s = await run.next(); ; s = await run.next()) {
                if (s.done) { res = s.value; break }
                const ev = s.value
                if (ev && ev.event === 'sub-usage') {
                  stats.inputTokens += ev.data.inputTokens || 0
                  stats.outputTokens += ev.data.outputTokens || 0
                  stats.cacheReadTokens += ev.data.cacheReadTokens || 0
                  stats.cacheCreationTokens += ev.data.cacheCreationTokens || 0
                  stats.modelCalls += ev.data.modelCalls || 0
                  stats.genMs += Number(ev.data.genMs) || 0
                  pushLive({ event: 'usage', data: { stats: liveStats() } })
                } else if (ev) {
                  pushLive(ev)
                }
              }
              return { text: res ? res.report : '派单失败：子领域未返回结果。', ok: Boolean(res?.ok), stopped: Boolean(res?.stopped), needsUser: Boolean(res?.needsUser), pendingApproval: Boolean(res?.pendingApproval), needUserText: res?.needUserText || '', ms: Date.now() - taskStart }
            } catch (e) {
              if (signal?.aborted) return { text: INTERRUPTED_TOOL_NOTE, ok: false, stopped: true, ms: Date.now() - taskStart }
              return { text: '工具执行出错：' + String((e && e.message) || e), ok: false, stopped: false, ms: Date.now() - taskStart }
            } finally {
              if (release) release()
            }
          })()
          return runOne.then((item) => {
            // 单个子任务一结束就立即通知前端结束它对应的派单步骤，不等同批其他子任务
            const full = String(item?.text || '')
            pushLive({
              event: 'tool',
              data: {
                phase: 'end', id: g.tc.id, name: g.name, ms: Number.isFinite(item?.ms) ? item.ms : Date.now() - taskStart,
                preview: full.replace(/\s+/g, ' ').slice(0, 160),
                result: full.length > MAX_TOOL_DETAIL_CHARS ? full.slice(0, MAX_TOOL_DETAIL_CHARS) + '\n…（内容过长已截断显示）' : full,
              },
            })
            return item
          })
        })
        Promise.all(tasks).then((r) => {
          groupResults = r
          if (notify) { const fn = notify; notify = null; fn() }
        })
        while (groupResults === null || liveEvents.length) {
          if (liveEvents.length) { yield liveEvents.shift(); continue }
          if (groupResults !== null) break
          await new Promise((resolve) => {
            notify = resolve
            if (liveEvents.length || groupResults !== null) { notify = null; resolve() }
          })
        }
        if (signal?.aborted) {
          fillCancelledFrom(i)
          throw signal.reason || new Error('已停止')
        }
        const groupMs = Date.now() - groupStart
        const dispatchBatchKey = `dispatch-${step}-${i}`
        for (let k = 0; k < group.length; k += 1) {
          const item = groupResults[k];
          if (isProgressToolResult('dispatch_task', item?.text || '')) stepProgress = true
          if (item?.needsUser && !failureStop && !automation) {
            failureStop = { count: SAME_FAILURE_LIMIT, limit: SAME_FAILURE_LIMIT, reached: true, label: `子任务「${group[k].args?.title || group[k].args?.domain || '子领域'}」同一失败`, detail: item.needUserText || '子任务同一失败连续 3 次仍未通过' }
          }
          if (item?.ok === false && !item?.needsUser && !item?.pendingApproval && !failureStop && !automation) {
            const subTitle = String(group[k].args?.title || group[k].args?.domain || '子领域')
            const detail = String(item.text || '').replace(/\s+/g, ' ').slice(0, 600) || '子任务未返回有效结论'
            failureStop = {
              count: SAME_FAILURE_LIMIT, limit: SAME_FAILURE_LIMIT, reached: true,
              label: `子任务「${subTitle}」执行失败`, detail,
              question: `子任务「${subTitle}」执行未完成，已停止任务，需要你确认下一步：\n- 失败原因：${detail}\n\n请告诉我接下来怎么调整（换方案、补充信息、放宽条件等），或先暂停。`,
              audit: `子任务「${subTitle}」执行未完成（${detail.slice(0, 200)}），已停止任务并向用户询问。`,
              log: `子任务「${subTitle}」执行未完成，已停止任务并向用户询问：${detail.slice(0, 200)}`,
            }
          }
          if (item?.pendingApproval && !pendingApprovalStop && !automation) {
            pendingApprovalStop = { title: String(group[k].args?.title || group[k].args?.domain || '子领域'), detail: item.text || '' }
          }
          finishTool(group[k], item?.text || '', [], Number.isFinite(item?.ms) ? item.ms : groupMs, { batchKey: dispatchBatchKey })
        }
        i = j
        continue
      }

      yield { event: 'tool', data: { phase: 'start', id: entry.tc.id, name: entry.name, args: entry.argErr ? clipArgs(entry.tc.function.arguments) : entry.args } }

      const toolStart = Date.now()
      let resultText = ''
      let resultImages = []
      try {
        if (entry.argErr) {
          resultText = `工具参数不是合法 JSON（${entry.argErr}）：请重新调用 ${entry.name}，给出合法的 JSON 对象参数。`
        } else if (entry.name === 'finish_automation' && automation) {
          const summary = String(entry.args.summary || '').trim()
          resultText = `已确认任务完成：${summary || '（未填写总结）'}`
          automationFinished = true
          automationSummary = summary
        } else if (entry.name === LOAD_TOOLS_NAME) {
          resultText = masterAdaptive.handleLoadTools(entry.args)
        } else if (entry.name === ASK_NAME) {
          const run = askTool.run(entry.args, { sessionId, callId: entry.tc.id })
          for (let s = await run.next(); ; s = await run.next()) {
            if (s.done) { resultText = s.value ?? ''; break }
            yield s.value
          }
        } else {
          masterAdaptive.activate(entry.name)
          const toolOut = await fileTools.call(entry.name, entry.args, { signal })
          if (toolOut && typeof toolOut === 'object') {
            resultText = String(toolOut.text ?? '')
            if (Array.isArray(toolOut.images)) resultImages = toolOut.images.filter((u) => typeof u === 'string' && u.startsWith('data:image/'))
          } else {
            resultText = String(toolOut ?? '')
          }
        }
      } catch (e) {
        if (signal?.aborted) {
          fillCancelledFrom(entry.idx)
          throw signal.reason || e
        }
        resultText = '工具执行出错：' + String((e && e.message) || e)
      }
      yield finishTool(entry, resultText, resultImages, Date.now() - toolStart)
      if (isProgressToolResult(entry.name, resultText, entry.args)) stepProgress = true
      i += 1
    }

    plainTextRounds = 0
    plainTextRepeats = 0
    lastPlainText = ''
    if (automation && automationFinished) {
      const summaryText = automationSummary.trim() || '自动化任务已完成。'
      const summaryMsg = { role: 'assistant', content: summaryText, at: Date.now(), turnId }
      session.messages.push(summaryMsg)
      lastAssistantMsg = summaryMsg
      appendWorklog(session, { kind: 'assistant', text: summaryText.slice(0, 1200) })
      saveSession(session)
      yield { event: 'segment', data: { text: summaryText } }
      yield { event: 'done', data: finishStats('automation-complete', step) }
      return
    }

    if (stepProgress) {
      noProgressSteps = 0
    } else {
      noProgressSteps += 1
      const reminder = noProgressReminder(noProgressSteps)
      if (reminder) {
        pendingProgressReminder = reminder
        yield { event: 'audit', data: { text: `已连续 ${noProgressSteps} 步没有新交付或关键进展，已向模型注入检查汇报提醒（不停止任务）。` } }
      }
    }

    if (failureStop && !automation) {
      const question = failureStop.question || `同一失败已连续 ${failureStop.count} 次仍未通过，已停止任务，需要你确认下一步：\n- 卡在哪里：${failureStop.label}\n- 最近错误：${failureStop.detail}\n\n请告诉我接下来怎么调整（换方案、补充信息、放宽条件等），或先暂停。`
      const questionMsg = { role: 'assistant', content: question, at: Date.now(), turnId }
      session.messages.push(questionMsg)
      lastAssistantMsg = questionMsg
      appendWorklog(session, { kind: 'note', text: failureStop.log || `同一失败连续 ${failureStop.count} 次未通过，已停止任务并向用户询问：${failureStop.label}` })
      saveSession(session)
      yield { event: 'segment', data: { text: question } }
      yield { event: 'audit', data: { text: failureStop.audit || `同一失败已连续 ${failureStop.count} 次未通过（${failureStop.label}），已停止任务并向用户询问。` } }
      yield { event: 'done', data: finishStats('needs-user', step) }
      return
    }
    if (pendingApprovalStop && !automation) {
      const detail = String(pendingApprovalStop.detail || '').trim().slice(0, 6000)
      const question = `子任务「${pendingApprovalStop.title}」尚未执行，只返回了计划，需要你确认后再动手：\n\n${detail}\n\n确认执行请回复「开始」，或说明需要调整的地方。`
      const questionMsg = { role: 'assistant', content: question, at: Date.now(), turnId }
      session.messages.push(questionMsg)
      lastAssistantMsg = questionMsg
      appendWorklog(session, { kind: 'note', text: `子任务「${pendingApprovalStop.title}」未执行，仅返回计划并等待用户确认。` })
      saveSession(session)
      yield { event: 'segment', data: { text: question } }
      yield { event: 'audit', data: { text: '子任务未获执行确认，已返回计划并等待用户确认。' } }
      yield { event: 'done', data: finishStats('needs-user', step) }
      return
    }
  }
  } finally {
    if (!turnFinished) {
      try {
        const st = liveStats()
        st.steps = stepCount
        if (recordTurnStats(session, turnId, st)) saveSession(session)
      } catch { /* 中断统计落盘失败不阻断 */ }
    }
    const cleaned = cleanTurnTempDir(workspaceDir, sessionId, turnId)
    if (cleaned > 0) {
      try {
        appendWorklog(session, { kind: 'note', text: `自动清理临时文件 ${cleaned} 个（工作区 .tmp）` })
        saveSession(session)
      } catch { /* 清理记录失败不影响任务收尾 */ }
    }
  }
}

export { normalizeQuestions }

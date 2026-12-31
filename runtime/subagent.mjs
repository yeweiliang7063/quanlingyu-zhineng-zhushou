/**
 * 子领域专员执行循环：每个子任务一个独立上下文（system = 专员 persona + 共享执行规则 + 领域 SKILL，user = 任务单），
 * 带内置工具（read_file / list_files / write_file / delete_file / run_powershell / computer / web_search / web_fetch / tool_manager）与本领域专属工具（domain.json tools + tools/run.mjs），
 * 步骤不设上限；同一失败连续 3 次仍未通过时停止子任务并回报主助手询问用户。
 * 对外是异步生成器：yield 嵌套工具事件与用量增量；生成器 return 值为子任务结果对象。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { streamChat, normalizeUsage } from './llm.mjs'
import { createFileTools } from './tools.mjs'
import { buildDomainToolset } from './domain-tools.mjs'
import { OFFICE_WRITE_TOOL_NAMES } from './office-tools.mjs'
import { createAdaptiveToolset, LOAD_TOOLS_NAME } from './adaptive-tools.mjs'
import { buildSubFixed, buildSubSnapshot } from './prompt.mjs'
import { searchKnowledge, formatKnowledgeHits, knowledgeRuleBlock } from './knowledge.mjs'
import { SUBTASKS_DIR } from './paths.mjs'
import { compactMessageList, contextLimitError } from './context.mjs'
import { createFailureGuard, SAME_FAILURE_LIMIT } from './failure-guard.mjs'
import { isProgressToolResult, noProgressReminder } from './loop-limits.mjs'
import { cleanTempSubdir } from './cleanup.mjs'
import { INTERRUPTED_TOOL_NOTE, recordTurnStats } from './sessions.mjs'

const MAX_RESULT_CHARS = 24000
const KEEP_IMAGES = 2
const MAX_TRANSIENT_RETRIES = 3

function retryableSubError(e) {
  if (e && e.retryable === false) return false
  const msg = String((e && e.message) || e || '')
  if (/模型接口返回 (?:401|403)\b/.test(msg)) return false
  if (/模型接口返回 (?:400|404|413|422)\b/.test(msg)) return false
  return true
}
function subRetryDelay(attempt, automation) {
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

function saveTranscript(sessionId, data) {
  let tmp = ''
  try {
    const dir = join(SUBTASKS_DIR, String(sessionId))
    mkdirSync(dir, { recursive: true })
    const target = join(dir, data.taskId + '.json')
    tmp = target + '.' + process.pid + '.' + randomBytes(3).toString('hex') + '.tmp'
    writeFileSync(tmp, JSON.stringify(data), 'utf8')
    renameSync(tmp, target)
  } catch {
    if (tmp) { try { unlinkSync(tmp) } catch { /* 临时文件未生成或已清理 */ } }
  }
}

function pruneOldImages(messages, keep = KEEP_IMAGES) {
  let total = 0
  const holders = []
  for (const m of messages) {
    if (!Array.isArray(m.images) || !m.images.length) continue
    holders.push(m)
    total += m.images.length
  }
  while (total > keep && holders.length) {
    const first = holders[0]
    const drop = Math.min(first.images.length, total - keep)
    first.images.splice(0, drop)
    total -= drop
    if (!first.images.length) { delete first.images; holders.shift() }
  }
}

function formatReport({ domain, title, task, ok, files, ms, steps, usage, text, taskId, transcriptPath, modelLabel, pendingApproval = false }) {
  let body = String(text || '').trim()
  if (!body) body = '（子领域专员未给出正文结论）'
  if (body.length > MAX_RESULT_CHARS) body = body.slice(0, MAX_RESULT_CHARS) + `\n…（结论过长已截断，完整记录见 ${transcriptPath}）`
  return [
    '【子任务回执】',
    `- 子任务编号：${taskId}`,
    `- 领域：${domain.name}（${domain.id}）`,
    `- 模型：${modelLabel || '跟随主模型'}`,
    `- 标题：${title || '未命名子任务'}`,
    `- 状态：${pendingApproval ? '未执行（待确认）' : (ok ? '完成' : '未完成（未产出有效结论）')}`,
    `- 用时：${(ms / 1000).toFixed(1)} 秒，步数：${steps}，模型调用：${usage.modelCalls} 次`,
    `- 交付文件：${files.length ? files.join('、') : '无'}`,
    `- 完整记录：${transcriptPath}`,
    '',
    '——子领域交付内容——',
    body,
  ].join('\n')
}

/**
 * @returns 异步生成器，return { report, ok, taskId, domain, domainName, title, files, steps, usage, ms }
 */
/** 读取本会话已落盘的子任务记录（含未完成已停止的记录），用于停止后继续原任务。 */
export function listSubtaskTranscripts(sessionId) {
  const dir = join(SUBTASKS_DIR, String(sessionId))
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const r = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (r && r.taskId) out.push(r)
    } catch { /* 跳过损坏记录 */ }
  }
  out.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
  return out
}

export async function* runSubAgent({ domain, title, task, callId, sessionId, profile, inherited = true, signal, workspaceDir, permissionOptions, log = () => {}, engineeringRules = '', userIdentity = '', assistantIdentity = '', knowledgeDir = '', contextCfg = null, approvedExecution = false, automation = false, conversation = null, resume = null }) {
  const autoMode = automation === true || permissionOptions?.automation === true
  const approved = conversation ? true : (autoMode || approvedExecution === true)
  const startedAt = Date.now()
  const taskId = resume?.taskId || ('t-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex'))
  const createdAt = Number(resume?.createdAt) || startedAt
  const parentTempDir = permissionOptions?.tempDir ? String(permissionOptions.tempDir) : ''
  const subTempDir = parentTempDir ? join(parentTempDir, 'sub-' + taskId) : ''
  const fileTools = createFileTools(workspaceDir, {
    ...(permissionOptions || {}),
    ...(subTempDir ? { tempDir: subTempDir } : {}),
    knowledgeDir,
    explicitPermanentDelete: permissionOptions?.explicitPermanentDelete === true,
    toolOwner: { key: 'domain:' + String(domain.id).toLowerCase(), label: domain.name },
  })
  const domainToolset = buildDomainToolset(domain, { workspaceDir, tempDir: subTempDir, excludeNames: fileTools.names })
  const adaptiveTools = createAdaptiveToolset({
    coreNames: ['read_file', 'list_files', 'write_file', 'run_powershell', 'web_search', 'web_fetch', ...(knowledgeDir ? ['knowledge_search'] : [])],
    contextText: `${title || ''}\n${task || ''}`,
    domainNames: domainToolset.names,
    maxAuto: 5,
  })
  const allSchemas = () => [...fileTools.openai, ...domainToolset.schemas]
  adaptiveTools.setSchemas(allSchemas())
  const convSession = conversation?.session && typeof conversation.session === 'object' ? conversation.session : null
  const savedActive = (convSession && Array.isArray(convSession.activeTools) && convSession.activeTools.length)
    ? convSession.activeTools
    : (Array.isArray(resume?.activeTools) && resume.activeTools.length ? resume.activeTools : null)
  if (savedActive) {
    adaptiveTools.setSchemas(allSchemas())
    for (const n of savedActive) adaptiveTools.activate(n)
  } else {
    adaptiveTools.autoLoad()
  }
  const activeNamesNow = () => adaptiveTools.getSchemas().map((s) => s.function.name)
  const syncConvActiveTools = (saveNow = false) => {
    if (!convSession) return
    const arr = activeNamesNow()
    if (JSON.stringify(convSession.activeTools || []) === JSON.stringify(arr)) return
    convSession.activeTools = arr
    if (saveNow) { try { conversation.save?.() } catch { /* 落盘失败不中断 */ } }
  }
  syncConvActiveTools(true)
  const buildToolSchemas = () => {
    adaptiveTools.setSchemas(allSchemas())
    syncConvActiveTools(true)
    return adaptiveTools.getSchemas()
  }
  const allowedToolNames = [...fileTools.names, ...domainToolset.names]
  const modelLabel = `${profile.name || profile.provider} · ${profile.model}${inherited ? '（跟随主模型）' : ''}`
  const chatRule = conversation ? '\n\n【专家直聊模式】（本段优先于上文派单与任务单口径）你正在「领域专家」对话窗口中与用户本人直接对话：用户消息是直接对你说的提问或任务，且可能包含此前的多轮追问历史。上文预设、共享规则与技能正文中涉及「主助手派单、任务单执行、交付给主助手的回报格式、不要反问」的要求在本对话中不适用——你以本领域专家身份直接对用户作答并动手交付文件，正文就是给用户看的最终回答；确实影响结果的关键信息缺失时可在回复末尾简短追问，不必硬套「假设与待确认事项」模板。不要写「【子任务回执】」「子任务编号」等内部汇报头，不要在正文里自称子领域专员汇报工作或复述预设条文；领域必要的风险边界提示仍保留。' : ''
  const excludedCatalogNames = [...domainToolset.names, ...fileTools.customTools.map((t) => t.name)]
  const sysFixed = buildSubFixed(domain) + chatRule + '\n\n' + adaptiveTools.catalogPrompt({ includeActive: true, excludeNames: excludedCatalogNames, domainExcluded: true })
  const kbRuleText = knowledgeDir
    ? knowledgeRuleBlock(knowledgeDir, formatKnowledgeHits(searchKnowledge(knowledgeDir, String(conversation?.userInput ?? task ?? ''), { maxFiles: 3 })))
    : ''
  const sysSnap = buildSubSnapshot({ title, task, workspaceDir, modelLabel, engineeringRules, userIdentity, assistantIdentity, tempDir: subTempDir, automation: autoMode, knowledgeRuleText: kbRuleText, chatMode: Boolean(conversation), customTools: fileTools.customTools, omitTaskBody: Boolean(conversation) })
  let subSummary = ''
  let compactCount = 0
  let compactBlocked = false
  const systemContentFor = () => sysFixed + (subSummary ? `\n\n【子任务上下文压缩摘要 · 第 ${compactCount} 次】（此前步骤已总结，继续完成任务）\n${subSummary}` : '')
  const persistSessionMsg = (m) => {
    if (conversation?.session && Array.isArray(conversation.session.messages)) {
      conversation.session.messages.push(m)
      try { conversation.save?.() } catch { /* 落盘失败不中断 */ }
    }
  }
  const resumeHistory = Array.isArray(resume?.messages) ? resume.messages.filter((m) => m && m.role !== 'system') : []
  if (conversation) {
    if (convSession && Array.isArray(convSession.messages)) {
      for (let i = convSession.messages.length - 1; i >= 0; i -= 1) {
        if (convSession.messages[i]?.role === 'user') { convSession.messages[i].runtimeContext = sysSnap; break }
      }
      try { conversation.save?.() } catch { /* 落盘失败不中断 */ }
    }
  }
  const messages = conversation
    ? [
        { role: 'system', content: sysFixed },
        ...(Array.isArray(conversation.history) ? conversation.history : []),
        ...(sysSnap.trim() ? [{ role: 'user', content: sysSnap }] : []),
        { role: 'user', content: String(conversation.userInput ?? task ?? '') },
      ]
    : resumeHistory.length
      ? [
          { role: 'system', content: sysFixed },
          ...resumeHistory,
          { role: 'user', content: '（上一轮被用户停止。请基于以上已有上下文与工具结果，接着完成未完成的剩余工作；不要重复已经完成的步骤，不要重做已有交付文件，完成后按要求给出完整交付结果。）' },
        ]
      : [
          { role: 'system', content: sysFixed },
          ...(sysSnap.trim() ? [{ role: 'user', content: sysSnap }] : []),
          { role: 'user', content: `请完成以下子任务并给出交付结果。\n任务标题：${title || '未命名子任务'}` },
        ]

  const usage = {
    inputTokens: Number(resume?.usage?.inputTokens) || 0, outputTokens: Number(resume?.usage?.outputTokens) || 0,
    cacheReadTokens: Number(resume?.usage?.cacheReadTokens) || 0, cacheCreationTokens: Number(resume?.usage?.cacheCreationTokens) || 0,
    modelCalls: Number(resume?.usage?.modelCalls) || 0, genMs: Number(resume?.usage?.genMs) || 0,
  }
  const files = Array.isArray(resume?.files) ? resume.files.slice() : []
  const toolLog = Array.isArray(resume?.toolLog) ? resume.toolLog.slice() : []
  const timeline = Array.isArray(resume?.timeline) && resume.timeline.length
    ? resume.timeline.map((e) => (e && e.type === 'think' ? { type: 'think', text: String(e.text || '') } : { type: 'tool', id: String(e?.id || '') }))
    : [...(resume?.reasoning ? [{ type: 'think', text: String(resume.reasoning) }] : []), ...toolLog.map((t) => ({ type: 'tool', id: String(t?.id || '') }))]
  const pushThink = (text) => {
    const chunk = String(text || '')
    if (!chunk) return
    const last = timeline[timeline.length - 1]
    if (last && last.type === 'think') last.text += chunk
    else timeline.push({ type: 'think', text: chunk })
  }
  const pushTool = (id) => timeline.push({ type: 'tool', id: String(id || '') })
  const stepBase = Number(resume?.steps) || 0
  let steps = stepBase
  let nested = toolLog.reduce((max, t) => {
    const m = /~s(\d+)$/.exec(String(t?.id || ''))
    return m ? Math.max(max, Number(m[1])) : max
  }, 0)
  let reasoningAll = String(resume?.reasoning || '')
  let finalText = ''
  let lastError = ''
  let stopped = false
  let needUserText = ''
  const failureGuard = createFailureGuard(SAME_FAILURE_LIMIT)
  let failureStop = null
  let noProgressSteps = 0
  let pendingProgressReminder = ''
  let lastPlainText = ''
  let plainTextRepeats = 0
  let plainTextRounds = 0
  let emptyTextRetries = 0

  if (!conversation) {
    yield {
      event: 'subagent',
      data: {
        phase: 'start', taskId, callId, domain: domain.id, domainName: domain.name,
        title: title || '未命名子任务', task: String(task || ''), model: modelLabel, status: 'running', createdAt,
        resume: Boolean(resume), tools: toolLog, timeline, reasoning: reasoningAll,
      },
    }
  }

  try {
    for (let step = 1; ; step += 1) {
      if (signal?.aborted) throw signal.reason || new Error('已停止')
      steps = stepBase + step
      const cw = Number(profile?.contextWindow) || 0
      if (contextCfg?.autoCompact !== false && cw > 0 && !compactBlocked && messages.length > 2) {
        try {
          const worklog = toolLog.map((t) => ({ at: startedAt, kind: 'tool', name: t.name, text: `${typeof t.args === 'string' ? t.args : JSON.stringify(t.args || {})} → ${String(t.result || '').slice(0, 500)}` }))
          const cr = await compactMessageList({
            profile, messages, keepHead: 3, beforeMessages: messages.slice(1),
            system: systemContentFor(), tools: buildToolSchemas(),
            previousSummary: subSummary, worklog, contextWindow: cw, percent: contextCfg?.compactPercent, signal,
          })
          if (cr.compacted) {
            subSummary = cr.summary
            compactCount += 1
            messages.splice(3, cr.cut)
            const su = cr.usage || {}
            usage.inputTokens += su.input || 0
            usage.outputTokens += su.output || 0
            usage.cacheReadTokens += su.cacheRead || 0
            usage.cacheCreationTokens += su.cacheCreation || 0
            usage.modelCalls += 1
            yield { event: 'sub-usage', data: { inputTokens: su.input || 0, outputTokens: su.output || 0, cacheReadTokens: su.cacheRead || 0, cacheCreationTokens: su.cacheCreation || 0, modelCalls: 1 } }
            yield { event: 'audit', data: { text: `【${domain.name}】子任务上下文已自动压缩（第 ${compactCount} 次，阈值 ${cr.percent}%）：已总结 ${cr.coveredMessages} 条步骤并注入摘要，继续任务。` } }
          }
        } catch (e) {
          if (signal?.aborted) throw signal.reason || e
          compactBlocked = true
          log(`子任务 ${taskId}（${domain.name}）上下文压缩失败：${String((e && e.message) || e)}`)
        }
      }
      messages[0].content = systemContentFor()
      let reqMessages = pendingProgressReminder
        ? [...messages, { role: 'user', content: pendingProgressReminder }]
        : messages
      pendingProgressReminder = ''
      let text = ''
      let reasoningText = ''
      let reasoningBuf = ''
      let stepReasoning = ''
      const reasoningBlocks = []
      const flushReasoning = (signature, target) => {
        const sig = String(signature || '')
        if (!sig) return
        if (target === 'content') { reasoningBlocks.push({ text: '', signature: sig }); return }
        reasoningBlocks.push({ text: reasoningBuf, signature: sig })
        reasoningBuf = ''
      }
      const toolCalls = new Map()
      let finishReason = null
      let usageData = null
      let attemptStart = 0
      let firstDeltaAt = 0
      let retryAttempt = 0
      let contextRetried = false
      for (;;) {
        try {
          attemptStart = Date.now()
          firstDeltaAt = 0
          for await (const ev of streamChat({ profile, messages: reqMessages, tools: buildToolSchemas(), signal, systemParts: [sysFixed], cacheKey: `${sessionId}:${domain.id}`, idleTimeoutMs: profile.idleTimeoutMs })) {
            if (ev.type === 'content-delta') { if (!firstDeltaAt) firstDeltaAt = Date.now(); text += ev.text; if (conversation) yield { event: 'delta', data: { text: ev.text } } }
            else if (ev.type === 'reasoning-delta') {
              if (!firstDeltaAt) firstDeltaAt = Date.now()
              if (ev.text) {
                reasoningText += ev.text; reasoningBuf += ev.text; stepReasoning += ev.text; pushThink(ev.text)
                yield { event: 'reasoning', data: conversation ? { text: ev.text } : { taskId, callId, domain: domain.id, domainName: domain.name, text: ev.text } }
              }
            }
            else if (ev.type === 'reasoning-signature') flushReasoning(ev.signature, ev.target)
            else if (ev.type === 'tool-call-delta') {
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
          break
        } catch (e) {
          if (signal?.aborted) throw signal.reason || e
          const errMsg = String((e && e.message) || e)
          if (contextLimitError(e)) {
            if (contextRetried || messages.length <= 2) throw new Error(`模型接口上下文超限且子任务无法继续压缩，已终止并告警：${errMsg.slice(0, 300)}`)
            contextRetried = true
            try {
              const worklog = toolLog.map((t) => ({ at: startedAt, kind: 'tool', name: t.name, text: `${typeof t.args === 'string' ? t.args : JSON.stringify(t.args || {})} → ${String(t.result || '').slice(0, 500)}` }))
              const cr = await compactMessageList({
                profile, messages, keepHead: 3, beforeMessages: messages.slice(1),
                system: systemContentFor(), tools: buildToolSchemas(),
                previousSummary: subSummary, worklog, contextWindow: Number(profile?.contextWindow) || 8000, force: true, signal,
              })
              if (!cr.compacted) throw new Error('没有可用的安全压缩切点')
              subSummary = cr.summary
              compactCount += 1
              messages.splice(3, cr.cut)
              const su = cr.usage || {}
              usage.inputTokens += su.input || 0
              usage.outputTokens += su.output || 0
              usage.cacheReadTokens += su.cacheRead || 0
              usage.cacheCreationTokens += su.cacheCreation || 0
              usage.modelCalls += 1
              yield { event: 'sub-usage', data: { inputTokens: su.input || 0, outputTokens: su.output || 0, cacheReadTokens: su.cacheRead || 0, cacheCreationTokens: su.cacheCreation || 0, modelCalls: 1 } }
              messages[0].content = systemContentFor()
              reqMessages = messages
              yield { event: 'audit', data: { text: `【${domain.name}】子任务上下文超限，已强制压缩（第 ${compactCount} 次，总结 ${cr.coveredMessages} 条步骤）后继续。` } }
              const hadReasoning = Boolean(stepReasoning)
              text = ''; stepReasoning = ''; reasoningText = ''; reasoningBuf = ''; reasoningBlocks.length = 0; toolCalls.clear(); finishReason = null; usageData = null
              if (timeline[timeline.length - 1]?.type === 'think') timeline.pop()
              if (!conversation && hadReasoning) yield { event: 'reasoning', data: { taskId, callId, domain: domain.id, domainName: domain.name, reset: true } }
              continue
            } catch (ce) {
              if (signal?.aborted) throw signal.reason || ce
              throw new Error(`模型接口上下文超限且子任务强制压缩失败，已终止并告警：${String((ce && ce.message) || ce).slice(0, 300)}`)
            }
          }
          if (!retryableSubError(e)) throw new Error(`模型接口不可自愈错误：${errMsg}`)
          if (!autoMode && retryAttempt >= MAX_TRANSIENT_RETRIES) throw new Error(`模型接口暂时异常，已重试 ${MAX_TRANSIENT_RETRIES} 次仍未恢复，已终止子任务：${errMsg.slice(0, 300)}`)
          retryAttempt += 1
          const hadReasoning = Boolean(stepReasoning)
          text = ''; stepReasoning = ''; reasoningText = ''; reasoningBuf = ''; reasoningBlocks.length = 0; toolCalls.clear(); finishReason = null; usageData = null
          if (timeline[timeline.length - 1]?.type === 'think') timeline.pop()
          if (!conversation && hadReasoning) yield { event: 'reasoning', data: { taskId, callId, domain: domain.id, domainName: domain.name, reset: true } }
          const waitMs = subRetryDelay(retryAttempt, autoMode)
          const tail = autoMode ? '；自动化子任务不停止。' : `（最多 ${MAX_TRANSIENT_RETRIES} 次）。`
          yield { event: 'audit', data: { text: `【${domain.name}】模型接口暂时异常（${errMsg.slice(0, 160)}），约 ${(waitMs / 1000).toFixed(1)} 秒后第 ${retryAttempt} 次重试${tail}` } }
          await sleepAbortable(waitMs, signal)
        }
      }
      const u = normalizeUsage(usageData)
      usage.inputTokens += u.input
      usage.outputTokens += u.output
      usage.cacheReadTokens += u.cacheRead
      usage.cacheCreationTokens += u.cacheCreation
      usage.modelCalls += 1
      const callGenMs = Math.max(0, Date.now() - (firstDeltaAt || attemptStart))
      usage.genMs += callGenMs
      yield { event: 'sub-usage', data: { inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead, cacheCreationTokens: u.cacheCreation, modelCalls: 1, genMs: callGenMs } }
      if (stepReasoning.trim()) reasoningAll += (reasoningAll ? '\n\n' : '') + stepReasoning

      const tcs = [...toolCalls.values()]
        .filter((t) => t && t.name)
        .map((t) => ({
          id: t.id || 'call_' + randomBytes(3).toString('hex'), type: 'function',
          function: { name: t.name, arguments: t.arguments || '{}' },
          ...(t.thoughtSignature ? { thoughtSignature: t.thoughtSignature } : {}),
        }))
      const messageReasoningBlocks = reasoningBlocks.filter((b) => b.text || b.signature)
      const assistantMsg = { role: 'assistant', content: text || '' }
      if (reasoningText) assistantMsg.reasoning = reasoningText
      if (messageReasoningBlocks.length) {
        assistantMsg.reasoningBlocks = messageReasoningBlocks
        assistantMsg.reasoningProtocol = profile.protocol
        if (messageReasoningBlocks.length === 1 && messageReasoningBlocks[0].signature) assistantMsg.reasoningSignature = messageReasoningBlocks[0].signature
      }
      if (tcs.length) assistantMsg.tool_calls = tcs
      if (text.trim() || tcs.length) {
        messages.push(assistantMsg)
        if (conversation) {
          persistSessionMsg({ ...assistantMsg, at: Date.now(), turnId: conversation.turnId || '' })
          if (text.trim()) yield { event: 'segment', data: { text } }
        }
      }

      if (!tcs.length) {
        const plain = String(text || '').trim()
        if (finishReason === 'length') {
          if (autoMode) {
            messages.push({ role: 'user', content: '上次输出因达到单次长度上限被截断，请继续完成剩余工作，不要重复已完成内容；这是自动化任务，不要停止，只有用户点击停止才终止。' })
            continue
          }
          lastError = '输出达到 maxTokens 上限被截断'
        }
        if (!plain) {
          if (emptyTextRetries < 2) {
            emptyTextRetries += 1
            messages.push({ role: 'user', content: conversation ? '本轮回复缺少正文内容：请直接用正文写出给用户的完整回复后结束，不要只返回空内容。' : '本任务尚未给出正文结论：请先用正文写出本任务的最终交付结果（结论、依据、交付文件路径、待确认事项），写完再结束，不要只返回空内容。' })
            yield { event: 'audit', data: { text: `【${domain.name}】${conversation ? '回复缺少正文，已要求补充正文' : '子任务结束时缺少正文结论，已要求先补充正文再结束'}（第 ${emptyTextRetries} 次）。` } }
            continue
          }
          lastError = conversation ? '本轮回复缺少正文内容' : '子任务结束时没有正文结论'
          break
        }
        emptyTextRetries = 0
        finalText = plain
        if (autoMode) {
          plainTextRounds += 1
          if (plain === lastPlainText) plainTextRepeats += 1
          else { lastPlainText = plain; plainTextRepeats = plain ? 1 : 0 }
          if (!(plainTextRepeats >= 3 || plainTextRounds >= 5)) {
            messages.push({ role: 'user', content: '子任务尚未确认完成：请继续按任务单推进，只有全部交付完成后才给出最终结论；不要只是说明接下来要做什么就结束。' })
            continue
          }
        }
        break
      }

      const stepImages = []
      let stepProgress = false
      const fillMissingToolResults = (fromIdx, note) => {
        for (let k = fromIdx; k < tcs.length; k += 1) {
          const m = { role: 'tool', tool_call_id: tcs[k].id, name: tcs[k].function.name, content: note }
          messages.push(m)
          if (conversation) persistSessionMsg({ ...m, at: Date.now() })
        }
      }
      for (let ti = 0; ti < tcs.length; ti += 1) {
        const tc = tcs[ti]
        if (signal?.aborted) {
          fillMissingToolResults(ti, INTERRUPTED_TOOL_NOTE)
          throw signal.reason || new Error('已停止')
        }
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
        const evId = `${callId}~s${++nested}`
        const evName = conversation ? name : `【${domain.name}】${name}`
        const evArgs = argErr ? tc.function.arguments : args
        yield { event: 'tool', data: { phase: 'start', id: evId, name: evName, rawName: name, taskId: conversation ? undefined : taskId, domain: conversation ? undefined : domain.id, domainName: domain.name, args: evArgs } }
        const t0 = Date.now()
        let resultText = ''
        let toolFailed = false
        try {
          if (argErr) { resultText = `工具参数不是合法 JSON（${argErr}）：请重新调用 ${name}。`; toolFailed = true }
          else if (name === LOAD_TOOLS_NAME) { resultText = adaptiveTools.handleLoadTools(args); toolFailed = false }
          else if (!approved && (['write_file', 'delete_file', 'run_powershell', 'computer', 'tool_manager'].includes(name) || OFFICE_WRITE_TOOL_NAMES.includes(name) || domainToolset.isWriteTool?.(name))) {
            resultText = `尚未获得用户确认，禁止调用 ${name}。当前只输出计划与风险，不要写入文件、修改系统或执行终端命令；请等待主助手确认。`
            toolFailed = true
          }
          else if (!fileTools.names.includes(name) && !domainToolset.has(name)) { resultText = `子领域只能使用可用工具（${allowedToolNames.join(' / ')}），未知工具：${name}`; toolFailed = true }
          else {
            adaptiveTools.activate(name)
            const toolOut = domainToolset.has(name)
              ? await domainToolset.call(name, args, { signal, secretEnvNames: permissionOptions?.secretEnvNames || [] })
              : await fileTools.call(name, args, { signal })
            if (toolOut && typeof toolOut === 'object') {
              resultText = String(toolOut.text ?? '')
              if (Array.isArray(toolOut.images)) stepImages.push(...toolOut.images.filter((u) => typeof u === 'string' && u.startsWith('data:image/')))
            } else {
              resultText = String(toolOut ?? '')
            }
            if (name === 'write_file' && resultText.startsWith('已')) {
              const p = String(args.path || '').replace(/\\/g, '/')
              if (p && !p.startsWith('.tmp/') && !p.includes('/.tmp/') && !files.includes(p)) files.push(p)
            }
          }
        } catch (e) {
          if (signal?.aborted) {
            fillMissingToolResults(ti, INTERRUPTED_TOOL_NOTE)
            throw signal.reason || e
          }
          resultText = '工具执行出错：' + String((e && e.message) || e)
          toolFailed = true
        }
        const toolMs = Date.now() - t0
        if (!argErr && isProgressToolResult(name, resultText, args)) stepProgress = true
        const toolItem = { id: evId, name, args: evArgs, status: toolFailed ? 'fail' : 'done', ms: toolMs, result: String(resultText ?? '').slice(0, 600) }
        const failureHit = failureGuard.record(name, resultText, argErr)
        if (failureHit?.reached && !failureStop && !autoMode) failureStop = failureHit
        if (failureHit?.reached && autoMode && failureHit.count % failureHit.limit === 0) {
          pendingProgressReminder = `刚才同一操作已连续失败 ${failureHit.count} 次（${failureHit.label}）。这是自动化任务：不得停止或等待确认，请分析原因并换用其他方法继续完成子任务；只有用户点击停止才终止。`
          yield { event: 'audit', data: { text: `【${domain.name}】同一操作已连续失败 ${failureHit.count} 次，自动化模式不停止，已提醒子助手换方法继续。` } }
        }
        toolLog.push(toolItem)
        pushTool(toolItem.id)
        messages.push({ role: 'tool', tool_call_id: tc.id, name, content: String(resultText ?? '') })
        if (conversation) persistSessionMsg({ role: 'tool', tool_call_id: tc.id, name, content: String(resultText ?? ''), at: Date.now(), ms: toolMs })
        yield {
          event: 'tool',
          data: { phase: 'end', id: evId, name: evName, rawName: name, taskId: conversation ? undefined : taskId, domain: conversation ? undefined : domain.id, domainName: domain.name, status: toolItem.status, ms: toolMs, preview: String(resultText).replace(/\s+/g, ' ').slice(0, 160), result: String(resultText).slice(0, 12000) },
        }
      }
      plainTextRounds = 0
      plainTextRepeats = 0
      lastPlainText = ''
      emptyTextRetries = 0
      if (stepImages.length) {
        messages.push({ role: 'user', content: '（以上工具返回的屏幕截图 / 录屏关键帧，按时间顺序，用于观察当前屏幕与操作过程）', images: stepImages })
        pruneOldImages(messages, KEEP_IMAGES)
      }
      if (stepProgress) {
        noProgressSteps = 0
      } else {
        noProgressSteps += 1
        const reminder = noProgressReminder(noProgressSteps)
        if (reminder) {
          pendingProgressReminder = reminder
          yield { event: 'audit', data: { text: `【${domain.name}】已连续 ${noProgressSteps} 步没有新交付或关键进展，已注入检查汇报提醒（不停止任务）。` } }
        }
      }
      if (failureStop && !autoMode) {
        needUserText = `同一失败已连续 ${failureStop.count} 次仍未通过：${failureStop.label}；最近错误：${failureStop.detail}`
        lastError = needUserText
        yield { event: 'audit', data: { text: `【${domain.name}】同一失败已连续 ${failureStop.count} 次未通过（${failureStop.label}），已${conversation ? '停止本轮执行，请在对话中告知下一步' : '停止子任务并回报主助手询问用户'}。` } }
        break
      }
    }

  } catch (e) {
    if (signal?.aborted) stopped = true
    else lastError = String((e && e.message) || e)
    log(`子任务 ${taskId}（${domain.name}）异常：${lastError || '已停止'}`)
  }

  if (conversation) {
    const ms = Date.now() - startedAt
    if (subTempDir) {
      try { cleanTempSubdir(workspaceDir, subTempDir) } catch { /* 清理失败忽略 */ }
    }
    const stats = { ...usage, steps, subCount: 0, turn: 1 }
    if (conversation.session) {
      try {
        if (recordTurnStats(conversation.session, conversation.turnId || '', stats)) conversation.save?.()
      } catch { /* 统计落盘失败不阻断 */ }
    }
    if (stopped) {
      yield { event: 'stopped', data: { message: '已按用户要求停止', stats } }
    } else if (!finalText.trim() && lastError) {
      yield { event: 'error', data: { message: lastError } }
    } else {
      yield {
        event: 'done',
        data: {
          reason: 'stop', steps, turnId: conversation.turnId || '',
          stats,
        },
      }
    }
    return { report: finalText, finalText, ok: Boolean(finalText.trim()) && !stopped && !lastError, stopped, lastError, taskId, domain: domain.id, domainName: domain.name, files, steps, usage, ms, timeline }
  }

  const ms = Date.now() - startedAt
  let tempCleaned = 0
  if (subTempDir) {
    try {
      tempCleaned = cleanTempSubdir(workspaceDir, subTempDir)
      if (tempCleaned > 0) log(`子任务 ${taskId}（${domain.name}）结束，已自动清理子任务临时文件 ${tempCleaned} 个`)
    } catch (e) {
      log(`子任务 ${taskId}（${domain.name}）清理临时目录失败：${String((e && e.message) || e)}`)
    }
  }
  const transcriptPath = join(SUBTASKS_DIR, String(sessionId), taskId + '.json')
  const planOnly = !approved && Boolean(finalText.trim()) && !needUserText
  const ok = Boolean(finalText.trim()) && !needUserText && approved
  if (needUserText) finalText = `子任务已停止，需要用户确认：${needUserText}`
  else if (planOnly) finalText = `子任务尚未执行，仅返回计划，等待用户确认：\n${finalText}`
  else if (!ok && lastError) finalText = `子任务未正常完成：${lastError}`
  const report = formatReport({ domain, title, task, ok, files, ms, steps, usage, text: finalText, taskId, transcriptPath, modelLabel, pendingApproval: planOnly })
  const status = planOnly ? 'pending' : (ok ? 'done' : (stopped ? 'stopped' : 'fail'))
  saveTranscript(sessionId, {
    taskId, sessionId, callId, domain: domain.id, domainName: domain.name, title, task, ok, stopped, lastError,
    files, steps, ms, usage, toolLog, messages, finalText, reasoning: reasoningAll, timeline, report, createdAt,
    provider: profile.provider, providerName: profile.name || profile.provider, model: profile.model, inherited,
    contextSummary: subSummary, compactCount, activeTools: adaptiveTools.getSchemas().map((s) => s.function.name), needsUser: Boolean(needUserText), needUserText, pendingApproval: planOnly, approvedExecution: approved, tempDir: subTempDir, tempCleaned,
  })
  yield {
    event: 'subagent',
    data: {
      phase: 'end', taskId, callId, domain: domain.id, domainName: domain.name, title: title || '未命名子任务',
      status, ok, stopped, pendingApproval: planOnly, error: lastError || '', steps, ms, files, usage, needsUser: Boolean(needUserText),
      model: modelLabel, result: finalText, createdAt, timeline,
    },
  }
  return { report, ok, taskId, domain: domain.id, domainName: domain.name, title, files, steps, usage, ms, transcriptPath, provider: profile.provider, model: profile.model, inherited, needsUser: Boolean(needUserText), needUserText, pendingApproval: planOnly, stopped, timeline }
}

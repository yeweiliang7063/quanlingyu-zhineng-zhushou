/**
 * 上下文自动压缩：按模型上下文窗口估算占用，达到阈值时先让模型总结交接摘要，
 * 再把摘要注入运行时上下文继续任务；工作进程记录（session.worklog）随摘要一并参考。
 */
import { streamChat, normalizeUsage } from './llm.mjs'
import { appendWorklog, toOpenAIMessages } from './sessions.mjs'
import { estimateTextTokens, estimateMessageTokens, estimateContextTokens } from './tokens.mjs'

export { estimateTextTokens, estimateMessageTokens, estimateContextTokens }

export const COMPACT_MIN_PERCENT = 50
export const COMPACT_MAX_PERCENT = 95
export const COMPACT_DEFAULT_PERCENT = 80

const CONTEXT_LIMIT_STATUS_RE = /模型接口返回\s*(\d{3})\b|\bHTTP\s+(\d{3})\b|\bstatus\s*[:=]?\s*(\d{3})\b/i
const CONTEXT_LIMIT_PHRASE_RE = /(?:maximum\s+context|context[_\s-]*(?:length|window)|prompt\s+(?:is\s+)?too\s+long|input\s+(?:is\s+)?too\s+long|too\s+many\s+tokens|token\s+limit|exceeds?\s+(?:the\s+)?(?:maximum|max|token\s+limit)|上下文(?:长度|超限|过长|窗口)|超出上下文|超过上下文|长度超限)/i

/** 仅 HTTP 400/413 且包含明确上下文长度短语才判定为上下文超限，避免普通 5xx/限流被误判。 */
export function contextLimitError(e) {
  const msg = String((e && e.message) || e || '')
  const m = msg.match(CONTEXT_LIMIT_STATUS_RE)
  if (!m) return false
  const status = Number(m[1] || m[2] || m[3])
  if (status !== 400 && status !== 413) return false
  return CONTEXT_LIMIT_PHRASE_RE.test(msg)
}

export function clampCompactPercent(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(COMPACT_MAX_PERCENT, Math.max(COMPACT_MIN_PERCENT, Math.round(n))) : COMPACT_DEFAULT_PERCENT
}

/** 从旧到新保留最近一小段原始消息，返回切点（切点之后的保留，之前的交给摘要）。 */
export function chooseCompactionCut(messages, { contextWindow, keepPercent = 20, budgetTokens } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const len = list.length
  if (len <= 1) return 0
  const explicitBudget = Number(budgetTokens)
  const budget = Number.isFinite(explicitBudget) && explicitBudget > 0
    ? explicitBudget
    : Math.max(300, Math.floor((Number(contextWindow) || 0) * keepPercent / 100))
  let tokens = 0
  let i = len - 1
  for (; i >= 0; i -= 1) {
    const t = estimateMessageTokens(list[i])
    if (tokens === 0) {
      tokens = t
      continue
    }
    if (tokens + t > budget) break
    tokens += t
  }
  let cut = i + 1
  // 至少保留最近一个完整消息组：末尾若是 tool 结果，必须连同它前面的 assistant(tool_calls) 一起保留
  let lastGroupStart = len - 1
  if (list[len - 1].role === 'tool') {
    let k = len - 1
    while (k >= 0 && list[k].role === 'tool') k -= 1
    if (k >= 0 && list[k].role === 'assistant' && Array.isArray(list[k].tool_calls) && list[k].tool_calls.length) lastGroupStart = k
  }
  if (cut > lastGroupStart) cut = lastGroupStart
  // 切点不能落在 tool 结果上，否则会留下没有对应 tool_call 的孤儿消息。
  while (cut < len && list[cut].role === 'tool') cut += 1
  return cut
}

/** 切点之后不能以 tool 开头，也不能丢掉末尾完整的 assistant(tool_calls)+tool 消息组。 */
export function isSafeCompactionCut(messages, cut) {
  const list = Array.isArray(messages) ? messages : []
  if (!Number.isInteger(cut) || cut < 0 || cut >= list.length) return false
  if (list[cut].role === 'tool') return false
  const last = list[list.length - 1]
  if (!last || last.role !== 'tool') return true
  let k = list.length - 1
  while (k >= 0 && list[k].role === 'tool') k -= 1
  if (k >= 0 && list[k].role === 'assistant' && Array.isArray(list[k].tool_calls) && list[k].tool_calls.length) return cut <= k
  return true
}

function fmtStamp(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function formatWorklogText(worklog, limit = 16, charsPerLine = 260) {
  const list = Array.isArray(worklog) ? worklog.slice(-limit) : []
  return list.map((w) => `[${fmtStamp(w.at)}] ${w.kind}${w.name ? '·' + w.name : ''}：${String(w.text || '').replace(/\s+/g, ' ').slice(0, charsPerLine)}`).join('\n')
}

function clip(s, max) {
  const t = String(s || '')
  return t.length > max ? t.slice(0, max) + '…' : t
}

/** 把待压缩消息转成可读转录文本；总长受 maxChars 限制，优先保留最新部分。 */
export function buildSummaryTranscript({ messages = [], previousSummary = '', worklog = [], maxChars = 20000 } = {}) {
  const parts = []
  const prev = String(previousSummary || '').trim()
  if (prev) parts.push(`【此前摘要】\n${prev}`)
  const wl = formatWorklogText(worklog, 20, 180)
  if (wl) parts.push(`【自动维护的工作进程记录】\n${wl}`)
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !m.role) continue
    if (m.role === 'user') {
      const atts = Array.isArray(m.attachments) && m.attachments.length
        ? `\n（附件：${m.attachments.map((a) => `${a?.name || '附件'}${a?.path ? ' @ ' + a.path : ''}`).join('；')}）`
        : ''
      parts.push(`【用户】${clip(m.content || '', 3000)}${atts}`)
    } else if (m.role === 'assistant') {
      const txt = String(m.content || '').trim()
      const calls = []
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const name = tc?.function?.name || '工具'
          const args = clip(tc?.function?.arguments || '', 900)
          calls.push(`→ 调用 ${name} 参数：${args}`)
        }
      }
      if (txt) parts.push(`【助手】${clip(txt, 2500)}`)
      if (calls.length) parts.push(calls.join('\n'))
    } else if (m.role === 'tool') {
      const imgs = Array.isArray(m.images) && m.images.length ? `\n（附 ${m.images.length} 张截图/录屏关键帧）` : ''
      parts.push(`【工具结果 ${m.name || ''}】${clip(m.content || '', 3500)}${imgs}`)
    } else if (m.role === 'notice') {
      parts.push(`【系统提示】${clip(m.content || '', 1200)}`)
    }
  }
  let text = parts.join('\n\n')
  const cap = Math.max(1500, Number(maxChars) || 20000)
  if (text.length > cap) {
    const head = Math.floor(cap * 0.2)
    const tail = cap - head - 40
    text = text.slice(0, head) + '\n…（中间较早内容过长已省略，以下保留最新部分）…\n' + text.slice(-tail)
  }
  return text
}

export const COMPACT_SYSTEM_PROMPT = `你是上下文压缩摘要生成器。任务是把助手此前的对话与工作进程整理成一份交接摘要，供原助手在上下文压缩后无缝继续当前任务。
只输出摘要正文，不要寒暄、不要回答用户问题、不要调用工具、不要编造未发生的事。
必须包含以下小节：
1. 用户目标与原始要求（含关键约束、格式、交付物）
2. 已完成事项与结论（保留关键数字、文件名与绝对路径、命令退出码/结果）
3. 关键错误、限制与已确认口径
4. 尚未完成事项与下一步（按执行顺序，尽量具体）
5. 重要文件、工具与素材清单
6. 用户偏好、身份/规则要点
要求：具体、可执行，保留人名/数字/路径/未决问题；删除寒暄与重复；总长控制在 1200 字以内。`

export async function summarizeTranscript({ profile, transcript, signal, maxTokens }) {
  let text = ''
  let usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }
  const messages = [
    { role: 'system', content: COMPACT_SYSTEM_PROMPT },
    { role: 'user', content: transcript },
  ]
  for await (const ev of streamChat({ profile, messages, signal, maxTokens, idleTimeoutMs: profile.idleTimeoutMs })) {
    if (ev.type === 'content-delta') text += ev.text || ''
    else if (ev.type === 'done' && ev.usage) usage = normalizeUsage(ev.usage)
  }
  return { text: text.trim(), usage }
}

/** 当前会话真正送给模型的消息：有压缩检查点时只取检查点之后的新消息，摘要单独注入系统快照。 */
export function contextMessagesOf(session, withThinking = false) {
  const raw = Array.isArray(session?.messages) ? session.messages : []
  const from = Number(session?.context?.compactedThrough) || 0
  const slice = from > 0 && from <= raw.length ? raw.slice(from) : raw
  const list = slice.length ? toOpenAIMessages({ ...session, messages: slice }, withThinking) : []
  // 压缩后仍可能保留最后一个完整消息组；过长的历史工具参数只留预览，避免旧调用原文撑爆上下文。
  if (from > 0) {
    for (const m of list) {
      if (!Array.isArray(m.tool_calls)) continue
      for (const tc of m.tool_calls) {
        const args = String(tc?.function?.arguments || '')
        if (args.length > 4000) tc.function.arguments = JSON.stringify({ _truncated: true, preview: args.slice(0, 240) })
      }
    }
  }
  const hasSummary = Boolean(String(session?.context?.summary || '').trim())
  if (!hasSummary) return list
  // 压缩后摘要已在系统提示里；若新消息不是从 user 开头（或为空），补一条 user 提示，保证各协议消息角色序列合法。
  if (list.length && list[0].role === 'user') return list
  return [
    { role: 'user', content: '（此前对话已自动压缩为系统提示中的【上下文压缩摘要】。请结合摘要与【工作进程记录】继续当前任务，不要重复已完成步骤。）' },
    ...list,
  ]
}

/**
 * 主会话与子会话共用的上下文压缩核心：同一阈值、切点、摘要长度与强制压缩预算。
 * messages 中前 keepHead 条为固定头（如子任务的 system+任务单）；beforeMessages 仅用于阈值估算。
 */
export async function compactMessageList({
  profile, messages = [], keepHead = 0, beforeMessages = null, system = '', tools = [],
  previousSummary = '', worklog = [], contextWindow = 0, percent, force = false, signal,
} = {}) {
  const pct = clampCompactPercent(percent)
  const cw = Number(contextWindow) || 0
  const list = Array.isArray(messages) ? messages : []
  const head = Math.max(0, Math.floor(Number(keepHead) || 0))
  const tail = list.slice(head)
  const beforeList = Array.isArray(beforeMessages) ? beforeMessages : tail
  const beforeTokens = estimateContextTokens({ system, messages: beforeList, tools })
  if (!force && !(cw > 0)) return { compacted: false, percent: pct, reason: 'no-context-window' }
  const effectiveWindow = cw > 0 ? cw : Math.max(32000, beforeTokens * 2)
  const thresholdTokens = Math.max(1, Math.ceil(effectiveWindow * pct / 100))
  if (!force && beforeTokens < thresholdTokens) return { compacted: false, beforeTokens, thresholdTokens, percent: pct }
  if (tail.length <= 1) return { compacted: false, beforeTokens, thresholdTokens, percent: pct, reason: 'no-messages-to-compact' }
  const forceBudget = Math.max(64, Math.floor(estimateContextTokens({ messages: tail }) * 0.3))
  const cut = chooseCompactionCut(tail, force ? { budgetTokens: forceBudget } : { contextWindow: effectiveWindow, keepPercent: 20 })
  if (cut <= 0) return { compacted: false, beforeTokens, thresholdTokens, percent: pct, reason: 'no-progress' }
  const prefix = tail.slice(0, cut)
  const maxChars = Math.max(1800, Math.min(120000, Math.floor(effectiveWindow * 0.45)))
  const transcript = buildSummaryTranscript({ messages: prefix, previousSummary, worklog, maxChars })
  const maxTokens = Math.max(512, Math.min(4096, Math.floor(effectiveWindow * 0.1)))
  const { text: summary, usage } = await summarizeTranscript({ profile, transcript, signal, maxTokens })
  if (!summary) throw new Error('模型未返回摘要内容')
  return {
    compacted: true,
    summary,
    cut,
    coveredMessages: prefix.length,
    keptMessages: tail.length - cut,
    beforeTokens,
    thresholdTokens,
    percent: pct,
    contextWindow: effectiveWindow,
    usage,
  }
}

/**
 * 检查主会话并在达到阈值时压缩上下文。摘要与检查点写入 session.context，并追加 worklog。
 * 返回 { compacted, beforeTokens, thresholdTokens, percent, summary, count, usage, ... }，未压缩时 compacted=false。
 */
export async function compactSessionIfNeeded({ session, profile, cfg, system = '', tools = [], modelMessages = [], signal, force = false } = {}) {
  const settings = cfg?.context || {}
  if (!force && settings.autoCompact === false) return { compacted: false, reason: 'disabled' }
  const percent = clampCompactPercent(settings.compactPercent)
  const raw = Array.isArray(session?.messages) ? session.messages : []
  const covered = Number(session?.context?.compactedThrough) || 0
  const safeCovered = covered >= 0 && covered <= raw.length ? covered : 0
  if (raw.length <= safeCovered) return { compacted: false, percent, reason: 'no-messages-to-compact' }
  const cr = await compactMessageList({
    profile,
    messages: raw.slice(safeCovered),
    beforeMessages: modelMessages.length ? modelMessages : raw.slice(safeCovered),
    system,
    tools,
    previousSummary: session?.context?.summary || '',
    worklog: session?.worklog || [],
    contextWindow: Number(profile?.contextWindow) || 0,
    percent,
    force,
    signal,
  })
  if (!cr.compacted) return cr
  const cut = safeCovered + cr.cut
  const count = (Number(session.context?.count) || 0) + 1
  const afterTokens = estimateContextTokens({
    system: system + '\n\n' + cr.summary,
    messages: contextMessagesOf({ ...session, context: { ...(session.context || {}), compactedThrough: cut } }),
    tools,
  })
  session.context = {
    summary: cr.summary,
    compactedThrough: cut,
    count,
    at: Date.now(),
    beforeTokens: cr.beforeTokens,
    afterTokens,
    thresholdPercent: cr.percent,
    contextWindow: cr.contextWindow,
    coveredMessages: cr.coveredMessages,
    keptMessages: cr.keptMessages,
  }
  appendWorklog(session, {
    kind: 'compact',
    status: 'done',
    text: `第 ${count} 次上下文压缩（阈值 ${cr.percent}%）：已总结 ${cr.coveredMessages} 条历史消息，保留最近 ${cr.keptMessages} 条新消息；摘要 ${cr.summary.length} 字，压缩前约 ${cr.beforeTokens} tokens，压缩后约 ${afterTokens} tokens。`,
  })
  return {
    compacted: true,
    percent: cr.percent,
    thresholdTokens: cr.thresholdTokens,
    beforeTokens: cr.beforeTokens,
    afterTokens,
    summary: cr.summary,
    count,
    coveredMessages: cr.coveredMessages,
    keptMessages: cr.keptMessages,
    compactedThrough: cut,
    usage: cr.usage,
  }
}

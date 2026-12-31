/**
 * 领域专家直接对话：用户在左侧面板「领域专家」入口选定某位一级大类专家或动态专项专家后，
 * 在普通会话界面直接与该领域专员多轮对话、发布任务（不经过主助手派单）。
 * 复用 runSubAgent 的完整工具/自适应加载/上下文压缩循环，仅切换为对话模式并携带会话历史。
 */
import { randomUUID } from 'node:crypto'
import { subProfileFor, permissionModeOf, knowledgeDirOf } from './config.mjs'
import { resolveDomain, createDynamicDomain } from './domains.mjs'
import { isExplicitPermanentDelete } from './tools.mjs'
import { runSubAgent } from './subagent.mjs'
import { saveSession } from './sessions.mjs'
import { ensureTurnTempDir, cleanTurnTempDir } from './cleanup.mjs'

/** 解析会话绑定的专家领域对象（内置大类优先命中，动态专项名稳定生成同一哈希 id）。 */
export function expertDomainOf(session) {
  const key = String(session?.expert?.key || session?.expert?.name || '').trim()
  if (!key) return null
  return resolveDomain(key) || createDynamicDomain(key)
}

/** 构建多轮对话历史：完整回放此前各轮（含运行时快照、思考、工具调用与工具结果），保证多轮请求严格前缀追加、复用会话缓存。 */
export function expertHistoryOf(session) {
  const msgs = Array.isArray(session?.messages) ? session.messages : []
  let lastUserIdx = -1
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.role === 'user') { lastUserIdx = i; break }
  }
  const out = []
  for (const m of msgs.slice(0, Math.max(0, lastUserIdx))) {
    if (!m?.role) continue
    if (m.role === 'user') {
      if (typeof m.runtimeContext === 'string' && m.runtimeContext.trim()) out.push({ role: 'user', content: m.runtimeContext })
      const raw = typeof m.content === 'string' ? m.content : ''
      const atts = Array.isArray(m.attachments) ? m.attachments : []
      const attNote = atts.length ? '\n（用户附件文件：' + atts.map((a) => a.path || a.name).filter(Boolean).join('、') + '）' : ''
      if ((raw + attNote).trim()) out.push({ role: 'user', content: raw + attNote })
    } else if (m.role === 'assistant') {
      const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
      const content = typeof m.content === 'string' ? m.content : ''
      if (!content.trim() && !hasTools) continue
      const am = { role: 'assistant', content }
      if (m.reasoning) am.reasoning = String(m.reasoning)
      if (Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length) am.reasoningBlocks = m.reasoningBlocks.map((b) => ({ text: String(b?.text || ''), signature: String(b?.signature || '') }))
      if (m.reasoningProtocol) am.reasoningProtocol = String(m.reasoningProtocol)
      if (m.reasoningSignature) am.reasoningSignature = String(m.reasoningSignature)
      if (hasTools) {
        am.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id || '',
          type: 'function',
          function: { name: tc.function?.name || tc.name || '', arguments: tc.function?.arguments ?? tc.arguments ?? '{}' },
          ...(tc.thoughtSignature ? { thoughtSignature: String(tc.thoughtSignature) } : {}),
        }))
      }
      out.push(am)
    } else if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.tool_call_id ?? m.id ?? '',
        ...(m.name ? { name: m.name } : {}),
        content: typeof m.content === 'string' ? m.content : String(m.content ?? ''),
      })
    }
  }
  return out
}

export async function* runExpertTurn({ session, workspaceDir, cfg, signal, requestPermission, requestComputerControl, log = () => {} }) {
  const domain = expertDomainOf(session)
  if (!domain) throw new Error('当前会话未绑定领域专家')
  const turnId = randomUUID().slice(0, 12)
  yield { event: 'turn', data: { turnId } }
  const msgs = session.messages || []
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
  const rawText = typeof lastUser?.content === 'string' ? lastUser.content : ''
  const atts = Array.isArray(lastUser?.attachments) ? lastUser.attachments : []
  const attNote = atts.length ? '\n（用户附件文件：' + atts.map((a) => a.path || a.name).filter(Boolean).join('、') + '）' : ''
  const userInput = rawText + attNote

  const tempDir = ensureTurnTempDir(workspaceDir, session.id, turnId)
  try {
    const pick = subProfileFor(cfg, domain.id)
    const permissionOptions = {
      full: permissionModeOf(cfg) === 'full',
      automation: false,
      requestPermission,
      requestComputer: requestComputerControl,
      tempDir,
      signal,
      secretEnvNames: Object.values(cfg?.llm?.providers || {}).map((p) => String(p?.apiKeyEnv || '').trim()).filter(Boolean),
      explicitPermanentDelete: isExplicitPermanentDelete(rawText, cfg.engineeringRules),
    }
    const iter = runSubAgent({
      domain, title: session.title || `${domain.name}专家对话`, task: userInput, callId: 'chat-' + turnId, sessionId: session.id,
      profile: pick.profile, inherited: pick.inherited, signal, workspaceDir, permissionOptions,
      log, engineeringRules: cfg.engineeringRules, userIdentity: cfg.userIdentity, assistantIdentity: cfg.assistantIdentity,
      knowledgeDir: knowledgeDirOf(cfg), contextCfg: cfg.context, approvedExecution: true,
      conversation: {
        history: expertHistoryOf(session), userInput, session, turnId,
        save: () => saveSession(session),
      },
    })[Symbol.asyncIterator]()
    for (let s = await iter.next(); ; s = await iter.next()) {
      if (s.done) break
      if (s.value?.event === 'sub-usage') {
        yield { event: 'usage', data: { stats: { ...s.value.data } } }
      } else if (s.value) {
        yield s.value
      }
    }
  } finally {
    try { cleanTurnTempDir(workspaceDir, session.id, turnId) } catch { /* 临时目录清理失败不阻断 */ }
  }
}

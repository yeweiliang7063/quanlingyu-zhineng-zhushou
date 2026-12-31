/**
 * 模型流式客户端，支持四种协议：
 * - openai：OpenAI Chat Completions（本地 llama.cpp、兼容网关）
 * - openai-responses：OpenAI Responses（/responses）
 * - anthropic：Anthropic Messages（火山方舟 /api/plan、DeepSeek 官方 /anthropic 等）
 * - gemini：Gemini API（:streamGenerateContent SSE）
 * 产出事件：content-delta / reasoning-delta / reasoning-signature / tool-call-delta / done。
 */
import { randomUUID } from 'node:crypto'
import { estimateTextTokens, estimateMessageTokens } from './tokens.mjs'

export function endpointOf(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (base.endsWith('/chat/completions')) return base
  return base + '/chat/completions'
}

export function responsesEndpointOf(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (base.endsWith('/responses')) return base
  if (base.endsWith('/chat/completions')) return base.slice(0, -'/chat/completions'.length) + '/responses'
  return base + '/responses'
}

export function anthropicEndpointOf(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (base.endsWith('/messages')) return base
  return base.replace(/\/v1$/, '') + '/v1/messages'
}

export function geminiEndpointOf(baseUrl, model, stream = true) {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '')
  const qIdx = raw.indexOf('?')
  const base = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/:(?:stream)?generateContent$/i, '')
  const query = qIdx >= 0 ? raw.slice(qIdx + 1).split('&').filter((p) => p && !/^alt=/i.test(p)) : []
  let root = base
  let modelId = String(model || '').replace(/^models\//, '')
  const full = /^(.*\/models)\/([^/]+)$/.exec(root)
  if (full) {
    if (!modelId) modelId = decodeURIComponent(full[2])
    root = full[1]
  } else if (!/\/models$/.test(root)) {
    root += '/models'
  }
  const suffix = stream ? ':streamGenerateContent' : ':generateContent'
  const url = root + '/' + encodeURIComponent(modelId) + suffix
  return url + '?' + [...query, 'alt=sse'].join('&')
}

export function modelsListUrl(baseUrl, protocol) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('接口地址 baseUrl 必须是以 http:// 或 https:// 开头的地址')
  if (protocol === 'anthropic') return anthropicEndpointOf(baseUrl).replace(/\/messages$/, '/models')
  if (protocol === 'gemini') return base.endsWith('/models') ? base : base + '/models'
  if (base.endsWith('/models')) return base
  const root = base.replace(/\/(chat\/completions|responses)$/, '')
  return root + '/models'
}

export const THINKING_BUDGETS = { low: 2048, medium: 8192, high: 16384, xhigh: 16384, max: 16384 }

const DEFAULT_IDLE_TIMEOUT_MS = 120000

const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function imagesOf(m) {
  return Array.isArray(m && m.images)
    ? m.images.filter((u) => {
      if (typeof u !== 'string' || !u.startsWith('data:image/')) return false
      const mime = (parseDataUrl(u)?.mime || '')
      return RASTER_IMAGE_MIMES.has(mime)
    })
    : []
}

function filesOf(m) {
  return Array.isArray(m && m.files)
    ? m.files.filter((f) => f && typeof f.dataUrl === 'string' && String(f.mime || '').toLowerCase() === 'application/pdf' && f.dataUrl.startsWith('data:application/pdf;'))
    : []
}

function needsMaxCompletionTokens(profile) {
  const model = String(profile?.model || '')
  if (/^(o[1-9](?:-|$)|gpt-5)/i.test(model)) return true
  return isOfficialOpenAI(profile) && /^gpt-(4\.[1-9]|5)/i.test(model)
}

function parseDataUrl(url) {
  const s = String(url || '')
  if (!s.startsWith('data:')) return null
  const comma = s.indexOf(',')
  if (comma < 0) return null
  const head = s.slice(5, comma).split(';')
  if (!head.slice(1).includes('base64')) return null
  return { mime: String(head[0] || 'application/octet-stream').toLowerCase(), data: s.slice(comma + 1) }
}

function parseImageDataUrl(url) {
  const p = parseDataUrl(url)
  return p && RASTER_IMAGE_MIMES.has(p.mime) && p.data ? p : null
}

/** 估算请求输入占用 tokens，口径与上下文压缩共用 runtime/tokens.mjs（图片按张计，PDF 按 dataURL/4）。 */
export function estimateInputTokens(messages, systemParts, tools) {
  let n = 0
  for (const m of Array.isArray(messages) ? messages : []) n += estimateMessageTokens(m)
  for (const s of Array.isArray(systemParts) ? systemParts : []) n += estimateTextTokens(s || '')
  if (Array.isArray(tools) ? tools.length : tools) n += estimateTextTokens(JSON.stringify(tools))
  return n
}

function resolveOutputCap(profile, requestedMax, messages, systemParts, tools) {
  const explicit = Number(requestedMax)
  const desired = Number.isFinite(explicit) && explicit > 0 ? explicit : Number(profile.maxTokens) || 0
  const cw = Number(profile.contextWindow)
  if (!(cw > 0)) return desired
  const est = estimateInputTokens(messages, systemParts, tools)
  const margin = Math.max(2048, Math.ceil(est * 0.15))
  const room = cw - est - margin
  if (desired <= 0) return Math.max(1024, room)
  return Math.max(1024, Math.min(desired, room))
}

function wireValue(v) {
  if (typeof v === 'string') return v.trim()
  if (v && typeof v === 'object') {
    for (const k of ['value', 'wire', 'api', 'mapped']) if (typeof v[k] === 'string' && v[k].trim()) return v[k].trim()
  }
  return ''
}

function wireForEffort(profile) {
  const map = profile.reasoningMap && typeof profile.reasoningMap === 'object' ? profile.reasoningMap : null
  const eff = profile.reasoningEffort || 'off'
  if (map) {
    const v = wireValue(map[eff])
    return v || ''
  }
  if (eff === 'off' || !eff) return ''
  return eff
}

function validTemperature(temperature) {
  const t = Number(temperature)
  return Number.isFinite(t) && t >= 0 && t <= 2 ? t : null
}

/** 空闲看门狗：超过 ms 没收到任何字节就中止上游连接（不误判为用户主动停止）。 */
function createIdleWatchdog(userSignal, ms) {
  const controller = new AbortController()
  let timer = null
  let timedOut = false
  const onUserAbort = () => controller.abort(userSignal.reason || new Error('已停止'))
  if (userSignal) {
    if (userSignal.aborted) onUserAbort()
    else userSignal.addEventListener('abort', onUserAbort, { once: true })
  }
  const touch = () => {
    if (timer) clearTimeout(timer)
    if (controller.signal.aborted) return
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('stream idle timeout'))
    }, ms)
    if (timer.unref) timer.unref()
  }
  touch()
  return {
    signal: controller.signal,
    touch,
    timedOut: () => timedOut,
    clear() {
      if (timer) clearTimeout(timer)
      timer = null
      if (userSignal) userSignal.removeEventListener('abort', onUserAbort)
    },
  }
}

async function postStream(baseUrl, url, headers, body, signal) {
  let res
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`连不上模型接口（${baseUrl}）：${error?.message || error}`)
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    const hint = res.status === 400 ? '（请检查：推理档位是否被该模型支持；temperature 是否在 0~2 且未与推理参数同时设置；最大输出 token 是否超过接口上限；模型名与协议是否匹配）' : ''
    throw new Error(`模型接口返回 ${res.status}：${text.slice(0, 400)}${hint}`)
  }
  return res
}

/** 按 SSE 帧聚合多行 data；兼容逐行 JSON 网关与 EOF 前无空行的尾帧。 */
export async function* ssePayloads(res, dog) {
  const decoder = new TextDecoder()
  let buf = ''
  let dataLines = []
  const isJson = (s) => {
    try { JSON.parse(s); return true } catch { return false }
  }
  const flush = function* () {
    if (!dataLines.length) return
    const lines = dataLines
    dataLines = []
    const joined = lines.join('\n')
    if (!joined.trim()) return
    if (lines.length === 1) { yield joined; return }
    if (joined === '[DONE]' || isJson(joined)) { yield joined; return }
    for (const line of lines) if (line.trim() && (line === '[DONE]' || isJson(line))) yield line
  }
  const consume = function* (rawLine) {
    const line = rawLine.replace(/\r$/, '')
    if (!line) { yield* flush(); return }
    if (line.startsWith(':')) return
    const m = /^data:\s?(.*)$/.exec(line)
    if (!m) return
    // 逐行 JSON 网关没有空行分隔：上一行已是完整 payload 时先吐出，保持流式。
    if (dataLines.length) {
      const joined = dataLines.join('\n')
      if (joined === '[DONE]' || isJson(joined)) {
        yield joined
        dataLines = []
      }
    }
    dataLines.push(m[1])
  }
  for await (const chunk of res.body) {
    dog.touch()
    buf += decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      yield* consume(line)
    }
  }
  buf += decoder.decode()
  for (const line of buf.split('\n')) yield* consume(line)
  yield* flush()
}

async function* runStream(profile, idleMs, fn) {
  const dog = createIdleWatchdog(profile.signal, idleMs)
  try {
    yield* fn(dog)
  } catch (error) {
    if (dog.timedOut()) throw new Error(`模型接口超过 ${Math.round(idleMs / 1000)} 秒未返回响应或新数据，已中止本轮（可重试）`)
    throw error
  } finally {
    dog.clear()
  }
}

/** 兼容各协议/网关的缓存命中 token 字段，供用量统计与界面缓存命中率使用。 */
export function cacheReadTokensOf(u) {
  if (!u || typeof u !== 'object') return 0
  const candidates = [
    u.cache_read_input_tokens,
    u.cache_read_tokens,
    u.cacheReadInputTokens,
    u.cached_tokens,
    u.prompt_cache_hit_tokens,
    u.cachedContentTokenCount,
    u.prompt_tokens_details?.cached_tokens,
    u.prompt_tokens_details?.cache_hit_tokens,
    u.input_tokens_details?.cached_tokens,
  ]
  for (const v of candidates) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

/** Anthropic 等协议把缓存创建单独计量；OpenAI/Gemini 的 prompt 总量里已含缓存。 */
export function cacheCreationTokensOf(u) {
  if (!u || typeof u !== 'object') return 0
  const candidates = [
    u.cache_creation_input_tokens,
    u.cache_creation_tokens,
    u.cacheCreationInputTokens,
    u.cache_creation?.ephemeral_5m_input_tokens,
    u.cache_creation?.ephemeral_1h_input_tokens,
  ]
  for (const v of candidates) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

/** 统一用量口径：input 为总输入 prompt tokens（含缓存读取/创建），cacheRead 是 input 的子集。 */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }
  const cacheRead = cacheReadTokensOf(u)
  const cacheCreation = cacheCreationTokensOf(u)
  const rawInput = Number(u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? 0) || 0
  const anthropicMetered = u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null
    || u.cacheReadInputTokens != null || u.cacheCreationInputTokens != null
  return {
    input: anthropicMetered ? rawInput + cacheRead + cacheCreation : rawInput,
    output: Number(u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? 0) || 0,
    cacheRead,
    cacheCreation,
  }
}

function isOfficialOpenAI(profile) {
  try { return new URL(profile.baseUrl).hostname === 'api.openai.com' } catch { return false }
}

export async function* streamChat({ profile, messages, tools, signal, maxTokens, temperature, systemParts, idleTimeoutMs, cacheKey }) {
  const envIdle = Number(process.env.TY_MODEL_IDLE_TIMEOUT_MS)
  const idleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
    ? idleTimeoutMs
    : (Number.isFinite(envIdle) && envIdle > 0 ? envIdle : DEFAULT_IDLE_TIMEOUT_MS)
  const ctx = { profile: { ...profile, signal }, messages, tools, signal, maxTokens, temperature, systemParts, idleMs, cacheKey }
  if (profile.protocol === 'anthropic') yield* runStream(ctx.profile, idleMs, (dog) => streamAnthropic({ ...ctx, dog }))
  else if (profile.protocol === 'openai-responses') yield* runStream(ctx.profile, idleMs, (dog) => streamResponses({ ...ctx, dog }))
  else if (profile.protocol === 'gemini') yield* runStream(ctx.profile, idleMs, (dog) => streamGemini({ ...ctx, dog }))
  else yield* runStream(ctx.profile, idleMs, (dog) => streamOpenAI({ ...ctx, dog }))
}

/* ───────── OpenAI Chat Completions ───────── */

export function buildOpenAIBody({ profile, messages, tools, maxTokens, temperature, cacheKey }) {
  const wireMessages = []
  const src = Array.isArray(messages) ? messages : []
  for (let i = 0; i < src.length; i += 1) {
    const m = src[i]
    if (!m || !m.role) continue
    const imgs = imagesOf(m)
    const files = filesOf(m)
    if (m.role === 'user' && (imgs.length || files.length)) {
      const parts = []
      if (String(m.content || '').trim()) parts.push({ type: 'text', text: String(m.content) })
      for (const url of imgs) parts.push({ type: 'image_url', image_url: { url } })
      for (const f of files) parts.push({ type: 'file', file: { filename: f.name || 'file', file_data: f.dataUrl } })
      wireMessages.push({ role: 'user', content: parts })
      continue
    }
    if (m.role === 'tool') {
      const collected = []
      while (i < src.length && src[i] && src[i].role === 'tool') {
        const t = src[i]
        const clean = { role: 'tool', tool_call_id: t.tool_call_id, content: String(t.content ?? '') }
        if (t.name) clean.name = t.name
        wireMessages.push(clean)
        for (const url of imagesOf(t)) collected.push(url)
        i += 1
      }
      i -= 1
      if (collected.length) {
        wireMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: '（上一步工具返回的画面截图）' },
            ...collected.map((url) => ({ type: 'image_url', image_url: { url } })),
          ],
        })
      }
      continue
    }
    wireMessages.push(m)
  }
  const body = { model: profile.model, messages: wireMessages, stream: true, stream_options: { include_usage: true } }
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  const cap = resolveOutputCap(profile, maxTokens, messages, null, tools)
  if (cap > 0) {
    if (needsMaxCompletionTokens(profile)) body.max_completion_tokens = cap
    else body.max_tokens = cap
  }
  const wire = wireForEffort(profile)
  const t = validTemperature(temperature)
  if (t !== null && !wire) body.temperature = t
  if (wire) body.reasoning_effort = wire
  if (cacheKey && isOfficialOpenAI(profile)) body.prompt_cache_key = String(cacheKey)
  return body
}

async function* streamOpenAI({ profile, messages, tools, maxTokens, temperature, idleMs, dog, cacheKey }) {
  const body = buildOpenAIBody({ profile, messages, tools, maxTokens, temperature, cacheKey })
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
  if (profile.apiKey) headers.authorization = 'Bearer ' + profile.apiKey

  const res = await postStream(profile.baseUrl, endpointOf(profile.baseUrl), headers, body, dog.signal)
  const reasoningIncluded = res.headers.get('x-reasoning-included') === 'true'
  let finishReason = null
  let usage = null
  let outChars = 0
  let sawDone = false
  let sawOutput = false
  let sawReasoning = false
  for await (const data of ssePayloads(res, dog)) {
    if (data === '[DONE]') { sawDone = true; break }
    let json
    try { json = JSON.parse(data) } catch { continue }
    if (json.usage) usage = json.usage
    const choice = Array.isArray(json.choices) ? json.choices[0] : null
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta || {}
    if (delta.reasoning_content) { sawReasoning = true; outChars += String(delta.reasoning_content).length; yield { type: 'reasoning-delta', text: String(delta.reasoning_content) } }
    if (typeof delta.content === 'string' && delta.content) { sawOutput = true; outChars += delta.content.length; yield { type: 'content-delta', text: delta.content } }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const fn = tc.function || {}
        if (tc.id || fn.name || fn.arguments) sawOutput = true
        yield {
          type: 'tool-call-delta',
          index: Number.isInteger(tc.index) ? tc.index : 0,
          id: tc.id || '',
          name: fn.name || '',
          args: fn.arguments || '',
        }
      }
    }
  }
  if (!sawDone && !finishReason) throw new Error('模型流提前结束：未收到 [DONE] 或 finish_reason')
  if (reasoningIncluded && usage && usage.completion_tokens_details == null) usage.completion_tokens_details = { reasoning_tokens: 0 }
  if (!usage) {
    usage = {
      input_tokens: Math.max(1, Math.ceil(JSON.stringify(body).length / 4)),
      output_tokens: Math.max(1, Math.ceil(outChars / 2)),
      estimated: true,
    }
  }
  const reasoningTokens = Number(usage?.completion_tokens_details?.reasoning_tokens || usage?.output_tokens_details?.reasoning_tokens || 0)
  if (!sawOutput && !sawReasoning && !(reasoningTokens > 0)) throw new Error('模型返回空响应：未收到正文、推理内容或工具调用')
  yield { type: 'done', finishReason, usage }
}

/* ───────── OpenAI Responses ───────── */

export function buildResponsesBody({ profile, messages, tools, maxTokens, temperature, systemParts, cacheKey }) {
  const sys = []
  const input = []
  const pendingToolImages = []
  const flushToolImages = () => {
    if (!pendingToolImages.length) return
    input.push({
      role: 'user',
      content: [
        { type: 'input_text', text: '（上一步工具返回的画面截图）' },
        ...pendingToolImages.splice(0).map((url) => ({ type: 'input_image', image_url: url })),
      ],
    })
  }
  for (const m of messages || []) {
    if (!m || !m.role) continue
    if (m.role !== 'tool') flushToolImages()
    if (m.role === 'system') { if (!systemParts?.length) sys.push(String(m.content || '')); continue }
    if (m.role === 'user') {
      const text = String(m.content || '')
      const imgs = imagesOf(m)
      const files = filesOf(m)
      if (imgs.length || files.length) {
        const content = []
        if (text.trim()) content.push({ type: 'input_text', text })
        for (const url of imgs) content.push({ type: 'input_image', image_url: url })
        for (const f of files) content.push({ type: 'input_file', filename: f.name || 'file', file_data: f.dataUrl })
        input.push({ role: 'user', content })
      } else {
        input.push({ role: 'user', content: text })
      }
      continue
    }
    if (m.role === 'assistant') {
      const sameReasoningProtocol = !m.reasoningProtocol || m.reasoningProtocol === 'openai-responses'
      const blocks = !sameReasoningProtocol ? [] : (Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length
        ? m.reasoningBlocks
        : (m.reasoningSignature ? [{ text: m.reasoning || '', signature: m.reasoningSignature }] : []))
      for (const rb of blocks) {
        const sig = String(rb?.signature || '').trim()
        if (!sig) continue
        let parsed = null
        try { parsed = JSON.parse(sig) } catch { /* 非 Responses 推理签名，忽略 */ }
        if (!parsed || typeof parsed !== 'object' || !(parsed.encrypted_content || parsed.id)) continue
        const item = { type: 'reasoning' }
        if (parsed.id) item.id = parsed.id
        if (String(rb.text || '').trim()) item.summary = [{ type: 'summary_text', text: String(rb.text) }]
        if (parsed.encrypted_content) item.encrypted_content = parsed.encrypted_content
        input.push(item)
      }
      const text = String(m.content || '')
      if (text.trim()) input.push({ role: 'assistant', content: text })
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        input.push({ type: 'function_call', call_id: tc.id, name: tc.function?.name || '', arguments: tc.function?.arguments || '{}' })
      }
      continue
    }
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: String(m.content ?? '') })
      pendingToolImages.push(...imagesOf(m))
    }
  }
  flushToolImages()
  const body = { model: profile.model, input, stream: true }
  if (systemParts?.length) body.instructions = systemParts.filter(Boolean).join('\n\n')
  else if (sys.length) body.instructions = sys.join('\n\n')
  const cap = resolveOutputCap(profile, maxTokens, messages, systemParts, tools)
  if (cap > 0) body.max_output_tokens = cap
  const t = validTemperature(temperature)
  const wire = wireForEffort(profile)
  if (t !== null && !wire) body.temperature = t
  if (wire) body.reasoning = { effort: wire }
  const hasReasoningHistory = (messages || []).some((m) => m && m.role === 'assistant' && (m.reasoningSignature || (Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length)))
  if ((wire || hasReasoningHistory) && isOfficialOpenAI(profile)) body.include = ['reasoning.encrypted_content']
  if (cacheKey && isOfficialOpenAI(profile)) body.prompt_cache_key = String(cacheKey)
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', name: t.function?.name || t.name || '', description: t.function?.description || t.description || '', parameters: t.function?.parameters || t.input_schema || { type: 'object', properties: {} } }))
    body.tool_choice = 'auto'
  }
  return body
}

async function* streamResponses({ profile, messages, tools, maxTokens, temperature, systemParts, dog, cacheKey }) {
  const body = buildResponsesBody({ profile, messages, tools, maxTokens, temperature, systemParts, cacheKey })
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
  if (profile.apiKey) headers.authorization = 'Bearer ' + profile.apiKey
  const res = await postStream(profile.baseUrl, responsesEndpointOf(profile.baseUrl), headers, body, dog.signal)

  let finishReason = null
  let usage = null
  let sawTool = false
  let sawOutput = false
  let sawReasoning = false
  let completed = false
  let sawDone = false
  const itemIndex = new Map()
  const emittedArgs = new Set()
  const reasoningItems = new Map()
  const emittedReasoning = new Map()
  let nextToolIndex = 0
  const indexOfItem = (ev) => {
    if (Number.isInteger(ev.output_index)) return ev.output_index
    const keys = [ev.item_id, ev.call_id, ev.item?.call_id, ev.item?.id].filter(Boolean)
    for (const k of keys) if (itemIndex.has(k)) return itemIndex.get(k)
    return null
  }
  for await (const data of ssePayloads(res, dog)) {
    if (data === '[DONE]') { sawDone = true; break }
    let ev
    try { ev = JSON.parse(data) } catch { continue }
    switch (ev.type) {
      case 'response.output_text.delta':
        if (ev.delta) { sawOutput = true; yield { type: 'content-delta', text: String(ev.delta) } }
        break
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (ev.delta) { sawReasoning = true; yield { type: 'reasoning-delta', text: String(ev.delta) } }
        break
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const item = ev.item || {}
        if (item.type === 'reasoning') {
          sawReasoning = true
          const rid = String(item.id || '')
          const key = rid || `idx:${Number.isInteger(ev.output_index) ? ev.output_index : ''}`
          const prev = reasoningItems.get(key) || { id: '', encrypted_content: '' }
          const merged = {
            id: rid || prev.id || '',
            encrypted_content: String(item.encrypted_content || prev.encrypted_content || ''),
          }
          reasoningItems.set(key, merged)
          const sig = JSON.stringify(merged)
          if ((merged.id || merged.encrypted_content) && ev.type === 'response.output_item.done' && emittedReasoning.get(key) !== sig) {
            emittedReasoning.set(key, sig)
            yield { type: 'reasoning-signature', signature: sig }
          }
        } else if (item.type === 'function_call') {
          let idx = Number.isInteger(ev.output_index) ? ev.output_index : indexOfItem(ev)
          if (!Number.isInteger(idx)) idx = nextToolIndex++
          const keys = [ev.item_id, item.call_id, item.id].filter(Boolean)
          for (const k of keys) itemIndex.set(k, idx)
          if (ev.type === 'response.output_item.added') {
            sawTool = true
            sawOutput = true
            yield { type: 'tool-call-delta', index: idx, id: item.call_id || item.id || '', name: item.name || '', args: '' }
          } else if (item.arguments && !emittedArgs.has(idx)) {
            emittedArgs.add(idx)
            yield { type: 'tool-call-delta', index: idx, args: String(item.arguments) }
          }
        }
        break
      }
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        if (!ev.delta) break
        let idx = Number.isInteger(ev.output_index) ? ev.output_index : indexOfItem(ev)
        if (!Number.isInteger(idx)) idx = nextToolIndex++
        for (const k of [ev.item_id, ev.call_id].filter(Boolean)) itemIndex.set(k, idx)
        emittedArgs.add(idx)
        sawTool = true
        sawOutput = true
        yield { type: 'tool-call-delta', index: idx, args: String(ev.delta) }
        break
      }
      case 'response.completed':
      case 'response.done': {
        completed = true
        const r = ev.response || {}
        usage = r.usage || usage
        const reason = r.status === 'incomplete' || r.incomplete_details ? (r.incomplete_details?.reason || 'incomplete') : ''
        if (reason && reason !== 'max_output_tokens') {
          const err = new Error(`模型响应未完成（${reason}），已终止本轮`)
          err.retryable = false
          throw err
        }
        finishReason = reason === 'max_output_tokens' ? 'length' : (sawTool ? 'tool_calls' : 'stop')
        break
      }
      case 'response.incomplete': {
        completed = true
        const r = ev.response || {}
        usage = r.usage || usage
        const reason = r.incomplete_details?.reason || 'incomplete'
        if (reason !== 'max_output_tokens') {
          const err = new Error(`模型响应未完成（${reason}），已终止本轮`)
          err.retryable = false
          throw err
        }
        finishReason = 'length'
        break
      }
      case 'response.failed':
        throw new Error('模型接口返回错误：' + (ev.response?.error?.message || 'response.failed'))
      default:
        break
    }
  }
  for (const [key, item] of reasoningItems) {
    if (!item.id && !item.encrypted_content) continue
    const sig = JSON.stringify(item)
    if (emittedReasoning.get(key) === sig) continue
    emittedReasoning.set(key, sig)
    yield { type: 'reasoning-signature', signature: sig }
  }
  if (!completed && !sawDone) throw new Error('模型流提前结束：未收到 response.completed 或 [DONE]')
  if (!sawOutput && !sawTool && !sawReasoning) throw new Error('模型返回空响应：未收到正文、推理内容或工具调用')
  yield { type: 'done', finishReason: finishReason || 'stop', usage }
}

/* ───────── Anthropic Messages ───────── */

export function buildAnthropicBody({ profile, messages, tools, maxTokens, systemParts: fixedAndSnapshot }) {
  const cacheControl = { type: 'ephemeral' }
  const systemTexts = []
  const out = []
  const toolUseIds = new Set()
  let lastWasToolResult = false

  for (const m of messages) {
    if (!m || !m.role) continue
    if (m.role === 'system') {
      const text = String(m.content ?? '')
      if (text.trim()) systemTexts.push(text)
      continue
    }
    if (m.role === 'user') {
      const text = String(m.content ?? '')
      const blocks = []
      for (const url of imagesOf(m)) {
        const img = parseImageDataUrl(url)
        if (img) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } })
      }
      for (const f of filesOf(m)) {
        const p = parseDataUrl(f.dataUrl)
        if (!p) continue
        const mime = p.mime
        if (mime.startsWith('image/')) {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: mime, data: p.data } })
        } else if (mime === 'application/pdf') {
          blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.data } })
        } else if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/yaml') {
          blocks.push({ type: 'document', source: { type: 'text', media_type: 'text/plain', data: Buffer.from(p.data, 'base64').toString('utf8') } })
        }
      }
      if (text.trim()) blocks.push({ type: 'text', text })
      if (!blocks.length) continue
      const prev = out[out.length - 1]
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(...blocks)
        lastWasToolResult = false
        continue
      }
      out.push({ role: 'user', content: blocks })
      lastWasToolResult = false
      continue
    }
    if (m.role === 'assistant') {
      const blocks = []
      const sameReasoningProtocol = !m.reasoningProtocol || m.reasoningProtocol === 'anthropic'
      const reasoningBlocks = !sameReasoningProtocol ? [] : (Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length
        ? m.reasoningBlocks.filter((b) => b && b.signature)
        : (m.reasoning && m.reasoningSignature ? [{ text: m.reasoning, signature: m.reasoningSignature }] : []))
      for (const rb of reasoningBlocks) blocks.push({ type: 'thinking', thinking: String(rb.text || ''), signature: String(rb.signature) })
      const pushText = (value) => {
        const text = String(value ?? '')
        if (!text.trim()) return
        const prev = blocks[blocks.length - 1]
        if (prev && prev.type === 'text') prev.text += '\n' + text
        else blocks.push({ type: 'text', text })
      }
      pushText(m.content)
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        let input = {}
        try {
          const parsed = JSON.parse(tc.function?.arguments || '{}')
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed
        } catch { /* 非法参数按空对象回传 */ }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name || '', input })
        if (tc.id) toolUseIds.add(tc.id)
      }
      if (blocks.length) {
        const prev = out[out.length - 1]
        if (prev && prev.role === 'assistant' && Array.isArray(prev.content)) prev.content.push(...blocks)
        else out.push({ role: 'assistant', content: blocks })
        lastWasToolResult = false
      }
      continue
    }
    if (m.role === 'tool') {
      const text = String(m.content ?? '')
      if (!toolUseIds.has(m.tool_call_id)) {
        const orphan = { type: 'text', text: `（该工具结果对应请求已不在上下文中）\n${text}` }
        const prev = out[out.length - 1]
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) prev.content.push(orphan)
        else out.push({ role: 'user', content: [orphan] })
        lastWasToolResult = false
        continue
      }
      const imgs = imagesOf(m).map(parseImageDataUrl).filter(Boolean)
      let content = text
      if (imgs.length) {
        content = [
          { type: 'text', text: text || '（工具返回画面）' },
          ...imgs.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } })),
        ]
      }
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content }
      const last = out[out.length - 1]
      if (last && last.role === 'user') last.content.push(block)
      else out.push({ role: 'user', content: [block] })
      lastWasToolResult = true
    }
  }

  // 兜底规整：合并相邻同角色消息，并确保 tool_result 块排在 user 消息最前面。
  const normalized = []
  for (const msg of out) {
    if (!msg || !Array.isArray(msg.content) || !msg.content.length) continue
    const last = normalized[normalized.length - 1]
    if (last && last.role === msg.role) last.content.push(...msg.content)
    else normalized.push({ role: msg.role, content: msg.content.slice() })
  }
  for (const msg of normalized) {
    if (msg.role !== 'user') continue
    msg.content = [...msg.content.filter((b) => b && b.type === 'tool_result'), ...msg.content.filter((b) => !b || b.type !== 'tool_result')]
  }
  out.length = 0
  out.push(...normalized.filter((m) => m.content.length))

  if (out.length) {
    const last = out[out.length - 1]
    if (last.role === 'user' && Array.isArray(last.content) && last.content.length) {
      last.content[last.content.length - 1].cache_control = cacheControl
    }
  }

  const anthropicTools = (Array.isArray(tools) ? tools : []).map((t, i, arr) => ({
    name: t.function?.name || t.name || '',
    description: t.function?.description || t.description || '',
    input_schema: t.function?.parameters || t.input_schema || { type: 'object', properties: {} },
    ...(i === arr.length - 1 ? { cache_control: cacheControl } : {}),
  }))

  const eff = profile.reasoningEffort || 'off'
  let thinking = null
  let outputConfig = null
  if (profile.reasoningMap && typeof profile.reasoningMap === 'object') {
    if (eff !== 'off') {
      const wire = wireValue(profile.reasoningMap[eff]) || eff
      if (String(profile.baseUrl || '').includes('deepseek.com')) {
        thinking = { type: 'enabled' }
        outputConfig = { effort: wire }
      } else {
        const budget = /^\d+$/.test(wire)
          ? Number(wire)
          : (THINKING_BUDGETS[wire] || THINKING_BUDGETS[eff] || 8192)
        thinking = { type: 'enabled', budget_tokens: budget }
      }
    } else {
      thinking = { type: 'disabled' }
    }
  } else if (THINKING_BUDGETS[eff]) {
    thinking = { type: 'enabled', budget_tokens: THINKING_BUDGETS[eff] }
  }

  let bodyMax = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : (profile.maxTokens || 64000)
  if (thinking && thinking.budget_tokens && bodyMax < thinking.budget_tokens + 1024) bodyMax = thinking.budget_tokens + 1024
  bodyMax = resolveOutputCap(profile, bodyMax, messages, fixedAndSnapshot, tools)
  if (thinking && thinking.budget_tokens && thinking.budget_tokens > bodyMax - 1024) {
    thinking.budget_tokens = Math.max(1024, bodyMax - 1024)
    bodyMax = Math.max(bodyMax, thinking.budget_tokens + 1024)
  }

  const body = {
    model: profile.model,
    max_tokens: bodyMax,
    stream: true,
    messages: out,
  }
  const fixedPair = Array.isArray(fixedAndSnapshot) ? fixedAndSnapshot.filter((s) => typeof s === 'string' && s.trim()) : []
  if (fixedPair.length >= 2) {
    body.system = [
      { type: 'text', text: fixedPair[0], cache_control: cacheControl },
      { type: 'text', text: fixedPair.slice(1).join('\n\n') },
    ]
  } else if (systemTexts.length) {
    body.system = [{ type: 'text', text: systemTexts.join('\n\n'), cache_control: cacheControl }]
  }
  if (anthropicTools.length) body.tools = anthropicTools
  if (thinking) body.thinking = thinking
  if (outputConfig) body.output_config = outputConfig
  return body
}

const STOP_MAP = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', pause_turn: 'stop' }

async function* streamAnthropic({ profile, messages, tools, maxTokens, systemParts, dog }) {
  const body = buildAnthropicBody({ profile, messages, tools, maxTokens, systemParts })
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': '2023-06-01',
  }
  if (profile.apiKey) headers['x-api-key'] = profile.apiKey
  if (body.thinking && body.thinking.budget_tokens) headers['anthropic-beta'] = 'interleaved-thinking-2025-05-14'

  const res = await postStream(profile.baseUrl, anthropicEndpointOf(profile.baseUrl), headers, body, dog.signal)
  let finishReason = null
  let usage = null
  let done = false
  let sawOutput = false
  let sawReasoning = false
  const blocks = new Map()
  const toolInitial = new Map()

  for await (const data of ssePayloads(res, dog)) {
    if (!data) continue
    if (data === '[DONE]') { done = true; break }
    let ev
    try { ev = JSON.parse(data) } catch { continue }
    switch (ev.type) {
      case 'message_start':
        usage = {
          input_tokens: ev.message?.usage?.input_tokens || 0,
          output_tokens: 0,
          cache_read_input_tokens: ev.message?.usage?.cache_read_input_tokens || 0,
          cache_creation_input_tokens: ev.message?.usage?.cache_creation_input_tokens || 0,
        }
        break
      case 'content_block_start': {
        const cb = ev.content_block || {}
        blocks.set(ev.index, cb.type)
        if (cb.type === 'text' && cb.text) { sawOutput = true; yield { type: 'content-delta', text: cb.text } }
        else if (cb.type === 'thinking') {
          sawReasoning = true
          if (cb.thinking) yield { type: 'reasoning-delta', text: cb.thinking }
          if (cb.signature) yield { type: 'reasoning-signature', signature: cb.signature }
        } else if (cb.type === 'tool_use') {
          sawOutput = true
          yield { type: 'tool-call-delta', index: ev.index, id: cb.id || '', name: cb.name || '', args: '' }
          const initial = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length ? JSON.stringify(cb.input) : ''
          toolInitial.set(ev.index, { initial, hasDelta: false })
        }
        break
      }
      case 'content_block_delta': {
        const d = ev.delta || {}
        if (d.type === 'text_delta' && d.text) { sawOutput = true; yield { type: 'content-delta', text: d.text } }
        else if (d.type === 'thinking_delta' && d.thinking) { sawReasoning = true; yield { type: 'reasoning-delta', text: d.thinking } }
        else if (d.type === 'signature_delta' && d.signature) { sawReasoning = true; yield { type: 'reasoning-signature', signature: d.signature } }
        else if (d.type === 'input_json_delta' && d.partial_json) {
          const ent = toolInitial.get(ev.index)
          if (ent) ent.hasDelta = true
          yield { type: 'tool-call-delta', index: ev.index, args: d.partial_json }
        }
        break
      }
      case 'message_delta':
        if (ev.delta?.stop_reason) finishReason = STOP_MAP[ev.delta.stop_reason] || ev.delta.stop_reason
        if (ev.usage) {
          usage = usage || { input_tokens: 0, output_tokens: 0 }
          if (ev.usage.output_tokens != null) usage.output_tokens = ev.usage.output_tokens
          if (ev.usage.input_tokens != null && !usage.input_tokens) usage.input_tokens = ev.usage.input_tokens
          if (ev.usage.cache_read_input_tokens != null) usage.cache_read_input_tokens = ev.usage.cache_read_input_tokens
          if (ev.usage.cache_creation_input_tokens != null) usage.cache_creation_input_tokens = ev.usage.cache_creation_input_tokens
        }
        break
      case 'message_stop':
        done = true
        break
      case 'error':
        throw new Error('模型接口返回错误：' + (ev.error?.message || JSON.stringify(ev.error || ev)))
      default:
        break
    }
    if (done) break
  }
  if (!done && !finishReason) throw new Error('模型流提前结束：未收到 message_stop 或 stop_reason')
  // 网关把完整 tool_use.input 放在 content_block_start、不再发 input_json_delta 时，结束时补发一次
  for (const [index, ent] of toolInitial.entries()) {
    if (!ent.hasDelta && ent.initial) yield { type: 'tool-call-delta', index, args: ent.initial }
  }
  if (!sawOutput && !sawReasoning) throw new Error('模型返回空响应：未收到正文、推理内容或工具调用')
  yield { type: 'done', finishReason: finishReason || 'stop', usage }
}

/* ───────── Gemini API ───────── */

function parseJsonObj(raw, fallback = {}) {
  try {
    const v = JSON.parse(raw || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : fallback
  } catch { return fallback }
}

export function buildGeminiBody({ profile, messages, tools, maxTokens, temperature, systemParts }) {
  const systemTexts = []
  const contents = []
  const names = new Map()
  const pushParts = (role, parts) => {
    if (!parts.length) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  for (const m of messages || []) {
    if (!m || !m.role) continue
    if (m.role === 'system') { systemTexts.push(String(m.content || '')); continue }
    if (m.role === 'user') {
      const parts = []
      for (const url of imagesOf(m)) {
        const img = parseImageDataUrl(url)
        if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.data } })
      }
      for (const f of filesOf(m)) {
        const p = parseDataUrl(f.dataUrl)
        if (p) parts.push({ inlineData: { mimeType: p.mime, data: p.data } })
      }
      const text = String(m.content || '')
      if (text.trim() || !parts.length) parts.push({ text })
      pushParts('user', parts)
      continue
    }
    if (m.role === 'assistant') {
      const parts = []
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : []
      const sameReasoningProtocol = !m.reasoningProtocol || m.reasoningProtocol === 'gemini'
      const blocks = sameReasoningProtocol && Array.isArray(m.reasoningBlocks) && m.reasoningBlocks.length ? m.reasoningBlocks : null
      let contentSig = ''
      if (blocks) {
        for (const rb of blocks) {
          const sig = String(rb?.signature || '')
          if (!sig) continue
          const thought = String(rb.text || '')
          if (thought.trim()) parts.push({ text: thought, thought: true, thoughtSignature: sig })
          else contentSig = sig
        }
      } else {
        contentSig = sameReasoningProtocol && m.reasoningSignature ? String(m.reasoningSignature) : ''
      }
      const text = String(m.content || '')
      if (text.trim()) {
        parts.push(contentSig && !tcs.length ? { text, thoughtSignature: contentSig } : { text })
      } else if (contentSig && !tcs.length) {
        parts.push({ text: '', thoughtSignature: contentSig })
      }
      for (const tc of tcs) {
        const name = tc.function?.name || ''
        names.set(tc.id, name)
        const part = { functionCall: { id: tc.id, name, args: parseJsonObj(tc.function?.arguments) } }
        if (tc.thoughtSignature) part.thoughtSignature = String(tc.thoughtSignature)
        parts.push(part)
      }
      pushParts('model', parts)
      continue
    }
    if (m.role === 'tool') {
      const name = names.get(m.tool_call_id) || m.name || 'tool'
      const parts = [{ functionResponse: { id: m.tool_call_id, name, response: { result: String(m.content ?? '') } } }]
      for (const url of imagesOf(m)) {
        const img = parseImageDataUrl(url)
        if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.data } })
      }
      pushParts('user', parts)
    }
  }
  const sysText = Array.isArray(systemParts) && systemParts.length ? systemParts.join('\n\n') : systemTexts.join('\n\n')
  const generationConfig = {}
  const cap = resolveOutputCap(profile, maxTokens, messages, systemParts, tools)
  if (cap > 0) generationConfig.maxOutputTokens = cap
  const wire = wireForEffort(profile)
  const temp = validTemperature(temperature)
  if (temp !== null && !wire) generationConfig.temperature = temp
  if (wire) generationConfig.thinkingConfig = /^\d+$/.test(wire) ? { thinkingBudget: Number(wire) } : { thinkingLevel: wire }
  const body = { contents, generationConfig }
  if (sysText.trim()) body.systemInstruction = { parts: [{ text: sysText }] }
  if (Array.isArray(tools) && tools.length) {
    body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.function?.name || t.name || '', description: t.function?.description || t.description || '', parameters: t.function?.parameters || t.input_schema || { type: 'object', properties: {} } })) }]
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
  }
  return body
}

async function* streamGemini({ profile, messages, tools, maxTokens, temperature, systemParts, dog }) {
  const body = buildGeminiBody({ profile, messages, tools, maxTokens, temperature, systemParts })
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
  if (profile.apiKey) headers['x-goog-api-key'] = profile.apiKey
  const res = await postStream(profile.baseUrl, geminiEndpointOf(profile.baseUrl, profile.model), headers, body, dog.signal)

  let finishReason = null
  let usage = null
  let sawDone = false
  let sawOutput = false
  let sawReasoning = false
  const toolSlots = new Map()
  const orderedSlots = []
  let nextToolIndex = 0
  const visibleCalls = (cand) => {
    const stableJson = (v) => {
      if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']'
      if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}'
      return JSON.stringify(v)
    }
    const parts = cand.content?.parts || []
    for (let pi = 0; pi < parts.length; pi += 1) {
      const part = parts[pi]
      if (!part.functionCall) continue
      const fc = part.functionCall
      const id = String(fc.id || '')
      const args = fc.args && typeof fc.args === 'object' ? fc.args : {}
      const key = id || `cand0:p${pi}:${fc.name || ''}:${stableJson(args)}`
      let slot = toolSlots.get(key)
      if (!slot) {
        slot = { index: nextToolIndex++, id: id || 'call_' + randomUUID().slice(0, 12), name: fc.name || '', args: {}, signature: '', announced: false }
        toolSlots.set(key, slot)
        orderedSlots.push(slot)
      }
      Object.assign(slot.args, args)
      if (part.thoughtSignature) slot.signature = String(part.thoughtSignature)
      sawOutput = true
    }
  }
  for await (const data of ssePayloads(res, dog)) {
    if (data === '[DONE]') { sawDone = true; break }
    let ev
    try { ev = JSON.parse(data) } catch { continue }
    if (ev.error) throw new Error('模型接口返回错误：' + (ev.error.message || JSON.stringify(ev.error)))
    if (ev.promptFeedback && ev.promptFeedback.blockReason) {
      const err = new Error(`模型接口拒绝请求（prompt blocked: ${ev.promptFeedback.blockReason}）`)
      err.retryable = false
      throw err
    }
    if (ev.usageMetadata) {
      usage = {
        input_tokens: ev.usageMetadata.promptTokenCount || 0,
        output_tokens: ev.usageMetadata.candidatesTokenCount || 0,
        cachedContentTokenCount: ev.usageMetadata.cachedContentTokenCount || 0,
      }
    }
    const cand = Array.isArray(ev.candidates) ? ev.candidates[0] : null
    if (!cand) continue
    visibleCalls(cand)
    for (const part of cand.content?.parts || []) {
      if (part.functionCall) continue
      if (typeof part.text === 'string' && part.text) {
        if (part.thought) { sawReasoning = true; yield { type: 'reasoning-delta', text: part.text } }
        else { sawOutput = true; yield { type: 'content-delta', text: part.text } }
      }
      if (part.thoughtSignature) {
        sawReasoning = true
        yield { type: 'reasoning-signature', signature: String(part.thoughtSignature), ...(part.thought ? {} : { target: 'content' }) }
      }
    }
    if (cand.finishReason) {
      const fr = String(cand.finishReason).toUpperCase()
      if (fr === 'STOP') finishReason = 'stop'
      else if (fr === 'MAX_TOKENS') finishReason = 'length'
      else if (fr !== 'FINISH_REASON_UNSPECIFIED') {
        const blocked = ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION'].includes(fr)
        const err = new Error(blocked ? `模型接口因内容安全策略终止（${fr}）` : `模型接口异常终止（${fr}）`)
        err.retryable = false
        err.finishReason = blocked ? 'content_filter' : fr
        throw err
      }
    }
  }
  if (!finishReason && !sawDone) throw new Error('模型流提前结束：未收到 finishReason 或 [DONE]')
  for (const slot of orderedSlots) {
    yield {
      type: 'tool-call-delta', index: slot.index, id: slot.id, name: slot.name,
      args: JSON.stringify(slot.args || {}), ...(slot.signature ? { thoughtSignature: slot.signature } : {}),
    }
  }
  if (!sawOutput && !sawReasoning) throw new Error('模型返回空响应：未收到正文、推理内容或工具调用')
  yield { type: 'done', finishReason: finishReason || 'stop', usage }
}

/* ───────── 远端模型列表拉取（供「获取可用模型」调用） ───────── */

export async function fetchProviderModels({ protocol, baseUrl, apiKey, timeoutMs = 20000 }) {
  const url = modelsListUrl(baseUrl, protocol)
  const headers = { accept: 'application/json' }
  if (protocol === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else if (protocol === 'gemini') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
  } else if (apiKey) {
    headers.authorization = 'Bearer ' + apiKey
  }
  let res
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw new Error(`获取模型列表失败（连不上 ${url}）：${error?.name === 'TimeoutError' ? '超时' : (error?.message || error)}`)
  }
  const text = await res.text().catch(() => '')
  if (!res.ok) throw new Error(`获取模型列表接口返回 ${res.status}：${text.slice(0, 300)}`)
  let json
  try { json = JSON.parse(text) } catch { throw new Error('模型列表接口返回的不是合法 JSON') }
  const rawList = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : [])
  const out = []
  const seen = new Set()
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    let id = String(item.id || item.name || '').trim()
    if (protocol === 'gemini') id = id.replace(/^models\//, '')
    if (!id || seen.has(id)) continue
    if (protocol === 'gemini' && Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) continue
    seen.add(id)
    const m = { id }
    const label = item.display_name || item.displayName || (protocol === 'anthropic' ? item.name : '')
    if (label) m.name = String(label)
    const cw = Number(item.context_window ?? item.contextWindow ?? item.max_input_tokens ?? item.inputTokenLimit)
    const mt = Number(item.max_tokens ?? item.maxTokens ?? item.max_output_tokens ?? item.outputTokenLimit)
    if (Number.isFinite(cw) && cw > 0) m.contextWindow = cw
    if (Number.isFinite(mt) && mt > 0) m.maxTokens = mt
    out.push(m)
  }
  return out
}

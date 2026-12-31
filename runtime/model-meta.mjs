/**
 * 模型能力推断：不同模型的上下文窗口、最大输出、输入模态与推理档位不同。
 * 模型列表接口通常只返回 ID，这里按模型 ID 自动生成对应能力，缺省值不再由界面硬编码。
 */

const EFFORTS_FULL = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', off: 'none' }
const EFFORTS_QWEN = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }
const EFFORTS_LHM = { low: 'low', high: 'high', max: 'max' }
const EFFORTS_HM = { high: 'high', max: 'max' }

function stripProvider(id) {
  const s = String(id || '').trim().toLowerCase()
  const slash = s.lastIndexOf('/')
  return slash >= 0 ? s.slice(slash + 1) : s
}

/** 根据模型 ID 推断能力；无法识别的模型返回空对象，由用户自行填写。 */
export function inferModelCapabilities(rawId, { protocol = '' } = {}) {
  const id = stripProvider(rawId)
  if (!id) return {}
  const p = String(protocol || '').toLowerCase()

  // 生成类 / 非对话模型：不套用默认 128K/32K，也不显示推理档位。
  if (/^(wan|happywan|qwen-image|qwen-audio|qwen-tts|qwen-asr)/.test(id)) {
    return { reasoning: false }
  }
  if (id === 'auto' || /^(decision-model|text-embedding|embedding|rerank)/.test(id)) {
    return { reasoning: false }
  }

  if (/^qwen4(?:-|$)/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 262144, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_FULL } }
  }
  if (/^qwen3\.8-(?:max|flash)(?:-|$)/.test(id) || id === 'qwen3.8-max' || id === 'qwen3.8-flash') {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_FULL } }
  }
  if (/^qwen3\.7-(?:max|plus)(?:-|$)/.test(id) || id === 'qwen3.7-max' || id === 'qwen3.7-plus') {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_QWEN } }
  }
  if (/^qwen3\.7-flash/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_QWEN } }
  }
  if (/^qwen3\.6-(?:plus|flash)/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_FULL } }
  }
  if (/^qwen3\.5-(?:plus|flash)$/.test(id) || /^qwen-(?:plus|flash)(?:-|$)/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'] }
  }
  if (id === 'qwen-max' || /^qwen-max-/.test(id) || /^qwen3\.5-.*(?:a3b|a10b|a17b|27b)/.test(id)) {
    return { contextWindow: 128000, maxTokens: 32768, input: ['text'] }
  }

  if (/^deepseek-v4\.1-flash(?:-|$)/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 393216, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_LHM } }
  }
  if (/^deepseek-v4-(?:pro|flash)(?:-|$)/.test(id) || id === 'deepseek-flash') {
    return { contextWindow: 1000000, maxTokens: 393216, input: /^deepseek-v4-flash/.test(id) ? ['text', 'image'] : ['text'], reasoningEfforts: { ...EFFORTS_LHM } }
  }
  if (/^glm-5\.(?:3|4)(?:-|$)/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: { ...EFFORTS_LHM } }
  }
  if (/^glm-5\.(?:0|1|2)(?:-|$)/.test(id) || /^glm-5$/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: { ...EFFORTS_HM } }
  }
  if (/^glm-/.test(id)) {
    return { contextWindow: 128000, maxTokens: 32768, input: ['text'] }
  }

  if (/^kimi-k3\.1-pro/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', max: 'max' } }
  }
  if (/^kimi-k3/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: { low: 'low', high: 'high', max: 'max', off: 'none' } }
  }
  if (/^minimax-m4/.test(id) || /^minimax\/minimax-m4/i.test(rawId)) {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }
  }

  if (/^doubao-seed-2\.2/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }
  }
  if (/^(gpt-5|o[134])/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: { ...EFFORTS_QWEN } }
  }
  if (/^gpt-4\.1/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 32768, input: ['text', 'image'] }
  }
  if (/^gemini-2\.5/.test(id)) {
    return { contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'] }
  }
  if (/^claude-(?:sonnet|opus)-4/.test(id) || /^claude-4/.test(p)) {
    return { contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }
  }
  return {}
}

/** 把推断出的能力合并到已保存模型：只补缺项，不覆盖用户显式填写的值。 */
export function enrichModelMeta(model, opts = {}) {
  if (!model || typeof model !== 'object') return model
  const meta = inferModelCapabilities(model.id, opts)
  const out = { ...model }
  if (!(Number(out.contextWindow) > 0) && meta.contextWindow) out.contextWindow = meta.contextWindow
  if (!(Number(out.maxTokens) > 0) && meta.maxTokens) out.maxTokens = meta.maxTokens
  if (!Array.isArray(out.input) && Array.isArray(meta.input)) out.input = [...meta.input]
  if (out.reasoning !== false && !(out.reasoningEfforts && Object.keys(out.reasoningEfforts).length) && meta.reasoningEfforts) {
    out.reasoningEfforts = { ...meta.reasoningEfforts }
  }
  if (out.reasoning !== false && meta.reasoning === false && !(out.reasoningEfforts && Object.keys(out.reasoningEfforts).length)) {
    out.reasoning = false
  }
  return out
}

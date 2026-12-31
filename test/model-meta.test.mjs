import test from 'node:test'
import assert from 'node:assert/strict'
import { inferModelCapabilities } from '../runtime/model-meta.mjs'
import { normalizeModel, normalizeConfig, activeProfile } from '../runtime/config.mjs'

test('模型能力按模型 ID 自动生成：上下文、最大输出、输入模态、推理档位', () => {
  const qwen = inferModelCapabilities('qwen3.8-flash')
  assert.equal(qwen.contextWindow, 1000000)
  assert.equal(qwen.maxTokens, 131072)
  assert.deepEqual(qwen.input, ['text', 'image'])
  assert.deepEqual(Object.keys(qwen.reasoningEfforts), ['low', 'medium', 'high', 'xhigh', 'max', 'off'])
  assert.equal(qwen.reasoningEfforts.off, 'none')

  const ds = inferModelCapabilities('deepseek-v4.1-flash-1214')
  assert.equal(ds.contextWindow, 1000000)
  assert.equal(ds.maxTokens, 393216)
  assert.deepEqual(ds.reasoningEfforts, { low: 'low', high: 'high', max: 'max' })

  const glm = inferModelCapabilities('glm-5.3')
  assert.equal(glm.contextWindow, 1000000)
  assert.equal(glm.maxTokens, 131072)
  assert.deepEqual(glm.reasoningEfforts, { low: 'low', high: 'high', max: 'max' })
})

test('旧界面自动带出的 128K/32K 默认值迁移为模型真实值，不再当作用户设置', () => {
  const m = normalizeModel({ id: 'qwen3.7-plus', contextWindow: 128000, maxTokens: 32768, input: ['text'] })
  assert.equal(m.contextWindow, 1000000)
  assert.equal(m.maxTokens, 131072)
  assert.deepEqual(m.input, ['text', 'image'])
  assert.ok(m.reasoningEfforts && m.reasoningEfforts.high)

  const unknown = normalizeModel({ id: 'wan2.7-image', contextWindow: 128000, maxTokens: 32768, input: ['text'] })
  assert.equal(unknown.contextWindow, undefined, '非对话模型不再保留从未设置过的默认容量')
  assert.equal(unknown.maxTokens, undefined)
  assert.equal(unknown.reasoning, false)
})

test('用户显式填写的模型容量与推理档位不会被自动推断覆盖', () => {
  const m = normalizeModel({ id: 'qwen3.8-flash', contextWindow: 512000, maxTokens: 65536, input: ['text'], reasoningEfforts: { low: 'low', high: 'high' } })
  assert.equal(m.contextWindow, 512000)
  assert.equal(m.maxTokens, 65536)
  assert.deepEqual(m.input, ['text'])
  assert.deepEqual(m.reasoningEfforts, { low: 'low', high: 'high' })
})

test('非思考模型不发送推理档位', () => {
  const cfg = { llm: { active: 'p', providers: { p: { id: 'p', protocol: 'openai', baseUrl: 'https://x/v1', model: 'wan2.7-image', reasoningEffort: 'high', models: [{ id: 'wan2.7-image' }] } } } }
  const prof = activeProfile(cfg)
  assert.equal(prof.supportsReasoning, false)
  assert.equal(prof.reasoningEffort, 'off')
})

test('提供商级旧默认 128K/32K 在模型已能自动生成容量时清除', () => {
  const cfg = normalizeConfig({ llm: { active: 'p', providers: { p: { id: 'p', protocol: 'openai', baseUrl: 'https://x/v1', model: 'deepseek-v4.1-flash-1214', contextWindow: 128000, maxTokens: 32768, models: [{ id: 'deepseek-v4.1-flash-1214' }] } } } })
  const p = cfg.llm.providers.p
  assert.equal(p.contextWindow, 0)
  assert.equal(p.maxTokens, 0)
  assert.equal(p.models[0].contextWindow, 1000000)
  assert.equal(p.models[0].maxTokens, 393216)
  const prof = activeProfile(cfg)
  assert.equal(prof.contextWindow, 1000000)
  assert.equal(prof.maxTokens, 393216)
})

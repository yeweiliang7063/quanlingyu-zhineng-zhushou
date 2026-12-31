import { test } from 'node:test'
import assert from 'node:assert/strict'

const { DEFAULT_CONFIG, normalizeConfig } = await import('../runtime/config.mjs')
const { buildMasterSystemParts, buildSubSnapshot } = await import('../runtime/prompt.mjs')

test('身份与执行规则：助手身份默认全领域智能助手，填写后注入主助手与子助手', () => {
  assert.equal(DEFAULT_CONFIG.engineeringRules, '')
  assert.equal(DEFAULT_CONFIG.userIdentity, '')
  assert.equal(DEFAULT_CONFIG.assistantIdentity, '全领域智能助手')

  const empty = normalizeConfig({})
  assert.equal(empty.engineeringRules, '')
  assert.equal(empty.userIdentity, '')
  assert.equal(empty.assistantIdentity, '全领域智能助手')
  assert.equal(normalizeConfig({ assistantIdentity: '   ' }).assistantIdentity, '全领域智能助手')
  const plainMaster = buildMasterSystemParts({ workspaceDir: 'C:/ws', session: {}, permissionMode: 'workspace', assistantIdentity: empty.assistantIdentity })
  const plainSub = buildSubSnapshot({ title: '测试', task: '任务', workspaceDir: 'C:/ws', modelLabel: 'm', assistantIdentity: empty.assistantIdentity })
  for (const text of [plainMaster.snapshot, plainSub]) {
    assert.ok(!text.includes('【工程执行规则】'))
    assert.ok(!text.includes('【用户身份】'))
    assert.ok(text.includes('【助手身份】（用户设定，助手如何自称与定位）\n全领域智能助手'))
  }

  const cfg = normalizeConfig({
    engineeringRules: '  改代码前先看现有实现  ',
    userIdentity: '称呼我老王，后端工程师',
    assistantIdentity: '自称小助手，说话直接',
  })
  assert.equal(cfg.engineeringRules, '改代码前先看现有实现')
  assert.equal(cfg.userIdentity, '称呼我老王，后端工程师')
  assert.equal(cfg.assistantIdentity, '自称小助手，说话直接')

  // 局部更新保留已保存的身份字段，显式清空则回退默认助手身份
  const kept = normalizeConfig({ workspaceDir: 'D:/ws' }, cfg)
  assert.equal(kept.engineeringRules, '改代码前先看现有实现')
  assert.equal(kept.userIdentity, '称呼我老王，后端工程师')
  assert.equal(kept.assistantIdentity, '自称小助手，说话直接')
  assert.equal(normalizeConfig({ assistantIdentity: '' }, cfg).assistantIdentity, '全领域智能助手')

  // 超长截断到 4000 字
  const long = normalizeConfig({ engineeringRules: 'x'.repeat(5000) })
  assert.equal(long.engineeringRules.length, 4000)

  const master = buildMasterSystemParts({
    workspaceDir: 'C:/ws', session: {}, permissionMode: 'workspace',
    engineeringRules: cfg.engineeringRules, userIdentity: cfg.userIdentity, assistantIdentity: cfg.assistantIdentity,
  })
  for (const text of [master.snapshot, buildSubSnapshot({ title: '测试', task: '任务', workspaceDir: 'C:/ws', modelLabel: 'm', ...cfg })]) {
    assert.ok(text.includes('【工程执行规则】（用户设定，执行任务时遵循）\n改代码前先看现有实现'))
    assert.ok(text.includes('【用户身份】（用户设定，用于理解服务对象与称呼）\n称呼我老王，后端工程师'))
    assert.ok(text.includes('【助手身份】（用户设定，助手如何自称与定位）\n自称小助手，说话直接'))
  }
})
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexEndpoint, type Installation } from '../src/host/config.ts'
import { dutyReview } from '../src/host/duty-review.ts'
import { adaptSkill } from '../src/host/featured/adapt.ts'
import { modelFor } from '../src/host/prompts.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import type { PublicSkillDetail } from '../src/shared/featured.ts'
import { analysisModelLabel, chatModelLabel, planningModelLabel } from '../ui/model-label.ts'

function selection(): Settings {
  return {
    workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: {
      provider: 'local', endpoint: 'http://localhost:11434/v1', model: 'writer', effort: 'default',
      roles: ['chat', 'memory', 'planning', 'review'],
      overrides: {
        memory: { model: 'codex-default', effort: 'default' },
        planning: { model: 'shared', effort: 'high' },
        review: { model: 'shared', effort: 'low' },
      },
      routes: {
        chat: { profileId: 'chat', provider: 'local', endpoint: 'http://localhost:11434/v1' },
        memory: { profileId: 'analysis', provider: 'codex', endpoint: codexEndpoint },
        planning: { profileId: 'planning', provider: 'api', endpoint: 'https://role.invalid/v1' },
        review: { profileId: 'review', provider: 'api', endpoint: 'https://role.invalid/v1' },
      },
    },
  }
}

test('岗位确认文案按实际连接显示，未授权岗位不会显示同名对话模型', () => {
  const { model } = selection()
  assert.equal(chatModelLabel(model), 'writer')
  assert.equal(analysisModelLabel(model, 'memory'), '本机 Codex')
  assert.equal(analysisModelLabel(model, 'review'), 'API 审查模型「shared」')
  assert.equal(planningModelLabel(model), 'API · shared')
  model.roles = ['chat']
  assert.equal(analysisModelLabel(model, 'memory'), undefined)
  assert.equal(analysisModelLabel(model, 'review'), undefined)
  assert.equal(planningModelLabel(model), undefined)
})

test('同一服务同名模型按各自岗位授权，复核前临时切换配置时旧请求不会发送', async t => {
  const config = selection()
  const store = new SqliteStore()
  t.after(() => store.close())
  const plan = modelFor(config, 'planning')
  const audit = modelFor(config, 'review')
  assert.ok(plan.credentialRef && audit.credentialRef && plan.credentialRef !== audit.credentialRef)
  const draft = { name: '核对', description: '核对指定数值', instructions: '返回原数值', sample: '123', expected: '123' }
  const skill: PublicSkillDetail = {
    id: 'openai/fixture', source: 'OpenAI 精选', name: 'fixture', description: 'Check a number.',
    version: 'ab'.repeat(20), body: 'Copy the number.', dependencies: [],
    url: 'https://github.com/openai/skills/tree/main/skills/.curated/fixture',
  }
  const signal = new AbortController().signal
  const calls: string[] = []
  const port: NonNullable<Installation['modelPort']> = {
    credential: ref => ref === plan.credentialRef ? 'test-planning' : ref === audit.credentialRef ? 'test-review' : undefined,
    fetch: async (url, init) => {
      const key = new Headers(init?.headers).get('authorization')
      assert.equal(String(url), 'https://role.invalid/v1/chat/completions')
      assert.doesNotMatch(String(init?.body), /test-planning|test-review|writer|codex-default|profileId/)
      const { model, reasoning_effort } = JSON.parse(String(init?.body))
      const planner = key === 'Bearer test-planning'
      calls.push([model, key, reasoning_effort].join('/'))
      const content = JSON.stringify(planner ? draft : { focus: ['scope'] })
      return Response.json({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
    },
  }
  const request = { conversationId: 'project', managerId: 'manager', batchId: 'one', signal,
    current: () => true, items: [{ question: '请核对月报', supplements: [] }] }
  const options = { settings: () => config, canRun: () => true, modelPort: port }
  const review = dutyReview(store, { ...options, authorize: async () => true })
  assert.deepEqual(await review(request), ['scope'])
  assert.deepEqual(await adaptSkill(skill, config, port, signal), draft)
  assert.deepEqual(calls, ['shared/Bearer test-review/low', 'shared/Bearer test-planning/high'])
  const switched = dutyReview(store, { ...options, authorize: async () => {
    config.model.routes!.review!.profileId = 'changed'
    return true
  } })
  assert.equal(await switched({ ...request, batchId: 'two' }), undefined)
  config.model.roles = ['chat']
  assert.equal(await review({ ...request, batchId: 'three' }), undefined)
  await assert.rejects(adaptSkill(skill, config, port, signal), /规划模型/)
  assert.equal(calls.length, 2)
})

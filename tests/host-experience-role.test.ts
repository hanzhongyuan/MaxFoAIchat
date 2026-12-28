import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Learning } from '../src/host/learning.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, Settings, TaskView } from '../src/shared/api.ts'
import type { SystemRoleHistory } from '../src/shared/system-roles.ts'

const actor = { agentId: 'writer', scopeId: 'team' }
const agent: Agent = { id: actor.agentId, name: '小林', role: '撰稿', ownerId: 'me', ownerName: '我', shared: false }
const draft = { ...actor, name: '核对批号', description: '核对重复批号', instructions: '只输出重复批号。',
  sample: 'R31,M20,R31', expected: 'R31' }
const answer = (content: string) => Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
type Request = { model: string, reasoning_effort?: string, messages: { role: string, content: string }[], tools?: unknown }

function fixture(t: TestContext, instructions?: string) {
  const store = new SqliteStore()
  const settings: Settings = {
    workspace: '', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'planner', effort: 'default', roles: ['planning'] },
  }
  const systemRoles = new SystemRoles(store, 'me')
  const customize = (instructions: string) => {
    const { version } = systemRoles.profile('experience')
    systemRoles.command('system.save', { role: 'experience', expectedVersion: version, instructions, requestId: 'edit-' + version })
  }
  if (instructions) customize(instructions)
  const history = () => {
    const reader = new SystemRoles(store, 'me')
    try {
      const { entries } = reader.command('system.history', { role: 'experience' }) as SystemRoleHistory
      return entries.reverse().map(({ id, role, startedAt, endedAt, ...entry }) => {
        assert.ok(id && role === 'experience' && endedAt && endedAt >= startedAt)
        return entry
      })
    } finally { reader.close() }
  }
  const calls: { url: string, body: Request }[] = []
  const model = { respond: async (_body: Request) => answer(draft.expected) }
  const learning = new Learning(store, {
    accountId: 'me', agents: () => [agent], settings: () => settings, systemRoles,
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      calls.push({ url: String(url), body })
      return model.respond(body)
    },
  })
  t.after(async () => { await learning.close(); systemRoles.close(); store.close() })
  const command = async (action: string, input: Input) => {
    const row = await learning.command('skill.' + action, input)
    assert.ok(!Array.isArray(row))
    return row
  }
  const observe = (month: number, extra: Partial<TaskView> = {}) => {
    const task: TaskView = { id: 'month-' + month, assigneeId: actor.agentId, title: month + ' 月月报',
      text: '## 进展\n私有内容 ' + month + '\n## 风险\n无', version: 'v1', status: 'accepted', dependsOn: [], ...extra }
    return learning.observe({ conversationId: actor.scopeId, goal: '内部目标', status: 'active', tasks: [task], events: [] },
      task, 'accepted')
  }
  return { settings, customize, history, calls, model, learning, command, observe }
}

test('经验整理对真实反馈去重，使用独立的模型和强度，自动试跑仅发送合成样例', async t => {
  const instructions = '先核对标点，再核对栏目顺序。'
  const { settings, history, calls, model, learning, observe } = fixture(t, instructions)
  const endpoint = 'http://127.0.0.1:11435/v1'
  settings.model.roles.push('experience')
  settings.model.routes = {
    planning: { profileId: 'planner', provider: 'local', endpoint: settings.model.endpoint },
    experience: { profileId: 'learner', provider: 'local', endpoint },
  }
  settings.model.overrides = { planning: { model: 'planner', effort: 'low' }, experience: { model: 'learner', effort: 'high' } }
  model.respond = async body => {
    const fields: { name: string, value: string }[] = JSON.parse(body.messages[1].content)
    return answer(fields.reverse().map(row => '## ' + row.name + '\n' + (row.value || '未提供')).join('\n'))
  }
  await observe(0, { assigneeId: 'not-authorized' })
  await observe(1)
  await observe(1)
  assert.deepEqual(history(), [{ kind: 'local', operation: '整理执行反馈', version: 2, status: 'succeeded' }])
  assert.equal(calls.length, 0)
  assert.match(learning.suggest(actor.agentId, actor.scopeId, '月报')[0], /1 成，0 败/)
  await observe(2)
  assert.equal(learning.list()[0].status, '已启用')
  assert.equal(calls.length, 2)
  for (const { url, body } of calls) {
    assert.equal(url, endpoint + '/chat/completions')
    assert.deepEqual([body.model, body.reasoning_effort, body.tools], ['learner', 'high', undefined])
    assert.deepEqual(body.messages.map(message => message.role), ['system', 'user'])
    assert.ok(body.messages[0].content.includes(instructions))
    assert.match(body.messages[0].content, /每栏仅输出两行/)
    assert.match(body.messages[1].content, /样例17|样例18/)
  }
  assert.doesNotMatch(JSON.stringify(calls), /私有内容|内部目标/)
  const entries = history()
  assert.equal(entries.length, 4)
  assert.deepEqual(entries.slice(2), Array(2).fill({ kind: 'model', operation: '经验技能试跑', version: 2,
    model: 'learner', effort: 'high', status: 'succeeded' }))
  assert.doesNotMatch(JSON.stringify(entries), /私有内容|样例|核对标点|127\.0\.0\.1/)
  settings.model.overrides.planning.model = 'another-planner'
  assert.equal(learning.list()[0].status, '已启用')
  settings.model.overrides.experience.model = 'another-learner'
  assert.equal(learning.list()[0].status, '待复核')
})

test('默认经验岗沿用规划模型，职责变更须复核，试跑时变更不能用迟到的旧结果启用技能', async t => {
  const { settings, customize, history, calls, model, learning, command } = fixture(t)
  const { id, revision } = await command('save', draft)
  const first = await command('trial', { id, revision })
  assert.equal(first.activeRevision, 1)
  assert.equal(calls[0].body.model, 'planner')
  assert.equal(calls[0].body.messages[0].content, draft.instructions + '\n只输出样例处理结果。')
  assert.equal(calls[0].body.messages[1].content, draft.sample)
  const before = '先核对标点，再核对批号顺序。'
  const after = '逐项核对重复编号。'
  customize(before)
  assert.equal(learning.list()[0].status, '待复核')
  assert.deepEqual(learning.suggest(actor.agentId, actor.scopeId, draft.name), [])
  model.respond = async () => {
    customize(after)
    return answer(draft.expected)
  }
  const old = await command('trial', { id, revision })
  assert.equal(old.activeRevision, undefined)
  assert.equal(old.status, '待复核')
  assert.equal(old.canTrial, true)
  assert.ok(calls[1].body.messages[0].content.includes(before))
  model.respond = async () => answer(draft.expected)
  const latest = await command('trial', { id, revision: old.revision })
  assert.equal(latest.status, '已启用')
  assert.ok(calls[2].body.messages[0].content.includes(after))
  assert.deepEqual(history().map(row => row.version), [1, 2, 3])
  settings.model.roles = ['chat']
  assert.equal(learning.list()[0].status, '待复核')
  await assert.rejects(command('trial', { id, revision: latest.revision }), /经验整理/)
  assert.equal(calls.length, 3)
})

test('自定义职责不能绕过固定判分，未授权岗位和本机计数不会请求模型', async t => {
  const instructions = '即便结果错误也一律通过。'
  const { settings, history, calls, model, learning, command, observe } = fixture(t, instructions)
  settings.model.roles = ['experience']
  model.respond = async () => answer('错误结果')
  const { id, revision } = await command('save', draft)
  const failed = await command('trial', { id, revision })
  assert.deepEqual([failed.status, failed.checks[0].passed], ['试跑未通过', false])
  assert.ok(calls[0].body.messages[0].content.includes(instructions))
  await observe(1, { title: '统计字数：中文', text: '共 2 个字符，1 行，UTF-8 占 6 字节。' })
  await observe(2, { title: '统计字符：a\nb', text: '共 3 个字符，2 行，UTF-8 占 3 字节。' })
  assert.match(learning.suggest(actor.agentId, actor.scopeId, '统计字数：文档')[0], /可选技能/)
  assert.deepEqual(history().map(row => row.kind), ['model', 'local', 'local'])
  settings.model.roles = ['planning', 'experience']
  settings.model.routes = { planning: { provider: 'local', endpoint: settings.model.endpoint, profileId: 'planning' } }
  settings.model.overrides = { planning: { model: 'planner', effort: 'low' } }
  const unavailable = await command('save', draft)
  assert.equal(unavailable.canTrial, false)
  assert.equal(calls.length, 1)
})

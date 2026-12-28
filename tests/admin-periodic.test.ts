import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { validateSettings } from '../src/host/config.ts'
import { dutyReview } from '../src/host/duty-review.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Conversation } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'reports', ownerId: 'owner', title: '整理报告', kind: 'project', agentIds: ['manager', 'worker'],
  managerId: 'manager', memberIds: ['owner', 'peer'], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: 'owner', ownerName: '群主', shared: false, manager: id === 'manager',
}))
const question = '@管理员 把那份报告改成英文。'

function fixture(t: TestContext, extras: Partial<AutomationOptions> = {}) {
  let now = 0
  const store = new SqliteStore()
  const service = new ProjectService(store, { now: () => now })
  const posts: { text: string, replyTo?: string, clientId?: string }[] = []
  const generated: string[] = []
  const calls: { model: string, reasoning_effort: string, tools?: unknown, messages: { content: string }[] }[] = []
  const settings = validateSettings({
    workspace: process.cwd(), notifications: true, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'writer', roles: ['chat'], effort: 'low' },
  })
  const policy = { authorized: true, allowModel: true, result: '{"focus":["scope","none"]}' }
  const reviewClarifications = dutyReview(store, {
    settings: () => settings, canRun: (id, manager) => id === room.id && manager === room.managerId,
    authorize: async () => policy.allowModel,
    modelPort: { fetch: async (_, init) => {
      calls.push(JSON.parse(String(init?.body)))
      return Response.json({ choices: [{ message: { role: 'assistant', content: policy.result }, finish_reason: 'stop' }] })
    } },
  })
  const create = () => {
    const app = new ProjectAutomation(store, {
      accountId: 'owner', workspace: '', now: () => now, authorize: async () => policy.authorized,
      generate: async input => { generated.push(input.prompt); return '完成' }, reviewClarifications,
      post: async (_, text, _agent, clientId, replyTo) => {
        posts.push({ text, replyTo, clientId })
        return { id: 'post-' + posts.length, clientId: clientId! }
      }, ...extras,
    })
    app.ensure(room, roster)
    return app
  }
  let app = create()
  t.after(async () => { app.stop(); await app.idle(); store.close() })
  const send = (id: string, text: string, replyTo?: string) => app.observe(room.id, { id, authorId: 'owner', text, replyTo })
  const tick = (ms: number) => { now += ms; return app.review(room.id) }
  return { app, posts, generated, calls, policy, settings, send, tick, service, group: () => service.getGroup(room.id),
    restart: () => { app.stop(); app = create() } }
}

test('十分钟回看公开纠正，保留原目标、分工与提问，不绑定无引用的纠正', async t => {
  const d = fixture(t)
  await d.send('a', '@管理员 先问清范围再做。')
  await d.tick(30_000)
  const correction = '你把甲乙两份报告看反了，目标是甲报告。'
  await d.send('b', correction)
  await d.tick(569_999)
  assert.equal(d.group().lastReview, 0)
  d.policy.authorized = false
  await d.tick(1)
  assert.equal(d.group().needsReview, true)
  d.policy.authorized = true
  await d.tick(0)
  await d.send('b', correction)
  await d.tick(600_000)
  const group = d.group()
  assert.deepEqual([group.lastReview, group.needsReview, group.goal, group.goalVersion], [600_000, false, room.title, 1])
  assert.deepEqual(group.events.filter(e => e.kind === 'correction-reviewed').map(e => e.ref), ['b'])
  assert.deepEqual([group.requests.length, group.requests[0].supplements, d.posts.length], [1, undefined, 1])
  assert.deepEqual([group.tasks, group.goals, d.calls, d.generated], [[], [], [], []])
})

test('未说明哪份报告时只追问一次，重启、并发和重放不重问，补问回执仍指向原问题', async t => {
  const d = fixture(t)
  await d.send('a', question)
  await Promise.all([d.send('b', '就是那份。', 'post-1'), d.send('b', '就是那份。', 'post-1')])
  await d.tick(599_999)
  assert.equal(d.posts.length, 1)
  await Promise.all([d.tick(1), d.tick(0), d.tick(0)])
  assert.match(d.posts[1].text, /哪份报告/)
  assert.equal(d.posts[1].replyTo, 'b')
  assert.equal(d.group().requests[0].supplementChecks?.[0].postId, 'post-2')
  d.restart()
  await d.send('b', '就是那份。', 'post-1')
  await d.tick(600_000)
  await d.send('c', '只翻译甲报告第三章为英文。', 'post-2')
  assert.equal(d.group().needsReview, true)
  await d.tick(0)
  assert.deepEqual(d.group().requests[0].supplements?.map(s => s.messageId), ['b', 'c'])
  assert.equal(d.posts.length, 2)
  assert.deepEqual([d.calls, d.generated, d.group().tasks], [[], [], []])
})

test('关闭、他人明确答复或派工均阻止补充追问，只有明确指派能生成任务', async t => {
  for (const close of ['不用再问了。', '无需回复。', '已解决。', 'answered', 'assigned']) {
    const d = fixture(t)
    await d.send('a', question)
    await d.send('b', '就是那份', 'post-1')
    if (close === 'answered') d.service.markAnswered(room.id, 'a', 'open', 'peer', 'answer')
    else if (close === 'assigned') {
      await d.app.command('project.direct', { conversationId: room.id, requestId: 'c', replyTo: 'b',
        agentId: 'worker', text: '翻译甲报告第三章' })
      await d.app.idle()
    } else await d.send('c', close, 'post-1')
    await d.tick(600_000)
    assert.equal(d.posts.filter(p => p.replyTo === 'b').length, 0, close)
    assert.deepEqual([d.calls.length, d.generated.length, d.group().tasks.length],
      close === 'assigned' ? [0, 1, 1] : [0, 0, 0], close)
  }
})

test('任务审查岗位仅对本群新增且尚需确认的公开补充合看一次，只采纳限定标签', async t => {
  const d = fixture(t)
  d.settings.model.roles.push('review')
  d.settings.model.overrides = { review: { model: 'reviewer', effort: 'high' } }
  await d.send('a', '@管理员 请核对报告。')
  await d.send('not-included', '其他无关消息和私下约定')
  await d.send('b', '@管理员 请翻译材料。')
  await d.send('c', '按上周说的范围。', 'post-1')
  await d.send('d', '只翻译甲报告第三章。', 'post-2')
  await d.tick(599_999)
  assert.equal(d.calls.length, 0)
  await d.tick(1)
  await d.tick(600_000)
  assert.equal(d.calls.length, 1)
  const sent = d.calls[0]
  assert.deepEqual([sent.model, sent.reasoning_effort, sent.tools], ['reviewer', 'high', undefined])
  assert.equal(JSON.parse(sent.messages[1].content).length, 2)
  assert.doesNotMatch(sent.messages[1].content, /其他无关|post-1|post-2|owner/)
  assert.match(d.posts[2].text, /哪一部分/)
  assert.equal(d.posts[2].replyTo, 'c')
  assert.deepEqual([d.posts.length, d.group().tasks, d.generated], [3, [], []])
})

test('模型无权、格式异常、夹带动作或用户在审查期间关闭时，不发布建议', async t => {
  for (const result of ['denied', 'not json', '{"focus":["scope"],"assign":"worker"}', '{"focus":["修改目标"]}']) {
    const d = fixture(t)
    d.settings.model.roles.push('review')
    d.policy.result = result
    d.policy.allowModel = result !== 'denied'
    await d.send('a', question)
    await d.send('b', '先用上周的。', 'post-1')
    await d.tick(600_000)
    await d.tick(600_000)
    assert.deepEqual([d.calls.length, d.posts.length, d.group().tasks, d.group().goals], [result === 'denied' ? 0 : 1, 1, [], []])
  }
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const d = fixture(t, { reviewClarifications: async () => { started.resolve(); await release.promise; return ['report'] } })
  await d.send('a', question)
  await d.send('b', '先用上周的。', 'post-1')
  const job = d.tick(600_000)
  await started.promise
  await d.send('c', '不用再问了。', 'post-1')
  release.resolve()
  await job
  await d.tick(0)
  assert.equal(d.posts.length, 1)
})

test('发送故障与回执不匹配不记录虚假关联，重试只复用同一操作号', async t => {
  const ids: string[] = []
  const d = fixture(t, { post: async (_, _text, _agent, clientId, replyTo) => {
    if (!replyTo) return { id: 'post-1', clientId: clientId! }
    ids.push(clientId!)
    if (ids.length === 1) throw new Error('offline')
    return ids.length === 2 ? { id: 'wrong-post', clientId: 'wrong' } : { id: 'post-2', clientId: clientId! }
  } })
  await d.send('a', question)
  await d.send('b', '就是那份。', 'post-1')
  await d.tick(600_000)
  await d.tick(599_999)
  assert.equal(ids.length, 1)
  await d.tick(1)
  assert.equal(d.group().requests[0].supplementChecks?.at(-1)?.postId, undefined)
  await d.send('forged', '不用回复。', 'wrong-post')
  await d.tick(600_000)
  await d.tick(600_000)
  assert.equal(ids.length, 3)
  assert.equal(new Set(ids).size, 1)
  assert.equal(d.group().requests[0].supplementChecks?.at(-1)?.postId, 'post-2')
})

test('回看模型等待期间有新点名，首条澄清仍按真实回执关联', async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const d = fixture(t, { reviewClarifications: async () => { started.resolve(); await release.promise; return ['none'] } })
  await d.send('a', question)
  await d.send('b', '先用上周的。', 'post-1')
  const job = d.tick(600_000)
  await started.promise
  const concurrent = d.send('c', '@管理员 先问清范围再做。')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(d.group().requests.length, 2)
  release.resolve()
  await Promise.all([job, concurrent])
  assert.equal(d.group().requests[1].questionMessageId, 'post-2')
  await d.send('d', '就是那份。', 'post-2')
  assert.equal(d.group().requests[1].supplements?.[0].messageId, 'd')
})

test('明确点名管理员停止追问，不另行开一条澄清', async t => {
  const d = fixture(t)
  await d.send('a', question)
  await d.send('b', '就是那份。', 'post-1')
  await d.send('c', '@管理员 请不要再追问了。', 'post-1')
  await d.tick(600_000)
  assert.equal(d.posts.length, 1)
  assert.equal(d.group().requests[0].followUpOptOut, true)
})

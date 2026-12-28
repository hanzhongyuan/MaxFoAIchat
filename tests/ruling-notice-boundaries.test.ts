import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'scope', ownerId: 'owner', kind: 'project', title: '核对仓储',
  managerId: 'manager', memberIds: ['owner'], agentIds: ['writer', 'other', 'manager'],
  archived: false, unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agents: Agent[] = ['writer', 'other'].map(id => ({
  id, name: id, role: '撰稿', ownerId: room.ownerId, ownerName: '群主', shared: false,
}))
const old = '旧口径按发车量统计'
const rule = '新口径改用已入库数量。\n详细依据 A-1948。'
const taskId = 'weekly'
const first = { taskId, version: 'v1' }
const step = { id: taskId, title: old, assigneeId: 'writer', comparison: { output: '发车量统计表' } }

async function fixture(t: TestContext, options: Partial<AutomationOptions> = {}, roster = room) {
  const store = new SqliteStore()
  const posts: string[] = []
  const calls: Generation[] = []
  let now = 500
  const app = new ProjectAutomation(store, {
    accountId: room.ownerId, workspace: '', now: () => now,
    generate: async input => {
      calls.push(input)
      return input.prompt.includes(rule) && options.generate ? options.generate(input) : '仓储稿 ' + calls.length
    },
    post: async (id, text, sender, operation) => {
      assert.equal(id, room.id)
      await options.post?.(id, text, sender, operation)
      posts.push(text)
    },
  })
  app.ensure(roster, agents)
  t.after(async () => { app.stop(); await app.idle(); store.close() })
  const cmd = (action: string, requestId: string, data: Input) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...data })
  const task = (id = taskId) => app.view(room.id)!.tasks.find(item => item.id === id)!
  const follow = async () => { now += 180_000; await app.review(room.id) }
  await cmd('plan', 'plan', { steps: [step] })
  await app.idle()
  const { disputeId } = await cmd('openDispute', 'issue', { ...first, issue: '按哪一列？' }) as { disputeId: string }
  const reviewer = app.view(room.id)!.disputes!.find(d => d.id === disputeId)?.reviewerId
  if (reviewer) await app.reviewFromMessage({
    conversationId: room.id, requestId: 'review', disputeId, resolved: false, messageId: 'source',
  }, { id: 'source', authorId: reviewer, text: '独立复核正文' })
  posts.length = 0
  await cmd('resolveDispute', 'rule', { disputeId, decision: rule, needsRevision: true })
  return { app, cmd, task, posts, calls, follow }
}

function protectedNotice(text: string) {
  assert.match(text, /weekly.*要求已变更.*群主裁定.*任务/)
  assert.doesNotMatch(text, /旧口径|发车量|已入库数量|A-1948|独立复核正文/)
}

const audiences: [string, Conversation][] = [
  ['其他真人', { ...room, memberIds: ['owner', 'peer'] }],
  ['代理成员', { ...room, memberIds: ['owner', 'peer'], members: [
    { accountId: 'owner', username: '群主' }, { accountId: 'peer', username: '阿齐', asAgentId: 'guest' },
  ] }],
  ['无有效授权的智能体', { ...room, agentIds: [...room.agentIds, 'guest'] }],
]
for (const [name, roster] of audiences) {
  test('裁定通知保留工作编号和变更提醒，不能向' + name + '复述裁定', async t => {
    const f = await fixture(t, {}, roster)
    await f.app.idle()
    await f.cmd('accept', 'ok', { taskId, version: 'v2' })
    assert.equal(f.posts.length, 3)
    f.posts.forEach(protectedNotice)
    assert.equal(f.task().revisionDecision, rule)
    const prompt = f.calls.at(-1)!.prompt
    assert.ok(prompt.includes(rule))
    assert.match(prompt, /原计划分工（历史）[\s\S]*发车量统计表/)
    assert.equal(f.calls.at(-1)!.inlineTitle, undefined)
  })
}

test('返工生成失败、重试和延期通知用当前摘要，保留原始派工和版本', async t => {
  let runs = 0
  const f = await fixture(t, { generate: async () => {
    if (++runs === 1) throw new Error('本地模型故障')
    return '返工成功'
  } })
  await f.app.idle()
  assert.equal(f.task().status, 'failed')
  assert.match(f.posts.at(-1)!, /已入库数量.*本次运行未完成/)
  await f.cmd('retry', 'retry', { taskId })
  await f.app.idle()
  assert.deepEqual([f.task().title, f.task().version, f.task().text], [old, 'v2', '返工成功'])
  await f.cmd('reportRisk', 'risk', { taskId, reason: '等待核对' })
  assert.match(f.posts.at(-1)!, /已入库数量.*当前交付要求不变/)
  for (const post of f.posts) assert.doesNotMatch(post, /本地模型故障|旧口径|A-1948/)
})

const stall = async ({ signal, agentId }: Generation) => {
  if (agentId === 'other') return '接手后完成'
  if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  return '过期'
}

test('私聊停工和授权转达只发影响提示，不能带出裁定原文和历史要求', async t => {
  const f = await fixture(t, { generate: stall })
  const input = { taskId, privateConversationId: 'private', agentId: 'writer' }
  f.posts.length = 0
  await f.cmd('pausePrivate', 'private-stop', input)
  await f.app.idle()
  await f.cmd('relayPause', 'relay', input)
  assert.equal(f.posts.length, 3)
  protectedNotice(f.posts[0])
  protectedNotice(f.posts[2])
  assert.doesNotMatch(f.posts.join('\n'), /private|旧口径|已入库数量|A-1948/)
})

test('改派发送失败后新增外部成员，重发仍保留接手人并移除原裁定摘要', async t => {
  let failedNotice = ''
  const f = await fixture(t, { generate: stall, post: async (_, text) => {
    if (!failedNotice && text.includes('已改派给')) {
      failedNotice = text
      throw new Error('首次发布未确认')
    }
  } })
  await f.follow()
  const offer = f.task().reassignment!
  await f.cmd('reassign', 'switch', { taskId, expectedAssigneeId: 'writer', assigneeId: 'other',
    attempt: offer.attempt, nudgedAt: offer.nudgedAt, confirmed: true, reason: '核实进度' })
  await f.app.idle()
  assert.equal(f.task().status, 'failed')
  assert.match(failedNotice, /已入库数量/)
  f.app.ensure({ ...room, memberIds: ['owner', 'peer'] }, agents)
  f.posts.length = 0
  await f.cmd('retry', 'retry', { taskId })
  await f.app.idle()
  assert.equal(f.task().text, '接手后完成')
  assert.equal(f.posts.length, 2)
  assert.match(f.posts[0], /已改派给other/)
  f.posts.forEach(protectedNotice)
})

test('连续验收后再修订或复核确认原稿，双向关联的后继任务沿用最近有效裁定', async t => {
  const f = await fixture(t)
  await f.app.idle()
  await f.cmd('accept', 'ok', { taskId, version: 'v2' })
  const revised = await f.cmd('revise', 'manual', { taskId, version: 'v2', text: '补充明细' }) as { taskId: string }
  assert.notEqual(revised.taskId, taskId)
  assert.equal(f.task(revised.taskId).revisionDecision, rule)
  assert.match(f.posts.at(-1)!, /已入库数量.*已保存修订版 v3/)
  const accepted = { taskId: revised.taskId, version: 'v3' }
  await f.cmd('accept', 'ok3', accepted)
  const review = await f.cmd('openDispute', 'challenge', { ...accepted, issue: '复核明细' }) as {
    taskId: string, disputeId: string
  }
  assert.equal(f.task(review.taskId).revisionDecision, rule)
  await f.cmd('resolveDispute', 'keep', { disputeId: review.disputeId, decision: '明细无误', needsRevision: false })
  assert.equal(f.task(review.taskId).revisionDecision, rule)
  assert.match(f.posts.at(-1)!, /已入库数量.*分歧已解决/)
  assert.doesNotMatch(f.posts.join('\n'), /旧口径|发车量|A-1948/)
})

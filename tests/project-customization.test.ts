import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { validateSettings, workLog } from '../src/host/config.ts'
import { HostDuplicates } from '../src/host/duplicates.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Conversation, Settings } from '../src/shared/api.ts'

const minute = 60_000
const room: Conversation = {
  id: 'reports', ownerId: 'owner', title: '月报', kind: 'project', agentIds: ['manager', 'writer'],
  managerId: 'manager', memberIds: ['owner', 'peer'], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: room.ownerId, ownerName: '群主', shared: false, manager: id === room.managerId,
}))
const step = { id: 'first', title: '核对月报销售额', assigneeId: 'writer' }

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}) {
  let now = 0
  let settings = validateSettings({
    workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'reviewer', roles: ['review'], effort: 'low' },
  })
  const update = (changes: Settings['customization']) => {
    settings = { ...settings, customization: { ...settings.customization, ...changes } }
  }
  const store = new SqliteStore()
  const service = new ProjectService(store, { now: () => now })
  const posts: string[] = []
  const app = new ProjectAutomation(store, {
    accountId: room.ownerId, workspace: '', now: () => now, settings: () => settings, generate: async () => '已核对',
    post: async (_, text, _agent, clientId) => {
      posts.push(text)
      return { id: 'post-' + posts.length, clientId: clientId! }
    },
    ...options,
  })
  app.ensure(room, roster)
  t.after(async () => { app.stop(); await app.idle(); store.close() })
  return {
    app, store, service, update, posts, settings: () => settings, group: () => service.getGroup(room.id),
    send: (id: string, text: string, replyTo?: string) => app.observe(room.id, { id, authorId: room.ownerId, text, replyTo }),
    reviewAt: (time: number) => { now = time; return app.review(room.id) },
  }
}

test('并发数上调后可以超过默认六项，下调后已有任务不中断且不提前补位', async t => {
  const steps = Array.from({ length: 9 }, (_, i) => ({ ...step, id: 'task-' + i }))
  const gates = steps.map(() => Promise.withResolvers<string>())
  const signals: AbortSignal[] = []
  const f = fixture(t, { generate: async ({ signal }) => {
    signals.push(signal)
    return gates[signals.length - 1].promise
  } })
  try {
    f.update({ concurrency: 2 })
    await f.app.command('project.plan', { conversationId: room.id, requestId: 'batch', steps })
    await turn()
    assert.equal(signals.length, 2)
    f.update({ concurrency: 8 })
    f.app.recover()
    await turn()
    assert.equal(signals.length, 8)
    f.update({ concurrency: 1 })
    f.app.recover()
    assert.ok(signals.every(signal => !signal.aborted))
    for (const gate of gates.slice(0, 7)) gate.resolve('先完成')
    await turn()
    assert.equal(f.group().tasks.filter(task => task.status === 'submitted').length, 7)
    assert.equal(signals.length, 8)
    gates[7].resolve('最后一项在途任务完成')
    await turn()
    assert.equal(signals.length, 9)
  } finally { for (const gate of gates) gate.resolve('已核对') }
  await f.app.idle()
  assert.ok(f.group().tasks.every(task => task.status === 'submitted'))
})

test('专用并发限制优先于个人设置，并且在多个项目群之间共用', async t => {
  const release = Promise.withResolvers<string>()
  const started: string[] = [], limits: number[] = []
  const f = fixture(t, {
    concurrency: 2,
    reviewDuplicates: async scheduler => { limits.push(scheduler.stats(room.ownerId).concurrency) },
    generate: async ({ conversationId }) => { started.push(conversationId); return release.promise },
  })
  const other = { ...room, id: 'annual', managerId: 'manager2', agentIds: ['manager2', 'writer'] }
  f.app.ensure(other, [{ ...roster[0], id: 'manager2' }, roster[1]])
  const plan = (conversationId: string, ids: string[]) => f.app.command('project.plan', {
    conversationId, requestId: 'plan-' + conversationId, steps: ids.map(id => ({ ...step, id })),
  })
  try {
    f.update({ concurrency: 1 })
    await plan(room.id, ['a'])
    f.update({ concurrency: 16 })
    await plan(other.id, ['b', 'c'])
    await turn()
    assert.deepEqual(started, [room.id, other.id])
    assert.deepEqual(limits, [2, 2])
  } finally { release.resolve('已核对') }
  await f.app.idle()
  assert.deepEqual(started, [room.id, other.id, other.id])
})

test('未点名的问题按最新跟进时间提问，等待授权期间延长时间也生效', async t => {
  let authorizations = 0
  const f = fixture(t, { authorize: async () => { authorizations++; return true } })
  await f.send('intro', '你好')
  await f.send('question', '把那份报告改成英文')
  f.update({ followUpMinutes: 1 })
  authorizations = 0
  await f.reviewAt(minute - 1)
  assert.equal(authorizations, 0)
  const pending = f.reviewAt(minute)
  f.update({ followUpMinutes: 5 })
  await pending
  assert.equal(authorizations, 1)
  assert.equal(f.group().requests.at(-1)?.status, 'open')
  await f.reviewAt(5 * minute - 1)
  assert.equal(authorizations, 1)
  await f.reviewAt(5 * minute)
  assert.equal(f.group().requests.at(-1)?.questionAt, 5 * minute)
  assert.equal(f.posts.length, 2)
})

test('执行中任务按跟进时间提醒，临期提前量单独设置，均只提醒一次', async t => {
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<string>()
  const f = fixture(t, { generate: async () => { started.resolve(); return result.promise } })
  try {
    await f.app.command('project.plan', { conversationId: room.id, requestId: 'plan', steps: [{ ...step, dueAt: 14 * minute }] })
    await started.promise
    f.update({ followUpMinutes: 1, deadlineMinutes: 12 })
    await f.reviewAt(minute - 1)
    assert.equal(f.group().tasks[0].nudgedAt, undefined)
    await f.reviewAt(minute)
    assert.equal(f.group().tasks[0].nudgedAt, minute)
    await f.reviewAt(2 * minute - 1)
    assert.equal(f.group().tasks[0].riskReportedAt, undefined)
    await f.reviewAt(2 * minute)
    await f.reviewAt(2 * minute)
    assert.equal(f.group().tasks[0].riskReportedAt, 2 * minute)
    assert.equal(f.posts.filter(p => p.includes('说明当前进度')).length, 1)
    assert.equal(f.posts.filter(p => p.includes('核实交期')).length, 1)
  } finally { result.resolve('已核对') }
})

test('正式交付任务在已验收但缺少交付回执时仍按最新提前量提醒', async t => {
  const f = fixture(t)
  const task = { ...step, formal: true, dueAt: 5 * minute }
  const report = { version: 'v1', evidence: '已核对原表', result: '月报' }
  f.service.publishPlan(room.id, room.ownerId, { steps: [task] })
  f.service.claimTask(room.id, task.id, task.assigneeId)
  f.service.submitTask(room.id, task.id, task.assigneeId, report)
  f.service.acceptTask(room.id, task.id, room.ownerId, report.version, '已验收')
  f.update({ deadlineMinutes: 1 })
  await f.reviewAt(3 * minute)
  assert.equal(f.posts.length, 0)
  f.update({ deadlineMinutes: 2 })
  await f.reviewAt(3 * minute)
  assert.equal(f.group().tasks[0].riskReportedAt, 3 * minute)
  assert.equal(f.posts.length, 1)
})

test('补充信息到期才送审，丢失回执也要等满配置的回看间隔才重试', async t => {
  let reviews = 0
  const retries: string[] = []
  const f = fixture(t, {
    reviewClarifications: async () => { reviews++; return ['scope'] },
    post: async (_, _text, _agent, clientId, replyTo) => {
      if (!replyTo) return { id: 'initial', clientId: clientId! }
      retries.push(clientId!)
      if (retries.length === 1) throw new Error('offline')
      return { id: 'sent', clientId: clientId! }
    },
  })
  await f.send('question', '@管理员 把那份报告改成英文。')
  await f.send('detail', '今年的销售报告。', 'initial')
  f.update({ reviewMinutes: 2 })
  await f.reviewAt(2 * minute - 1)
  assert.equal(reviews, 0)
  await f.reviewAt(2 * minute)
  assert.equal(reviews, 1)
  assert.equal(f.group().lastReview, 2 * minute)
  assert.equal(f.group().requests[0].supplementChecks?.[0].retryAt, 4 * minute)
  await f.reviewAt(4 * minute - 1)
  assert.equal(retries.length, 1)
  await f.reviewAt(4 * minute)
  assert.equal(f.group().requests[0].supplementChecks?.[0].postId, 'sent')
  assert.equal(retries[1], retries[0])
  assert.equal(reviews, 1)
})

test('回看过程中延长间隔，旧的审查结果不会提前发布', async t => {
  const eligibility: boolean[] = []
  const f = fixture(t, {
    reviewClarifications: async ({ current }) => {
      if (!eligibility.length) f.update({ reviewMinutes: 4 })
      eligibility.push(current())
      return ['scope']
    },
  })
  await f.send('question', '@管理员 把那份报告改成英文。')
  await f.send('detail', '今年的销售报告。', 'post-1')
  f.update({ reviewMinutes: 1 })
  await f.reviewAt(minute)
  assert.deepEqual(eligibility, [false])
  assert.equal(f.group().needsReview, true)
  assert.equal(f.posts.length, 1)
  await f.reviewAt(4 * minute)
  assert.deepEqual(eligibility, [false, true])
  assert.equal(f.group().lastReview, 4 * minute)
  assert.equal(f.posts.length, 2)
})

test('同轮相似任务严格超过阈值才自动或手动审查，期间提高阈值不再生成报告', async t => {
  let host: HostDuplicates
  const reviews: Promise<void>[] = []
  const f = fixture(t, {
    reviewDuplicates: (scheduler, round) => {
      const job = host.review(scheduler, round)
      reviews.push(job)
      return job
    },
  })
  let calls = 0
  host = new HostDuplicates(f.store, {
    accountId: room.ownerId, settings: f.settings, canRun: () => true, authorize: async () => true,
    modelPort: { fetch: async () => {
      if (++calls === 1) f.update({ duplicateThreshold: 2 })
      const content = JSON.stringify({ suspects: ['first', 'second'], reason: '要求核对同一份月报' })
      return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
    } },
  })
  t.after(() => host.close())
  const plan = async (id: string) => {
    await f.app.command('project.plan', { conversationId: room.id, requestId: 'plan-' + id, steps: [{ ...step, id }] })
    await f.app.idle()
    await Promise.all(reviews)
  }
  const check = (requestId: string) =>
    f.app.command('project.reviewDuplicates', { conversationId: room.id, requestId, confirmed: true })
  f.update({ duplicateThreshold: 1 })
  await plan('first')
  assert.equal(calls, 0)
  await plan('second')
  assert.equal(calls, 1)
  assert.deepEqual(workLog(f.store), [])
  assert.deepEqual(await check('equal'), { status: 'none' })
  f.update({ duplicateThreshold: 1 })
  assert.deepEqual(await check('above'), { status: 'requested' })
  await Promise.all(reviews)
  assert.deepEqual(await check('finished'), { status: 'reported' })
  assert.equal(workLog(f.store).length, 1)
})

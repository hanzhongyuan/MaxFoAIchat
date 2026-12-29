import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'book', ownerId: 'owner', title: '双语月报', kind: 'project', managerId: 'manager',
  agentIds: ['writer', 'editor', 'manager'], memberIds: ['owner'],
  unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, role: id, name: id, ownerId: room.ownerId, ownerName: '群主', shared: true, manager: id === room.managerId,
}))
const first = { id: 'draft', title: '市场数据', assigneeId: 'writer' }
const second = { id: 'summary', title: '撰写汇总', assigneeId: 'editor', dependsOn: ['draft'] }

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}) {
  const db = new SqliteStore()
  let clock = 100
  const app = new ProjectAutomation(db, {
    accountId: room.ownerId, workspace: '', now: () => clock, post: async () => {},
    generate: async input => '候选稿 ' + input.taskId, ...options,
  })
  app.ensure(room, roster)
  t.after(async () => {
    app.stop()
    await app.idle()
    db.close()
  })
  return {
    app,
    advance() { return clock += 180000 },
    task(id = 'draft') { return app.view(room.id)!.tasks.find(task => task.id === id)! },
    cmd(action: string, requestId: string, input: Input) {
      return app.command('project.' + action, { conversationId: room.id, requestId, ...input })
    },
  }
}

test('规划按发布顺序列出并行与依赖工作，裁定只进入当时受影响任务，撤销与历史可交接', async t => {
  const f = fixture(t)
  await f.cmd('setPlanReview', 'on', { enabled: true, confirmed: true })
  await f.cmd('plan', 'month', { steps: [first, second, { ...first, id: 'independent' }] })
  assert.deepEqual(f.task('summary').plan, {
    id: 'month', title: room.title, status: 'review', position: 2, size: 3,
    goalVersion: 1, publishedAt: 100, attempt: 1, changes: [],
  })
  await f.cmd('approvePlan', 'allow', { planId: 'month', goalVersion: 1, confirmed: true })
  await f.app.idle()
  assert.equal(f.task().plan!.status, 'published')
  assert.equal(f.task('summary').status, 'waiting')
  assert.deepEqual(f.task('summary').dependsOn, ['draft'])
  await f.cmd('proposeGoal', 'chinese', { goal: '中文月报', affected: ['draft'], baseVersion: 1 })
  assert.deepEqual(f.task().plan!.changes.map(c => c.kind), ['plan'])
  f.advance()
  await f.cmd('decideGoal', 'rule', { ids: ['chinese'], goal: '中文月报', expectedVersion: 1, keep: ['draft'] })
  assert.equal(f.task('summary').status, 'cancelled')
  const goal = f.task().plan!.changes.at(-1)!
  assert.match(goal.text, /v1 → v2.*双语月报.*中文月报/)
  assert.equal(goal.at, 180100)
  assert.deepEqual(f.task('summary').plan!.changes.map(c => c.kind), ['plan', 'cancel', 'goal'])
  assert.deepEqual(f.task('independent').plan!.changes.map(c => c.kind), ['plan'])
  await f.cmd('plan', 'next', { steps: [{ ...first, id: 'new', dependsOn: ['draft'] }] })
  assert.equal(f.task('new').plan!.goalVersion, 2)
  assert.deepEqual(f.task('new').plan!.changes, [])
  const other = fixture(t)
  other.app.restore(room.id, JSON.parse(JSON.stringify(f.app.snapshot(room.id))))
  for (const id of ['draft', 'summary', 'independent', 'new']) {
    assert.deepEqual(other.task(id).plan, f.task(id).plan)
  }
})

test('同标题任务保持独立，原任务内返工与另建修订有不同的变更记录', async t => {
  const f = fixture(t)
  await f.cmd('plan', 'month', { steps: [first, { ...first, id: 'parallel' }] })
  await f.app.idle()
  await f.cmd('revise', 'amend', { taskId: first.id, text: '本期记录修订' })
  assert.deepEqual(f.task().plan!.changes.map(c => c.kind), ['rework'])
  assert.equal(f.task().plan!.attempt, 2)
  await f.cmd('accept', 'accept', { taskId: first.id })
  const revision = await f.cmd('revise', 'replace', { taskId: first.id, text: '已验收后修订' }) as { taskId: string }
  assert.equal(f.task().plan!.successorTaskId, revision.taskId)
  assert.equal(f.task(revision.taskId).plan!.previousTaskId, first.id)
  assert.deepEqual(f.task().plan!.changes.map(c => c.kind), ['rework', 'revision'])
  assert.deepEqual(f.task(revision.taskId).plan!.changes.map(c => c.kind), ['revision'])
  assert.deepEqual(f.task('parallel').plan!.changes, [])
})

test('改版后原依赖图可回看，后继任务指向新版输入', async t => {
  const f = fixture(t)
  await f.cmd('plan', 'month', { steps: [first, second] })
  await f.app.idle()
  await f.cmd('accept', 'accept', { taskId: first.id })
  await f.app.idle()
  await f.cmd('accept', 'summary-accept', { taskId: second.id })
  await f.cmd('revise', 'fix', { taskId: first.id, text: '修订市场数据' })
  const fixed = f.task().plan!.successorTaskId!
  await f.cmd('accept', 'accept-fix', { taskId: fixed })
  await f.cmd('revise', 'update', { taskId: second.id, text: '基于新数据汇总' })
  const revised = f.task(f.task(second.id).plan!.successorTaskId!)
  assert.deepEqual(f.task(second.id).dependsOn, [first.id])
  assert.deepEqual(revised.dependsOn, [fixed])
  assert.match(revised.plan!.changes[0].text, /更新 1 项前置成果/)
})

test('执行进展不冒充方案变更，改派来自确认后的真实记录', async t => {
  const work = Promise.withResolvers<string>()
  const f = fixture(t, { generate: async call => call.agentId === 'writer' ? work.promise : '已完成' })
  try {
    await f.cmd('plan', 'month', { steps: [first] })
    assert.equal(f.task().status, 'running')
    const nudgedAt = f.advance()
    await f.app.review(room.id)
    assert.deepEqual(f.task().plan!.changes, [])
    await f.cmd('reassign', 'change', {
      taskId: first.id, expectedAssigneeId: 'writer', assigneeId: 'editor',
      attempt: 1, nudgedAt, confirmed: true, reason: '原执行者暂不可用',
    })
    const [change] = f.task().plan!.changes
    assert.deepEqual([change.kind, change.from, change.to, change.at], ['reassign', 'writer', 'editor', nudgedAt])
  } finally {
    work.resolve('已交接')
  }
})

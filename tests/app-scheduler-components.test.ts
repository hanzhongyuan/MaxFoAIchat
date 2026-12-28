import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type SchedulerComponent } from '../src/app/automation/index.ts'
import { taskKey } from '../src/app/automation/contracts.ts'
import { receipts } from '../src/app/automation/transfer.ts'
import { TaskScheduler } from '../src/harness/tasks/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'owner'
const room: Conversation = {
  id: 'annual', kind: 'project', title: '年报', ownerId: owner, managerId: 'manager',
  memberIds: [owner], agentIds: ['writer', 'manager'], archived: false,
  unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agents: Agent[] = [{ id: 'writer', name: '小程', role: '撰稿', ownerId: owner, ownerName: '张', shared: false }]
const scan: SchedulerComponent = { implementation: 'scan', generation: 0 }
const priority: SchedulerComponent = { implementation: 'priority', generation: 1 }
const restored: SchedulerComponent = { implementation: 'scan', generation: 2 }
const source = { id: 'source', title: '销售额', assigneeId: 'writer' }
const draft = { id: 'draft', title: '汇总报告', assigneeId: 'writer', dependsOn: [source.id] }

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'app-scheduler-'))
  const calls: string[] = []
  function open() {
    const store = SqliteStore.forAccount(dir.path, owner)
    const app = new ProjectAutomation(store, {
      accountId: owner, workspace: dir.path, concurrency: 1, now: () => 100, post: async () => {},
      generate: async ({ taskId }) => { calls.push(taskId); return '候选 ' + taskId },
      ...options,
    })
    app.ensure(room, agents)
    const scheduler = new TaskScheduler(store, { scopeId: room.id, now: () => 100, authorize: () => true,
      canRelease: (task, checkpoint) => task.id === 'other' && checkpoint === 'stopped' })
    return { store, app, scheduler }
  }
  let instance = open()
  async function close() {
    instance.app.stop()
    await instance.app.idle()
    instance.store.close()
  }
  t.after(async () => { await close(); dir.remove() })
  return {
    get app() { return instance.app }, get store() { return instance.store }, get scheduler() { return instance.scheduler },
    calls, component: () => instance.app.schedulerComponent(room.id),
    replace: (expected = scan, next = priority) => instance.store.transaction(() =>
      instance.app.replaceSchedulerComponent(instance.store, room.id, expected, next)),
    command: (action: string, requestId: string, fields: Input = {}) =>
      instance.app.command('project.' + action, { conversationId: room.id, requestId, ...fields }),
    async restart() {
      await close()
      instance = open()
      instance.app.recover()
      await instance.app.idle()
    },
  }
}

test('P24 · 在真实领取路径切换计划顺序和最早截止优先，同期稳定排序且依赖不能抢跑', async t => {
  const f = fixture(t)
  assert.deepEqual(f.component(), scan)
  const plan = async (prefix: string) => {
    const steps = [
      { id: prefix + 'none' }, { id: prefix + 'later', dueAt: 300 },
      { id: prefix + 'first', dueAt: 200 }, { id: prefix + 'second', dueAt: 200 },
      { id: prefix + 'blocked', dueAt: 150, dependsOn: [prefix + 'first'] },
    ].map(step => ({ ...source, ...step }))
    await f.command('plan', prefix, { steps })
    await f.app.idle()
    assert.deepEqual(f.app.view(room.id)!.tasks.slice(-5).map(task => task.id), steps.map(step => step.id))
    assert.equal(f.app.view(room.id)!.tasks.at(-1)!.status, 'waiting')
    return f.calls.splice(0)
  }
  assert.deepEqual(await plan('a'), ['anone', 'alater', 'afirst', 'asecond'])
  const checkpoint = f.app.snapshot(room.id)
  f.replace()
  assert.deepEqual(f.app.snapshot(room.id), checkpoint)
  await f.restart()
  assert.deepEqual(f.component(), priority)
  assert.deepEqual(await plan('b'), ['bfirst', 'bsecond', 'blater', 'bnone'])
  await f.command('accept', 'reviewed', { taskId: 'bfirst' })
  await f.app.idle()
  assert.deepEqual(f.calls.splice(0), ['bblocked'])
  f.replace(priority, restored)
  await f.restart()
  assert.deepEqual(f.component(), restored)
  assert.deepEqual(await plan('c'), ['cnone', 'clater', 'cfirst', 'csecond'])
})

test('P24 · 只在同一账号事务按当前代切换，回滚和换机都不继承未授权的激活状态', async t => {
  const f = fixture(t)
  const remote = fixture(t)
  assert.throws(() => f.app.replaceSchedulerComponent(f.store, room.id, scan, priority), /事务/)
  assert.throws(() => remote.store.transaction(() =>
    f.app.replaceSchedulerComponent(remote.store, room.id, scan, priority)), /账号/)
  assert.throws(() => f.replace(scan, restored), /版本/)
  assert.throws(() => f.replace(scan, { ...priority, generation: 2 }), /版本/)
  assert.throws(() => f.replace(scan, { ...priority, implementation: 'unknown' } as unknown as SchedulerComponent), /版本/)
  assert.throws(() => f.store.transaction(() => {
    f.replace()
    assert.deepEqual(f.component(), priority)
    throw new Error('记忆试启动失败')
  }), /试启动/)
  assert.deepEqual(f.component(), scan)
  f.replace()
  assert.throws(() => f.replace(), /已变化/)
  await f.command('plan', 'plan', { steps: [source] })
  await f.app.idle()
  await assert.rejects(f.command('replaceSchedulerComponent', 'ui', { taskId: source.id, ...restored }), /未知/)
  assert.deepEqual(f.component(), priority)
  f.app.ensure({ ...room, id: 'another', managerId: 'another-manager' }, agents)
  assert.deepEqual(f.app.schedulerComponent('another'), scan)
  await f.app.suspendForTransfer(room.id)
  assert.throws(() => f.replace(priority, restored), /交接/)
  remote.app.restore(room.id, f.app.snapshot(room.id))
  assert.deepEqual(remote.component(), scan)
  await remote.command('close', 'close', { checklist: await remote.command('checklist', 'inspect') })
  assert.throws(() => remote.replace(), /结项/)
})

test('P24 · 切换前逐条核对暂停与已消费的批准，重启后保留原回执并复核调度授权', async t => {
  let authorized = true
  const f = fixture(t, { authorize: async () => authorized })
  await f.command('plan', 'plan', { steps: [source, draft] })
  await f.app.idle()
  const taskId = draft.id
  const { pauseId } = await f.command('pause', 'stop', { taskId, waits: ['material', 'approval'] }) as { pauseId: string }
  const evidence = { taskId, pauseId, revision: 1, kind: 'approval' }
  const approved = await f.command('satisfy', 'approval', evidence)
  const before = f.app.snapshot(room.id)
  assert.throws(() => f.store.transaction(() => {
    f.store.delete(receipts, taskKey(room.id, 'approval'))
    f.replace()
  }), /暂停确认与命令回执不符/)
  assert.deepEqual(f.component(), scan)
  f.replace()
  await f.restart()
  assert.deepEqual(f.app.snapshot(room.id), before)
  assert.deepEqual(await f.command('satisfy', 'approval', evidence), approved)
  await f.command('satisfy', 'copy', evidence)
  await f.command('accept', 'source-ok', { taskId: source.id })
  await f.command('satisfy', 'material', { ...evidence, kind: 'material' })
  assert.deepEqual(f.calls, [source.id])
  const release = () => f.command('satisfy', 'manual', { ...evidence, kind: 'manual' })
  authorized = false
  await assert.rejects(release(), /调度资格/)
  assert.deepEqual(f.scheduler.get(taskId, owner).waits.map(row => row.id), ['manual'])
  authorized = true
  await Promise.all([release(), release()])
  await f.app.idle()
  assert.deepEqual(f.calls, [source.id, draft.id])
  assert.deepEqual(f.scheduler.get(taskId, owner).conditions.map(row => row.id), ['approval', 'material', 'manual'])
})

test('P24 · 同机替换允许尚未匹配的早到凭据，重启后按原工作号只消费一次', async t => {
  const f = fixture(t)
  await f.command('plan', 'plan', { steps: [source, draft] })
  await f.app.idle()
  const { workId, revision, inputRevision, assignmentRev } = f.scheduler.get(draft.id, owner)
  const wait = { id: 'proof', step: 'review', operationId: 'source-check', revision: 1 }
  const early = { id: 'approval', wait, revision, inputRevision, assignmentRev, proof: 'review-proof' }
  f.scheduler.recordCondition(draft.id, owner, early)
  assert.throws(() => f.app.snapshot(room.id), /Unconsumed/)
  const before = f.scheduler.exportState(owner)
  f.replace()
  await f.restart()
  assert.deepEqual(f.scheduler.exportState(owner), before)
  f.scheduler.pause(draft.id, owner, wait)
  f.scheduler.recordCondition(draft.id, owner, early)
  const after = f.scheduler.pause(draft.id, owner, wait)
  assert.equal(after.workId, workId)
  assert.deepEqual(after.released, [wait])
  assert.equal(after.conditions.length, 1)
  assert.deepEqual(after.waits, [])
  await f.command('accept', 'source-ok', { taskId: source.id })
  await f.app.idle()
  assert.deepEqual(f.calls, [source.id, draft.id])
})

test('P24 · 旧生成器尚未退出或公开状态仍有运行票据时不切换', async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  const f = fixture(t, { generate: () => { started.resolve(); return release.promise } })
  try {
    await f.command('plan', 'plan', { steps: [source] })
    await started.promise
    assert.throws(() => f.replace(), /在途/)
    await f.command('pause', 'pause', { taskId: source.id })
    assert.throws(() => f.replace(), /在途/)
  } finally { release.resolve('迟到的回答') }
  await f.app.idle()
  const { scheduler } = f
  scheduler.dispatch({ requestId: 'other', sourceId: owner, roundId: 'other',
    tasks: [{ id: 'other', requirement: '在途任务', assignee: 'writer' }] })
  const ticket = scheduler.claim('other', 'writer', 'run')
  scheduler.pause('other', owner, { id: 'stop', revision: 1 })
  assert.equal(scheduler.get('other', owner).status, 'PAUSED')
  assert.throws(() => f.replace(), /Quiesce/)
  assert.deepEqual(f.component(), scan)
  scheduler.stopped('other', owner, ticket.attempt, 'stopped')
  assert.throws(() => f.replace(), /调度清单/)
})

test('P24 · 异步审查尚未落库时不阻塞派工，但必须等它结束后才能替换调度器', async t => {
  const reviewing = Promise.withResolvers<void>()
  const completed = Promise.withResolvers<void>()
  const f = fixture(t, { reviewDuplicates: async () => { reviewing.resolve(); await completed.promise } })
  try {
    await f.command('plan', 'plan', { steps: [source] })
    await reviewing.promise
    await f.app.idle()
    assert.deepEqual(f.calls, [source.id])
    assert.throws(() => f.replace(), /在途/)
    assert.deepEqual(f.component(), scan)
  } finally { completed.resolve() }
  await new Promise<void>(resolve => setImmediate(resolve))
  f.replace()
  assert.deepEqual(f.component(), priority)
})

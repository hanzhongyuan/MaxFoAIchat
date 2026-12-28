import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { hash } from '../src/app/automation/contracts.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import type { ChatAgent } from '../src/cloud/chat/types.ts'
import { TaskScheduler, type Task } from '../src/harness/tasks/index.ts'
import { bucket } from '../src/harness/tasks/contracts.ts'
import { attachmentEvidence } from '../src/host/attachments.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { Rooms } from '../src/host/rooms.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input, Settings } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'report', title: '月报', kind: 'project', ownerId: 'owner', managerId: 'manager',
  agentIds: ['first', 'next', 'manager', 'guest'], memberIds: ['owner', 'peer'],
  unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, ownerId: id === 'guest' ? 'peer' : room.ownerId,
  manager: id === 'manager', role: id, ownerName: '成员', shared: true,
}))
const step = { id: 'draft', title: '月报说明', assigneeId: 'first' }
const reason = '已查证原执行者缺少条件，勿公开本条核实记录'

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}, store = new SqliteStore(':memory:')) {
  let clock = 100
  const now = () => clock
  const calls: Generation[] = []
  const posts: { text: string, agentId?: string, messageId?: string }[] = []
  const first = Promise.withResolvers<string>()
  const config: AutomationOptions = {
    accountId: room.ownerId, workspace: '', now, ...options,
    post: async (id, text, agentId, messageId) => {
      posts.push({ text, agentId, messageId })
      await options.post?.(id, text, agentId, messageId)
    },
    generate: async input => {
      const initial = !calls.some(call => call.taskId === input.taskId)
      calls.push(input)
      if (initial && input.agentId === 'first' && input.taskId !== 'source') return first.promise
      return options.generate ? options.generate(input) : '已复核的新稿'
    },
  }
  const app = new ProjectAutomation(store, config)
  app.ensure(room, roster)
  const service = new ProjectService(store, { now })
  // Even a caller authorized for scheduler operations must present a live ticket.
  const scheduler = new TaskScheduler(store, { scopeId: room.id, now, authorize: () => true })
  const task = (id = step.id) => app.view(room.id)!.tasks.find(row => row.id === id)!
  const cmd = (action: string, requestId: string, input: Input = {}) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...input })
  const plan = () => cmd('plan', 'plan', { steps: [step] })
  const followUp = async () => { clock += 180000; await app.review(room.id) }
  const request = (id = step.id) => ({
    taskId: id, expectedAssigneeId: 'first', attempt: 1, nudgedAt: now(), assigneeId: 'next', confirmed: true, reason,
  })
  const ticket = () => store.get<Task>(bucket(room.id, 'tasks'), step.id)!.ticket!
  t.after(async () => {
    app.stop()
    first.resolve('原执行者迟到的候选')
    await app.idle()
    store.close()
  })
  return { app, task, cmd, service, scheduler, plan, calls, posts, first, followUp, request, ticket }
}

function settingsFor(port: number): Settings {
  return {
    workspace: '', notifications: false, retryCount: 0, retentionDays: 0, skillDepth: 1,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:' + port + '/v1',
      model: 'desk-default', effort: 'medium', roles: ['chat'] },
  }
}

async function modelReceiver(t: TestContext, port: number) {
  const store = new SqliteStore(':memory:')
  const settings = settingsFor(port)
  const models = new TaskModels(store, room.ownerId)
  const calls: { model: string, reasoning_effort: string }[] = []
  const brain = new Intelligence(store, {
    accountId: room.ownerId, deviceId: randomUUID(), agents: () => roster, settings: () => settings,
    canRun: () => true, memory: async () => [],
    modelPort: { fetch: async (_url, init) => {
      const { model, reasoning_effort } = JSON.parse(String(init?.body))
      calls.push({ model, reasoning_effort })
      return Response.json({ choices: [{ message: { role: 'assistant', content: '已核验' }, finish_reason: 'stop' }] })
    } },
  })
  await brain.start()
  const app = new ProjectAutomation(store, {
    accountId: room.ownerId, workspace: '', post: async () => {},
    taskModelRevision: (id, task) => models.revision(id, task, settings),
    restoreTaskModel: (id, task, expected, reassigned) => models.restore(id, task, expected, reassigned, settings),
    generate: input => brain.answer({ scopeId: input.conversationId, actorId: input.agentId, taskId: input.taskId,
      prompt: input.prompt, requestId: input.runId }, input.signal),
  })
  app.ensure(room, roster)
  const task = (id: string) => app.view(room.id)!.tasks.find(item => item.id === id)!
  const resume = async (taskId: string) => {
    await app.command('project.resume', {
      conversationId: room.id, requestId: randomUUID(), taskId, pauseId: task(taskId).pauseId,
    })
    await app.idle()
  }
  t.after(async () => {
    app.stop()
    await app.idle()
    await brain.close()
    store.close()
  })
  return { app, task, resume, calls, models, settings }
}

test('P12 改派只有一次，旧票不能提交进度或候选，旧调用不响应中止也不占用新任务槽位', async t => {
  const replacement = Promise.withResolvers<string>()
  t.after(() => replacement.resolve('已核对新稿'))
  const hooks: string[][] = []
  const f = fixture(t, {
    concurrency: 1, generate: async () => replacement.promise,
    onReassign: (...args) => { hooks.push(args) },
  })
  await f.plan()
  const stale = f.ticket()
  assert.equal(f.task().reassignment, undefined)
  await assert.rejects(f.cmd('reassign', 'early', f.request()), /催问/)
  await f.followUp()
  assert.deepEqual(f.task().reassignment, { attempt: 1, nudgedAt: 180100, candidates: ['next'] })
  const input = f.request()
  const submit = () => f.cmd('reassign', 'confirm', input)
  const expected = { status: 'reassigned', taskId: step.id, taskIds: [step.id] }
  assert.deepEqual(await Promise.all([submit(), submit()]), [expected, expected])
  assert.deepEqual(await submit(), expected)
  await assert.rejects(f.cmd('reassign', 'confirm', { ...input, reason: '其他原因' }), /同一请求/)
  await assert.rejects(f.cmd('reassign', 'stale', input), /重新确认/)
  assert.deepEqual(hooks, [[room.id, step.id, 'first', 'next']])
  assert.deepEqual(f.calls.map(c => c.agentId), ['first', 'next'])
  assert.ok(f.calls[0].signal.aborted)
  assert.equal(f.calls[1].signal.aborted, false)
  assert.notEqual(f.calls[0].runId, f.calls[1].runId)
  assert.equal(f.task().reassignment, undefined)
  assert.deepEqual(f.service.getGroup(room.id).tasks[0].previousAssignees, ['first'])
  assert.equal(f.scheduler.get(step.id, room.ownerId).assignmentRev, 2)
  assert.throws(() => f.service.reportProgress(room.id, step.id, 'first', '迟到进度', 1), /执行者已失效/)
  assert.throws(() => f.service.submitTask(room.id, step.id, 'first',
    { version: 'v1', result: 'old', evidence: 'old' }, 1), /执行者已失效/)
  assert.throws(() => f.scheduler.verify(stale, 'progress'), /superseded/)
  assert.throws(() => f.scheduler.saveProgress(stale, {
    id: 'late', part: 'late', inputs: [], result: { ref: 'late', version: 'v1' }, evidence: 'late',
  }), /superseded/)
  assert.throws(() => f.scheduler.submit(stale, { version: 'v1', ref: 'old' }), /superseded/)
  f.first.resolve('原执行者迟到的候选')
  await setImmediate()
  assert.equal(f.task().status, 'running')
  f.app.ensure({ ...room, agentIds: [...room.agentIds, 'third'] }, [...roster, { ...roster[0], id: 'third' }])
  assert.equal(f.task().status, 'running')
  replacement.resolve('已核对新稿')
  await f.app.idle()
  assert.equal(f.task().text, '已核对新稿')
  assert.equal(f.posts.filter(p => p.text.includes('已改派')).length, 1)
  assert.equal(f.posts.filter(p => p.agentId === 'first').length, 0)
  assert.ok(!JSON.stringify([f.posts, f.app.view(room.id), f.calls[1].prompt]).includes(reason))
})

test('P12 只改派选中的排队任务，不打断原执行者正在运行的另一项工作', async t => {
  const f = fixture(t, { concurrency: 1 })
  await f.cmd('plan', 'plan', { steps: [{ ...step, id: 'independent', title: '独立复核' }, step] })
  assert.equal(f.task().status, 'assigned')
  await f.followUp()
  assert.ok(f.task().reassignment)
  await f.cmd('reassign', 'queued', f.request())
  assert.equal(f.task().assigneeId, 'next')
  assert.equal(f.task().status, 'assigned')
  assert.equal(f.task('independent').status, 'running')
  assert.equal(f.calls[0].signal.aborted, false)
  f.first.resolve('独立复核完成')
  await f.app.idle()
  assert.equal(f.task('independent').text, '独立复核完成')
  assert.equal(f.task().text, '已复核的新稿')
  assert.deepEqual(f.calls.map(c => [c.taskId, c.agentId]), [['independent', 'first'], [step.id, 'next']])
})

test('P12 / P17 排队等待重选模型的任务不能靠改派解除待确认状态', async t => {
  const store = new SqliteStore(':memory:')
  const settings = settingsFor(11434)
  const models = new TaskModels(store, room.ownerId)
  const sent: string[] = []
  const f = fixture(t, {
    concurrency: 1,
    taskModelRevision: (id, taskId) => models.revision(id, taskId, settings),
    onReassign: (id, taskId) => models.clearAssignment(id, taskId),
    generate: async input => {
      sent.push(models.resolve(settings, models.key(input.conversationId, input.taskId)).model)
      return '已复核新稿'
    },
  }, store)
  await f.cmd('plan', 'plan', { steps: [{ ...step, id: 'running' }, step] })
  models.restore(room.id, step.id, undefined, false, settings)
  await f.followUp()
  assert.equal(f.task().status, 'assigned')
  assert.ok(f.task().reassignment)
  await f.cmd('reassign', 'queued', f.request())
  assert.ok(models.needsSelection(room.id, step.id, settings))
  assert.equal(f.task().assigneeId, 'next')
  f.first.resolve('独立任务完成')
  await f.app.idle()
  assert.equal(f.task().status, 'failed')
  assert.deepEqual(sent, [])
  models.set(room.id, step.id, {
    conversationId: room.id, taskId: step.id, confirmed: true, model: 'reselected', effort: 'high',
  }, settings)
  await f.cmd('retry', 'after-confirm', { taskId: step.id, pauseId: f.task().pauseId })
  await f.app.idle()
  assert.deepEqual(sent, ['reselected'])
})

test('P12 只接受本群已授权的其他本人智能体，主动暂停、成员变动及失效授权不能绕过', async t => {
  let permit = true
  const f = fixture(t, { authorize: async () => permit })
  await f.plan()
  await f.followUp()
  const input = f.request()
  for (const patch of [
    { assigneeId: 'peer' }, { assigneeId: 'owner' }, { assigneeId: 'first' }, { assigneeId: 'manager' },
    { assigneeId: 'guest' }, { assigneeId: 'unknown' }, { actor: 'owner' }, { confirmed: false },
    { expectedAssigneeId: 'other' }, { attempt: 2 }, { nudgedAt: 10 }, { reason: ' ' }, { reason: 'a'.repeat(1001) },
  ]) {
    await assert.rejects(f.cmd('reassign', 'invalid', { ...input, ...patch }), /请|改派/)
  }
  permit = false
  await assert.rejects(f.cmd('reassign', 'denied', input), /授权/)
  permit = true
  f.app.ensure(room, roster.filter(a => a.id !== 'next'))
  assert.deepEqual(f.task().reassignment?.candidates, [])
  await assert.rejects(f.cmd('reassign', 'removed', input), /已授权/)
  f.app.ensure(room, roster)
  await f.cmd('pausePrivate', 'pause', { taskId: step.id, privateConversationId: 'private', agentId: 'first' })
  assert.equal(f.task().reassignment, undefined)
  await assert.rejects(f.cmd('reassign', 'paused', input), /重新确认/)
  assert.equal(f.task().status, 'paused')
  assert.equal(f.calls.length, 1)
  assert.equal(f.scheduler.get(step.id, room.ownerId).assignmentRev, 1)
})

test('P12 催问和新分工必须确认送达，丢回执按原编号核对，失败不重复认领', async t => {
  const nudges: string[] = []
  const announcements: string[] = []
  const f = fixture(t, { post: async (_id, text, _actor, messageId) => {
    if (text.includes('请说明当前进度') && nudges.push(messageId!) === 1) throw new Error('unknown')
    if (text.includes('已改派') && announcements.push(messageId!) === 1) throw new Error('unknown')
  } })
  await f.plan()
  await f.followUp()
  assert.equal(f.task().reassignment, undefined)
  await assert.rejects(f.cmd('reassign', 'unsent', f.request()), /催问/)
  await f.app.review(room.id)
  await f.app.review(room.id)
  assert.equal(nudges.length, 2)
  assert.equal(nudges[1], nudges[0])
  assert.ok(f.task().reassignment)
  await f.cmd('reassign', 'confirm', f.request())
  assert.equal(f.task().status, 'failed')
  assert.equal(f.task().assigneeId, 'next')
  assert.equal(f.calls.length, 1)
  f.first.resolve('旧稿')
  await f.app.idle()
  await f.cmd('retry', 'retry', { taskId: step.id, pauseId: f.task().pauseId })
  await f.app.idle()
  assert.equal(announcements.length, 2)
  assert.equal(announcements[1], announcements[0])
  assert.deepEqual(f.calls.map(c => c.agentId), ['first', 'next'])
  assert.equal(f.task().text, '已复核的新稿')
})

test('P12 事务回滚保留原执行资格，已有部分进度须先复核，不能重做', async t => {
  const f = fixture(t, { onReassign() { throw new Error('授权更新未完成') } })
  await f.plan()
  await f.followUp()
  const original = f.ticket()
  await assert.rejects(f.cmd('reassign', 'fail', f.request()), /授权更新未完成/)
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal(f.task().assigneeId, 'first')
  assert.equal(f.service.getGroup(room.id).tasks[0].unavailable, undefined)
  assert.deepEqual(f.ticket(), original)
  f.scheduler.saveProgress(original, {
    id: 'proof', part: 'section-1', inputs: [], result: { ref: 'existing', version: 'v1' }, evidence: 'saved',
  })
  assert.equal(f.task().reassignment, undefined)
  await assert.rejects(f.cmd('reassign', 'refused', f.request()), /重新确认/)
  assert.equal(f.scheduler.get(step.id, room.ownerId).progress[0].result.ref, 'existing')
  assert.equal(f.calls.length, 1)
})

test('P12 催问后补报的外发进度不等于缺工，下一轮催问也不能替代原操作核对', async t => {
  const f = fixture(t)
  await f.plan()
  await f.followUp()
  const old = f.request()
  f.service.reportProgress(room.id, step.id, 'first', '已提交，等待外部回执', old.attempt)
  await assert.rejects(f.cmd('reassign', 'stale', old), /重新确认/)
  await f.followUp()
  assert.equal(f.task().reassignment, undefined)
  await assert.rejects(f.cmd('reassign', 'blocked', f.request()), /重新确认/)
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal(f.calls.length, 1)
})

test('P12 复核授权时先收到旧候选，保留该稿和验收结论，不再派工', async t => {
  let gate: ReturnType<typeof Promise.withResolvers<boolean>> | undefined
  const f = fixture(t, { authorize: async (_, kind) => kind === 'dispatch' && gate ? gate.promise : true })
  await f.plan()
  await f.followUp()
  const input = f.request()
  gate = Promise.withResolvers<boolean>()
  const confirm = f.cmd('reassign', 'confirm', input)
  f.first.resolve('已先提交的原稿')
  await setImmediate()
  assert.equal(f.task().status, 'submitted')
  gate.resolve(true)
  await assert.rejects(confirm, /重新确认/)
  await f.cmd('accept', 'accept', { taskId: step.id, version: 'v1' })
  await assert.rejects(f.cmd('reassign', 'accepted', input), /重新确认/)
  assert.equal(f.task().status, 'accepted')
  assert.equal(f.task().text, '已先提交的原稿')
  assert.equal(f.calls.length, 1)
})

test('P12 原稿已生成但提交授权还在确认时，不撤销执行者或重做', async t => {
  let checking = false
  const final = Promise.withResolvers<boolean>()
  t.after(() => final.resolve(true))
  const f = fixture(t, { authorize: async (_, kind) => checking && kind === 'generate' ? final.promise : true })
  await f.plan()
  await f.followUp()
  const input = f.request()
  assert.ok(f.task().reassignment)
  checking = true
  f.first.resolve('已生成，待核对')
  await setImmediate()
  assert.equal(f.task().status, 'running')
  assert.equal(f.task().reassignment, undefined)
  await assert.rejects(f.cmd('reassign', 'during-submit', input), /重新确认/)
  final.resolve(true)
  await f.app.idle()
  assert.equal(f.task().text, '已生成，待核对')
  assert.equal(f.calls.length, 1)
})

test('P12 两次改派回到同一执行者，旧进度和旧确认仍失效，每次均须重新催问', async t => {
  const second = Promise.withResolvers<string>()
  t.after(() => second.resolve('第二次迟交'))
  const f = fixture(t, { generate: async input => input.agentId === 'next' ? second.promise : '第三次按新资格完成' })
  await f.plan()
  const ticket = f.ticket()
  await f.followUp()
  const initial = f.request()
  await f.cmd('reassign', 'second', initial)
  assert.equal(f.task().reassignment, undefined)
  await f.followUp()
  assert.deepEqual(f.task().reassignment, { attempt: 2, nudgedAt: 360100, candidates: ['first'] })
  await f.cmd('reassign', 'third', { ...f.request(), expectedAssigneeId: 'next', assigneeId: 'first', attempt: 2 })
  assert.throws(() => f.scheduler.verify(ticket), /superseded/)
  assert.throws(() => f.service.reportProgress(room.id, step.id, 'first', '旧进度', 1), /代次失效/)
  await assert.rejects(f.cmd('reassign', 'stale', initial), /重新确认/)
  f.first.resolve('第一次的旧稿')
  second.resolve('第二次迟交')
  await f.app.idle()
  assert.equal(f.task().text, '第三次按新资格完成')
  assert.deepEqual(f.calls.map(call => call.agentId), ['first', 'next', 'first'])
  assert.deepEqual(f.calls.map(call => call.signal.aborted), [true, true, false])
  assert.deepEqual(f.service.getGroup(room.id).tasks[0].previousAssignees, ['first', 'next'])
})

test('P12 保留任务编号、交期和已验收前置版本；交接后仍保留同一回执', async t => {
  const f = fixture(t)
  await f.cmd('plan', 'plan', { steps: [
    { ...step, id: 'source', title: '已核验材料' },
    { ...step, dueAt: 10000000, dependsOn: ['source'] },
  ] })
  await f.app.idle()
  await f.cmd('accept', 'accept', { taskId: 'source', version: 'v1' })
  await f.followUp()
  const input = f.request()
  const reply = await f.cmd('reassign', 'confirm', input)
  f.first.resolve('原执行者迟到结果')
  await f.app.idle()
  assert.equal(f.task().id, step.id)
  assert.equal(f.task().dueAt, 10000000)
  assert.deepEqual(f.task().dependsOn, ['source'])
  assert.equal(f.task('source').status, 'accepted')
  assert.equal(f.calls.filter(c => c.taskId === 'source').length, 1)
  assert.match(f.calls.at(-1)!.prompt, /已验收材料 1 · v1\n已复核的新稿/)
  assert.match(f.calls.at(-1)!.prompt, /逐项复核/)
  const destination = fixture(t)
  destination.app.restore(room.id, f.app.snapshot(room.id))
  assert.equal(destination.task().assigneeId, 'next')
  assert.deepEqual(await destination.cmd('reassign', 'confirm', input), reply)
  assert.equal(destination.calls.length, 0)
})

test('P12 / P17 接回改派过的点名任务时，按原移交记录比对并撤销本机旧模型', async t => {
  const store = new SqliteStore(':memory:')
  const settings = settingsFor(11434)
  const models = new TaskModels(store, room.ownerId)
  const replacement = hash('已授权模型-乙')
  const records: unknown[][] = []
  const a = fixture(t, {
    taskModelRevision: (id, task) => models.revision(id, task, settings),
    restoreTaskModel: (...args) => { records.push(args); models.restore(...args, settings) },
  }, store)
  const b = fixture(t, {
    taskModelRevision: () => replacement,
    restoreTaskModel: (...args) => { records.push(args) },
  })
  const { taskId } = await a.cmd('direct', 'original', { agentId: 'first', text: '核对本期文字' }) as { taskId: string }
  models.set(room.id, taskId, {
    conversationId: room.id, taskId, confirmed: true, model: '已授权模型-甲', effort: 'high',
  }, settings)
  const original = models.revision(room.id, taskId, settings)!
  const move = a.app.suspendForTransfer(room.id)
  a.first.resolve('旧稿')
  await move
  const outgoing = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
  assert.deepEqual(outgoing.modelRevisions, [[taskId, original]])
  assert.ok(!JSON.stringify(outgoing).includes('已授权模型-甲'))
  settings.model.endpoint = settingsFor(11435).model.endpoint
  assert.deepEqual(a.app.snapshot(room.id), outgoing)
  b.app.restore(room.id, outgoing)
  b.app.restore(room.id, outgoing)
  assert.deepEqual(records, [[room.id, taskId, original, false]])
  assert.equal(b.task(taskId).status, 'paused')
  assert.equal(b.calls.length, 0)
  await b.cmd('resume', 'resume', { taskId, pauseId: b.task(taskId).pauseId })
  await b.followUp()
  const offer = b.task(taskId).reassignment!
  await b.cmd('reassign', 'confirm', { ...b.request(taskId), attempt: offer.attempt, nudgedAt: offer.nudgedAt })
  b.first.resolve('迟交')
  await b.app.idle()
  await b.app.suspendForTransfer(room.id)
  const incoming = b.app.snapshot(room.id)
  a.app.restore(room.id, incoming, outgoing.digest)
  assert.deepEqual(records.at(-1), [room.id, taskId, replacement, true])
  assert.equal(models.get(room.id, taskId), undefined)
  assert.ok(models.needsSelection(room.id, taskId, settings))
  assert.equal(a.task(taskId).assigneeId, 'next')
  assert.equal(a.task(taskId).sourceMessageId, 'original')
  assert.equal(a.task(taskId).text, '已复核的新稿')
  assert.equal(a.calls.length, 1)
})

for (const direct of [false, true]) {
  const mode = direct ? '同步版本相同直接恢复' : '接回原样的交接包'
  test('P17 ' + mode + '时，原机换过默认模型服务也必须先确认', async t => {
    const store = new SqliteStore(':memory:')
    const settings = settingsFor(11434)
    const models = new TaskModels(store, room.ownerId)
    const a = fixture(t, {
      taskModelRevision: (id, task) => models.revision(id, task, settings),
      restoreTaskModel: (...args) => models.restore(...args, settings),
    }, store)
    await a.plan()
    const move = a.app.suspendForTransfer(room.id)
    a.first.resolve('已停止')
    await move
    const packet = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
    settings.model.endpoint = settingsFor(11435).model.endpoint
    assert.deepEqual(a.app.snapshot(room.id), packet)
    assert.equal(models.needsSelection(room.id, step.id, settings), false)
    if (direct) a.app.recover(room.id)
    else a.app.restore(room.id, packet, packet.digest)
    assert.ok(models.needsSelection(room.id, step.id, settings))
    assert.throws(() => models.resolve(settings, models.key(room.id, step.id)), /接管后请明确选择/)
    assert.equal(a.task().status, 'paused')
  })
}

test('P17 模型摘要校验覆盖同服务、不同服务及连续接管，无默认回退或跨任务授权', async t => {
  const store = new SqliteStore(':memory:')
  const settings = settingsFor(11434)
  const models = new TaskModels(store, room.ownerId)
  const source = fixture(t, { taskModelRevision: (id, task) => models.revision(id, task, settings) }, store)
  await source.cmd('plan', 'models', { steps: [step, { ...step, id: 'other', title: '第二份说明' }] })
  await source.cmd('pause', 'stop-a', { taskId: step.id })
  await source.cmd('pause', 'stop-b', { taskId: 'other' })
  source.first.resolve('原运行已停止')
  await source.app.idle()
  const choice = { conversationId: room.id, taskId: 'other', confirmed: true, model: 'task-only', effort: 'high' }
  models.set(room.id, 'other', choice, settings)
  await source.app.suspendForTransfer(room.id)
  const packet = source.app.snapshot(room.id)
  assert.doesNotMatch(JSON.stringify(packet), /task-only|desk-default|127\.0\.0\.1/)
  const same = await modelReceiver(t, 11434)
  same.app.restore(room.id, packet)
  assert.equal(same.models.needsSelection(room.id, step.id, same.settings), false)
  assert.equal(same.models.needsSelection(room.id, 'other', same.settings), true)
  await same.resume(step.id)
  await same.resume('other')
  assert.equal(same.task(step.id).text, '已核验')
  assert.equal(same.task('other').status, 'failed')
  assert.deepEqual(same.calls, [{ model: 'desk-default', reasoning_effort: 'medium' }])
  same.models.set(room.id, 'other', choice, same.settings)
  await same.resume('other')
  assert.equal(same.task('other').text, '已核验')
  assert.deepEqual(same.calls.at(-1), { model: 'task-only', reasoning_effort: 'high' })

  const other = await modelReceiver(t, 11435)
  other.app.restore(room.id, packet)
  assert.ok(other.models.needsSelection(room.id, step.id, other.settings))
  await other.resume(step.id)
  assert.equal(other.task(step.id).status, 'failed')
  assert.equal(other.calls.length, 0)
  await other.app.suspendForTransfer(room.id)
  const next = await modelReceiver(t, 11434)
  next.app.restore(room.id, other.app.snapshot(room.id))
  await next.resume(step.id)
  assert.equal(next.calls.length, 0)
  assert.throws(() => next.models.set(room.id, step.id, {
    conversationId: room.id, taskId: step.id, confirmed: true, clear: true,
  }, next.settings), /明确选择/)
  next.models.set(room.id, step.id, { ...choice, taskId: step.id, model: 'confirmed-here' }, next.settings)
  await next.resume(step.id)
  assert.deepEqual(next.calls, [{ model: 'confirmed-here', reasoning_effort: 'high' }])
  assert.ok(next.models.needsSelection(room.id, 'other', next.settings))
})

test('P17 不接受模型配置明文、缺项及无法核对授权的接收端，旧归档不覆盖本机模型', async t => {
  const source = fixture(t, { taskModelRevision: () => undefined })
  await source.plan()
  const move = source.app.suspendForTransfer(room.id)
  source.first.resolve('已停止')
  await move
  const packet = JSON.parse(JSON.stringify(source.app.snapshot(room.id)))
  assert.deepEqual(packet.modelRevisions, [[step.id, null]])
  assert.throws(() => fixture(t).app.restore(room.id, packet), /无法核对/)
  const records: unknown[][] = []
  const target = fixture(t, { restoreTaskModel: (...args) => { records.push(args) } })
  const { digest: _, modelRevisions: _models, ...legacy } = packet
  for (const modelRevisions of [[], [['another', null]], [[step.id, 'unauthorized model']], [[step.id, null], [step.id, null]]]) {
    const tampered = { ...legacy, modelRevisions }
    assert.throws(() => target.app.restore(room.id, { ...tampered, digest: hash(tampered) }), /模型/)
    assert.equal(target.app.view(room.id)!.tasks.length, 0)
  }
  const unknownFollowUp = structuredClone(legacy)
  unknownFollowUp.links[0][1].followUp = { attempt: 1, nudgedAt: 123 }
  assert.throws(() => target.app.restore(room.id, { ...unknownFollowUp, digest: hash(unknownFollowUp) }), /催问回执/)
  target.app.restore(room.id, { ...legacy, digest: hash(legacy) })
  assert.equal(target.task().status, 'paused')
  assert.equal(records.length, 0)
  const pending = fixture(t, { restoreTaskModel: (...args) => { records.push(args) } })
  pending.app.restore(room.id, packet)
  assert.deepEqual(records, [[room.id, step.id, undefined, false]])
  assert.equal(pending.calls.length, 0)
})

test('P12 点名派工的纯文字可以改派，接手人不继承旧任务模型和原消息附件读取资格', async t => {
  const server = new SqliteStore(':memory:')
  const cloud = createCloud(server)
  const key = randomBytes(32)
  const traffic: string[] = []
  const client = new SyncClient({
    deviceId: randomUUID(), masterKey: key, openStore: () => new SqliteStore(':memory:'),
    call: async (action, input, token) => {
      traffic.push(action)
      return cloud.call(action, input, token)
    },
  })
  t.after(() => { client.expire(); server.close() })
  await client.register('owner', randomUUID())
  const rooms = new Rooms(client, await client.refresh(), key)
  const agent = (name: string) => client.call<ChatAgent>('chat.createAgent', { name, role: '复核人' })
  const first = await agent('小程')
  const next = await agent('晓衡')
  const project = await rooms.create({ kind: 'project', title: '月报', agentIds: [first.id, next.id] })
  rooms.update(await client.refresh())
  const conversationId = project.id
  const models = new TaskModels(client.store, rooms.accountId)
  let clock = 100
  const seen: string[] = []
  const replies: string[] = []
  const app = new ProjectAutomation(client.store, {
    accountId: rooms.accountId, workspace: '', now: () => clock,
    post: async () => {},
    onReassign: (id, task) => models.clearAssignment(id, task),
    generationError: error => error instanceof Error ? error.message : undefined,
    generate: async input => {
      if (input.agentId === first.id) {
        await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }))
        return '旧稿'
      }
      assert.equal(models.get(conversationId, input.taskId), undefined)
      seen.push(input.sourceMessageId!)
      await attachmentEvidence(rooms, { conversationId, actorId: input.agentId, messageId: input.sourceMessageId! })
      replies.push(input.taskId)
      return '改派的纯文字候选'
    },
  })
  app.ensure(rooms.view(project), rooms.state.agents)
  try {
    for (const attached of [false, true]) {
      const original = await rooms.send({ conversationId, requestId: randomUUID(), text: '请核对月报',
        agentId: first.id, ...(attached && { attachment: {
          name: '月报.txt', base64: Buffer.from('不能自行转交的材料').toString('base64'),
        } }),
      }, false)
      const { taskId } = await app.command('project.direct', {
        conversationId, requestId: original.id, text: original.text, agentId: first.id,
      }) as { taskId: string }
      models.set(conversationId, taskId, {
        conversationId, taskId, confirmed: true, model: 'old-only', effort: 'high',
      }, {
        workspace: '', notifications: false, retryCount: 0, retentionDays: 0, skillDepth: 1,
        model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'general', effort: 'medium', roles: ['chat'] },
      })
      const task = () => app.view(conversationId)!.tasks.find(row => row.id === taskId)!
      clock += 180000
      await app.review(conversationId)
      const { attempt, nudgedAt } = task().reassignment!
      traffic.length = 0
      await app.command('project.reassign', { conversationId, taskId, expectedAssigneeId: first.id,
        attempt, nudgedAt, assigneeId: next.id, reason, requestId: randomUUID(), confirmed: true })
      await app.idle()
      assert.equal(seen.at(-1), original.id)
      assert.equal(task().sourceMessageId, original.id)
      assert.equal(task().assigneeId, next.id)
      assert.equal(traffic.some(action => action.startsWith('files.')), false)
      if (!attached) {
        assert.equal(task().text, '改派的纯文字候选')
        assert.deepEqual(replies, [taskId])
      } else {
        assert.equal(task().status, 'failed')
        assert.match(task().reason!, /指定的自有智能体/)
        assert.equal(replies.length, 1)
      }
    }
  } finally {
    app.stop()
    await app.idle()
  }
})

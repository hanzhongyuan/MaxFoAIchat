import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { hash } from '../src/app/automation/contracts.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { TaskScheduler } from '../src/harness/tasks/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input, TaskView } from '../src/shared/api.ts'

const owner = 'owner'
const room: Conversation = {
  id: 'annual', kind: 'project', title: '年报', ownerId: owner, managerId: 'manager',
  memberIds: [owner], agentIds: ['writer', 'manager'], archived: false,
  unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agents: Agent[] = [{ id: 'writer', name: '小程', role: '撰稿', ownerId: owner, ownerName: '张', shared: false }]
const source = { id: 'source', title: '销售额', assigneeId: 'writer' }
const draft = { id: 'draft', title: '汇总报告', assigneeId: 'writer' }
const waits = ['material', 'approval']
type Kind = NonNullable<TaskView['waits']>[number]['kind']
function confirmation(task: TaskView, kind: Kind) {
  const { revision } = task.waits!.find(row => row.kind === kind)!
  return { taskId: task.id, pauseId: task.pauseId, kind, revision }
}

function fixture(t: TestContext, ports: Partial<AutomationOptions> = {}) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'project-waits-'))
  const path = join(temp.path, 'tasks.sqlite')
  const calls: Generation[] = []
  const notes: string[] = []
  const options: AutomationOptions = {
    accountId: owner, workspace: temp.path, post: async (_, note) => { notes.push(note) },
    ...ports, generate: async input => {
      calls.push(input)
      return ports.generate ? ports.generate(input) : input.prompt
    },
  }
  let store = new SqliteStore(path)
  let app = new ProjectAutomation(store, options)
  app.ensure(room, agents)
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
    temp.remove()
  })
  const cmd = (action: string, requestId: string, data: Input = {}) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...data })
  const task = (id = draft.id) => app.view(room.id)!.tasks.find(row => row.id === id)!
  const scheduled = (id = draft.id) =>
    new TaskScheduler(store, { scopeId: room.id, authorize: () => true }).get(id, owner)
  const restart = async () => {
    app.stop()
    await app.idle()
    store.close()
    store = new SqliteStore(path)
    app = new ProjectAutomation(store, options)
    app.ensure(room, agents)
    app.recover()
    await app.idle()
  }
  const events = () => new ProjectService(store).getGroup(room.id).events.filter(e => e.kind === 'resumed')
  const satisfy = (kind: Kind, requestId = String(kind), id = draft.id) =>
    cmd('satisfy', requestId, confirmation(task(id), kind))
  return { get app() { return app }, cmd, task, calls, notes, scheduled, events, restart, satisfy }
}

test('P03 three distinct waits survive a SQLite restart, stale approvals and concurrent replay', async t => {
  const started = Promise.withResolvers<void>()
  let first = true
  const a = fixture(t, { generate: async ({ signal }) => {
    if (!first) return '新一轮工作'
    first = false
    started.resolve()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return '过期内容'
  } })
  await a.cmd('plan', 'plan', { steps: [draft] })
  await started.promise
  const { pauseId } = await a.cmd('pause', 'pause', { taskId: draft.id, waits }) as { pauseId: string }
  await a.app.idle()
  assert.equal(a.task().pauseId, pauseId)
  assert.equal(a.calls[0].signal.aborted, true)
  assert.equal(a.task().text, undefined)
  assert.equal(a.scheduled().admitted, false)
  assert.equal(a.scheduled().waits.length, 3)
  const initial = a.task()
  assert.ok(initial.waits!.every(row => row.revision === 1 && !row.satisfied))
  await a.restart()
  assert.deepEqual(a.task(), initial)
  for (const action of ['resume', 'retry']) {
    await assert.rejects(a.cmd(action, action, { taskId: draft.id, pauseId }), /逐项/)
  }
  await a.satisfy('manual')
  const approval = confirmation(a.task(), 'approval')
  const firstReceipt = await a.cmd('satisfy', 'approved', approval)
  await a.cmd('satisfy', 'same-approval', approval)
  assert.deepEqual(await a.cmd('satisfy', 'approved', approval), firstReceipt)
  await assert.rejects(a.cmd('satisfy', 'approved', { ...approval, kind: 'material' }), /同一请求/)
  assert.deepEqual(a.scheduled().waits.map(w => w.id), ['material'])
  assert.equal(a.scheduled().conditions.length, 2)
  await a.cmd('pause', 'new-approval', { taskId: draft.id, pauseId, waits: ['approval'] })
  assert.equal(confirmation(a.task(), 'approval').revision, approval.revision + 1)
  assert.equal(a.task().waits!.find(w => w.kind === 'manual')!.satisfied, true)
  await a.restart()
  await a.satisfy('material')
  await assert.rejects(a.cmd('satisfy', 'stale', approval), /版本/)
  assert.deepEqual(await a.cmd('satisfy', 'approved', approval), firstReceipt)
  assert.equal(a.calls.length, 1)
  assert.equal(a.task().status, 'paused')
  const current = confirmation(a.task(), 'approval')
  const [one, two, replay] = await Promise.all([a.cmd('satisfy', 'last', current),
    a.cmd('satisfy', 'last', current), a.cmd('satisfy', 'last-copy', current)])
  assert.deepEqual(one, two)
  assert.deepEqual(one, replay)
  await a.app.idle()
  await a.restart()
  assert.deepEqual(await a.cmd('satisfy', 'last', current), one)
  assert.equal(a.events().length, 1)
  assert.equal(a.calls.length, 2)
  assert.notEqual(a.calls[0].runId, a.calls[1].runId)
  assert.equal(a.task().text, '新一轮工作')
  assert.equal(a.task().waits, undefined)
  assert.equal(a.task().pauseId, undefined)
  assert.equal(a.scheduled().conditions.length, 4)
})

test('P03 an existing pause can gain conditions, move twice and resume only with current authority', async t => {
  let authorized = true
  const a = fixture(t, { authorize: async () => authorized })
  const b = fixture(t)
  await a.cmd('plan', 'plan', { steps: [source, { ...draft, dependsOn: [source.id] }] })
  await a.app.idle()
  const taskId = draft.id
  await a.cmd('pause', 'simple', { taskId })
  const pauseId = a.task().pauseId
  await assert.rejects(a.cmd('pause', 'wrong', { taskId, pauseId: 'other', waits }), /已变化/)
  await assert.rejects(a.cmd('pause', 'bad', { taskId, pauseId, waits: ['invalid'] }), /等待材料/)
  await a.cmd('pause', 'conditions', { taskId, pauseId, waits })
  await a.cmd('pause', 'replayed', { taskId, pauseId, waits })
  assert.equal(a.scheduled().waits.length, 3)
  await a.satisfy('approval')
  await a.app.suspendForTransfer(room.id)
  const packet = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
  const altered = structuredClone(packet)
  altered.links.find(([id]: [string]) => id === taskId)[1].waits.pop()
  delete altered.digest
  assert.throws(() => b.app.restore(room.id, { ...altered, digest: hash(altered) }), /暂停/)
  b.app.restore(room.id, packet)
  assert.deepEqual(b.task().waits, a.task().waits)
  await assert.rejects(a.satisfy('material'), /交接/)
  await b.satisfy('material')
  await b.cmd('accept', 'accept', { taskId: source.id })
  await b.app.idle()
  assert.equal(b.calls.length, 0)
  await b.app.suspendForTransfer(room.id)
  a.app.restore(room.id, b.app.snapshot(room.id), packet.digest)
  a.app.recover(room.id)
  assert.deepEqual(a.scheduled().waits.map(w => w.id), ['manual'])
  authorized = false
  await assert.rejects(a.satisfy('manual'), /调度资格/)
  authorized = true
  a.app.ensure({ ...room, agentIds: ['manager'] }, agents)
  await assert.rejects(a.satisfy('manual'), /执行者/)
  assert.deepEqual(a.scheduled().waits.map(w => w.id), ['manual'])
  assert.equal(a.events().length, 0)
  a.app.ensure(room, agents)
  await a.satisfy('manual')
  await a.app.idle()
  assert.equal(a.task().status, 'submitted')
  assert.equal(a.events().length, 1)
  assert.deepEqual(a.calls.map(call => call.taskId), [source.id, draft.id])
})

test('P03 / P08 private pauses stay private and an earlier pause cannot release the next one', async t => {
  const a = fixture(t)
  await a.cmd('plan', 'plan', { steps: [source, { ...draft, dependsOn: [source.id] }] })
  await a.app.idle()
  const taskId = draft.id
  await a.cmd('pausePrivate', 'private', { taskId, privateConversationId: 'private-chat', agentId: draft.assigneeId })
  const count = a.notes.length
  const pauseId = a.task().pauseId
  await a.cmd('pause', 'conditions', { taskId, pauseId, waits: ['approval'] })
  const old = confirmation(a.task(), 'approval')
  await assert.rejects(a.cmd('satisfy', 'forged', { ...old, actorId: 'visitor' }), /本次暂停条件/)
  await a.satisfy('approval')
  assert.equal(a.notes.length, count)
  assert.doesNotMatch(JSON.stringify(a.app.snapshot(room.id)), /private-chat/)
  await a.satisfy('manual')
  assert.equal(a.task().status, 'waiting')
  await a.cmd('pause', 'second', { taskId, waits: ['approval'] })
  assert.notEqual(a.task().pauseId, pauseId)
  assert.equal(confirmation(a.task(), 'approval').revision, old.revision)
  await a.cmd('satisfy', 'approval', old)
  await assert.rejects(a.cmd('satisfy', 'copy', old), /暂停记录/)
  assert.equal(a.scheduled().waits.length, 2)
  await a.satisfy('manual', 'manual-again')
  await a.cmd('accept', 'accept', { taskId: source.id })
  await a.app.idle()
  assert.equal(a.calls.length, 1)
  await a.satisfy('approval', 'approval-again')
  await a.app.idle()
  assert.equal(a.task().status, 'submitted')
  assert.equal(a.calls.length, 2)
})

test('P03 / P30 a goal ruling never consumes a manual hold or revives a cancelled branch', async t => {
  const a = fixture(t)
  const linked = { ...draft, dependsOn: [source.id] }
  await a.cmd('plan', 'plan', { steps: [source, linked, { ...linked, id: 'other' }] })
  await a.app.idle()
  for (const taskId of [draft.id, 'other']) await a.cmd('pause', 'pause-' + taskId, { taskId, waits })
  const independent = a.task('other')
  const old = confirmation(a.task(), 'approval')
  await assert.rejects(a.cmd('satisfy', 'wrong-branch', { ...old, taskId: 'other' }), /暂停记录/)
  await a.satisfy('approval')
  await a.satisfy('material')
  await a.cmd('proposeGoal', 'change', { goal: '半年报', baseVersion: 1, affected: [draft.id] })
  await assert.rejects(a.satisfy('manual'), /目标待裁定/)
  assert.equal(a.scheduled().waits.length, 1)
  await a.cmd('decideGoal', 'keep', { ids: ['change'], expectedVersion: 1, goal: '半年报', keep: [draft.id] })
  assert.deepEqual(a.task('other').waits, independent.waits)
  assert.equal(a.scheduled().waits.length, 3)
  await assert.rejects(a.cmd('satisfy', 'old', old), /版本/)
  const late = confirmation(a.task(), 'manual')
  await a.cmd('proposeGoal', 'remove', { goal: '月报', baseVersion: 2, affected: [draft.id] })
  await a.cmd('decideGoal', 'cancel', { ids: ['remove'], expectedVersion: 2, goal: '月报' })
  await a.restart()
  await assert.rejects(a.cmd('satisfy', 'late', late), /未暂停/)
  assert.equal(a.task().status, 'cancelled')
  assert.equal(a.task().waits, undefined)
  assert.equal(a.events().length, 0)
  const b = fixture(t)
  b.app.restore(room.id, a.app.snapshot(room.id))
  assert.equal(b.task().status, 'cancelled')
  assert.equal(b.task('other').waits!.length, 3)
})

test('P03 / P21 each correction refreshes dependent waits and only the latest reviewed input can run', async t => {
  let basis = 'memory-one'
  const a = fixture(t, { basis: () => basis })
  await a.cmd('plan', 'plan', { steps: [source, { ...draft, dependsOn: [source.id] }] })
  await a.app.idle()
  await a.cmd('pause', 'pause', { taskId: draft.id, waits })
  await a.satisfy('approval')
  await a.satisfy('material')
  await a.cmd('accept', 'accept', { taskId: source.id })
  basis = 'memory-two'
  await assert.rejects(a.satisfy('manual'), /新版前置成果/)
  let latest = source.id
  for (const sales of [315, 316, 317]) {
    const earlier = confirmation(a.task(), 'approval')
    const updated = await a.cmd('revise', 'revise-' + sales, { taskId: latest, text: sales + ' 万元' }) as { taskId: string }
    latest = updated.taskId
    await a.cmd('accept', 'accept-' + sales, updated)
    assert.equal(a.scheduled().waits.length, 3)
    await assert.rejects(a.cmd('satisfy', 'stale-' + sales, earlier), /版本/)
    await a.satisfy('approval', 'approval-' + sales)
    await a.satisfy('material', 'material-' + sales)
  }
  await a.restart()
  const { taskId } = await a.satisfy('manual') as { taskId: string }
  await a.app.idle()
  assert.notEqual(taskId, draft.id)
  assert.equal(a.task().status, 'cancelled')
  assert.deepEqual(a.task(taskId).dependsOn, [latest])
  assert.equal(a.calls.length, 2)
  assert.match(a.task(taskId).text!, /317 万元/)
  assert.doesNotMatch(a.task(taskId).text!, /315|316/)
})

test('P21 verified originals, previous candidates and memory versions reach the impact projection', async t => {
  let basis = 'one'
  let history = new Map<string, { version: string, text: string, basis?: string }>()
  const a = fixture(t, {
    basis: () => basis,
    impact(scope, tasks, bases, previous) {
      assert.equal(scope, room.id)
      for (const task of tasks) assert.ok(bases.has(task.id))
      history = previous
    },
  })
  const first = await a.cmd('direct', 'signed', { agentId: 'writer', text: '整理附件', sourceMessageId: 'wrong' }) as { taskId: string }
  await a.app.idle()
  const original = a.task(first.taskId)
  assert.equal(original.sourceMessageId, 'signed')
  assert.equal(history.size, 0)
  await a.cmd('revise', 'revision', { ...first, text: '核实后的正文' })
  a.task(first.taskId)
  assert.deepEqual(history.get(first.taskId), { version: 'v1', text: original.text, basis: 'one' })
  await a.cmd('accept', 'accept', first)
  basis = 'two'
  const next = await a.cmd('revise', 'correction', { ...first, text: '核实后的正文' }) as { taskId: string }
  assert.equal(a.task(next.taskId).sourceMessageId, undefined)
  assert.deepEqual(history.get(next.taskId), { version: 'v2', text: '核实后的正文', basis: 'one' })
})

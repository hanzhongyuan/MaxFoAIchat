import assert from 'node:assert/strict'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { hash } from '../src/app/automation/contracts.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input, TaskView } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'budget', kind: 'project', title: '成本汇总', ownerId: 'owner', managerId: 'manager',
  memberIds: ['owner'], agentIds: ['writer', 'manager'], archived: false,
  unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agent: Agent = { id: 'writer', name: '小程', role: '统计', ownerId: 'owner', ownerName: '陈', shared: false }
const taskId = 'report'
const waits = ['material', 'approval']

function device(t: TestContext) {
  const store = new SqliteStore()
  const started = Promise.withResolvers<void>()
  const state = { basis: 'initial-budget', reads: 0, gate: undefined as Promise<void> | undefined }
  const generated: string[] = []
  let inFlight = false
  const app = new ProjectAutomation(store, {
    workspace: tmpdir(), accountId: room.ownerId,
    basis: scope => {
      assert.equal(scope, room.id)
      state.reads++
      return state.basis
    },
    authorize: async () => { await state.gate; return true },
    generate: async ({ signal }) => {
      const input = state.basis
      generated.push(input)
      if (inFlight) {
        inFlight = false
        started.resolve()
        await once(signal, 'abort')
      }
      return input
    },
    post: async () => {},
  })
  app.ensure(room, [agent])
  t.after(async () => { app.stop(); await app.idle(); store.close() })
  const command = (action: string, requestId: string, data: Input) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...data })
  const view = () => app.view(room.id)!.tasks[0]
  const cut = () => app.snapshot(room.id) as { digest: string, links: [string, { waitBasis: string }][] }
  async function pause(multiple = true) {
    inFlight = true
    await command('plan', 'plan', { steps: [{ id: taskId, title: '汇总预算', assigneeId: agent.id }] })
    await started.promise
    await command('pause', 'pause', { taskId, ...(multiple && { waits }) })
    await app.idle()
    return view()
  }
  function confirm(task: TaskView, kind: 'approval' | 'manual' | 'material', requestId: string) {
    const { revision } = task.waits!.find(w => w.kind === kind)!
    return command('satisfy', requestId, { taskId, pauseId: task.pauseId, kind, revision })
  }
  return { app, command, state, generated, pause, confirm, view, cut }
}

test('P03 / P21 two unconfirmed memory edits invalidate old dialogs without modifying a frozen handoff', async t => {
  const a = device(t)
  const b = device(t)
  const original = await a.pause()
  await a.confirm(original, 'approval', 'old-approval')
  await a.confirm(original, 'material', 'old-material')
  await a.app.suspendForTransfer(room.id)
  const packet = a.cut()
  assert.doesNotMatch(JSON.stringify(packet), /initial-budget/)
  a.state.basis = 'edit-one'
  const first = a.view()
  a.state.basis = b.state.basis = 'edit-two'
  const second = a.view()
  assert.deepEqual(first.waits, second.waits)
  assert.notEqual(first.pauseId, second.pauseId)
  assert.ok(second.waits!.every(row => !row.satisfied && row.revision === 2))
  assert.deepEqual(a.view(), second)
  assert.deepEqual(a.cut(), packet)
  const { digest: _digest, ...tampered } = structuredClone(packet)
  tampered.links[0][1].waitBasis = 'a'.repeat(64)
  assert.throws(() => b.app.restore(room.id, { ...tampered, digest: hash(tampered) }), /暂停确认/)
  b.app.restore(room.id, packet)
  assert.equal(b.view().pauseId, second.pauseId)
  await assert.rejects(b.confirm(first, 'manual', 'late-manual'), /版本/)
  await assert.rejects(b.confirm(original, 'approval', 'late-approval'), /版本/)
  await b.confirm(original, 'approval', 'old-approval')
  assert.deepEqual(b.view().waits, second.waits)
  await b.confirm(second, 'manual', 'current-manual')
  await b.app.suspendForTransfer(room.id)
  a.app.restore(room.id, b.cut(), packet.digest)
  a.app.recover(room.id)
  const back = a.view()
  assert.equal(back.pauseId, second.pauseId)
  assert.deepEqual(back.waits!.filter(w => w.satisfied).map(w => w.kind), ['manual'])
  await a.confirm(back, 'approval', 'current-approval')
  assert.equal(a.generated.length, 1)
  await a.confirm(back, 'material', 'current-material')
  await a.confirm(back, 'material', 'duplicate-material')
  await a.app.idle()
  assert.deepEqual(a.generated, ['initial-budget', 'edit-two'])
  assert.equal(a.view().text, 'edit-two')
  assert.deepEqual(b.generated, [])
})

test('P03 / P21 recheck memory after live authorization, even without a view refresh', async t => {
  const a = device(t)
  const simple = await a.pause(false)
  a.state.reads = 0
  a.view()
  a.cut()
  assert.equal(a.state.reads, 0)
  await a.command('pause', 'add', { taskId, pauseId: simple.pauseId, waits })
  const old = a.view()
  assert.equal(old.pauseId, simple.pauseId)
  await a.confirm(old, 'approval', 'approval')
  await a.confirm(old, 'material', 'material')
  const prior = a.cut()
  const gate = Promise.withResolvers<void>()
  a.state.gate = gate.promise
  const last = a.confirm(old, 'manual', 'manual')
  a.state.basis = 'during-authority-check'
  gate.resolve()
  await assert.rejects(last, /版本/)
  assert.deepEqual(a.cut(), prior)
  const updated = a.view()
  assert.ok(updated.waits!.every(w => !w.satisfied))
  assert.deepEqual(a.generated, ['initial-budget'])
  await a.confirm(updated, 'manual', 'new-manual')
  assert.deepEqual(a.view().waits!.filter(w => w.satisfied).map(w => w.kind), ['manual'])
})

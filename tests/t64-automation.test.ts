import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'owner'
const room: Conversation = {
  id: 'annual', kind: 'project', title: '年度报告', ownerId: owner, managerId: 'manager-1',
  memberIds: [owner], agentIds: ['writer', 'manager-1'], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const direct = { text: '核对报告', agentId: 'writer' }
const plan = { steps: [{ id: 'report', title: '整理报告', assigneeId: 'writer' }] }

function rebuilt(generation: number): Conversation {
  const managerId = 'manager-' + generation
  return { ...room, managerId, managerGeneration: generation, managerRoleId: room.managerId, agentIds: ['writer', managerId] }
}

function roster(group: Conversation): Agent[] {
  return group.agentIds.map(id => ({
    id, name: id, ownerId: owner, ownerName: '群主', shared: true, role: id, manager: id === group.managerId,
  }))
}

function device(t: TestContext, initial: Conversation = room, overrides: Partial<AutomationOptions> = {}) {
  const store = new SqliteStore()
  const generated: Generation[] = []
  const posts: { by?: string, text: string, id?: string }[] = []
  const options: AutomationOptions = {
    accountId: owner, workspace: '', now: () => 1000,
    generate: async input => { generated.push(input); return '项目候选稿' },
    post: async (_, text, by, id) => { posts.push({ by, text, id }) },
    ...overrides,
  }
  const app = new ProjectAutomation(store, options)
  const ensure = (group: Conversation) => app.ensure(group, roster(group))
  ensure(initial)
  const service = new ProjectService(store, { now: options.now })
  const group = () => service.getGroup(room.id)
  const command = (action: string, requestId: string, input: Input) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...input })
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
  })
  return { app, ensure, group, command, generated, posts, store, options }
}

test('T64 a local rebuild keeps the direct assignment, running worker and child administrator intact', async t => {
  const started = Promise.withResolvers<Generation>()
  const result = Promise.withResolvers<string>()
  const d = device(t, room, { generate: async input => {
    started.resolve(input)
    return result.promise
  } })
  const child: Conversation = { ...room, kind: 'task', id: 'translation', parentId: room.id,
    managerId: 'child-manager', agentIds: ['writer', 'child-manager'] }
  d.ensure(child)
  const first = await d.command('direct', 'signed-message', direct)
  const work = await started.promise
  const before = d.group()
  assert.equal(before.tasks[0].status, 'running')
  assert.equal(before.tasks[0].dispatcherId, room.managerId)
  assert.equal(before.plans[0].authorId, room.managerId)
  d.ensure(rebuilt(2))
  assert.equal(work.signal.aborted, false)
  assert.deepEqual(d.group(), before)
  assert.throws(() => d.ensure(room), /代次/)
  assert.throws(() => d.ensure({ ...rebuilt(3), managerRoleId: child.managerId }), /归属或管理员/)
  assert.throws(() => d.ensure({ ...rebuilt(2), managerId: 'another-card' }), /代次/)
  result.resolve('保留在途成果')
  await d.app.idle()
  assert.equal(d.app.view(room.id)!.tasks[0].text, '保留在途成果')
  assert.deepEqual(await d.command('direct', 'signed-message', direct), first)
  assert.equal(d.group().tasks.length, 1)
  await d.command('accept', 'review', { taskId: work.taskId, version: 'v1' })
  await d.command('plan', 'child-plan', { ...plan, conversationId: child.id })
  await d.app.idle()
  assert.deepEqual(d.posts.map(p => p.by), ['writer', 'manager-2', 'child-manager', 'writer'])
  for (const agentId of ['manager-1', 'manager-2']) {
    await assert.rejects(d.command('direct', 'invalid-' + agentId, { ...direct, agentId }), /执行者|本人智能体/)
  }
})

test('T64 a device first seeing generation two restores old work and returns it across another rebuild', async t => {
  const a = device(t, room, { generate: async () => { throw new Error('offline') } })
  const { taskId } = await a.command('direct', 'signed-message', direct) as { taskId: string }
  await a.app.idle()
  await a.app.suspendForTransfer(room.id)
  const outgoing = a.app.snapshot(room.id) as { digest: string }
  const b = device(t, rebuilt(2))
  b.app.restore(room.id, outgoing)
  b.app.recover(room.id)
  assert.equal(b.group().adminId, room.managerId)
  await b.command('retry', 'retry', { taskId })
  await b.app.idle()
  assert.equal(b.generated.length, 1)
  assert.equal(b.generated[0].sourceMessageId, 'signed-message')
  assert.deepEqual(b.posts.map(p => p.by), ['manager-2', 'writer'])
  await b.app.suspendForTransfer(room.id)
  const incoming = b.app.snapshot(room.id)
  a.ensure(rebuilt(3))
  assert.deepEqual(a.app.snapshot(room.id), outgoing)
  a.app.restore(room.id, incoming, outgoing.digest)
  a.app.recover(room.id)
  await a.command('accept', 'review', { taskId, version: 'v1' })
  assert.equal(a.group().tasks[0].status, 'accepted')
  assert.equal(a.group().tasks[0].dispatcherId, room.managerId)
  assert.equal(a.group().plans[0].authorId, room.managerId)
  assert.equal(a.posts.at(-1)?.by, 'manager-3')
})

test('T64 reopening a legacy local project remembers the latest card without rewriting the project', async t => {
  const d = device(t)
  await d.command('direct', 'message', direct)
  await d.app.idle()
  const before = d.app.snapshot(room.id)
  d.app.stop()
  d.store.set('app.automation.channels', room.id, { ownerId: owner })
  const updated = new ProjectAutomation(d.store, d.options)
  updated.ensure(rebuilt(2), roster(rebuilt(2)))
  assert.deepEqual(updated.snapshot(room.id), before)
  updated.stop()
  const reopened = new ProjectAutomation(d.store, d.options)
  assert.throws(() => reopened.ensure(room, roster(room)), /代次/)
  reopened.ensure(rebuilt(2), roster(rebuilt(2)))
  assert.deepEqual(reopened.snapshot(room.id), before)
  reopened.stop()
})

for (const delayed of ['authorization', 'receipt']) {
  test('T64 plan waits for manual retry when a rebuild interrupts ' + delayed, async t => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const attempts: { id?: string, by?: string, text: string }[] = []
    const d = device(t, room, {
      authorize: async () => {
        if (delayed === 'authorization') { started.resolve(); await release.promise }
        return true
      },
      post: async (_, text, by, id) => {
        attempts.push({ id, by, text })
        if (by === room.managerId) {
          started.resolve()
          await release.promise
          throw new Error('lost receipt')
        }
      },
    })
    const pending = d.command('plan', 'original-plan', plan)
    await started.promise
    d.ensure(rebuilt(2))
    release.resolve()
    await pending
    await d.app.idle()
    assert.equal(d.generated.length, 0)
    assert.equal(d.app.view(room.id)!.tasks[0].status, 'failed')
    assert.deepEqual(attempts.map(a => a.by), delayed === 'receipt' ? [room.managerId] : [])
    await d.command('retry', 'manual-retry', { taskId: 'report' })
    await d.app.idle()
    assert.equal(d.generated.length, 1)
    assert.deepEqual(attempts.slice(-2).map(a => a.by), ['manager-2', 'writer'])
    if (delayed === 'receipt') {
      assert.ok(attempts[0].id)
      assert.deepEqual(attempts[1], { ...attempts[0], by: 'manager-2' })
    }
  })
}

test('T64 a delayed review leaves the question open for the new administrator', async t => {
  let now = 1000
  const review = Promise.withResolvers<boolean>()
  const memberIds = [owner, 'peer']
  const d = device(t, { ...room, memberIds }, {
    now: () => now, authorize: async () => now === 1000 ? true : review.promise,
  })
  await d.app.observe(room.id, { id: 'intro', authorId: owner, text: '你好' })
  await d.app.observe(room.id, { id: 'question', authorId: owner, text: '帮我整理一下' })
  now += 180000
  const pending = d.app.review(room.id)
  d.ensure({ ...rebuilt(2), memberIds })
  review.resolve(true)
  await pending
  assert.deepEqual(d.posts.map(p => p.by), [room.managerId])
  assert.equal(d.group().requests[1].status, 'open')
  await d.app.review(room.id)
  await d.app.review(room.id)
  assert.deepEqual(d.posts.map(p => p.by), [room.managerId, 'manager-2'])
})

test('T64 an old worker failure is retained locally and cannot speak as the new administrator', async t => {
  const started = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<string>()
  const d = device(t, room, { generate: async () => {
    started.resolve()
    return failed.promise
  } })
  await d.command('direct', 'message', direct)
  await started.promise
  d.ensure(rebuilt(2))
  failed.reject(new Error('offline'))
  await d.app.idle()
  assert.equal(d.app.view(room.id)!.tasks[0].status, 'failed')
  assert.equal(d.posts.length, 0)
})

test('T64 a confirmed pre-rebuild plan starts exactly once even when its receipt arrives late', async t => {
  const sent = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  const authors: (string | undefined)[] = []
  const d = device(t, room, { post: async (_, __, by) => {
    authors.push(by)
    sent.resolve()
    await receipt.promise
  } })
  const pending = d.command('plan', 'issued', plan)
  await sent.promise
  d.ensure(rebuilt(2))
  assert.equal(d.generated.length, 0)
  receipt.resolve()
  const first = await pending
  await d.app.idle()
  assert.deepEqual(await d.command('plan', 'issued', plan), first)
  assert.equal(d.generated.length, 1)
  assert.deepEqual(authors, ['manager-1', 'writer'])
  assert.equal(d.app.view(room.id)!.tasks[0].status, 'submitted')
})

test('T64 a rebuild between a worker pause message and its impact reply suppresses the old reply', async t => {
  const running = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  const authors: (string | undefined)[] = []
  const d = device(t, room, {
    generate: async ({ signal }) => {
      running.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return '中断前的旧稿'
    },
    post: async (_, __, by) => {
      authors.push(by)
      sent.resolve()
      await receipt.promise
    },
  })
  const { taskId } = await d.command('direct', 'message', direct) as { taskId: string }
  await running.promise
  const pending = d.command('pausePrivate', 'private-stop', { taskId, agentId: 'writer', privateConversationId: 'private' })
  await sent.promise
  d.ensure(rebuilt(2))
  receipt.resolve()
  await pending
  await d.app.idle()
  assert.deepEqual(authors, ['writer'])
  assert.equal(d.app.view(room.id)!.tasks[0].status, 'paused')
})

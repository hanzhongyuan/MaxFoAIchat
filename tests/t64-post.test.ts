import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatAgent, ChatState, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { postProjectMessage } from '../src/host/manager-post.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const note = '分工计划 · 核对正文'
async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const wire: { call: Call } = { call: cloud.call }
  const sends: unknown[] = []
  const clients: SyncClient[] = []
  const device = () => {
    const client = new SyncClient({
      deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
      call: async (action, input, token) => {
        if (action === 'chat.send') sends.push(input.agentId)
        return wire.call(action, input, token)
      },
    })
    clients.push(client)
    return client
  }
  t.after(() => { for (const client of clients) client.expire(); db.close() })
  const client = device()
  const password = randomUUID()
  const user = await client.register('群主', password)
  const worker = await client.call<ChatAgent>('chat.createAgent', { name: '校对' })
  const parent = await client.call<ConversationView>('chat.create', {
    kind: 'project', title: '报告', agentIds: [worker.id],
  })
  const child = await client.call<ConversationView>('chat.create', {
    kind: 'task', parentId: parent.id, title: '核对', agentIds: [worker.id],
  })
  const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
  const projectId = parent.id
  const lease = await client.call<{ fence: number, revision: number }>('control.acquire', {
    projectId, confirmed: true, expectedFence: 0, requestId: randomUUID(),
  })
  const rebuild = async (conversationId = projectId) => {
    const room = rooms.room(conversationId)
    await client.call('control.rebuildManager', {
      projectId, conversationId, expectedManagerId: room.managerId, expectedManagerGeneration: room.managerGeneration,
      membershipId: room.membershipId, revision: room.revision, confirmed: true, requestId: randomUUID(),
      expectedRevision: lease.revision, fence: lease.fence,
    })
    // Keep unknown outbox entries intact for the explicit retry under test.
    const state = await client.call<ChatState>('chat.state')
    client.adoptState(state)
    rooms.update(state)
    return rooms.room(conversationId)
  }
  const post = (id: string) => postProjectMessage(rooms, projectId, note, rooms.room(projectId).managerId, id)
  return { client, rooms, parent, child, worker, user, device, password, rebuild, post, wire, call: cloud.call, sends }
}

for (const accepted of [true, false]) {
  test('T64 · 重建后沿用原计划号，旧卡' + (accepted ? '已送达仅补回执' : '核实未收才由新卡补发'), async t => {
    const { client, rooms, parent, worker, rebuild, wire, call, sends } = await fixture(t)
    let generated = 0
    const app = new ProjectAutomation(client.store, {
      accountId: rooms.accountId, workspace: '',
      generate: async () => { generated++; return '核对完成' },
      post: (...args) => postProjectMessage(rooms, ...args),
    })
    const ensure = (room: ConversationView) => app.ensure(rooms.view(room), rooms.state.agents)
    const conversationId = parent.id
    const retry = async () => {
      await app.command('project.retry', { conversationId, taskId: 'report', requestId: randomUUID() })
      await app.idle()
    }
    try {
      ensure(parent)
      wire.call = async (action, input, token) => {
        if (action === 'chat.send') {
          if (accepted) await call(action, input, token)
          throw new Error('CLOUD_RESULT_UNKNOWN')
        }
        if (action === 'chat.receipt') throw new Error('CLOUD_TIMEOUT')
        return call(action, input, token)
      }
      await app.command('project.plan', { conversationId, requestId: 'original',
        steps: [{ id: 'report', title: '检查报告', assigneeId: worker.id }] })
      const [draft] = client.outbox()
      assert.equal(draft.status, 'unknown')
      assert.equal(draft.agentId, parent.managerId)
      const current = await rebuild()
      ensure(current)
      await retry()
      assert.equal(generated, 0)
      assert.equal(app.view(conversationId)?.tasks[0].status, 'failed')
      assert.deepEqual(client.outbox(), [draft])
      assert.deepEqual(sends, [parent.managerId])
      wire.call = call
      await retry()
      assert.equal(generated, 1)
      assert.equal(app.view(conversationId)?.tasks[0].status, 'submitted')
      const history = await client.sync(conversationId)
      assert.equal(history.length, 2)
      assert.equal(history[0].clientId, draft.clientId)
      assert.equal(history[0].authoredAt, draft.authoredAt)
      assert.equal(history[0].text, draft.text)
      assert.equal(history[0].agentId, accepted ? parent.managerId : current.managerId)
      assert.equal(history[1].agentId, worker.id)
      assert.deepEqual(client.outbox(), [])
      assert.deepEqual(sends, [parent.managerId, ...(accepted ? [] : [current.managerId]), worker.id])
    } finally { app.stop(); await app.idle() }
  })
}

test('T64 · 新设备未补齐历史也能核对多次换任中的中间代回执，不再发送', async t => {
  const { client, parent, rebuild, user, password, device, sends, wire, call } = await fixture(t)
  const middle = await rebuild()
  const original = await client.send(parent.id, note, { agentId: middle.managerId })
  const latest = await rebuild()
  const restored = device()
  await restored.login(user.username, password)
  await restored.unlockHistory(user.recoveryKey!)
  const rooms = new Rooms(restored, await restored.refresh(), randomBytes(32))
  const replay = () => postProjectMessage(rooms, parent.id, note, latest.managerId, original.clientId)
  assert.deepEqual(restored.messages(parent.id), [])
  wire.call = async (action, input, token) => {
    if (action === 'chat.receipt') throw new Error('CLOUD_TIMEOUT')
    return call(action, input, token)
  }
  await assert.rejects(replay(), /CLOUD_TIMEOUT/)
  wire.call = call
  await replay()
  await replay()
  assert.deepEqual(sends, [middle.managerId])
  assert.deepEqual(restored.messages(parent.id), [original])
  assert.deepEqual(restored.outbox(), [])
})

test('T64 · 同号用户、执行者、外群、带指令和异文均不冒充管理员回执或改写草稿', async t => {
  const { client, parent, child, rooms, worker, post, rebuild, sends } = await fixture(t)
  const agentId = parent.managerId
  const sent = [
    await client.send(parent.id, note),
    await client.send(parent.id, note, { agentId: worker.id }),
    await client.send(parent.id, note, { agentId, data: { assignment: worker.id } }),
    await client.send(parent.id, '另一条计划', { agentId }),
    await client.send(child.id, note, { agentId: child.managerId }),
  ]
  const queued = [
    await client.send(parent.id, note, { offline: true }),
    await client.send(parent.id, note, { offline: true, agentId: worker.id }),
    await client.send(parent.id, note, { offline: true, agentId: child.managerId }),
    await client.send(child.id, note, { offline: true, agentId: child.managerId }),
    await client.send(parent.id, note, { offline: true, agentId, replyTo: sent[0].id }),
    await client.send(parent.id, '另一条计划', { offline: true, agentId }),
  ]
  await rebuild(child.id)
  await rebuild()
  for (const m of [...sent, ...queued]) await assert.rejects(post(m.clientId), /不一致|无法核实/)
  await assert.rejects(postProjectMessage(rooms, parent.id, note, agentId, 'stale'), /发言授权/)
  assert.deepEqual(client.outbox(), queued)
  assert.equal(sends.length, sent.length)
  assert.deepEqual(await client.sync(parent.id), sent.slice(0, -1))
})

test('T64 · 管理员换卡重试仅沿原问题号，不能将同文回复移给另一个人或普通广播', async t => {
  const { client, parent, rooms, rebuild, worker } = await fixture(t)
  const one = await client.send(parent.id, '哪份报告？')
  const two = await client.send(parent.id, '哪份报告？')
  const draft = await client.send(parent.id, note, { agentId: parent.managerId, offline: true,
    expectedRevision: parent.revision, replyTo: one.id })
  const next = await rebuild()
  const retry = (target?: string) => postProjectMessage(rooms, parent.id, note, next.managerId, draft.clientId, target)
  await assert.rejects(retry(two.id), /不一致/)
  await assert.rejects(retry(), /不一致/)
  await assert.rejects(postProjectMessage(rooms, parent.id, note, worker.id, randomUUID(), one.id), /仅管理员/)
  assert.deepEqual(client.outbox(), [draft])
  const receipt = await retry(one.id)
  assert.deepEqual(await retry(one.id), receipt)
  await assert.rejects(retry(two.id), /不一致/)
  const posted = (await client.sync(parent.id)).filter(m => m.agentId)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].replyTo, one.id)
  assert.equal(posted[0].agentId, next.managerId)
  assert.equal(posted[0].id, receipt.id)
})

test('T64 · 确认旧卡未发出也不能将原计划发布给新加入的成员', async t => {
  const { client, rooms, parent, device, post, rebuild, sends } = await fixture(t)
  const draft = await client.send(parent.id, note, { offline: true, agentId: parent.managerId })
  await rebuild()
  const other = device()
  const { accountId } = await other.register('新成员', randomUUID())
  const { id } = await client.call<{ id: string }>('chat.request', { accountId })
  await other.call('chat.respond', { requestId: id, accept: true })
  await client.call('chat.invite', { accountId, conversationId: parent.id, revision: parent.revision, memoryHistory: true })
  rooms.update(await client.refresh())
  assert.notEqual(rooms.room(parent.id).revision, parent.revision)
  await assert.rejects(post(draft.clientId), /SYNC_CLIENT_ID_CONFLICT/)
  assert.deepEqual(client.outbox(), [draft])
  assert.deepEqual(sends, [])
})

test('T64 · 旧卡正在准备发送时禁止换卡，云端明确拒绝后并发重试仍只有一条', async t => {
  const { client, parent, rebuild, post, wire, call, sends } = await fixture(t)
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  wire.call = async (action, input, token) => {
    if (action === 'auth.keys') { entered.resolve(); await proceed.promise }
    return call(action, input, token)
  }
  const pending = post('preparing')
  await entered.promise
  const current = await rebuild()
  const [draft] = client.outbox()
  assert.equal(draft.status, 'queued')
  await assert.rejects(post('preparing'), /SYNC_RECEIPT_PENDING/)
  assert.deepEqual(client.outbox(), [draft])
  wire.call = call
  proceed.resolve()
  await assert.rejects(pending, /CHAT_FORBIDDEN/)
  assert.deepEqual(sends, [parent.managerId])
  const before = client.outbox()
  const store = client.store
  const write = store.set.bind(store)
  store.set = (bucket, id, value) => {
    write(bucket, id, value)
    if (id === 'preparing') throw new Error('write failed')
  }
  try { await assert.rejects(post('preparing'), /write failed/) }
  finally { store.set = write }
  assert.deepEqual(client.outbox(), before)
  const results = await Promise.allSettled([post('preparing'), post('preparing')])
  assert.ok(results.some(r => r.status === 'fulfilled'))
  await post('preparing')
  assert.deepEqual(sends, [parent.managerId, current.managerId])
  assert.deepEqual(client.outbox(), [])
  assert.equal((await client.sync(parent.id)).length, 1)
})

test('T64 · 并行核对的旧卡未收结果迟到，不能覆盖新卡已在途的同号信封', async t => {
  const { client, parent, rebuild, post, wire, call, sends } = await fixture(t)
  const checking = Promise.withResolvers<void>()
  const checked = Promise.withResolvers<void>()
  const sending = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  let first = true
  wire.call = async (action, input, token) => {
    if (action === 'chat.send') {
      if (input.agentId === parent.managerId) throw new Error('CLOUD_TIMEOUT')
      sending.resolve()
      await sent.promise
    }
    if (action === 'chat.receipt' && first) {
      first = false
      checking.resolve()
      await checked.promise
      return null
    }
    return call(action, input, token)
  }
  await assert.rejects(post('same-id'), /回执/)
  const current = await rebuild()
  const delayed = client.reconcile('same-id')
  await checking.promise
  const retry = post('same-id')
  await sending.promise
  checked.resolve()
  await delayed
  const [draft] = client.outbox()
  assert.equal(draft.status, 'unknown')
  assert.equal(draft.agentId, current.managerId)
  sent.resolve()
  await retry
  assert.deepEqual(client.outbox(), [])
  assert.deepEqual(sends, [parent.managerId, current.managerId])
  assert.equal((await client.sync(parent.id)).length, 1)
})

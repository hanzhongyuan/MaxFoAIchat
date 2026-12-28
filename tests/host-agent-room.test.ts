import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import type { ChatAgent, ConversationView } from '../src/cloud/chat/index.ts'
import type { Room } from '../src/cloud/chat/rooms.ts'
import { installation } from '../src/host/config.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const clients: SyncClient[] = []
  const register = async (name: string) => {
    const client = new SyncClient({
      deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
    })
    clients.push(client)
    await client.register(name, randomUUID())
    return client
  }
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  return { db, cloud, register }
}

function delegation(parentId: string, parentRevision: number, agentId: string) {
  return {
    kind: 'task', title: '第三章翻译', parentId, parentRevision, requestId: randomUUID(),
    creatorAgentId: agentId, agentIds: [agentId], creatorConfirmed: true, memoryHistory: true,
  }
}

test('P07 · 发起者直接接单一次，群友可立即同步独立管理员发布的完整计划', async t => {
  const { cloud, register } = fixture(t)
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'p07-'))
  const owner = new Session(installation(realpathSync.native(temp.path), 'embedded'), cloud)
  const run = async (action: string, input: Input = {}) => (await owner.call(action, input)).data
  try {
    const me = (await run('register', { username: '主编', password: randomUUID() })).session!
    const peer = await register('校对')
    const { id } = await peer.call<{ id: string }>('chat.request', { accountId: me.accountId })
    await run('friend.respond', { requestId: id, accept: true })
    const agent = (await run('agent.create', { name: '小程', role: '翻译' })).agents[0]
    const memberIds = [peer.session.accountId]
    const state = await run('create', { kind: 'project', title: '年报', memberIds, agentIds: [agent.id] })
    const parent = state.conversations.find(c => c.id === state.activeId)!
    assert.ok(parent.managerId && parent.revision)
    assert.equal(parent.creatorAgentId, undefined)
    const request = { ...delegation(parent.id, parent.revision, agent.id), memberIds, goal: '翻译原稿' }
    await assert.rejects(run('create', { ...request, creatorConfirmed: false }))
    const created = await run('create', request)
    const room = created.conversations.find(c => c.id === created.activeId)!
    assert.equal(room.parentId, parent.id)
    assert.equal(room.ownerId, me.accountId)
    assert.equal(room.creatorAgentId, agent.id)
    assert.ok(room.managerId && created.agents.find(a => a.id === room.managerId)?.manager)
    assert.equal(new Set([room.managerId, parent.managerId, agent.id]).size, 3)
    assert.deepEqual(room.agentIds, [agent.id, room.managerId])
    assert.deepEqual(room.memberIds, [me.accountId, peer.session.accountId])
    const conversationId = room.id
    const fresh = created.projects.find(p => p.conversationId === conversationId)!
    assert.equal(fresh.goal, request.goal)
    assert.equal(fresh.tasks.length, 0)
    assert.equal((await run('create', request)).activeId, conversationId)
    const visible = (await peer.refresh()).conversations.filter(c => c.parentId === parent.id)
    assert.equal(visible.length, 1)
    assert.equal(visible[0].creatorAgentId, agent.id)
    const message = { conversationId, text: '请翻译第三章', agentId: agent.id, requestId: randomUUID() }
    await run('send', message)
    await run('send', message)
    const until = Date.now() + 12_000
    let tasks = fresh.tasks
    do {
      const latest = await run('state')
      tasks = latest.projects.find(p => p.conversationId === conversationId)!.tasks
      if (tasks[0]?.status === 'submitted' && latest.messages.some(m => m.agentId === agent.id)) break
      await delay(40)
    } while (Date.now() < until)
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].status, 'submitted', tasks[0].reason)
    assert.equal(tasks[0].assigneeId, agent.id)
    const messages = await peer.sync(conversationId)
    assert.equal(messages.filter(m => m.text === message.text).length, 1)
    assert.ok(messages.some(m => m.agentId === agent.id))
    const steps = [
      { id: 'terms', title: '整理术语表', assigneeId: agent.id },
      { id: 'check', title: '核对译名', assigneeId: agent.id, dependsOn: ['terms'] },
    ]
    const plan = { conversationId, steps, requestId: randomUUID() }
    await run('project.plan', plan)
    const announcements = async () => (await peer.sync(conversationId))
      .filter(m => m.agentId === room.managerId && m.text.startsWith('工作计划'))
    const posted = await announcements()
    assert.equal(posted.length, 1)
    assert.ok(steps.every(step => posted[0].text.includes(step.title)))
    const retried = await run('project.plan', plan)
    assert.equal(retried.projects.find(p => p.conversationId === conversationId)?.tasks.length, 3)
    assert.deepEqual((await announcements()).map(m => m.id), [posted[0].id])
  } finally {
    await owner.close()
    temp.remove()
  }
})

test('P07 · 云端复核真人席位、父群版本、发起人、受众与暂停，不能沿用旧确认', async t => {
  const { db, register } = fixture(t)
  const a = await register('群主'), b = await register('成员'), c = await register('群外好友')
  for (const friend of [b, c]) {
    const { id } = await a.call<{ id: string }>('chat.request', { accountId: friend.session.accountId })
    await friend.call('chat.respond', { requestId: id, accept: true })
  }
  const first = await a.call<ChatAgent>('chat.createAgent', { name: '小程' })
  const other = await a.call<ChatAgent>('chat.createAgent', { name: '未入群' })
  const foreign = await b.call<ChatAgent>('chat.createAgent', { name: '共享名片', shared: true })
  const memberIds = [b.session.accountId]
  const parent = await a.call<ConversationView>('chat.create', {
    kind: 'project', title: '年报', memberIds, agentIds: [first.id],
  })
  const input = { ...delegation(parent.id, parent.revision, first.id), memberIds }
  const create = (patch: Input = {}) => a.call<ConversationView>('chat.create', { ...input, ...patch })
  await assert.rejects(b.call('chat.create', {
    ...input, ownerId: a.session.accountId, creatorAgentId: foreign.id, agentIds: [foreign.id],
  }), /CHAT_FORBIDDEN/)
  for (const patch of [
    { kind: 'project', parentId: undefined }, { requestId: undefined }, { creatorConfirmed: undefined },
    { creatorAgentId: undefined }, { creatorConfirmed: 'true' }, { agentIds: [] }, { parentRevision: undefined },
    { memoryHistory: false }, { memberIds: [c.session.accountId] }, { agentIds: [first.id, other.id] },
    ...[foreign.id, other.id, parent.managerId].map(id => ({ creatorAgentId: id, agentIds: [id] })),
  ]) await assert.rejects(create(patch), /CHAT_(FORBIDDEN|HISTORY_REQUIRED|REVISION_STALE|INVALID_INPUT)/)

  // Project invitations currently add real people only. Simulate a legacy
  // proxy seat to ensure an account ID alone cannot become a human invitation.
  const original = db.get<Room>('chat.rooms', parent.id)!
  for (const seat of original.members) {
    const proxy = structuredClone(original)
    proxy.members.find(m => m.accountId === seat.accountId)!.asAgentId = foreign.id
    db.set('chat.rooms', parent.id, proxy)
    await assert.rejects(create(), /CHAT_FORBIDDEN/)
  }
  const proxyOnly = structuredClone(original)
  proxyOnly.members.find(m => m.accountId === b.session.accountId)!.asAgentId = first.id
  db.set('chat.rooms', parent.id, proxyOnly)
  await assert.rejects(create({ memberIds: [] }), /CHAT_FORBIDDEN/)
  db.set('chat.rooms', parent.id, original)
  for (const target of [{ projectId: parent.id }, { agentId: first.id }]) {
    const pauseId = randomUUID()
    await a.call('control.pause', { ...target, expectedRevision: 0, requestId: pauseId })
    await assert.rejects(create(), /CHAT_PROJECT_BLOCKED/)
    await a.call('control.withdrawPause', { ...target, expectedRevision: 1, pauseId, requestId: randomUUID() })
  }
  assert.equal(db.list('chat.rooms').length, 1)
  const child = await create({ memberIds: [] })
  assert.deepEqual(child.memberIds, [a.session.accountId])
  assert.equal((await b.refresh()).conversations.some(r => r.id === child.id), false)
  await assert.rejects(create({ parentId: child.id, requestId: randomUUID() }), /CHAT_FORBIDDEN/)
  const removed = await a.call<ConversationView>('chat.remove', {
    conversationId: parent.id, revision: parent.revision, agentId: first.id,
  })
  await assert.rejects(create({ memberIds: [] }), /CHAT_REVISION_STALE/)
  await assert.rejects(create({ parentRevision: removed.revision }), /CHAT_FORBIDDEN/)
  assert.equal(db.list('chat.rooms').length, 2)
})

test('P07 · 管理员、群、索引和请求回执写入失败全部回滚，同号重试只创建一次', async t => {
  const { db, cloud, register } = fixture(t)
  const a = await register('群主')
  const rooms = new Rooms(a, await a.refresh(), randomBytes(32))
  const first = await a.call<ChatAgent>('chat.createAgent', { name: '小程' })
  const second = await a.call<ChatAgent>('chat.createAgent', { name: '校对' })
  const agentIds = [first.id, second.id]
  const parent = await rooms.create({ kind: 'project', title: '年报', agentIds })
  const request = { ...delegation(parent.id, parent.revision, first.id), agentIds, goal: '定稿' }
  const events: string[][] = []
  t.after(cloud.subscribe(ids => events.push(ids)))
  const buckets = ['chat.agents', 'chat.rooms', JSON.stringify(['chat.index', 'rooms', a.session.accountId]), 'chat.operations']
  const snapshot = () => buckets.map(bucket => db.entries(bucket))
  const before = snapshot()
  await assert.rejects(rooms.create({ ...request, goal: '长'.repeat(16001) }))
  await assert.rejects(rooms.create({ ...request, requestId: undefined }))
  const write = db.set.bind(db)
  for (const fail of buckets) {
    db.set = (bucket, key, value) => {
      write(bucket, key, value)
      if (bucket === fail) throw new Error('binding failure')
    }
    try { await assert.rejects(rooms.create(request), /binding failure/) }
    finally { db.set = write }
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(a.store.list('app.group.goal'), [])
    assert.deepEqual(events, [])
  }
  const [created, replay] = await Promise.all([
    rooms.create(request), rooms.create({ ...request, agentIds: [second.id, first.id, first.id] }),
  ])
  assert.deepEqual(created, replay)
  assert.equal(created.creatorAgentId, first.id)
  assert.deepEqual(a.store.list('app.group.goal'), [request.goal])
  assert.deepEqual(events, [[a.session.accountId]])
  await assert.rejects(rooms.create({ ...request, creatorAgentId: second.id }), /CHAT_REQUEST_CONFLICT/)
  await assert.rejects(rooms.create({
    ...request, creatorAgentId: undefined, creatorConfirmed: undefined, parentRevision: undefined,
  }), /CHAT_REQUEST_CONFLICT/)
  assert.equal(db.list<ChatAgent>('chat.agents').filter(a => a.manager).length, 2)
  assert.deepEqual(db.list('cloud.control.domains'), [])
  await a.call('chat.remove', { conversationId: created.id, revision: created.revision, agentId: first.id })
  const current = await rooms.create(request)
  assert.equal(current.id, created.id)
  assert.equal(current.creatorAgentId, first.id)
  assert.equal(current.agentIds.includes(first.id), false)
  rooms.update(await a.refresh())
  await assert.rejects(rooms.send({
    conversationId: created.id, requestId: randomUUID(), text: '仍有权限吗', agentId: first.id,
  }, false), /不在当前群中/)
})

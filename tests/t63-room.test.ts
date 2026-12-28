import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { canReadGroupMemory, type ChatAgent, type Collaboration, type ConversationView, type ProjectGrants } from '../src/cloud/chat/index.ts'
import type { Room } from '../src/cloud/chat/rooms.ts'
import { indexed, key } from '../src/cloud/chat/shared.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

async function fixture(t: TestContext) {
  const db = new SqliteStore()
  let now = Date.now()
  const cloud = createCloud(db, { auth: { now: () => now } })
  const clients: SyncClient[] = []
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  async function client(name: string, password: string = randomUUID()) {
    const c = new SyncClient({
      deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
    })
    clients.push(c)
    await c.register(name, password)
    return c
  }
  const password = randomUUID()
  const a = await client('主编'), b = await client('外部译者', password), c = await client('内部成员')
  for (const peer of [b, c]) {
    const { id } = await a.call<{ id: string }>('chat.request', { accountId: peer.session.accountId })
    await peer.call('chat.respond', { requestId: id, accept: true })
  }
  const agent = await b.call<ChatAgent>('chat.createAgent', { name: '小程', shared: true })
  const parent = await a.call<ConversationView>('chat.create', {
    kind: 'project', title: '父群内部标题', memberIds: [c.session.accountId],
  })
  const terms = { taskId: 'translation', modelId: 'local', materialVersion: 'v1', payerId: a.session.accountId }
  const request = {
    conversationId: parent.id, revision: parent.revision, membershipId: parent.membershipId,
    expectedLastSeq: parent.lastSeq, requestId: randomUUID(), title: '英文翻译', agentId: agent.id,
    creatorConfirmed: true, invite: true, memoryHistory: true, materials: true, payment: true,
    expiresAt: now + 60_000, ...terms,
  }
  const prepare = (patch: Input = {}) => a.call<Collaboration>('chat.requestCreator', { ...request, ...patch })
  const start = (id: string) => ({
    id, requestId: randomUUID(), creatorAgentId: agent.id, cooperate: true, creatorConfirmed: true,
  })
  return { a, b, c, agent, db, cloud, parent, request, prepare, start, terms, password, expire: () => { now += 60_000 } }
}

test('T63 · 双方经主机明确授权，外部智能体只发起和接单一次，父群成员与历史不可见', async t => {
  const { a, b, c, agent, db, parent, request, start, terms } = await fixture(t)
  const owner = new Rooms(a, await a.refresh(), randomBytes(32))
  await owner.directory('collaboration.requestCreator', request)
  await owner.directory('collaboration.requestCreator', request)
  const pending = await b.refresh()
  assert.equal(pending.conversations.length, 0)
  assert.equal(pending.collaborations.length, 1)
  const grant = pending.collaborations[0]
  assert.deepEqual(grant.taskCreation, { title: request.title })
  assert.equal(grant.approvals.cooperate, false)
  for (const hidden of [parent.id, parent.title, c.session.accountId]) assert.ok(!JSON.stringify(pending).includes(hidden))
  assert.equal(db.list('chat.rooms').length, 1)
  assert.equal(db.get<Room>('chat.rooms', parent.id)?.taskIndex, 1)
  assert.deepEqual(indexed(db, 'tasks', parent.id), [])
  const guest = new Rooms(b, pending, randomBytes(32))
  const command = start(grant.id)
  const create = () => guest.directory('collaboration.startTask', command)
  assert.deepEqual(await Promise.all([create(), create()]), [grant.conversationId, grant.conversationId])
  await assert.rejects(guest.directory('collaboration.startTask', start(grant.id)), /CHAT_GRANT_STALE/)
  const conversationId = grant.conversationId
  const room = await b.call<ConversationView>('chat.room', { conversationId })
  assert.equal(room.ownerId, a.session.accountId)
  assert.equal(room.parentId, parent.id)
  assert.equal(room.creatorAgentId, agent.id)
  assert.equal(room.asAgentId, agent.id)
  assert.deepEqual(room.memberIds, [a.session.accountId, b.session.accountId])
  assert.ok(room.managerId && room.managerId !== parent.managerId && room.managerId !== agent.id)
  assert.deepEqual(room.agentIds, [agent.id, room.managerId])
  const manager = db.get<ChatAgent>('chat.agents', room.managerId)!
  assert.equal(manager.ownerId, a.session.accountId)
  assert.equal(manager.manager, true)
  assert.deepEqual(indexed(db, 'tasks', parent.id), [conversationId])
  assert.equal(db.get<Room>('chat.rooms', conversationId)?.taskIndex, undefined)
  assert.equal(canReadGroupMemory(db, conversationId, b.session.accountId, room.revision), true)
  assert.equal(canReadGroupMemory(db, parent.id, b.session.accountId, parent.revision), false)
  await assert.rejects(b.call('chat.room', { conversationId: parent.id }), /CHAT_FORBIDDEN/)
  await assert.rejects(c.call('chat.room', { conversationId }), /CHAT_FORBIDDEN/)
  await assert.rejects(b.call('chat.invite', { conversationId, accountId: c.session.accountId }), /CHAT_FORBIDDEN/)
  owner.update(await a.refresh())
  const send = () => owner.send({ conversationId, text: '请翻译这一段', agentId: agent.id, requestId: randomUUID() }, false)
  const first = await send()
  assert.deepEqual(first.data, { assignment: agent.id, delegation: { grantId: grant.id, ...terms } })
  const lease = await b.call<{ fence: number }>('control.acquire', {
    agentId: agent.id, expectedFence: 0, confirmed: true, requestId: randomUUID(),
  })
  const claim = (messageId: string) => b.call('chat.claimPartner', {
    conversationId, agentId: agent.id, membershipId: room.membershipId, revision: room.revision,
    messageId, fence: lease.fence, grantId: grant.id, ...terms,
  })
  assert.deepEqual(await claim(first.id), { claimed: true })
  assert.deepEqual(await claim(first.id), { claimed: false })
  assert.deepEqual(await claim((await send()).id), { claimed: false })
  await a.call('chat.finish', { id: grant.id })
  await assert.rejects(create(), /CHAT_GRANT_STALE/)
  await assert.rejects(b.call('chat.room', { conversationId }), /CHAT_FORBIDDEN/)
  assert.equal((await a.refresh()).conversations.find(r => r.id === conversationId)?.creatorAgentId, agent.id)
})

test('T63 · 普通共享、单方声称、缺项、换人或擅改条款都不能创建小群', async t => {
  const { a, b, c, agent, db, parent, request, prepare, start } = await fixture(t)
  await assert.rejects(a.call('chat.create', {
    kind: 'task', title: request.title, agentIds: [agent.id], creatorAgentId: agent.id,
    parentId: parent.id, parentRevision: parent.revision, creatorConfirmed: true, memoryHistory: true, requestId: randomUUID(),
  }), /CHAT_FORBIDDEN/)
  for (const field of ['creatorConfirmed', 'invite', 'memoryHistory', 'materials', 'payment']) {
    for (const value of [false, 'true', undefined]) await assert.rejects(prepare({ [field]: value }), /CHAT_APPROVAL_REQUIRED/)
  }
  for (const patch of [{ requestId: undefined }, { agentId: parent.managerId }, { expectedLastSeq: 1 },
    { payerId: b.session.accountId }, { memberIds: [c.session.accountId] }, { cooperate: true }]) {
    await assert.rejects(prepare(patch), /CHAT_/)
  }
  const member = await c.call<ConversationView>('chat.room', { conversationId: parent.id })
  await assert.rejects(c.call('chat.requestCreator', { ...request, membershipId: member.membershipId }), /CHAT_FORBIDDEN/)
  const { id } = await prepare()
  await assert.rejects(prepare({ materialVersion: 'v2' }), /CHAT_REQUEST_CONFLICT/)
  const command = start(id)
  for (const client of [a, c]) await assert.rejects(client.call('chat.startTask', command), /CHAT_FORBIDDEN/)
  for (const patch of [{ requestId: undefined }, { creatorConfirmed: false }, { cooperate: 'true' },
    { managerId: agent.id }, { ownerId: b.session.accountId }, { creatorAgentId: parent.managerId },
    { memberIds: [c.session.accountId] }, { title: '其他' }, { modelId: 'other' }]) {
    await assert.rejects(b.call('chat.startTask', { ...command, ...patch }), /CHAT_/)
  }
  await assert.rejects(b.call('chat.authorize', { id, approvals: { cooperate: true } }), /CHAT_REVISION_STALE/)
  await assert.rejects(a.call('chat.activate', { id }), /CHAT_FORBIDDEN/)
  await b.call('chat.revoke', { id })
  await assert.rejects(b.call('chat.startTask', command), /CHAT_GRANT_STALE/)
  assert.equal(db.list('chat.rooms').length, 1)
})

test('T63 · 新计划、成员变动、暂停、到期均阻止建群', async t => {
  const { a, b, c, db, parent, prepare, start, expire } = await fixture(t)
  const create = async (patch: Input = {}) => {
    const grant = await prepare({ ...patch, requestId: randomUUID() })
    return () => b.call('chat.startTask', start(grant.id))
  }
  const oldPlan = await create()
  await a.send(parent.id, '计划已变更', { agentId: parent.managerId })
  await assert.rejects(oldPlan(), /CHAT_REVISION_STALE/)
  const oldTeam = await create({ expectedLastSeq: 1 })
  const changed = await a.call<ConversationView>('chat.remove', {
    conversationId: parent.id, revision: parent.revision, accountId: c.session.accountId,
  })
  await assert.rejects(oldTeam(), /CHAT_REVISION_STALE/)
  const ready = { expectedLastSeq: 1, revision: changed.revision }
  const paused = await create(ready)
  const deadline = await create(ready)
  await a.call('control.pause', { projectId: parent.id, expectedRevision: 0, requestId: randomUUID() })
  await assert.rejects(paused(), /CHAT_PROJECT_BLOCKED/)
  expire()
  await assert.rejects(deadline(), /CHAT_GRANT_STALE/)
  assert.equal(db.list('chat.rooms').length, 1)
})

test('T63 · 外部智能体暂停或主人重建身份后不能用旧授权建群', async t => {
  const { b, agent, password, prepare, start } = await fixture(t)
  const command = start((await prepare()).id)
  await b.call('control.pause', { agentId: agent.id, expectedRevision: 0, requestId: randomUUID() })
  await assert.rejects(b.call('chat.startTask', command), /CHAT_PROJECT_BLOCKED/)
  await b.rebuildIdentity(password, { confirmed: true })
  await assert.rejects(b.call('chat.startTask', command), /CHAT_GRANT_STALE/)
})

test('T63 · 项目关闭后，待批邀请不能建群，已发起小群的外部席位同时撤销', async t => {
  const { a, b, db, parent, prepare, start } = await fixture(t)
  const projectId = parent.id
  await a.call('control.acquire', { projectId, confirmed: true, expectedFence: 0, requestId: randomUUID() })
  const active = await prepare()
  const command = start(active.id)
  await b.call('chat.startTask', command)
  const pending = await prepare({ requestId: randomUUID(), taskId: 'another' })
  const snapshot = await a.call<ProjectGrants>('control.projectGrants', { projectId })
  const { groupIds, grants, released, fence, controlRevision } = snapshot
  assert.deepEqual(groupIds, [active.conversationId])
  await a.call('control.revokeProjectGrants', {
    projectId, fence, expectedRevision: controlRevision, expected: { groupIds, grants, released }, requestId: randomUUID(),
  })
  await assert.rejects(b.call('chat.startTask', start(pending.id)), /CHAT_PROJECT_BLOCKED/)
  await assert.rejects(b.call('chat.startTask', command), /CHAT_GRANT_STALE/)
  assert.equal(db.list('chat.rooms').length, 2)
  assert.equal((await b.refresh()).conversations.length, 0)
})

test('T63 · 管理员、会话、索引、授权与回执任一写入失败均可同号重试', async t => {
  const { a, b, db, cloud, parent, start, prepare } = await fixture(t)
  const grant = await prepare()
  const command = start(grant.id)
  const create = () => b.call<ConversationView>('chat.startTask', command)
  const events: string[][] = []
  t.after(cloud.subscribe(ids => events.push(ids)))
  const buckets = ['chat.agents', 'chat.rooms', 'chat.operations', 'chat.collaborations',
    key('chat.index', 'tasks', parent.id), ...[a, b].map(c => key('chat.index', 'rooms', c.session.accountId))]
  const snapshot = () => buckets.map(name => db.entries(name))
  const before = snapshot()
  const write = db.set.bind(db)
  for (const fail of buckets) {
    db.set = (bucket, k, v) => {
      write(bucket, k, v)
      if (bucket === fail) throw new Error('write failed')
    }
    try { await assert.rejects(create(), /write failed/) }
    finally { db.set = write }
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(events, [])
  }
  assert.equal((await create()).id, grant.conversationId)
  assert.deepEqual(events, [[a.session.accountId, b.session.accountId]])
})

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatAgent, ChatMessage, Collaboration, ConversationView, ProjectGrants } from '../src/cloud/chat/index.ts'
import type { Room } from '../src/cloud/chat/rooms.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { HostControl } from '../src/host/control.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const action = 'control.rebuildManager'
function confirmation(room: ConversationView) {
  return {
    conversationId: room.id, revision: room.revision, expectedManagerId: room.managerId!,
    expectedManagerGeneration: room.managerGeneration!, confirmed: true, requestId: randomUUID(),
  }
}
function command(room: ConversationView, lease: OwnerStatus) {
  return {
    ...confirmation(room), projectId: room.parentId ?? room.id, membershipId: room.membershipId,
    fence: lease.fence, expectedRevision: lease.revision,
  }
}
const lookup = (room: ConversationView, agentId: string) => ({
  conversationId: room.id, revision: room.revision, membershipId: room.membershipId, agentId,
})
const acquire = { expectedFence: 0, confirmed: true }

async function fixture(t: TestContext, invitePeer = false) {
  const db = new SqliteStore()
  let now = Date.now()
  const clock = () => now
  const cloud = createCloud(db, { auth: { now: clock } })
  const hooks: { before?: (name: string, input: Input) => Promise<void>, drop?: string } = {}
  const call: Call = async (name, input, token) => {
    await hooks.before?.(name, input)
    const result = await cloud.call(name, input, token)
    if (hooks.drop === name) {
      delete hooks.drop
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  }
  const clients: SyncClient[] = []
  const device = () => {
    const c = new SyncClient({ deviceId: randomUUID(), masterKey: randomBytes(32),
      now: clock, call, openStore: () => new SqliteStore() })
    clients.push(c)
    return c
  }
  t.after(() => {
    for (const c of clients) c.expire()
    db.close()
  })
  const owner = device(), peer = device()
  const password = randomUUID()
  const account = await owner.register('群主', password)
  const friend = await peer.register('伙伴', randomUUID())
  const { id } = await owner.call<{ id: string }>('chat.request', { accountId: friend.accountId })
  await peer.call('chat.respond', { requestId: id, accept: true })
  const memberIds = invitePeer ? [friend.accountId] : []
  const project = await owner.call<ConversationView>('chat.create', { kind: 'project', title: '年报', memberIds })
  const task = await owner.call<ConversationView>('chat.create', {
    kind: 'task', title: '第三章', parentId: project.id, memberIds,
  })
  const inspect = (room: ConversationView, client = owner) =>
    client.call<ConversationView>('chat.room', { conversationId: room.id })
  const start = (projectId = project.id) =>
    owner.call<OwnerStatus>('control.acquire', { ...acquire, requestId: randomUUID(), projectId })
  const delegate = async () => {
    const agent = await peer.call<ChatAgent>('chat.createAgent', { name: '翻译', shared: true })
    const terms = { taskId: 'chapter-3', materialVersion: 'v1', modelId: 'test-only', payerId: account.accountId }
    const scope = { agentId: agent.id, conversationId: task.id }
    const grant = await owner.call<Collaboration>('chat.requestCollaboration', {
      ...scope, ...terms, revision: task.revision, expiresAt: now + 1_800_000,
    })
    await peer.call('chat.authorize', { id: grant.id, approvals: { cooperate: true } })
    await owner.call('chat.authorize', { id: grant.id,
      approvals: { invite: true, memoryHistory: true, materials: true, payment: true } })
    return { scope, delegation: { ...terms, grantId: grant.id } }
  }
  return { account, password, owner, peer, device, cloud, db, hooks, project, task, inspect, start, delegate,
    advance: (ms: number) => { now += ms } }
}

test('T64 · 旧卡已签名的迟交不能入群，旧回执仍可查，新卡对同一请求只入账一次', async t => {
  const { owner, peer, cloud, task, project, hooks, inspect, start } = await fixture(t, true)
  const lease = await start()
  const before = await inspect(task)
  assert.equal(before.managerRoleId, before.managerId)
  assert.equal(before.managerGeneration, 1)
  const original = await peer.send(task.id, '请汇总进度')
  const wires: Input[] = []
  const request = command(before, lease)
  hooks.before = async (name, input) => {
    if (name !== 'chat.send' || input.agentId !== before.managerId) return
    wires.push(structuredClone(input))
    if (input.replyTo === original.id) await owner.call(action, request)
  }
  const saved = await owner.send(task.id, '已接收任务', { agentId: before.managerId })
  const display = new Rooms(owner, await owner.refresh(), randomBytes(32))
  const label = display.projectMessage(saved)
  assert.ok(label.manager && label.role === '管理员')
  const clientId = randomUUID()
  await assert.rejects(owner.send(task.id, '旧进度', { agentId: before.managerId, replyTo: original.id, clientId }),
    /CHAT_FORBIDDEN/)
  assert.equal(wires.length, 2)
  const current = await inspect(task)
  assert.notEqual(current.managerId, before.managerId)
  assert.equal(current.managerRoleId, before.managerId)
  assert.equal(current.managerGeneration, 2)
  assert.equal(current.revision, before.revision)
  assert.deepEqual(current.memberIds, before.memberIds)
  assert.deepEqual(current.agentIds, [current.managerId])
  assert.equal(current.membershipId, before.membershipId)
  assert.deepEqual(await inspect(project), project)
  assert.equal((await inspect(task, peer)).managerId, current.managerId)
  const state = await owner.refresh()
  display.update(state)
  assert.deepEqual(display.projectMessage(saved), label)
  assert.equal(state.agents.some(a => a.id === before.managerId), false)
  const card = state.agents.find(a => a.id === current.managerId)!
  assert.ok(card.manager && !card.shared && card.ownerId === owner.session.accountId)
  const raw = (body: Input) => cloud.call('chat.send', body, owner.session.token) as Promise<ChatMessage>
  assert.equal((await raw(wires[0])).id, saved.id)
  await assert.rejects(raw(wires[1]), /CHAT_FORBIDDEN/)
  await assert.rejects(raw({ ...wires[1], agentId: current.managerId }), /CHAT_ENVELOPE_UNVERIFIED/)
  assert.equal(await owner.call('chat.receipt', { conversationId: task.id, clientId }), null)
  assert.ok(owner.discard(clientId))
  const reply = await owner.send(task.id, '当前进度', { agentId: current.managerId, replyTo: original.id, clientId })
  assert.equal(reply.status, 'sent')
  assert.equal((await owner.send(task.id, '当前进度', {
    agentId: current.managerId, replyTo: original.id, clientId,
  })).id, reply.id)
  await assert.rejects(raw(wires[1]), /CHAT_MESSAGE_CONFLICT/)
  await assert.rejects(owner.send(project.id, '越群', { agentId: current.managerId }), /CHAT_FORBIDDEN/)
  await assert.rejects(peer.send(task.id, '跨账号', { agentId: current.managerId }), /CHAT_FORBIDDEN/)
  for (const agentId of [before.managerId, current.managerId]) {
    await assert.rejects(owner.call('chat.copyAgent', { agentId }), /CHAT_FORBIDDEN/)
    await assert.rejects(owner.call('chat.grantAgent', {
      agentId, accountId: peer.session.accountId, mode: 'chat', allow: true,
    }), /CHAT_FORBIDDEN/)
  }
  assert.deepEqual((await peer.sync(task.id)).map(m => m.id), [original.id, saved.id, reply.id])
  assert.equal((await inspect(task)).lastSeq, 3)
  const member = { conversationId: task.id, accountId: peer.session.accountId }
  const removed = await owner.call<ConversationView>('chat.remove', { ...member, revision: current.revision })
  await owner.call('chat.invite', { ...member, revision: removed.revision, memoryHistory: true })
  assert.equal((await inspect(task, peer)).previousManagerIds, undefined)
  assert.deepEqual((await inspect(task)).previousManagerIds, [before.managerId])
})

test('T64 · 历史群首次重建时保持初代岗位，卡片、退任记录、群和同号回执一并提交或回滚', async t => {
  const { owner, db, cloud, task, project, start, inspect } = await fixture(t)
  const legacy = db.get<Room>('chat.rooms', task.id)!
  delete legacy.managerRoleId
  delete legacy.managerGeneration
  db.set('chat.rooms', task.id, legacy)
  const lease = await start()
  const before = await inspect(task)
  assert.equal(before.managerRoleId, task.managerId)
  assert.equal(before.managerGeneration, 1)
  const request = command(before, lease)
  const changes: string[][] = []
  t.after(cloud.subscribe(ids => changes.push(ids)))
  const writes = ['chat.agents', 'chat.retiredManagers', 'chat.rooms',
    JSON.stringify(['cloud.control', 'requests', JSON.stringify(['project', project.id])])]
  const rows = () => writes.map(table => db.entries(table))
  const original = rows()
  const put = db.set.bind(db)
  for (const failure of [...writes, 'unusable']) {
    db.set = (table, key, value) => {
      if (failure === 'unusable' && table === 'chat.agents') return put(table, key, { ...value, shared: true })
      put(table, key, value)
      if (table === failure) throw new Error('write interrupted')
    }
    try { await assert.rejects(owner.call(action, request), /write interrupted|CHAT_MANAGER_UNAVAILABLE/) }
    finally { db.set = put }
    assert.deepEqual(rows(), original)
    assert.deepEqual(changes, [])
  }
  const [one, replay] = await Promise.all([owner.call(action, request), owner.call(action, request)])
  assert.deepEqual(one, replay)
  assert.deepEqual(changes, [[owner.session.accountId]])
  const second = await inspect(task)
  assert.equal(second.managerGeneration, 2)
  assert.equal(second.managerRoleId, task.managerId)
  await assert.rejects(owner.call(action, { ...request, confirmed: false }), /CONTROL_REQUEST_CONFLICT/)
  await assert.rejects(owner.call(action, { ...request, requestId: randomUUID() }), /CHAT_MANAGER_STALE/)
  const competing = await Promise.allSettled([owner.call(action, command(second, lease)),
    owner.call(action, command(second, lease))])
  assert.deepEqual(competing.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  await owner.call(action, request)
  const third = await inspect(task)
  assert.equal(third.managerGeneration, 3)
  assert.equal(third.managerRoleId, before.managerId)
  assert.equal(new Set([before.managerId, second.managerId, third.managerId]).size, 3)
  for (const id of [before.managerId!, second.managerId!]) {
    assert.deepEqual(await owner.call('chat.isRetiredManager', lookup(third, id)), { valid: true })
    assert.deepEqual(await owner.call('chat.isRetiredManager', lookup(project, id)), { valid: false })
    await assert.rejects(owner.send(task.id, '旧卡', { agentId: id }), /CHAT_FORBIDDEN/)
  }
  assert.deepEqual(await owner.call('chat.isRetiredManager', lookup(third, third.managerId!)), { valid: false })
  assert.equal((await owner.send(task.id, '已恢复', { agentId: third.managerId })).status, 'sent')
})

test('T64 · 仅真人群主的项目调度端可签署，不跨群、不代任、不越过暂停或结项', async t => {
  const { owner, peer, account, password, device, cloud, project, task, start, inspect } = await fixture(t, true)
  const second = device()
  await second.login(account.username, password)
  await second.unlockHistory(account.recoveryKey!)
  const lease = await start()
  const body = command(task, lease)
  await assert.rejects(cloud.call(action, body, owner.session.token), /CONTROL_SIGNATURE_INVALID/)
  await assert.rejects(peer.call(action, body), /CONTROL_FORBIDDEN/)
  await assert.rejects(second.call(action, body), /CONTROL_LEASE_STALE/)
  await assert.rejects(peer.call('chat.isRetiredManager',
    lookup(await inspect(task, peer), task.managerId!)), /CHAT_FORBIDDEN/)
  const other = await owner.call<ConversationView>('chat.create', { kind: 'project', title: '季报' })
  const otherLease = await start(other.id)
  await assert.rejects(owner.call(action, { ...command(task, otherLease), projectId: other.id }), /CHAT_FORBIDDEN/)
  for (const invalid of [
    { confirmed: false }, { confirmed: undefined }, { membershipId: undefined },
    { membershipId: project.membershipId }, { revision: undefined }, { revision: task.revision + 1 },
    { expectedManagerId: project.managerId }, { expectedManagerId: undefined }, { expectedManagerGeneration: 2 },
    { expectedManagerGeneration: undefined }, { nextManagerId: other.managerId }, { ownerId: peer.session.accountId },
    { fence: lease.fence + 1 }, { expectedRevision: lease.revision + 1 },
  ]) {
    await assert.rejects(owner.call(action, { ...body, ...invalid }),
      /CHAT_(FORBIDDEN|REVISION_STALE|MEMBERSHIP_STALE|MANAGER_STALE)|CONTROL_(LEASE_STALE|REVISION_STALE)/)
  }
  let current = lease
  for (const projectId of [task.id, project.id]) {
    const pauseId = randomUUID()
    const paused = await owner.call<OwnerStatus>('control.pause', {
      projectId, requestId: pauseId, expectedRevision: projectId === task.id ? 0 : current.revision,
    })
    await assert.rejects(owner.call(action, command(task, projectId === task.id ? current : paused)), /CHAT_PROJECT_BLOCKED/)
    const resumed = await owner.call<OwnerStatus>('control.withdrawPause', {
      projectId, pauseId, requestId: randomUUID(), expectedRevision: paused.revision,
    })
    if (projectId === project.id) current = resumed
  }
  assert.deepEqual(await inspect(task), task)
  const { groupIds, grants, released } = await owner.call<ProjectGrants>('control.projectGrants', { projectId: project.id })
  await owner.call('control.revokeProjectGrants', {
    projectId: project.id, expectedRevision: current.revision, fence: current.fence, expected: { groupIds, grants, released },
  })
  for (const room of [project, task]) {
    await assert.rejects(owner.call(action, command(room, current)), /CHAT_PROJECT_BLOCKED/)
    assert.deepEqual(await inspect(room), room)
  }
})

test('T64 · 大小群分别重建，不改变外部智能体在途工作的认领、提交、验收资格', async t => {
  const { owner, peer, delegate, project, task, inspect, start } = await fixture(t)
  const { scope, delegation } = await delegate()
  await owner.call('chat.activate', { id: delegation.grantId })
  const guest = await inspect(task, peer)
  const before = await inspect(task)
  const lease = await start()
  const agent = await peer.call<OwnerStatus>('control.acquire', {
    ...acquire, agentId: scope.agentId, requestId: randomUUID(),
  })
  const message = await owner.send(task.id, '译出第三章', { data: { assignment: scope.agentId, delegation } })
  const claim = {
    ...scope, ...delegation, membershipId: guest.membershipId, revision: guest.revision, messageId: message.id,
    fence: agent.fence,
  }
  assert.deepEqual(await peer.call('chat.claimPartner', claim), { claimed: true })
  for (const room of [before, project]) {
    const result = await owner.call<OwnerStatus>(action, command(room, lease))
    assert.equal(result.revision, lease.revision)
    assert.equal(result.fence, lease.fence)
    const next = await inspect(room)
    assert.equal(next.revision, room.revision)
    assert.equal(next.managerGeneration, 2)
    assert.deepEqual(await peer.call('chat.checkPartner', claim), { valid: true })
  }
  assert.deepEqual(await peer.call('chat.claimPartner', claim), { claimed: false })
  const reply = await peer.send(task.id, '译文候选', { replyTo: message.id, agentId: scope.agentId })
  assert.equal(reply.status, 'sent')
  assert.deepEqual(await owner.call('chat.partnerReceipt', {
    ...scope, membershipId: before.membershipId, revision: before.revision, messageId: message.id,
    replyId: reply.id, grantId: delegation.grantId,
  }), { valid: true })
  const room = await inspect(task)
  assert.equal(room.agentIds.filter(id => id === scope.agentId).length, 1)
  assert.deepEqual(room.memberIds, before.memberIds)
  assert.equal(room.lastSeq, 2)
})

test('T64 · 原管理员的推荐不能由新卡自动接续，协作申请保留供群主核对', async t => {
  const { owner, project, task, inspect, delegate, start, advance } = await fixture(t)
  const { delegation } = await delegate()
  const id = delegation.grantId
  const recommendation = await owner.send(task.id, '拟邀请翻译', { agentId: task.managerId, clientId: 'invite.' + id })
  advance(600_001)
  const lease = await start()
  await owner.call(action, command(task, lease))
  await assert.rejects(owner.call('chat.activate', {
    id, recommendationId: recommendation.id, expectedLastSeq: recommendation.seq,
    expectedParentLastSeq: project.lastSeq, expectedParentRevision: project.revision,
    fence: lease.fence, expectedControlRevision: lease.revision,
  }), /CHAT_APPROVAL_REQUIRED/)
  assert.equal((await owner.refresh()).collaborations.find(c => c.id === id)?.status, 'pending')
  assert.deepEqual((await inspect(task)).memberIds, task.memberIds)
})

test('T64 · 宿主首次重建时取得项目调度权，确认回执丢失后重试不再重建', async t => {
  const { owner, project, task, hooks, inspect } = await fixture(t)
  const rooms = new Rooms(owner, await owner.refresh(), randomBytes(32))
  const panel = new HostControl(owner, rooms)
  t.after(() => panel.close())
  await panel.refresh()
  const request = confirmation(task)
  const status = () => owner.call<OwnerStatus>('control.status', { projectId: project.id })
  assert.equal((await status()).fence, 0)
  await assert.rejects(panel.command(action, { ...request, confirmed: false }), /单独确认/)
  await assert.rejects(panel.command(action, { ...request, ownerId: '其他人' }), /单独确认/)
  await assert.rejects(panel.command(action, { ...request, expectedManagerGeneration: 2 }), /任命已变化/)
  assert.equal((await status()).fence, 0)
  hooks.drop = action
  await assert.rejects(panel.command(action, request), /控制请求待核实/)
  assert.equal((await status()).fence, 1)
  rooms.update(await owner.refresh())
  const current = rooms.view(rooms.room(task.id))
  assert.equal(current.managerGeneration, 2)
  assert.equal(current.managerRoleId, task.managerId)
  assert.notEqual(current.managerId, task.managerId)
  await panel.command(action, request)
  assert.deepEqual(await inspect(task), rooms.room(task.id))
  await assert.rejects(panel.command(action, { ...request, expectedManagerId: current.managerId,
    expectedManagerGeneration: 2 }), /另一条控制指令/)
  await assert.rejects(panel.command(action, { ...request, requestId: randomUUID() }), /任命已变化/)
  assert.equal((await inspect(project)).managerGeneration, 1)
  assert.equal((await inspect(task)).managerGeneration, 2)
})

test('T64 · 首次领取租约后每代发言均核对当前调度设备，原消息回执不依赖后来租约', async t => {
  const { owner, account, password, device, task, project, start, inspect, advance } = await fixture(t)
  const other = device()
  await other.login(account.username, password)
  await other.unlockHistory(account.recoveryKey!)
  const first = await owner.send(task.id, '已创建', { agentId: task.managerId })
  const lease = await start()
  for (const room of [task, project]) {
    await assert.rejects(other.send(room.id, '其他设备', { agentId: room.managerId }), /CHAT_LEASE_STALE/)
    await owner.call(action, command(room, lease))
    const next = await inspect(room)
    await assert.rejects(other.send(room.id, '已知新卡的其他设备', { agentId: next.managerId }), /CHAT_LEASE_STALE/)
    assert.equal((await owner.send(room.id, '调度端', { agentId: next.managerId })).status, 'sent')
  }
  const next = await inspect(task)
  const pauseId = randomUUID()
  await owner.call('control.pause', { projectId: task.id, expectedRevision: 0, requestId: pauseId })
  await assert.rejects(owner.send(task.id, '暂停中', { agentId: next.managerId }), /CHAT_PROJECT_BLOCKED/)
  await owner.call('control.withdrawPause', { projectId: task.id, expectedRevision: 1, pauseId, requestId: randomUUID() })
  advance(301_000)
  await assert.rejects(owner.send(task.id, '旧租约', { agentId: next.managerId }), /CHAT_LEASE_STALE/)
  await assert.rejects(owner.call(action, command(next, lease)), /CONTROL_LEASE_STALE/)
  assert.equal((await other.call<ChatMessage>('chat.receipt', {
    conversationId: task.id, membershipId: next.membershipId, clientId: first.clientId,
  })).id, first.id)
  assert.equal((await inspect(task)).lastSeq, next.lastSeq)
})

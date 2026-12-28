import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { ChatAgent, Collaboration, ConversationView } from '../src/cloud/chat/types.ts'
import { installation } from '../src/host/config.ts'
import { HostControl } from '../src/host/control.ts'
import { HostInvitations } from '../src/host/invitations.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { MemoryView } from '../src/shared/api.ts'

const tenMinutes = 600_000
const ownerApprovals = { invite: true, memoryHistory: true, materials: true, payment: true }

async function fixture(t: TestContext, localRole?: string) {
  const db = new SqliteStore()
  let time = Date.now(), skew = 0
  const now = () => time
  const cloud = createCloud(db, { auth: { now } })
  const network = {
    online: true, sent: 0, activations: 0, losePost: false, loseActivation: false,
    beforeActivate: async () => {},
  }
  const call: Call = async (action, input, token) => {
    if (!network.online) throw new Error('CLOUD_UNAVAILABLE')
    if (action === 'chat.activate') {
      network.activations++
      await network.beforeActivate()
    }
    if (action === 'chat.send') network.sent++
    const result = await cloud.call(action, input, token)
    if (action === 'chat.send' && network.losePost || action === 'chat.activate' && network.loseActivation) {
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  }
  const clients: SyncClient[] = []
  const device = (deviceId: string) => {
    const client = new SyncClient({ deviceId, masterKey: randomBytes(32), now,
      call: deviceId === 'owner' ? call : cloud.call, openStore: () => new SqliteStore() })
    clients.push(client)
    return client
  }
  const owner = device('owner'), peer = device('guest')
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  const person = await owner.register('年报负责人', randomUUID())
  const friend = await peer.register('外部协作方', randomUUID())
  const request = await owner.call<{ id: string }>('chat.request', { username: friend.username })
  await peer.call('chat.respond', { requestId: request.id, accept: true })
  const bot = await peer.call<ChatAgent>('chat.createAgent', { name: '晓衡', role: '翻译', shared: true })
  const local = await owner.call<ChatAgent>('chat.createAgent', { name: '小程', role: localRole ?? '会计', shared: true })
  const parent = await owner.call<ConversationView>('chat.create', { kind: 'project', title: '年报' })
  const create = (title: string) => owner.call<ConversationView>('chat.create', {
    kind: 'task', parentId: parent.id, title, agentIds: [local.id],
  })
  const room = await create('翻译小群')
  const key = room.id
  const rooms = new Rooms(owner, await owner.refresh(), randomBytes(32))
  const library = new MemoryLibrary(owner, rooms)
  const control = new HostControl(owner, rooms)
  const app = new ProjectAutomation(owner.store, {
    workspace: 'demo', accountId: person.accountId, now,
    generate: async () => assert.fail('推荐不得调用模型'),
    post: async () => assert.fail('自动邀请不得派工'),
    authorize: (id, kind) => control.authorize(id, kind),
    basis: id => library.basis(id),
  })
  t.after(async () => {
    app.stop()
    await app.idle()
    control.close()
    library.close()
  })
  const refresh = async () => {
    rooms.update(await owner.refresh())
    for (const r of rooms.state.conversations.toSorted((a, b) => Number(!!a.parentId) - Number(!!b.parentId))) {
      if (r.kind === 'task' || r.kind === 'project') app.ensure(rooms.view(r), rooms.state.agents)
    }
    await control.refresh()
    await library.refresh()
  }
  await refresh()
  const open = () => new HostInvitations(rooms, {
    project: id => app.view(id), basis: id => library.basis(id), control,
    live: () => network.online, now: () => now() + skew,
  })
  const host = open()
  const grant = (taskId = 'annual-translation', target = room, lifetime = 3_600_000, agent = bot) =>
    owner.call<Collaboration>('chat.requestCollaboration', {
      conversationId: target.id, agentId: agent.id, revision: target.revision, payerId: person.accountId,
      taskId, materialVersion: '受限年报-v7', modelId: '隔离测试模型', expiresAt: now() + lifetime,
    })
  const approve = async (id: string) => {
    await peer.call('chat.authorize', { id, approvals: { cooperate: true } })
    await owner.call('chat.authorize', { id, approvals: ownerApprovals })
  }
  const input = (id: string, conversationId = key) => ({ id, conversationId, confirmed: true, autoInvite: true })
  const recommend = (id: string, conversationId = key) => host.command('invitation.recommend', input(id, conversationId))
  const advance = (ms: number) => { time += ms }
  const remote = async () => (await peer.refresh()).conversations
  return { owner, peer, rooms, room, parent, key, host, control, open, grant, approve, input, recommend, create, network,
    advance, refresh, library, remote, now, bot, local, skew: (ms: number) => { skew = ms },
    projects: new ProjectService(owner.store, { now }) }
}

test('P11 · 互聊不等于邀请。五项逐一补齐，十分钟重连只加入本小群，撤权后不发保留修订', async t => {
  const f = await fixture(t)
  const link = await f.owner.call<{ id: string }>('chat.requestAgent', { fromAgentId: f.local.id, toAgentId: f.bot.id })
  await f.peer.call('chat.respondAgent', { linkId: link.id, accept: true })
  await assert.rejects(f.recommend(link.id), /协作申请/)
  const first = await f.library.command('memory.save', { scopeId: f.key, text: '旧版受限金额九十万' }) as MemoryView
  const second = await f.library.command('memory.save', { ...first, text: '新版不列金额' }) as MemoryView
  const other = await f.create('同级净室')
  await f.refresh()
  const { id } = await f.grant()
  await assert.rejects(f.host.command('invitation.recommend', { ...f.input(id), autoInvite: false }), /单独确认/)
  await assert.rejects(f.host.command('invitation.recommend', { ...f.input(id), confirmed: 'true' }), /单独确认/)
  await assert.rejects(f.host.command('invitation.recommend', { ...f.input(id), publishedAt: 1 }), /单独确认/)
  await assert.rejects(f.recommend(id, other.id), /协作申请/)
  await assert.rejects(f.recommend(id, f.parent.id), /小群群主/)
  const before = f.network.sent
  const recommendation = await f.recommend(id)
  assert.equal(recommendation.publishedAt, f.now())
  assert.equal(recommendation.dueAt, f.now() + tenMinutes)
  const post = f.owner.latest(f.key)!
  assert.equal(post.agentId, f.room.managerId)
  assert.match(post.text, /晓衡.*annual-translation/)
  assert.doesNotMatch(post.text, /受限|九十万|隔离测试模型/)
  assert.equal(post.data, undefined)
  f.advance(tenMinutes - 1)
  assert.deepEqual(await f.recommend(id), recommendation)
  assert.equal(await f.host.tick(f.key), 0)
  f.network.online = false
  f.advance(1)
  assert.equal(await f.host.tick(f.key), 0)
  f.network.online = true
  await f.refresh()
  const reopened = f.open()
  assert.deepEqual(reopened.view(f.key), [recommendation])
  for (const [key, description] of [
    ['invite', '邀请'], ['cooperate', '任务协作'], ['memoryHistory', '全部群记忆及历次修订'],
    ['materials', '任务资料'], ['payment', '付款'],
  ] as const) {
    assert.equal(await reopened.tick(f.key), 0)
    assert.ok(reopened.view(f.key)[0].reason?.includes(description))
    assert.equal((await f.remote()).some(r => r.id === f.key), false)
    assert.equal(f.network.activations, 0)
    assert.equal(f.network.sent, before + 1)
    await (key === 'cooperate' ? f.peer : f.owner).call('chat.authorize', { id, approvals: { [key]: true } })
  }
  await Promise.all([reopened.tick(f.key), reopened.tick(f.key)])
  assert.equal(reopened.view(f.key)[0].status, 'joined')
  assert.equal(f.network.activations, 1)
  assert.equal(f.network.sent, before + 1)
  const groups = (await f.remote()).filter(r => r.kind === 'task' || r.kind === 'project')
  assert.deepEqual(groups.map(g => [g.id, g.asAgentId]), [[f.key, f.bot.id]])
  assert.deepEqual(await f.peer.sync(f.key), [])
  await f.owner.call('chat.revoke', { id })
  await f.refresh()
  assert.equal(f.network.sent, before + 1)
  await assert.rejects(f.peer.sync(f.key), /CHAT_FORBIDDEN/)
  assert.deepEqual(await f.library.command('memory.history', { ...second }), [first, second])
  assert.deepEqual(await f.library.search(other.id, '受限'), [])
  assert.deepEqual(await f.owner.sync(other.id), [])
})

test('P11 · 推荐和入群分别丢失回执，重新打开按原送达时间核验且不重发', async t => {
  const f = await fixture(t)
  const { id } = await f.grant()
  await f.approve(id)
  f.network.losePost = true
  const start = f.now()
  const pending = await f.recommend(id)
  assert.equal(pending.status, 'publishing')
  assert.equal(pending.dueAt, undefined)
  f.network.losePost = false
  f.advance(tenMinutes - 1)
  await f.refresh()
  const restored = f.open()
  assert.equal(await restored.tick(f.key), 0)
  assert.equal(restored.view(f.key)[0].publishedAt, start)
  assert.equal(f.network.activations, 0)
  f.network.loseActivation = true
  f.advance(1)
  await assert.rejects(restored.tick(f.key), /CLOUD_RESULT_UNKNOWN/)
  f.network.loseActivation = false
  const recovered = f.open()
  await recovered.tick(f.key)
  assert.equal(recovered.view(f.key)[0].status, 'joined')
  assert.equal(f.network.sent, 1)
  assert.equal(f.network.activations, 1)
})

test('P11 · 离线暂停和取消均持久，重复发布不恢复自动邀请，拒绝后即使授权齐全也不入群', async t => {
  const f = await fixture(t)
  const first = await f.grant('first'), second = await f.grant('second')
  for (const { id } of [first, second]) { await f.approve(id); await f.recommend(id) }
  f.network.online = false
  const local = (action: string, id: string) => f.host.command(action, { conversationId: f.key, id })
  await local('invitation.hold', first.id)
  await local('invitation.reject', second.id)
  f.advance(tenMinutes)
  f.network.online = true
  await f.refresh()
  assert.equal((await f.recommend(first.id)).status, 'held')
  assert.equal((await f.recommend(second.id)).status, 'rejected')
  assert.equal(await f.open().tick(f.key), 0)
  assert.equal(f.network.sent, 2)
  assert.equal(f.network.activations, 0)
})

test('P11 · 离线异议仍在待发箱时重连不抢先入群，也不代发异议，残缺的目录只隐藏推荐', async t => {
  const f = await fixture(t)
  const { id } = await f.grant()
  await f.approve(id)
  await f.recommend(id)
  const source = f.owner.latest(f.key)!
  f.network.online = false
  const queued = await f.owner.send(f.key, '暂停本次邀请', { offline: true, replyTo: source.id })
  f.rooms.update({ ...f.rooms.state, conversations: [f.room] })
  assert.deepEqual(f.host.view(f.key), [])
  await assert.rejects(f.recommend(id), /小群群主/)
  f.advance(tenMinutes)
  f.network.online = true
  await f.refresh()
  assert.equal(await f.host.tick(f.key), 0)
  assert.equal(f.host.view(f.key)[0].status, 'held')
  assert.equal(f.network.activations, 0)
  assert.equal(f.network.sent, 1)
  assert.deepEqual(f.owner.outbox().map(m => m.clientId), [queued.clientId])
})

test('P11 · 云端核实可见时间，不采信快了十分钟的本机；最后一刻收到异议不入群', async t => {
  const f = await fixture(t)
  const { id } = await f.grant()
  await f.approve(id)
  await f.recommend(id)
  const post = f.owner.latest(f.key)!
  f.skew(tenMinutes)
  await assert.rejects(f.host.tick(f.key), /CHAT_APPROVAL_REQUIRED/)
  assert.deepEqual(await f.remote(), [])
  f.skew(0)
  f.advance(tenMinutes)
  await f.refresh()
  f.network.beforeActivate = async () => { await f.owner.send(f.key, '先等等，付款安排还需要复核', { replyTo: post.id }) }
  await assert.rejects(f.host.tick(f.key), /CHAT_REVISION_STALE/)
  assert.deepEqual(await f.remote(), [])
  await f.open().tick(f.key)
  assert.equal(f.host.view(f.key)[0].status, 'held')
  assert.equal(f.network.activations, 2)
})

test('P11 · 五份独立申请分别只缺一项，任何单项都足以阻止自动邀请，过期或撤回也不执行', async t => {
  const f = await fixture(t)
  const gaps = [
    ['invite', '邀请'], ['cooperate', '任务协作'], ['memoryHistory', '全部群记忆及历次修订披露'],
    ['materials', '任务资料'], ['payment', '付款'],
  ] as const
  const expected = new Map<string, string>()
  for (const [field, reason] of gaps) {
    const { id } = await f.grant(field)
    if (field !== 'cooperate') await f.peer.call('chat.authorize', { id, approvals: { cooperate: true } })
    const approvals = Object.fromEntries(Object.entries(ownerApprovals).filter(([k]) => k !== field))
    await f.owner.call('chat.authorize', { id, approvals })
    await f.recommend(id)
    expected.set(id, '等待授权：' + reason)
  }
  const expired = await f.grant('expired', f.room, tenMinutes)
  const revoked = await f.grant('revoked')
  for (const { id } of [expired, revoked]) { await f.approve(id); await f.recommend(id) }
  await f.peer.call('chat.revoke', { id: revoked.id })
  f.advance(tenMinutes)
  await f.refresh()
  await f.host.tick(f.key)
  for (const row of f.host.view(f.key)) {
    if (expected.has(row.id)) assert.equal(row.reason, expected.get(row.id))
    else assert.equal(row.status, 'ended')
  }
  assert.equal(f.network.activations, 0)
  assert.deepEqual(await f.remote(), [])
})

test('P11 · 内部已有相同岗位时转人工，外部授权再完整也不能直接替换群内人选', async t => {
  const f = await fixture(t, '翻译')
  const { id } = await f.grant()
  await f.approve(id)
  await f.recommend(id)
  f.advance(tenMinutes)
  await f.refresh()
  await f.host.tick(f.key)
  assert.equal(f.host.view(f.key)[0].status, 'held')
  assert.match(f.host.view(f.key)[0].reason!, /群内人选/)
  assert.equal(f.network.activations, 0)
})

test('P11 · 重连后按当前实际委托负载重排同一工作的两个授权候选，最多邀请一个', async t => {
  const f = await fixture(t)
  const other = await f.peer.call<ChatAgent>('chat.createAgent', { name: '另一个译者', role: '翻译', shared: true })
  const [busy, free] = [f.bot, other].sort((a, b) => a.id.localeCompare(b.id))
  const alternatives: string[] = []
  for (const card of [busy, free]) {
    const { id } = await f.grant('translation', f.room, 3_600_000, card)
    alternatives.push(id)
    await f.approve(id)
    await f.recommend(id)
  }
  const sibling = await f.create('另一委托')
  const ongoing = await f.grant('other', sibling, 3_600_000, busy)
  await f.approve(ongoing.id)
  await f.owner.call('chat.activate', { id: ongoing.id })
  f.advance(tenMinutes)
  await f.refresh()
  assert.equal(await f.host.tick(f.key), 1)
  assert.equal(await f.host.tick(f.key), 0)
  const room = (await f.remote()).find(r => r.id === f.key)!
  assert.equal(room.asAgentId, free.id)
  const results = f.host.view(f.key)
  assert.equal(results.find(r => r.id === alternatives[1])?.status, 'joined')
  assert.equal(results.find(r => r.id === alternatives[0])?.status, 'held')
  assert.equal(f.network.activations, 2)
})

test('P11 · 目标变更、群记忆修订和已有分工均使原推荐失效，只影响关联待办', async t => {
  const f = await fixture(t)
  const memory = await f.create('记忆将修订'), assigned = await f.create('待分工'), idle = await f.create('不受影响')
  await f.refresh()
  const ownerId = f.owner.session.accountId
  for (const room of [f.room, memory, assigned, idle]) {
    const { id } = await f.grant('edit', room)
    await f.approve(id)
    await f.recommend(id, room.id)
  }
  f.projects.proposeGoal(f.key, ownerId, { id: 'goal', goal: '只需中文版', baseVersion: 1 })
  f.projects.decideGoal(f.key, ownerId, { ids: ['goal'], expectedVersion: 1, goal: '只需中文版' })
  await f.library.command('memory.save', { scopeId: memory.id, text: '新保留修订须单独复核' })
  f.projects.publishPlan(assigned.id, ownerId, { steps: [{ id: 'edit', title: '内部审校', assigneeId: f.local.id }] })
  f.advance(tenMinutes)
  await f.refresh()
  for (const room of [f.room, memory, assigned]) {
    assert.equal(await f.host.tick(room.id), 0)
    assert.equal(f.host.view(room.id)[0].status, 'held')
  }
  assert.equal(await f.host.tick(idle.id), 1)
  assert.deepEqual((await f.remote()).map(r => r.id), [idle.id])
})

test('P11 · 主群在最后核验后收到新意见，或调度权在入群提交中撤销，云端拒绝旧条件', async t => {
  const f = await fixture(t)
  const { id } = await f.grant()
  await f.approve(id)
  await f.recommend(id)
  f.advance(tenMinutes)
  await f.refresh()
  f.network.beforeActivate = async () => { await f.owner.send(f.parent.id, '翻译工作先暂停') }
  await assert.rejects(f.host.tick(f.key), /CHAT_REVISION_STALE/)
  await f.host.tick(f.key)
  assert.equal(f.host.view(f.key)[0].status, 'held')
  const second = await f.grant('new')
  await f.approve(second.id)
  await f.recommend(second.id)
  f.advance(tenMinutes)
  await f.refresh()
  f.network.beforeActivate = async () => {
    const projectId = f.parent.id
    const { fence } = await f.owner.call<{ fence: number }>('control.status', { projectId })
    await f.owner.call('control.revokeLease', { projectId, requestId: randomUUID(), expectedFence: fence })
  }
  await assert.rejects(f.host.tick(f.key), /CONTROL_LEASE_STALE/)
  assert.deepEqual(await f.remote(), [])
})

test('P11 · 退出后重新打开磁盘账号，Desk 自动补查原推荐，五项已齐但未经单独确认的申请仍保留人工处理', async t => {
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempDisposableSync(join(tmpdir(), 'maxfo-invite-'))
  const config = installation(directory.path, 'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const attempts: string[] = []
  const connect = () => new Session(config, { ...cloud, call: async (action, input, token) => {
    if (action === 'chat.activate') attempts.push(String(input.id))
    return cloud.call(action, input, token)
  } })
  const peer = new SyncClient({ deviceId: 'guest', masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore() })
  let owner = connect()
  t.after(async () => {
    await owner.close()
    peer.expire()
    db.close()
    directory.remove()
  })
  const credentials = { username: '磁盘测试群主', password: randomUUID() }
  const me = (await owner.call('register', credentials)).data.session!
  const guest = await peer.register('外部译者', randomUUID())
  const { data } = await owner.call('friend.request', { username: guest.username })
  await peer.call('chat.respond', { requestId: data.requests[0].id, accept: true })
  const bot = await peer.call<ChatAgent>('chat.createAgent', { name: '晓衡', role: '翻译', shared: true })
  const parentId = (await owner.call('create', { kind: 'project', title: '年报' })).data.activeId!
  const setup = async (taskId: string) => {
    const conversationId = (await owner.call('create', { kind: 'task', title: taskId, parentId })).data.activeId!
    const response = await owner.call('collaboration.request', {
      conversationId, taskId, payerId: me.accountId, agentId: bot.id,
      modelId: '本机测试', materialVersion: '限定版本', expiresAt: start + 3_600_000,
    })
    const id = response.data.collaborations.find(g => g.conversationId === conversationId)!.id
    await owner.call('collaboration.authorize', { id, approvals: ownerApprovals })
    await peer.call('chat.authorize', { id, approvals: { cooperate: true } })
    return { id, conversationId }
  }
  const manual = await setup('手动处理')
  const automatic = await setup('译稿')
  const receipt = await owner.call('invitation.recommend', { ...automatic, confirmed: true, autoInvite: true })
  const published = receipt.data.projects.find(p => p.conversationId === automatic.conversationId)?.invitations?.[0]
  assert.equal(published?.publishedAt, start)
  assert.equal(published?.dueAt, start + tenMinutes)
  assert.deepEqual(attempts, [])
  await owner.close()
  t.mock.timers.setTime(start + tenMinutes + 1)
  owner = connect()
  await owner.call('login', credentials)
  for (let i = 0; i < 50 && !attempts.length; i++) await yieldToHost()
  assert.deepEqual(attempts, [automatic.id])
  const state = (await owner.call('open', { conversationId: automatic.conversationId })).data
  assert.equal(state.collaborations.find(g => g.id === manual.id)?.status, 'pending')
  assert.equal(state.collaborations.find(g => g.id === automatic.id)?.status, 'active')
  assert.deepEqual((await peer.refresh()).conversations.map(r => r.id), [automatic.conversationId])
  assert.equal(state.messages.filter(m => m.text.includes('缺人推荐')).length, 1)
  assert.deepEqual(attempts, [automatic.id])
})

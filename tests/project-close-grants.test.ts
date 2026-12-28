import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { ProjectService, type CloseItem } from '../src/app/projects/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatAgent, Collaboration, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { HostControl } from '../src/host/control.ts'
import { Partners } from '../src/host/partners.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

class FaultStore extends SqliteStore {
  failAt = 0
  override set<T>(bucket: string, key: string, value: T) {
    if (bucket === 'chat.collaborations' && this.failAt && --this.failAt === 0) throw new Error('write failure')
    super.set(bucket, key, value)
  }
}

const commit = 'control.revokeProjectGrants'
async function fixture(t: TestContext) {
  let now = Date.now()
  const db = new FaultStore()
  const cloud = createCloud(db, { auth: { now: () => now } })
  const network = { commits: 0, before: async () => {}, after: async () => {}, offline: false }
  const call: Call = async (action, input, token) => {
    if (network.offline) throw new Error('CLOUD_UNAVAILABLE')
    if (action !== commit) return cloud.call(action, input, token)
    network.commits++
    await network.before()
    const response = await cloud.call(action, input, token)
    await network.after()
    return response
  }
  const clients: SyncClient[] = []
  const device = (deviceId: string) => {
    const client = new SyncClient({ deviceId, masterKey: randomBytes(32), now: () => now,
      call: deviceId === 'owner' ? call : cloud.call, openStore: () => new SqliteStore() })
    clients.push(client)
    return client
  }
  const hosts: { app: ProjectAutomation, control: HostControl, partners: Partners }[] = []
  t.after(async () => {
    network.offline = false
    for (const { app, control, partners } of hosts) {
      app.stop()
      await app.idle()
      control.close()
      partners.close()
    }
    for (const client of clients) client.expire()
    db.close()
  })
  const owner = device('owner'), guest = device('guest')
  const password = randomUUID()
  const account = await owner.register('年报群主', password)
  const other = await guest.register('译者', randomUUID())
  const friend = await owner.call<{id: string}>('chat.request', { username: other.username })
  await guest.call('chat.respond', { requestId: friend.id, accept: true })
  const bot = await guest.call<ChatAgent>('chat.createAgent', { name: '晓衡', role: '翻译', shared: true })
  const create = async (title: string, parentId?: string) => (await owner.call<ConversationView>('chat.create',
    { kind: parentId ? 'task' : 'project', title, parentId })).id
  const projectId = await create('年报')
  const child = await create('译稿', projectId)
  const invite = async (conversationId: string, status: 'active' | 'pending' | 'finished' = 'active',
    expiresAt = now + 600_000) => {
    const room = await owner.call<ConversationView>('chat.room', { conversationId })
    const { id } = await owner.call<Collaboration>('chat.requestCollaboration', {
      conversationId, agentId: bot.id, revision: room.revision, payerId: account.accountId, expiresAt,
      taskId: 'translation', modelId: 'test', materialVersion: '1', duration: status === 'finished' ? 'longTerm' : 'once',
    })
    if (status === 'pending') return id
    await guest.call('chat.authorize', { id, approvals: { cooperate: true } })
    await owner.call('chat.authorize', { id, approvals: { invite: true, memoryHistory: true, materials: true, payment: true } })
    await owner.call('chat.activate', { id })
    if (status === 'finished') await owner.call('chat.finish', { id })
    return id
  }
  const posts: string[] = []
  const start = async () => {
    const rooms = new Rooms(owner, await owner.refresh(), randomBytes(32))
    const partners = new Partners(owner, rooms, { generate: async () => assert.fail(), settings: () => assert.fail() })
    const control = new HostControl(owner, rooms)
    const app = new ProjectAutomation(owner.store, {
      workspace: 'demo', accountId: account.accountId, generate: async () => assert.fail(),
      post: async (_id, text) => { posts.push(text) }, authorize: (id, kind) => control.authorize(id, kind),
      partnerGrant: (id, grantId) => partners.partnerGrant(id, grantId),
      finishPartner: (id, grantId) => partners.finishPartner(id, grantId),
      projectGrants: id => partners.projectGrants(id),
      revokeProjectGrants: (id, snapshot) => partners.revokeProjectGrants(id, snapshot),
    })
    hosts.push({ app, control, partners })
    const sync = async () => {
      rooms.update(await owner.refresh())
      for (const room of rooms.state.conversations.toSorted((a, b) => Number(!!a.parentId) - Number(!!b.parentId))) {
        if (room.kind === 'project' || room.kind === 'task') app.ensure(rooms.view(room), rooms.state.agents)
      }
    }
    await sync()
    const checklist = () => app.command('project.checklist', { conversationId: projectId }) as Promise<CloseItem[]>
    const close = (checklist: CloseItem[], requestId: string = randomUUID()) =>
      app.command('project.close', { conversationId: projectId, requestId, checklist })
    return { app, control, partners, sync, checklist, close }
  }
  const spare = async () => {
    const next = device('spare')
    await next.login(account.username, password)
    await next.unlockHistory(account.recoveryKey!)
    return next
  }
  const status = async (id: string) => (await guest.refresh()).collaborations.find(g => g.id === id)?.status
  return { db, cloud, network, owner, guest, spare, projectId, child, create, invite, start, status, posts,
    now: () => now, advance: (ms: number) => { now += ms }, projects: new ProjectService(owner.store) }
}

test('P20 · 仅撤销本项目仍有效及待批准的协作，保留已结束的长期意愿和另一项目的成员', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const pending = await f.invite(await f.create('待定', f.projectId), 'pending')
  const finished = await f.invite(await f.create('已结束', f.projectId), 'finished')
  const outside = await f.create('另一译稿', await f.create('另一个项目'))
  const keep = await f.invite(outside)
  const { app, checklist, close } = await f.start()
  const list = await checklist()
  assert.deepEqual(list.map(i => i.id).sort(), [active, pending].sort())
  assert.ok(list.every(i => i.kind === 'grant' && i.action === 'revoke' && i.label.includes('晓衡')))
  assert.match(list.find(i => i.id === pending)!.label, /待批准/)
  await assert.rejects(close(list.slice(1)), /清单/)
  await assert.rejects(close([...list, list[0]]), /清单/)
  await assert.rejects(close(list.map(i => ({ ...i, action: 'preserve' }))), /授权需撤销/)
  await assert.rejects(close(list.map(i => ({ ...i, groupId: outside, id: keep }))), /清单/)
  await assert.rejects(app.command('project.checklist', { conversationId: f.child }), /项目大群/)
  const original = randomUUID()
  f.projects.registerObligation(f.child, f.owner.session.accountId, { id: 'report', kind: 'periodic', label: '月报' })
  await assert.rejects(close(list), /清单/)
  assert.equal(f.network.commits, 0)
  assert.equal(await f.status(active), 'active')
  const confirmed = await checklist()
  assert.deepEqual(await close(confirmed, original), { status: 'closed' })
  assert.deepEqual(await close(confirmed, original), { status: 'closed' })
  assert.equal(f.network.commits, 1)
  const after = await f.guest.refresh()
  for (const [id, status] of [[active, 'revoked'], [pending, 'revoked'], [finished, 'finished'], [keep, 'active']]) {
    assert.equal(after.collaborations.find(g => g.id === id)?.status, status)
  }
  assert.deepEqual(after.conversations.filter(g => g.kind === 'task').map(g => g.id), [outside])
  assert.equal(after.friends.length, 1)
  assert.equal(f.projects.getGroup(f.child).closedItems?.find(i => i.id === active)?.action, 'revoke')
  assert.ok(!f.projects.exportGroup(f.child, f.owner.session.accountId).closedItems?.some(i => i.kind === 'grant'))
  await assert.rejects(f.invite(f.child), /CHAT_PROJECT_BLOCKED/)
  await assert.rejects(f.create('迟到小群', f.projectId), /CHAT_PROJECT_BLOCKED/)
})

test('P20 · 审批、时钟或新增小群改变清单，旧确认与云端提交之间的变化也阻止整笔撤销', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const pending = await f.invite(await f.create('另一小群', f.projectId), 'pending', f.now() + 90_000)
  const { checklist, close, sync } = await f.start()
  const old = await checklist()
  f.network.before = async () => {
    await f.guest.call('chat.authorize', { id: pending, approvals: { cooperate: true } })
  }
  await assert.rejects(close(old), /清单有变化/)
  assert.equal(await f.status(active), 'active')
  const changed = await checklist()
  assert.notEqual(changed.find(i => i.id === pending)?.revision, old.find(i => i.id === pending)?.revision)
  await assert.rejects(close(old), /清单有变化/)
  f.network.before = async () => { f.advance(91_000) }
  await assert.rejects(close(changed), /清单有变化/)
  assert.equal(await f.status(active), 'active')
  assert.equal(await f.status(pending), 'revoked')
  const latest = await checklist()
  f.network.before = async () => { await f.create('新增小群', f.projectId) }
  await assert.rejects(close(latest), /清单有变化/)
  await assert.rejects(checklist(), /同步/)
  f.network.before = async () => {}
  await sync()
  await close(await checklist())
  assert.equal(await f.status(active), 'revoked')
  f.advance(-91_000)
  assert.equal(await f.status(pending), 'revoked')
  await assert.rejects(f.owner.call('chat.authorize', { id: pending, approvals: { invite: true } }), /GRANT_STALE/)
})

test('P20 · 未签名、持有者以外的设备、子群和交易中途失去调度权均不能批量撤权', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const spare = await f.spare()
  const { control, partners, checklist, close } = await f.start()
  const { projectId } = f
  assert.equal(await control.authorize(projectId, 'dispatch'), true)
  const { grants, groupIds, released, fence, controlRevision: expectedRevision } = await partners.projectGrants(projectId)
  const args = { projectId, fence, expectedRevision, expected: { grants, groupIds, released } }
  await assert.rejects(f.cloud.call(commit, args, f.owner.session.token), /SIGNATURE_INVALID/)
  await assert.rejects(spare.call(commit, args), /LEASE_STALE/)
  await assert.rejects(f.guest.call('control.projectGrants', { projectId }), /FORBIDDEN/)
  await assert.rejects(f.owner.call('control.projectGrants', { projectId: f.child }), /FORBIDDEN/)
  await assert.rejects(f.owner.call(commit, { ...args, expected: { ...args.expected, grants: [] } }), /GRANT_STALE/)
  f.network.before = async () => {
    await spare.call('control.acquire', { projectId, requestId: randomUUID(), expectedFence: fence, confirmed: true })
  }
  await assert.rejects(close(await checklist()), /RECOVERY_REQUIRED/)
  assert.equal(await f.status(active), 'active')
  assert.equal(f.projects.getGroup(projectId).status, 'active')
})

test('P20 · 第二次撤权写入故障时全部回滚，丢失成功应答只查原回执', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const second = await f.invite(await f.create('第二组', f.projectId))
  const { checklist, close } = await f.start()
  const list = await checklist()
  const requestId = randomUUID()
  f.db.failAt = 2
  await assert.rejects(close(list, requestId), /write failure/)
  assert.equal(await f.status(active), 'active')
  assert.equal(await f.status(second), 'active')
  assert.equal(f.projects.getGroup(f.projectId).status, 'active')
  f.network.after = async () => { throw new Error('CLOUD_RESULT_UNKNOWN') }
  await close(list, requestId)
  assert.equal(f.network.commits, 2)
  assert.equal(f.posts.length, 1)
  assert.equal(await f.status(active), 'revoked')
  assert.equal(await f.status(second), 'revoked')
})

test('P20 · 撤权提交后断网，重开沿用原回执和确认，不能换内容或重复撤销', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const first = await f.start()
  const list = await first.checklist()
  const requestId = randomUUID()
  f.network.after = async () => {
    f.network.offline = true
    throw new Error('CLOUD_RESULT_UNKNOWN')
  }
  await assert.rejects(first.close(list, requestId), /CLOUD_UNAVAILABLE/)
  assert.equal(f.projects.getGroup(f.projectId).status, 'active')
  assert.equal(await f.status(active), 'revoked')
  assert.deepEqual(f.posts, [])
  first.app.stop()
  first.control.close()
  first.partners.close()
  f.network.offline = false
  const second = await f.start()
  assert.deepEqual(await second.checklist(), [])
  for (const kind of ['dispatch', 'generate', 'deliver'] as const) {
    assert.equal(await second.control.authorize(f.child, kind), false)
  }
  assert.equal(await second.control.authorize(f.projectId, 'close'), true)
  await assert.rejects(second.close([], requestId), /同一请求编号/)
  await second.close(list, requestId)
  assert.equal(f.network.commits, 1)
  assert.equal(f.projects.getGroup(f.child).status, 'closed')
  assert.equal(f.posts.length, 1)
})

test('P20 · 回执在途时新增本机安排，重新核对后保留原撤权证据', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const { checklist, close } = await f.start()
  f.network.after = async () => {
    f.projects.registerObligation(f.child, f.owner.session.accountId, { id: 'late', kind: 'periodic', label: '周报' })
  }
  await assert.rejects(close(await checklist()), /清单有变化/)
  assert.equal(await f.status(active), 'revoked')
  assert.equal(f.projects.getGroup(f.child).status, 'active')
  const next = await checklist()
  assert.deepEqual(next.map(item => item.id), ['late'])
  await close(next)
  assert.equal(f.network.commits, 1)
  assert.deepEqual(f.projects.getGroup(f.child).closedItems?.map(i => i.id).sort(), [active, 'late'].sort())
})

test('P20 · 撤权回执晚于移交申请，原调度端需重新获准才能核对本地结项', async t => {
  const f = await fixture(t)
  const active = await f.invite(f.child)
  const spare = await f.spare()
  const { projectId } = f
  const { close, checklist } = await f.start()
  const items = await checklist()
  const requestId = randomUUID()
  const transferId = randomUUID()
  f.network.after = async () => {
    await spare.call('control.acquire', { projectId, requestId: transferId, expectedFence: 1, confirmed: true })
  }
  await assert.rejects(close(items, requestId), /调度资格/)
  assert.equal(await f.status(active), 'revoked')
  assert.deepEqual(f.posts, [])
  assert.equal(f.projects.getGroup(projectId).status, 'active')
  await spare.call('control.cancelTransfer', { projectId, transferId, requestId: randomUUID(), expectedFence: 1 })
  await close(items, requestId)
  assert.equal(f.network.commits, 1)
  assert.equal(f.projects.getGroup(projectId).status, 'closed')
})

test('P20 · 外发结果在撤权应答丢失期间抵达，结项回执仍保留原待核对引用', async t => {
  const f = await fixture(t)
  const { owner, projectId } = f
  const { checklist, close, control, partners } = await f.start()
  assert.equal(await control.authorize(projectId, 'dispatch'), true)
  const { fence, controlRevision: expectedRevision } = await partners.projectGrants(projectId)
  const operation = {
    projectId, expectedRevision, fence, confirmed: true, recoverable: true, expiresAt: f.now() + 90_000,
    approvalId: randomUUID(), decisionId: randomUUID(), operationId: randomUUID(), effectId: randomUUID(),
    attemptId: randomUUID(), actorDeviceId: owner.session.deviceId, objectId: 'draft', action: 'send',
    purpose: 'report', recipientId: 'reviewer', endpointId: 'mail', inputVersion: '1',
    contentHash: randomBytes(32).toString('hex'), parametersHash: randomBytes(32).toString('hex'),
  }
  await owner.call('control.approve', operation)
  await owner.call('control.prepare', operation)
  await owner.call('control.release', operation)
  const before = await checklist()
  assert.deepEqual(before.map(i => i.id), ['effect:' + operation.decisionId])
  f.network.after = async () => {
    await owner.call('control.receipt', { ...operation, result: 'completed', evidenceHash: randomBytes(32).toString('hex') })
    throw new Error('CLOUD_TIMEOUT')
  }
  await close(before)
  assert.equal(f.network.commits, 1)
  assert.deepEqual(await owner.call('control.pending', { projectId }), [])
  assert.deepEqual(f.projects.getGroup(projectId).closedItems, before)
  assert.equal(f.projects.getGroup(projectId).obligations[0].status, 'checking')
  assert.equal((await checklist()).length, 1)
})

test('P20 · 候选已收到时本地邀请与云授权合并确认，撤权不删除译稿', async t => {
  const f = await fixture(t)
  const id = await f.invite(f.child)
  const { app, checklist, close, partners } = await f.start()
  const grant = await partners.partnerGrant(f.child, id)
  assert.ok(grant)
  // Enter at the trusted result port. The signed reply transport is covered in host-partners.
  await app.receivePartnerResult({ grant, requestId: randomUUID(), replyId: randomUUID(),
    agentName: '晓衡', title: '收入', text: 'Revenue' })
  const list = await checklist()
  assert.deepEqual(list.filter(i => i.id === id).map(i => i.kind), ['grant'])
  assert.equal(list.find(i => i.id === grant.taskId)?.action, 'preserve')
  await close(list)
  assert.equal(await f.status(id), 'revoked')
  const group = f.projects.getGroup(f.child)
  assert.equal(group.invitations.find(i => i.id === id)?.status, 'ended')
  assert.equal(app.view(f.child)?.tasks[0].text, 'Revenue')
  const spare = await f.spare()
  const rooms = new Rooms(spare, await spare.refresh(), randomBytes(32))
  const reader = new ProjectAutomation(spare.store, {
    workspace: 'demo', accountId: spare.session.accountId, generate: async () => assert.fail(), post: async () => assert.fail(),
  })
  try {
    for (const key of [f.projectId, f.child]) reader.ensure(rooms.view(rooms.room(key)), rooms.state.agents)
    for (const key of [f.projectId, f.child]) reader.restore(key, app.snapshot(key))
    assert.equal(reader.view(f.child)?.status, 'closed')
    assert.equal(reader.view(f.child)?.tasks[0].text, 'Revenue')
    assert.deepEqual(new ProjectService(spare.store).getGroup(f.child).invitations, [])
  } finally { reader.stop() }
})

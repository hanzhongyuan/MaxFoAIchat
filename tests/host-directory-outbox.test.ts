import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, HostResponse, Input } from '../src/shared/api.ts'

const mutations = new Set(['chat.createAgent', 'chat.copyAgent', 'chat.create', 'chat.invite', 'chat.remove',
  'chat.archive', 'chat.announce'])
const rows = (data: AppState) => data.directoryOutbox ?? []
const target = (room: Conversation) => ({ conversationId: room.id, viewKey: room.viewKey, revision: room.revision })
const invitation = (room: Conversation, accountId: string) => ({ ...target(room), accountId, remove: false })
const card = () => ({ requestId: randomUUID(), name: '小程', role: '文稿校对', profile: { instructions: '仅本机可见的校对规则' } })

function room(data: AppState, id: string) {
  const row = data.conversations.find(r => r.id === id)
  assert.ok(row?.viewKey && row.revision !== undefined)
  return row
}

function queued(reply: HostResponse, action: string) {
  const result = reply.result as { queued: boolean, id: string }
  assert.equal(result?.queued, true)
  assert.ok(typeof result.id === 'string' && result.id)
  const row = rows(reply.data).find(item => item.id === result.id)
  assert.ok(row && row.title.trim())
  assert.equal(row.action, action)
  return row
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'dir-queue-'))
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const link = { offline: false, call: cloud.call }
  const actions: string[] = [], writes: { action: string, input: Input }[] = []
  let notify!: () => void
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, changed) { notify = changed; return () => {} },
    async call(action, input, token) {
      actions.push(action)
      if (mutations.has(action)) writes.push({ action, input })
      if (link.offline) throw new Error('CLOUD_UNAVAILABLE')
      return link.call(action, input, token)
    },
  }
  const host = new Session(config, remote)
  const clients: SyncClient[] = []
  const device = () => {
    const client = new SyncClient({
      deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
    })
    clients.push(client)
    return client
  }
  t.after(async () => {
    link.offline = false
    link.call = cloud.call
    await host.close()
    for (const client of clients) client.expire()
    db.close()
    dir.remove()
  })
  const user = { username: '目录群主', password: randomUUID() }
  await host.call('register', user)
  const friend = async (name: string) => {
    const peer = device()
    const { accountId } = await peer.register(name, randomUUID())
    const request = await peer.call<{ id: string }>('chat.request', { username: user.username })
    await host.call('friend.respond', { requestId: request.id, accept: true })
    return { peer, accountId }
  }
  const otherDevice = async () => {
    const client = device()
    const { deviceId, challenge } = await client.login(user.username, user.password)
    await host.call('device.trust', { deviceId, challenge })
    assert.equal(await client.tryDeviceUnlock(), true)
    return client
  }
  const group = async (title: string, memberIds: string[] = []) => {
    const { data } = await host.call('create', { kind: 'group', title, memberIds, requestId: randomUUID() })
    return room(data, data.activeId!)
  }
  const refresh = async () => {
    notify()
    return (await host.call('state', {})).data
  }
  const disconnect = async () => {
    link.offline = true
    assert.equal((await refresh()).online, false)
    actions.length = writes.length = 0
  }
  const loseReply = (mutation: string) => {
    link.call = async (action, input, token) => {
      const result = await cloud.call(action, input, token)
      if (action === mutation) {
        link.call = cloud.call
        link.offline = true
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return result
    }
  }
  const reconnect = async () => {
    link.offline = false
    assert.equal((await host.call('server.reconnect', {})).result, true)
  }
  const local = async () => (await host.call('directory.view', { localOnly: true })).data
  const until = async (ok: (data: AppState) => boolean = data => !rows(data).length) => {
    const deadline = performance.now() + 5000
    let data = await local()
    while (!ok(data) && performance.now() < deadline) {
      await delay(10)
      data = await local()
    }
    assert.ok(ok(data), '未等到预期目录状态 ' + JSON.stringify(rows(data)))
    return data
  }
  const submit = (action: string, input: Input) =>
    host.call(action, { ...input, interactive: true, syncOnConnect: true })
  const queue = async (action: string, input: Input) => queued(await submit(action, input), action)
  const cancel = (id: string) => host.call('directory.cancel', { id, interactive: true })
  return { host, user, cloud, link, actions, writes, group, friend, otherDevice, refresh, disconnect, reconnect,
    local, until, submit, queue, cancel, loseReply }
}

test('离线建卡、复制、建群和发起私聊不伪造目录，取消的群不会创建', async t => {
  const f = await fixture(t)
  const { accountId, peer } = await f.friend('同事')
  const source = await f.host.call('agent.create', { name: '小齐', role: '复核', requestId: randomUUID() })
  const agentId = source.data.agents[0].id
  const current = await f.group('当前会话')
  await f.disconnect()
  await assert.rejects(f.host.call('agent.create', { ...card(), interactive: true }), /离线|重连/)
  const draft = card()
  const created = await f.queue('agent.create', draft)
  assert.equal((await f.queue('agent.create', draft)).id, created.id)
  await assert.rejects(f.submit('agent.create', { ...draft, name: '同编号不同内容' }))
  await f.queue('agent.copy', { requestId: randomUUID(), name: '小齐副本', agentId })
  await f.queue('create', { kind: 'group', requestId: randomUUID(), title: '待建小组', memberIds: [accountId] })
  await f.queue('create', { kind: 'direct', requestId: randomUUID(), memberIds: [accountId] })
  const unwanted = await f.queue('create', { kind: 'group', requestId: randomUUID(), title: '已取消' })
  const offline = await f.local()
  assert.equal(rows(offline).length, 5)
  assert.ok(rows(offline).every(row => row.status === 'pending' && row.canCancel))
  assert.doesNotMatch(JSON.stringify(rows(offline)), /仅本机可见/)
  assert.deepEqual(offline.agents.map(a => a.id), [agentId])
  assert.equal(offline.conversations.length, 2)
  assert.deepEqual((await peer.refresh()).conversations, [])
  const cancelled = await f.cancel(unwanted.id)
  assert.equal(rows(cancelled.data).length, 4)
  assert.equal(f.writes.length, 0)
  await f.reconnect()
  const done = await f.until()
  assert.equal(done.activeId, current.id)
  assert.equal(done.agents.length, 3)
  const author = done.agents.find(a => a.name === draft.name)!
  assert.equal(done.agentProfiles?.[author.id]?.instructions, draft.profile.instructions)
  assert.equal(done.agents.find(a => a.name === '小齐副本')?.role, '复核')
  assert.equal(done.conversations.filter(r => r.kind === 'ai').length, 3)
  assert.ok(!done.conversations.some(r => r.title === '已取消'))
  const visible = (await peer.refresh()).conversations
  assert.equal(visible.filter(r => r.kind === 'direct').length, 1)
  assert.equal(visible.filter(r => r.title === '待建小组').length, 1)
  assert.doesNotMatch(JSON.stringify(f.writes), /仅本机可见|已取消/)
})

test('离线邀请、归档和公告分属不同会话，恢复时先同步目录，在途邀请不能取消', async t => {
  const f = await fixture(t)
  const { accountId, peer } = await f.friend('新同事')
  const team = await f.group('项目交流')
  const old = await f.group('已完结')
  const board = await f.group('公告栏')
  const sent = await f.host.call('send', { conversationId: board.id, text: '周五验收', requestId: randomUUID() })
  const announcement = sent.data.messages.at(-1)!
  await f.disconnect()
  const invite = await f.queue('group.member', invitation(team, accountId))
  assert.equal(invite.conversationId, team.id)
  await f.queue('archive', { ...target(old), archived: true })
  await f.queue('group.announce', { ...target(board), messageId: announcement.id, requestId: randomUUID() })
  const before = await f.local()
  assert.equal(room(before, old.id).archived, false)
  assert.equal(room(before, board.id).announcement, undefined)
  assert.deepEqual(room(before, team.id).memberIds, team.memberIds)
  assert.equal(f.writes.length, 0)
  const release = Promise.withResolvers<void>()
  let started = false
  f.link.call = async (action, input, token) => {
    if (action === 'chat.invite') { started = true; await release.promise }
    return f.cloud.call(action, input, token)
  }
  try {
    await f.reconnect()
    const syncing = await f.until(data => started && rows(data).some(row => row.id === invite.id && row.status === 'syncing'))
    assert.equal(rows(syncing).find(row => row.id === invite.id)?.canCancel, false)
    assert.equal(room(syncing, team.id).memberIds.includes(accountId), false)
    assert.ok(!(await peer.refresh()).conversations.some(r => r.id === team.id))
    await assert.rejects(f.cancel(invite.id))
    await f.host.call('open', { ...target(team), localOnly: true })
  } finally { release.resolve() }
  const done = await f.until()
  assert.ok(f.actions.indexOf('chat.state') >= 0 && f.actions.indexOf('chat.state') < f.actions.findIndex(a => mutations.has(a)))
  assert.equal(done.activeId, team.id)
  assert.equal(room(done, old.id).archived, true)
  assert.equal(room(done, board.id).announcement, announcement.text)
  assert.ok(room(done, team.id).memberIds.includes(accountId))
  assert.ok((await peer.refresh()).conversations.some(r => r.id === team.id))
  assert.deepEqual(f.writes.map(w => w.action).sort(), ['chat.announce', 'chat.archive', 'chat.invite'])
})

test('另一台认可设备改变群成员后，旧邀请暂停，其他会话正常恢复，受阻项可取消', async t => {
  const f = await fixture(t)
  const original = await f.friend('原成员')
  const guest = await f.friend('待邀请成员')
  const group = await f.group('核实范围', [original.accountId])
  const other = await f.group('另一个会话')
  const device = await f.otherDevice()
  const remote = (await device.refresh()).conversations.find(r => r.id === group.id)!
  await f.disconnect()
  const member = invitation(group, guest.accountId)
  await assert.rejects(f.submit('group.member', { ...member, revision: group.revision! + 1 }))
  await assert.rejects(f.submit('group.member', { ...member, viewKey: randomUUID() }))
  assert.deepEqual(rows(await f.local()), [])
  const pending = await f.queue('group.member', member)
  await f.queue('archive', { ...target(other), archived: true })
  await device.call('chat.remove', {
    conversationId: group.id, revision: remote.revision, membershipId: remote.membershipId, accountId: original.accountId,
  })
  f.link.offline = false
  await f.refresh()
  const done = await f.until(data => rows(data).length === 1 && rows(data)[0].status === 'blocked')
  const blocked = rows(done)[0]
  assert.equal(blocked.id, pending.id)
  assert.ok(blocked.issue?.trim())
  assert.equal(blocked.canCancel, true)
  assert.equal(room(done, other.id).archived, true)
  assert.equal(room(done, group.id).revision, group.revision! + 1)
  assert.ok(!room(done, group.id).memberIds.includes(guest.accountId))
  assert.equal(rows(await f.refresh())[0].status, 'blocked')
  assert.deepEqual(rows((await f.cancel(blocked.id)).data), [])
  await f.refresh()
  assert.deepEqual(f.writes.map(w => w.action), ['chat.archive'])
  assert.ok(!(await guest.peer.refresh()).conversations.some(r => r.id === group.id))
})

for (const lost of ['chat.createAgent', 'chat.create']) {
  test('智能体创建已提交但 ' + lost + ' 回执丢失，恢复只保留一张卡和一个私聊', async t => {
    const f = await fixture(t)
    const draft = card()
    f.loseReply(lost)
    const pending = await f.queue('agent.create', draft)
    assert.equal(pending.canCancel, false)
    await assert.rejects(f.cancel(pending.id))
    await f.reconnect()
    await f.until()
    const done = await f.refresh()
    assert.equal(done.agents.length, 1)
    const agent = done.agents[0]
    assert.equal(agent.name, draft.name)
    assert.equal(done.agentProfiles?.[agent.id]?.instructions, draft.profile.instructions)
    assert.equal(done.conversations.length, 1)
    assert.equal(done.conversations[0].kind, 'ai')
    assert.deepEqual(done.conversations[0].agentIds, [agent.id])
    const keys = (name: string) => new Set(f.writes.filter(w => w.action === name).map(w => w.input.requestId))
    assert.deepEqual(keys('chat.createAgent'), new Set([draft.requestId]))
    assert.equal(keys('chat.create').size, 1)
    assert.doesNotMatch(JSON.stringify(f.writes), /仅本机可见/)
  })
}

test('邀请已生效但回执丢失，按恢复后的真实成员表核销，不再邀请或误报冲突', async t => {
  const f = await fixture(t)
  const { accountId, peer } = await f.friend('已加入')
  const group = await f.group('回执核对')
  f.writes.length = 0
  f.loseReply('chat.invite')
  await f.queue('group.member', invitation(group, accountId))
  assert.ok(!room(await f.local(), group.id).memberIds.includes(accountId))
  assert.ok((await peer.refresh()).conversations.some(r => r.id === group.id))
  await f.reconnect()
  const updated = room(await f.until(), group.id)
  assert.ok(updated.memberIds.includes(accountId))
  assert.equal(updated.revision, group.revision! + 1)
  await f.refresh()
  assert.deepEqual(f.writes.map(w => w.action), ['chat.invite'])
})

test('操作途中失去连接，另一账号不能查看或执行原账号的待建群，重新登录后恢复', async t => {
  const f = await fixture(t)
  const draft = { kind: 'group', title: '仅原账号创建', requestId: randomUUID() }
  f.link.offline = true
  const queued = await f.queue('create', draft)
  assert.deepEqual(f.writes.map(w => w.action), ['chat.create'])
  assert.equal((await f.local()).conversations.length, 0)
  f.writes.length = 0
  await f.host.call('logout', {})
  f.link.offline = false
  const other = await f.host.call('register', { username: '其他账号', password: randomUUID() })
  assert.deepEqual(rows(other.data), [])
  await f.cancel(queued.id)
  await f.reconnect()
  assert.equal((await f.refresh()).conversations.length, 0)
  assert.equal(f.writes.length, 0)
  await f.host.call('logout', {})
  const original = await f.host.call('login', f.user)
  await f.refresh()
  const done = await f.until(data => !rows(data).length && data.conversations.length === 1)
  assert.equal(done.conversations[0].ownerId, original.data.session?.accountId)
  assert.equal(done.conversations[0].title, draft.title)
  assert.deepEqual(f.writes.map(w => [w.action, w.input.requestId]), [['chat.create', draft.requestId]])
})

test('项目建成后丢回执，按同一编号找回项目、真实群管和本机目标', async t => {
  const f = await fixture(t)
  const draft = { kind: 'project', requestId: randomUUID(), title: '验收专组', goal: '核对三批清单的缺项' }
  f.loseReply('chat.create')
  await f.queue('create', draft)
  const offline = await f.local()
  assert.equal(offline.projects.length, 0)
  assert.equal(offline.agents.length, 0)
  assert.equal(offline.conversations.length, 0)
  await f.reconnect()
  await f.until()
  const done = await f.refresh()
  assert.equal(done.conversations.length, 1)
  const [project] = done.conversations
  assert.equal(project.title, draft.title)
  assert.equal(project.kind, 'project')
  assert.ok(project.managerId && project.agentIds.includes(project.managerId))
  assert.deepEqual(done.agents.filter(a => a.manager).map(a => a.id), [project.managerId])
  assert.deepEqual(done.projects.map(p => [p.conversationId, p.goal]), [[project.id, draft.goal]])
  assert.deepEqual(new Set(f.writes.map(w => w.input.requestId)), new Set([draft.requestId]))
  assert.ok(!JSON.stringify(f.writes).includes(draft.goal))
})

test('断线期间另一台设备有新发言并改了公告，旧的归档和公告均暂停', async t => {
  const f = await fixture(t)
  const team = await f.group('工作安排')
  const sent = await f.host.call('send', { conversationId: team.id, requestId: randomUUID(), text: '原定周二' })
  const original = sent.data.messages.at(-1)!
  const device = await f.otherDevice()
  const remote = (await device.refresh()).conversations.find(r => r.id === team.id)!
  await f.disconnect()
  await f.queue('archive', { ...target(team), archived: true })
  await f.queue('group.announce', { ...target(team), messageId: original.id, requestId: randomUUID() })
  const update = await device.send(team.id, '已变更为周三')
  await device.call('chat.announce', {
    conversationId: team.id, revision: remote.revision, membershipId: remote.membershipId,
    messageId: update.id, requestId: randomUUID(),
  })
  await f.reconnect()
  const done = await f.until(data => rows(data).length === 2 && rows(data).every(row => row.status === 'blocked'))
  assert.ok(rows(done).every(row => row.issue && row.canCancel))
  assert.equal(room(done, team.id).archived, false)
  const latest = (await device.refresh()).conversations.find(r => r.id === team.id)!
  assert.equal(latest.announcementId, update.id)
  assert.equal(latest.archived, false)
  assert.equal(f.writes.length, 0)
})

test('待移出成员仍有可见权，生效前不接收会向该成员公开的新消息', async t => {
  const f = await fixture(t)
  const { accountId, peer } = await f.friend('待移出成员')
  const team = await f.group('成员调整', [accountId])
  await f.disconnect()
  await f.queue('group.member', { ...target(team), accountId, remove: true })
  assert.ok(room(await f.local(), team.id).memberIds.includes(accountId))
  assert.ok((await peer.refresh()).conversations.some(r => r.id === team.id))
  await assert.rejects(f.host.call('send', {
    ...target(team), text: '仅变更后的成员可见', requestId: randomUUID(), background: true, syncOnConnect: true,
  }), /移出|接收人/)
  assert.deepEqual((await f.local()).outbox, [])
  await f.reconnect()
  const done = await f.until()
  assert.ok(!room(done, team.id).memberIds.includes(accountId))
  assert.ok(!(await peer.refresh()).conversations.some(r => r.id === team.id))
  assert.deepEqual(f.writes.map(w => w.action), ['chat.remove'])
  assert.ok(!f.actions.includes('chat.send'))
})

test('离线授权到期后不能新增或修改，原账号仍可在本机撤回未提交的操作', async t => {
  const f = await fixture(t)
  await f.disconnect()
  const draft = card()
  const pending = await f.queue('agent.create', draft)
  assert.equal(pending.canCancel, true)
  t.mock.timers.setTime(Date.now() + 24 * 60 * 60_000)
  const expired = await f.local()
  assert.equal(expired.canAskOffline, false)
  await assert.rejects(f.submit('agent.create', card()), /授权|联网/)
  await assert.rejects(f.submit('agent.create', { ...draft, name: '改名' }), /授权|联网/)
  assert.deepEqual(rows(await f.local()), [pending])
  assert.deepEqual(rows((await f.cancel(pending.id)).data), [])
  assert.equal(f.actions.length, 0)
  await f.reconnect()
  assert.equal((await f.refresh()).agents.length, 0)
  assert.equal(f.writes.length, 0)
})

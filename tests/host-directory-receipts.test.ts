import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, HostResponse, Input } from '../src/shared/api.ts'

function gate() {
  return { entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() }
}

// A watchdog prevents a regression from leaving the test stuck behind its own
// gate. The ordering assertions below use real cloud receipts, not a stopwatch.
async function whileHeld<T>(work: Promise<T>) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('请求仍在等待被挂起的旧操作')), 3000)
    })])
  } finally { clearTimeout(timer) }
}

function room(data: AppState, id: string) {
  const target = data.conversations.find(r => r.id === id)
  assert.ok(target?.viewKey)
  assert.ok(target.revision)
  return target
}

function card() {
  return { interactive: true, requestId: randomUUID(), name: '小程', role: '文稿校对',
    profile: { instructions: '仅在本机保留的行文要求' } }
}

function created(response: HostResponse) {
  const { conversationId } = response.result as { conversationId: string }
  const chat = room(response.data, conversationId)
  const agent = response.data.agents.find(a => a.id === chat.agentIds[0])
  assert.ok(agent)
  assert.equal(agent.ownerId, response.data.session?.accountId)
  assert.equal(chat.kind, 'ai')
  assert.equal(chat.ownerId, agent.ownerId)
  assert.deepEqual(chat.memberIds, [agent.ownerId])
  assert.deepEqual(chat.agentIds, [agent.id])
  return { agent, chat }
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'room-change-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const gates = new Map<string, ReturnType<typeof gate>>()
  const hold = (action: string) => {
    const latch = gate()
    gates.set(action, latch)
    return latch
  }
  const actions: string[] = []
  const writes: { action: string; input: Input }[] = []
  const faults = { before: '', after: '', stale: '' }
  let notify: () => void
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    async call(action, input, token) {
      actions.push(action)
      if (['chat.createAgent', 'chat.create', 'chat.invite', 'chat.remove'].includes(action)) {
        writes.push({ action, input })
      }
      if (faults.before === action) throw new Error('CLOUD_UNAVAILABLE')
      if (faults.stale === action) throw new Error('SYNC_STALE_ROOM')
      const result = await cloud.call(action, input, token)
      // Suspend the response after the server has taken its snapshot or
      // committed its write. A stale poll must not undo a newer receipt.
      const latch = gates.get(action)
      if (latch) {
        latch.entered.resolve()
        await latch.resume.promise
      }
      if (faults.after === action) throw new Error('CLOUD_RESULT_UNKNOWN')
      return result
    },
    watch(_token, changed) {
      notify = changed
      return () => {}
    },
  }
  const host = new Session(installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64')), remote)
  const peer = new SyncClient({
    deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
  })
  t.after(async () => {
    for (const latch of gates.values()) latch.resume.resolve()
    await host.close()
    peer.expire()
    db.close()
    dir.remove()
  })
  const owner = (await host.call('register', { username: '群主', password: randomUUID() })).data.session!
  const friend = async () => {
    const person = await peer.register('同事', randomUUID())
    const request = await peer.call<{ id: string }>('chat.request', { username: owner.username })
    await host.call('friend.respond', { requestId: request.id, accept: true })
    return person.accountId
  }
  const group = async (title: string, kind = 'group') => {
    const { data } = await host.call('create', { requestId: randomUUID(), title, kind, memberIds: [], agentIds: [] })
    return room(data, data.activeId!)
  }
  const open = (target: Conversation) => host.call('open', {
    localOnly: true, conversationId: target.id, viewKey: target.viewKey,
  })
  const member = (target: Conversation, input: Input) => host.call('group.member', {
    interactive: true, conversationId: target.id, viewKey: target.viewKey, revision: target.revision,
    remove: false, ...input,
  })
  const refresh = () => {
    notify()
    return host.call('state', {})
  }
  const pausePoll = async () => {
    await turn()
    const directory = hold('chat.state')
    const pending = refresh()
    await whileHeld(directory.entered.promise)
    actions.length = 0
    writes.length = 0
    return async () => {
      directory.resume.resolve()
      await pending
    }
  }
  return { host, peer, friend, group, open, member, refresh, pausePoll, hold, faults, actions, writes }
}

test('创建智能体只等建卡与私聊回执，旧目录迟到也不会移除新会话', async t => {
  const { host, pausePoll, actions, writes, open } = await fixture(t)
  const release = await pausePoll()
  const input = card()
  const result = await whileHeld(host.call('agent.create', input))
  const { agent, chat } = created(result)
  assert.equal(result.data.interactiveDirectory, true)
  assert.equal(agent.name, input.name)
  assert.equal(agent.role, input.role)
  assert.equal(result.data.agentProfiles?.[agent.id]?.instructions, input.profile.instructions)
  assert.deepEqual(actions, ['chat.createAgent', 'chat.create'])
  assert.equal(writes[0].input.requestId, input.requestId)
  assert.deepEqual(writes[1].input.agentIds, [agent.id])
  assert.doesNotMatch(JSON.stringify(writes), /仅在本机保留/)
  assert.equal((await whileHeld(open(chat))).data.activeId, chat.id)
  await release()
  const { data } = await open(chat)
  assert.equal(room(data, chat.id).viewKey, chat.viewKey)
  assert.ok(data.agents.some(a => a.id === agent.id))
})

test('真人入群和移出只等当前群回执，等待中可以切换会话，旧轮询不能覆盖新版本', async t => {
  const { friend, group, open, member, hold, pausePoll, actions, writes, peer } = await fixture(t)
  const accountId = await friend()
  const other = await group('乙群')
  const target = await group('甲群')
  const release = await pausePoll()
  const invite = hold('chat.invite')
  const joining = member(target, { accountId })
  await whileHeld(invite.entered.promise)
  const switched = (await whileHeld(open(other))).data
  assert.equal(switched.activeId, other.id)
  assert.ok(!room(switched, target.id).memberIds.includes(accountId))
  invite.resume.resolve()
  const { data } = await whileHeld(joining)
  const joined = room(data, target.id)
  assert.equal(data.activeId, other.id)
  assert.equal(joined.viewKey, target.viewKey)
  assert.equal(joined.revision, target.revision! + 1)
  assert.ok(joined.memberIds.includes(accountId))
  assert.equal(joined.members?.find(m => m.accountId === accountId)?.username, '同事')
  assert.ok((await peer.refresh()).conversations.some(r => r.id === target.id))
  const removed = room((await whileHeld(member(joined, { accountId, remove: true }))).data, target.id)
  assert.ok(!removed.memberIds.includes(accountId))
  assert.equal(removed.revision, joined.revision! + 1)
  assert.deepEqual(actions, ['chat.invite', 'chat.remove'])
  assert.deepEqual(writes.map(w => w.input.revision), [target.revision, joined.revision])
  await release()
  const after = (await open(other)).data
  assert.equal(room(after, target.id).revision, removed.revision)
  assert.ok(!(await peer.refresh()).conversations.some(r => r.id === target.id))
})

test('读取群消息期间移除成员，按最新目录重读一次，不能重发操作或交付旧页面', async t => {
  const { friend, group, member, hold, refresh, actions, writes, peer } = await fixture(t)
  const accountId = await friend()
  const target = await group('临时协作群')
  const joined = room((await member(target, { accountId })).data, target.id)
  await peer.refresh()
  await peer.send(target.id, '核对结果已提交')
  const history = hold('chat.messages')
  writes.length = 0
  actions.length = 0
  const pending = refresh()
  await whileHeld(history.entered.promise)
  try {
    await whileHeld(member(joined, { accountId, remove: true }))
  } finally { history.resume.resolve() }
  const { data } = await pending
  assert.equal(room(data, target.id).revision, joined.revision! + 1)
  assert.ok(!room(data, target.id).memberIds.includes(accountId))
  assert.deepEqual(writes.map(w => w.action), ['chat.remove'])
  assert.equal(actions.filter(a => a === 'chat.messages').length, 2)
  assert.equal(actions.filter(a => a === 'chat.send').length, 0)
  assert.equal(data.messages.filter(m => m.text === '核对结果已提交').length, 1)
})

test('连续两次过期就停止重读，后续正常刷新可以补齐', async t => {
  const { friend, group, member, refresh, actions, faults, peer } = await fixture(t)
  const accountId = await friend()
  const target = await group('成员版本变化')
  await member(target, { accountId })
  await peer.refresh()
  await peer.send(target.id, '迟到的结果')
  actions.length = 0
  faults.stale = 'chat.messages'
  await assert.rejects(refresh(), /SYNC_STALE_ROOM/)
  assert.equal(actions.filter(a => a === 'chat.messages').length, 2)
  faults.stale = ''
  const { data } = await refresh()
  assert.equal(data.messages.filter(m => m.text === '迟到的结果').length, 1)
})

test('项目消息已入库，记忆同步时临时成员退出，项目收件箱不能使用过期的目录', async t => {
  const { friend, group, member, refresh, actions, writes, peer } = await fixture(t)
  const accountId = await friend()
  const target = await group('核对候选', 'project')
  const joined = room((await member(target, { accountId, memoryHistory: true })).data, target.id)
  await refresh()
  await peer.refresh()
  await peer.send(target.id, '校对结果已提交')
  // The initial history pass uses syncWithoutResult. Change the audience
  // on the server just before memory's second room read, like chat.finish.
  // This host has no room receipt, so its directory still has the old revision.
  const sync = SyncClient.prototype.sync
  let removed = false
  t.mock.method(SyncClient.prototype, 'sync', async function (this: SyncClient, id: string) {
    if (id === target.id && !removed) {
      removed = true
      await this.call('chat.remove', { conversationId: id, accountId, revision: joined.revision })
    }
    return sync.call(this, id)
  })
  actions.length = 0
  writes.length = 0
  const { data } = await refresh()
  assert.ok(removed)
  assert.equal(room(data, target.id).revision, joined.revision! + 1)
  assert.ok(!room(data, target.id).memberIds.includes(accountId))
  assert.deepEqual(writes.map(w => w.action), ['chat.remove'])
  assert.equal(actions.filter(a => a === 'chat.state').length, 2)
  assert.equal(actions.filter(a => a === 'chat.private').length, 1)
  assert.equal(actions.filter(a => a === 'chat.messages').length, 1)
  assert.equal(actions.filter(a => a === 'chat.send').length, 0)
  assert.equal(data.messages.filter(m => m.text === '校对结果已提交').length, 1)
})

test('同群写入按版本依次核对，另一群可先完成，迟到的邀请不覆盖另一群变更', async t => {
  const { host, friend, group, member, hold, writes } = await fixture(t)
  const accountId = await friend()
  const a = await group('甲群')
  const b = await group('乙群')
  const prior = room((await member(b, { accountId })).data, b.id)
  writes.length = 0
  const receipt = hold('chat.invite')
  const first = member(a, { accountId })
  await whileHeld(receipt.entered.promise)
  const stale = assert.rejects(member(a, { accountId, remove: true }), /成员|权限|版本/)
  const other = await whileHeld(member(prior, { accountId, remove: true }))
  assert.ok(!room(other.data, b.id).memberIds.includes(accountId))
  assert.ok(!room(other.data, a.id).memberIds.includes(accountId))
  receipt.resume.resolve()
  await Promise.all([first, stale])
  const { data } = await host.call('directory.view', { localOnly: true })
  assert.ok(room(data, a.id).memberIds.includes(accountId))
  assert.ok(!room(data, b.id).memberIds.includes(accountId))
  assert.deepEqual(writes.map(w => [w.action, w.input.conversationId]), [['chat.invite', a.id], ['chat.remove', b.id]])
})

test('项目加智能体不等待控制轮询，旧成员资格、旧版本和未同意公开历史的邀请均被拦截', async t => {
  const { host, friend, group, member, pausePoll, actions, open } = await fixture(t)
  const accountId = await friend()
  const { agent } = created(await host.call('agent.create', { ...card(), interactive: false }))
  const target = await group('协作项目', 'project')
  const release = await pausePoll()
  const added = room((await whileHeld(member(target, { agentId: agent.id }))).data, target.id)
  assert.ok(added.agentIds.includes(agent.id))
  assert.equal(added.revision, target.revision! + 1)
  assert.deepEqual(actions, ['chat.invite'])
  for (const invalid of [{ revision: target.revision }, { viewKey: randomUUID() }, { viewKey: undefined },
    { revision: undefined }, { accountId }]) {
    await assert.rejects(whileHeld(member(added, { agentId: agent.id, remove: true, ...invalid })), /成员|权限|版本/)
  }
  assert.ok(!actions.includes('chat.remove'))
  await assert.rejects(whileHeld(member(added, { accountId, memoryHistory: false })), /历史|记忆/)
  const snapshot = room((await whileHeld(open(added))).data, added.id)
  assert.ok(snapshot.agentIds.includes(agent.id))
  assert.ok(!snapshot.memberIds.includes(accountId))
  await release()
})

test('断网不伪造邀请成功，重新连线后可以按原成员资格加入', async t => {
  const { group, friend, faults, member, open, refresh } = await fixture(t)
  const accountId = await friend()
  const target = await group('离线测试')
  faults.before = 'chat.invite'
  await assert.rejects(member(target, { accountId }))
  const unchanged = room((await open(target)).data, target.id)
  assert.equal(unchanged.revision, target.revision)
  assert.ok(!unchanged.memberIds.includes(accountId))
  faults.before = ''
  await refresh()
  const joined = await member(target, { accountId })
  assert.ok(room(joined.data, target.id).memberIds.includes(accountId))
})

test('邀请回执丢失后不按新版本盲目执行旧操作，刷新能核对真实成员', async t => {
  const { group, friend, faults, member, refresh, writes } = await fixture(t)
  const accountId = await friend()
  const target = await group('核对邀请')
  faults.after = 'chat.invite'
  await assert.rejects(member(target, { accountId }))
  faults.after = ''
  await assert.rejects(member(target, { accountId, remove: true }))
  const confirmed = room((await refresh()).data, target.id)
  assert.equal(confirmed.revision, target.revision! + 1)
  assert.deepEqual(confirmed.memberIds.filter(id => id === accountId), [accountId])
  assert.ok(writes.filter(w => w.action === 'chat.remove').every(w => w.input.revision === target.revision))
})

test('私聊已提交但回执丢失，同号重试只产生一张卡和一个会话，不能改名重放', async t => {
  const { host, faults, refresh } = await fixture(t)
  const input = card()
  faults.after = 'chat.create'
  await assert.rejects(host.call('agent.create', input))
  faults.after = ''
  await refresh()
  const { agent, chat } = created(await host.call('agent.create', input))
  const retry = created(await host.call('agent.create', input))
  assert.equal(retry.agent.id, agent.id)
  assert.equal(retry.chat.id, chat.id)
  await assert.rejects(host.call('agent.create', { ...input, name: '其他人' }))
  const { data } = await refresh()
  assert.deepEqual(data.agents.map(a => a.id), [agent.id])
  assert.deepEqual(data.conversations.map(r => r.id), [chat.id])
})

test('退出开始后，迟到的旧卡片回执不能再发起私聊，也不能写入下一个账号', async t => {
  const { host, hold, writes } = await fixture(t)
  const receipt = hold('chat.createAgent')
  const creating = host.call('agent.create', card())
  await whileHeld(receipt.entered.promise)
  const logout = host.call('logout', {})
  receipt.resume.resolve()
  await Promise.all([assert.rejects(creating), logout])
  assert.deepEqual(writes.map(w => w.action), ['chat.createAgent'])
  const { data } = await host.call('register', { username: '另一位用户', password: randomUUID() })
  assert.deepEqual(data.agents, [])
  assert.deepEqual(data.conversations, [])
  assert.equal(data.agentProfiles, undefined)
})

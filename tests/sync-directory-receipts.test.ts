import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatAgent, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const calls: string[] = []
  const clients: SyncClient[] = []
  let pause: {action:string, arrived:()=>void, resume:Promise<void>} | undefined
  let drop = false
  const call: Call = async (action, input, token) => {
    calls.push(action)
    const result = await cloud.call(action, input, token)
    // Delay an already computed response. New writes still reach the server.
    if (pause?.action === action) {
      const gate = pause
      pause = undefined
      gate.arrived()
      await gate.resume
    }
    if (drop && action === 'chat.send') {
      drop = false
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  }
  const hold = (action: string) => {
    const arrived = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    pause = {action, arrived:arrived.resolve, resume:resume.promise}
    t.after(() => resume.resolve())
    return {arrived:arrived.promise, release:resume.resolve}
  }
  const account = async (name: string) => {
    const client = new SyncClient({deviceId:randomUUID(), masterKey:randomBytes(32),
      openStore:() => new SqliteStore(), call})
    clients.push(client)
    await client.register(name, randomUUID())
    return client
  }
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  const client = await account('群主')
  const createAgent = () => client.call<ChatAgent>('chat.createAgent', {name:'小满', role:'核对', requestId:randomUUID()})
  const project = async () => client.call<ConversationView>('chat.create', {kind:'project', title:'年报', requestId:randomUUID()})
  const invite = async (room: ConversationView) => client.call<ConversationView>('chat.invite', {
    conversationId:room.id, revision:room.revision, membershipId:room.membershipId, agentId:(await createAgent()).id,
  })
  return {client, account, createAgent, project, invite, calls, hold, loseReply:() => { drop = true }}
}

test('延迟的旧目录不能撤销新私聊回执，重读只更新目录且保留其他会话的缓存', async t => {
  const {client, createAgent, project, calls, hold} = await fixture(t)
  const existing = await project()
  const sent = await client.send(existing.id, '已有内容')
  const gate = hold('chat.state')
  calls.length = 0
  const pending = client.refresh({directoryOnly:true})
  await gate.arrived
  const agent = await createAgent()
  const room = await client.call<ConversationView>('chat.create', {kind:'ai', agentIds:[agent.id], requestId:randomUUID()})
  const version = client.directoryVersion
  const before = calls.length
  client.adoptRoomReceipt(room)
  assert.equal(client.directoryVersion, version + 1)
  assert.deepEqual(client.page(room, 1, 10), {messages:[], hasMore:false})
  assert.equal(client.latest(existing.id)?.id, sent.id)
  assert.equal(calls.length, before)
  const first = await client.send(room.id, '新会话首条')
  const mark = calls.length
  gate.release()
  const state = await pending
  assert.deepEqual(calls.slice(mark), ['chat.state'])
  assert.ok(state.conversations.some(r => r.id === room.id))
  assert.ok(state.agents.some(a => a.id === agent.id))
  assert.equal(client.latest(room.id)?.id, first.id)
  assert.equal(client.latest(existing.id)?.id, sent.id)
  assert.equal(client.directoryVersion, version + 1)
})

test('成员回执立刻更新版本，晚到的旧列表和过期或跨账号的回执均不能覆盖当前授权', async t => {
  const {client, account, project, invite, hold, calls} = await fixture(t)
  const room = await project()
  client.adoptRoomReceipt(room)
  const gate = hold('chat.state')
  calls.length = 0
  const pending = client.refresh()
  await gate.arrived
  const added = await invite(room)
  client.adoptRoomReceipt(added)
  assert.ok(added.revision > room.revision)
  assert.throws(() => client.page(room, 1, 10), /SYNC_STALE_ROOM/)
  const version = client.directoryVersion
  assert.throws(() => client.adoptRoomReceipt(room), /SYNC_STALE_ROOM/)
  assert.throws(() => client.adoptRoomReceipt({...added, membershipId:''}), /SYNC_ROOM_FORBIDDEN/)
  assert.equal(client.directoryVersion, version)
  gate.release()
  const updated = (await pending).conversations.find(r => r.id === room.id)!
  assert.equal(updated.revision, added.revision)
  assert.deepEqual(updated.agentIds, added.agentIds)
  assert.deepEqual(client.page(added, 1, 10).messages, [])
  assert.equal(calls.filter(action => action === 'chat.invite').length, 1)
  assert.equal(calls.filter(action => action === 'chat.state').length, 2)
  const other = await account('其他用户')
  const prior = other.directoryVersion
  assert.throws(() => other.adoptRoomReceipt(added), /SYNC_ROOM_FORBIDDEN/)
  assert.equal(other.directoryVersion, prior)
  client.expire()
  assert.throws(() => client.adoptRoomReceipt(added), /SYNC_SIGN_IN_REQUIRED/)
})

test('单个新会话只更新自身，重读的完整目录仍会撤销已被移出的其他群', async t => {
  const {client, account, project, hold} = await fixture(t)
  const owner = await account('另一群主')
  const accountId = client.session.accountId
  const request = await owner.call<{id:string}>('chat.request', {accountId})
  await client.call('chat.respond', {requestId:request.id, accept:true})
  const room = await owner.call<ConversationView>('chat.create', {kind:'group', title:'历史', memberIds:[accountId]})
  await owner.send(room.id, '此前可见')
  await client.sync(room.id)
  const gate = hold('chat.state')
  const pending = client.refresh({directoryOnly:true})
  await gate.arrived
  const added = await project()
  client.adoptRoomReceipt(added)
  assert.equal(client.latest(room.id)?.text, '此前可见')
  await owner.call('chat.remove', {conversationId:room.id, revision:room.revision, accountId})
  gate.release()
  const fresh = await pending
  assert.deepEqual(fresh.conversations.map(item => item.id), [added.id])
  assert.deepEqual(client.messages(room.id), [])
  assert.equal(client.latest(room.id), undefined)
  assert.deepEqual(client.page(added, 1, 10).messages, [])
})

for (const changedAudience of [false, true]) {
  test('恢复消息回执期间' + (changedAudience ? '群成员变更' : '新建会话') + '只重读目录，不重发原消息', async t => {
    const {client, project, invite, hold, loseReply, calls} = await fixture(t)
    const room = await project()
    loseReply()
    const sent = await client.send(room.id, '只应送达一次')
    assert.equal(sent.status, 'unknown')
    const gate = hold('chat.receipt')
    const pending = client.refresh()
    await gate.arrived
    const confirmed = changedAudience ? await invite(room) : await project()
    client.adoptRoomReceipt(confirmed)
    gate.release()
    const latest = await pending
    assert.equal(latest.conversations.find(r => r.id === confirmed.id)?.revision, confirmed.revision)
    assert.equal(calls.filter(action => action === 'chat.state').length, 2)
    assert.equal(calls.filter(action => action === 'chat.receipt').length, 1)
    if (changedAudience) {
      assert.equal(client.outbox()[0]?.status, 'unknown')
      assert.deepEqual(client.messages(room.id), [])
      await client.refresh()
    }
    assert.deepEqual(client.outbox(), [])
    assert.deepEqual(client.messages(room.id).map(m => m.clientId), [sent.clientId])
    assert.equal(calls.filter(action => action === 'chat.send').length, 1)
  })
}

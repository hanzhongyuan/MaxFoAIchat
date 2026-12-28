import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'maxfo-outbox-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const windows: SyncClient[] = []
  const key = randomBytes(32), password = randomUUID()
  let deliver: () => Promise<unknown>
  const link = {
    sends: 0, receipts: 0, holdFirst: true,
    before: async (_action: string) => {},
    after: async (_action: string) => {},
  }
  const call: Call = async (action, input, token) => {
    if (action === 'chat.send' && ++link.sends === 1 && link.holdFirst) {
      deliver = () => cloud.call(action, input, token)
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    if (action === 'chat.receipt') link.receipts++
    await link.before(action)
    const result = await cloud.call(action, input, token)
    await link.after(action)
    return result
  }
  const open = (deviceId: string, network: Call) => {
    const client = new SyncClient({ deviceId, masterKey: key, call: network,
      openStore: account => SqliteStore.forAccount(join(directory.path, deviceId), account) })
    windows.push(client)
    return client
  }
  t.after(() => {
    for (const client of windows) client.expire()
    db.close()
    directory.remove()
  })
  const sender = open('author', call), peer = open('peer', cloud.call)
  const account = await sender.register('小程', password)
  const other = await peer.register('晓衡', password)
  const invite = await sender.call<{ id: string }>('chat.request', { username: other.username })
  await peer.call('chat.respond', { requestId: invite.id, accept: true })
  const { id: room } = await sender.call<ConversationView>('chat.create', {
    kind: 'direct', memberIds: [other.accountId], title: '工作进度',
  })
  await sender.refresh()
  const reopen = async () => {
    const next = open('author', call)
    await next.login(account.username, password)
    await next.refresh()
    return next
  }
  return { sender, peer, key, room, reopen, link, arrive: () => deliver() }
}

test('弱网 · 先查无回执，再迟到并重启，刷新时凭同号回执核对，离线新稿保持待发', async t => {
  const { sender, peer, key, room, reopen, link, arrive } = await fixture(t)
  const clientId = randomUUID()
  assert.equal((await sender.send(room, '原件', { clientId })).status, 'unknown')
  assert.equal((await sender.reconcile(clientId)).status, 'queued')
  const offline = await sender.send(room, '待我选择', { offline: true })
  await sender.refresh()
  assert.equal(link.receipts, 1)
  await peer.send(room, '同号他人消息', { clientId })
  await sender.sync(room)
  assert.equal(sender.outbox().length, 2)
  await arrive()
  sender.expire()
  const next = await reopen()
  assert.equal(next.localPost(clientId)?.status, 'sent')
  assert.deepEqual(next.outbox(), [offline])
  assert.equal(link.sends, 1)
  const view = new Rooms(next, await next.refresh(), key)
  const [other, own] = await next.sync(room)
  assert.equal(view.projectMessage(other).clientId, undefined)
  assert.equal(view.projectMessage(own).clientId, clientId)
  assert.equal(view.projectMessage(offline).clientId, undefined)
  assert.equal(view.projectMessage({ ...own, agentId: 'agent' }).clientId, undefined)
  assert.equal(view.projectMessage({ ...own, mode: 'history' }).clientId, undefined)
  assert.deepEqual((await peer.sync(room)).map(m => m.text), ['同号他人消息', '原件'])
})

test('弱网 · 发送者在明确重试前再次核对，同号原件已到或核对超时均不重复发出', async t => {
  const { sender, peer, room, link, arrive } = await fixture(t)
  const { clientId } = await sender.send(room, '只发一次')
  await sender.reconcile(clientId)
  await arrive()
  link.before = async action => { if (action === 'chat.receipt') throw new Error('CLOUD_RESULT_UNKNOWN') }
  assert.equal((await sender.sendQueued(clientId)).status, 'queued')
  assert.equal(link.sends, 1)
  link.before = async () => {}
  assert.equal((await sender.sendQueued(clientId)).status, 'sent')
  assert.equal(link.sends, 1)
  assert.equal((await peer.sync(room)).length, 1)
})

test('弱网 · 显式重试读取会话期间历史补齐，已确认的原件不能再次出现在待发箱', async t => {
  const { sender, room, link, arrive } = await fixture(t)
  const { clientId } = await sender.send(room, '已到达')
  await sender.reconcile(clientId)
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  link.before = async action => {
    if (action !== 'chat.room') return
    link.before = async () => {}
    started.resolve()
    await resume.promise
  }
  const retry = sender.sendQueued(clientId)
  await started.promise
  try {
    await arrive()
    await sender.sync(room)
    assert.deepEqual(sender.outbox(), [])
  } finally { resume.resolve() }
  assert.equal((await retry).status, 'sent')
  assert.equal(link.sends, 1)
  assert.deepEqual(sender.outbox(), [])
})

test('弱网 · 上一次空回执迟到，不能把相同信封的新一轮待核状态降成可重发', async t => {
  const { sender, room, link } = await fixture(t)
  const { clientId } = await sender.send(room, '按原编号重试')
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  link.after = async action => {
    if (action !== 'chat.receipt') return
    link.after = async () => {}
    started.resolve()
    await resume.promise
  }
  const delayed = sender.reconcile(clientId)
  await started.promise
  try {
    assert.equal((await sender.reconcile(clientId)).status, 'queued')
    link.after = async action => { if (action === 'chat.send') throw new Error('CLOUD_RESULT_UNKNOWN') }
    assert.equal((await sender.sendQueued(clientId)).status, 'unknown')
  } finally { resume.resolve() }
  assert.equal((await delayed).status, 'unknown')
  assert.equal(sender.localPost(clientId)?.status, 'unknown')
  assert.throws(() => sender.discard(clientId), /SYNC_RECEIPT_PENDING/)
  assert.equal((await sender.reconcile(clientId)).status, 'sent')
  assert.equal(link.sends, 2)
  assert.deepEqual(sender.outbox(), [])
})

test('弱网 · 在另一窗口撤下待发草稿后，延迟的会话查询不能恢复并发出原草稿', async t => {
  const { sender, peer, room, link, reopen } = await fixture(t)
  const second = await reopen()
  link.holdFirst = false
  const { clientId } = await sender.send(room, '撤下', { offline: true })
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  link.before = async action => {
    if (action !== 'chat.room') return
    started.resolve()
    await resume.promise
  }
  const retry = sender.sendQueued(clientId)
  await started.promise
  try { assert.equal(second.discard(clientId), true) }
  finally { resume.resolve() }
  await assert.rejects(retry, /SYNC_NOT_QUEUED/)
  assert.equal(link.sends, 0)
  assert.deepEqual(await peer.sync(room), [])
})

test('弱网 · 双窗口同时选发同一草稿，较慢窗口不得覆写另一窗口已提交的信封', async t => {
  const { sender, room, link, reopen, peer } = await fixture(t)
  const second = await reopen()
  link.holdFirst = false
  const { clientId } = await sender.send(room, '本机两个窗口', { offline: true })
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  link.before = async action => {
    if (action !== 'auth.keys') return
    link.before = async () => {}
    started.resolve()
    await resume.promise
  }
  link.after = async action => { if (action === 'chat.send') throw new Error('CLOUD_RESULT_UNKNOWN') }
  const slow = sender.sendQueued(clientId)
  await started.promise
  try { assert.equal((await second.sendQueued(clientId)).status, 'unknown') }
  finally { resume.resolve() }
  await assert.rejects(slow, /SYNC_RECEIPT_PENDING/)
  assert.equal(link.sends, 1)
  assert.equal((await sender.reconcile(clientId)).status, 'sent')
  assert.equal((await peer.sync(room)).length, 1)
})

test('弱网 · 原窗口的拒收晚于另一个窗口的重试，不清除新一轮待核信封', async t => {
  const { sender, room, link, reopen } = await fixture(t)
  const second = await reopen()
  link.holdFirst = false
  const clientId = randomUUID()
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  link.before = async action => {
    if (action !== 'chat.send') return
    link.before = async () => {}
    started.resolve()
    await resume.promise
    throw new Error('CHAT_INVALID_INPUT')
  }
  const slow = sender.send(room, '原件', { clientId })
  await started.promise
  try {
    assert.equal((await second.reconcile(clientId)).status, 'queued')
    link.after = async action => { if (action === 'chat.send') throw new Error('CLOUD_RESULT_UNKNOWN') }
    assert.equal((await second.sendQueued(clientId)).status, 'unknown')
  } finally { resume.resolve() }
  await assert.rejects(slow, /CHAT_INVALID_INPUT/)
  assert.equal(second.localPost(clientId)?.status, 'unknown')
  assert.equal(second.canEditQueued(clientId), false)
  assert.equal((await sender.reconcile(clientId)).status, 'sent')
})

test('弱网 · 重试被拒收仍保留可能迟到的首发信封，不能编辑出第二份', async t => {
  const { sender, room, link, arrive } = await fixture(t)
  const { clientId } = await sender.send(room, '只应有原稿')
  await sender.reconcile(clientId)
  link.before = async action => { if (action === 'chat.send') throw new Error('CHAT_INVALID_INPUT') }
  await assert.rejects(sender.sendQueued(clientId), /CHAT_INVALID_INPUT/)
  assert.equal(sender.canEditQueued(clientId), false)
  await arrive()
  await sender.refresh()
  assert.equal(sender.localPost(clientId)?.status, 'sent')
  assert.deepEqual(sender.outbox(), [])
})

test('弱网 · 启动时可只读取可信目录，完整刷新时再核对回执并补存私人历史', async t => {
  const { sender, room, link, arrive } = await fixture(t)
  const { clientId } = await sender.send(room, '在途')
  await arrive()
  sender.recordPrivateAnswer('private', '只在本机问', '只在本机答')
  const actions: string[] = []
  link.before = async action => { actions.push(action) }
  const state = await sender.refresh({ directoryOnly: true })
  assert.ok(state.conversations.some(r => r.id === room && r.lastSeq === 1))
  assert.deepEqual(actions, ['auth.me', 'chat.state'])
  assert.equal(sender.localPost(clientId)?.status, 'unknown')
  await sender.refresh()
  assert.equal(sender.localPost(clientId)?.status, 'sent')
  assert.equal(link.sends, 1)
  assert.ok(actions.includes('chat.archiveHistory'))
})

test('弱网 · 另一窗口撤稿后同号异文已送达，旧窗口不能把它当作自己的回执', async t => {
  const { sender, room, link, reopen } = await fixture(t)
  const second = await reopen()
  link.holdFirst = false
  const { clientId } = await sender.send(room, '旧消息', { offline: true })
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  link.before = async action => {
    if (action !== 'chat.room') return
    link.before = async () => {}
    started.resolve()
    await resume.promise
  }
  const slow = sender.sendQueued(clientId)
  await started.promise
  try {
    assert.equal(second.discard(clientId), true)
    assert.equal((await second.send(room, '另一条消息', { clientId })).status, 'sent')
  } finally { resume.resolve() }
  await assert.rejects(slow, /SYNC_CLIENT_ID_CONFLICT/)
  assert.equal(link.sends, 1)
  assert.deepEqual(sender.messages(room).map(m => m.text), ['另一条消息'])
  assert.deepEqual(sender.outbox(), [])
})

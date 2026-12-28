import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ChatMessage, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation } from '../src/shared/api.ts'

function room(data: AppState, id: string) {
  const current = data.conversations.find(r => r.id === id)
  assert.ok(current?.viewKey && current.revision !== undefined)
  return current
}

function compose(target: Conversation, text: string) {
  return { conversationId: target.id, revision: target.revision, viewKey: target.viewKey,
    requestId: randomUUID(), text, background: true }
}

function outbox(data: AppState) {
  return data.outbox.map(m => [m.id, m.text, m.status])
}

async function fixture(t: TestContext, shared = false) {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'fast-offline-'))
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const link = { offline: false, call: cloud.call }
  const sends: string[] = [], receipts: string[] = []
  let changed: () => void
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, notify) {
      changed = notify
      return () => {}
    },
    async call(action, input, token) {
      if (action === 'chat.send') sends.push(String(input.clientId))
      if (link.offline) throw new Error('CLOUD_UNAVAILABLE')
      const result = await link.call(action, input, token)
      if (action === 'chat.receipt' && result) receipts.push((result as ChatMessage).id)
      return result
    },
  }
  const host = new Session(config, remote)
  const owner = new SyncClient({
    deviceId: randomUUID(), call: cloud.call, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  t.after(async () => {
    link.offline = false
    link.call = cloud.call
    await host.close()
    owner.expire()
    db.close()
    dir.remove()
  })
  const first = { username: '发件人甲', password: randomUUID() }
  const second = { username: '发件人乙', password: randomUUID() }
  await owner.register('群主', randomUUID())
  const register = async (user: typeof first) => {
    const { data } = await host.call('register', user)
    const request = await owner.call<{ id: string }>('chat.request', { username: user.username })
    await host.call('friend.respond', { requestId: request.id, accept: true })
    return data.session!.accountId
  }
  const memberIds: string[] = []
  if (shared) {
    memberIds.push(await register(second))
    await host.call('logout', {})
  }
  const accountId = await register(first)
  memberIds.push(accountId)
  const { id } = await owner.call<ConversationView>('chat.create', { kind: 'group', title: '讨论组', memberIds })
  const refresh = async () => {
    changed()
    return (await host.call('state', {})).data
  }
  const group = room(await refresh(), id)
  await host.call('open', { conversationId: id, viewKey: group.viewKey, localOnly: true })
  // Project the result without triggering a receipt query or a download of group history.
  const wait = async (...ids: string[]) => (await host.call('send.wait', { ids })).data
  const send = async (message: ReturnType<typeof compose>) => (await host.call('send', message)).data
  return { host, owner, cloud, link, sends, receipts, group, accountId, first, second, refresh, wait, send }
}

test('后台发送 · 云端已接收但回执丢失，同号重放不重发，恢复后核对原件', async t => {
  const { owner, cloud, link, sends, receipts, group, accountId, send, wait, refresh } = await fixture(t)
  const message = compose(group, '只送达一次')
  link.call = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.send') {
      link.offline = true
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  }
  const accepted = await send(message)
  assert.deepEqual(accepted.messages.map(m => [m.text, m.status]), [[message.text, 'sending']])
  const checking = [[message.requestId, message.text, 'checking']]
  const unknown = await wait(message.requestId)
  assert.deepEqual(outbox(unknown), checking)
  assert.deepEqual(unknown.messages.map(m => [m.clientId, m.status]), [[message.requestId, 'checking']])
  const received = await owner.sync(group.id)
  assert.deepEqual(received.map(m => [m.senderId, m.clientId, m.text]), [[accountId, message.requestId, message.text]])
  assert.deepEqual(outbox(await send(message)), checking)
  await assert.rejects(send({ ...message, text: '同号异文' }), /内容不同/)
  assert.deepEqual(sends, [message.requestId])
  link.call = cloud.call
  link.offline = false
  const replay = await send(message)
  assert.deepEqual(replay.sendingIds ?? [], [])
  assert.deepEqual(outbox(replay), checking)
  const confirmed = await refresh()
  assert.deepEqual(receipts, [received[0].id])
  for (const data of [confirmed, await refresh()]) {
    assert.deepEqual(data.outbox, [])
    assert.deepEqual(data.messages.map(m => [m.id, m.clientId, m.status]), [[received[0].id, message.requestId, 'sent']])
  }
  assert.deepEqual(sends, [message.requestId])
  assert.deepEqual(await owner.sync(group.id), received)
})

test('后台发送 · 首次查无回执后原件迟到，重放原请求和刷新均不补发', async t => {
  const { owner, cloud, link, sends, receipts, group, send, wait, refresh } = await fixture(t)
  const message = compose(group, '稍后到达')
  let arrive: (() => Promise<unknown>) | undefined
  link.call = async (action, input, token) => {
    if (action !== 'chat.send') return cloud.call(action, input, token)
    arrive = () => cloud.call(action, input, token)
    throw new Error('CLOUD_RESULT_UNKNOWN')
  }
  await send(message)
  assert.deepEqual(outbox(await wait(message.requestId)), [[message.requestId, message.text, 'checking']])
  assert.ok(arrive)
  link.call = cloud.call
  const pending = [[message.requestId, message.text, 'pending']]
  assert.deepEqual(outbox(await refresh()), pending)
  assert.deepEqual(outbox(await send(message)), pending)
  assert.deepEqual(await owner.sync(group.id), [])
  const original = await arrive() as ChatMessage
  const confirmed = await refresh()
  assert.deepEqual(confirmed.outbox, [])
  assert.deepEqual(confirmed.messages.map(m => [m.id, m.status]), [[original.id, 'sent']])
  assert.deepEqual(receipts, [original.id])
  assert.deepEqual(sends, [message.requestId])
  assert.deepEqual((await owner.sync(group.id)).map(m => m.id), [original.id])
})

test('后台发送 · 发出前断线和已知离线的消息均留待选发，重连与同号重放不代发', async t => {
  const { host, owner, link, group, sends, receipts, send, wait, refresh } = await fixture(t)
  const interrupted = compose(group, '发送前中断')
  const offline = compose(group, '已知离线')
  link.offline = true
  assert.deepEqual((await send(interrupted)).messages.map(m => m.status), ['sending'])
  const failed = await wait(interrupted.requestId)
  assert.deepEqual(outbox(failed), [[interrupted.requestId, interrupted.text, 'pending']])
  assert.deepEqual(failed.messages.map(m => [m.clientId, m.status]), [[interrupted.requestId, 'pending']])
  assert.equal((await refresh()).online, false)
  const queued = await send(offline)
  const drafts = [interrupted, offline].map(m => [m.requestId, m.text, 'pending'])
  assert.deepEqual(outbox(queued), drafts)
  link.offline = false
  for (const data of [await refresh(), await send(interrupted), await refresh()]) {
    assert.equal(data.online, true)
    assert.deepEqual(outbox(data), drafts)
  }
  assert.deepEqual(sends, [])
  assert.deepEqual(receipts, [])
  assert.deepEqual(await owner.sync(group.id), [])
  const { data } = await host.call('outbox.send', { id: interrupted.requestId })
  assert.deepEqual(outbox(data), [drafts[1]])
  assert.deepEqual(sends, [interrupted.requestId])
  assert.deepEqual((await owner.sync(group.id)).map(m => m.text), [interrupted.text])
})

test('后台发送 · 同群切换账号时取消在途查询和排队发送，旧页面不能借新账号发出', async t => {
  const { host, owner, cloud, first, second, group, link, sends, send, wait } = await fixture(t, true)
  const original = compose(group, '正在核对收件人')
  const next = compose(group, '排队等待')
  const stale = compose(group, '甲的旧页面')
  const resume = Promise.withResolvers<void>()
  let checking = false
  link.call = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'auth.keys') {
      checking = true
      await resume.promise
    }
    return result
  }
  try {
    await send(original)
    await turn()
    assert.equal(checking, true)
    const ids = [original.requestId, next.requestId]
    assert.deepEqual((await send(next)).sendingIds, ids)
    const changed = assert.rejects(wait(...ids), /切换|结束|登录/)
    const quit = host.call('logout', {})
    const rejected = assert.rejects(send(stale), /登录|结束/)
    resume.resolve()
    await Promise.all([quit, changed, rejected])
  } finally {
    link.call = cloud.call
    resume.resolve()
  }
  const { data: other } = await host.call('login', second)
  const current = room(other, group.id)
  assert.equal(current.revision, group.revision)
  assert.notEqual(current.viewKey, group.viewKey)
  await assert.rejects(send(stale), /成员|资格|重新打开/)
  const currentAccount = await wait()
  assert.deepEqual(currentAccount.messages, [])
  assert.deepEqual(currentAccount.outbox, [])
  await host.call('logout', {})
  const restored = (await host.call('login', first)).data
  assert.deepEqual(restored.sendingIds ?? [], [])
  assert.deepEqual(outbox(restored), [original, next].map(m => [m.requestId, m.text, 'pending']))
  assert.deepEqual(sends, [])
  assert.deepEqual(await owner.sync(group.id), [])
})

test('后台发送 · 本机入队后被移出再入群，旧稿不能沿用新资格，旧页面也不能提交', async t => {
  const { host, owner, cloud, link, group, accountId, sends, send, wait, refresh } = await fixture(t)
  const message = compose(group, '只给原成员')
  link.call = async (action, input, token) => {
    if (action === 'chat.room' && input.conversationId === group.id) {
      link.call = cloud.call
      const target = { conversationId: group.id, accountId }
      const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: group.revision })
      await owner.call('chat.invite', { ...target, revision: removed.revision })
    }
    return cloud.call(action, input, token)
  }
  assert.deepEqual((await send(message)).messages.map(m => m.status), ['sending'])
  await wait(message.requestId)
  const data = await refresh()
  const current = room(data, group.id)
  assert.notEqual(current.viewKey, group.viewKey)
  assert.notEqual(current.revision, group.revision)
  assert.deepEqual(data.messages, [])
  assert.deepEqual(outbox(data), [[message.requestId, message.text, 'pending']])
  assert.equal(data.outbox[0].audienceChanged, true)
  await assert.rejects(host.call('outbox.send', { id: message.requestId }), /成员|范围/)
  await assert.rejects(send({ ...compose(current, '过期资格'), viewKey: group.viewKey }), /成员|资格|重新打开/)
  await assert.rejects(send({ ...compose(current, '过期范围'), revision: group.revision }), /成员|范围|重新确认/)
  assert.deepEqual((await wait()).outbox, data.outbox)
  assert.deepEqual(sends, [])
  assert.deepEqual(await owner.sync(group.id), [])
})

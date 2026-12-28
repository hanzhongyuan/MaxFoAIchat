import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, Input } from '../src/shared/api.ts'

function room(data: AppState, id: string) {
  const current = data.conversations.find(r => r.id === id)
  assert.ok(current?.viewKey)
  return current
}
function local(r: Conversation, fields: Input = {}) {
  return { conversationId: r.id, viewKey: r.viewKey, localOnly: true, ...fields }
}

async function fixture(t: TestContext, shared = false) {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'offline-read-'))
  const install = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const link = { offline: false, call: cloud.call }
  const calls: string[] = [], reads: Input[] = []
  let changed: () => void, session: string
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(token, notify) {
      session = token
      changed = notify
      return () => {}
    },
    async call(action, input, token) {
      calls.push(action)
      if (action === 'chat.read') reads.push(input)
      if (link.offline) throw new Error('CLOUD_UNAVAILABLE')
      return link.call(action, input, token)
    },
  }
  let host = new Session(install, remote)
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
  const first = { username: '读者甲', password: randomUUID() }
  const second = { username: '读者乙', password: randomUUID() }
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
  const create = async (title: string) => {
    const { id } = await owner.call<ConversationView>('chat.create', { kind: 'group', title, memberIds })
    await owner.send(id, title + '首条')
    return id
  }
  const a = await create('甲群'), b = await create('乙群')
  const refresh = async () => {
    changed()
    return (await host.call('state', {})).data
  }
  const data = await refresh()
  const server = async (id: string) => cloud.call('chat.room', { conversationId: id }, session) as Promise<ConversationView>
  const view = async () => (await host.call('directory.view', { localOnly: true })).data
  const disconnect = async () => {
    link.offline = true
    assert.equal((await refresh()).online, false)
  }
  const restart = async (user = first) => {
    await host.close()
    host = new Session(install, remote)
    link.offline = false
    return (await host.call('login', user)).data
  }
  return { host, accountId, owner, cloud, link, calls, reads, a: room(data, a), b: room(data, b),
    first, second, refresh, server, view, disconnect, restart }
}

test('离线已读只推进本机可见位置，保留草稿、滚动锚点和尚未读到的消息', async t => {
  const { host, a, b, owner, link, calls, reads, refresh, server, view, disconnect } = await fixture(t)
  await host.call('send', { conversationId: a.id, requestId: randomUUID(), text: '自己的发言' })
  await owner.send(a.id, '第三条')
  assert.equal(room(await refresh(), a.id).unread, 2)
  await host.call('open', local(b))
  await disconnect()
  const start = calls.length
  const anchor = { seq: 1, offset: -14 }
  await host.call('draft', local(a, { text: '未发送的草稿', scroll: 42, anchor }))
  const read = (seq: number) => host.call('read', local(a, { seq, resultOnly: true }))
  await assert.rejects(read(4), /已读位置超出当前记录/)
  assert.deepEqual((await read(1)).result, { unread: 1 })
  assert.deepEqual((await read(3)).result, { unread: 0 })
  assert.deepEqual((await read(2)).result, { unread: 0 })
  const localState = await view()
  const current = room(localState, a.id)
  assert.equal(localState.activeId, b.id)
  assert.equal(current.unread, 0)
  assert.equal(room(localState, b.id).unread, 1)
  assert.equal(current.draft, '未发送的草稿')
  assert.equal(current.scroll, 42)
  assert.deepEqual(current.anchor, anchor)
  assert.deepEqual(calls.slice(start), [])
  assert.equal((await server(a.id)).readSeq, 0)
  await owner.send(a.id, '离线期间新到的消息')
  link.offline = false
  assert.equal(room(await refresh(), a.id).unread, 1)
  await turn()
  assert.equal((await server(a.id)).readSeq, 3)
  assert.equal(room(await refresh(), a.id).unread, 1)
  assert.deepEqual(reads.map(r => [r.conversationId, r.seq]), [[a.id, 3]])
})

test('离线只读到长会话的最新一页，恢复后等旧记录补齐再提交，保留后到的未读', async t => {
  const { host, a, owner, cloud, link, reads, server, refresh, disconnect } = await fixture(t)
  for (let seq = 2; seq <= 106; seq++) await owner.send(a.id, '记录' + seq)
  const gap = Promise.withResolvers<void>()
  let waiting = false
  link.call = async (action, input, token) => {
    if (action === 'chat.messages' && input.conversationId === a.id && input.after === 1) {
      waiting = true
      await gap.promise
    }
    return cloud.call(action, input, token)
  }
  try {
    assert.equal(room(await refresh(), a.id).unread, 106)
    await turn()
    assert.equal(waiting, true)
    await disconnect()
    await assert.rejects(host.call('read', local(a, { seq: 2 })), /已读位置超出当前记录/)
    const localRead = await host.call('read', local(a, { seq: 104 }))
    assert.equal(room(localRead.data, a.id).unread, 2)
    await owner.send(a.id, '新到的第 107 条')
    link.offline = false
    assert.equal(room(await refresh(), a.id).unread, 3)
    assert.equal((await server(a.id)).readSeq, 0)
    assert.equal(reads.length, 0)
  } finally {
    gap.resolve()
    await turn()
  }
  assert.equal((await server(a.id)).readSeq, 104)
  assert.deepEqual(reads.map(r => r.seq), [104])
  assert.equal(room(await refresh(), a.id).unread, 3)
})

test('离线重启后只为原账号补交，甲群回执挂起时乙群仍能独立追平', async t => {
  const { host, a, b, link, reads, cloud, second, restart, server, refresh, disconnect } = await fixture(t, true)
  await disconnect()
  const anchor = { seq: 1, offset: -9 }
  await host.call('draft', local(a, { text: '仅原账号可见', scroll: 71, anchor }))
  await host.call('read', local(a, { seq: 1 }))
  const legacy = await host.call('read', { conversationId: b.id, seq: 1 })
  assert.equal(room(legacy.data, b.id).unread, 0)
  assert.equal(reads.length, 0)
  const another = await restart(second)
  assert.notEqual(room(another, a.id).viewKey, a.viewKey)
  assert.equal(room(another, a.id).draft, '')
  assert.equal(room(another, a.id).anchor, undefined)
  assert.deepEqual([a, b].map(r => room(another, r.id).unread), [1, 1])
  assert.equal(reads.length, 0)
  const gate = Promise.withResolvers<void>()
  link.call = async (action, input, token) => {
    if (action === 'chat.read' && input.conversationId === a.id) await gate.promise
    return cloud.call(action, input, token)
  }
  try {
    const saved = await restart()
    assert.deepEqual([a, b].map(r => room(saved, r.id).unread), [0, 0])
    assert.equal(room(saved, a.id).draft, '仅原账号可见')
    assert.equal(room(saved, a.id).scroll, 71)
    assert.deepEqual(room(saved, a.id).anchor, anchor)
    await turn()
    assert.equal((await server(a.id)).readSeq, 0)
    assert.equal((await server(b.id)).readSeq, 1)
    assert.equal(room(await refresh(), a.id).unread, 0)
  } finally {
    gate.resolve()
    await turn()
  }
  assert.equal((await server(a.id)).readSeq, 1)
  await refresh()
  assert.deepEqual(reads.map(r => r.conversationId).sort(), [a.id, b.id].sort())
  assert.ok(reads.every(r => r.seq === 1 && r.membershipId))
})

test('重连后乙群历史挂起时，目录已确认的甲群独立补交已读', async t => {
  const { host, a, b, owner, link, reads, cloud, server, refresh, disconnect } = await fixture(t)
  // An unannounced disconnect also leaves the failed seq in the in-memory queue.
  link.offline = true
  await host.call('read', local(a, { seq: 1 }))
  await turn()
  await disconnect()
  assert.equal(reads.length, 1)
  await owner.send(b.id, '乙群新增')
  const gate = Promise.withResolvers<void>()
  let waiting = false
  link.call = async (action, input, token) => {
    if (action === 'chat.messages' && input.conversationId === b.id) {
      waiting = true
      await gate.promise
    }
    return cloud.call(action, input, token)
  }
  link.offline = false
  const pending = refresh()
  try {
    await turn()
    assert.equal(waiting, true)
    assert.equal((await server(a.id)).readSeq, 1)
    assert.equal((await server(b.id)).readSeq, 0)
  } finally {
    gate.resolve()
    await pending
  }
  assert.deepEqual(reads.map(r => r.conversationId), [a.id, a.id])
})

test('断线期间被移除或重新入群时，旧位置既不遮盖新消息，也不会提交给新成员资格', async t => {
  const { host, a, b, owner, link, reads, accountId, server, refresh, disconnect } = await fixture(t)
  await disconnect()
  for (const r of [a, b]) {
    const read = await host.call('read', local(r, { seq: 1 }))
    assert.equal(room(read.data, r.id).unread, 0)
    const target = { conversationId: r.id, accountId }
    const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: r.revision })
    if (r === a) {
      await owner.call('chat.invite', { ...target, revision: removed.revision })
      await owner.send(r.id, '重新加入后首条')
    }
  }
  link.offline = false
  const next = await refresh()
  assert.ok(!next.conversations.some(r => r.id === b.id))
  const current = room(next, a.id)
  assert.notEqual(current.viewKey, a.viewKey)
  assert.equal(current.unread, 1)
  await assert.rejects(host.call('read', local(a, { seq: 1 })), /成员资格已变化/)
  assert.equal(reads.length, 0)
  assert.equal((await server(a.id)).readSeq, 0)
  await host.call('read', local(current, { seq: 1 }))
  await turn()
  assert.equal((await server(a.id)).readSeq, 1)
  assert.equal(reads.length, 1)
})

for (const accepted of [false, true]) {
  test(accepted ? '已读回执丢失，重启核对云端已确认位置后不重送' : '已读发出时断线，重启后补交并保留新到未读', async t => {
    const { host, a, owner, cloud, link, reads, view, restart, server, refresh } = await fixture(t)
    link.call = async (action, input, token) => {
      if (action !== 'chat.read') return cloud.call(action, input, token)
      if (accepted) await cloud.call(action, input, token)
      link.offline = true
      throw new Error(accepted ? 'CLOUD_RESULT_UNKNOWN' : 'CLOUD_UNAVAILABLE')
    }
    await host.call('read', local(a, { seq: 1, resultOnly: true }))
    await turn()
    assert.equal(room(await view(), a.id).unread, 0)
    assert.equal((await server(a.id)).readSeq, accepted ? 1 : 0)
    assert.equal(reads.length, 1)
    await owner.send(a.id, '刚到的新消息')
    link.call = cloud.call
    assert.equal(room(await restart(), a.id).unread, 1)
    await turn()
    assert.equal((await server(a.id)).readSeq, 1)
    assert.equal(room(await refresh(), a.id).unread, 1)
    assert.equal(reads.length, accepted ? 1 : 2)
    assert.ok(reads.every(r => r.conversationId === a.id && r.seq === 1))
  })
}

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'friend-search-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const calls: [string, Input][] = []
  const faults = new Set<string>()
  const connection: Cloud = {
    ...cloud,
    async call(action, input, token) {
      if (action === 'chat.searchFriend' || action === 'chat.request') calls.push([action, input])
      if (faults.has(action)) throw new Error('CLOUD_UNAVAILABLE')
      return cloud.call(action, input, token)
    },
  }
  const start = (name: string) => new Session(installation(join(dir.path, name), 'embedded'), connection)
  const alice = start('alice'), bob = start('bob')
  t.after(async () => {
    await alice.close()
    await bob.close()
    db.close()
    dir.remove()
  })
  return { alice, bob, calls, faults }
}

async function register(session: Session, username: string) {
  const { data } = await session.call('register', { username, password: randomUUID() })
  return { accountId: data.session!.accountId, username }
}

test('窗口查找完整用户名只返回当前查询结果，保留会话、草稿和记录', async t => {
  const { alice, bob, calls } = fixture(t)
  const me = await register(alice, '小安')
  const peer = await register(bob, '远方朋友')
  const { data: room } = await alice.call('agent.create', { name: '助手', role: '助理' })
  assert.ok(room.activeId)
  const { data: before } = await alice.call('draft', { conversationId: room.activeId, text: '待发送' })
  assert.deepEqual((await alice.call('friend.search', { username: '远方' })).result, { status: 'notFound' })
  assert.deepEqual((await alice.call('friend.search', { username: me.username })).result, { status: 'self', ...me })
  const { data, result } = await alice.call('friend.search', { username: ' 远方朋友 ', requestId: randomUUID() })
  assert.deepEqual(result, { status: 'available', ...peer })
  assert.deepEqual(calls, ['远方', me.username, peer.username].map(username => ['chat.searchFriend', { username }]))
  assert.equal(data.activeId, room.activeId)
  assert.equal(data.conversations.find(r => r.id === room.activeId)?.draft, '待发送')
  assert.deepEqual(data.records, before.records)
  assert.deepEqual(data.requests, [])
  assert.deepEqual(data.friends, [])
  assert.ok(!JSON.stringify(data).includes(peer.username))
  assert.deepEqual((await bob.call('state', {})).data.requests, [])
  assert.equal((await alice.call('state', {})).result, undefined)
})

test('确认后按账号发申请，保留用户名路径，并识别反向申请和已接受的申请', async t => {
  const { alice, bob, calls } = fixture(t)
  const a = await register(alice, '阿青')
  const b = await register(bob, '陈晨')
  const { data: room } = await alice.call('agent.create', { name: '我的助手', role: '助理' })
  assert.deepEqual((await bob.call('friend.search', { username: a.username })).result, { status: 'available', ...a })
  const { data, result } = await alice.call('friend.request', { accountId: b.accountId })
  assert.equal(data.activeId, room.activeId)
  assert.deepEqual(calls.at(-1), ['chat.request', { accountId: b.accountId }])
  assert.equal(data.requests.length, 1)
  const outgoing = { status: 'outgoing', ...b }
  const incoming = { status: 'incoming', ...a, requestId: data.requests[0].id }
  assert.deepEqual(result, outgoing)
  assert.deepEqual((await alice.call('friend.search', { username: b.username })).result, outgoing)
  assert.deepEqual((await alice.call('friend.request', { username: b.username })).result, outgoing)
  assert.deepEqual(calls.at(-1), ['chat.request', { username: b.username }])
  const crossed = await bob.call('friend.request', { accountId: a.accountId })
  assert.deepEqual(crossed.result, incoming)
  assert.equal(crossed.data.requests.length, 1)
  assert.deepEqual(crossed.data.friends, [])
  assert.deepEqual((await bob.call('friend.search', { username: a.username })).result, incoming)
  await bob.call('friend.respond', { requestId: incoming.requestId, accept: true })
  assert.deepEqual((await alice.call('friend.search', { username: b.username })).result, { status: 'friend', ...b })
  const retry = await bob.call('friend.request', { accountId: a.accountId })
  assert.deepEqual(retry.result, { status: 'friend', ...a })
  assert.deepEqual(retry.data.requests, [])
  assert.deepEqual(retry.data.friends, [a])
})

test('未登录、无效输入和离线时不发查询或申请，目标不明确时拒绝提交', async t => {
  const { alice, calls, faults } = fixture(t)
  const target = { username: '朋友' }
  await assert.rejects(alice.call('friend.search', target), /请先登录/)
  await register(alice, '小白')
  for (const username of ['', '  ', 'a'.repeat(129), 1, undefined]) {
    await assert.rejects(alice.call('friend.search', { username }), /必填内容/)
  }
  await assert.rejects(alice.call('friend.request', { ...target, accountId: randomUUID() }), /一个好友申请对象/)
  await assert.rejects(alice.call('friend.request', { accountId: 'a b' }), /引用编号无效/)
  faults.add('chat.state')
  await assert.rejects(alice.call('friend.request', target), /离线/)
  await assert.rejects(alice.call('friend.search', target), /离线/)
  assert.deepEqual(calls, [])
})

test('查询时断网保留连接错误，重试查询不会变成好友申请', async t => {
  const { alice, bob, calls, faults } = fixture(t)
  await register(alice, '小白')
  const peer = await register(bob, '小黑')
  const target = { username: peer.username }
  faults.add('chat.searchFriend')
  await assert.rejects(alice.call('friend.search', target), /暂时连不上协作服务/)
  faults.clear()
  const { data, result } = await alice.call('friend.search', target)
  assert.deepEqual(result, { status: 'available', ...peer })
  assert.deepEqual(calls, [['chat.searchFriend', target], ['chat.searchFriend', target]])
  assert.deepEqual(data.requests, [])
  assert.deepEqual((await bob.call('state', {})).data.requests, [])
})

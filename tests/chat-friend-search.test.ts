import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { handleChat, type ChatContact, type ChatRequest } from '../src/cloud/chat/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

type User = ChatContact & { token: string }

async function fixture(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const cloud = createCloud(store)
  const register = (username: string) => cloud.call('auth.register', {
    username, password: randomUUID(), deviceId: randomUUID(), publicKey: randomUUID(),
  }) as Promise<User>
  const a = await register('小明')
  const b = await register('Bruné')
  const events: string[][] = []
  t.after(cloud.subscribe(ids => events.push(ids)))
  const search = (user: User, username: string) => cloud.call('chat.searchFriend', { username }, user.token)
  const request = (user: User, input: Record<string, string>) =>
    cloud.call('chat.request', input, user.token) as Promise<ChatRequest>
  const respond = (user: User, requestId: string, accept: boolean, block = false) =>
    cloud.call('chat.respond', { requestId, accept, block }, user.token)
  return { store, cloud, a, b, events, search, request, respond }
}

const contact = ({ accountId, username }: User) => ({ accountId, username })

test('查找好友只允许受信设备按完整账号查询，不遍历、不写库、不通知', async t => {
  const { store, cloud, a, b, events, search } = await fixture(t)
  const input = { username: b.username }
  await assert.rejects(cloud.call('chat.searchFriend', input), /CLOUD_UNAUTHORIZED/)
  const session = await cloud.authenticate(a.token)
  assert.throws(() => handleChat(store, 'chat.searchFriend', input, { ...session, trusted: false }),
    /CHAT_DEVICE_FORBIDDEN/)
  const operations = [
    t.mock.method(store, 'set'), t.mock.method(store, 'delete'), t.mock.method(store, 'list'),
    t.mock.method(store, 'entries'), t.mock.method(store, 'page'),
  ]
  for (const invalid of [{}, { username: ' ' }, { username: [b.username] }, { accountId: b.accountId }, contact(b)]) {
    await assert.rejects(cloud.call('chat.searchFriend', invalid, a.token), /CHAT_INVALID_INPUT/)
  }
  await assert.rejects(search(a, 'Brun*'), /AUTH_INVALID_USERNAME/)
  for (const name of ['Brun', 'bruné', '新账号']) {
    assert.deepEqual(await search(a, name), { status: 'notFound' })
  }
  assert.deepEqual(await search(a, a.username), { status: 'self', ...contact(a) })
  assert.deepEqual(await search(a, b.username.normalize('NFD')), { status: 'available', ...contact(b) })
  assert.deepEqual(await search(a, b.username), { status: 'available', ...contact(b) })
  assert.deepEqual(events, [])
  for (const operation of operations) assert.equal(operation.mock.callCount(), 0)
})

test('查找区分申请方向，仅收件人可见申请编号，拒绝后可重发，同意后双方均显示好友', async t => {
  const { a, b, events, search, request, respond } = await fixture(t)
  const first = await request(a, { accountId: b.accountId })
  assert.deepEqual(first.to, contact(b))
  assert.equal(events.length, 1)
  assert.deepEqual(await search(a, b.username), { status: 'outgoing', ...contact(b) })
  assert.deepEqual(await search(b, a.username), { status: 'incoming', ...contact(a), requestId: first.id })
  assert.equal(events.length, 1)
  await respond(b, first.id, false)
  assert.deepEqual(await search(a, b.username), { status: 'available', ...contact(b) })
  const next = await request(b, { username: a.username })
  assert.notEqual(next.id, first.id)
  assert.deepEqual(await search(a, b.username), { status: 'incoming', ...contact(b), requestId: next.id })
  assert.equal((await request(a, { username: b.username })).id, next.id)
  await respond(a, next.id, true)
  assert.deepEqual(await search(a, b.username), { status: 'friend', ...contact(b) })
  assert.deepEqual(await search(b, a.username), { status: 'friend', ...contact(a) })
  assert.equal((await request(b, { accountId: a.accountId })).status, 'accepted')
  assert.equal(events.length, 4)
})

test('拒绝并拉黑后双方搜索与未找到一致，旧名片和账号均不能发起申请', async t => {
  const { a, b, events, search, request, respond } = await fixture(t)
  const first = await request(a, { username: b.username })
  await respond(b, first.id, false, true)
  for (const [from, to] of [[a, b], [b, a]]) {
    assert.deepEqual(await search(from, to.username), { status: 'notFound' })
    await assert.rejects(request(from, { username: to.username }), /CHAT_ACCOUNT_NOT_FOUND/)
    await assert.rejects(request(from, { accountId: to.accountId }), /CHAT_ACCOUNT_NOT_FOUND/)
  }
  assert.equal(events.length, 2)
})

test('申请记录缺失或参与方与索引不符时，搜索不返回失效的申请编号', async t => {
  const { a, b, store, events, request, search } = await fixture(t)
  const row = await request(a, { username: b.username })
  store.set('chat.requests', row.id, { ...row, from: { accountId: randomUUID(), username: '其他人' } })
  await assert.rejects(search(b, a.username), /CHAT_REQUEST_STALE/)
  store.delete('chat.requests', row.id)
  await assert.rejects(search(b, a.username), /CHAT_REQUEST_STALE/)
  assert.equal(events.length, 1)
})

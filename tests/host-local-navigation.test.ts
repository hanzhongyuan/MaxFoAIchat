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

function gate() {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  return { entered, resume }
}

// With both network responses suspended, a local command can still finish
// before yielding the event loop. Avoid load-dependent millisecond limits.
async function immediate<T>(work: Promise<T>) {
  const result = await Promise.race([work.then(value => ({ value })), turn()])
  assert.ok(result, '本机操作在等待网络请求')
  return result.value
}

function room(data: AppState, id: string) {
  const value = data.conversations.find(r => r.id === id)
  assert.ok(value?.viewKey)
  return value
}

function local(target: Conversation, fields: Input = {}) {
  return { conversationId: target.id, viewKey: target.viewKey, localOnly: true, ...fields }
}

async function rejected(host: Session, target: Conversation, reason: RegExp) {
  for (const action of ['open', 'draft', 'read']) {
    await assert.rejects(immediate(host.call(action, local(target, { text: '旧草稿', seq: 1 }))), reason)
  }
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'local-navigation-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { auth: { sessionTtlMs: 60_000 } })
  const requests: string[] = []
  const reads: Input[] = []
  const held = new Map<string, ReturnType<typeof gate>>()
  const hold = (action: string) => {
    const latch = gate()
    held.set(action, latch)
    return latch
  }
  const watches: { changed: () => void; expired?: () => void; stopped: boolean }[] = []
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    async call(action, input, token) {
      requests.push(action)
      if (action === 'chat.read') reads.push(input)
      const latch = held.get(action)
      if (latch) {
        latch.entered.resolve()
        await latch.resume.promise
      }
      return cloud.call(action, input, token)
    },
    watch(_token, changed, expired) {
      const item = { changed, expired, stopped: false }
      watches.push(item)
      return () => { item.stopped = true }
    },
  }
  const host = new Session(installation(join(home, 'reader'), 'remote', randomBytes(32).toString('base64')), remote)
  const owner = new SyncClient({
    deviceId: randomUUID(), call: cloud.call, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  t.after(async () => {
    for (const latch of held.values()) latch.resume.resolve()
    await host.close()
    owner.expire()
    db.close()
    dir.remove()
  })
  const user = { username: '收件人', password: randomUUID() }
  const accountId = (await host.call('register', user)).data.session!.accountId
  await owner.register('群主', randomUUID())
  const request = await owner.call<{ id: string }>('chat.request', { username: user.username })
  await host.call('friend.respond', { requestId: request.id, accept: true })
  const create = async (title: string) => {
    const group = await owner.call<ConversationView>('chat.create', { kind: 'group', title, memberIds: [accountId] })
    await owner.send(group.id, title + '的消息')
    return group.id
  }
  const first = await create('甲群')
  const second = await create('乙群')
  const refresh = () => {
    watches.at(-1)!.changed()
    return host.call('state', {})
  }
  const { data } = await refresh()
  return { host, owner, accountId, user, home, cloud, a: room(data, first), b: room(data, second),
    requests, reads, watches, hold, refresh }
}

test('挂起目录轮询和已读回执时，甲乙群连续切换、草稿和已读均从本机立即返回', async t => {
  const { host, a, b, requests, reads, hold, refresh } = await fixture(t)
  assert.equal(b.unread, 1)
  const directory = hold('chat.state')
  const receipt = hold('chat.read')
  const pending = refresh()
  assert.equal(host.call('state', {}), pending)
  await immediate(directory.entered.promise)
  const start = requests.length
  const [first, draft, second, read, last] = await immediate(Promise.all([
    host.call('open', local(a)),
    host.call('draft', local(a, { text: '留在甲群', scroll: 37, anchor: { seq: 1, offset: -8 } })),
    host.call('open', local(b)),
    host.call('read', local(b, { seq: 1 })),
    host.call('open', local(a)),
  ]))
  assert.deepEqual([first, draft, second, read, last].map(r => r.data.activeId), [a.id, a.id, b.id, b.id, a.id])
  assert.deepEqual(second.data.messages.map(m => m.text), ['乙群的消息'])
  assert.deepEqual(last.data.messages.map(m => m.text), ['甲群的消息'])
  assert.equal(room(last.data, b.id).draft, '')
  assert.equal(room(last.data, b.id).unread, 1)
  const saved = room(last.data, a.id)
  assert.equal(saved.draft, '留在甲群')
  assert.equal(saved.scroll, 37)
  assert.deepEqual(saved.anchor, { seq: 1, offset: -8 })
  await immediate(receipt.entered.promise)
  await turn()
  assert.deepEqual(requests.slice(start), ['chat.read'])
  assert.equal(reads[0].conversationId, b.id)
  assert.equal(reads[0].seq, 1)
  assert.ok(reads[0].membershipId)
  receipt.resume.resolve()
  await turn()
  const acknowledged = await immediate(host.call('open', local(a)))
  assert.equal(room(acknowledged.data, b.id).unread, 0)
  assert.deepEqual(requests.slice(start), ['chat.read'])
  directory.resume.resolve()
  const { data } = await pending
  assert.equal(data.activeId, a.id)
  assert.equal(room(data, a.id).draft, '留在甲群')
  assert.equal(room(data, b.id).unread, 0)
})

test('设备列表迟到时，切换后的刷新不复用原会话快照，重复轮询仍然合并', async t => {
  const { host, a, b, refresh, hold } = await fixture(t)
  await host.call('open', local(a))
  t.mock.timers.setTime(Date.now() + 10_001)
  // The first poll has already captured A when it requests the device list.
  const devices = hold('auth.devices')
  const pending = refresh()
  await Promise.race([devices.entered.promise, pending.then(() => assert.fail('未触发设备列表刷新'))])
  const opened = await immediate(host.call('open', local(b)))
  assert.equal(opened.data.activeId, b.id)
  const next = host.call('state', {})
  assert.notEqual(next, pending)
  assert.equal(next, host.call('state', {}))
  devices.resume.resolve()
  await pending
  const { data } = await next
  assert.equal(data.activeId, b.id)
  assert.deepEqual(data.messages.map(m => m.text), ['乙群的消息'])
})

test('移出再加入同一群后，旧页面不能切换、写入草稿或提交新成员资格的已读位置', async t => {
  const { host, owner, accountId, a, b, refresh, reads } = await fixture(t)
  await host.call('draft', local(a, { text: '仅旧成员可见' }))
  await host.call('open', local(b))
  const target = { conversationId: a.id, accountId }
  const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: a.revision })
  await owner.call('chat.invite', { ...target, revision: removed.revision })
  await owner.send(a.id, '重新入群后的消息')
  const current = room((await refresh()).data, a.id)
  assert.notEqual(current.viewKey, a.viewKey)
  await rejected(host, a, /成员资格已变化/)
  await rejected(host, { ...current, viewKey: undefined }, /成员资格|重新打开/)
  assert.equal((await host.call('state', {})).data.activeId, b.id)
  const { data } = await host.call('open', local(current))
  assert.deepEqual(data.messages.map(m => m.text), ['重新入群后的消息'])
  assert.equal(room(data, a.id).draft, '')
  assert.equal(room(data, a.id).unread, 1)
  assert.deepEqual(reads, [])
})

for (const renewed of [false, true]) {
  test(renewed ? '迟到的已读拒绝不能隐藏重新入群后的新消息' : '已读遭拒时立即隐藏已失效的群历史', async t => {
    const { host, owner, accountId, a, refresh, hold, reads } = await fixture(t)
    const receipt = hold('chat.read')
    await host.call('open', local(a))
    await host.call('read', local(a, { seq: 1 }))
    await immediate(receipt.entered.promise)
    const target = { conversationId: a.id, accountId }
    const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: a.revision })
    await owner.call('chat.invite', { ...target, revision: removed.revision })
    await owner.send(a.id, '仅新成员资格可读')
    const current = renewed ? room((await refresh()).data, a.id) : a
    receipt.resume.resolve()
    await turn()
    const { data } = await host.call('open', local(current))
    assert.deepEqual(data.messages.map(m => m.text), renewed ? ['仅新成员资格可读'] : [])
    if (renewed) {
      assert.equal(room(data, a.id).unread, 1)
      await host.call('read', local(current, { seq: 1 }))
      await turn()
      assert.equal(reads.length, 2)
      assert.notEqual(reads[0].membershipId, reads[1].membershipId)
      assert.equal(room((await host.call('open', local(current))).data, a.id).unread, 0)
    }
  })
}

test('锁定的新设备和本机已过期的登录不能返回缓存内容或写入已读', async t => {
  const { host, user, home, cloud, a, watches, requests } = await fixture(t)
  const locked = new Session(installation(join(home, 'locked'), 'embedded'), cloud)
  try {
    assert.equal((await locked.call('login', user)).data.session?.locked, true)
    await rejected(locked, a, /登录|解锁/)
  } finally { await locked.close() }
  const start = requests.length
  t.mock.timers.setTime(Date.now() + 60_001)
  await rejected(host, a, /过期|登录/)
  assert.equal(watches[0].stopped, true)
  assert.equal(requests.length, start)
  assert.equal((await host.call('state', {})).data.session, undefined)
})

test('退出排队期间立即拒绝旧页面，跨账号轮询不会复用旧会话或监听', async t => {
  const { host, a, watches, hold, refresh } = await fixture(t)
  const directory = hold('chat.state')
  const first = refresh()
  assert.equal(first, host.call('state', {}))
  await immediate(directory.entered.promise)
  const quit = host.call('logout', {})
  const next = host.call('state', {})
  assert.notEqual(next, first)
  await rejected(host, a, /登录|结束/)
  directory.resume.resolve()
  await Promise.all([assert.rejects(first, /会话已结束/), quit])
  assert.equal((await next).data.session, undefined)
  await rejected(host, a, /登录/)
  const other = await host.call('register', { username: '新账号', password: randomUUID() })
  assert.equal(watches[0].stopped, true)
  watches[0].changed()
  watches[0].expired?.()
  await rejected(host, a, /会话不存在|可见范围/)
  const { data } = await host.call('state', {})
  assert.equal(data.session?.accountId, other.data.session?.accountId)
  assert.deepEqual(data.messages, [])
  assert.deepEqual(data.conversations, [])
})

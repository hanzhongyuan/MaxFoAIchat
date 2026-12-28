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
import type { AppState, Conversation } from '../src/shared/api.ts'

// Only the in-process acceptance is timed. The remote gates remain closed
// until the test has inspected both the view and the committed local queue.
async function immediate<T>(work: Promise<T>) {
  const result = await Promise.race([work.then(value => ({ value })), turn()])
  assert.ok(result, '本机操作在等待后台请求')
  return result.value
}

function room(data: AppState, id: string) {
  const target = data.conversations.find(r => r.id === id)
  assert.ok(target?.viewKey && target.revision !== undefined)
  return target
}

function compose(target: Conversation, text: string) {
  return { conversationId: target.id, viewKey: target.viewKey, revision: target.revision,
    requestId: randomUUID(), background: true, text }
}

function sending(data: AppState, target: Conversation, ...items: ReturnType<typeof compose>[]) {
  assert.equal(data.activeId, target.id)
  assert.deepEqual(data.messages.map(m => [m.conversationId, m.mine, m.clientId, m.text]),
    items.map(item => [target.id, true, item.requestId, item.text]))
  for (const item of items) assert.ok(data.sendingIds?.includes(item.requestId))
  for (const m of data.messages) assert.equal(m.status, 'sending')
  assert.deepEqual(data.outbox, [])
}

async function fixture(t: TestContext) {
  // Freezing time also exercises two messages composed in the same millisecond.
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'fast-send-'))
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const hold = (key: string) => {
    const gate = Promise.withResolvers<void>()
    gates.set(key, gate)
    return gate.resolve
  }
  const requests: string[] = []
  const sends: string[] = []
  let changed: () => void
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, notify) {
      changed = notify
      return () => {}
    },
    async call(action, input, token) {
      requests.push(action)
      if (action === 'chat.send') sends.push(String(input.clientId))
      const gate = gates.get(action === 'chat.send' ? String(input.clientId) : action)
      if (gate) await gate.promise
      return cloud.call(action, input, token)
    },
  }
  const host = new Session(config, remote)
  const owner = new SyncClient({
    deviceId: randomUUID(), call: cloud.call, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  // A second connection to the same device database can only see committed work.
  const disk = new SyncClient({
    deviceId: config.deviceId, call: cloud.call, masterKey: config.master,
    openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key),
  })
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve()
    await turn()
    await host.close()
    disk.expire()
    owner.expire()
    db.close()
    dir.remove()
  })
  const user = { username: '发送人', password: randomUUID() }
  const accountId = (await host.call('register', user)).data.session!.accountId
  await disk.login(user.username, user.password)
  await owner.register('群主', randomUUID())
  const request = await owner.call<{ id: string }>('chat.request', { username: user.username })
  await host.call('friend.respond', { requestId: request.id, accept: true })
  const create = (title: string) => owner.call<ConversationView>('chat.create', {
    kind: 'group', title, memberIds: [accountId],
  })
  const a = await create('甲群')
  const b = await create('乙群')
  const refresh = () => { changed(); return host.call('state', {}) }
  const { data } = await refresh()
  const local = (target: Conversation) => ({ conversationId: target.id, viewKey: target.viewKey, localOnly: true })
  const open = async (target: Conversation) => (await immediate(host.call('open', local(target)))).data
  const draft = async (target: Conversation, text: string) =>
    (await immediate(host.call('draft', { ...local(target), text }))).data
  const send = async (input: ReturnType<typeof compose> & { queueOnly?: boolean }) =>
    (await immediate(host.call('send', input))).data
  const wait = (...ids: string[]) => host.call('send.wait', { ids })
  requests.length = 0
  return { host, owner, disk, requests, sends, hold, refresh, open, draft, send, wait, a: room(data, a.id), b: room(data, b.id) }
}

test('目录轮询和首条发送挂起时，同群连发相同文字立即落盘并显示，依次确认后保留后续草稿', async t => {
  const { host, owner, disk, requests, sends, hold, refresh, open, draft, send, wait, a } = await fixture(t)
  const first = compose(a, '收到')
  const second = compose(a, first.text)
  const resumePoll = hold('chat.state')
  const resumeFirst = hold(first.requestId)
  const resumeSecond = hold(second.requestId)
  await open(a)
  const poll = refresh()
  await turn()
  assert.ok(requests.includes('chat.state'))
  await draft(a, first.text)
  const accepted = await send(first)
  sending(accepted, a, first)
  assert.equal(room(accepted, a.id).draft, '')
  assert.equal(room(accepted, a.id).lastText, '[发送中] '+first.text)
  assert.equal(disk.localPost(first.requestId)?.text, first.text)
  await turn()
  assert.deepEqual(sends, [first.requestId])
  await draft(a, second.text)
  const both = await send(second)
  sending(both, a, first, second)
  assert.equal(room(both, a.id).draft, '')
  assert.deepEqual(disk.outbox().map(m => [m.clientId, m.text]),
    [[first.requestId, first.text], [second.requestId, second.text]])
  // A receipt must not clear even a new draft matching the submitted text.
  const next = first.text
  sending(await draft(a, next), a, first, second)
  const controller = new AbortController()
  const cancelled = host.call('send.wait', { ids: [first.requestId] }, controller.signal)
  controller.abort()
  await immediate(assert.rejects(cancelled, /已结束等待/))
  const changed = wait(first.requestId, second.requestId)
  assert.equal(await Promise.race([changed.then(() => true), turn(false)]), false, '未确认的消息提前结束了等待')
  assert.deepEqual(sends, [first.requestId])
  resumeFirst()
  const { data: partial } = await immediate(changed)
  await turn()
  assert.deepEqual(sends, [first.requestId, second.requestId])
  assert.deepEqual(partial.sendingIds, [second.requestId])
  assert.equal(room(partial, a.id).draft, next)
  assert.deepEqual(partial.messages.map(m => [m.text, m.status]), [[first.text, 'sent'], [second.text, 'sending']])
  assert.deepEqual(partial.outbox, [])
  const last = wait(second.requestId)
  resumeSecond()
  const { data: sent } = await immediate(last)
  assert.deepEqual(sent.sendingIds ?? [], [])
  assert.deepEqual(sent.messages.map(m => [m.clientId, m.seq, m.status]),
    [[first.requestId, 1, 'sent'], [second.requestId, 2, 'sent']])
  assert.equal(room(sent, a.id).draft, next)
  assert.equal(room(sent, a.id).lastText, second.text)
  const read = (seq: number) => host.call('read', { conversationId: a.id, viewKey: a.viewKey, localOnly: true, seq })
  await immediate(read(2))
  await assert.rejects(read(3), /已读位置超出/)
  const replay = await send(first)
  assert.equal(room(replay, a.id).draft, next)
  assert.deepEqual(replay.messages.map(m => m.clientId), [first.requestId, second.requestId])
  assert.deepEqual(disk.outbox(), [])
  assert.deepEqual((await owner.sync(a.id)).map(m => [m.clientId, m.text]),
    [[first.requestId, first.text], [second.requestId, second.text]])
  resumePoll()
  const { data } = await poll
  assert.equal(room(data, a.id).draft, next)
  assert.deepEqual(data.messages.map(m => m.clientId), [first.requestId, second.requestId])
  assert.deepEqual(sends, [first.requestId, second.requestId])
})

test('甲群发送未完成时，乙群能独立送达，迟到的甲群回执不会切换会话或覆盖草稿', async t => {
  const { owner, sends, hold, open, draft, send, wait, a, b } = await fixture(t)
  const first = compose(a, '甲群消息')
  const other = compose(b, '乙群消息')
  const resumeFirst = hold(first.requestId)
  const resumePoll = hold('chat.state')
  await open(a)
  sending(await send(first), a, first)
  await turn()
  assert.deepEqual(sends, [first.requestId])
  const changed = wait(first.requestId)
  await open(b)
  sending(await send(other), b, other)
  await turn()
  assert.deepEqual(sends, [first.requestId, other.requestId])
  assert.deepEqual((await owner.sync(b.id)).map(m => m.text), [other.text])
  assert.deepEqual(await owner.sync(a.id), [])
  assert.equal(await Promise.race([changed.then(() => true), turn(false)]), false, '乙群回执提前结束了甲群的等待')
  const next = '乙群新草稿'
  await draft(b, next)
  resumeFirst()
  const { data: current } = await immediate(changed)
  assert.equal(current.activeId, b.id)
  assert.equal(room(current, b.id).draft, next)
  assert.deepEqual(current.messages.map(m => [m.text, m.status]), [[other.text, 'sent']])
  assert.deepEqual((await open(a)).messages.map(m => [m.text, m.status]), [[first.text, 'sent']])
  assert.equal(room(await open(b), b.id).draft, next)
  resumePoll()
})

test('仅存入待发箱的消息在重试原编号和后台同步后仍等用户选择', async t => {
  const { owner, disk, sends, refresh, open, draft, send, a } = await fixture(t)
  await open(a)
  const item = compose(a, '只存本机')
  const stored = await send({ ...item, queueOnly: true })
  assert.deepEqual(stored.outbox.map(m => [m.id, m.text, m.status]), [[item.requestId, item.text, 'pending']])
  assert.deepEqual(stored.sendingIds ?? [], [])
  assert.deepEqual(stored.messages.map(m => [m.clientId, m.status]), [[item.requestId, 'pending']])
  const next = '仍然在编辑'
  await draft(a, next)
  const replay = await send(item)
  assert.equal(room(replay, a.id).draft, next)
  assert.deepEqual(replay.outbox, stored.outbox)
  const { data } = await refresh()
  assert.deepEqual(data.outbox, stored.outbox)
  assert.deepEqual(disk.outbox().map(m => m.clientId), [item.requestId])
  assert.deepEqual(sends, [])
  assert.deepEqual(await owner.sync(a.id), [])
})

test('同群排队的第二条消息尚未上传时，待发箱命令不能抢发、编辑或删除它', async t => {
  const { host, owner, sends, hold, open, send, wait, a } = await fixture(t)
  const first = compose(a, '先发')
  const second = compose(a, '后发')
  const resumeFirst = hold(first.requestId)
  await open(a)
  await send(first)
  sending(await send(second), a, first, second)
  await turn()
  for (const action of ['outbox.edit', 'outbox.send', 'outbox.delete']) {
    await assert.rejects(host.call(action, { id: second.requestId, text: '不应修改' }), /正在发送|核对回执/)
  }
  assert.deepEqual(sends, [first.requestId])
  sending(await open(a), a, first, second)
  const delivered = wait(second.requestId)
  resumeFirst()
  const { data } = await immediate(delivered)
  assert.deepEqual(data.messages.map(m => m.status), ['sent', 'sent'])
  assert.deepEqual(sends, [first.requestId, second.requestId])
  assert.deepEqual((await owner.sync(a.id)).map(m => m.text), [first.text, second.text])
})

test('设备列表延迟时，未完成的轮询和送达后的新轮询均返回已确认的消息', async t => {
  const { requests, hold, refresh, open, send, wait, a } = await fixture(t)
  const item = compose(a, '已确认的消息')
  const resumeSend = hold(item.requestId)
  await open(a)
  sending(await send(item), a, item)
  await turn()
  t.mock.timers.setTime(Date.now() + 10_001)
  // The renderer can start its regular poll while waiting for delivery.
  const changed = wait(item.requestId)
  const resumeDevices = hold('auth.devices')
  const before = refresh()
  await turn()
  assert.ok(requests.includes('auth.devices'))
  resumeSend()
  assert.equal((await immediate(changed)).data.messages[0].status, 'sent')
  const after = refresh()
  resumeDevices()
  for (const { data } of await Promise.all([before, after])) {
    assert.deepEqual(data.messages.map(m => [m.clientId, m.status]), [[item.requestId, 'sent']])
    assert.deepEqual(data.sendingIds ?? [], [])
  }
})

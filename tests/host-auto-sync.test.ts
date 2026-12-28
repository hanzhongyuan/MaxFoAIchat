import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState } from '../src/shared/api.ts'

async function fixture(t: TestContext, shared = false) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'auto-sync-'))
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const link = { offline: false, call: cloud.call }
  const sends: string[] = [], receipts: string[] = []
  let changed!: () => void
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, notify) { changed = notify; return () => {} },
    async call(action, input, token) {
      if (action === 'chat.send') sends.push(String(input.clientId))
      if (link.offline) throw new Error('CLOUD_UNAVAILABLE')
      if (action === 'chat.receipt') receipts.push(String(input.clientId))
      return link.call(action, input, token)
    },
  }
  const host = new Session(config, remote)
  // Only the sender's link goes offline. The other device reads the actual delivered history.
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
  const first = { username: '同步甲', password: randomUUID() }
  const second = { username: '同步乙', password: randomUUID() }
  await owner.register('同步群主', randomUUID())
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
  const { id } = await owner.call<ConversationView>('chat.create', { kind: 'group', title: '同步讨论', memberIds })
  const refresh = async () => {
    changed()
    return (await host.call('state', {})).data
  }
  const group = (await refresh()).conversations.find(row => row.id === id)!
  assert.ok(group.viewKey && group.revision !== undefined)
  await host.call('open', { conversationId: id, viewKey: group.viewKey, localOnly: true })
  const compose = (text: string, manual = false) => ({
    conversationId: id, viewKey: group.viewKey, revision: group.revision, requestId: randomUUID(), text,
    background: true, ...(manual ? { queueOnly: true } : { syncOnConnect: true }),
  })
  const send = async (message: ReturnType<typeof compose>) => (await host.call('send', message)).data
  const disconnect = async () => {
    link.offline = true
    assert.equal((await refresh()).online, false)
  }
  const reconnect = async () => {
    link.offline = false
    const reply = await host.call('server.reconnect', {})
    assert.equal(reply.result, true)
    return reply.data
  }
  // Reading local projections never starts a second cloud refresh or releases a manual draft.
  const until = async (ok: (data: AppState) => boolean) => {
    const deadline = performance.now() + 4000
    do {
      const { data } = await host.call('directory.view', { localOnly: true })
      if (ok(data)) return data
      await delay(10)
    } while (performance.now() < deadline)
    assert.fail('未等到后台同步完成 ' + JSON.stringify({ sends, receipts }))
  }
  const received = async () => (await owner.sync(id)).map(row => [row.clientId, row.text])
  return { host, owner, cloud, link, sends, receipts, first, second, accountId, memberIds, group,
    compose, send, refresh, disconnect, reconnect, until, received }
}

test('恢复轮询后同群依次补发，首条迟迟未确认时仍可继续输入，手动待发保留', async t => {
  const f = await fixture(t)
  await f.disconnect()
  const a = f.compose('先发'), manual = f.compose('稍后自行发送', true), b = f.compose('后发')
  await f.send(a)
  await f.send(manual)
  const queued = await f.send(b)
  assert.equal(queued.autoSyncMessages, true)
  assert.deepEqual(queued.outbox.map(m => [m.id, m.status, !!m.autoSync]), [
    [a.requestId, 'pending', true], [manual.requestId, 'pending', false], [b.requestId, 'pending', true],
  ])
  assert.deepEqual(f.sends, [])
  const release = Promise.withResolvers<void>()
  f.link.call = async (action, input, token) => {
    if (action === 'chat.send' && input.clientId === a.requestId) await release.promise
    return f.cloud.call(action, input, token)
  }
  f.link.offline = false
  const c = f.compose('刚恢复时新写')
  const poll = f.refresh()
  try {
    await f.until(() => f.sends.length > 0)
    assert.equal((await Promise.race([poll, turn()]))?.online, true, '刷新不应等待补发回执')
    const live = await f.send(c)
    assert.ok(live.messages.some(m => m.clientId === c.requestId))
    assert.deepEqual(f.sends, [a.requestId])
  } finally { release.resolve() }
  await poll
  const delivered = await f.until(data => !data.sendingIds?.length && data.outbox.length === 1)
  assert.equal(delivered.outbox[0].id, manual.requestId)
  const replay = await f.send({ ...f.compose(manual.text), requestId: manual.requestId })
  assert.deepEqual(replay.outbox, delivered.outbox, '同编号重放不能把手动待发改成自动发送')
  await f.reconnect()
  await f.refresh()
  assert.deepEqual(f.sends, [a.requestId, b.requestId, c.requestId])
  assert.deepEqual(await f.received(), [a, b, c].map(m => [m.requestId, m.text]))
  assert.deepEqual((await f.host.call('outbox.send', { id: manual.requestId })).data.outbox, [])
  assert.deepEqual(await f.received(), [a, b, c, manual].map(m => [m.requestId, m.text]))
})

test('断线修改保留原投递顺序，删除不再发出，仅点重连即可同步', async t => {
  const f = await fixture(t)
  await f.disconnect()
  const a = f.compose('准备编辑'), b = f.compose('第二条'), deleted = f.compose('准备删除')
  await f.send(a)
  await f.send(b)
  await f.send(deleted)
  const text = '改过的第一条'
  const edited = await f.host.call('outbox.edit', { id: a.requestId, text })
  const { id } = edited.result as { id: string }
  assert.notEqual(id, a.requestId)
  assert.equal(edited.data.outbox.find(row => row.id === id)?.autoSync, true)
  // All three drafts share a timestamp. Replacing the first id must not move it behind the others.
  assert.equal(new Set(edited.data.outbox.map(row => row.createdAt)).size, 1)
  assert.deepEqual(edited.data.outbox.map(row => row.id), [id, b.requestId, deleted.requestId])
  assert.deepEqual(edited.data.messages.map(row => row.text), [text, b.text, deleted.text])
  await assert.rejects(f.send(a), /已修改|新版本/)
  await f.host.call('outbox.delete', { id: deleted.requestId })
  assert.deepEqual(f.sends, [])
  await f.reconnect()
  await f.until(data => !data.sendingIds?.length && !data.outbox.length)
  assert.deepEqual(f.sends, [id, b.requestId])
  assert.deepEqual(await f.received(), [[id, text], [b.requestId, b.text]])
})

test('重连后一个群的回执挂起，另一个群仍可补发', async t => {
  const f = await fixture(t)
  const { id } = await f.owner.call<ConversationView>('chat.create', {
    kind: 'group', title: '另一讨论组', memberIds: [f.accountId],
  })
  const room = (await f.refresh()).conversations.find(row => row.id === id)!
  await f.disconnect()
  const a = f.compose('等待回执')
  const b = { ...f.compose('另一群先完成'), conversationId: id, viewKey: room.viewKey, revision: room.revision }
  await f.send(a)
  await f.send(b)
  const release = Promise.withResolvers<void>()
  f.link.call = async (action, input, token) => {
    if (action === 'chat.send' && input.clientId === a.requestId) await release.promise
    return f.cloud.call(action, input, token)
  }
  try {
    await f.reconnect()
    await f.until(data => !!data.sendingIds?.includes(a.requestId) && !data.sendingIds.includes(b.requestId) &&
      !data.outbox.some(m => m.id === b.requestId))
    assert.deepEqual(await f.received(), [])
    assert.deepEqual((await f.owner.sync(id)).map(m => [m.clientId, m.text]), [[b.requestId, b.text]])
  } finally { release.resolve() }
  await f.until(data => !data.outbox.length && !data.sendingIds?.length)
  assert.deepEqual(await f.received(), [[a.requestId, a.text]])
})

test('按发送时仍显示在线，投递前链路中断也能在恢复后同步', async t => {
  const f = await fixture(t)
  const message = f.compose('刚刚断线')
  f.link.offline = true
  const accepted = await f.send(message)
  assert.equal(accepted.messages.at(-1)?.status, 'sending')
  const { data } = await f.host.call('send.wait', { ids: [message.requestId] })
  assert.equal(data.outbox[0]?.autoSync, true)
  assert.equal(data.outbox[0]?.status, 'pending')
  await f.disconnect()
  assert.deepEqual(f.sends, [])
  f.link.offline = false
  await f.refresh()
  await f.until(state => state.messages.some(m => m.clientId === message.requestId && m.status === 'sent'))
  assert.deepEqual(f.sends, [message.requestId])
  assert.deepEqual(await f.received(), [[message.requestId, message.text]])
})

test('接收范围改变时只显示需核对，重连和重复轮询均不再代发', async t => {
  const f = await fixture(t, true)
  await f.disconnect()
  const message = f.compose('仅限原成员')
  await f.send(message)
  const changed = await f.owner.call<ConversationView>('chat.remove', {
    conversationId: f.group.id, accountId: f.memberIds[0], revision: f.group.revision,
  })
  assert.notEqual(changed.revision, f.group.revision)
  f.link.offline = false
  await f.refresh()
  const blocked = await f.until(data => data.outbox.some(m => m.id === message.requestId && !!m.syncIssue))
  assert.equal(blocked.outbox[0].audienceChanged, true)
  assert.equal(blocked.outbox[0].status, 'pending')
  await f.reconnect()
  const rechecked = await f.refresh()
  assert.ok(rechecked.outbox[0].syncIssue)
  await assert.rejects(f.host.call('outbox.send', { id: message.requestId }), /成员|范围/)
  assert.deepEqual(f.sends, [])
  assert.deepEqual(await f.received(), [])
})

test('服务器已收件但回执遗失，重连后先核对原件，刷新和重放都不会重复投递', async t => {
  const f = await fixture(t)
  const message = f.compose('服务端只收一份')
  f.link.call = async (action, input, token) => {
    const result = await f.cloud.call(action, input, token)
    if (action === 'chat.send') {
      f.link.offline = true
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  }
  await f.send(message)
  const { data } = await f.host.call('send.wait', { ids: [message.requestId] })
  assert.deepEqual(data.outbox.map(m => [m.id, m.status]), [[message.requestId, 'checking']])
  await f.disconnect()
  assert.deepEqual(await f.received(), [[message.requestId, message.text]])
  f.link.call = f.cloud.call
  await f.reconnect()
  const confirmed = await f.until(state => state.messages.some(m => m.clientId === message.requestId && m.status === 'sent'))
  assert.deepEqual(confirmed.outbox, [])
  assert.ok(f.receipts.includes(message.requestId))
  await f.send(message)
  await f.refresh()
  assert.deepEqual(f.sends, [message.requestId])
  assert.deepEqual(await f.received(), [[message.requestId, message.text]])
})

test('发送结果不明且服务器查无原件，按原编号重试后才投递同群下一条', async t => {
  const f = await fixture(t)
  const a = f.compose('第一次请求没有送达'), b = f.compose('等前一条送达')
  f.link.call = async (action, input, token) => {
    if (action === 'chat.send') {
      f.link.offline = true
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return f.cloud.call(action, input, token)
  }
  await f.send(a)
  const { data } = await f.host.call('send.wait', { ids: [a.requestId] })
  assert.equal(data.outbox[0]?.status, 'checking')
  await f.disconnect()
  await f.send(b)
  assert.deepEqual(await f.received(), [])
  let checked = false
  f.link.call = async (action, input, token) => {
    if (action === 'chat.send' && input.clientId === a.requestId) checked = f.receipts.includes(a.requestId)
    return f.cloud.call(action, input, token)
  }
  await f.reconnect()
  await f.until(state => !state.outbox.length && !state.sendingIds?.length)
  assert.ok(checked)
  assert.deepEqual(f.sends, [a.requestId, a.requestId, b.requestId])
  assert.deepEqual(await f.received(), [[a.requestId, a.text], [b.requestId, b.text]])
})

test('同群另一个账号登录后看不到也不能补发，原账号重新登录才同步', async t => {
  const f = await fixture(t, true)
  const message = f.compose('仅甲账号发出')
  await f.disconnect()
  await f.send(message)
  await f.host.call('logout', {})
  f.link.offline = false
  const other = (await f.host.call('login', f.second)).data
  assert.notEqual(other.session?.accountId, f.accountId)
  assert.ok(other.conversations.some(r => r.id === f.group.id))
  await f.reconnect()
  assert.deepEqual((await f.refresh()).outbox, [])
  await assert.rejects(f.send(message), /成员|资格|重新打开/)
  assert.deepEqual(f.sends, [])
  assert.deepEqual(await f.received(), [])
  await f.host.call('logout', {})
  await f.host.call('login', f.first)
  await f.refresh()
  await f.until(data => f.sends.length === 1 && !data.sendingIds?.length && !data.outbox.length)
  assert.deepEqual(f.sends, [message.requestId])
  const rows = await f.owner.sync(f.group.id)
  assert.deepEqual(rows.map(m => [m.senderId, m.clientId, m.text]), [[f.accountId, message.requestId, message.text]])
})

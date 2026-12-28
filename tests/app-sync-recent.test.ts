import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { ChatPage, ConversationView } from '../src/cloud/chat/types.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const password = 'test-pass-123'
async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const clients: SyncClient[] = []
  const device = (deviceId: string, call: Call = cloud.call) => {
    const client = new SyncClient({ deviceId, masterKey: randomBytes(32), call, openStore: () => new SqliteStore() })
    clients.push(client)
    return client
  }
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  const owner = device('owner')
  const original = device('original')
  await owner.register('发件人', password)
  const member = await original.register('收件人', password)
  const request = await owner.call<{ id: string }>('chat.request', { username: member.username })
  await original.call('chat.respond', { requestId: request.id, accept: true })
  const room = await owner.call<ConversationView>('chat.create', {
    kind: 'group', title: '历史', memberIds: [member.accountId],
  })
  const pages: { after: number; limit: number }[] = []
  const receipts: number[] = []
  const wire = { call: cloud.call as Call }
  const reader = device('reader', (action, input, token) => {
    if (action === 'chat.messages') pages.push({ after: Number(input.after), limit: Number(input.limit) })
    if (action === 'chat.received') receipts.push(Number(input.seq))
    return wire.call(action, input, token)
  })
  await reader.login(member.username, password)
  await assert.rejects(reader.syncRecent(room.id), /HISTORY_LOCKED/)
  await reader.unlockHistory(member.recoveryKey!)
  return { cloud, owner, original, reader, member, room, rid: room.id, pages, receipts, wire }
}

test('P16 first screen reads one suffix, retries a failed backfill and preserves the read and delivery boundaries', async t => {
  const { owner, original, reader, rid, cloud, pages, receipts, wire } = await fixture(t)
  for (let seq = 1; seq <= 215; seq++) await owner.send(rid, String(seq))
  await original.sync(rid)
  await original.markRead(rid, 10)
  const room = (await reader.refresh()).conversations[0]
  assert.equal(room.readSeq, 10)
  const scan = t.mock.method(reader.store, 'entries')
  const first = await reader.syncRecent(rid)
  assert.deepEqual(first.map(m => m.text), Array.from({ length: 100 }, (_, i) => String(i + 116)))
  assert.deepEqual(pages, [{ after: 115, limit: 100 }])
  assert.equal(reader.latest(rid)?.seq, 215)
  assert.equal(reader.cursor(rid), 0)
  assert.deepEqual(reader.recent(rid, 500), first)
  assert.deepEqual(await reader.syncRecent(rid), first)
  assert.equal(pages.length, 1)
  assert.throws(() => reader.page(room, 116), /HISTORY_GAP/)
  await assert.rejects(reader.markRead(rid, 215), /READ_GAP/)
  await owner.send(rid, '216')
  assert.equal((await reader.syncRecent(rid)).at(-1)?.seq, 216)
  assert.deepEqual(pages.at(-1), { after: 215, limit: 1 })
  wire.call = (action, input, token) => {
    if (action === 'chat.messages' && input.after === 100) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(action, input, token)
  }
  await assert.rejects(reader.sync(rid), /CLOUD_UNAVAILABLE/)
  assert.equal(reader.cursor(rid), 100)
  assert.equal(reader.recent(rid, 500)[0].seq, 116)
  assert.deepEqual(receipts, [])
  assert.equal(scan.mock.callCount(), 0)
  scan.mock.restore()
  wire.call = cloud.call
  const all = await reader.sync(rid)
  assert.deepEqual(pages.map(p => p.after), [115, 215, 0, 100, 100])
  assert.deepEqual(pages.at(-1), { after: 100, limit: 15 })
  assert.deepEqual(all.map(m => m.text), Array.from({ length: 216 }, (_, i) => String(i + 1)))
  assert.deepEqual(receipts, [216])
  assert.equal(reader.cursor(rid), 216)
  assert.equal(reader.page(room, 116, 500).messages.length, 115)
  assert.deepEqual(reader.recent(rid, 500), reader.tail(rid, 500))
  assert.equal((await reader.refresh()).conversations[0].readSeq, 10)
})

test('P16 a byte-limited page reaches its snapshot end and publishes nothing when a later signature fails', async t => {
  const { owner, reader, rid, cloud, pages, receipts, wire } = await fixture(t)
  const body = 'a'.repeat(135_000)
  for (let seq = 1; seq <= 100; seq++) await owner.send(rid, String(seq))
  for (let seq = 1; seq <= 10; seq++) await owner.send(rid, body + seq)
  let corrupt = true
  wire.call = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.messages') {
      const page = result as ChatPage
      page.next = 1_000_000
      if (corrupt && input.after !== 10) page.messages[0].clientId = 'substituted'
    }
    return result
  }
  await assert.rejects(reader.syncRecent(rid), /MESSAGE_UNVERIFIED/)
  assert.equal(reader.latest(rid), undefined)
  assert.equal(reader.cursor(rid), 0)
  assert.deepEqual(receipts, [])
  assert.equal(pages.length, 2)
  assert.deepEqual(pages[0], { after: 10, limit: 100 })
  assert.ok(pages[1].after > 10 && pages[1].after < 110)
  assert.equal(pages[1].limit, 110 - pages[1].after)
  corrupt = false
  assert.equal((await reader.syncRecent(rid)).at(-1)?.text, body + '10')
  assert.deepEqual(receipts, [])
  assert.equal((await reader.sync(rid)).length, 110)
  assert.deepEqual(pages.at(-1), { after: 0, limit: 10 })
  assert.deepEqual(receipts, [110])
})

test('P32 duplicate delivery and a missing middle row never turn the high watermark into a read receipt', async t => {
  const { owner, reader, rid, cloud, pages, receipts, wire } = await fixture(t)
  assert.deepEqual(await reader.syncRecent(rid), [])
  assert.equal(pages.length, 0)
  for (let seq = 1; seq <= 3; seq++) await owner.send(rid, String(seq))
  wire.call = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.messages') {
      const page = result as ChatPage
      page.messages[1] = page.messages[0]
      page.hasMore = true
    }
    return result
  }
  assert.deepEqual((await reader.syncRecent(rid)).map(m => m.seq), [3])
  assert.equal(reader.cursor(rid), 1)
  assert.deepEqual(receipts, [1])
  assert.equal(pages.length, 1)
  assert.deepEqual(reader.tail(rid).map(m => m.seq), [1, 3])
  await assert.rejects(reader.markRead(rid, 3), /READ_GAP/)
  wire.call = cloud.call
  assert.deepEqual((await reader.syncRecent(rid)).map(m => m.seq), [1, 2, 3])
  assert.deepEqual(receipts, [1, 3])
})

test('P16 stale page metadata is rejected and concurrent arrivals stay outside the initial snapshot', async t => {
  const { owner, reader, rid, cloud, pages, receipts, wire } = await fixture(t)
  await owner.send(rid, '首条')
  for (const stale of [{ membershipId: 'other' }, { revision: 0 }]) {
    wire.call = async (action, input, token) => {
      const result = await cloud.call(action, input, token)
      return action === 'chat.messages' ? { ...result as ChatPage, ...stale } : result
    }
    await assert.rejects(reader.syncRecent(rid), /STALE_ROOM/)
    assert.deepEqual(reader.messages(rid), [])
    assert.deepEqual(receipts, [])
  }
  wire.call = async (action, input, token) => {
    if (action === 'chat.messages') await owner.send(rid, '随后到达')
    return cloud.call(action, input, token)
  }
  assert.deepEqual((await reader.syncRecent(rid)).map(m => m.text), ['首条'])
  assert.deepEqual(pages.at(-1), { after: 0, limit: 1 })
  wire.call = cloud.call
  assert.deepEqual((await reader.syncRecent(rid)).map(m => m.text), ['首条', '随后到达'])
  assert.deepEqual(pages.at(-1), { after: 1, limit: 1 })
  assert.deepEqual(receipts, [1, 2])
})

test('P17 losing membership during verification hides a sparse suffix even when no delivery receipt is due', async t => {
  const { owner, reader, room, member, rid, cloud, wire, receipts } = await fixture(t)
  for (let seq = 1; seq <= 101; seq++) await owner.send(rid, String(seq))
  let removed: ConversationView | undefined
  wire.call = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'auth.keys') {
      removed = await owner.call<ConversationView>('chat.remove', {
        conversationId: rid, revision: room.revision, accountId: member.accountId,
      })
    }
    return result
  }
  await assert.rejects(reader.syncRecent(rid), /CHAT_FORBIDDEN/)
  assert.deepEqual(reader.recent(rid), [])
  assert.deepEqual(receipts, [])
  assert.ok(removed)
  wire.call = cloud.call
  await owner.send(rid, '撤权后')
  await owner.call('chat.invite', { conversationId: rid, revision: removed.revision, accountId: member.accountId })
  await owner.send(rid, '重新加入')
  assert.deepEqual((await reader.syncRecent(rid)).map(m => m.text), ['重新加入'])
  assert.deepEqual(receipts, [1])
})

test('P04 crypto batches yield to sign-out before publishing the previous identity’s page', async t => {
  const { owner, reader, rid, cloud, wire, receipts } = await fixture(t)
  for (let seq = 1; seq <= 32; seq++) await owner.send(rid, String(seq))
  wire.call = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'auth.keys') setImmediate(() => reader.expire())
    return result
  }
  await assert.rejects(reader.syncRecent(rid), /SESSION_CHANGED/)
  assert.deepEqual(receipts, [])
  wire.call = cloud.call
  await reader.register('另一个账号', password)
  assert.deepEqual(reader.recent(rid), [])
  await assert.rejects(reader.syncRecent(rid), /CHAT_FORBIDDEN/)
})

test('P05 a changed author needs local confirmation even after another device approved the new identity', async t => {
  const { owner, original, reader, room, rid, receipts } = await fixture(t)
  const accountId = owner.session.accountId
  await owner.send(rid, '旧身份')
  await reader.syncRecent(rid)
  const first = reader.pinnedIdentity(accountId)
  await owner.rebuildIdentity(password, { confirmed: true })
  const change = (await original.refresh()).identityChanges.find(item => item.accountId === accountId)
  assert.ok(change?.fingerprint)
  await original.verifyIdentity(accountId, change.identityVersion, change.fingerprint)
  await owner.call('chat.renewMember', {
    conversationId: rid, accountId, identityVersion: change.identityVersion, revision: room.revision, confirmed: true,
  })
  await owner.send(rid, '新身份')
  await assert.rejects(reader.syncRecent(rid), /IDENTITY_CONFIRMATION_REQUIRED/)
  assert.deepEqual(reader.pinnedIdentity(accountId), first)
  assert.equal(reader.cursor(rid), 1)
  assert.deepEqual(receipts, [1])
  await reader.verifyIdentity(accountId, change.identityVersion, change.fingerprint)
  assert.deepEqual((await reader.syncRecent(rid)).map(m => m.text), ['旧身份', '新身份'])
  assert.deepEqual(receipts, [1, 2])
})

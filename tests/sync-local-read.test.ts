import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const device = (deviceId: string, call: Call) =>
    new SyncClient({ deviceId, masterKey: randomBytes(32), call, openStore: () => new SqliteStore() })
  const owner = device('owner', cloud.call)
  const calls: string[] = []
  const receipts: number[] = []
  const reader = device('reader', (action, input, token) => {
    calls.push(action)
    if (action === 'chat.received') receipts.push(Number(input.seq))
    return cloud.call(action, input, token)
  })
  t.after(() => {
    reader.expire()
    owner.expire()
    db.close()
  })
  await owner.register('发布者', 'test-pass-123')
  const member = await reader.register('读者', 'test-pass-123')
  const request = await owner.call<{ id: string }>('chat.request', { username: member.username })
  await reader.call('chat.respond', { requestId: request.id, accept: true })
  const room = await owner.call<ConversationView>('chat.create', {
    kind: 'group', title: '消息同步', memberIds: [member.accountId],
  })
  const pin = (messageId: string | null, revision = room.revision) =>
    owner.call('chat.announce', { conversationId: room.id, revision, messageId })
  return { owner, reader, member, room, rid: room.id, pin, calls, receipts }
}

test('background sync skips transcript projection and keeps normal delivery and read boundaries', async t => {
  const { owner, reader, rid, receipts, pin } = await fixture(t)
  const first = await owner.send(rid, '之前的公告')
  for (let i = 2; i <= 105; i++) await owner.send(rid, String(i))
  await pin(first.id)
  const all = t.mock.method(reader, 'messages')
  const recent = t.mock.method(reader, 'recent')
  assert.equal(await reader.syncRecentWithoutResult(rid), undefined)
  assert.equal(reader.latest(rid)?.seq, 105)
  assert.equal(reader.cursor(rid), 0)
  assert.deepEqual(receipts, [])
  await assert.rejects(reader.markRead(rid, 105), /SYNC_READ_GAP/)
  assert.equal(reader.cachedAnnouncement(rid, first.id), undefined)
  const scan = t.mock.method(reader.store, 'entries')
  assert.equal(reader.cachedAnnouncement(rid, first.id), undefined)
  assert.equal(await reader.syncWithoutResult(rid), undefined)
  assert.equal(reader.cursor(rid), 105)
  assert.deepEqual(receipts, [105])
  assert.equal(reader.cachedAnnouncement(rid, first.id)?.text, first.text)
  await reader.syncWithoutResult(rid)
  await reader.syncRecentWithoutResult(rid)
  assert.equal(scan.mock.callCount(), 0)
  assert.equal(all.mock.callCount(), 0)
  assert.equal(recent.mock.callCount(), 0)
  assert.deepEqual(receipts, [105])
  assert.equal((await reader.markRead(rid, 105)).unread, 0)
  assert.equal((await reader.sync(rid)).length, 105)
  assert.equal((await reader.syncRecent(rid))[0].seq, 6)
  assert.equal(all.mock.callCount(), 1)
  assert.equal(recent.mock.callCount(), 1)
})

test('a verified pin reads just its own row and a changed pin in existing history is located once', async t => {
  const { reader, owner, rid, pin, calls } = await fixture(t)
  const first = await owner.send(rid, '初版')
  const second = await owner.send(rid, '修订版')
  await owner.send(rid, '最新消息')
  await pin(first.id)
  await reader.syncRecentWithoutResult(rid)
  const scan = t.mock.method(reader.store, 'entries')
  const gets = t.mock.method(reader.store, 'get')
  const reads = () => gets.mock.calls.filter(c => c.arguments[0].includes('"messages"')).map(c => c.arguments[1])
  const before = calls.length
  assert.equal(reader.cachedAnnouncement(rid, second.id), undefined)
  assert.equal(reader.cachedAnnouncement('unknown', first.id), undefined)
  assert.equal(reader.cachedAnnouncement(rid, first.id)?.text, first.text)
  assert.deepEqual(reads(), ['1'])
  assert.equal(calls.length, before)
  assert.equal(reader.cachedAnnouncement(rid, first.id, 2), undefined)
  assert.equal(reader.cachedAnnouncement(rid, first.id, 1)?.text, first.text)
  await pin(second.id)
  await reader.refresh({ directoryOnly: true })
  assert.equal(reader.cachedAnnouncement(rid, first.id), undefined)
  assert.equal(reader.cachedAnnouncement(rid, second.id)?.text, second.text)
  await reader.refresh({ directoryOnly: true })
  gets.mock.resetCalls()
  assert.equal(reader.cachedAnnouncement(rid, second.id)?.text, second.text)
  assert.deepEqual(reads(), ['2'])
  assert.equal(scan.mock.calls.some(c => c.arguments[0].includes('"messages"')), false)
  await pin(null)
  await reader.refresh({ directoryOnly: true })
  assert.equal(reader.cachedAnnouncement(rid, second.id), undefined)
})

test('a denied sync and rejoining with a new local sequence cannot restore an earlier pin', async t => {
  const { owner, reader, room, rid, member, pin } = await fixture(t)
  const first = await owner.send(rid, '早期公告')
  await pin(first.id)
  await reader.syncWithoutResult(rid)
  assert.equal(reader.cachedAnnouncement(rid, first.id)?.text, first.text)
  const target = { conversationId: rid, accountId: member.accountId }
  const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: room.revision })
  await assert.rejects(reader.syncRecentWithoutResult(rid), /CHAT_FORBIDDEN/)
  assert.equal(reader.cachedAnnouncement(rid, first.id), undefined)
  const joined = await owner.call<ConversationView>('chat.invite', { ...target, revision: removed.revision })
  await reader.syncWithoutResult(rid)
  assert.equal(reader.cachedAnnouncement(rid, first.id), undefined)
  const next = await owner.send(rid, '新公告')
  await pin(next.id, joined.revision)
  await reader.syncWithoutResult(rid)
  assert.equal(reader.cachedAnnouncement(rid, first.id, 1), undefined)
  assert.equal(reader.cachedAnnouncement(rid, next.id)?.seq, 1)
  reader.expire()
  assert.throws(() => reader.cachedAnnouncement(rid, next.id), /SYNC_SIGN_IN_REQUIRED/)
})

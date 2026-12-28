import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('opening a room survives a notification sync overtaking its room response', async t => {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const device = (deviceId: string, call: Call) => new SyncClient({
    deviceId, call, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  let wire = cloud.call
  const a = device('a', (...args) => wire(...args))
  const b = device('b', cloud.call)
  t.after(() => { a.expire(); b.expire(); db.close() })
  await a.register('甲方', 'test-pass-123')
  const peer = await b.register('乙方', 'test-pass-123')
  const request = await a.call<{ id: string }>('chat.request', { username: peer.username })
  await b.call('chat.respond', { requestId: request.id, accept: true })
  const memberIds = [peer.accountId]
  const { id } = await a.call<ConversationView>('chat.create', { kind: 'direct', memberIds })
  const other = await a.call<ConversationView>('chat.create', { kind: 'group', title: '其他', memberIds })
  const first = await a.send(id, '收到吗？')
  await b.sync(id)
  const rooms = new Rooms(a, await a.refresh(), randomBytes(32))
  await rooms.focus(other.id)

  // Delay just the first response while the notification refresh finishes.
  const stale = rooms.room(id)
  wire = async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.room' && input.conversationId === id) {
      wire = cloud.call
      assert.equal((result as ConversationView).lastSeq, 1)
      let notified = false
      const unsubscribe = cloud.subscribe(ids => { if (ids.includes(a.session.accountId)) notified = true })
      await b.send(id, '收到', { replyTo: first.id })
      unsubscribe()
      assert.ok(notified)
      rooms.update(await a.refresh())
      await a.sync(id)
      assert.equal(a.cursor(id), 2)
    }
    return result
  }
  await rooms.focus(id)
  assert.equal(rooms.activeId, id)
  assert.equal(a.store.get('app.rooms', 'active'), id)
  assert.deepEqual(a.messages(id).map(m => m.text), ['收到吗？', '收到'])

  // The same response is invalid when the cursor was already ahead at request time.
  wire = (action, input, token) => action === 'chat.room' ? Promise.resolve(stale) : cloud.call(action, input, token)
  await assert.rejects(a.sync(id), /SYNC_STALE_ROOM/)
})

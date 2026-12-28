import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatPage, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

for (const sync of ['sync', 'syncRecent'] as const) for (const refreshFirst of [false, true]) {
  test(`P17 ${sync} old group page arrives ${refreshFirst ? 'after' : 'before'} the readmission refresh`, async t => {
    const db = new SqliteStore()
    const cloud = createCloud(db)
    const device = (deviceId: string, call: Call) => new SyncClient({
      deviceId, call, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
    })
    let wire: Call = cloud.call
    const reader = device('reader', (...args) => wire(...args))
    const owner = device('owner', cloud.call)
    t.after(() => { reader.expire(); owner.expire(); db.close() })
    const { username, accountId } = await reader.register('群成员', 'test-pass-123')
    await owner.register('群主', 'test-pass-123')
    const request = await owner.call<{ id: string }>('chat.request', { username })
    await reader.call('chat.respond', { requestId: request.id, accept: true })
    const { id } = await owner.call<ConversationView>('chat.create', {
      kind: 'group', title: '历史', memberIds: [accountId],
    })
    await owner.send(id, '已显示')
    await reader.sync(id)
    const rooms = new Rooms(reader, await reader.refresh(), randomBytes(32))
    const initial = rooms.room(id)
    const page = () => rooms.page({ conversationId: id, beforeSeq: 3 }).messages.map(m => m.text)
    assert.deepEqual(page(), ['已显示'])
    const delayed = await owner.send(id, '旧页')

    // Hold a real page while the owner changes membership. Only the second
    // case processes the new room state and messages before this page returns.
    wire = async (action, input, token) => {
      const result = await cloud.call(action, input, token)
      if (action === 'chat.messages' && input.conversationId === id) {
        wire = async (action, input, token) => {
          if (action === 'chat.received') {
            // While a receipt is pending, an unrefreshed view may still show
            // previously authorized history. Never combine the two admissions.
            assert.equal(rooms.room(id).membershipId, input.membershipId)
            const allowed = input.membershipId === initial.membershipId ? ['已显示', '旧页'] : ['重新入群']
            assert.ok(page().every(text => allowed.includes(text)))
            const preview = rooms.view(rooms.room(id)).lastText
            assert.ok(!preview || allowed.includes(preview))
          }
          return cloud.call(action, input, token)
        }
        const old = result as ChatPage
        assert.equal(old.membershipId, initial.membershipId)
        assert.deepEqual(old.messages.map(m => m.id), [delayed.id])
        const target = { conversationId: id, accountId }
        const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: initial.revision })
        await owner.send(id, '离群期间')
        await owner.call('chat.invite', { ...target, revision: removed.revision })
        await owner.send(id, '重新入群')
        assert.deepEqual(page(), ['已显示'])
        if (refreshFirst) {
          rooms.update(await reader.refresh())
          await reader.sync(id)
          assert.deepEqual(page(), ['重新入群'])
        }
      }
      return result
    }
    await assert.rejects(reader[sync](id), refreshFirst ? /SYNC_STALE_ROOM/ : /CHAT_MEMBERSHIP_STALE/)
    if (!refreshFirst) {
      assert.deepEqual(reader.messages(id), [])
      assert.equal(rooms.view(initial).lastText, '')
      assert.throws(page, /SYNC_STALE_ROOM/)
      rooms.update(await reader.refresh())
      await reader.sync(id)
    }
    assert.notEqual(rooms.room(id).membershipId, initial.membershipId)
    assert.ok(rooms.room(id).revision > initial.revision)
    assert.equal(rooms.room(id).lastSeq, 1)
    assert.equal(reader.cursor(id), 1)
    assert.deepEqual(reader.messages(id).map(m => m.text), ['重新入群'])
    assert.deepEqual(page(), ['重新入群'])
    assert.equal(rooms.view(rooms.room(id)).lastText, '重新入群')
  })
}

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ChatMessage, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const password = 'private-history-test'
function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const device = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
    call(action, input, token) {
      // Conflicting client claims must never select the server's device attribution.
      if (['chat.archiveHistory', 'chat.send', 'chat.forward'].includes(action)) {
        input = { ...input, senderDeviceId: 'reader', deviceId: 'reader' }
      }
      return cloud.call(action, input, token)
    },
  })
  const writer = device('writer'), reader = device('reader')
  t.after(() => { writer.expire(); reader.expire(); db.close() })
  return { db, writer, reader }
}

test('P36 account archive uses the authenticated submitting device across receipts and retries', async t => {
  const { writer, reader } = fixture(t)
  const owner = await writer.register('归档用户', password)
  await reader.login(owner.username, password)
  await reader.unlockHistory(owner.recoveryKey!)
  const data = { senderDeviceId: 'reader' }
  const sent = await writer.savePrivate('snapshot', '知识清单', data)
  assert.equal(sent.senderDeviceId, 'writer')
  const { conversationId, clientId } = sent
  const receipt = await reader.call<ChatMessage>('chat.receipt', { conversationId, clientId })
  assert.equal(receipt.senderDeviceId, 'writer')
  assert.equal(JSON.stringify(receipt).includes('知识清单'), false)
  const replay = await reader.call<ChatMessage>('chat.archiveHistory', {
    conversationId, clientId, revision: receipt.revision, ciphertext: receipt.ciphertext,
  })
  assert.deepEqual(replay, receipt)
  assert.deepEqual(await reader.syncPrivate(), [sent])
  assert.equal((await reader.savePrivate(clientId, sent.text, data)).senderDeviceId, 'writer')
  await reader.savePrivate('next', '下一份')
  assert.deepEqual((await writer.syncPrivate()).map(m => m.senderDeviceId), ['writer', 'reader'])
})

test('P36 legacy private history decrypts without guessing an origin from the body or reader', async t => {
  const { db, writer, reader } = fixture(t)
  const owner = await writer.register('旧归档用户', password)
  const old = await writer.savePrivate('legacy', '旧资料', { senderDeviceId: 'writer' })
  const bucket = JSON.stringify(['chat.messages', old.conversationId])
  const row = db.get<ChatMessage>(bucket, String(old.seq))!
  delete row.senderDeviceId
  db.set(bucket, String(old.seq), row)
  await reader.login(owner.username, password)
  await reader.unlockHistory(owner.recoveryKey!)
  const [received] = await reader.syncPrivate()
  assert.equal(received.text, old.text)
  assert.deepEqual(received.data, old.data)
  assert.equal(Object.hasOwn(received, 'senderDeviceId'), false)
})

test('P36 group, direct, forwarded and personal AI history messages omit device identifiers', async t => {
  const { writer, reader } = fixture(t)
  await writer.register('主账号', password)
  const friend = await reader.register('好友', password)
  const request = await writer.call<{ id: string }>('chat.request', { username: friend.username })
  await reader.call('chat.respond', { requestId: request.id, accept: true })
  const source = await writer.savePrivate('source', '私有资料')
  for (const kind of ['group', 'direct']) {
    const room = await writer.call<ConversationView>('chat.create', { kind, title: '交流', memberIds: [friend.accountId] })
    const sent = await writer.send(room.id, '公开资料')
    assert.equal(Object.hasOwn(sent, 'senderDeviceId'), false)
    await writer.forward(room.id, '摘要', {
      sourceConversationId: source.conversationId, sourceMessageId: source.id, confirmDisclosure: true,
    })
    const messages = await reader.sync(room.id)
    assert.deepEqual(messages.map(m => m.mode), ['message', 'forward'])
    assert.ok(messages.every(m => !Object.hasOwn(m, 'senderDeviceId')))
  }
  const bot = await writer.call<{ id: string }>('chat.createAgent', { name: '助手' })
  const room = await writer.call<ConversationView>('chat.create', { kind: 'ai', agentIds: [bot.id] })
  await writer.refresh()
  writer.recordPrivateAnswer('offline', '问', '答', { conversationId: room.id, agentId: bot.id })
  await writer.refresh()
  const history = await writer.sync(room.id)
  assert.deepEqual(history.map(m => m.mode), ['history', 'history'])
  assert.ok(history.every(m => !Object.hasOwn(m, 'senderDeviceId')))
})

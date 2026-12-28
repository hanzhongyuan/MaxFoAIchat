import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { SyncClient, type PlainMessage } from '../src/app/sync/index.ts'
import type { ChatAgent, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { forward } from '../src/host/forward.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('P15 / P33 · 历史摘要只允许本人单聊中的纯文字提问', async t => {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const masterKey = randomBytes(32)
  const outbound: string[] = []
  const client = new SyncClient({
    deviceId: randomUUID(), masterKey, openStore: () => new SqliteStore(),
    async call(action, input, token) {
      if (action === 'chat.forward') outbound.push(action)
      return cloud.call(action, input, token)
    },
  })
  t.after(() => { client.expire(); db.close() })
  await client.register('归档核对', randomUUID())
  const rooms = new Rooms(client, await client.refresh(), masterKey)
  const bot = await client.call<ChatAgent>('chat.createAgent', { name: '小满', role: '编辑' })
  const personal = await rooms.create({ kind: 'ai', agentIds: [bot.id] })
  const group = await rooms.create({ kind: 'project', title: '活动简报', agentIds: [bot.id] })
  rooms.update(await client.refresh())
  client.recordPrivateAnswer(randomUUID(), '本次有几人到场？', '到场 9 人。', {
    conversationId: personal.id, agentId: bot.id,
  })
  rooms.update(await client.refresh())
  const [ask, reply] = await client.sync(personal.id)
  assert.equal(ask.mode, 'history')
  assert.equal(reply.replyTo, ask.id)
  assert.equal(reply.agentId, bot.id)
  const state = rooms.state
  const source = rooms.room(personal.id)

  // The archive endpoint disallows attachments. Vary only the typed history
  // page and room snapshot so malformed records reach the host's own checks.
  const cases: [string, Partial<PlainMessage>, Partial<ConversationView>?, Partial<ChatAgent>?][] = [
    ['attachmentIds 非空', { attachmentIds: [randomUUID()] }],
    ['data 为 false', { data: false }],
    ['data 为空对象', { data: {} }],
    ['附带回复指向', { replyTo: reply.id }],
    ['智能体回复', reply],
    ['智能体署名但没有回复指向', { agentId: bot.id }],
    ['转发副本', { mode: 'forward' }],
    ['群会话历史', {}, { kind: 'group' }],
    ['多人共用的会话', {}, { memberIds: [rooms.accountId, randomUUID()] }],
    ['无智能体的内部存档', {}, { agentIds: [] }],
    ['他人的智能体', {}, {}, { ownerId: randomUUID() }],
    ['管理席的存档', {}, {}, { manager: true }],
  ]
  for (const [title, fields, room, agent] of cases) {
    await t.test(title, async sub => {
      const row: PlainMessage = { ...ask, ...fields }
      rooms.state = { ...state,
        conversations: state.conversations.map(c => c.id === source.id ? { ...source, ...room } : c),
        agents: state.agents.map(a => a.id === bot.id ? { ...a, ...agent } : a),
      }
      sub.mock.method(client, 'page', () => ({ messages: [row], hasMore: false }))
      sub.mock.method(client, 'forward', async () => assert.fail('无效历史不应进入摘要发送流程'))
      await assert.rejects(forward(rooms, {
        conversationId: group.id, sourceConversationId: source.id, sourceMessageId: row.id, sourceSeq: row.seq,
        requestId: randomUUID(), summary: '已核对到场人数', confirmDisclosure: true,
      }), /本人以真人身份/)
      assert.deepEqual(outbound, [])
      assert.deepEqual(client.outbox(), [])
    })
  }
  assert.deepEqual(await client.sync(group.id), [])

  await t.test('用户为普通智能体填写岗位 manager 后仍可转发本人提问摘要', async () => {
    const editor = await client.call<ChatAgent>('chat.createAgent', { name: '小满', role: 'manager' })
    assert.equal(editor.role, 'manager')
    assert.equal(editor.manager, undefined)
    const chat = await rooms.create({ kind: 'ai', agentIds: [editor.id] })
    rooms.update(await client.refresh())
    client.recordPrivateAnswer(randomUUID(), '本次有几人到场？', '到场 9 人。', {
      conversationId: chat.id, agentId: editor.id,
    })
    rooms.update(await client.refresh())
    const [question] = await client.sync(chat.id)
    assert.equal(question.mode, 'history')
    const summary = '已核对到场人数'
    await forward(rooms, {
      conversationId: group.id, sourceConversationId: chat.id, sourceMessageId: question.id, sourceSeq: question.seq,
      requestId: randomUUID(), summary, confirmDisclosure: true,
    })
    assert.deepEqual(outbound, ['chat.forward'])
    assert.deepEqual((await client.sync(group.id)).map(m => [m.mode, m.text]), [['forward', summary]])
  })
})

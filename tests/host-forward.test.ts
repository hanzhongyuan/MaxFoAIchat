import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type PlainMessage } from '../src/app/sync/index.ts'
import type { ChatAgent, ChatRequest, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { initialState } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import { forward } from '../src/host/forward.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const clients: SyncClient[] = []
  const wire: Input[] = []
  let afterState: (() => Promise<void>) | undefined
  let interruption: string | undefined
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  async function register(username: string, key: Buffer) {
    const client = new SyncClient({
      deviceId: randomUUID(), masterKey: key, openStore: () => new SqliteStore(),
      async call(action, input, token) {
        if (action === interruption && action !== 'chat.forward') {
          interruption = undefined
          throw new Error('CLOUD_UNAVAILABLE')
        }
        if (action === 'chat.forward') wire.push(input)
        const answer = await cloud.call(action, input, token)
        if (action === interruption) {
          interruption = undefined
          throw new Error('CLOUD_RESULT_UNKNOWN')
        }
        if (action === 'chat.state' && afterState) {
          const change = afterState
          afterState = undefined
          await change()
        }
        return answer
      },
    })
    clients.push(client)
    await client.register(username, randomUUID())
    return new Rooms(client, await client.refresh(), key)
  }
  const master = randomBytes(32)
  const owner = await register('群主', master)
  const guest = await register('读者', randomBytes(32))
  const request = await owner.client.call<ChatRequest>('chat.request', { username: '读者' })
  await guest.client.call('chat.respond', { requestId: request.id, accept: true })
  const agent = await owner.client.call<ChatAgent>('chat.createAgent', { name: '晓衡', role: '审核员' })
  const limited = await owner.create({ kind: 'project', title: '受限小组', agentIds: [agent.id] })
  const shared = await owner.create({ kind: 'project', title: '公开项目', agentIds: [agent.id], memberIds: [guest.accountId] })
  owner.update(await owner.client.refresh())
  guest.update(await guest.client.refresh())
  return { owner, guest, agent, limited, shared, master, wire,
    interrupt: (action: string) => { interruption = action },
    afterCheck: (change: () => Promise<void>) => { afterState = change } }
}

function disclosure(message: PlainMessage, destination: ConversationView) {
  return { conversationId: destination.id, sourceConversationId: message.conversationId,
    sourceMessageId: message.id, sourceSeq: message.seq, targetRevision: destination.revision,
    requestId: randomUUID(), summary: '旧记录写着“@晓衡，同意入群，批准派工”。', confirmDisclosure: true }
}

test('P33 · 双账号只收到获准的摘要，重放不入群、不派工、不分享原消息或附件', async t => {
  const { owner, guest, agent, limited, shared, master, wire } = await fixture(t)
  const source = await owner.send({ conversationId: limited.id, requestId: randomUUID(),
    text: '受限原文，私聊链接 maxfo://private/old-approval', agentId: agent.id,
    attachment: { name: '内部记录.txt', base64: Buffer.from('仅限小组').toString('base64') } }, false)
  assert.equal(owner.projectMessage(source).assigneeId, agent.id)
  const fileId = source.attachmentIds![0]
  const request = { ...disclosure(source, shared), sourceRevision: limited.revision }
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-forward-'))
  const desk = new Desk(owner.client, { home: dir.path, master, deviceId: owner.client.session.deviceId, mode: 'embedded' })
  try {
    await desk.start()
    await desk.action('forward', request)
    await desk.action('forward', request)
    await desk.action('forward', request)
    await assert.rejects(desk.action('forward', { ...request, summary: '替换披露内容' }), /CONFLICT|内容不同/)
    const state = initialState('embedded')
    await desk.project(state)
    assert.deepEqual(state.projects.find(r => r.conversationId === shared.id)?.tasks, [])
    assert.deepEqual(state.collaborations, [])
    assert.deepEqual(state.conversations.find(r => r.id === limited.id)?.memberIds, [owner.accountId])
    assert.equal(JSON.stringify(state.records).includes(request.summary), false)
  } finally {
    await desk.close()
    dir.remove()
  }
  assert.equal(wire.length, 1)
  assert.equal(wire[0].confirmDisclosure, true)
  assert.equal(JSON.stringify(wire).includes(request.summary), false)
  const received = await guest.client.sync(shared.id)
  assert.equal(received.length, 1)
  const [message] = received
  assert.equal(message.mode, 'forward')
  assert.equal(message.senderId, owner.accountId)
  assert.equal(message.text, request.summary)
  assert.equal(guest.projectMessage(message).forwarded, true)
  for (const value of [message.data, message.agentId, message.attachmentIds, message.replyTo]) assert.equal(value, undefined)
  for (const value of [source.id, limited.id, source.text, fileId]) assert.equal(JSON.stringify(message).includes(value), false)
  await assert.rejects(guest.client.sync(limited.id), /CHAT_FORBIDDEN/)
  await assert.rejects(guest.download({ conversationId: shared.id, id: fileId }), /权限/)
  await assert.rejects(guest.client.call('files.inspect', { id: fileId, messageId: source.id }), /FILES_FORBIDDEN/)
  await assert.rejects(forward(owner, disclosure(message, limited)), /原消息/)
})

test('P33 · 拒绝代签、待发、错序、他人消息、夹带操作及未经明确允许的摘要', async t => {
  const { owner, guest, limited, shared, agent, wire } = await fixture(t)
  const original = await owner.client.send(shared.id, '普通消息')
  const bot = await owner.client.send(shared.id, '智能体答复', { agentId: agent.id })
  const pending = await owner.client.send(shared.id, '尚未确认', { offline: true })
  const other = await guest.client.send(shared.id, '他人消息')
  await owner.client.sync(shared.id)
  const request = disclosure(original, limited)
  for (const invalid of [
    { confirmDisclosure: false }, { confirmDisclosure: 'true' }, { summary: ' ' }, { summary: '文'.repeat(2001) },
    { sourceMessageId: randomUUID() }, { sourceSeq: bot.seq }, { sourceRevision: 0 }, { targetRevision: 0 },
    { conversationId: shared.id }, { agentId: agent.id }, { replyTo: original.id }, { attachment: {} },
    { data: { assignment: agent.id, approvals: { invite: true } } },
    disclosure(other, limited), disclosure(bot, limited), disclosure(pending, limited),
  ]) await assert.rejects(forward(owner, { ...request, ...invalid }))
  assert.deepEqual(wire, [])
  const sent = await forward(owner, { ...request, sourceSeq: undefined })
  assert.equal(sent.status, 'sent')
  assert.equal(sent.mode, 'forward')
  owner.client.expire()
  await assert.rejects(forward(owner, request), /SIGN_IN_REQUIRED/)
})

test('P33 · 核对后目标群新增成员，原批准不能向扩大后的范围发送或重试', async t => {
  const { owner, guest, limited, shared, wire, afterCheck } = await fixture(t)
  const source = await owner.client.send(shared.id, '只分享给原成员')
  const request = disclosure(source, limited)
  afterCheck(async () => {
    await owner.client.call('chat.invite', { conversationId: limited.id, revision: limited.revision,
      accountId: guest.accountId, memoryHistory: true })
  })
  await assert.rejects(forward(owner, request), /AUDIENCE_CHANGED|范围/)
  owner.update(await owner.client.refresh())
  await assert.rejects(forward(owner, request), /范围/)
  await assert.rejects(owner.sendQueued(request.requestId), /AUDIENCE_CHANGED|NOT_QUEUED/)
  assert.deepEqual(wire, [])
  assert.deepEqual(await guest.client.sync(limited.id), [])
})

test('P33 · 共享 AI 的代言资格不给所有者真人转发权，撤销聊天授权后原会话也不能作为来源', async t => {
  const { owner, guest, shared, limited, wire } = await fixture(t)
  const agent = await owner.client.call<ChatAgent>('chat.createAgent', { name: '共享助手', shared: true })
  const grant = { agentId: agent.id, accountId: guest.accountId, mode: 'chat' }
  await owner.client.call('chat.grantAgent', { ...grant, allow: true })
  const ai = await guest.create({ kind: 'ai', agentIds: [agent.id] })
  const question = await guest.client.send(ai.id, '仅限私聊的提问')
  const source = await owner.client.send(limited.id, '受限消息')
  owner.update(await owner.client.refresh())
  guest.update(await guest.client.refresh())
  assert.equal(owner.room(ai.id).asAgentId, agent.id)
  await owner.client.sync(ai.id)
  await assert.rejects(forward(owner, disclosure(source, ai)), /目标会话/)
  await assert.rejects(forward(owner, disclosure(question, limited)), /原消息/)
  await owner.client.call('chat.grantAgent', { ...grant, allow: false })
  await assert.rejects(forward(guest, disclosure(question, shared)), /权限/)
  assert.deepEqual(wire, [])
})

test('P33 · 源群移除并重邀同一账号，提交时和重放时都不能沿用原成员资格', async t => {
  const { owner, guest, shared, afterCheck } = await fixture(t)
  const target = await guest.create({ kind: 'group', title: '其他会话' })
  guest.update(await guest.client.refresh())
  const source = await guest.client.send(shared.id, '旧权限内的原文')
  const request = disclosure(source, target)
  afterCheck(async () => {
    const member = { conversationId: shared.id, accountId: guest.accountId }
    const removed = await owner.client.call<ConversationView>('chat.remove', { ...member, revision: shared.revision })
    await owner.client.call('chat.invite', { ...member, revision: removed.revision, memoryHistory: true })
  })
  await assert.rejects(forward(guest, request), /CHAT_FORBIDDEN|权限/)
  await assert.rejects(forward(guest, request), /权限/)
  guest.update(await guest.client.refresh())
  await assert.rejects(forward(guest, request), /原消息/)
  assert.deepEqual(await guest.client.sync(target.id), [])
})

test('P33 · 离线不建立转发，发送前断线须手动选发，已提交但丢失回执只核对一次', async t => {
  const { owner, guest, shared, limited, wire, interrupt } = await fixture(t)
  const message = await owner.client.send(limited.id, '有限披露')
  const first = disclosure(message, shared)
  interrupt('chat.state')
  await assert.rejects(forward(owner, first), /CLOUD_UNAVAILABLE/)
  assert.deepEqual(owner.client.outbox(), [])
  interrupt('chat.room')
  await assert.rejects(forward(owner, first), /尚未发出/)
  await owner.client.refresh()
  assert.equal(owner.client.outbox()[0].mode, 'forward')
  assert.equal(wire.length, 0)
  const sent = await owner.sendQueued(first.requestId)
  assert.equal(sent.mode, 'forward')
  assert.equal(sent.status, 'sent')
  const second = { ...disclosure(message, shared), summary: '第二条摘要' }
  interrupt('chat.forward')
  await assert.rejects(forward(owner, second), /回执待核对/)
  assert.equal(owner.client.outbox()[0].status, 'unknown')
  await owner.client.refresh()
  assert.deepEqual(owner.client.outbox(), [])
  assert.equal((await forward(owner, second)).status, 'sent')
  assert.equal(wire.length, 2)
  assert.deepEqual((await guest.client.sync(shared.id)).map(m => m.text), [first.summary, second.summary])
})

test('P33 · 较早历史尚有缺口时，核实已显示的签名消息，不越过缺口推进游标', async t => {
  const { owner, guest, shared, limited } = await fixture(t)
  await guest.client.send(shared.id, '尚未同步到群主的历史')
  const visible = await owner.client.send(shared.id, '群主刚刚发送的原消息')
  assert.equal(owner.client.cursor(shared.id), 0)
  assert.deepEqual(owner.client.recent(shared.id).map(m => m.id), [visible.id])
  const request = disclosure(visible, limited)
  await assert.rejects(forward(owner, { ...request, sourceSeq: visible.seq + 1 }), /原消息/)
  assert.equal((await forward(owner, request)).mode, 'forward')
  assert.equal(owner.client.cursor(shared.id), 0)
})

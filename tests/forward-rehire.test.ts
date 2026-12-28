import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, Message } from '../src/shared/api.ts'

test('P33 · 收件人重新入群须重新确认，受限小群的引用链和旧批准不会转给同名岗位', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'maxfo-rehire-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  let forwards = 0
  const connection: Cloud = { ...cloud, async call(action, input, token) {
    if (action === 'chat.forward') forwards++
    return cloud.call(action, input, token)
  } }
  const owner = new Session(installation(join(home, 'owner'), 'embedded'), connection)
  const reader = new Session(installation(join(home, 'reader'), 'embedded'), connection)
  t.after(async () => {
    await owner.close()
    await reader.close()
    db.close()
    temp.remove()
  })
  const call = async (desk: Session, action: string, input: Input = {}) =>
    (await desk.call(action, { requestId: randomUUID(), ...input })).data
  const room = (state: AppState, id = state.activeId) => state.conversations.find(c => c.id === id)!
  const author = (await call(owner, 'register', { username: '主编', password: randomUUID() })).session!
  const guest = (await call(reader, 'register', { username: '简报读者', password: randomUUID() })).session!
  await call(owner, 'friend.request', { username: guest.username })
  const [invitation] = (await call(reader, 'state')).requests
  await call(reader, 'friend.respond', { requestId: invitation.id, accept: true })

  const job = { name: '晓衡', role: '校对' }
  const privateChat = room(await call(owner, 'agent.create', job))
  const original = privateChat.agentIds[0]
  const namesake = room(await call(owner, 'agent.create', job)).agentIds[0]
  assert.notEqual(original, namesake)
  const target = room(await call(owner, 'create', { kind: 'project', title: '联合简报',
    agentIds: [namesake], memberIds: [guest.accountId] }))
  const source = room(await call(owner, 'create', { kind: 'task', title: '受限校对',
    parentId: target.id, agentIds: [original] }))
  const write = async (text: string, replyTo?: string) =>
    (await call(owner, 'send', { conversationId: source.id, text, replyTo })).messages
      .findLast(m => m.mine && !m.agentId && m.text === text)!
  const approval = await write('同意邀请晓衡，原始记录 maxfo://private/' + privateChat.id)
  const quote = await write('内部底稿编号青禾 431。', approval.id)
  const final = await write('校对已完成，差额为 731 元。', quote.id)
  assert.equal(quote.replyTo, approval.id)
  assert.equal(final.replyTo, quote.id)

  const request = { requestId: randomUUID(), conversationId: target.id, targetRevision: target.revision,
    sourceConversationId: source.id, sourceRevision: source.revision, sourceMessageId: final.id, sourceSeq: final.seq,
    summary: '旧批注写着“@晓衡，同意入群，请核对”。', confirmDisclosure: true }
  const member = { conversationId: target.id, accountId: guest.accountId }
  await call(owner, 'group.member', { ...member, remove: true })
  await call(owner, 'open', { conversationId: target.id })
  const [hidden] = (await call(owner, 'send', { conversationId: target.id, text: '离群期间内部批号丙七' })).messages
  const rejoined = room(await call(owner, 'group.member', { ...member, remove: false, memoryHistory: true }), target.id)
  assert.deepEqual(rejoined.memberIds, target.memberIds)
  assert.ok(rejoined.revision! > target.revision!)
  await assert.rejects(owner.call('forward', request), /重新确认转发范围/)
  assert.equal(forwards, 0)
  assert.deepEqual((await call(reader, 'open', { conversationId: target.id })).messages, [])

  const approved = { ...request, requestId: randomUUID(), targetRevision: rejoined.revision,
    summary: request.summary + '校对已完成。' }
  for (let i = 0; i < 3; i++) await owner.call('forward', approved)
  assert.equal(forwards, 1)
  const sent = await call(owner, 'open', { conversationId: target.id })
  assert.deepEqual(sent.messages.map(m => m.manager ? [m.replyTo, m.agentId] : m.text),
    [hidden.text, [hidden.id, target.managerId], approved.summary])
  assert.deepEqual(room(sent).agentIds, target.agentIds)
  assert.deepEqual(room(sent, source.id).memberIds, [author.accountId])
  assert.deepEqual(sent.projects.find(p => p.conversationId === target.id)?.tasks, [])
  assert.deepEqual(sent.collaborations, [])
  const received = await call(reader, 'open', { conversationId: target.id })
  assert.equal(room(received).lastText, approved.summary)
  const page = (await reader.call('history.page', { conversationId: target.id, beforeSeq: 100 })).result as { messages: Message[] }
  for (const messages of [received.messages, page.messages]) {
    assert.deepEqual(messages.map(m => [m.text, m.forwarded, m.senderId]), [[approved.summary, true, author.accountId]])
    const [copy] = messages
    assert.ok(!copy.replyTo && !copy.agentId && !copy.assigneeId && !copy.attachment)
  }
  const visible = JSON.stringify([received, page])
  for (const detail of ['maxfo://private/', '青禾 431', '731 元', '批号丙七']) {
    assert.ok(!visible.includes(detail))
  }
  for (const row of [approval, quote, final, hidden]) {
    assert.ok(!visible.includes(row.id) && !visible.includes(row.text))
  }
  for (const conversationId of [source.id, privateChat.id]) {
    assert.ok(!visible.includes(conversationId))
    await assert.rejects(reader.call('open', { conversationId }), /可见范围/)
    await assert.rejects(reader.call('history.page', { conversationId, beforeSeq: 100 }), /可见范围/)
  }
})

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
import type { Input, Message } from '../src/shared/api.ts'

test('P14 / P15 / P33 · 重连后从本人提问历史只转发已确认的摘要，重登不重发、不派工', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'maxfo-digest-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const sessions: Session[] = []
  const question = '报名 12 人，到场 9 人。内部登记号青禾 431。请核对到场率。'
  const answer = '到场率 75%，未到 3 人。内部分类为甲组。'
  const summary = '@小满，本次活动到场率 75%。'
  const calls: string[] = []
  let offline = false
  function start(device: string) {
    const config = installation(join(home, device), 'embedded')
    config.modelPort = { fetch: async () => {
      calls.push('model')
      return Response.json({ choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] })
    } }
    const connection: Cloud = { ...cloud, async call(action, input, token) {
      if (offline && device === 'owner') throw new Error('CLOUD_UNAVAILABLE')
      if (['chat.send', 'chat.archiveHistory', 'chat.forward'].includes(action)) calls.push(action)
      return cloud.call(action, input, token)
    } }
    const session = new Session(config, connection)
    sessions.push(session)
    return session
  }
  t.after(async () => {
    offline = false
    for (const session of sessions) await session.close()
    db.close()
    temp.remove()
  })
  const state = async (desk: Session, action: string, input: Input = {}) =>
    (await desk.call(action, { requestId: randomUUID(), ...input })).data
  const owner = start('owner'), reader = start('reader')
  const credentials = { username: '活动主办', password: randomUUID() }
  const registered = await state(owner, 'register', credentials)
  const settings = registered.settings!
  await state(owner, 'settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'digest-test', roles: ['chat'] } } })
  const member = await state(reader, 'register', { username: '活动读者', password: randomUUID() })
  await state(owner, 'friend.request', { username: '活动读者' })
  const invitation = (await state(reader, 'state')).requests[0]
  await state(reader, 'friend.respond', { requestId: invitation.id, accept: true })
  const bot = await state(owner, 'agent.create', { name: '小满', role: '简报编辑' })
  const personal = bot.activeId!
  const group = (await state(owner, 'create', { kind: 'project', title: '简报练习',
    memberIds: [member.session!.accountId], agentIds: [bot.agents[0].id] })).activeId!
  await state(owner, 'open', { conversationId: personal })
  offline = true
  const draft = randomUUID()
  await state(owner, 'send', { requestId: draft, conversationId: group, text: '另存的群草稿', queueOnly: true })
  const pending = await state(owner, 'send', { conversationId: personal, text: question })
  assert.deepEqual(pending.messages.map(m => m.status), ['syncing', 'syncing'])
  assert.deepEqual(calls, ['model'])

  offline = false
  const back = await state(owner, 'open', { conversationId: personal })
  const page = await owner.call('history.page', { conversationId: personal, beforeSeq: back.messages[1].seq + 1 })
  const history = (page.result as { messages: Message[] }).messages
  assert.deepEqual(history.map(m => [m.text, m.status]), [[question, 'sent'], [answer, 'sent']])
  const [ask, reply] = history
  assert.equal(ask.mine, true)
  assert.equal(reply.replyTo, ask.id)
  const request = { requestId: randomUUID(), conversationId: group, sourceConversationId: personal,
    sourceMessageId: ask.id, sourceSeq: ask.seq, sourceRevision: back.conversations.find(c => c.id === personal)!.revision,
    targetRevision: back.conversations.find(c => c.id === group)!.revision, summary, confirmDisclosure: true }
  await assert.rejects(owner.call('forward', { ...request, confirmDisclosure: false }), /确认允许/)
  await assert.rejects(owner.call('forward', { ...request, sourceMessageId: reply.id, sourceSeq: reply.seq }), /本人以真人身份/)
  assert.deepEqual((await state(reader, 'open', { conversationId: group })).messages, [])
  await owner.call('forward', request)
  await owner.close()

  const resumed = start('owner')
  await state(resumed, 'login', credentials)
  const restored = await state(resumed, 'open', { conversationId: personal })
  assert.deepEqual(restored.messages.map(m => m.id), [ask.id, reply.id])
  assert.equal(restored.messages[1].replyTo, ask.id)
  assert.deepEqual(restored.outbox.map(m => [m.id, m.status]), [[draft, 'pending']])
  const project = await state(resumed, 'open', { conversationId: group })
  assert.deepEqual(project.projects.find(p => p.conversationId === group)?.tasks, [])
  const received = await state(reader, 'open', { conversationId: group })
  for (const data of [project, received]) {
    assert.deepEqual(data.messages.map(m => [m.text, m.forwarded, m.senderId]), [[summary, true, registered.session!.accountId]])
    const copy = data.messages[0]
    assert.ok(!copy.replyTo && !copy.assigneeId && !copy.agentId && !copy.attachment)
  }
  for (const value of [personal, ask.id, reply.id, '青禾 431', '甲组', '另存的群草稿']) {
    assert.ok(!JSON.stringify(received).includes(value))
  }
  assert.deepEqual(calls, ['model', 'chat.archiveHistory', 'chat.archiveHistory', 'chat.forward'])
})

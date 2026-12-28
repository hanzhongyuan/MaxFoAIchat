import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

async function call(session: Session, action: string, input: Input = {}) {
  return (await session.call(action, { requestId: randomUUID(), ...input })).data
}

async function until(session: Session, ready: (data: AppState) => boolean) {
  const until = Date.now() + 10_000
  do {
    const state = await call(session, 'state')
    if (ready(state)) return state
    await delay(30)
  } while (Date.now() < until)
  assert.fail('未等到原始会话回执')
}

// Pause an actual outbound envelope. Capture only routing identifiers,
// never the plaintext, encrypted payload or credentials.
async function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'outbox-system-'))
  const root = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(root, 'objects') } })
  const release = Promise.withResolvers<void>()
  const intercept = { actor: '', hold: false, reject: false, lose: '', offline: false, forward: '' }
  const sends: { id: string, room: string, actor?: string, replyTo?: string }[] = []
  const network: Cloud = {
    ...cloud,
    async call(action, input, token) {
      if (intercept.offline && action.startsWith('chat.')) throw new Error('CLOUD_UNAVAILABLE')
      if (action === 'chat.forward' && intercept.forward && input.clientId === intercept.forward) {
        intercept.forward = ''
        throw new Error('CHAT_REVISION_STALE')
      }
      if (action === 'chat.send') {
        sends.push({ id: String(input.clientId), room: String(input.conversationId),
          actor: input.agentId as string | undefined, replyTo: input.replyTo as string | undefined })
        if (intercept.actor && input.agentId === intercept.actor) {
          if (intercept.hold) await release.promise
          if (intercept.reject) throw new Error('CHAT_REVISION_STALE')
        }
      }
      const result = await cloud.call(action, input, token)
      if (action === 'chat.send' && intercept.lose && input.clientId === intercept.lose) {
        intercept.offline = true
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return result
    },
  }
  const owner = new Session(installation(join(root, 'owner'), 'embedded'), network)
  const other = new Session(installation(join(root, 'other'), 'embedded'), cloud)
  t.after(async () => {
    release.resolve()
    intercept.offline = false
    await Promise.all([owner.close(), other.close()])
    db.close()
    temp.remove()
  })
  await call(owner, 'register', { username: '群主', password: randomUUID() })
  const created = await call(owner, 'agent.create', { name: '校对', role: '复核', shared: true })
  const agentId = created.agents[0].id
  const personal = created.activeId!
  const project = (await call(owner, 'create', { title: '月报', kind: 'project', agentIds: [agentId] })).activeId!
  return { owner, other, project, personal, agentId, sends, intercept, release }
}

test('P14 · 选发指派时自动进度在途，待发箱只列本人保留的原稿', async t => {
  const f = await fixture(t)
  const conversationId = f.project, text = '核对本期数据'
  const work = randomUUID(), kept = randomUUID()
  const ask = { conversationId, text, agentId: f.agentId, requestId: work, queueOnly: true }
  const systemText = '「核对本期数据」v1 候选稿已生成，请在任务中预览验收。'
  await call(f.owner, 'send', { conversationId, text: systemText, queueOnly: true, requestId: kept })
  await call(f.owner, 'send', ask)
  f.intercept.actor = f.agentId
  f.intercept.hold = true
  const response = await call(f.owner, 'outbox.send', { id: work })
  const during = await until(f.owner, () => f.sends.some(row => row.actor === f.agentId))
  const status = f.sends.find(row => row.actor === f.agentId)!
  assert.equal(status.room, conversationId)
  const original = during.messages.find(m => m.mine && m.text === text)!
  assert.deepEqual(during.projects[0].tasks.map(task => [task.sourceMessageId, task.assigneeId, task.status]),
    [[original.id, f.agentId, 'submitted']])
  f.release.resolve()
  const settled = await until(f.owner, s => s.messages.some(m => m.agentId === f.agentId && m.text === systemText))
  assert.equal(f.sends.filter(row => row.id === status.id).length, 1)
  assert.equal(settled.messages.filter(m => m.agentId === f.agentId && m.text === systemText).length, 1)
  for (const state of [response, during, settled]) {
    assert.deepEqual(state.outbox.map(m => [m.id, m.text, m.status]), [[kept, systemText, 'pending']])
  }
  assert.deepEqual((await call(f.owner, 'outbox.delete', { id: kept })).outbox, [])
})

test('P14 · 智能体回复只归属本人原问题，用户引用该回复发送的附件仍可从待发箱删除', async t => {
  const f = await fixture(t)
  const conversationId = f.personal
  await call(f.owner, 'open', { conversationId })
  f.intercept.actor = f.agentId
  f.intercept.hold = true
  await call(f.owner, 'send', { conversationId, text: '统计字数：四个汉字' })
  const during = await until(f.owner, () => f.sends.some(m => m.actor === f.agentId && m.replyTo))
  const question = during.messages.find(m => m.mine && m.status === 'sent')!
  const response = f.sends.find(m => m.actor === f.agentId)!
  assert.equal(response.replyTo, question.id)
  assert.equal(response.room, conversationId)
  f.release.resolve()
  const done = await until(f.owner, s => s.messages.some(m => m.status === 'sent' && m.replyTo === question.id))
  const reply = done.messages.find(m => m.replyTo === question.id)!
  assert.equal(reply.agentId, f.agentId)
  assert.equal(reply.mine, false)
  assert.match(reply.text, /4 个字符/)
  const id = randomUUID()
  const draft = await call(f.owner, 'send', { conversationId, text: reply.text, requestId: id,
    replyTo: reply.id, attachment: { name: '说明.txt', base64: Buffer.from('复核').toString('base64') }, queueOnly: true })
  assert.deepEqual(draft.outbox.map(m => [m.id, m.text, m.attachment?.name]), [[id, reply.text, '说明.txt']])
  assert.deepEqual((await call(f.owner, 'outbox.delete', { id })).outbox, [])
  assert.deepEqual(during.outbox, [])
  assert.equal(f.sends.filter(m => m.id === response.id).length, 1)
  assert.ok(!f.sends.some(m => m.id === id))
})

test('P14 · 用户原消息丢失回执时仍可见核对中，禁止删除，重连不重发', async t => {
  const f = await fixture(t)
  const id = randomUUID(), conversationId = f.project
  f.intercept.lose = id
  const first = await call(f.owner, 'send', { conversationId, text: '仅发送文字', requestId: id })
  assert.deepEqual(first.outbox.map(m => [m.id, m.status]), [[id, 'checking']])
  await assert.rejects(call(f.owner, 'outbox.delete', { id }), /回执|核对中/)
  f.intercept.offline = false
  const confirmed = await call(f.owner, 'open', { conversationId })
  assert.deepEqual(confirmed.outbox, [])
  assert.equal(confirmed.messages.filter(m => m.mine && m.text === '仅发送文字').length, 1)
  assert.equal(f.sends.filter(m => m.id === id).length, 1)
})

for (const operation of ['outbox.send', 'outbox.delete','outbox.edit']) {
  test('P14 · 自动通知遭明确拒收后，用户不能对其执行 ' + operation, async t => {
    const f = await fixture(t)
    f.intercept.actor = f.agentId
    f.intercept.reject = true
    const conversationId = f.project
    await call(f.owner, 'send', { conversationId, text: '核对本期数据', agentId: f.agentId })
    const state = await until(f.owner, s => s.projects[0].events.some(e => e.text.includes('进度消息未确认送达')))
    const post = f.sends.find(m => m.actor === f.agentId)!
    assert.equal(post.room, conversationId)
    assert.equal(state.projects[0].tasks[0].status, 'submitted')
    f.intercept.reject = false
    await assert.rejects(call(f.owner, operation, { id: post.id, ...(operation==='outbox.edit'&&{text:'修改通知'}) }))
    assert.deepEqual(state.outbox, [])
    const after = await call(f.owner, 'open', { conversationId })
    assert.deepEqual(after.outbox, [])
    assert.equal(f.sends.filter(m => m.id === post.id).length, 1)
    assert.equal(after.messages.filter(m => m.agentId === f.agentId).length, 0)
    assert.equal(after.projects[0].tasks[0].status, 'submitted')
  })
}

test('P14 · 本人主动以智能体身份发言仍可排队、删除和选择发送', async t => {
  const f = await fixture(t)
  const peer = await call(f.other, 'register', { username: '复核人', password: randomUUID() })
  const invitation = await call(f.owner, 'friend.request', { username: peer.session!.username })
  const request = (await call(f.other, 'state')).requests.find(r => r.from.accountId === invitation.session!.accountId)!
  await call(f.other, 'friend.respond', { requestId: request.id, accept: true })
  const created = await call(f.other, 'agent.create', { name: '审稿', role: '审阅', shared: true })
  const remoteId = created.agents.find(a => a.ownerId === peer.session!.accountId)!.id
  await call(f.owner, 'agent.link', { fromAgentId: f.agentId, toAgentId: remoteId })
  const link = (await call(f.other, 'state')).links.find(l => l.fromAgentId === f.agentId && l.toAgentId === remoteId)!
  await call(f.other, 'agent.respond', { id: link.id, accept: true })
  const room = await call(f.owner, 'create', { kind: 'agent', agentIds: [f.agentId, remoteId] })
  const conversationId = room.activeId!, text = '请核对术语表。'
  const sendId = randomUUID(), deleteId = randomUUID()
  await call(f.owner, 'send', { conversationId, text, requestId: sendId, queueOnly: true })
  const queued = await call(f.owner, 'send', { conversationId, text, requestId: deleteId, queueOnly: true })
  assert.deepEqual(queued.outbox.map(m => m.id).sort(), [sendId, deleteId].sort())
  assert.ok(queued.outbox.every(m => m.status === 'pending' && !m.assigneeId))
  const kept = await call(f.owner, 'outbox.delete', { id: deleteId })
  assert.deepEqual(kept.outbox.map(m => m.id), [sendId])
  const sent = await call(f.owner, 'outbox.send', { id: sendId })
  assert.deepEqual(sent.outbox, [])
  assert.deepEqual(sent.messages.filter(m => m.text === text).map(m => m.agentId), [f.agentId])
  assert.deepEqual(f.sends.filter(m => m.id === sendId || m.id === deleteId).map(m => m.id), [sendId])
})

test('P14 · 本人确认披露的转发摘要可从待发箱重试，不产生派工', async t => {
  const f = await fixture(t)
  const source = await call(f.owner, 'send', { conversationId: f.project, text: '本人项目消息' })
  const original = source.messages.find(m => m.mine && m.text === '本人项目消息')!
  const target = await call(f.owner, 'create', { kind: 'project', title: '校对', agentIds: [f.agentId] })
  const conversationId = target.activeId!, id = randomUUID()
  f.intercept.forward = id
  await assert.rejects(call(f.owner, 'forward', { conversationId, requestId: id, sourceConversationId: f.project,
    sourceMessageId: original.id, sourceSeq: original.seq, summary: '核对用摘要', confirmDisclosure: true }))
  const queued = await call(f.owner, 'state')
  assert.deepEqual(queued.outbox.map(m => [m.id, m.status, m.forwarded]), [[id, 'pending', true]])
  await assert.rejects(call(f.owner, 'outbox.edit', { id, text:'未经确认的另一份摘要' }), /重新确认披露/)
  const sent = await call(f.owner, 'outbox.send', { id })
  assert.deepEqual(sent.outbox, [])
  assert.equal(sent.messages.filter(m => m.mine && m.forwarded && m.text === '核对用摘要').length, 1)
  assert.deepEqual(sent.projects.find(p => p.conversationId === conversationId)!.tasks, [])
})

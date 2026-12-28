import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const polling = { timeout: 10_000, interval: 25 }

async function fixture(t: TestContext, project = false) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'fast-agent-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const traffic: string[] = []
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const hold = (key: string) => {
    const gate = Promise.withResolvers<void>()
    gates.set(key, gate)
    return gate.resolve
  }
  let online=true
  let changed: () => void
  const held: string[] = []
  const network: CloudClient = {
    ...cloud,
    watch(_token, notify) { changed=notify; return () => {} },
    async call(action, input, token) {
      if (!online) throw new Error('CLOUD_UNAVAILABLE')
      const key = action === 'chat.send' ? String(input.clientId) : action
      if (action === 'chat.send' || ['files.begin', 'files.put', 'files.complete'].includes(action)) traffic.push(key)
      const gate = gates.get(key)
      if (gate) { held.push(key); await gate.promise }
      return cloud.call(action, input, token)
    },
  }
  const config = installation(home, 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  const turns: { prompt: string, answer: (value: string) => void }[] = []
  config.modelPort = { fetch: async (_, init) => {
    const { model, messages } = JSON.parse(String(init?.body))
    const gate = Promise.withResolvers<string>()
    turns.push({ prompt: JSON.stringify(messages), answer: gate.resolve })
    const content = await gate.promise
    return Response.json({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  } }
  const session = new Session(config, network)
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve()
    for (const turn of turns) turn.answer('结束')
    await session.close()
    db.close()
    dir.remove()
  })
  const call = async (action: string, input: Input = {}) => (await session.call(action, input)).data
  await call('register', { username: '本机发送', password: randomUUID() })
  await call('model.configure', { apiKey: randomUUID(),
    model: { provider: 'api', endpoint: 'https://chat.invalid/v1', model: 'daily', effort: 'low', roles: ['chat'] } })
  const agent = await call('agent.create', { requestId: randomUUID(), name: '小满', role: '助手' })
  const agentId = agent.agents[0].id
  const state = project ? await call('create', {
    kind: 'project', title: '编辑部', agentIds: [agentId], requestId: randomUUID(),
  }) : agent
  const room = state.conversations.find(r => r.id === state.activeId)!
  const target = { conversationId: room.id, viewKey: room.viewKey, revision: room.revision }
  const submit = async (text: string, extra: Input = {}) => {
    const requestId = randomUUID()
    const priorTurns = turns.length
    const release = hold(requestId)
    const send = () => call('send', { ...target, background: true, text, requestId, ...extra })
    const local = await Promise.race([send(), turn()])
    assert.ok(local, '本机接收不能等待云端或模型')
    const bubble = local.messages.find(m => m.clientId === requestId)
    assert.equal(bubble?.status, 'sending')
    assert.equal(bubble.text, text)
    const confirm = async () => {
      await t.waitFor(() => assert.ok(traffic.includes(requestId)), polling)
      const replay = await send()
      assert.deepEqual(replay.messages.filter(m => m.clientId === requestId).map(m => m.status), ['sending'])
      assert.equal(turns.length, priorTurns, '原消息尚未送达就调用了模型')
      if (project) assert.deepEqual(replay.projects[0].tasks, local.projects[0].tasks)
      release()
      const confirmed = await call('send.wait', { ids: [requestId] })
      const post = confirmed.messages.find(m => m.clientId === requestId)
      assert.equal(post?.status, 'sent')
      return post
    }
    return { bubble, local, confirm, replay: send, requestId }
  }
  const until = (ready: (data: AppState) => unknown) => t.waitFor(async () => {
    const data = await call('state')
    assert.ok(ready(data))
    return data
  }, polling)
  const connect = (value: boolean) => {
    online = value
    changed()
    return call('state')
  }
  return { agentId, target, call, submit, hold, held, turns, traffic, until, connect }
}

test('项目群管理员还在核对调度资格时，第一条已经确认，下一条能继续送达', async t => {
  const { submit, hold, held, traffic } = await fixture(t, true)
  const resume = hold('control.check')
  const first = await submit('@管理员 请帮我整理日报')
  const received = first.confirm()
  await t.waitFor(() => assert.ok(held.includes('control.check')), polling)
  assert.equal((await Promise.race([received, turn()]))?.text, first.bubble.text)
  const second = await submit('补充一句，周三交付。')
  assert.equal((await second.confirm()).text, second.bubble.text)
  assert.deepEqual(traffic, [first.requestId, second.requestId])
  resume()
})

test('离线个人对话先显示提问，回答期间可写下一条，重连只同步已完成的历史', async t => {
  const { target, call, turns, traffic, connect } = await fixture(t)
  const offline = await connect(false)
  assert.equal(offline.online, false)
  assert.equal(offline.canAskOffline, true)
  const requestId = randomUUID()
  const text = '离线看看这段话'
  const input = { ...target, background: true, privateOnly: true, text, requestId }
  const first = await Promise.race([call('send', input), turn()])
  assert.equal(first?.messages.find(m => m.clientId === requestId)?.status, 'sending')
  await t.waitFor(() => assert.equal(turns.length, 1), polling)
  const draft = '保留这一行'
  await call('draft', { ...target, localOnly: true, text: draft })
  await call('send', input)
  turns[0].answer('已看过。')
  const answered = await call('send.wait', { ids: [requestId] })
  assert.deepEqual(answered.messages.map(m => [m.text,m.status]), [[text,'syncing'],['已看过。','syncing']])
  assert.equal(answered.messages[0].id,requestId)
  assert.ok(answered.messages.every(m => m.clientId===undefined), '离线历史不公开发送编号')
  assert.equal(answered.conversations.find(r=>r.id===target.conversationId)?.draft,draft)
  await call('send', input)
  const synced = await connect(true)
  assert.deepEqual(synced.messages.map(m => [m.text,m.status]), [[text,'sent'],['已看过。','sent']])
  assert.deepEqual(synced.outbox, [])
  assert.ok(synced.messages.every(m => m.clientId===undefined), '补同步的历史不充当普通消息回执')
  await call('send', input)
  assert.equal(turns.length, 1)
  assert.deepEqual(traffic, [])
})

test('AI 私聊附件立即显示，上传完成后才发消息，模型答复期间仍能输入且同号只答一次', async t => {
  const { agentId, target, call, submit, hold, traffic, turns, until } = await fixture(t)
  const uploaded = hold('files.complete')
  const attachment = { name: '清单.txt', base64: Buffer.from('物料数量 316').toString('base64') }
  const message = await submit('清单里写的数量是多少？', { attachment })
  assert.equal(message.bubble.attachment?.name, attachment.name)
  await t.waitFor(() => assert.ok(traffic.includes('files.complete')), polling)
  assert.deepEqual(traffic, ['files.begin', 'files.put', 'files.complete'])
  assert.equal(turns.length, 0)
  uploaded()
  const receipt = await message.confirm()
  assert.deepEqual(receipt.attachment, message.bubble.attachment)
  await until(() => turns.length === 1)
  assert.match(turns[0].prompt, /物料数量 316/)
  const text = '下一条还在输入'
  const draft = await Promise.race([call('draft', { ...target, localOnly: true, text }), turn()])
  assert.equal(draft?.conversations.find(r => r.id === target.conversationId)?.draft, text)
  await message.replay()
  turns[0].answer('共 316 件。')
  await until(s => s.messages.some(m => m.replyTo === receipt.id && m.status === 'sent'))
  const done = await message.replay()
  assert.deepEqual(done.messages.map(m => [m.agentId, m.replyTo]), [[undefined, undefined], [agentId, receipt.id]])
  assert.equal(done.conversations.find(r => r.id === target.conversationId)?.draft, text)
  assert.equal(traffic.filter(id => id === message.requestId).length, 1)
  assert.deepEqual(traffic.filter(id => id.startsWith('files.')), ['files.begin', 'files.put', 'files.complete'])
  assert.equal(turns.length, 1)
})

test('项目群快发按回执派工一次，引用追问只续办原任务，不触发管理员', async t => {
  const { agentId, submit, traffic, turns, until } = await fixture(t, true)
  const assignment = await submit('整理本月地区简报', { agentId })
  assert.deepEqual(assignment.local.projects[0].tasks, [])
  assert.equal(assignment.bubble.assigneeId, agentId)
  const source = await assignment.confirm()
  await until(() => turns.length === 1)
  turns[0].answer('[[NEEDS_INPUT]]\n请指定城市。')
  const asked = await until(s => s.projects[0].tasks[0]?.questionMessageId)
  const [task] = asked.projects[0].tasks
  assert.equal(task.sourceMessageId, source.id)
  assert.equal(task.assigneeId, agentId)
  const answer = await submit('佛山', { replyTo: task.questionMessageId, questionTaskId: task.id })
  assert.equal(answer.bubble.replyTo, task.questionMessageId)
  assert.equal(answer.local.projects[0].tasks[0].status, 'awaitingReply')
  const reply = await answer.confirm()
  await until(() => turns.length === 2)
  assert.match(turns[1].prompt, /佛山/)
  turns[1].answer('[[RESULT]]\n佛山本月简报。')
  await until(s => s.projects[0].tasks[0].status === 'submitted' && s.messages.some(m => m.replyTo === reply.id))
  await assignment.replay()
  const done = await answer.replay()
  assert.deepEqual(done.projects[0].tasks.map(row => [row.id, row.version]), [[task.id, 'v1']])
  assert.deepEqual(done.messages.filter(m => !m.mine).map(m => [m.agentId, m.replyTo]),
    [[agentId, source.id], [agentId, reply.id]])
  for (const item of [assignment, answer]) assert.equal(traffic.filter(id => id === item.requestId).length, 1)
  assert.equal(turns.length, 2)
})

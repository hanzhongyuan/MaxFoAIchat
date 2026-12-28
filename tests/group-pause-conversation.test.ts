import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const instruction = '小程，请停下第三章翻译，青鹭合同金额仍待核实。先别转达。'
const privateReply = '请在私聊的任务列表里确认暂停。'

test('P08 · 群主私聊停工，原群只问影响并由管理员说明，获准后仅转达一次', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-p08-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const config = installation(join(home, 'owner'), 'embedded')
  const chapter2 = Promise.withResolvers<void>()
  const chapter3 = Promise.withResolvers<void>()
  const quarterly = Promise.withResolvers<void>()
  const runs: string[] = []
  let stops = 0
  // Only the model is scripted. Hold all three translations during the pause.
  config.modelPort = { fetch: async (_, init) => {
    const { messages } = JSON.parse(String(init?.body))
    const prompt = messages.at(-1).content as string
    let content = privateReply
    if (!prompt.includes(instruction)) {
      runs.push(JSON.stringify(messages))
      if (prompt.includes('季报')) {
        await quarterly.promise
        content = '季报译文'
      } else if (prompt.includes('第三章翻译')) {
        init!.signal!.addEventListener('abort', () => { stops++; chapter3.resolve() }, { once: true })
        await chapter3.promise
        content = '停工后迟到的译文'
      } else if (prompt.includes('第二章翻译')) {
        await chapter2.promise
        content = '第二章译文'
      } else assert.fail('合稿未收到第三章，不应启动')
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  } }
  const owner = new Session(config, cloud)
  const reader = new Session(installation(join(home, 'reader'), 'embedded'), cloud)
  t.after(async () => {
    chapter2.resolve()
    chapter3.resolve()
    quarterly.resolve()
    await owner.close()
    await reader.close()
    db.close()
    temp.remove()
  })
  const call = async (action: string, input: Input = {}) =>
    (await owner.call(action, { requestId: randomUUID(), ...input })).data
  async function until(ready: (state: AppState) => boolean, message: string) {
    const end = performance.now() + 12_000
    do {
      const state = await call('state')
      if (ready(state)) return state
      await delay(25)
    } while (performance.now() < end)
    assert.fail(message)
  }
  const registered = await call('register', { username: '主编', password: randomUUID() })
  const settings = registered.settings!
  await call('settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'p08', roles: ['chat'] } } })
  const member = (await reader.call('register', { username: '校对', password: randomUUID() })).data.session!
  await call('friend.request', { username: member.username })
  const request = (await reader.call('state', {})).data.requests[0]
  await reader.call('friend.respond', { requestId: request.id, accept: true })
  const agent = await call('agent.create', { name: '小程', role: '翻译' })
  const privateConversationId = agent.activeId!
  const agentId = agent.agents[0].id
  const group = async (title: string) => (await call('create', {
    title, kind: 'project', memberIds: [member.accountId], agentIds: [agentId],
  })).activeId!
  const other = await group('季报')
  const conversationId = await group('年报')
  const project = (state: AppState, id = conversationId) => state.projects.find(p => p.conversationId === id)!
  const task = (state: AppState, key: string, id = conversationId) => project(state, id).tasks.find(t => t.id === key)!
  const opened = async (id = conversationId) => (await reader.call('open', { conversationId: id })).data
  const translation = { id: 'third', title: '第三章翻译', assigneeId: agentId }
  await call('project.plan', { conversationId: other, steps: [translation] })
  const plan = await call('project.plan', { conversationId, steps: [
    translation,
    { id: 'second', title: '第二章翻译', assigneeId: agentId },
    { id: 'merge', title: '合稿', assigneeId: agentId, dependsOn: ['third'] },
  ] })
  const managerId = plan.conversations.find(c => c.id === conversationId)!.managerId
  assert.ok(managerId)
  await until(() => runs.length === 3, '两个群的翻译应已同时开始')
  const initial = (await opened()).messages.length
  await call('open', { conversationId: privateConversationId })
  await call('send', { conversationId: privateConversationId, text: instruction })
  const chat = await until(s => s.messages.some(m => m.agentId === agentId && m.text === privateReply), '私聊未回复')
  assert.deepEqual(chat.messages.map(m => m.text), [instruction, privateReply])
  function checkPublic(value: unknown) {
    const visible = JSON.stringify(value)
    assert.doesNotMatch(visible, /青鹭合同|先别转达|私聊的任务列表|停工后迟到的译文/)
    for (const id of [privateConversationId, ...chat.messages.map(m => m.id)]) {
      assert.ok(!visible.includes(id), '群内不应带有私聊会话或原消息引用')
    }
  }
  assert.equal(task(chat, 'third').status, 'running')
  assert.equal((await opened()).messages.length, initial)

  const choice = { conversationId, taskId: 'third', privateConversationId, agentId }
  const stop = { ...choice, requestId: randomUUID() }
  const paused = await call('project.pausePrivate', stop)
  const pauseId = task(paused, 'third').pauseId
  assert.ok(pauseId)
  assert.equal(task(paused, 'third').reason, '本人工作已暂停，等待转达确认')
  assert.equal(task(paused, 'third', other).status, 'running')
  assert.equal(task(paused, 'merge').status, 'waiting')
  await call('project.pausePrivate', stop)
  const replay = await call('project.pausePrivate', choice)
  assert.equal(task(replay, 'third').pauseId, pauseId)
  assert.equal(stops, 1)
  const question = '@管理员 我暂停「第三章翻译」会影响哪些工作？是否需要群主确认？'
  const impact = '有 1 项工作直接依赖此结果，需等待。独立步骤照常进行，调整交期或分工需群主确认。'
  const before = await opened()
  assert.deepEqual(before.messages.slice(initial).map(m => [m.agentId, m.text]), [
    [agentId, question], [managerId, impact],
  ])
  checkPublic(before)
  quarterly.resolve()
  const independent = await until(s => task(s, 'third', other).status === 'submitted', '另一群的同名同编号任务应继续执行')
  assert.equal(task(independent, 'third', other).text, '季报译文')

  // The reminder on the still-running second chapter proves review actually ran.
  now += 180_001
  await call('open', { conversationId })
  const reviewed = await until(s => s.messages.some(m => m.agentId === managerId &&
    m.text.includes('「第二章翻译」请说明当前进度')), '管理员没有催问仍在运行的第二章')
  assert.equal(task(reviewed, 'third').reassignment, undefined)
  assert.equal(task(reviewed, 'second').status, 'running')
  chapter2.resolve()
  const submitted = await until(s => task(s, 'second').status === 'submitted', '第二章应可继续提交')
  assert.equal(task(submitted, 'second').text, '第二章译文')
  assert.doesNotMatch(JSON.stringify((await opened()).messages), /同意转达|「第三章翻译」请说明当前进度/)

  const original = await call('open', { conversationId: privateConversationId })
  assert.deepEqual(original.messages.map(m => m.text), [instruction, privateReply])
  await call('project.relayPause', choice)
  const done = await call('project.relayPause', choice)
  assert.equal(project(done).status, 'active')
  assert.equal(project(done).control?.paused, false)
  assert.equal(project(done).tasks.length, 3)
  assert.equal(project(done).events.filter(event => event.text.includes('@管理员')).length, 1)
  const third = task(done, 'third')
  assert.equal(third.status, 'paused')
  assert.equal(third.pauseId, pauseId)
  assert.equal(third.assigneeId, agentId)
  assert.equal(third.text, undefined)
  assert.equal(task(done, 'merge').status, 'waiting')
  assert.deepEqual(task(done, 'merge').dependsOn, ['third'])
  assert.ok(task(done, 'merge').blockers?.includes('等待前置成果'))
  assert.equal(stops, 1)
  assert.equal(runs.length, 3)
  const after = await opened()
  assert.deepEqual(after.messages.filter(m => /暂停|直接依赖/.test(m.text)).map(m => [m.agentId, m.text]), [
    [agentId, question], [managerId, impact], [agentId, '经群主同意转达，暂停「第三章翻译」。'],
  ])
  const quarterlyView = await opened(other)
  checkPublic([after, quarterlyView, project(done), project(done, other), runs])
  assert.doesNotMatch(JSON.stringify(quarterlyView.messages), /暂停|直接依赖/)
})

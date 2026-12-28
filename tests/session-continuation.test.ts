import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, ModelSettings } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE

interface Call {
  model: string
  reasoning_effort?: string
  messages: { role: string, content: string }[]
}

function reply(content: string, finish_reason: 'stop' | 'length' = 'stop') {
  return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason }] })
}

function disconnect(content: string) {
  const event = JSON.stringify({ choices: [{ delta: { content } }] })
  return new Response('data: ' + event + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

// Keep the real account, project scheduler, Session and model adapter. Only the local service is scripted.
async function fixture(t: TestContext, ...responses: (Response | Promise<Response>)[]) {
  const root = join(process.cwd(), '.cache')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'session-continue-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const calls: Call[] = []
  const ids: (string | null)[] = []
  const signals: (AbortSignal | null | undefined)[] = []
  config.modelPort = { fetch: async (_, init) => {
    const index = calls.length
    calls.push(JSON.parse(String(init?.body)))
    ids.push(new Headers(init?.headers).get('x-client-request-id'))
    signals.push(init?.signal)
    return responses[index] ?? Response.json({ error: 'unexpected request' }, { status: 400 })
  } }
  const session = new Session(config, createCloud(db))
  t.after(async () => {
    await session.close()
    db.close()
    dir.remove()
    assert.equal(calls.length, responses.length, '模型请求次数与预期不符')
    assert.ok(ids.every(Boolean))
    assert.equal(new Set(ids).size, calls.length)
  })
  const registered = await session.call('register', { username: 'reporter', password: randomUUID() })
  const model: ModelSettings = {
    provider: 'local', endpoint: 'http://127.0.0.1:1/v1', model: 'base', effort: 'medium', roles: ['chat'],
    overrides: { chat: { model: 'writer', effort: 'low' } },
  }
  const configure = (next: ModelSettings) => session.call('settings.save', {
    settings: { ...registered.data.settings, model: next },
  })
  await configure(model)
  const agent = await session.call('agent.create', { name: '小乔', role: '编辑', requestId: randomUUID() })
  const agentId = agent.data.agents[0].id
  const project = await session.call('create', {
    kind: 'project', title: '月报', agentIds: [agentId], requestId: randomUUID(),
  })
  const conversationId = project.data.activeId!
  const send = (text: string) => session.call('send', { conversationId, agentId, requestId: randomUUID(), text })
  async function until(ready: (state: AppState) => boolean) {
    const deadline = Date.now() + 10_000
    let state: AppState
    do {
      state = (await session.call('state', {})).data
      if (ready(state)) return state
      await delay(25)
    } while (Date.now() < deadline)
    assert.fail(JSON.stringify({ calls: calls.length, notice: state.notice, tasks: state.projects[0].tasks }))
  }
  async function result(title: string) {
    const state = await until(s => s.projects[0].tasks.some(task =>
      task.title === title && ['failed', 'submitted'].includes(task.status)))
    return { state, task: state.projects[0].tasks.find(task => task.title === title)! }
  }
  return { session, conversationId, calls, signals, send, until, result, model, configure }
}

test('项目续写 · 重复段落停止，手选模型续写中断，再次确认后才重试，新任务使用原岗位', async t => {
  const initial = '未完成的岗位稿'
  const manual = '专用模型草稿'
  const title = '核对甲乙丙三项'
  const { session, conversationId, calls, send, result, model } = await fixture(t,
    reply(initial, 'length'), reply(initial, 'length'),
    reply(manual, 'length'), disconnect('断线前的增量'),
    Response.json({ error: 'unsupported reasoning_effort' }, { status: 400 }),
    reply('甲项完成。乙项', 'length'), reply('乙项完成。丙项', 'length'), reply('丙项完成。'),
    reply('另稿开头', 'length'), reply('另稿开头及结尾。'),
  )
  await send(title)
  const first = await result(title)
  assert.equal(first.task.status, 'failed')
  assert.ok(first.task.pauseId)
  assert.equal(first.task.text, undefined)
  assert.equal(calls.length, 2)
  const target = { conversationId, taskId: first.task.id }
  const choice = { ...target, model: 'solo', effort: 'high', confirmed: true }
  const retry = (pauseId: string) => session.call('project.retry', { ...target, pauseId, requestId: randomUUID() })
  await assert.rejects(session.call('task.model', { ...choice, confirmed: false }), /请确认/)
  await session.call('task.model', choice)
  assert.equal(calls.length, 2)
  await retry(first.task.pauseId)
  const second = await result(title)
  assert.equal(second.task.status, 'failed')
  assert.ok(second.task.pauseId && second.task.pauseId !== first.task.pauseId)
  assert.equal(second.task.text, undefined)
  assert.deepEqual(second.task.modelOverride, { model: 'solo', effort: 'high' })
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[3].messages.at(-2), { role: 'assistant', content: manual })
  assert.doesNotMatch(JSON.stringify([second.state, calls[2]]), /未完成的岗位稿|专用模型草稿|断线前的增量/)
  const next = { ...target, model: 'reviewer', confirmed: true }
  await assert.rejects(session.call('task.model', next), /选项无效/)
  assert.deepEqual((await result(title)).task.modelOverride, { model: 'solo', effort: 'high' })
  await session.call('task.model', { ...next, effort: 'high' })
  assert.equal(calls.length, 4)
  await retry(second.task.pauseId)
  const rejected = await result(title)
  assert.equal(rejected.task.status, 'failed')
  assert.ok(rejected.task.pauseId && rejected.task.pauseId !== second.task.pauseId)
  assert.deepEqual(rejected.task.modelOverride, { model: 'reviewer', effort: 'high' })
  assert.equal(calls.length, 5)
  await session.call('task.model', { ...next, effort: 'default' })
  assert.equal(calls.length, 5)
  await retry(rejected.task.pauseId)
  const done = await result(title)
  assert.equal(done.task.status, 'submitted')
  assert.equal(done.task.text, '甲项完成。乙项完成。丙项完成。')
  assert.deepEqual(done.state.settings?.model, model)
  const finalRun = calls.slice(5)
  for (const [i, draft] of ['甲项完成。乙项', '甲项完成。乙项完成。丙项'].entries()) {
    const call = finalRun[i + 1]
    assert.deepEqual(call.messages.slice(0, -2), finalRun[0].messages)
    assert.deepEqual(call.messages.at(-2), { role: 'assistant', content: draft })
    assert.equal(call.messages.at(-1)?.role, 'user')
  }
  assert.ok(finalRun.every(call => !Object.hasOwn(call, 'reasoning_effort')))
  await send('另写摘要')
  const other = await result('另写摘要')
  assert.equal(other.task.text, '另稿开头及结尾。')
  assert.equal(other.task.modelOverride, undefined)
  assert.doesNotMatch(JSON.stringify([other.state, calls.slice(4)]), /未完成的岗位稿|专用模型草稿|断线前的增量/)
  assert.deepEqual(calls.map(c => [c.model, c.reasoning_effort]), [
    ['writer', 'low'], ['writer', 'low'], ['solo', 'high'], ['solo', 'high'],
    ['reviewer', 'high'], ['reviewer', undefined], ['reviewer', undefined], ['reviewer', undefined],
    ['writer', 'low'], ['writer', 'low'],
  ])
})

const incomplete = '第一节已经核对，第二节尚未'
for (const [description, content, finish] of [
  ['重复原文后仅多出换行', incomplete + '\n', 'stop'],
  ['首部空白后重复原文', '\n  ' + incomplete, 'length'],
  ['只重复断点末尾的一段', ' \n第二节尚未\r\n', 'stop'],
  ['只返回空白', '\n\t ', 'length'],
] as const) {
  test('项目续写 · ' + description + '时停止，不再调用或提交候选稿', async t => {
    const { send, result, calls } = await fixture(t, reply(incomplete, 'length'), reply(content, finish))
    await send('请完成两节报告')
    const { task } = await result('请完成两节报告')
    assert.equal(calls.length, 2)
    assert.equal(task.status, 'failed')
    assert.ok(task.pauseId)
    assert.equal(task.text, undefined)
  })
}

test('项目续写 · 去掉重叠段落，保留换行后的单字及新列表项', async t => {
  const first = '第一节完成。第二节核对结果'
  const { send, result, calls } = await fixture(t,
    reply(first, 'length'), reply('\n第二节核对结果\n好', 'length'),
    reply('\n- 数据无误', 'length'), reply('\n- 结论', 'length'), reply('\n- 结论已复核。'),
  )
  await send('核对两行结果并列出结论')
  const { task } = await result('核对两行结果并列出结论')
  assert.equal(task.status, 'submitted')
  assert.equal(calls[2].messages.at(-2)?.content, first + '\n好')
  assert.equal(task.text, first + '\n好\n- 数据无误\n- 结论已复核。')
})

test('项目续写 · 两行短数字相同时，第二行仍须保留', async t => {
  const { send, result } = await fixture(t, reply('编号 12', 'length'), reply('\n12'))
  await send('第一行写编号 12，第二行仅重复数字')
  const { task } = await result('第一行写编号 12，第二行仅重复数字')
  assert.equal(task.status, 'submitted')
  assert.equal(task.text, '编号 12\n12')
})

test('项目续写 · 长文断点不能把非 BMP 字符截成半个字符', async t => {
  const part = '序言。🌐' + '稿'.repeat(4095)
  const { send, result, calls } = await fixture(t, reply(part, 'length'), reply('结尾。'))
  await send('续写长文')
  const { task } = await result('续写长文')
  const tail = calls[1].messages.at(-2)!
  assert.equal(tail.role, 'assistant')
  assert.ok(tail.content.isWellFormed(), '续写断点出现孤立代理项')
  assert.ok(tail.content.length > 0 && part.endsWith(tail.content))
  assert.equal(task.text, part + '结尾。')
})

test('项目续写 · 岗位强度变化阻止旧请求续写，单任务明确选择不随岗位变化', async t => {
  const original = Promise.withResolvers<Response>()
  const chosen = Promise.withResolvers<Response>()
  const { session, conversationId, calls, model, configure, send, until, result } = await fixture(t,
    original.promise, chosen.promise, reply('完整终稿。'), reply('新任务答复。'),
  )
  const title = '核实一季度数据'
  try {
    await send(title)
    await until(state => calls.length === 1 && state.projects[0].tasks[0]?.status === 'running')
    await configure({ ...model, overrides: { chat: { model: 'writer', effort: 'high' } } })
    original.resolve(reply('旧强度的未完稿件', 'length'))
    const first = await result(title)
    assert.equal(first.task.status, 'failed')
    assert.ok(first.task.pauseId)
    assert.equal(calls.length, 1)

    const target = { conversationId, taskId: first.task.id }
    await session.call('task.model', { ...target, model: 'chosen', effort: 'low', confirmed: true })
    await session.call('project.retry', { ...target, pauseId: first.task.pauseId, requestId: randomUUID() })
    await until(state => calls.length === 2 && state.projects[0].tasks[0]?.status === 'running')
    await configure({ ...model, overrides: { chat: { model: 'fresh', effort: 'medium' } } })
    chosen.resolve(reply('核对完毕。', 'length'))
    const second = await result(title)
    assert.equal(second.task.text, '核对完毕。完整终稿。')
    assert.deepEqual(second.task.modelOverride, { model: 'chosen', effort: 'low' })
    await send('核实二季度数据')
    assert.equal((await result('核实二季度数据')).task.text, '新任务答复。')
    assert.deepEqual(calls.map(c => [c.model, c.reasoning_effort]), [
      ['writer', 'low'], ['chosen', 'low'], ['chosen', 'low'], ['fresh', 'medium'],
    ])
    assert.doesNotMatch(JSON.stringify(calls.slice(1)), /旧强度的未完稿件/)
  } finally {
    original.resolve(reply('已停止'))
    chosen.resolve(reply('已停止'))
  }
})

test('项目续写 · 连续达到输出上限时最多自动续写十六次，不提交截断稿', async t => {
  const parts = Array.from({ length: 17 }, (_, i) => '已完成第' + (i + 1) + '节。')
  const { send, result, calls } = await fixture(t, ...parts.map(text => reply(text, 'length')))
  await send('起草长篇报告')
  const { task } = await result('起草长篇报告')
  assert.equal(calls.length, 17)
  assert.ok(calls.every(c => c.model === 'writer' && c.reasoning_effort === 'low'))
  assert.deepEqual(calls.at(-1)?.messages.at(-2), { role: 'assistant', content: parts.slice(0, -1).join('') })
  assert.equal(task.status, 'failed')
  assert.ok(task.pauseId)
  assert.equal(task.text, undefined)
})

test('项目续写 · 手动暂停取消在途续写，迟到的截断回包不能触发下一次请求', async t => {
  const late = Promise.withResolvers<Response>()
  const { session, send, until, conversationId, calls, signals, result } = await fixture(t,
    reply('原始草稿', 'length'), late.promise, reply('恢复后完成。'),
  )
  const title = '复核第三章'
  try {
    await send(title)
    const active = await until(s => calls.length === 2 && s.projects[0].tasks[0]?.status === 'running')
    const target = { conversationId, taskId: active.projects[0].tasks[0].id }
    const choice = { ...target, model: 'next', effort: 'high', confirmed: true }
    await assert.rejects(session.call('task.model', choice), /正在运行/)
    const paused = await session.call('project.pause', { ...target, requestId: randomUUID() })
    const task = paused.data.projects[0].tasks[0]
    assert.equal(task.status, 'paused')
    assert.ok(task.pauseId)
    assert.equal(signals[1]?.aborted, true)
    late.resolve(reply('暂停后的迟到稿', 'length'))
    await session.call('task.model', choice)
    // Let the local response and its worker finish before resuming the same task.
    await delay(0)
    assert.equal(calls.length, 2)
    await session.call('project.resume', { ...target, pauseId: task.pauseId, requestId: randomUUID() })
    const done = await result(title)
    assert.equal(done.task.text, '恢复后完成。')
    assert.deepEqual([calls[2].model, calls[2].reasoning_effort], ['next', 'high'])
    assert.doesNotMatch(JSON.stringify([done.state, calls[2]]), /原始草稿|暂停后的迟到稿/)
  } finally {
    late.resolve(reply('已关闭'))
  }
})

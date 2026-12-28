import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import { customizationOf, type Customization } from '../src/shared/customization.ts'

type Message = { role: string, content: string }
const reply = (content: string) => Response.json({
  model: 'writer', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
})
const models = () => Response.json({ object: 'list', data: [{ object: 'model', id: 'writer' }] })
const disconnect = () => { throw new TypeError('中断', { cause: { code: 'UND_ERR_SOCKET' } }) }

async function workspace(t: TestContext, fetch?: typeof globalThis.fetch) {
  const root = join(process.cwd(), '.cache')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'history-custom-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const config = installation(dir.path, 'embedded')
  const calls: Message[][] = []
  config.modelPort = { fetch: fetch ?? (async (_, init) => {
    calls.push(JSON.parse(String(init?.body)).messages)
    return reply('答复第' + calls.length + '项。')
  }) }
  const session = new Session(config, cloud)
  const login = { username: '对话测试', password: randomUUID() }
  let other: Session | undefined
  t.after(async () => { await other?.close(); await session.close(); db.close(); dir.remove() })
  const secondWindow = async () => {
    other = new Session(config, cloud)
    await other.call('login', login)
    return other
  }
  const call = async (action: string, input: Input = {}) => (await session.call(action, input)).data
  const { settings } = await call('register', login)
  assert.ok(settings)
  await call('settings.save', { settings: { ...settings,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:1/v1', model: 'writer', effort: 'default', roles: ['chat'] } } })
  const agent = await call('agent.create', { name: '助手', role: '编辑', requestId: randomUUID() })
  const agentId = agent.agents[0].id
  const privateRoom = agent.activeId!
  const group = async () => (await call('create', {
    kind: 'project', title: '月报', agentIds: [agentId], requestId: randomUUID(),
  })).activeId!
  let expected = customizationOf(settings)
  const configure = async (patch: Partial<Customization>) => {
    const customization = { ...expected, ...patch }
    await call('settings.customize', { expected, customization, interactive: true })
    expected = customization
  }
  const until = async (test: (s: AppState) => boolean) => {
    const limit = Date.now() + 12_000
    do {
      const state = await call('state')
      if (test(state)) return state
      await delay(25)
    } while (Date.now() < limit)
    assert.fail('未等到预期的消息或任务状态')
  }
  const send = (conversationId: string, text: string, extra: Input = {}) =>
    call('send', { conversationId, text, requestId: randomUUID(), ...extra })
  const ask = async (room: string, question: string) => {
    const index = calls.length
    await send(room, question)
    await until(s => s.messages.some(m => m.text === '答复第' + (index + 1) + '项。'))
    assert.equal(calls.length, index + 1)
    return calls[index].filter(m => m.role !== 'system').map(m => m.content).join('\n')
  }
  const open = (conversationId: string) => call('open', { conversationId })
  return { configure, privateRoom, group, agentId, ask, send, until, calls, open, secondWindow }
}

test('私聊历史按条调整，关闭不传入旧消息，恢复后可继续引用原对话', async t => {
  const { privateRoom, configure, ask } = await workspace(t)
  await ask(privateRoom, '核对摘要里的青苹果')
  const original = await ask(privateRoom, '再看仓库里的橘子')
  assert.match(original, /青苹果/u)
  assert.match(original, /答复第1项/u)
  await configure({ privateHistoryLimit: 1 })
  const lastOnly = await ask(privateRoom, '先整理黄桃')
  assert.doesNotMatch(lastOnly, /苹果|橘子|答复第1项/u)
  assert.match(lastOnly, /答复第2项/u)
  await configure({ privateHistoryLimit: 0 })
  const current = await ask(privateRoom, '请统计柠檬')
  assert.match(current, /柠檬/u)
  assert.doesNotMatch(current, /答复第|苹果|黄桃|橘子/u)
  await configure({ privateHistoryLimit: 200 })
  const restored = await ask(privateRoom, '请对照前文')
  assert.match(restored, /青苹果/u)
  assert.match(restored, /答复第4项/u)
})

test('管理员默认参考三轮公开问答，设为零仍能看到当前问题和项目公开进度', async t => {
  const { configure, ask, group, calls } = await workspace(t)
  const room = await group()
  for (let i = 1; i <= 5; i++) await ask(room, '@管理员 请解释第' + i + '种月报格式')
  const previous = () => calls.at(-1)!.slice(1, -1).map(m => m.content)
  assert.equal(previous().length, 6)
  assert.deepEqual(previous().filter((_, i) => i % 2), ['答复第2项。', '答复第3项。', '答复第4项。'])
  await configure({ managerHistoryTurns: 1 })
  await ask(room, '@管理员 哪种格式更简洁？')
  assert.equal(previous().length, 2)
  assert.equal(previous()[1], '答复第5项。')
  await configure({ managerHistoryTurns: 0 })
  const current = await ask(room, '@管理员 查进度，帮我分析瓶颈并给建议。')
  assert.deepEqual(previous(), [])
  assert.match(current, /本群公开进度记录/u)
  assert.match(current, /分析瓶颈/u)
  await configure({ managerHistoryTurns: 10 })
  await ask(room, '@管理员 重新比较几种格式')
  assert.equal(previous().length, 14)
})

test('从另一窗口关闭历史后，原窗口直接发送的下一问使用新设置', async t => {
  const { privateRoom, group, ask, secondWindow } = await workspace(t)
  const other = await secondWindow()
  await ask(privateRoom, '核对西瓜数量')
  await other.call('settings.customize', { expected: {}, customization: { privateHistoryLimit: 0 }, interactive: true })
  assert.doesNotMatch(await ask(privateRoom, '统计荔枝'), /西瓜|答复第1项/u)
  const room = await group()
  await ask(room, '@管理员 帮我分析宣传方式')
  await other.call('settings.customize', { expected: { privateHistoryLimit: 0 },
    customization: { privateHistoryLimit: 0, managerHistoryTurns: 0 }, interactive: true })
  assert.doesNotMatch(await ask(room, '@管理员 哪些广告成本低？'), /宣传方式|答复第3项/u)
})

test('本机模型自动重做关闭后，私聊和本人项目的未知结果均不再请求，即使恢复也不补发', async t => {
  const methods: (string | undefined)[] = []
  const { privateRoom, group, configure, send, until, agentId, open, secondWindow } = await workspace(t, async (_, init) => {
    methods.push(init?.method)
    if (init?.method === 'GET') return models()
    return methods.length === 5 ? reply('新请求已答复。') : disconnect()
  })
  await configure({ autoRegenerate: false })
  await send(privateRoom, '核对昨日报表')
  await until(s => methods.length > 0 && !s.messages.some(m => m.status === 'generating'))
  assert.deepEqual(methods, ['POST'])
  await send(await group(), '核对销量', { agentId })
  const failed = await until(s => s.projects[0]?.tasks[0]?.status === 'failed')
  assert.deepEqual(methods, ['POST', 'POST'])
  assert.equal(failed.records.some(r => r.status.includes('可能重复计费')), false)
  await open(privateRoom)
  const other = await secondWindow()
  await other.call('settings.customize', { expected: { autoRegenerate: false }, customization: {}, interactive: true })
  await send(privateRoom, '核对今天的报表')
  const done = await until(s => s.messages.some(m => m.text === '新请求已答复。'))
  assert.deepEqual(methods, ['POST', 'POST', 'POST', 'GET', 'POST'])
  assert.equal(done.records.filter(r => r.status.includes('可能重复计费')).length, 1)
})

for (const where of ['当前窗口', '另一窗口']) test('在' + where + '关闭自动重做，已开始的模型恢复检查也不会重发请求', async t => {
  const methods: (string | undefined)[] = []
  const gate = Promise.withResolvers<Response>()
  const { privateRoom, configure, send, until, secondWindow } = await workspace(t, async (_, init) => {
    methods.push(init?.method)
    return init?.method === 'GET' ? gate.promise : disconnect()
  })
  try {
    const other = where === '另一窗口' ? await secondWindow() : undefined
    await send(privateRoom, '核对明细')
    await until(() => methods.includes('GET'))
    if (other) {
      await other.call('settings.customize', { expected: {}, customization: { autoRegenerate: false }, interactive: true })
    } else await configure({ autoRegenerate: false })
    gate.resolve(models())
    // Allow the pending request to finish before the first window pulls fresh settings.
    await delay(0)
    const state = await until(s => !s.messages.some(m => m.status === 'generating'))
    assert.deepEqual(methods, ['POST', 'GET'])
    assert.equal(state.records.some(r => r.status.includes('可能重复计费')), false)
  } finally { gate.resolve(models()) }
})

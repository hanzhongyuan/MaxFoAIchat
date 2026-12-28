import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, ModelSettings } from '../src/shared/api.ts'

// Use the built-in vocabulary in this test process, even on a configured desktop.
delete process.env.MAXFO_VECTORS_FILE

interface RequestBody {
  model: string
  reasoning_effort?: string
  stream: boolean
  messages: { role: string, content: string }[]
}
type Respond = (res: ServerResponse) => void

function event(content: string, finish_reason?: string) {
  const delta = { content }
  return 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\r\n\r\n'
}

function answer(content: string): Respond {
  return res => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }))
  }
}

function pending(content: string) {
  const closed = Promise.withResolvers<void>()
  const start: Respond = res => {
    res.once('close', () => closed.resolve())
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(event(content))
  }
  return { start, closed: closed.promise }
}

// Exercise the default fetch transport and the public Session API. Only the model
// server is scripted. Account storage, the embedded cloud and HTTP sockets are real.
async function fixture(t: TestContext, ...responses: Respond[]) {
  const calls: RequestBody[] = []
  const ids = new Set<string>()
  let serverError: unknown
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, undefined)
      assert.equal(req.headers.cookie, undefined)
      assert.match(req.headers['content-type'] ?? '', /^application\/json/)
      const id = req.headers['x-client-request-id']
      assert.ok(typeof id === 'string' && id && !ids.has(id))
      ids.add(id)
      const bytes: Buffer[] = []
      for await (const part of req) bytes.push(part)
      const body: RequestBody = JSON.parse(Buffer.concat(bytes).toString('utf8'))
      assert.equal(body.stream, true)
      const respond = responses[calls.length]
      calls.push(body)
      assert.ok(respond, '意外的额外模型调用')
      respond(res)
    } catch (error) {
      serverError ??= error
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  // Distinguish a denied loopback socket from a product transport failure.
  const socket = createConnection(address.port, '127.0.0.1')
  try {
    await once(socket, 'connect')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
    t.skip('进程沙箱禁止连接本机回环端口')
    return
  } finally {
    socket.destroy()
  }
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-rt-'))
  const db = new SqliteStore()
  let online = true
  const cloud = createCloud(db)
  const network: Cloud = { ...cloud, call: async (action, input, token) => {
    if (!online) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(action, input, token)
  } }
  const session = new Session(installation(realpathSync.native(dir.path), 'embedded'), network)
  t.after(async () => {
    await session.close()
    db.close()
    dir.remove()
    if (serverError) throw serverError
    assert.equal(calls.length, responses.length)
  })
  const endpoint = 'http://127.0.0.1:' + address.port + '/v1'
  const user = { username: 'first', password: randomUUID() }
  const { data } = await session.call('register', user)
  const configure = async (state: AppState, patch: Partial<ModelSettings> = {}) => {
    const model: ModelSettings = { provider: 'local', endpoint, model: 'general', effort: 'medium', roles: ['chat'], ...patch }
    await session.call('settings.save', { settings: { ...state.settings, model } })
  }
  const createAgent = async () => {
    const { data } = await session.call('agent.create', { name: '小钟', role: '编辑', requestId: randomUUID() })
    return { agentId: data.agents[0].id, conversationId: data.activeId! }
  }
  async function until(ready: (state: AppState) => boolean) {
    const deadline = Date.now() + 10_000
    let state: AppState
    do {
      if (serverError) throw serverError
      state = (await session.call('state', {})).data
      if (ready(state)) return state
      await delay(25)
    } while (Date.now() < deadline)
    assert.fail(JSON.stringify({ calls: calls.length, notice: state.notice,
      tasks: state.projects.flatMap(p => p.tasks.map(task => [task.status, task.reason])) }))
  }
  return { session, user, data, calls, configure, createAgent, until, offline: () => { online = false } }
}

test('工作台回环 · 岗位模型分片截断后续写，整篇只回复一次，并进入下一轮历史', async t => {
  const initial = '已核对第一组。第二组'
  const complete = initial + '也已核对。'
  const first: Respond = res => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    const bytes = Buffer.from(': ping\r\n\r\n' + event(initial) + event('', 'length') + 'data: [DONE]\n\n')
    const split = bytes.indexOf('核') + 1
    res.write(bytes.subarray(0, split))
    setImmediate(() => res.end(bytes.subarray(split)))
  }
  const app = await fixture(t, first, answer('第二组也已核对。'), answer('一共两组。'))
  if (!app) return
  const { session, configure, data, createAgent, calls, until } = app
  await configure(data, { overrides: { chat: { model: 'writer', effort: 'high' } } })
  const { agentId, conversationId } = await createAgent()
  const input = { conversationId, requestId: randomUUID(), text: '请核对两组记录' }
  await session.call('send', input)
  const state = await until(s => s.messages.some(m => m.agentId === agentId && m.text === complete))
  const replies = state.messages.filter(m => m.agentId === agentId)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].replyTo, state.messages.find(m => m.text === input.text)?.id)
  assert.deepEqual(calls[1].messages.slice(0, -2), calls[0].messages)
  assert.deepEqual(calls[1].messages.at(-2), { role: 'assistant', content: initial })
  assert.equal(calls[1].messages.at(-1)?.role, 'user')
  await session.call('send', input)
  await session.call('send', { conversationId, requestId: randomUUID(), text: '一共几组？' })
  const second = await until(s => s.messages.some(m => m.agentId === agentId && m.text === '一共两组。'))
  assert.deepEqual(second.messages.map(m => m.text), [input.text, complete, '一共几组？', '一共两组。'])
  assert.deepEqual(calls[2].messages.filter(m => m.role === 'assistant').map(m => m.content), [complete])
  assert.ok(calls.every(call => call.model === 'writer' && call.reasoning_effort === 'high'))
})

test('工作台回环 · 中途断流后等待手动选择，暂停关闭连接，继续时只提交完整候选', { timeout: 30_000 }, async t => {
  const unfinished = '中断前的片段'
  const disconnect: Respond = res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(event(unfinished)) // Clean HTTP EOF without a model finish_reason.
  }
  const active = pending('暂停前的片段')
  const app = await fixture(t, disconnect, active.start, answer('已重新完成'))
  if (!app) return
  const { session, configure, data, createAgent, calls, until } = app
  await configure(data)
  const { agentId } = await createAgent()
  const created = await session.call('create', { kind: 'project', title: '核稿', agentIds: [agentId], requestId: randomUUID() })
  const conversationId = created.data.activeId!
  await session.call('send', { conversationId, agentId, requestId: randomUUID(), text: '核对稿件' })
  const failed = await until(s => s.projects[0].tasks[0]?.status === 'failed')
  const task = failed.projects[0].tasks[0]
  assert.ok(task.pauseId)
  assert.equal(task.text, undefined)
  assert.doesNotMatch(JSON.stringify(failed), /中断前的片段/)
  const target = { conversationId, taskId: task.id }
  await session.call('task.model', { ...target, confirmed: true, model: 'editor', effort: 'default' })
  assert.equal(calls.length, 1)
  await session.call('project.retry', { ...target, pauseId: task.pauseId, requestId: randomUUID() })
  await until(s => calls.length === 2 && s.projects[0].tasks[0].status === 'running')
  const paused = (await session.call('project.pause', { ...target, requestId: randomUUID() })).data.projects[0].tasks[0]
  assert.equal(paused.status, 'paused')
  assert.ok(paused.pauseId && paused.pauseId !== task.pauseId)
  await active.closed
  assert.equal(calls.length, 2)
  await session.call('project.resume', { ...target, pauseId: paused.pauseId, requestId: randomUUID() })
  const done = await until(s => s.projects[0].tasks[0].status === 'submitted')
  assert.equal(done.projects[0].tasks[0].text, '已重新完成')
  assert.equal(done.settings?.model.model, 'general')
  assert.deepEqual(calls.map(c => [c.model, c.reasoning_effort]), [
    ['general', 'medium'], ['editor', undefined], ['editor', undefined],
  ])
  assert.doesNotMatch(JSON.stringify([done, calls]), /中断前的片段|暂停前的片段/)
})

test('工作台回环 · 未完成时退出账号关闭连接，换号不沿用模型或对话，切回不重发', { timeout: 30_000 }, async t => {
  const active = pending('第一位用户的未完成答复')
  const app = await fixture(t, active.start, answer('第二位答复'))
  if (!app) return
  const { session, user, data, configure, createAgent, calls, until } = app
  await configure(data)
  const first = await createAgent()
  await session.call('send', { conversationId: first.conversationId, requestId: randomUUID(), text: '第一位用户的提问' })
  await until(s => calls.length === 1 && s.messages.some(m => m.status === 'generating'))
  const signedOut = await session.call('logout', {})
  assert.equal(signedOut.data.session, undefined)
  await active.closed
  const other = (await session.call('register', { username: 'second', password: randomUUID() })).data
  assert.equal(other.settings?.model.provider, 'demo')
  assert.equal(other.agents.length, 0)
  await configure(other, { model: 'other', effort: 'low' })
  const second = await createAgent()
  await session.call('send', { conversationId: second.conversationId, requestId: randomUUID(), text: '第二位提问' })
  const state = await until(s => s.messages.some(m => m.agentId === second.agentId && m.text === '第二位答复'))
  assert.doesNotMatch(JSON.stringify([calls[1], state]), /第一位用户/)
  assert.deepEqual(calls.map(c => [c.model, c.reasoning_effort]), [['general', 'medium'], ['other', 'low']])
  await session.call('logout', {})
  await session.call('login', user)
  const back = (await session.call('open', { conversationId: first.conversationId })).data
  assert.equal(back.settings?.model.model, 'general')
  assert.deepEqual(back.messages.map(m => m.text), ['第一位用户的提问'])
  assert.equal(calls.length, 2)
})

for (const [operation, exit] of [
  ['离线私聊', '关闭窗口'], ['离线私聊', '退出账号'], ['提示词试跑', '关闭窗口'],
] as const) {
  test('工作台回环 · ' + operation + '等待模型时' + exit + '会取消请求', { timeout: 20_000 }, async t => {
    const started = Promise.withResolvers<ServerResponse>()
    const active = pending('本机草稿')
    const app = await fixture(t, res => {
      active.start(res)
      started.resolve(res)
    })
    if (!app) return
    const { session, configure, data, createAgent, offline } = app
    await configure(data)
    const command = async () => {
      if (operation === '提示词试跑') {
        const { id, version } = data.prompts.find(p => p.id === 'framework')!
        return session.call('prompt.save', { id, version, text: '按回执核实交付状态。', trial: true })
      }
      const { conversationId } = await createAgent()
      offline()
      return session.call('send', { conversationId, requestId: randomUUID(), text: '离线提问' })
    }
    const settled = Promise.allSettled([command()])
    const response = await Promise.race([
      started.promise, settled.then(() => assert.fail('模型尚未收到请求，操作已结束')),
    ])
    const closing = exit === '关闭窗口' ? session.close() : session.call('logout', {})
    // A stuck session must not make test cleanup wait for the full model timeout.
    let forced = false
    const rescue = setTimeout(() => { forced = true; response.destroy() }, 3_000)
    try {
      await Promise.all([closing, active.closed, settled])
      assert.equal(forced, false, exit + '后仍在等待模型，需服务端强制断开')
    } finally {
      clearTimeout(rescue)
    }
  })
}

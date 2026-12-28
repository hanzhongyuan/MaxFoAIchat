import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import {
  ModelManager, ProviderActionGateway, localModelAvailable, type ModelRequest, type ModelOptions,
} from '../src/harness/model/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE
const endpoint = 'http://127.0.0.1:1/v1'
const tools = [{ name: 'find_tool', ref: 'known-local-definition', description: '检索', inputSchema: { type: 'object' } }]
const drop = () => { throw new TypeError('private details', { cause: { code: 'UND_ERR_SOCKET' } }) }
const list = { object: 'list', data: [{ object: 'model', id: 'editor' }] }
const reply = (content: string, finish_reason = 'stop') =>
  Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason }] })
const input = (): ModelRequest => ({
  workId: 'work', actorId: 'actor', purpose: 'answer', requestId: 'first',
  config: { provider: 'openai-compatible', model: 'editor', reasoningEffort: 'high', baseURL: endpoint },
  messages: [{ role: 'user', content: '原始要求' }], tools,
  regeneration: { scope: 'draft', inputVersion: 'revision-1' },
})
const proposal = async () => ({ proposalOnly: tools[0].ref })
function store(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  return db
}

test('恢复检查只读原本机服务，必须取得新鲜、完整且含原模型的目录', async () => {
  const config = input().config
  const stop = new AbortController()
  const reads: [string, RequestInit | undefined][] = []
  const check = (response: Response) => localModelAvailable(config, stop.signal, async (url, init) => {
    reads.push([String(url), init])
    return response
  })
  assert.equal(await check(Response.json(list)), true)
  for (const response of [
    Response.json(list, { status: 503 }), Response.json(list, { headers: { age: '1' } }),
    Response.json({ ...list, error: 'offline' }), Response.json({ data: list.data }),
    Response.json({ ...list, data: [{ object: 'model', id: 'editor-preview' }] }),
    Response.json({ ...list, data: [{ id: 'editor' }] }),
    Response.json({ ...list, padding: '0'.repeat(262144) }), new Response(JSON.stringify(list)),
    Response.redirect('http://127.0.0.1:2/v1/models'), new Response('bad', { headers: { 'content-type': 'application/json' } }),
  ]) assert.equal(await check(response), false)
  for (const [url, init] of reads) {
    assert.equal(url, endpoint + '/models')
    assert.equal(init?.method, 'GET')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.cache, 'no-store')
    assert.equal(init?.body, undefined)
    assert.deepEqual([...new Headers(init?.headers).keys()], ['accept'])
  }
  const count = reads.length
  config.credentialRef = 'other'
  assert.equal(await check(Response.json(list)), false)
  delete config.credentialRef
  config.baseURL = 'https://example.invalid/v1'
  assert.equal(await check(Response.json(list)), false)
  config.baseURL = endpoint
  stop.abort()
  assert.equal(await check(Response.json(list)), false)
  assert.equal(reads.length, count)
})

test('重做前先持久保留未知结果，重复唤醒不补发，重做计入原预算且只选一份结果', async t => {
  const db = store(t)
  const r = input()
  const ids: string[] = []
  const packets: string[] = []
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const options: ModelOptions = {
    authorize: () => true,
    allowRegeneration: async (_, previous) => {
      assert.equal(previous.issue, 'disconnected')
      started.resolve()
      await gate.promise
      return proposal()
    },
    fetch: async (_, init) => {
      packets.push(String(init?.body))
      return packets.length === 1 ? drop() : reply('候选')
    },
  }
  r.beforeAttempt = (id, purpose) => {
    assert.equal(purpose, ids.length === 0 ? 'initial' : 'regenerate')
    ids.push(id)
    return true
  }
  const manager = new ModelManager(db, options)
  const pending = manager.complete(r)
  await started.promise
  const alias = { ...r, requestId: 'wake' }
  const wake = await new ModelManager(db, options).complete(alias)
  assert.equal(wake.kind, 'unknown')
  assert.equal(wake.possibleDuplicateCharge, undefined)
  assert.equal(packets.length, 1)
  gate.resolve()
  const result = await pending
  assert.deepEqual(result, { kind: 'answer', text: '候选', requestId: 'first', callsMade: 2, possibleDuplicateCharge: true })
  assert.equal(new Set(ids).size, 2)
  assert.equal(packets[1], packets[0])
  assert.deepEqual(manager.attempts('first').map(a => [a.status, a.purpose, a.usage]), [
    ['unknown', 'initial', undefined], ['ok', 'regenerate', undefined],
  ])
  const receipts = new ModelManager(db, { authorize: () => true,
    lookup: async () => ({ transmissionId: ids[0], providerId: 'old', answer: '迟到的原稿', usage: { total: 7 } }) })
  assert.deepEqual(await receipts.reconcile(r, ids[0]), result)
  assert.deepEqual(await new ModelManager(db, options).complete(alias), result)
  assert.equal(manager.attempts('first')[0].usage?.total, 7)
  assert.equal(packets.length, 2)
})

test('确认期间出现旧回执、代执行资格、撤权、到期、取消、预算不足或删除，均不补发', async t => {
  for (const mode of ['receipt', 'usage', 'action', 'cancel', 'expired', 'revoked', 'budget', 'discard', 'denied']) {
    const db = store(t)
    const r = input()
    const stop = new AbortController()
    let clock = 10, allowed = true, sent = 0, checks = 0
    r.deadline = 1000
    r.signal = stop.signal
    r.beforeAttempt = (_, purpose) => mode !== 'budget' || purpose === 'initial'
    const manager = new ModelManager(db, {
      now: () => clock, authorize: () => allowed,
      fetch: async () => { sent++; return drop() },
      allowRegeneration: async (_, previous) => {
        checks++
        if (mode === 'receipt' || mode === 'usage') {
          const receipts = new ModelManager(db, {
            authorize: () => true, lookup: async () => ({
              transmissionId: previous.transmissionId, providerId: 'old', usage: { total: 13 },
              ...(mode === 'receipt' && { answer: '原结果' }),
            }),
          })
          await receipts.reconcile(r, previous.transmissionId)
        }
        if (mode === 'action') new ProviderActionGateway(db, {
          authorize: () => false, execute: async () => assert.fail(),
        }).open(r.requestId, { mode: 'dynamic', intercept: true, maxCalls: 1 })
        if (mode === 'cancel') stop.abort()
        if (mode === 'expired') clock = r.deadline!
        if (mode === 'revoked') allowed = false
        if (mode === 'discard') manager.discard(r.requestId)
        if (mode === 'denied') throw new Error('未确认')
        return proposal()
      },
    })
    const answer = await manager.complete(r)
    assert.equal(checks, 1, mode)
    assert.equal(sent, 1, mode)
    assert.equal(answer.possibleDuplicateCharge, undefined, mode)
    assert.equal(answer.kind === 'answer' && answer.text, mode === 'receipt' ? '原结果' : false, mode)
    allowed = true
    await manager.complete({ ...r, signal: undefined })
    assert.equal(sent, 1, mode)
  }
})

test('工具定义必须单独核准，工具历史、部分响应、错误 HTTP、结构化任务和续写均不能触发重做', async t => {
  for (const mode of ['boolean', 'other-ref', 'history', 'json', 'error', 'headers', 'text', 'tools', 'continuation']) {
    const r = input()
    if (mode === 'history') r.messages = [...r.messages,
      { role: 'assistant', content: '', calls: [{ id: 'op', ref: tools[0].ref, args: {} }] },
      { role: 'tool', content: '回执', callId: 'op' }]
    if (mode === 'json') r.outputFormat = 'json'
    let sent = 0
    const manager = new ModelManager(store(t), {
      authorize: () => true, allowRegeneration: async () => mode === 'boolean' ? true :
        mode === 'other-ref' ? { proposalOnly: 'wrong' } : proposal(),
      fetch: async () => {
        sent++
        if (mode === 'error') return Response.json({ error: 'unconfirmed' }, { status: 503 })
        if (mode === 'headers') return new Response('', { headers: { 'content-type': 'text/event-stream' } })
        if (mode === 'text') return reply('只有半稿', '')
        if (mode === 'tools') return new Response('data: {"choices":[{"delta":{"tool_calls":[', {
          headers: { 'content-type': 'text/event-stream' },
        })
        if (mode === 'continuation' && sent === 1) return reply('前稿', 'length')
        return drop()
      },
    })
    assert.equal((await manager.complete(r)).kind, 'unknown', mode)
    assert.equal(sent, mode === 'continuation' ? 2 : 1, mode)
  }
})

async function workspace(t: TestContext, fetch: typeof globalThis.fetch) {
  const root = join(process.cwd(), '.cache')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'generation-recovery-'))
  const db = new SqliteStore()
  const host = installation(dir.path, 'embedded')
  host.modelPort = { fetch }
  const session = new Session(host, createCloud(db))
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const registered = await session.call('register', { username: '清点员', password: randomUUID() })
  const configure = (model: string) => session.call('settings.save', { settings: {
    ...registered.data.settings, model: { provider: 'local', endpoint, model: 'general', effort: 'low',
      roles: ['chat'], overrides: { chat: { model, effort: 'high' } } },
  } })
  await configure('editor')
  const agent = await session.call('agent.create', { name: '小翎', role: '清点', requestId: randomUUID() })
  const agentId = agent.data.agents[0].id
  const privateRoom = agent.data.activeId!
  const project = async (text: string) => {
    const created = await session.call('create', { kind: 'project', title: '核对', agentIds: [agentId], requestId: randomUUID() })
    const conversationId = created.data.activeId!
    await session.call('send', { conversationId, agentId, text, requestId: randomUUID() })
    return conversationId
  }
  const until = async (match: (s: AppState) => boolean) => {
    const due = Date.now() + 15000
    do {
      const state = (await session.call('state', {})).data
      if (match(state)) return state
      await delay(30)
    } while (Date.now() < due)
    assert.fail('没有取得预期的完成状态')
  }
  return { session, privateRoom, project, until, configure }
}

for (const where of ['私聊', '本人项目']) {
  test(where + '首轮普通生成断线，恢复后只发一次原请求并在工作记录单独提示计费风险', async t => {
    const requests: string[] = []
    const ids: (string | null)[] = []
    const bodies: string[] = []
    const { session, privateRoom, project, until } = await workspace(t, async (url, init) => {
      requests.push(init?.method + ' ' + url)
      if (init?.method === 'GET') return Response.json(list)
      ids.push(new Headers(init?.headers).get('x-client-request-id'))
      bodies.push(String(init?.body))
      return bodies.length === 1 ? drop() : reply('合计七十五只。')
    })
    if (where === '私聊') {
      await session.call('send', { conversationId: privateRoom, requestId: randomUUID(), text: '核对杯子数量' })
    } else await project('核对杯子数量')
    const state = await until(s => where === '私聊'
      ? s.messages.some(m => m.text === '合计七十五只。')
      : s.projects[0].tasks[0]?.status === 'submitted')
    assert.equal(where === '私聊' ? state.messages.filter(m => m.agentId).length : state.projects[0].tasks.length, 1)
    if (where === '本人项目') assert.equal(state.projects[0].tasks[0].text, '合计七十五只。')
    assert.deepEqual(requests, ['POST ' + endpoint + '/chat/completions', 'GET ' + endpoint + '/models',
      'POST ' + endpoint + '/chat/completions'])
    assert.ok(ids.every(Boolean) && ids[0] !== ids[1])
    assert.equal(bodies[1], bodies[0])
    const body = JSON.parse(bodies[0])
    assert.deepEqual([body.model, body.reasoning_effort], ['editor', 'high'])
    assert.equal(state.records.filter(row => row.status.includes('可能重复计费')).length, 1)
    assert.doesNotMatch(JSON.stringify(state.messages), /重复计费|private details/)
  })
}

test('本人私聊恢复检查期间已有新消息，旧问题不再重做', async t => {
  const gate = Promise.withResolvers<Response>()
  const methods: (string | undefined)[] = []
  const { session, privateRoom, until } = await workspace(t, async (_, init) => {
    methods.push(init?.method)
    if (init?.method === 'GET') return gate.promise
    return methods.length === 1 ? drop() : reply('新问题的答复')
  })
  const send = (text: string) => session.call('send', { conversationId: privateRoom, requestId: randomUUID(), text })
  try {
    await send('核对原问题')
    await until(() => methods[1] === 'GET')
    await send('改为核对新问题')
    await until(s => s.messages.some(m => m.text === '新问题的答复'))
    gate.resolve(Response.json(list))
    const state = await until(s => !s.messages.some(m => m.status === 'generating'))
    assert.deepEqual(methods, ['POST', 'GET', 'POST'])
    assert.equal(state.messages.filter(m => m.agentId).length, 1)
    assert.equal(state.records.some(r => r.status.includes('可能重复计费')), false)
  } finally { gate.resolve(Response.json(list)) }
})

test('项目首次重做再次断开就暂停，用户明确重试不会刷新原任务的自动重做许可', async t => {
  const methods: (string | undefined)[] = []
  const { session, project, until } = await workspace(t, async (_, init) => {
    methods.push(init?.method)
    return init?.method === 'GET' ? Response.json(list) : drop()
  })
  const conversationId = await project('计算合计')
  const state = await until(s => s.projects[0].tasks[0]?.status === 'failed')
  const first = state.projects[0].tasks[0]
  assert.match(first.reason!, /可能重复计费/)
  assert.deepEqual(methods, ['POST', 'GET', 'POST'])
  await session.call('project.retry', {
    conversationId, taskId: first.id, pauseId: first.pauseId, requestId: randomUUID(),
  })
  const after = await until(s => s.projects[0].tasks[0]?.status === 'failed' &&
    s.projects[0].tasks[0]?.pauseId !== first.pauseId)
  assert.equal(after.projects[0].tasks[0].text, undefined)
  assert.deepEqual(methods, ['POST', 'GET', 'POST', 'POST'])
  assert.equal(after.records.filter(r => r.status.includes('可能重复计费')).length, 1)
})

for (const mode of ['切换岗位', '暂停', '已执行工具', '非断线异常']) {
  test('项目生成不重做 · ' + mode, async t => {
    const gate = Promise.withResolvers<Response>()
    const methods: (string | undefined)[] = []
    let reviews = 0
    const { session, project, until, configure } = await workspace(t, async (_, init) => {
      if(mode==='已执行工具'&&typeof init?.body==='string'&&
        JSON.parse(init.body).messages[0].content.includes('本轮只核验工具适用性')){
        reviews++
        return reply(JSON.stringify({allowed:[1],reason:'可用于核对统计结果。'}))
      }
      methods.push(init?.method)
      if (init?.method === 'GET') return gate.promise
      if (mode === '已执行工具' && methods.length === 1) return Response.json({
        choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
          id: 'search', type: 'function', function: { name: 'find_tool', arguments: '{"query":"统计"}' },
        }] } }],
      })
      if (mode === '非断线异常') throw new TypeError('unclassified')
      return drop()
    })
    try {
      const conversationId = await project('核对领用')
      if (mode === '切换岗位' || mode === '暂停') {
        const pending = await until(() => methods[1] === 'GET')
        if (mode === '切换岗位') await configure('different')
        else await session.call('project.pause', { conversationId,
          taskId: pending.projects[0].tasks[0].id, requestId: randomUUID() })
      }
      gate.resolve(Response.json(list))
      const state = await until(s => s.projects[0].tasks[0]?.status === (mode === '暂停' ? 'paused' : 'failed'))
      assert.deepEqual(methods, mode === '已执行工具' ? ['POST', 'POST'] :
        mode === '非断线异常' ? ['POST'] : ['POST', 'GET'])
      assert.equal(reviews,mode==='已执行工具'?1:0)
      assert.equal(state.records.some(row => row.status.includes('可能重复计费')), false)
      assert.equal(state.projects[0].tasks[0].text, undefined)
    } finally { gate.resolve(Response.json(list)) }
  })
}

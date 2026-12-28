import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  checkModelConfig, joinContinuation, ModelManager, ProviderActionGateway,
  type ModelRequest, type GatewayOptions, type ModelOptions,
} from '../src/harness/model/index.ts'

function store(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  return db
}

function request(id = 'r1'): ModelRequest {
  return {
    requestId: id, actorId: 'agent', workId: 'work', purpose: 'report',
    config: {
      provider: 'openai-compatible', model: 'selected', revision: 'r3',
      baseURL: 'http://127.0.0.1:1/v1', reasoningEffort: 'high', supportedEfforts: ['low', 'high'],
    },
    messages: [{ role: 'user', content: '写一份月报' }],
  }
}
const tool = { name: 'read', description: '读取', ref: 'ref:file/read@1', inputSchema: { type: 'object' } }
const success = (content = '完成', finish = 'stop') => Response.json({
  id: 'server', model: 'selected-2026', choices: [{ message: { role: 'assistant', content }, finish_reason: finish }],
})
const rejection = () => Response.json({ accepted: false }, {
  status: 429, headers: { 'retry-after': '8', 'x-no-cost-or-effect': 'yes' },
})
const refusalContract: ModelOptions['isTemporaryRejection'] = event =>
  event.status === 429 && event.headers.get('x-no-cost-or-effect') === 'yes'

function stream(events: unknown[], done = true): Response {
  const payload = ': initial\r\n\r\n' + events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join('') +
    (done ? 'data: [DONE]\n\n' : '')
  const bytes = Buffer.from(payload, 'utf8')
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}
const event = (delta: unknown, finish_reason?: string) => ({ id: 'job-5', choices: [{ delta, finish_reason }] })

test('P06 actual loopback HTTP preserves binding and consumes fragmented SSE with usage', async t => {
  const db = store(t)
  const requests: Array<{ url?: string; auth?: string; payload: Record<string, unknown> }> = []
  const server = createServer(async (req, res) => {
    const bytes: Buffer[] = []
    for await (const c of req) bytes.push(c)
    requests.push({ url: req.url, auth: req.headers.authorization, payload: JSON.parse(Buffer.concat(bytes).toString()) })
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    const stream = [
      event({ role: 'assistant', content: '第一' }),
      event({ content: '段。' }, 'stop'),
      { id: 'job-5', choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } },
    ]
    for (const line of stream) {
      const bytes = Buffer.from('data: ' + JSON.stringify(line) + '\r\n\r\n')
      for (const byte of bytes) res.write(Buffer.of(byte))
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const input = request()
  input.config.baseURL = 'http://127.0.0.1:' + address.port + '/v1/'
  input.config.stream = true
  input.config.credentialRef = 'model:A'
  const deltas: string[] = []
  input.onDelta = part => deltas.push(part)
  let sandboxDenied = false
  const manager = new ModelManager(db, {
    fetch: async (url, init) => {
      try {
        return await fetch(url, init)
      } catch (error) {
        sandboxDenied = (error as { cause?: { code?: string } }).cause?.code === 'EACCES'
        throw error
      }
    },
    credential: ref => ref === 'model:A' ? 'local-fixture-token' : undefined,
    authorize: r => r.actorId === 'agent' && r.config.credentialRef === 'model:A',
  })
  const response = await manager.complete(input)
  if (sandboxDenied) return t.skip('Local loopback connection denied by the process sandbox')
  assert.equal(response.kind, 'answer')
  assert.equal(response.text, '第一段。')
  assert.deepEqual(deltas, ['第一', '段。'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[0].auth, 'Bearer local-fixture-token')
  assert.equal(requests[0].payload.model, 'selected')
  assert.equal(requests[0].payload.reasoning_effort, 'high')
  assert.deepEqual(requests[0].payload.messages, input.messages)
  assert.deepEqual(manager.attempts(input.requestId)[0].usage, { input: 12, output: 3, total: 15 })
  assert.deepEqual(await manager.complete(input), response)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(JSON.stringify(db.list('harness.model.requests')), /local-fixture-token|写一份月报/)
})

test('P06 temporary refusal uses server minimum once, debits every transmission and resumes after reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-model-'))
  const path = join(dir, 'account.db')
  let db = new SqliteStore(path)
  t.after(() => {
    db.close()
    rmSync(path, { force: true })
    rmdirSync(dir)
  })
  const input = request()
  const ids = new Set<string>()
  input.beforeAttempt = id => { ids.add(id); return true }
  let clock = 100, sent = 0
  const options: ModelOptions = {
    authorize: () => true, now: () => clock, jitterMs: () => 0, deferRetry: true,
    isTemporaryRejection: refusalContract,
    fetch: async () => ++sent === 1 ? rejection() : success(),
  }
  let manager = new ModelManager(db, options)
  const wait = await manager.complete(input)
  assert.equal(wait.kind, 'unavailable')
  assert.equal(wait.retryAt, 8100)
  db.close()
  db = new SqliteStore(path)
  manager = new ModelManager(db, options)
  clock = 8099
  assert.equal((await manager.complete(input)).kind, 'unavailable')
  assert.equal((await manager.complete(request('same-endpoint'))).kind, 'unavailable')
  assert.equal(sent, 1)
  clock++
  assert.equal((await manager.complete(input)).kind, 'answer')
  assert.equal(sent, 2)
  assert.equal(ids.size, 2)
  assert.deepEqual(manager.attempts('r1').map(c => c.purpose), ['initial', 'retry'])
  assert.equal(manager.attempts('r1')[1].usage, undefined)
})

test('P06 repeated refusals stop, unknown status is not proof and revocation while waiting prevents the second send', async t => {
  for (const mode of ['refused', 'ambiguous', 'revoked', 'deadline']) {
    let clock = 0, allowed = true, sends = 0
    const manager: ModelManager = new ModelManager(store(t), {
      authorize: () => allowed, now: () => clock, jitterMs: () => 0,
      fetch: async () => { sends++; return rejection() },
      isTemporaryRejection: mode === 'ambiguous' ? undefined : refusalContract,
      sleep: async ms => { clock += ms; if (mode === 'revoked') allowed = false },
    })
    const input = request()
    if (mode === 'deadline') input.deadline = 7999
    const result = await manager.complete(input)
    assert.equal(result.kind, mode === 'ambiguous' ? 'unknown' : 'unavailable')
    assert.equal(sends, mode === 'refused' ? 2 : 1)
    assert.equal(clock, mode === 'refused' || mode === 'revoked' ? 8000 : 0)
  }
})

test('P06 switching incompatible effort waits for an explicit choice, never borrowing another model or key', async t => {
  const received: Record<string, unknown>[] = []
  const db = store(t)
  const manager = new ModelManager(db, {
    authorize: () => true,
    fetch: async (_, init) => { received.push(JSON.parse(String(init?.body))); return success() },
  })
  const input = request()
  assert.equal((await new ModelManager(db).complete(input)).kind, 'unavailable')
  input.config.supportedEfforts = ['medium']
  const blocked = await manager.complete(input)
  assert.equal(blocked.kind, 'unavailable')
  assert.deepEqual(blocked.choices, ['medium'])
  input.config.supportedEfforts = []
  assert.equal((await manager.complete(input)).kind, 'unavailable')
  input.config.allowOmitEffort = true
  assert.equal((await manager.complete(input)).kind, 'answer')
  assert.equal('reasoning_effort' in received[0], false)
  assert.equal(input.config.reasoningEffort, 'high')
  assert.equal((await manager.complete(request('other-task'))).kind, 'answer')
  assert.equal(received[1].reasoning_effort, 'high')
  const needsSecret = request('credential')
  needsSecret.config.credentialRef = 'revoked-binding'
  assert.equal((await manager.complete(needsSecret)).kind, 'unavailable')
  const scan = request('scan')
  scan.messages = [{ role: 'user', content: '原图', images: ['data:image/png;base64,YWJj'] }]
  assert.equal((await manager.complete(scan)).kind, 'unavailable')
  assert.equal(received.length, 2)
  assert.equal(checkModelConfig({ ...input.config, baseURL: 'http://example.org' })?.kind, 'unavailable')
  assert.equal(checkModelConfig({ ...input.config, baseURL: 'https://example.org/?key=test' })?.kind, 'unavailable')
})

test('Interrupted content is a draft, a further identical invocation or a different binding cannot resend', async t => {
  const db = store(t)
  let calls = 0
  const manager = new ModelManager(db, {
    authorize: () => true,
    fetch: async () => {
      calls++
      return stream([event({ content: '未完成的文本' })], false)
    },
  })
  const r = request()
  const result = await manager.complete(r)
  assert.equal(result.kind, 'unknown')
  assert.equal(result.draft, '未完成的文本')
  assert.equal(result.reference, 'job-5')
  assert.deepEqual(await manager.complete(r), result)
  r.config.model = 'not-approved'
  assert.equal((await manager.complete(r)).kind, 'invalid')
  assert.equal(calls, 1)
})

test('U198 authorized pure regeneration retains both attempts and the second failure cannot restart the allowance', async t => {
  let calls = 0
  const db = store(t)
  const options: ModelOptions = {
    authorize: () => true, allowRegeneration: req => req.purpose === 'summary',
    fetch: async () => { calls++; throw new Error('private transport details') },
  }
  const r = request()
  r.purpose = 'summary'
  r.regeneration = { scope: 'chapter3', inputVersion: 'src:4' }
  const manager = new ModelManager(db, options)
  const answer = await manager.complete(r)
  assert.equal(answer.kind, 'unknown')
  assert.equal(answer.possibleDuplicateCharge, true)
  assert.equal(calls, 2)
  assert.deepEqual(manager.attempts('r1').map(a => a.purpose), ['initial', 'regenerate'])
  assert.deepEqual(await new ModelManager(db, options).complete(r), answer)
  assert.deepEqual(await new ModelManager(db, options).complete({ ...r, requestId: 'after-handoff' }), answer)
  const changed = { ...r, requestId: 'again', messages: [{ role: 'user' as const, content: '不一致的输入' }] }
  assert.equal((await manager.complete(changed)).kind, 'invalid')
  assert.equal(calls, 2)
  assert.doesNotMatch(JSON.stringify(db.list('harness.model.requests')), /private transport details/)
})

test('Incomplete structured outputs never auto-continue or become verified objects', async t => {
  const manager = new ModelManager(store(t), {
    authorize: () => true, fetch: async () => success('[{"value":', 'length'),
  })
  const response = await manager.complete({ ...request(), outputFormat: 'json' })
  assert.equal(response.kind, 'invalid')
  assert.equal(response.callsMade, 1)
  const malformed = new ModelManager(store(t), {
    authorize: () => true, fetch: async () => success('not JSON'),
  })
  assert.equal((await malformed.complete({ ...request(), outputFormat: 'json' })).kind, 'invalid')
})

test('A trusted read can resolve the original job but mismatched and usage-only receipts do not fabricate completion', async t => {
  const db = store(t)
  const input = request()
  let sends = 0, checks = 0
  const manager = new ModelManager(db, {
    authorize: () => true,
    fetch: async () => { sends++; return stream([event({ content: '部分' })], false) },
    lookup: async (_, previous) => {
      checks++
      if (checks === 1) return { transmissionId: previous.transmissionId, providerId: 'other', answer: '不匹配' }
      if (checks === 2) return { transmissionId: previous.transmissionId, providerId: 'job-5', usage: { total: 25 } }
      return { transmissionId: previous.transmissionId, providerId: 'job-5', answer: '已取回原稿' }
    },
  })
  assert.equal((await manager.complete(input)).kind, 'unknown')
  const id = manager.attempts('r1')[0].transmissionId
  assert.equal((await manager.reconcile(input, id)).kind, 'unknown')
  assert.deepEqual(manager.attempts('r1')[0].usage, { total: 25 })
  const read = await manager.reconcile(input, id)
  assert.equal(read.kind, 'answer')
  assert.equal(read.text, '已取回原稿')
  assert.deepEqual(await manager.complete(input), read)
  assert.equal(sends, 1)
  assert.equal(checks, 3)
})

test('A reflected authorization token cannot escape through draft, response id, delta or journal', async t => {
  const db = store(t)
  const token = 'fixture-credential-123'
  const parts: string[] = []
  const manager = new ModelManager(db, {
    authorize: () => true, credential: () => token,
    fetch: async () => stream([event({ content: 'echo ' + token.slice(0, 12) }),
      event({ content: token.slice(12) }, 'stop')]),
  })
  const input = request()
  input.config.credentialRef = 'fixture'
  input.onDelta = delta => parts.push(delta)
  const result = await manager.complete(input)
  assert.equal(result.kind, 'unknown')
  assert.equal(parts.join(''), 'echo ')
  assert.ok(!JSON.stringify([result, db.list('harness.model.requests')]).includes(token))
})

test('Discarding an active request preserves its attempt but a late result never reconstructs deleted text', async t => {
  const db = store(t)
  let finish!: (value: Response) => void
  const latch = new Promise<Response>(resolve => { finish = resolve })
  let sends = 0
  const deltas: string[] = []
  const manager = new ModelManager(db, {
    authorize: () => true,
    fetch: async () => { sends++; return latch },
  })
  const input = request()
  input.onDelta = part => deltas.push(part)
  const active = manager.complete(input)
  assert.equal((await manager.complete(input)).kind, 'unknown')
  assert.equal(sends, 1)
  assert.equal(manager.discard(input.requestId), true)
  assert.equal(manager.discard(input.requestId), false)
  finish(success('已撤回正文'))
  assert.equal((await active).kind, 'unavailable')
  assert.deepEqual(deltas, [])
  assert.equal(manager.attempts(input.requestId)[0].status, 'ok')
  assert.equal((await manager.complete(input)).kind, 'unavailable')
  assert.doesNotMatch(JSON.stringify(db.list('harness.model.requests')), /已撤回正文/)
  assert.equal(sends, 1)
})

test('P35 an open, apparently empty delegated ledger prevents pure regeneration after a disconnect', async t => {
  const db = store(t)
  const gateway = new ProviderActionGateway(db, {
    authorize: () => true,
    execute: async () => { throw new Error('not expected') },
  })
  gateway.open('parent', { mode: 'dynamic', intercept: true, maxCalls: 1 })
  const manager = new ModelManager(db, {
    authorize: () => true, allowRegeneration: () => true,
    fetch: async () => { throw new Error('connection failed') },
  })
  const result = await manager.complete({
    ...request('parent'), regeneration: { scope: 'chapter', inputVersion: 'src.1' },
  })
  assert.equal(result.kind, 'unknown')
  assert.equal(result.callsMade, 1)
  assert.equal(gateway.inspect('parent').sealed, false)
})

test('Continuation is only for explicit length, removes the repeated seam and accounts for all requests', async t => {
  let attempts = 0
  const input = request()
  const manager = new ModelManager(store(t), {
    authorize: () => true,
    fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.reasoning_effort, 'high')
      if (attempts++ === 0) return success('第一章。第二章', 'length')
      assert.equal(body.messages.at(-2).content, '第一章。第二章')
      return success('第二章。第三章。')
    },
  })
  const answer = await manager.complete(input)
  assert.equal(answer.kind, 'answer')
  assert.equal(answer.text, '第一章。第二章。第三章。')
  assert.equal(answer.callsMade, 2)
  assert.equal(joinContinuation('已完成', '已完成'), '已完成')
  const repeated = new ModelManager(store(t), { authorize: () => true, fetch: async () => success('复制', 'length') })
  const halted = await repeated.complete(input)
  assert.equal(halted.kind, 'invalid')
  assert.equal(halted.draft, '复制')
  assert.equal(halted.callsMade, 2)
})

test('P38 streaming tool draft stays provisional until all IDs and arguments pass, even at byte boundaries', async t => {
  const r = request()
  r.tools = [tool]
  const provisional: string[] = []
  r.onDelta = text => provisional.push(text)
  const model = new ModelManager(store(t), {
    authorize: () => true,
    fetch: async () => stream([
      event({ content: '已发送' }),
      event({ tool_calls: [{ index: 0, id: 'abc', type: 'function', function: { name: 're', arguments: '{"file":' } }] }),
      event({ tool_calls: [{ index: 0, function: { name: 'ad', arguments: '"报告"}' } }] }),
      event({}, 'tool_calls'),
    ]),
  })
  const result = await model.complete(r)
  assert.equal(result.kind, 'tools')
  assert.deepEqual(result.calls, [{ id: 'abc', ref: tool.ref, args: { file: '报告' } }])
  assert.deepEqual(provisional, ['已发送'])
  assert.equal(result.draft, '已发送')
  const bad = new ModelManager(store(t), {
    authorize: () => true,
    fetch: async () => stream([
      event({ tool_calls: [0, 1].map(index => ({ index, id: 'same', function: { name: 'read', arguments: '{}' } })) }),
      event({}, 'tool_calls'),
    ]),
  })
  assert.equal((await bad.complete(r)).kind, 'invalid')
})

test('A truncated local tool suggestion is rebuilt as a complete call, never by joining partial JSON', async t => {
  let calls = 0
  const model = new ModelManager(store(t), {
    authorize: () => true,
    fetch: async (_, init) => {
      calls++
      const messages = JSON.parse(String(init?.body)).messages
      if (calls === 2) {
        assert.match(messages.at(-1).content, /未执行/)
        assert.doesNotMatch(JSON.stringify(messages), /broken/)
      }
      return stream([
        event({ tool_calls: [{ index: 0, id: 'temp', function: { name: 'read', arguments: '{"broken":' } }] }),
        event({}, 'length'),
      ])
    },
  })
  const r = request()
  r.tools = [tool]
  const answer = await model.complete(r)
  assert.equal(answer.kind, 'invalid')
  assert.equal(calls, 2)
  const malformed = request('invalid-history')
  malformed.messages = [{ role: 'tool', callId: 'old', content: 'ok' }]
  assert.equal((await model.complete(malformed)).kind, 'invalid')
  assert.equal(calls, 2)
})

test('P35 dynamic execution deduplicates before the external effect and sealed replays cannot spend a second permit', async t => {
  const db = store(t)
  let sends = 0
  const options: GatewayOptions = {
    authorize: (parent, call) => parent === 'p' && call.args.to === '甲',
    execute: async (_, call) => {
      sends++
      assert.notEqual(call.id, 'a')
      throw new Error('ack-lost')
    },
    inspect: (_, id) => ({ id, ref: 'mail.v1', status: 'succeeded', attempts: 1, receipt: 'delivered' }),
  }
  let gateway = new ProviderActionGateway(db, options)
  const call = { id: 'a', ref: 'mail.v1', args: { to: '甲', body: '年报', version: 12 } }
  gateway.open('p', { mode: 'dynamic', maxCalls: 1, intercept: true })
  const pending = gateway.propose('p', call)
  assert.equal((await gateway.propose('p', call)).status, 'unknown')
  assert.equal((await pending).status, 'unknown')
  assert.equal((await gateway.propose('p', { ...call, id: 'b', args: { to: '乙' } })).status, 'blocked')
  assert.equal((await gateway.propose('p', { ...call, id: 'c' })).status, 'blocked')
  assert.equal(gateway.inspect('p').sealed, false)
  gateway.seal('p')
  gateway = new ProviderActionGateway(db, options)
  assert.equal(gateway.reconcile('p').actions[0].result?.receipt, 'delivered')
  assert.equal((await gateway.propose('p', call)).receipt, 'delivered')
  assert.equal((await gateway.propose('p', { ...call, args: { to: '乙' } })).status, 'blocked')
  assert.equal(gateway.inspect('p').actions.length, 1)
  assert.throws(() => gateway.open('p', { mode: 'dynamic', maxCalls: 3, intercept: true }))
  assert.throws(() => gateway.open('insecure', { mode: 'dynamic', maxCalls: 1, intercept: false }))
  gateway.open('suggest', { mode: 'suggest' })
  assert.equal((await gateway.propose('suggest', call)).status, 'blocked')
  gateway.open('fixed', { mode: 'fixed', call })
  assert.equal((await gateway.propose('fixed', { ...call, args: { ...call.args, version: 13 } })).status, 'blocked')
  assert.equal(sends, 1)
})

test('Embedding requests carry just approved inputs and restore vector order by index', async t => {
  const db = store(t)
  let calls = 0
  const manager = new ModelManager(db, {
    authorizeEmbedding: () => true,
    fetch: async (url, init) => {
      calls++
      assert.match(String(url), /\/embeddings$/)
      assert.deepEqual(JSON.parse(String(init?.body)), { model: 'selected', input: ['甲', '乙'], dimensions: 2 })
      return Response.json({ data: [{ index: 1, embedding: [1, 2] }, { index: 0, embedding: [3, 4] }] })
    },
  })
  const { requestId, actorId, workId, config } = request()
  const response = await manager.embed({ requestId, actorId, workId, config, dimensions: 2, input: ['甲', '乙'] })
  assert.equal(response.kind, 'vectors')
  assert.deepEqual(response.vectors, [[3, 4], [1, 2]])
  assert.equal(calls, 1)
})

test('P35 dependencies resolve only against successful sibling actions, never a raw operation id', async t => {
  const submitted: Array<{ id: string; dependsOn?: string[] }> = []
  const gateway = new ProviderActionGateway(store(t), {
    authorize: () => true,
    execute: async (_, call) => {
      submitted.push(call)
      return { id: call.id, ref: call.ref, attempts: 1, status: 'succeeded', receipt: 'confirmed' }
    },
  })
  gateway.open('job', { mode: 'dynamic', intercept: true, maxCalls: 2 })
  const draft = { id: 'draft', ref: 'text', args: {} }
  const send = { id: 'send', ref: 'mail', args: {}, dependsOn: ['draft'] }
  assert.equal((await gateway.propose('job', send)).status, 'blocked')
  await gateway.propose('job', draft)
  assert.equal((await gateway.propose('job', { ...send, dependsOn: [submitted[0].id] })).status, 'blocked')
  assert.equal((await gateway.propose('job', send)).status, 'succeeded')
  assert.deepEqual(submitted[1].dependsOn, [submitted[0].id])
})

test('The local deterministic fixture makes no network call and honors attempt limits and cancellation', async t => {
  const db = store(t)
  const model = new ModelManager(db, { fetch: async () => { throw new Error('unexpected network') } })
  const r = request()
  r.config = { provider: 'deterministic', model: 'offline' }
  const stopped = await model.complete({ ...r, signal: AbortSignal.abort() })
  assert.equal(stopped.kind, 'unavailable')
  assert.equal((await model.complete({ ...r, beforeAttempt: () => false })).kind, 'unavailable')
  assert.equal(model.attempts('r1').length, 0)
  const answer = await model.complete(r)
  assert.equal(answer.kind, 'answer')
  assert.match(answer.text, /本地模拟/)
  const vector = await model.embed({ ...r, requestId: 'vec', input: ['甲'], dimensions: 4 })
  assert.equal(vector.kind, 'vectors')
  assert.equal(vector.vectors[0].length, 4)
})

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  AgentLoop, DirectedInbox, LoopGuard, ProgressManager, enterDelegation, singleWindow,
  type DirectedReply, type LoopOptions, type RuntimeResponse, type WaitCondition,
} from '../src/harness/runtime/index.ts'

import { ModelManager } from '../src/harness/model/index.ts'
import { ToolManager, createTextStats, type Tool, type ToolResponse } from '../src/harness/tools/index.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const request = { id: 'src/1', actorId: 'auditor', prompt: '核对甲表' }
const allow = () => true
const answer = (text: string) => ({ kind: 'answer' as const, text })
function database(t: TestContext, path?: string) {
  const db = new SqliteStore(path)
  t.after(() => db.close())
  return db
}

const wait: WaitCondition = {
  id: 'source-v2', revision: 2, responder: 'owner:reader', kind: 'material', subject: 'table-2026',
  fields: ['version'],
}
const reply: DirectedReply = {
  ...wait, channel: 'direct', outcome: 'satisfied', evidence: 'trusted-receipt', values: { version: '2' },
}

function gap(reason: string) {
  return Object.assign(new Error('secret-source-name'), {
    name: 'ContextUnavailable', gaps: [{ reason, blocking: true, id: 'secret-material-id' }],
  })
}

test('context gaps remain resumable, recheck permissions and never disclose restricted identifiers', async t => {
  const db = database(t)
  let reason = 'capacity', permitted = true, attempts = 0
  const loop = new AgentLoop(db, {
    authorize: ({ stage }) => stage !== 'model' || permitted,
    context: async s => {
      if (reason) throw gap(reason)
      return s.messages
    },
    model: () => { attempts++; return answer('完成') },
  })
  const first = await loop.run(request)
  assert.equal(first.status, 'waiting')
  assert.equal(first.waits[0].kind, 'context')
  assert.equal(first.step, 0)
  assert.doesNotMatch(JSON.stringify(first), /secret-/)
  reason = 'source-changed'
  assert.equal((await loop.resume(request.id)).waits[0].kind, 'authorization')
  reason = ''
  permitted = false
  assert.equal((await loop.resume(request.id)).reason, 'authorization')
  assert.equal(loop.guard.inspect(request.id).work.used.models, 0)
  assert.equal(attempts, 0)
  permitted = true
  assert.equal((await loop.resume(request.id)).text, '完成')
  assert.equal(attempts, 1)
})

test('last context check can block before sending but cannot erase a released model request', async t => {
  const db = database(t)
  let send = false
  const loop = new AgentLoop(db, {
    authorize: allow, meteredAdapter: true,
    model: input => {
      if (send) assert.equal(input.beforeAttempt('request-1'), true)
      throw gap('restricted')
    },
  })
  const before = await loop.run(request)
  assert.equal(before.waits[0].kind, 'authorization')
  assert.equal(before.modelRequest, undefined)
  assert.equal(loop.guard.inspect(request.id).work.used.models, 0)
  send = true
  const after = await loop.resume(request.id)
  assert.equal(after.waits[0].kind, 'model-receipt')
  assert.equal((await loop.resume(request.id)).modelRequest, after.modelRequest)
  assert.equal(loop.guard.inspect(request.id).work.used.models, 1)
})

test('AR01 P02 directed replies bypass neither request identity nor the current authority', async t => {
  const db = database(t)
  let calls = 0
  const options: LoopOptions = { authorize: allow, model: async input => {
    calls++
    assert.deepEqual(input.messages.map(m => m.content), [request.prompt])
    return answer('已核对')
  } }
  const loop = new AgentLoop(db, options)
  const [first, duplicate] = await Promise.all([loop.run(request), new AgentLoop(db, options).run(request)])
  assert.equal(first.status, 'answered')
  assert.equal(duplicate.runId, first.runId)
  assert.equal(calls, 1)
  assert.equal((await loop.run(request)).text, '已核对')
  await assert.rejects(loop.run({ ...request, prompt: '新指令' }), /Conflicting/)
  await assert.rejects(new AgentLoop(db, { model: options.model }).run(request), /Access denied/)
  assert.equal((await loop.run({ ...request, id: 'src/2', taskId: 'report' })).status, 'candidate')
  assert.equal(calls, 2)
  assert.equal(loop.guard.inspect(request.id).work.used.models, 1)
})

test('P03 AR01 early, observed, stale and conflicting receipts are distinct', async t => {
  const db = database(t)
  const inbox = new DirectedInbox(db)
  assert.equal(inbox.accept(request.id, { ...reply, channel: 'observation' }), 'ignored')
  assert.equal(inbox.accept(request.id, { ...reply, outcome: 'accepted' }), 'ignored')
  inbox.accept(request.id, { ...reply, responder: 'observer' })
  inbox.accept(request.id, { ...reply, revision: 1 })
  assert.equal(inbox.match(request.id, wait).status, 'missing')
  assert.equal(inbox.accept(request.id, reply), 'received')
  assert.equal(inbox.accept(request.id, { ...reply, evidence: 'second' }), 'duplicate')
  assert.equal(inbox.accept(request.id, { ...reply, values: { version: '3' } }), 'conflict')
  assert.equal(inbox.match(request.id, wait).status, 'conflict')
  inbox.decide(request.id, reply, 'verified')
  const bad = { ...reply, id: 'extra', values: { version: '2', send: 'yes' } }
  inbox.accept(request.id, bad)
  assert.equal(inbox.match(request.id, { ...wait, id: 'extra' }).status, 'conflict')

  const loop = new AgentLoop(db, { authorize: allow, model: ({ messages }) => messages.length === 1
    ? { kind: 'wait', waits: [wait] }
    : answer(messages.at(-1)!.content) })
  const done = await loop.run(request)
  assert.equal(done.status, 'answered')
  assert.equal(done.text, '{"version":"2"}')
  assert.equal(done.step, 2)
})

test('P03 AR08 waiting survives restart, matching each cause independently without reinjecting parent history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-runtime-'))
  const path = join(dir, 'account.db')
  let now = 100
  const opts: LoopOptions = {
    authorize: allow, now: () => now,
    model: ({ messages }) => messages.length === 2
      ? { kind: 'wait', waits: [wait, { ...wait, id: 'source-2' }] }
      : answer('ready'),
  }
  const db = database(t, path)
  const first = new AgentLoop(db, opts)
  const pending = await first.run({ ...request, history: [{ role: 'user', content: '父工作' }] })
  assert.equal(pending.status, 'waiting')
  const locked = first.pause(pending.id)
  const manual = locked.waits.find(w => w.kind === 'manual')!
  db.close()
  now += 2_000_000
  const loop = new AgentLoop(database(t, path), opts)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  loop.supply(request.id, { ...reply, id: 'source-2' })
  loop.supply(request.id, reply)
  loop.supply(request.id, reply)
  assert.deepEqual((await loop.resume(request.id)).waits, [manual])
  loop.supply(request.id, { ...manual, channel: 'direct', outcome: 'satisfied', evidence: 'resume' })
  const [done, second] = await Promise.all([loop.resume(request.id), loop.resume(request.id)])
  assert.equal(done.status, 'answered')
  assert.equal(done.runId, second.runId)
  assert.equal(done.messages.filter(m => m.content === '父工作').length, 1)
  assert.equal(done.messages.filter(m => m.content === '{"version":"2"}').length, 2)
  assert.equal(loop.guard.inspect(request.id).work.used.activeMs, 0)
})

test('Q07 model, embeddings, compression, tool attempts share original work and isolated batch counters', t => {
  const guard = new LoopGuard(database(t), () => 200)
  const ref = { runId: 'a', batchId: 'one', workId: 'w' }
  const sibling = { ...ref, runId: 'b' }
  const limits = { models: 3, tools: 1, activeMs: 200 }
  const plan = { batches: [{ id: 'one', limits }, { id: 'two', limits }], window: limits, deadline: 500 }
  guard.register('w', plan)
  assert.throws(() => guard.register('w', singleWindow(limits)), /already registered/)
  guard.open(ref, 120)
  assert.equal(guard.open(sibling), 80)
  assert.equal(guard.reserve(ref, 'embedding', 'vec').send, true)
  assert.equal(guard.reserve(sibling, 'embedding', 'vec').send, false)
  guard.reserve(sibling, 'compression', 'shorten')
  assert.equal(guard.reserve(ref, 'model', 'infer').send, true)
  assert.equal(guard.reserve(sibling, 'model', 'extra').reason, 'model-limit')
  guard.reserve(ref, 'tool', 'read1')
  assert.equal(guard.releaseUnsent(ref, 'read1', 'pre-transport rejection'), true)
  assert.equal(guard.releaseUnsent(ref, 'read1', 'duplicate'), false)
  assert.equal(guard.reserve(ref, 'tool', 'read1').send, false)
  assert.equal(guard.reserve(sibling, 'tool', 'read2').send, true)
  guard.close(ref)
  guard.close(sibling)
  assert.equal(guard.inspect('w').batches[1].used.models, 0)
  const attempt = { ...ref, runId: 'fresh' }
  guard.open(attempt)
  assert.equal(guard.reserve(attempt, 'model', 'fresh-after-restart').send, false)
  assert.equal(guard.inspect('w').work.used.models, 3)
  assert.throws(() => enterDelegation(['a', 'b'], 'a', 3), /Recursive/)
  assert.throws(() => enterDelegation(['a'], 'b', 1), /depth/)
})

test('AR04, AR05, HX06 no final tool after exhaustion or unverified fallback completion', async t => {
  const db = database(t)
  for (const kind of ['tools', 'empty']) {
    let calls = 0
    const loop = new AgentLoop(db, { authorize: allow, model: () => {
      calls++
      return kind === 'tools'
        ? { kind: 'tools', draft: '已提交', calls: [{ id: 'op1', ref: 'outlet', args: {} }] }
        : answer('  ')
    } })
    const result = await loop.run({ ...request, id: kind, limits: { models: 1 } })
    assert.equal(result.status, 'exhausted')
    assert.equal(result.text, '')
    assert.equal(result.operations.length, 0)
    assert.equal((await loop.resume(kind)).status, 'exhausted')
    assert.equal(calls, 1)
  }
  let verified = false
  const loop = new AgentLoop(db, {
    authorize: allow, model: () => answer('草稿'), validate: () => verified,
  })
  const pending = await loop.run({ ...request, taskId: 'task-1' })
  assert.equal(pending.text, '')
  assert.equal(pending.reason, 'needs-verification')
  verified = true
  assert.equal((await loop.resume(pending.id)).status, 'candidate')
  assert.equal(loop.guard.inspect(request.id).work.used.models, 1)
})

test('AR07 accept follow-up once, preserve the stopped window, ignore a stale cancellation', async t => {
  const db = database(t)
  const gate = deferred<RuntimeResponse>()
  const started = deferred<void>()
  let invocations = 0
  const loop = new AgentLoop(db, { authorize: allow, model: async () => {
    invocations++
    if (invocations === 1) { started.resolve(); return gate.promise }
    return answer('明细')
  } })
  const running = loop.run(request)
  await started.promise
  const old = loop.get(request.id)!
  const input = { id: 'next', text: '整理明细' }
  assert.equal(loop.submit(request.id, input), 'accepted')
  loop.stop(request.id, old.runId)
  assert.equal(loop.submit(request.id, input), 'duplicate')
  assert.equal((await running).status, 'stopped')
  gate.resolve(answer('迟到'))
  await setImmediate()
  assert.equal(loop.get(request.id)?.text, '')
  assert.equal(loop.get(request.id)?.draft, '迟到')
  const follow = { id: 'next-1', actorId: 'auditor' }
  assert.equal((await loop.followUp(request.id, input.id, follow)).text, '明细')
  assert.equal((await loop.followUp(request.id, input.id, follow)).text, '明细')
  await assert.rejects(loop.followUp(request.id, input.id, { ...follow, id: 'other' }))
  assert.equal(invocations, 2)
  assert.equal(loop.stop(follow.id, old.runId).status, 'answered')
})

test('P06 authorization loss, provider uncertainty and task-local model changes', async t => {
  let allowed = false
  const loop = new AgentLoop(database(t), {
    authorize: ({ stage }) => stage !== 'answer' || allowed,
    model: ({ modelId }) => modelId === 'B' ? answer('B') : modelId === 'lost'
      ? { kind: 'unknown', draft: '片段' } : { kind: 'unavailable', reason: 'unavailable' },
  })
  const a = await loop.run({ ...request, modelId: 'A' })
  assert.equal(a.status, 'waiting')
  loop.selectModel(a.id, 'B')
  assert.equal((await loop.resume(a.id)).reason, 'authorization')
  allowed = true
  assert.equal((await loop.resume(a.id)).text, 'B')
  const missing = await loop.run({ ...request, id: 'other', modelId: 'lost' })
  assert.equal(missing.status, 'waiting')
  assert.throws(() => loop.selectModel(missing.id, 'B'))
  assert.equal((await loop.resume(missing.id)).modelRequest, missing.modelRequest)
  loop.reconcileModel(missing.id, missing.modelRequest!, { receipt: 'provider', text: '核实结果' })
  assert.equal((await loop.resume(missing.id)).text, '核实结果')
  assert.equal(loop.guard.inspect(missing.id).work.used.models, 1)
})

test('HX07 AR03 progress is audience-specific, has an independent clock and never resends unknown effects', async t => {
  let now = 1
  let revoked = false
  const reports = new ProgressManager(database(t), {
    audiences: () => ['public', 'private', 'not-allowed'],
    visibility: (_, audience) => audience === 'public' ? 'status' : audience === 'private' && !revoked ? 'detail' : 'none',
    now: () => now,
  })
  const fact = { workId: 'w', factId: 'file', revision: 1, kind: 'receipt' as const, status: 'available', detail: '金额' }
  const [a, b] = reports.record(fact)
  assert.deepEqual(reports.record(fact), [])
  assert.equal(reports.list('public')[0].detail, undefined)
  assert.equal(reports.list('private')[0].detail, '金额')
  assert.deepEqual(reports.list('not-allowed'), [])
  let sent = 0
  const send = async () => { sent++; return undefined }
  assert.equal(await reports.deliver(a, send), 'checking')
  assert.equal(await reports.deliver(a, send), 'checking')
  assert.equal(reports.reconcile(a, { received: '1' }), 'sent')
  revoked = true
  assert.equal(await reports.deliver(b, send), 'withheld')
  assert.equal(sent, 1)
  now += 10
  assert.deepEqual(reports.record({ ...fact, factId: 'early', kind: 'periodic' }, 20), [])
  now += 10
  assert.equal(reports.record({ ...fact, factId: 'due', kind: 'periodic' }, 20).length, 1)
})

function outlet(execute: Tool['execute']): Tool {
  return {
    service: 'test', bindingRef: 'sender-A', name: 'publish', description: 'Test outlet',
    effect: 'external', recoverable: true, version: '1.0.0',
    inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'], additionalProperties: false },
    execute,
  }
}

test('AR02 AR06 AR10 P38 binding of approvals, draft suppression, filter rejection and exactly one real test effect', async t => {
  for (const mode of ['replace', 'deny', 'allow'] as const) {
    const db = database(t)
    const recipients: string[] = []
    const tools = new ToolManager(db, {
      authorize: allow, filters: [() => mode === 'replace' ? { type: mode, args: { to: '乙' } } : { type: mode }],
    })
    const ref = tools.register(outlet(({ to }) => {
      recipients.push(String(to))
      return { outcome: 'committed', receipt: 'provider-1', output: 'success' }
    }))
    const options: LoopOptions = {
      tools, authorize: allow,
      model: ({ messages }) => messages.length === 1
        ? { kind: 'tools', calls: [{ ref, id: 'provider-id', args: { to: '甲' } }], draft: '已发送' }
        : answer('核实完成'),
    }
    const loop = new AgentLoop(db, options)
    const pending = await loop.run({ ...request, taskId: 'task-1' })
    assert.equal(pending.status, 'waiting')
    assert.equal(pending.text, '')
    assert.equal(pending.draft, '已发送')
    assert.equal(recipients.length, 0)
    const check = pending.waits[0]
    assert.equal(check.kind, 'approval')
    assert.equal(loop.supply(request.id, { ...check, channel: 'direct', outcome: 'satisfied', evidence: 'old' }), 'ignored')
    assert.throws(() => loop.approve(request.id, check.id, 'stale'), /digest/)
    const successor = new AgentLoop(db, options)
    successor.approve(request.id, check.id, check.subject)
    const [resumed] = await Promise.all([successor.resume(request.id), loop.resume(request.id)])
    assert.equal(resumed.status, mode === 'allow' ? 'candidate' : 'waiting')
    assert.deepEqual(recipients, mode === 'allow' ? ['甲'] : [])
    assert.equal(resumed.text, mode === 'allow' ? '核实完成' : '')
    assert.equal(successor.guard.inspect(request.id).work.used.tools, recipients.length)
    if (mode === 'allow') assert.equal(resumed.operations[0].result?.receipt, 'provider-1')
  }
})

test('AR07 stopping during export preserves late receipts and does not run the next send', async t => {
  const db = database(t)
  const gate = deferred<ToolResponse>()
  const started = deferred<void>()
  const tools = new ToolManager(db, { authorize: allow, preapproved: allow })
  const recipients: string[] = []
  const ref = tools.register(outlet(({ to }) => {
    recipients.push(String(to))
    started.resolve()
    return gate.promise
  }))
  const progress = new ProgressManager(db, { audiences: () => ['owner'], visibility: () => 'detail' })
  const loop = new AgentLoop(db, {
    tools, authorize: allow, progress,
    model: () => ({ kind: 'tools', calls: [
      { id: 'export', ref, args: { to: 'draft' } }, { id: 'send', ref, args: { to: '甲' } },
    ] }),
  })
  const run = loop.run({ ...request, taskId: 'report' })
  await started.promise
  loop.stop(request.id)
  assert.equal((await run).status, 'stopped')
  gate.resolve({ outcome: 'committed', receipt: 'export-1', output: 'candidate' })
  await setImmediate()
  loop.refresh(request.id)
  const state = loop.refresh(request.id)
  assert.equal(state.status, 'stopped')
  assert.equal(state.operations[0].result?.receipt, 'export-1')
  assert.deepEqual(recipients, ['draft'])
  assert.equal(progress.list('owner').filter(f => f.resultRef === 'export-1').length, 1)
})

test('HX05 pending writes are never replayed, independent reads can still finish', async t => {
  const db = database(t)
  const tools = new ToolManager(db, { authorize: allow, preapproved: allow })
  let calls = 0
  const ref = tools.register(outlet(() => {
    calls++
    return calls === 1 ? { outcome: 'unknown' } : { outcome: 'committed', receipt: 'second' }
  }))
  const stats = tools.register(createTextStats())
  const opts: LoopOptions = { authorize: allow, tools, model: ({ messages }) => messages.length === 1
    ? { kind: 'tools', calls: [
      { ref, id: 'a', args: { to: '甲' } },
      { ref, id: 'b', args: { to: '乙' }, dependsOn: ['a'] },
      { ref: stats, id: 'c', args: { text: 'read' } },
    ] } : answer('done') }
  const first = new AgentLoop(db, opts)
  const waiting = await first.run({ ...request, taskId: 't' })
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.operations[2].result?.status, 'succeeded')
  const next = new AgentLoop(db, opts)
  assert.equal((await next.resume(request.id)).status, 'waiting')
  assert.equal(calls, 1)
  const item = waiting.operations[0].result!
  const proof = {
    operationId: item.id, effectId: item.effectId!, digest: item.digest!, ref: item.ref,
    receipt: 'first', outcome: 'committed' as const, output: 'already received',
  }
  assert.throws(() => next.reconcile(request.id, { ...proof, digest: 'bad' }), /Unverified/)
  next.reconcile(request.id, proof)
  next.reconcile(request.id, proof)
  const done = await next.resume(request.id)
  assert.equal(done.status, 'candidate')
  assert.equal(calls, 2)
  assert.equal(done.operations[1].result?.receipt, 'second')
  assert.deepEqual(done.messages.filter(msg => msg.role === 'tool').map(msg => msg.callId), ['a', 'b', 'c'])
})

test('tool attempt budget counts provider retries and blocks unchanged failures even with new call ids', async t => {
  const db = database(t)
  const tools = new ToolManager(db, { authorize: allow, maxRetries: 1, sleep: async () => {} })
  const attempts: number[] = []
  const ref = tools.register({
    ...createTextStats(),
    execute: (_args, ctx) => {
      attempts.push(ctx.attempt)
      return { code: 'BUSY', outcome: 'not_started', retryable: true }
    },
  })
  const loop = new AgentLoop(db, { authorize: allow, tools, model: ({ requestId }) => ({
    kind: 'tools', calls: [{ id: requestId, ref, args: { text: 'same' } }],
  }) })
  const result = await loop.run(request)
  assert.deepEqual(attempts, [1, 2])
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'invalid-or-repeated-tool')
  assert.equal(loop.guard.inspect(request.id).work.used.tools, 2)
})

test('AR02 a whole response with broken dependency or duplicate ids cannot release a partial write', async t => {
  const db = database(t)
  const tools = new ToolManager(db, { authorize: allow, preapproved: allow })
  let calls = 0
  const ref = tools.register(outlet(() => {
    calls++
    return { outcome: 'committed', receipt: 'unexpected' }
  }))
  for (const id of ['duplicate', 'missing-id']) {
    const loop = new AgentLoop(db, { authorize: allow, tools, model: () => ({
      kind: 'tools', calls: [
        { id: 'call', ref, args: { to: '甲' } },
        { id: id === 'duplicate' ? 'call' : 'second', ref, args: { to: '乙' }, dependsOn: ['unknown'] },
      ],
    }) })
    assert.equal((await loop.run({ ...request, id, taskId: 't' })).status, 'failed')
  }
  assert.equal(calls, 0)
})

test('real ModelManager + AgentLoop + ToolManager: deterministic two-round read with stable references', async t => {
  const db = database(t)
  const tools = new ToolManager(db, { authorize: allow })
  const ref = tools.register(createTextStats())
  const api = new ModelManager(db, { simulate: ({ messages }) => {
    const last = messages.at(-1)!
    if (last.role === 'user') return [{ id: 'provider-call', ref, args: { text: '年报' } }]
    assert.equal(last.role, 'tool')
    assert.equal(last.callId, 'provider-call')
    return '字数 ' + JSON.parse(last.content).output.characters
  } })
  const loop = new AgentLoop(db, {
    authorize: allow, tools, meteredAdapter: true,
    model: input => api.complete({
      ...input, config: { provider: 'deterministic', model: 'fixture' },
      tools: [tools.load({ runId: input.runId, actorId: input.actorId, taskId: input.taskId ?? input.workId, main: true }, ref)],
    }),
  })
  const result = await loop.run(request)
  assert.equal(result.text, '字数 2')
  assert.deepEqual(result.modelRequests.map(r => api.attempts(r).length), [1, 1])
  assert.equal(loop.guard.inspect(request.id).work.used.models, 2)
  assert.equal(loop.guard.inspect(request.id).work.used.tools, 1)
  assert.equal((await loop.run(request)).text, result.text)
  assert.equal(loop.guard.inspect(request.id).work.used.models, 2)
})

test('P06 real ModelManager defers a documented refusal, retries once under the same request after 8s', async t => {
  const db = database(t)
  let now = 100
  let calls = 0
  const api = new ModelManager(db, {
    deferRetry: true, now: () => now, jitterMs: () => 0,
    authorize: allow, isTemporaryRejection: () => true,
    fetch: async () => {
      calls++
      return Response.json({ error: { accepted: false } }, { status: 429, headers: { 'retry-after': '8' } })
    },
  })
  const options: LoopOptions = {
    now: () => now, meteredAdapter: true, authorize: allow,
    model: input => api.complete({ ...input, config: {
      provider: 'openai-compatible', baseURL: 'http://127.0.0.1:1234/v1', model: 'fixture',
    } }),
  }
  const loop = new AgentLoop(db, options)
  const result = await loop.run(request)
  assert.equal(result.retryAt, now + 8000)
  assert.equal(calls, 1)
  const next = new AgentLoop(db, options)
  now += 7999
  assert.equal((await next.resume(request.id)).status, 'waiting')
  assert.equal(calls, 1)
  now++
  const retried = await next.resume(request.id)
  assert.equal(retried.status, 'waiting')
  assert.equal(retried.retryAt, undefined)
  assert.equal(calls, 2)
  assert.equal(retried.modelRequests.length, 1)
  assert.deepEqual(api.attempts(result.modelRequests[0]).map(log => log.purpose), ['initial', 'retry'])
  now += 10000
  await next.resume(request.id)
  assert.equal(calls, 2)
  assert.equal(next.guard.inspect(request.id).work.used.models, 2)
})

test('interruption before response, resumed by a second host, never acquires a fresh generation request', async t => {
  const db = database(t)
  const gate = deferred<RuntimeResponse>()
  const started = deferred<void>()
  let calls = 0
  const options: LoopOptions = { authorize: allow, model: async () => {
    calls++
    started.resolve()
    return gate.promise
  } }
  const loop = new AgentLoop(db, options)
  const run = loop.run(request)
  await started.promise
  const active = loop.get(request.id)!
  const next = new AgentLoop(db, options)
  next.recover(request.id, active.runId)
  assert.equal((await next.resume(request.id)).status, 'waiting')
  gate.resolve(answer('late verified text'))
  await run
  const done = await next.resume(request.id)
  assert.equal(done.status, 'answered')
  assert.equal(done.text, 'late verified text')
  assert.equal(calls, 1)
  assert.equal(loop.stop(request.id, active.runId).status, 'answered')
})

test('actual tool discovery loads only the selected definition before invocation', async t => {
  const db = database(t)
  const tools = new ToolManager(db, { authorize: allow })
  const ref = tools.register(createTextStats())
  const published: string[][] = []
  const api = new ModelManager(db, { simulate: ({ messages, tools: definitions }) => {
    published.push(definitions!.map(d => d.name))
    const lookup = definitions!.find(t => t.name === 'find_tool')!.ref
    const last = messages.at(-1)!
    if (last.role === 'user') return [{ id: 'discover', ref: lookup, args: { query: 'text_stats' } }]
    const result = JSON.parse(last.content)
    if (last.callId === 'discover') {
      assert.equal(result.output[0].ref, ref)
      return [{ id: 'load', ref: lookup, args: { ref } }]
    }
    if (last.callId === 'load') return [{ id: 'count', ref, args: { text: '中文' } }]
    return String(result.output.characters)
  } })
  const loop = new AgentLoop(db, {
    authorize: allow, tools, meteredAdapter: true,
    model: input => {
      const ctx = { runId: input.runId, actorId: input.actorId, taskId: input.workId, main: true }
      return api.complete({
        ...input, config: { provider: 'deterministic', model: 'test' },
        tools: tools.definitions(ctx, tools.selected(ctx).map(d => d.ref)),
      })
    },
  })
  const done = await loop.run(request)
  assert.equal(done.text, '2')
  assert.deepEqual(published, [
    ['find_tool'], ['find_tool'], ['find_tool', 'text_stats'], ['find_tool', 'text_stats'],
  ])
  assert.equal(loop.guard.inspect(request.id).work.used.tools, 3)
})

test('replayed direct answers cannot satisfy a second question, even across an automatic wake', async t => {
  const db = database(t)
  const loop = new AgentLoop(db, { authorize: allow, model: () => ({ kind: 'wait', waits: [wait] }) })
  await loop.run(request)
  loop.supply(request.id, reply)
  const repeated = await loop.resume(request.id)
  assert.equal(repeated.reason, 'replayed-wait')
  assert.equal(repeated.step, 2)
})

test('a failed follow-up admission preserves the queued request for an authorized caller', async t => {
  const db = database(t)
  const loop = new AgentLoop(db, {
    authorize: ({ state }) => state.actorId !== 'visitor', model: () => answer('done'),
  })
  await loop.run(request)
  assert.equal(loop.submit(request.id, { id: 'follow', text: '第二件事' }), 'queued')
  await assert.rejects(loop.followUp(request.id, 'follow', { id: 'bad', actorId: 'visitor' }), /denied/)
  assert.equal(loop.get(request.id)?.inputs.length, 1)
  assert.equal(loop.get('bad'), undefined)
  const next = await loop.followUp(request.id, 'follow', { id: 'next', actorId: 'auditor' })
  assert.equal(next.messages[0].content, '第二件事')
  assert.equal(loop.get(request.id)?.inputs.length, 0)
})

test('independent reads overlap, arrival order cannot reorder provider call results and writes serialize', async t => {
  const db = database(t)
  const tools = new ToolManager(db, { authorize: allow, preapproved: allow })
  const inFlight: string[] = []
  const trace: string[] = []
  const both = deferred<void>()
  const read = tools.register({
    ...createTextStats(),
    async execute({ text }) {
      const part = String(text)
      trace.push('begin-' + part)
      inFlight.push(part)
      if (inFlight.length === 2) both.resolve()
      await both.promise
      if (part === 'A') await setImmediate()
      inFlight.splice(inFlight.indexOf(part), 1)
      trace.push('end-' + part)
      return { output: part }
    },
  })
  const write = tools.register(outlet(async ({ to }) => {
    trace.push('begin-' + String(to))
    await setImmediate()
    trace.push('end-' + String(to))
    return { outcome: 'committed', receipt: String(to) }
  }))
  const loop = new AgentLoop(db, {
    tools, authorize: allow,
    model: ({ messages }) => messages.length > 1 ? answer('done') : {
      kind: 'tools', calls: [
        { ref: read, id: 'A', args: { text: 'A' } },
        { ref: read, id: 'B', args: { text: 'B' } },
        { ref: write, id: 'C', args: { to: 'C' }, dependsOn: ['A', 'B'] },
        { ref: write, id: 'D', args: { to: 'D' } },
      ],
    },
  })
  const done = await loop.run({ ...request, taskId: 't', limits: { activeMs: 10000 } })
  assert.equal(done.status, 'candidate')
  assert.deepEqual(trace, ['begin-A', 'begin-B', 'end-B', 'end-A', 'begin-C', 'end-C', 'begin-D', 'end-D'])
  assert.deepEqual(done.messages.filter(m => m.role === 'tool').map(m => m.callId), ['A', 'B', 'C', 'D'])
})

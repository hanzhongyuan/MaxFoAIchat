import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ModelManager, ProviderActionGateway, type ModelRequest } from '../src/harness/model/index.ts'
import { AgentLoop, ProgressManager } from '../src/harness/runtime/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function disk(t: TestContext) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'handoff-'))
  const path = join(directory.path, 'account.db')
  let db = new SqliteStore(path)
  t.after(() => { db.close(); directory.remove() })
  return { db, reopen() { db.close(); return db = new SqliteStore(path) } }
}

test('HX06 · 最后一轮移交后收到旧回执，不能追加预算或把耗尽记成已交付', async t => {
  const store = disk(t)
  const request = { id: 'report', actorId: 'writer', taskId: 'chapter', prompt: '核对后交给甲',
    limits: { models: 2, tools: 2 } }
  const calls: string[] = []
  const recipients: string[] = []
  function open(db: SqliteStore, replacement: boolean) {
    const tools = new ToolManager(db, { authorize: () => true, preapproved: () => true })
    const ref = tools.register({
      service: 'test', bindingRef: 'sender', name: 'mail', description: '模拟收件', version: '1.0.0',
      effect: 'external', recoverable: true,
      inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
      execute(args) { recipients.push(String(args.to)); return { outcome: 'unknown' } },
    })
    const progress = new ProgressManager(db, { audiences: () => ['owner'], visibility: () => 'detail' })
    const loop = new AgentLoop(db, {
      tools, progress, authorize: () => true,
      model: replacement ? () => {
        calls.push('replacement')
        return { kind: 'tools', draft: '已全部交付', calls: [{ id: 'extra', ref, args: { to: '乙' } }] }
      } : () => {
        calls.push('original')
        return { kind: 'tools', calls: [{ id: 'send', ref, args: { to: '甲' } }] }
      },
    })
    return { loop, progress }
  }
  const initial = await open(store.db, false).loop.run(request)
  assert.equal(initial.status, 'waiting')
  const op = initial.operations[0].result!
  assert.equal(op.status, 'unknown')
  const proof = { operationId: op.id, effectId: op.effectId!, ref: op.ref, digest: op.digest!,
    receipt: 'receipt-A', outcome: 'committed' as const }
  const next = open(store.reopen(), true)
  assert.equal((await next.loop.resume(request.id)).status, 'waiting')
  assert.deepEqual(calls, ['original'])
  next.loop.reconcile(request.id, proof)
  const result = await next.loop.resume(request.id)
  assert.equal(result.status, 'exhausted')
  assert.equal(result.reason, 'model-limit')
  assert.equal(result.text, '')
  assert.equal(result.operations.length, 1)
  const { loop, progress } = open(store.reopen(), true)
  loop.reconcile(request.id, proof)
  assert.equal((await loop.resume(request.id)).status, 'exhausted')
  assert.equal((await loop.run(request)).status, 'exhausted')
  const budget = loop.guard.inspect(request.id)
  assert.equal(budget.work.used.models, 2)
  assert.equal(budget.work.used.tools, 1)
  assert.deepEqual(calls, ['original', 'replacement'])
  assert.deepEqual(recipients, ['甲'])
  const reports = progress.list('owner', request.id)
  assert.equal(reports.filter(item => item.kind === 'receipt' && item.resultRef === proof.receipt).length, 1)
  assert.deepEqual(reports.filter(item => item.kind === 'exception').map(item => item.status), ['exhausted'])
  assert.ok(!reports.some(item => item.kind === 'finished'))
})

test('HX13 · 返回调用号前断流，换适配器后只查原父请求，迟到回执不重新发送', async t => {
  const store = disk(t)
  const parent = 'annual'
  const mail = { ref: 'test.mail', name: 'mail', description: '模拟发信', inputSchema: { type: 'object' } }
  const first = { id: '1', ref: mail.ref, args: { to: '甲', text: '年报第 3 版' } }
  const request: ModelRequest = {
    requestId: parent, workId: 'report', actorId: 'writer', tools: [mail],
    messages: [{ role: 'user', content: '只发一份给甲' }],
    config: { provider: 'openai-compatible', model: 'fixture', stream: true, baseURL: 'http://127.0.0.1:1/v1' },
  }
  const recipients: string[] = []
  const decisions: string[] = []
  const original = new ProviderActionGateway(store.db, {
    authorize: (id, call) => id === parent && call.args.to === '甲' && call.args.text === first.args.text,
    execute: async (_, call) => { recipients.push(String(call.args.to)); throw new Error('回执未到') },
  })
  original.open(parent, { mode: 'dynamic', maxCalls: 1, intercept: true })
  const send = t.mock.fn(async () => {
    for (const call of [first, { ...first, id: '2', args: { ...first.args, to: '乙' } }, { ...first, id: '3' }]) {
      decisions.push((await original.propose(parent, call)).status)
    }
    const delta = { tool_calls: [{ index: 0, function: { name: 'mail', arguments: '{"to":' } }] }
    const event = { id: 'remote-1', choices: [{ delta }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const model = new ModelManager(store.db, { authorize: () => true, fetch: send })
  const lost = await model.complete(request)
  assert.equal(lost.kind, 'unknown')
  assert.deepEqual(decisions, ['unknown', 'blocked', 'blocked'])
  const [attempt] = model.attempts(parent)
  assert.equal(attempt.providerId, 'remote-1')
  const claimed = original.seal(parent)
  assert.equal(claimed.actions.length, 1)
  const id = claimed.actions[0].operationId
  const db = store.reopen()
  let received = false
  const replacementSend = t.mock.fn(async () => { throw new Error('不允许重发') })
  const gateway = new ProviderActionGateway(db, {
    authorize: () => true, execute: replacementSend,
    inspect: (owner, op) => owner === parent && op === id && received
      ? { id, ref: mail.ref, attempts: 1, status: 'succeeded', receipt: 'mail-A' } : undefined,
  })
  const adapter = new ModelManager(db, {
    authorize: () => true, fetch: replacementSend,
    lookup: async (_, call) => received && call.transmissionId === attempt.transmissionId
      ? { transmissionId: call.transmissionId, providerId: 'remote-1', answer: '已核实甲的回执' } : undefined,
  })
  assert.deepEqual(await adapter.complete(request), lost)
  assert.deepEqual(gateway.reconcile(parent), claimed)
  assert.equal((await gateway.propose(parent, first)).status, 'unknown')
  received = true
  for (let i = 0; i < 2; i++) {
    const log = gateway.reconcile(parent)
    assert.deepEqual(log.actions.map(action => [action.operationId, action.result?.receipt]), [[id, 'mail-A']])
    assert.equal((await gateway.propose(parent, first)).receipt, 'mail-A')
    const response = await adapter.reconcile(request, attempt.transmissionId)
    assert.equal(response.kind, 'answer')
    assert.equal(response.text, '已核实甲的回执')
  }
  gateway.open('fixed', { mode: 'fixed', call: first })
  assert.equal((await gateway.propose('fixed', { ...first, args: { ...first.args, text: '改稿' } })).status, 'blocked')
  assert.throws(() => gateway.open('observe', { mode: 'dynamic', intercept: false, maxCalls: 1 }), /interception/)
  assert.equal(adapter.attempts(parent).length, 1)
  assert.equal(send.mock.callCount(), 1)
  assert.equal(replacementSend.mock.callCount(), 0)
  assert.deepEqual(recipients, ['甲'])
})

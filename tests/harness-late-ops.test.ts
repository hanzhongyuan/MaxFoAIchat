import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { AgentLoop, ProgressManager, type RuntimeOperation } from '../src/harness/runtime/index.ts'
import { mergeResult, toolContext } from '../src/harness/runtime/operations.ts'
import { ToolManager, type ToolResponse } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

for (const effect of ['write', 'external'] as const) {
  test(`a replacement tool port cannot settle ${effect} operations with a blank receipt`, () => {
    const op: RuntimeOperation = {
      id: 'op', step: 1, stage: 'executing', effect, call: { id: 'provider', ref: 'outlet', args: {} },
    }
    const result = { id: op.id, ref: op.call.ref, attempts: 1, status: 'succeeded' as const, receipt: ' \t\u3000' }
    assert.throws(() => mergeResult(op, result), /receipt/i)
    assert.equal(op.stage, 'executing')
    assert.equal(op.result, undefined)
  })
}

async function stopDuringCall(t: TestContext, effect: 'read' | 'external') {
  const db = new SqliteStore()
  t.after(() => db.close())
  const started = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<ToolResponse>()
  const tools = new ToolManager(db, { authorize: () => true, preapproved: () => true })
  const progress = new ProgressManager(db, { audiences: () => ['owner'], visibility: () => 'detail' })
  let calls = 0
  const ref = tools.register({
    service: 'test', bindingRef: 'account', name: 'export_report', version: '1.0.0', description: 'Export',
    effect, recoverable: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => { calls++; started.resolve(); return reply.promise },
  })
  const loop = new AgentLoop(db, {
    tools, progress, authorize: () => true, model: () => ({ kind: 'tools', calls: [{ id: 'export', ref, args: {} }] }),
  })
  const id = 'run'
  const running = loop.run({ id, actorId: 'actor', taskId: 'task', prompt: '导出' })
  await started.promise
  loop.stop(id)
  assert.equal((await running).status, 'stopped')
  await setImmediate()
  const stopped = loop.refresh(id)
  const result = stopped.operations[0].result!
  assert.equal(result.stopped, true)
  assert.equal(result.status, effect === 'read' ? 'cancelled' : 'unknown')
  const finish = async () => {
    reply.resolve({ outcome: 'committed', receipt: effect === 'read' ? undefined : 'export-1', output: 'report' })
    await setImmediate()
    assert.equal(calls, 1)
  }
  return { loop, tools, progress, id, result, finish, ctx: toolContext(stopped) }
}

test('AR07 a locally stopped read can still report its original result once', async t => {
  const { loop, progress, id, finish } = await stopDuringCall(t, 'read')
  await finish()
  loop.refresh(id)
  const state = loop.refresh(id)
  assert.equal(state.status, 'stopped')
  assert.equal(state.operations[0].result?.output, 'report')
  assert.equal(progress.list('owner').filter(row => row.kind === 'receipt' && row.status === 'succeeded').length, 1)
})

test('an in-flight reply cannot overwrite sealed non-execution after stopping an external operation', async t => {
  const { loop, tools, progress, id, result, finish, ctx } = await stopDuringCall(t, 'external')
  const proof = {
    operationId: result.id, effectId: result.effectId!, ref: result.ref, digest: result.digest!,
    outcome: 'not_started' as const, sealed: true, receipt: 'sealed-1',
  }
  const confirmed = loop.reconcile(id, proof).operations[0].result!
  assert.equal(confirmed.status, 'cancelled')
  assert.equal(confirmed.receipt, 'sealed-1')
  await finish()
  const state = loop.refresh(id)
  assert.equal(state.status, 'stopped')
  assert.equal(state.operations[0].result?.receipt, 'sealed-1')
  assert.equal(tools.inspect(ctx, result.id)?.receipt, 'sealed-1')
  assert.equal(progress.list('owner').some(row => row.resultRef === 'export-1'), false)
})

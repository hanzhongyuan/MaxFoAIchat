import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { AgentLoop } from '../src/harness/runtime/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const request = { id: 'approval-gap', actorId: '甲', taskId: 'chapter3', main: true, purpose: 'report',
  prompt: '发给丙', limits: { models: 2, tools: 3 } }
const sender = { ...request, runId: 'recovery' }
const allow = { authorize: () => true }

async function approveOriginal(t: TestContext) {
  const runtime = new SqliteStore()
  t.after(() => runtime.close())
  const sent: string[] = []
  function connect(db: SqliteStore, preapproved: boolean) {
    const tools = new ToolManager(db, { ...allow, preapproved: () => preapproved })
    const ref = tools.register({ name: 'send', service: 'fixture', bindingRef: 'outbox', version: '1',
      description: '交付段落', effect: 'external', recoverable: true,
      inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
      execute(_, ctx) { sent.push(ctx.effectId); return { outcome: 'unknown' } } })
    const loop = new AgentLoop(runtime, { ...allow, tools, model: ({ messages }) =>
      messages.some(m => m.role === 'tool') ? { kind: 'answer', text: '已交付' }
        : { kind: 'tools', calls: [{ id: 'mail', ref, args: { to: '丙' } }] } })
    return { tools, ref, loop }
  }
  const origin = connect(runtime, false)
  const waiting = await origin.loop.run(request)
  assert.equal(waiting.reason, 'tool-approval')
  const [op] = waiting.operations
  assert.ok(op.result?.effectId && op.result.digest)
  const { effectId, digest } = op.result
  const approved = origin.loop.approve(request.id, op.id, digest)
  assert.equal(approved.operations[0].stage, 'approved')
  assert.equal(origin.tools.inspect(sender, op.id)?.status, 'pending')
  assert.deepEqual(sent, [])

  // Only the tool ledger changes. Each new manager sees the same real runtime checkpoint.
  async function swap(preapproved: boolean) {
    const db = new SqliteStore()
    t.after(() => db.close())
    const next = connect(db, preapproved)
    assert.equal(next.ref, origin.ref)
    assert.equal(next.tools.inspect(sender, op.id), undefined)
    const before = [...sent]
    const resumed = await next.loop.resume(request.id)
    assert.deepEqual(sent, before)
    assert.equal(resumed.status, 'waiting')
    assert.equal(resumed.operations[0].result?.effectId, effectId)
    assert.equal(resumed.operations[0].result?.digest, digest)
    assert.deepEqual(resumed.modelRequests, approved.modelRequests)
  }

  async function recover() {
    const restored = connect(runtime, false)
    const state = await restored.loop.resume(request.id)
    assert.equal(state.reason, 'tool-receipt')
    assert.equal(state.operations[0].result?.effectId, effectId)
    assert.deepEqual(sent, [effectId])
    const proof = { operationId: op.id, ref: origin.ref, effectId, digest,
      outcome: 'committed' as const, receipt: 'mail-1' }
    restored.loop.reconcile(request.id, proof)
    const done = await restored.loop.resume(request.id)
    assert.equal(done.status, 'candidate')
    assert.equal(done.operations[0].result?.receipt, proof.receipt)
    assert.equal(done.messages.filter(m => m.role === 'tool').length, 1)
    assert.deepEqual(sent, [effectId])
  }
  return { origin, op, sent, effectId, swap, recover }
}

test('HX15 · 原批准后同库重建工具，按原效果编号执行一次并完成', async t => {
  const { recover } = await approveOriginal(t)
  await recover()
})

test('HX15 · 原批准后连续换到两个预授权空库，只恢复不能新建效果并投递', async t => {
  const { swap, recover } = await approveOriginal(t)
  await swap(true)
  await swap(true)
  await recover()
})

test('HX15 · 首个接任工具也需审批，下一空库预授权，仍保留原批准的核对入口', async t => {
  const { swap, recover } = await approveOriginal(t)
  await swap(false)
  await swap(true)
  await recover()
})

test('HX15 · 原工具已受理但运行记录还在批准处，连续换库恢复不能再发', async t => {
  const { origin, op, sent, effectId, swap, recover } = await approveOriginal(t)
  // Simulate a caller that applied the approval before the runtime observed the result.
  const accepted = await origin.tools.execute(sender, { ...op.call, id: op.id })
  assert.equal(accepted.status, 'unknown')
  assert.equal(accepted.effectId, effectId)
  assert.deepEqual(sent, [effectId])
  assert.equal(origin.loop.get(request.id)?.operations[0].stage, 'approved')
  await swap(true)
  await swap(true)
  await recover()
})

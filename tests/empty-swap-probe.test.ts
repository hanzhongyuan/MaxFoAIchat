import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { AgentLoop, type RunState, type ToolPort } from '../src/harness/runtime/index.ts'
import { intentDigest, ToolManager, type ToolResult } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const request = { id: 'annual', taskId: 'chapter3', actorId: '甲', purpose: 'report', main: true,
  prompt: '交付核准段落', limits: { models: 2, tools: 2 } }
const sender = { ...request, runId: 'handoff' }
const allow = { authorize: () => true }

function proof(result: ToolResult, receipt: string) {
  assert.ok(result.effectId && result.digest)
  return { operationId: result.id, ref: result.ref, effectId: result.effectId,
    digest: result.digest, receipt, outcome: 'committed' as const }
}

async function handoff(t: TestContext, { priorApproval = true, nextApproval = true } = {}) {
  const original = new SqliteStore()
  const empty = new SqliteStore()
  t.after(() => { original.close(); empty.close() })
  const deliveries: string[] = []
  function register(db: SqliteStore, preapproved: boolean) {
    const tools = new ToolManager(db, { ...allow, preapproved: () => preapproved })
    const ref = tools.register({ service: 'fixture', bindingRef: 'outbox', name: 'send', version: '1',
      description: '投递段落', effect: 'external', recoverable: true,
      inputSchema: { type: 'object', required: ['to'], properties: { to: { type: 'string' } } },
      execute(_, ctx) { deliveries.push(ctx.effectId); return { outcome: 'unknown' } } })
    return { tools, ref }
  }
  const source = register(original, priorApproval)
  const replacement = register(empty, nextApproval)
  assert.equal(source.ref, replacement.ref)
  // The runtime keeps its own checkpoint even if the newly selected tool has no history.
  const open = (tools: ToolPort) => new AgentLoop(original, { ...allow, tools,
    model: ({ messages }) => messages.some(m => m.role === 'tool')
      ? { kind: 'answer', text: '已收到回执' }
      : { kind: 'tools', calls: [{ id: 'mail', ref: source.ref, args: { to: '丙' } }] } })
  const start = await open(source.tools).run(request)
  assert.equal(start.reason, priorApproval ? 'tool-receipt' : 'tool-approval')
  const [op] = start.operations
  assert.ok(op.result)
  const initialStatus = priorApproval ? 'unknown' : 'approval'
  assert.equal(op.result.status, initialStatus)
  const evidence = proof(op.result, 'source-receipt')
  const pending = (state: RunState) => {
    assert.equal(state.status, 'waiting')
    assert.deepEqual(state.waits, start.waits)
    assert.deepEqual(state.operations, start.operations)
    assert.deepEqual(state.modelRequests, start.modelRequests)
    assert.equal(source.tools.inspect(sender, op.id)?.status, initialStatus)
  }
  async function finish() {
    const recovered = open(source.tools)
    if (!priorApproval) {
      recovered.approve(request.id, op.id, evidence.digest)
      assert.equal((await recovered.resume(request.id)).reason, 'tool-receipt')
    }
    recovered.reconcile(request.id, evidence)
    recovered.reconcile(request.id, evidence)
    const done = await recovered.resume(request.id)
    assert.equal(done.status, 'candidate')
    assert.equal(done.operations[0].result?.receipt, evidence.receipt)
    assert.equal(done.messages.filter(m => m.role === 'tool').length, 1)
  }
  // Populate a second real ledger independently, outside the original runtime.
  async function replay(to = '丙') {
    const other = await replacement.tools.execute(sender, { ...op.call, id: op.id, args: { to } })
    assert.equal(other.status, nextApproval ? 'unknown' : 'approval')
    const alternate = proof(other, 'replacement-receipt')
    assert.notEqual(alternate.effectId, evidence.effectId)
    assert.equal(alternate.digest === evidence.digest, to === '丙')
    return alternate
  }
  return { loop: open(replacement.tools), tools: replacement.tools, open, pending, finish, deliveries, evidence, replay }
}

test('HX15 · 运行记录在，接任工具库为空时仍等原回执，切回原工具只完成一次', async t => {
  const { loop, tools, pending, finish, deliveries, evidence } = await handoff(t)
  assert.equal(tools.inspect(sender, evidence.operationId), undefined)
  pending(loop.refresh(request.id))
  pending(await loop.resume(request.id))
  await finish()
  assert.deepEqual(deliveries, [evidence.effectId])
})

test('HX15 · 同号同意图的另一效果不能替旧工作销账，也不能由旧工作替新库登记', async t => {
  const { loop, tools, pending, finish, replay, deliveries, evidence } = await handoff(t)
  const other = await replay()
  assert.throws(() => loop.reconcile(request.id, other), /Unverified evidence/)
  assert.equal(tools.inspect(sender, other.operationId)?.status, 'unknown')
  pending(loop.get(request.id)!)
  await finish()
  assert.deepEqual(deliveries, [evidence.effectId, other.effectId])
})

test('HX15 · 接任库同号操作另获批准，原发送待核时恢复也不能再次发出', async t => {
  const { loop, tools, pending, finish, replay, deliveries, evidence } = await handoff(t, { nextApproval: false })
  const other = await replay()
  assert.equal(tools.approve(sender, other.operationId, { digest: other.digest }).status, 'pending')
  assert.deepEqual(deliveries, [evidence.effectId])
  const resumed = await loop.resume(request.id)
  assert.deepEqual(deliveries, [evidence.effectId])
  pending(resumed)
  await finish()
  assert.deepEqual(deliveries, [evidence.effectId])
})

test('HX15 · 原工作待批准时确认不能落到另一效果编号上', async t => {
  const { loop, tools, pending, finish, replay, deliveries, evidence } =
    await handoff(t, { priorApproval: false, nextApproval: false })
  const other = await replay()
  assert.throws(() => loop.approve(request.id, evidence.operationId, evidence.digest), /Approval refused/)
  assert.equal(tools.inspect(sender, other.operationId)?.status, 'approval')
  pending(loop.get(request.id)!)
  assert.deepEqual(deliveries, [])
  await finish()
  assert.deepEqual(deliveries, [evidence.effectId])
})

for (const path of ['refresh', 'resume'] as const) {
  test('HX15 · ' + path + ' 不采纳独立工具库中同号的另一笔已核实结果', async t => {
    const { loop, tools, pending, finish, replay, deliveries, evidence } = await handoff(t)
    const other = await replay(path === 'refresh' ? '丙' : '丁')
    assert.equal(tools.reconcile(sender, other.operationId, other).status, 'succeeded')
    pending(await loop[path](request.id))
    await finish()
    assert.deepEqual(deliveries, [evidence.effectId, other.effectId])
  })
}

test('HX15 · 接任者有原效果编号但意图摘要错配时继续等待，补齐原记录后可恢复', async t => {
  const { open, loop, pending, evidence, deliveries } = await handoff(t)
  const [op] = loop.get(request.id)!.operations
  const verified: ToolResult = { ...op.result!, status: 'succeeded', receipt: evidence.receipt }
  delete verified.reason
  const changed = intentDigest(sender, { ...op.call, id: op.id, args: { to: '丁' } })
  assert.notEqual(changed, evidence.digest)
  let digest = changed
  const unexpected = () => { throw new Error('Only receipt lookup is available') }
  const reader = open({
    inspect: (_, id) => id === op.id ? { ...verified, digest } : undefined,
    execute: unexpected, approve: unexpected, load: unexpected, reconcile: unexpected,
  })
  pending(await reader.resume(request.id))
  digest = evidence.digest
  const done = await reader.resume(request.id)
  assert.equal(done.status, 'candidate')
  assert.equal(done.operations[0].result?.receipt, evidence.receipt)
  assert.deepEqual(deliveries, [evidence.effectId])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentLoop, type ToolPort } from '../src/harness/runtime/index.ts'
import { intentDigest, ToolManager, type ToolResponse, type ToolResult } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const request = { id: 'inflight', actorId: '甲', taskId: 'chapter3', main: true, purpose: 'report',
  prompt: '发给丙', limits: { models: 2, tools: 3 } }
const sender = { ...request, runId: 'handoff' }
const allow = { authorize: () => true }

function evidence(row: ToolResult, receipt: string) {
  assert.ok(row.effectId && row.digest)
  return { operationId: row.id, ref: row.ref, effectId: row.effectId, digest: row.digest,
    receipt, outcome: 'committed' as const }
}

for (const mode of ['空库', '同号已批准', '同号已核实', '同号显式核对', '原效果但摘要错配'] as const) {
  test('HX15 · 旧出口已受理且尚未返回，接任工具' + mode + '时仍等原回执', async t => {
    const runtime = new SqliteStore()
    const independent = new SqliteStore()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<ToolResponse>()
    const sent: string[] = []
    const open = (tools: ToolPort, ref: string) => new AgentLoop(runtime, { ...allow, tools,
      model: ({ messages }) => messages.some(m => m.role === 'tool') ? { kind: 'answer', text: '已交付' }
        : { kind: 'tools', calls: [{ id: 'mail', ref, args: { to: '丙' } }] } })
    function connect(db: SqliteStore) {
      const tools = new ToolManager(db, { ...allow, preapproved: () => db === runtime })
      const ref = tools.register({ name: 'send', service: 'fixture', bindingRef: 'outbox', version: '1',
        description: '交付段落', effect: 'external', recoverable: true,
        inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
        execute(_, ctx) {
          sent.push(ctx.effectId)
          if (db !== runtime) return { outcome: 'unknown' }
          started.resolve()
          return release.promise
        } })
      return { tools, loop: open(tools, ref), ref }
    }

    const source = connect(runtime)
    const inFlight = source.loop.run(request)
    t.after(async () => {
      release.resolve({ outcome: 'unknown' })
      try { await inFlight } finally { runtime.close(); independent.close() }
    })
    // Enter the actual outlet, after the attempt and its tool ledger have been committed.
    await Promise.race([started.promise, inFlight])
    const active = source.loop.get(request.id)!
    assert.equal(active.status, 'running')
    const [op] = active.operations
    const first = source.tools.inspect(sender, op.id)!
    assert.equal(first.status, 'unknown')
    assert.equal(first.attempts, 1)
    const original = evidence(first, 'A-receipt')
    assert.deepEqual(sent, [original.effectId])

    const next = connect(independent)
    assert.equal(next.ref, source.ref)
    const call = { ...op.call, id: op.id }
    const expected = [original.effectId]
    if (mode === '原效果但摘要错配') {
      const digest = intentDigest(sender, { ...call, args: { to: '丁' } })
      assert.notEqual(digest, first.digest)
      const copy: ToolResult = { ...first, digest, status: 'succeeded', receipt: 'wrong-intent' }
      delete copy.reason
      const unexpected = () => { throw new Error('Only receipt lookup is available') }
      next.loop = open({
        inspect: (_, id) => id === op.id ? { ...copy } : undefined,
        execute: unexpected, approve: unexpected, load: unexpected, reconcile: unexpected,
      }, next.ref)
    } else if (mode !== '空库') {
      // Independently stage an approval. No transmission from this tool has occurred yet.
      const staged = await next.tools.execute(sender, call)
      assert.equal(staged.status, 'approval')
      assert.equal(staged.digest, original.digest)
      assert.notEqual(staged.effectId, original.effectId)
      assert.equal(next.tools.approve(sender, op.id, { digest: staged.digest }).status, 'pending')
      assert.deepEqual(sent, expected)
    }
    const interrupted = next.loop.recover(request.id, active.runId)
    assert.equal(interrupted.status, 'waiting')
    if (mode === '同号已核实' || mode === '同号显式核对') {
      // This separate, intentional fixture send is counted before testing the recovered loop.
      const second = await next.tools.execute(sender, call)
      assert.equal(second.status, 'unknown')
      const other = evidence(second, 'B-receipt')
      expected.push(other.effectId)
      assert.deepEqual(sent, expected)
      if (mode === '同号已核实') {
        assert.equal(next.tools.reconcile(sender, op.id, other).status, 'succeeded')
      } else {
        assert.throws(() => next.loop.reconcile(request.id, other), /Unverified evidence/)
        assert.equal(next.tools.inspect(sender, op.id)?.status, 'unknown')
      }
    }
    for (let i = 0; i < 2; i++) {
      const held = await next.loop.resume(request.id)
      assert.deepEqual(sent, expected)
      assert.equal(held.status, 'waiting')
      assert.ok(held.waits.some(w => w.kind === 'receipt' && w.id === op.id))
      assert.deepEqual(held.modelRequests, active.modelRequests)
      assert.equal(source.tools.inspect(sender, op.id)?.status, 'unknown')
    }

    release.resolve({ outcome: 'unknown' })
    await inFlight
    const restored = connect(runtime)
    restored.loop.reconcile(request.id, original)
    const done = await restored.loop.resume(request.id)
    assert.equal(done.status, 'candidate')
    assert.equal(done.operations[0].result?.effectId, original.effectId)
    assert.equal(done.operations[0].result?.receipt, original.receipt)
    assert.equal(done.messages.filter(m => m.role === 'tool').length, 1)
    assert.deepEqual(sent, expected)
  })
}

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentLoop, type RunState } from '../src/harness/runtime/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const request = { id: 'recheck', actorId: '甲', taskId: 'chapter3', purpose: 'report', main: true,
  prompt: '将核准段落寄给丙', inputVersions: { sheet: '3' }, limits: { models: 2, tools: 3 } }
const sender = { ...request, runId: 'check' }

for (const mode of ['原批准过期', '等待批准时换空库', '换空库后原批准过期'] as const) {
  test('HX15 · ' + mode + '，恢复原操作的确认条件并且只投递一次', async t => {
    const runtime = new SqliteStore()
    const empty = new SqliteStore()
    t.after(() => { runtime.close(); empty.close() })
    let now = 1_900_000_000_000
    const policy = { now: () => now, authorize: () => true }
    const sent: string[] = []
    function register(db: SqliteStore) {
      const tools = new ToolManager(db, { ...policy, preapproved: () => db === empty })
      const ref = tools.register({ name: 'send', service: 'fixture', bindingRef: 'outbox', version: '1',
        description: '交付段落', effect: 'external', recoverable: true,
        inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
        execute(_, ctx) { sent.push(ctx.effectId); return { outcome: 'committed', receipt: 'mail-1' } } })
      const open = () => new AgentLoop(runtime, { ...policy, tools, model: ({ messages }) =>
        messages.some(m => m.role === 'tool') ? { kind: 'answer', text: '已交付' }
          : { kind: 'tools', calls: [{ id: 'mail', ref, args: { to: '丙' } }] } })
      return { tools, ref, open }
    }

    const original = register(runtime)
    const first = original.open()
    const initial = await first.run(request)
    const [op] = initial.operations
    assert.ok(op.result?.effectId && op.result.digest)
    const { digest, effectId } = op.result
    function expectApproval(state: RunState) {
      assert.equal(state.status, 'waiting')
      assert.equal(state.operations.length, 1)
      assert.equal(state.operations[0].id, op.id)
      assert.equal(state.operations[0].result?.effectId, effectId)
      assert.equal(state.operations[0].result?.status, 'approval')
      assert.deepEqual(state.waits.map(w => [w.kind, w.id, w.subject]), [['approval', op.id, digest]])
      assert.equal(original.tools.inspect(sender, op.id)?.status, 'approval')
      assert.deepEqual(sent, [])
    }
    expectApproval(initial)
    const expiresAt = now + 500
    if (mode !== '等待批准时换空库') {
      first.approve(request.id, op.id, digest, expiresAt)
      assert.equal(original.tools.inspect(sender, op.id)?.status, 'pending')
    }
    if (mode !== '原批准过期') {
      const next = register(empty)
      assert.equal(next.ref, original.ref)
      assert.equal(next.tools.inspect(sender, op.id), undefined)
      const held = await next.open().resume(request.id)
      assert.equal(held.status, 'waiting')
      assert.deepEqual(sent, [])
    }
    if (mode !== '等待批准时换空库') {
      now = expiresAt + 1
      // The actual tool rechecks and drops the expired grant before the loop sees that change.
      const expired = await original.tools.execute(sender, { ...op.call, id: op.id })
      assert.equal(expired.status, 'approval')
      assert.equal(expired.effectId, effectId)
      assert.equal(expired.digest, digest)
      assert.equal(expired.attempts, 0)
    }

    const restored = original.open()
    expectApproval(await restored.resume(request.id))
    expectApproval(await restored.resume(request.id))
    assert.throws(() => restored.approve(request.id, op.id, 'different'), /digest/i)
    assert.throws(() => restored.approve(request.id, op.id, digest, now - 1), /Approval refused/)
    expectApproval(restored.get(request.id)!)
    const confirmed = restored.approve(request.id, op.id, digest, now + 1000)
    assert.equal(confirmed.waits.length, 0)
    assert.equal(confirmed.operations[0].result?.effectId, effectId)
    assert.equal(original.tools.inspect(sender, op.id)?.status, 'pending')
    assert.deepEqual(first.approve(request.id, op.id, digest, now + 1000), confirmed)
    const done = await restored.resume(request.id)
    assert.equal(done.status, 'candidate')
    assert.equal(done.operations[0].result?.receipt, 'mail-1')
    assert.equal(done.messages.filter(m => m.role === 'tool').length, 1)
    assert.equal((await first.resume(request.id)).status, 'candidate')
    assert.equal(original.tools.inspect(sender, op.id)?.attempts, 1)
    assert.equal(first.guard.inspect(request.id).work.used.tools, 1)
    assert.deepEqual(sent, [effectId])
  })
}

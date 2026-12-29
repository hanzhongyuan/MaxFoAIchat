import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { ToolLedger } from '../../tools/ledger.ts'
import { ToolManager } from '../../tools/manager.ts'
import { sampleTool } from './helpers/tools.ts'

const ctx = { actorId: 'writer', taskId: 'report', runId: 'run', main: true }
const allowed = { authorize: () => true }

export const cases = {
  '重开记录后核对原始结果并拒绝跨智能体查看': async () => {
    const store = new SqliteStore()
    try {
      const manager = new ToolManager(store, allowed)
      const tool = sampleTool('read', () => ({ output: '已核对' }))
      const ref = manager.register(tool)
      const result = await manager.execute(ctx, { id: 'read-1', ref, args: { id: 'item' } })
      const ledger = new ToolLedger(store, allowed)
      assert.equal(result.status, 'succeeded')
      assert.deepEqual(ledger.inspect(ctx, result.id), result)
      assert.equal(ledger.verifyReadResult(ctx, result, tool)?.ref, ref)
      assert.equal(ledger.inspect({ ...ctx, actorId: 'other' }, result.id), undefined)
    } finally { store.close() }
  },
  '只有意图一致的审批才能让原操作继续': async () => {
    const store = new SqliteStore()
    try {
      let calls = 0
      const manager = new ToolManager(store, allowed)
      const sample = sampleTool('save', () => { calls++; return { outcome: 'committed', receipt: 'saved' } })
      const ref = manager.register({ ...sample, effect: 'external', recoverable: true })
      const call = { id: 'save-1', ref, args: { id: 'item' } }
      const pending = await manager.execute(ctx, call)
      assert.equal(pending.status, 'approval')
      assert.ok(pending.digest)
      const ledger = new ToolLedger(store, allowed)
      assert.equal(ledger.approve(ctx, call.id, { digest: 'other' }).status, 'blocked')
      assert.equal(ledger.inspect(ctx, call.id)?.status, 'approval')
      assert.equal(calls, 0)
      assert.equal(ledger.approve(ctx, call.id, { digest: pending.digest }).status, 'pending')
      assert.equal((await manager.execute(ctx, call)).status, 'succeeded')
      assert.equal(ledger.inspect(ctx, call.id)?.receipt, 'saved')
      assert.equal(calls, 1)
    } finally { store.close() }
  },
}

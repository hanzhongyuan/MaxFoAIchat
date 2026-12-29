import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { ToolManager } from '../../tools/index.ts'
import { sampleTool } from './helpers/tools.ts'

const ctx = { actorId: 'writer', taskId: 'report', runId: 'run', main: true }

export const cases = {
  '重复读取复用回执，核对证据时重查授权和运行编号': async () => {
    const store = new SqliteStore()
    try {
      let allowed = true
      let calls = 0
      const manager = new ToolManager(store, { authorize: () => allowed })
      const tool = sampleTool('lookup', args => { calls++; return { output: args.id } })
      const ref = manager.register(tool)
      const call = { id: 'read-1', ref, args: { id: 'entry-2' } }
      const result = await manager.execute(ctx, call)
      assert.equal(result.status, 'succeeded')
      assert.equal(result.output, 'entry-2')
      assert.deepEqual(await manager.execute(ctx, call), result)
      assert.equal(manager.verifyReadResult(ctx, result, tool)?.ref, ref)
      assert.equal(manager.verifyReadResult({ ...ctx, runId: 'earlier' }, result, tool), undefined)
      assert.equal(manager.verifyReadResult(ctx, { ...result, output: 'other' }, tool), undefined)
      allowed = false
      assert.equal(manager.verifyReadResult(ctx, result, tool), undefined)
      assert.equal(calls, 1)
    } finally { store.close() }
  },
  '外部操作在审批前不会执行，审批后只执行一次': async () => {
    const store = new SqliteStore()
    try {
      let calls = 0
      const manager = new ToolManager(store, { authorize: () => true })
      const sample = sampleTool('submit', () => { calls++; return { outcome: 'committed', receipt: 'accepted' } })
      const ref = manager.register({ ...sample, effect: 'external', recoverable: true })
      const call = { id: 'submit-1', ref, args: { id: 'entry-3' } }
      assert.equal((await manager.execute(ctx, call)).status, 'approval')
      assert.equal(calls, 0)
      manager.approve(ctx, call.id)
      assert.equal((await manager.execute(ctx, call)).status, 'succeeded')
      assert.equal((await manager.execute(ctx, call)).receipt, 'accepted')
      assert.equal(calls, 1)
    } finally { store.close() }
  },
}

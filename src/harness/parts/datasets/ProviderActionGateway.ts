import assert from 'node:assert/strict'
import { ProviderActionGateway } from '../../model/index.ts'
import { SqliteStore } from '../../../kernel/store/index.ts'

const call = () => ({ id: 'c1', ref: 'file:read', args: { page: 3 } })

export const cases = {
  '相同提议只执行一次且可查询回执': async () => {
    const store = new SqliteStore()
    try {
      let executions = 0
      const gateway = new ProviderActionGateway(store, {
        authorize: () => true,
        execute: async (_, action) => {
          executions++
          return { id: action.id, ref: action.ref, attempts: 1, status: 'succeeded', output: '第三页' }
        },
      })
      gateway.open('parent', { mode: 'fixed', call: call() })
      const result = await gateway.propose('parent', call())
      assert.equal(result.status, 'succeeded')
      assert.equal(result.output, '第三页')
      assert.deepEqual(await gateway.propose('parent', call()), result)
      assert.equal(executions, 1)
      assert.deepEqual(gateway.inspect('parent').actions[0].result, result)
    } finally { store.close() }
  },
  '回执丢失后从原操作核对结果': async () => {
    const store = new SqliteStore()
    try {
      let operationId: string | undefined
      const gateway = new ProviderActionGateway(store, {
        authorize: () => true,
        execute: async (_, action) => { operationId = action.id; throw new Error('模拟中断') },
        inspect: (_, id) => id === operationId
          ? { id, ref: call().ref, attempts: 1, status: 'succeeded', output: '第三页' } : undefined,
      })
      gateway.open('parent', { mode: 'dynamic', maxCalls: 2, intercept: true })
      assert.equal((await gateway.propose('parent', call())).status, 'unknown')
      const [action] = gateway.reconcile('parent').actions
      assert.equal(action.operationId, operationId)
      assert.equal(action.result?.status, 'succeeded')
      assert.equal(action.result.output, '第三页')
    } finally { store.close() }
  },
}

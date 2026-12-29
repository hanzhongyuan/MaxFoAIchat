import assert from 'node:assert/strict'
import { ModelManager, type ModelRequest } from '../../model/index.ts'
import { SqliteStore } from '../../../kernel/store/index.ts'

function request(): ModelRequest {
  return {
    requestId: 'r', workId: 'work', actorId: 'editor',
    config: { provider: 'deterministic', model: 'local' },
    messages: [{ role: 'user', content: '查询' }],
  }
}

export const cases = {
  '再次提交同一请求得到原答复且只有一次模拟调用': async () => {
    const store = new SqliteStore()
    try {
      let calls = 0
      const manager = new ModelManager(store, { simulate: () => { calls++; return '已找到' } })
      const result = await manager.complete(request())
      assert.equal(result.kind, 'answer')
      assert.equal(result.text, '已找到')
      assert.deepEqual(await manager.complete(request()), result)
      assert.equal(calls, 1)
      assert.equal(manager.attempts('r').length, 1)
    } finally { store.close() }
  },
  '模型返回的工具提议保留引用和参数': async () => {
    const store = new SqliteStore()
    try {
      const call = { id: 'c1', ref: 'file:read', args: { page: 3 } }
      const manager = new ModelManager(store, { simulate: () => [call] })
      const result = await manager.complete({
        ...request(), tools: [{ name: 'read', ref: call.ref, description: '读取', inputSchema: { type: 'object' } }],
      })
      assert.equal(result.kind, 'tools')
      assert.deepEqual(result.calls, [call])
    } finally { store.close() }
  },
  '向量请求按输入条数返回指定维度': async () => {
    const store = new SqliteStore()
    try {
      const { requestId, workId, actorId, config } = request()
      const result = await new ModelManager(store).embed({
        requestId, workId, actorId, config, input: ['春', '夏'], dimensions: 12,
      })
      assert.equal(result.kind, 'vectors')
      assert.equal(result.vectors.length, 2)
      assert.ok(result.vectors.every(row => row.length === 12 && row.every(Number.isFinite)))
    } finally { store.close() }
  },
}

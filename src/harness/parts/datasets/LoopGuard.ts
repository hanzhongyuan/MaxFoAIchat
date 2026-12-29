import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { LoopGuard } from '../../runtime/index.ts'

export const cases = {
  '同一批次的并行窗口共享模型额度并按尝试编号去重': () => {
    const db = new SqliteStore()
    try {
      const guard = new LoopGuard(db, () => 10)
      const ref = { workId: 'report', batchId: 'batch', runId: 'first' }
      const sibling = { ...ref, runId: 'second' }
      const limits = { models: 2, tools: 1, activeMs: 100 }
      guard.register(ref.workId, { batches: [{ id: ref.batchId, limits }], window: limits })
      guard.open(ref, 50)
      guard.open(sibling, 50)
      assert.equal(guard.reserve(ref, 'model', 'generation').send, true)
      assert.equal(guard.reserve(sibling, 'model', 'generation').send, false)
      assert.equal(guard.reserve(sibling, 'compression', 'summary').send, true)
      assert.equal(guard.reserve(ref, 'embedding', 'vector').send, false)
      assert.equal(guard.inspect(ref.workId).work.used.models, 2)
      assert.equal(guard.reserve(ref, 'tool', 'lookup').send, true)
    } finally { db.close() }
  },
  '未发送的工具调用只能退回一次额度，硬截止后拒绝新调用': () => {
    const db = new SqliteStore()
    try {
      let now = 20
      const guard = new LoopGuard(db, () => now)
      const ref = { workId: 'review', batchId: 'batch', runId: 'run' }
      const limits = { models: 1, tools: 1, activeMs: 100 }
      guard.register(ref.workId, { batches: [{ id: ref.batchId, limits }], window: limits, deadline: 40 })
      guard.open(ref)
      assert.equal(guard.reserve(ref, 'tool', 'a').send, true)
      assert.equal(guard.releaseUnsent(ref, 'a', 'transport-refused'), true)
      assert.equal(guard.releaseUnsent(ref, 'a', 'duplicate'), false)
      assert.equal(guard.reserve(ref, 'tool', 'a').send, false)
      assert.equal(guard.reserve(ref, 'tool', 'b').send, true)
      assert.equal(guard.reserve(ref, 'tool', 'c').send, false)
      now = 40
      assert.equal(guard.reserve(ref, 'model', 'late').send, false)
    } finally { db.close() }
  },
}

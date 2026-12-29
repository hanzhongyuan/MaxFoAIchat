import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { TemporaryCopies } from '../../copies/index.ts'

const ctx = { actorId: 'writer', workId: 'analysis', runId: 'first', taskId: 'draft' }

export const cases = {
  '同一任务跨轮按版本取回副本': () => {
    const db = new SqliteStore()
    try {
      const copies = new TemporaryCopies(db, { accountId: 'u', deviceId: 'a', authorize: () => true })
      const input = { sourceId: 'sales', version: '2', text: '二月 96 件', operationId: 'read-2' }
      const { id } = copies.save(ctx, input)
      const next = { ...ctx, runId: 'second', workId: 'summary' }
      assert.equal(copies.read(next, id, { version: '2' }).text, input.text)
      assert.equal(copies.read(next, id, { version: '1' }).status, 'wrong-version')
      assert.deepEqual(copies.page(next, { query: '二月' }).items.map(row => row.id), [id])
    } finally { db.close() }
  },
  '清理过期正文并保留同期未过期记录': () => {
    const db = new SqliteStore()
    try {
      let now = 100
      const copies = new TemporaryCopies(db, { accountId: 'u', deviceId: 'a', authorize: () => true, now: () => now })
      const first = copies.save(ctx, { sourceId: 'jan', version: '1', text: '一月', expiresAt: 120 })
      const second = copies.save(ctx, { sourceId: 'feb', version: '1', text: '二月', expiresAt: 140 })
      assert.equal(copies.read(ctx, first.id).text, '一月')
      now = 125
      copies.cleanup()
      assert.equal(copies.read(ctx, first.id).status, 'expired')
      assert.equal(copies.read(ctx, second.id).text, '二月')
      assert.deepEqual(copies.page(ctx).items.map(row => row.id), [second.id])
    } finally { db.close() }
  },
}

import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { KnowledgeManager } from '../../knowledge/index.ts'

const ref = { scopeId: 'account', sourceId: 'guide', sourceRev: '1' }
const text = '每批最多 500 行。'
const source = () => ({
  ...ref, operationId: 'add', title: '导出手册', chapters: [{ id: 'limits', title: '批量', text }],
})

export const cases = {
  '重复导入后重新打开仍只有一份原文': async () => {
    const db = new SqliteStore()
    try {
      const manager = new KnowledgeManager(db, { authorize: () => true })
      const initial = await manager.submitSource(source())
      assert.equal(initial.complete, true)
      assert.ok(initial.digest)
      assert.equal((await manager.submitSource(source())).digest, initial.digest)
      const reopened = new KnowledgeManager(db, { authorize: () => true })
      assert.equal(reopened.sources(ref.scopeId).length, 1)
      assert.equal(reopened.readEvidence({ ...ref, chapterId: 'limits' }).text, text)
    } finally { db.close() }
  },
  '删除后普通查询不再返回该资料': async () => {
    const db = new SqliteStore()
    try {
      const manager = new KnowledgeManager(db, { authorize: () => true })
      await manager.submitSource(source())
      const query = { scopeId: ref.scopeId, query: '导出手册' }
      const hit = (await manager.lookup(query)).items.find(item => item.text === text)
      assert.ok(hit)
      assert.equal(manager.readEvidence(hit.evidence[0]).text, text)
      manager.invalidate({ ...ref, operationId: 'remove', reason: 'deleted' })
      assert.equal(manager.isRemoved(ref), true)
      assert.deepEqual((await manager.lookup(query)).items, [])
    } finally { db.close() }
  },
}

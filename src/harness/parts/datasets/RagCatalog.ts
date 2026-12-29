import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { RagCatalog } from '../../rag/catalog.ts'

// Exercise the same protected read contract that RagIndex inherits.
class Reader extends RagCatalog {
  list(scope: string) {
    return [...this.records(scope)].map(row => this.body(row)).sort()
  }
}

export const cases = {
  '撤销后需显式恢复，删除后禁止重建'() {
    const store = new SqliteStore()
    try {
      const catalog = new Reader(store, 'reports')
      const row = { id: 'march', scopeId: 'group', revision: 1, text: '三月报表' }
      assert.ok(catalog.upsert(row))
      assert.ok(catalog.revoke(row.id, 2))
      assert.deepEqual(catalog.list('group'), [])
      assert.equal(catalog.upsert(row), false)
      assert.equal(catalog.upsert({ ...row, revision: 3 }), false)
      assert.ok(catalog.reinstate({ ...row, revision: 3 }))
      assert.deepEqual(catalog.list('group'), [row.text])
      assert.ok(catalog.remove(row.id, 4))
      assert.equal(catalog.reinstate({ ...row, revision: 5 }), false)
      assert.deepEqual(catalog.list('group'), [])
    } finally { store.close() }
  },
  '完整清单收齐才清退缺项并保留同步期间的新记录'() {
    const store = new SqliteStore()
    try {
      const catalog = new Reader(store, 'reports')
      const scopeId = 'group'
      const row = (id: string) => ({ id, scopeId, revision: 1, text: id })
      catalog.upsert(row('old'))
      const page = { scopeId, batch: 1, page: 1, pages: 2, full: true, records: [row('first')] }
      assert.equal(catalog.applyPage(page), 'applied')
      assert.equal(catalog.applyPage(page), 'duplicate')
      assert.deepEqual(catalog.list(scopeId), ['first', 'old'])
      catalog.upsert(row('new'))
      assert.equal(catalog.applyPage({ ...page, page: 2, records: [row('second')] }), 'complete')
      assert.deepEqual(catalog.list(scopeId), ['first', 'new', 'second'])
    } finally { store.close() }
  },
}

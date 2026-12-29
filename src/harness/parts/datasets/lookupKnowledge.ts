import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { Ingestion } from '../../knowledge/ingestion.ts'
import { lookup } from '../../knowledge/lookup.ts'
import { Books } from '../../knowledge/repository.ts'

const scopeId = 'library'
async function prepare(db: SqliteStore) {
  const books = new Books(db, { authorize: () => true })
  const ingestion = new Ingestion(books)
  for (const [sourceRev, expectedSourceRev, text] of [['1', null, '每批最多 500 行。'], ['2', '1', '每批最多 300 行。']] as const) {
    const ref = { scopeId, sourceId: 'manual', sourceRev }
    ingestion.register({ ...ref, expectedSourceRev, text, title: '导出手册', operationId: 'add-' + sourceRev })
    await ingestion.resume(ref)
  }
  return books
}

export const cases = {
  '默认检索仅命中当前修订': async () => {
    const db = new SqliteStore()
    try {
      const { items } = await lookup(await prepare(db), { scopeId, query: '导出手册' })
      assert.ok(items.some(item => item.text === '每批最多 300 行。'))
      assert.ok(items.every(item => item.sourceRev === '2' && !item.historical))
    } finally { db.close() }
  },
  '查询指定旧修订时保留历史标记和原始证据': async () => {
    const db = new SqliteStore()
    try {
      const { items } = await lookup(await prepare(db), { scopeId, query: '导出手册', sourceId: 'manual', sourceRev: '1' })
      assert.ok(items.some(item => item.text === '每批最多 500 行。' && item.evidence[0]?.sourceRev === '1'))
      assert.ok(items.every(item => item.sourceRev === '1' && item.historical))
    } finally { db.close() }
  },
}

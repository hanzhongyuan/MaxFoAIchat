import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { makeBook } from '../../knowledge/reading.ts'
import { Books } from '../../knowledge/repository.ts'

const scopeId = 'manuals'
function save(repo: Books, sourceRev: string, text: string) {
  const book = makeBook({ scopeId, sourceId: 'guides', sourceRev, operationId: sourceRev, title: '说明', text }, 100)
  repo.write(() => {
    book.sequence = repo.advance(scopeId)
    repo.save(book, 'all', book.sequence)
  })
  return book.source
}

export const cases = {
  '新修订成为当前版本并保留旧版原文': () => {
    const db = new SqliteStore()
    try {
      const repo = new Books(db, { authorize: () => true })
      const first = save(repo, 'A', '共十页。')
      const latest = save(repo, 'B', '共十二页。')
      const reopened = new Books(db, { authorize: () => true })
      assert.equal(reopened.head(first)?.source.sourceRev, latest.sourceRev)
      assert.deepEqual(reopened.visible(scopeId).map(b => b.source.sourceRev), ['B'])
      assert.equal(reopened.read(first).chapters[0].text, '共十页。')
    } finally { db.close() }
  },
  '资料失效后更新查询依据并保留删除标记': () => {
    const db = new SqliteStore()
    try {
      const repo = new Books(db, { authorize: () => true })
      const ref = save(repo, 'A', '样本正文。')
      const token = repo.viewToken(scopeId, 100, false)
      repo.invalidate({ ...ref, operationId: 'discard', reason: 'deleted' })
      assert.ok(repo.removed(ref))
      assert.deepEqual(repo.visible(scopeId), [])
      assert.notEqual(repo.viewToken(scopeId, 100, false), token)
    } finally { db.close() }
  },
}

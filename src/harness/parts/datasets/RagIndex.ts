import assert from 'node:assert/strict'
import { RagIndex } from '../../rag/index.ts'
import { SqliteStore } from '../../../kernel/store/index.ts'

const query = () => ({ query: 'budget', scopeIds: ['project'], purpose: 'draft', subjectId: 'author' })

export const cases = {
  '只返回当前主体获准的范围内记录'() {
    const store = new SqliteStore()
    try {
      const index = new RagIndex(store, { owner: 'local', authorize: (_, row) => row.id !== 'private' })
      for (const [id, scopeId] of [['allowed', 'project'], ['private', 'project'], ['other', 'elsewhere']]) {
        index.upsert({ id, scopeId, revision: 1, text: 'budget' })
      }
      assert.deepEqual(index.search(query()).hits.map(hit => hit.id), ['allowed'])
    } finally { store.close() }
  },
  '撤销立即使旧快照及过期写入失效'() {
    const store = new SqliteStore()
    try {
      const index = new RagIndex(store, { owner: 'local', authorize: () => true })
      const row = { id: 'r', scopeId: 'project', revision: 1, text: 'budget' }
      index.upsert(row)
      const snapshot = index.search(query()).snapshot
      assert.ok(index.isCurrent(query(), snapshot))
      index.revoke(row.id, 2)
      assert.equal(index.isCurrent(query(), snapshot), false)
      assert.equal(index.upsert(row), false)
      assert.deepEqual(index.search(query()).hits, [])
    } finally { store.close() }
  },
}

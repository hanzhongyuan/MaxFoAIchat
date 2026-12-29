import assert from 'node:assert/strict'
import { fuse } from '../../rag/rank.ts'

export const cases = {
  '合并同一文档并保留两条路径的实测分值'() {
    const hits = fuse([['common', 2], ['keyword', 1]], [['dense', 0.9], ['common', 0.5]], 5)
    assert.deepEqual(hits.map(hit => hit.id).sort(), ['common', 'dense', 'keyword'])
    const common = hits.find(hit => hit.id === 'common')!
    assert.equal(common.bm25, 2)
    assert.equal(common.cosine, 0.5)
    assert.ok(hits.every(hit => Number.isFinite(hit.score)))
  },
  '仅有一条路径时仍遵守数量上限'() {
    const hits = fuse([], [['a', 0.9], ['b', 0.5]], 1)
    assert.equal(hits.length, 1)
    assert.ok(['a', 'b'].includes(hits[0].id))
    assert.deepEqual(fuse([['c', 1]], [], 0), [])
  },
}

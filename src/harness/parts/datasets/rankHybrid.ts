import assert from 'node:assert/strict'
import { rankHybrid } from '../../rag/index.ts'

export const cases = {
  '词项与向量各自可贡献候选'() {
    const hits = rankHybrid([
      { id: 'keyword', text: 'budget', vector: [0, 1] },
      { id: 'dense', text: 'plan', vector: [1, 0] },
    ], 'budget', { queryVector: [1, 0] })
    assert.deepEqual(hits.map(hit => hit.id).sort(), ['dense', 'keyword'])
    assert.ok(hits.every(hit => Number.isFinite(hit.score)))
  },
  '向量失效时词项可用，显式零上限不返回候选'() {
    const items = [{ id: 'a', text: 'weekly' }]
    const hits = rankHybrid(items, 'weekly', { embed: () => { throw new Error('offline') } })
    assert.deepEqual(hits.map(hit => hit.id), ['a'])
    assert.deepEqual(rankHybrid(items, 'weekly', { limit: 0 }), [])
  },
}

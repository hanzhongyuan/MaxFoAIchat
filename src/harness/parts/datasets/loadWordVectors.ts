import assert from 'node:assert/strict'
import { loadWordVectors } from '../../rag/index.ts'

export const cases = {
  '本地词表按维度编码并保留授权判断'() {
    const encoder = loadWordVectors('2 2\nblue 1 0\ngreen 0 1', q => q.subjectId === 'author')
    assert.equal(encoder.dimensions, 2)
    const vector = encoder.embed('blue')
    assert.equal(vector.length, 2)
    assert.ok(vector.every(Number.isFinite) && vector[0] > vector[1])
    const query = { query: 'blue', scopeIds: ['p'], subjectId: 'author', purpose: 'draft' }
    assert.equal(encoder.allow(query), true)
    assert.equal(encoder.allow({ ...query, subjectId: 'other' }), false)
  },
  '缺行或维度不符时拒绝词表'() {
    assert.throws(() => loadWordVectors('2 2\nred 1 0', () => true))
    assert.throws(() => loadWordVectors('1 2\nred 1', () => true))
  },
}

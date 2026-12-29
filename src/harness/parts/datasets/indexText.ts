import assert from 'node:assert/strict'
import { indexText } from '../../rag/rank.ts'

export const cases = {
  '重复词项具有可计数的正频次'() {
    const terms = indexText('apple apple')
    assert.ok(Number.isSafeInteger(terms.length) && terms.length > 0)
    const counts = Object.values(terms.counts)
    assert.ok(counts.some(value => value >= 2))
    assert.ok(counts.every(value => Number.isSafeInteger(value) && value > 0))
  },
  '空白无词项，中文内容产生可复用索引'() {
    assert.equal(Object.keys(indexText('   ').counts).length, 0)
    const text = '月底核对周报'
    const terms = indexText(text)
    assert.ok(Object.keys(terms.counts).length > 0)
    assert.deepEqual(indexText(text), terms)
  },
}

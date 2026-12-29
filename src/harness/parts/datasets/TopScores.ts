import assert from 'node:assert/strict'
import { TopScores } from '../../rag/rank.ts'

export const cases = {
  '新增高分候选替换低分项且保留原始得分'() {
    const scores = new TopScores(2)
    scores.add('low', 2)
    scores.add('mid', 3)
    scores.add('high', 8)
    scores.add('later', 1)
    assert.deepEqual(scores.sorted(), [['high', 8], ['mid', 3]])
  },
  '忽略非有限分数和零容量输入'() {
    const scores = new TopScores(2)
    scores.add('invalid', NaN)
    scores.add('unbounded', Infinity)
    scores.add('valid', 0.75)
    assert.deepEqual(scores.sorted(), [['valid', 0.75]])
    const empty = new TopScores(0)
    empty.add('ignored', 20)
    assert.deepEqual(empty.sorted(), [])
  },
}

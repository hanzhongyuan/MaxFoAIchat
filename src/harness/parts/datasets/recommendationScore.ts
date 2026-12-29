import assert from 'node:assert/strict'
import { recommendationScore } from '../../skills/index.ts'

export const cases = {
  '没有成败记录时保留未评分状态': () => {
    assert.equal(recommendationScore(0, 0), null)
    assert.equal(recommendationScore(0, 0, 0), null)
  },
  '不同样本量和偏移量均得到可重复的有限分数': () => {
    for (const [successes, failures, offset] of [[0, 1, 0], [12, 0, 2], [5, 3, 0.5]]) {
      const score = recommendationScore(successes, failures, offset)
      assert.ok(Number.isFinite(score))
      assert.equal(recommendationScore(successes, failures, offset), score)
    }
  },
}

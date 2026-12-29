import assert from 'node:assert/strict'
import { Bm25, indexText } from '../../rag/rank.ts'

export const cases = {
  '命中项带有效分数，无关项不返回'() {
    const ranker = new Bm25('pencil')
    ranker.add('match', indexText('pencil box'))
    ranker.add('other', indexText('paper'))
    const scores = [...ranker.scores()]
    assert.equal(scores.length, 1)
    assert.equal(scores[0][0], 'match')
    assert.ok(Number.isFinite(scores[0][1]) && scores[0][1] > 0)
  },
  '多个匹配文档各自只计一次'() {
    const ranker = new Bm25('aqua blue')
    ranker.add('a', indexText('aqua blue aqua'))
    ranker.add('b', indexText('blue'))
    assert.deepEqual([...ranker.scores()].map(([id]) => id).sort(), ['a', 'b'])
  },
}

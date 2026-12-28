import assert from 'node:assert/strict'
import test from 'node:test'
import { fuse } from '../../../src/harness/rag/rank.ts'
import { compareFusion, methods } from './fusion.ts'

test('Three unweighted alternatives match production RRF on ties and missing scores', () => {
  const left: [string, number][] = [['a', 9], ['c', 9], ['b', 7], ['e', 3]]
  const right: [string, number][] = [['d', 0.75], ['b', 0.5], ['e', 0.5], ['c', 0.01]]
  const hits = fuse(left, right, 5)
  const result = compareFusion([...hits].reverse())
  for (const k of [1, 5, 60] as const) {
    assert.deepEqual(result['k' + k as 'k1' | 'k5' | 'k60'], fuse(left, right, 5, k).map(h => h.id))
  }
  assert.deepEqual(result.bm25, ['a', 'c', 'b', 'e'])
  for (const method of methods.slice(1)) assert.deepEqual(new Set(result[method]), new Set(['a', 'b', 'c', 'd', 'e']))
})
test('Cosine weighting is applied only to the positive vector vote', () => {
  const hits = fuse([['b', 1], ['c', 0.5]], [['a', 0.1], ['c', 0.01]], 3)
  const result = compareFusion(hits)
  for (const key of ['k1cos', 'k5cos'] as const) assert.deepEqual(result[key], ['b', 'c', 'a'])
  for (const key of ['k1', 'k5', 'k60'] as const) assert.deepEqual(result[key], ['c', 'a', 'b'])
  for (const result of [compareFusion([]), compareFusion(fuse([['x', 1]], [], 1))]) {
    for (const method of methods) assert.deepEqual(result[method], result.bm25)
  }
})

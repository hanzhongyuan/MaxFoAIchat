import assert from 'node:assert/strict'
import type { RankHit } from '../../../src/harness/rag/index.ts'

// Fixed before scoring. Feed the complete union of positive BM25/cosine hits.
// Positions are one-based in each channel, with the production ID tie break.
export const methods = ['bm25', 'k60', 'k1', 'k5', 'k1cos', 'k5cos'] as const
export type Method = typeof methods[number]
export const cuts = [3, 10, 20] as const
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
export function compareFusion(hits: readonly RankHit[]): Record<Method, string[]> {
  assert(new Set(hits.map(h => h.id)).size === hits.length)
  assert(hits.every(h => Number.isFinite(h.bm25) && h.bm25 >= 0 && Number.isFinite(h.cosine) &&
    h.cosine >= 0 && h.cosine <= 1 && (h.bm25 > 0 || h.cosine > 0)))
  const channel = (field: 'bm25' | 'cosine') => hits.filter(h => h[field] > 0)
    .sort((a, b) => b[field] - a[field] || compareId(a.id, b.id))
  const lexical = channel('bm25')
  const vector = channel('cosine')
  const rerank = (k: 1 | 5 | 60, weightByCosine = false) => {
    const scores = new Map<string, number>()
    lexical.forEach((h, i) => scores.set(h.id, 1 / (k + i + 1)))
    vector.forEach((h, i) => scores.set(h.id,
      (scores.get(h.id) ?? 0) + (weightByCosine ? h.cosine : 1) / (k + i + 1)))
    return [...scores].sort(([a, x], [b, y]) => y - x || compareId(a, b)).map(([id]) => id)
  }
  return {
    bm25: lexical.map(h => h.id), k60: rerank(60), k1: rerank(1), k5: rerank(5),
    k1cos: rerank(1, true), k5cos: rerank(5, true),
  }
}

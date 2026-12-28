import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { checkedSet, hash, root } from './cases.ts'
import type { Scored } from './lookup.ts'

// Explain individual lexical wins displaced by fusion, using the frozen
// lookup output and the matching encoder. This never changes rankings.
const { records, questions, lock } = checkedSet()
const out = resolve(root, 'artifacts/zh-normal')
const baseline = JSON.parse(readFileSync(resolve(out, 'summary.json'), 'utf8'))
const details = JSON.parse(readFileSync(resolve(out, 'details.json'), 'utf8')) as { items: Scored[] }
delete process.env.MAXFO_VECTORS_FILE
assert.deepEqual(embeddingInfo(), baseline.encoder)
assert.deepEqual(lock, baseline.lock)
const docs = records.map(r => ({
  id: 'memory-' + hash(JSON.stringify(['office', r.key])), text: r.body + ' general',
}))
const idMap = new Map(docs.map((doc, i) => [doc.id, records[i].id]))
const probes = [...'零一二三四五六七八九'].map(word => ({ word, vector: embed(word) }))
const cases = questions.map((q, i) => {
  const ref = details.items[i]
  assert.equal(q.id, ref.id)
  const queryVector = embed(q.query)
  const hits = rankHybrid(docs, q.query, queryVector.length ? { embed, strictVector: true, k: 60 } : {})
  assert.deepEqual(hits.map(h => idMap.get(h.id)), ref.results.k60.order)
  const sameAsNumeral = probes.find(p => p.vector.length && isDeepStrictEqual(p.vector, queryVector))?.word ?? null
  const evidence = q.gold.map((id, j) => {
    const index = hits.findIndex(h => idMap.get(h.id) === id)
    const hit = hits[index]
    const before = hits.slice(0, index < 0 ? hits.length : index)
    const dualAhead = before.filter(h => h.bm25 > 0 && h.cosine > 0).length
    return { id, bm25Rank: ref.results.bm25.evidenceRanks[j], k60Rank: ref.results.k60.evidenceRanks[j],
      k5cosRank: ref.results.k5cos.evidenceRanks[j], dualAhead, bm25: hit?.bm25 ?? 0, cosine: hit?.cosine ?? 0 }
  })
  return { id: q.id, query: q.query, encoded: !!queryVector.length, sameAsNumeral, evidence }
})
const report = { mergedSha256: lock.mergedSha256, encoder: baseline.encoder.id, cases }
const dest = resolve(out, 'diagnostics.json')
writeFileSync(dest, JSON.stringify(report, null, 2) + '\n')
assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')), report)
console.table(cases.flatMap(t => t.evidence.filter(x => x.bm25Rank === 1 && (x.k60Rank ?? Infinity) > 10)
  .map(e => ({ question: t.id, sameAsNumeral: t.sameAsNumeral, ...e }))))

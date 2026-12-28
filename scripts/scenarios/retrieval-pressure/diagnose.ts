// Describe the fixed ranking only. No tuning, score threshold, retraining or holdout access.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { rankHybrid, type RankHit } from '../../../src/harness/rag/index.ts'
import { cosine } from '../../../src/harness/rag/rank.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { sha256 } from '../longmem/data.ts'
import { loadTrials, type Trial } from './cases.ts'

const root = resolve(import.meta.dirname, '../../..')
const out = resolve(root, 'artifacts/retrieval-pressure')
const first = JSON.parse(readFileSync(resolve(out, 'summary.json'), 'utf8'))
assert(!process.env.MAXFO_VECTORS_FILE?.trim() && embeddingInfo().id === first.encoder)
for (const [f, hash] of Object.entries(first.checksums)) assert(sha256(readFileSync(resolve(root, f))) === hash)
const { selection, trials } = loadTrials()
assert.deepEqual(selection, first.selection)
function ranks(hits: RankHit[], channel: 'bm25' | 'cosine') {
  const ranked = hits.filter(h => h[channel] > 0)
    .sort((a, b) => b[channel] - a[channel] || (a.id < b.id ? -1 : 1))
  return new Map(ranked.map((h, i) => [h.id, i + 1]))
}
const term = (rank?: number) => rank ? 1 / (60 + rank) : 0
function audit(t: Trial, pressure: boolean) {
  const docs = (pressure ? [...t.history, ...t.distractors] : t.history).map(turn => ({
    id: 'memory-' + sha256(JSON.stringify(['private-history', turn.key])),
    text: ('[' + turn.date + '] ' + turn.role + '\n' + turn.content).trim() + ' general',
  }))
  const q = embed(t.query)
  const hits = rankHybrid(docs, t.query, q.length ? { embed, strictVector: true } : {})
  const lex = ranks(hits, 'bm25')
  const vec = ranks(hits, 'cosine')
  const turns = pressure ? [...t.history, ...t.distractors] : t.history
  const byId = new Map(docs.map((d, i) => [d.id, turns[i]]))
  return hits.map((h, i) => {
    const turn = byId.get(h.id)!
    const b = lex.get(h.id)
    const v = vec.get(h.id)
    assert(Math.abs(h.score - term(b) - term(v)) < 1e-14)
    return { hybrid: i + 1, bm25: b ?? Infinity, vector: v ?? Infinity, cosine: h.cosine,
      evidence: t.gold.has(turn.key), extra: t.distractors.includes(turn),
      headerOnly: () => !!v && !(cosine(q, embed(turn.content)) ?? 0) &&
        (cosine(q, embed('[' + turn.date + '] ' + turn.role + ' general')) ?? 0) > 0 }
  })
}
function summarize(rows: ReturnType<typeof audit>[], k: number) {
  const all = rows.flat()
  const dropped = all.filter(r => r.evidence && r.bm25 <= k && r.hybrid > k)
  const gained = all.filter(r => r.evidence && r.bm25 > k && r.hybrid <= k)
  const promoted = all.filter(r => r.bm25 > k && r.hybrid <= k)
  const median = (arr: number[]) => arr.length ? arr.sort((a, b) => a - b)[Math.floor((arr.length - 1) / 2)] : null
  return {
    lexicalHits: all.filter(r => r.evidence && r.bm25 <= k).length,
    hybridHits: all.filter(r => r.evidence && r.hybrid <= k).length,
    evidenceGained: gained.length, evidenceDropped: dropped.length,
    droppedWithoutPositiveCosine: dropped.filter(r => !r.cosine).length,
    droppedLexicalTop3: dropped.filter(r => r.bm25 <= 3).length,
    droppedMedianBM25Rank: median(dropped.map(r => r.bm25)),
    droppedMedianHybridRank: median(dropped.map(r => r.hybrid)),
    promoted: promoted.length, promotedBothChannels: promoted.filter(r => Number.isFinite(r.bm25) && r.cosine > 0).length,
    promotedExtras: promoted.filter(r => r.extra).length,
    promotedHeaderOnly: promoted.filter(r => r.headerOnly()).length,
    promotedPositiveCosineBelow01: promoted.filter(r => r.cosine > 0 && r.cosine < 0.1).length,
    promotedMedianCosine: median(promoted.map(r => r.cosine)),
    promotedMedianBM25Rank: median(promoted.map(r => r.bm25)),
  }
}
const output = Object.fromEntries(['native', 'pressure'].map(suite => {
  const rows = trials.map(t => audit(t, suite === 'pressure'))
  const cuts = [10, 20].map(k => {
    const stats = summarize(rows, k)
    assert(stats.lexicalHits === first[suite].all['bm25@' + k].hits)
    assert(stats.hybridHits === first[suite].all['default@' + k].hits)
    assert(stats.lexicalHits - stats.evidenceDropped + stats.evidenceGained === stats.hybridHits)
    return [k, stats]
  })
  return [suite, Object.fromEntries(cuts)]
}))
writeFileSync(resolve(out, 'rank-audit.json'), JSON.stringify(output, null, 2) + '\n')
console.log(output)

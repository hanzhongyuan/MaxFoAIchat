import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { rankHybrid, type RankHit } from '../../../src/harness/rag/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { sha256 } from '../longmem/data.ts'
import type { RecordText } from './cases.ts'
import { digest, holdoutInputs, locked, out } from './holdout-inputs.ts'

const methods = ['bm25', 'k60', 'k5cos'] as const
const cuts = [3, 10, 20] as const
const files = ['holdout.ts', 'holdout-inputs.ts', 'holdout-eval.ts']
assert(!process.env.MAXFO_VECTORS_FILE?.trim() && embeddingInfo().kind === 'builtin')
const plan = {
  commitmentSha256: locked, methods, cuts, defaultLimit: 10, candidate: { k: 5, weightByCosine: true },
  encoder: embeddingInfo().id, node: process.version, icu: process.versions.icu,
  scriptSha256: Object.fromEntries(files.map(f => [f, sha256(readFileSync(resolve(import.meta.dirname, f)))])),
}
function save(name: string, object: unknown) {
  const file = resolve(out, name)
  const text = JSON.stringify(object, null, 2) + '\n'
  if (existsSync(file)) assert.equal(sha256(readFileSync(file)), sha256(text))
  else writeFileSync(file, text, { flag: 'wx' })
}
if (process.argv[2] === '--lock') {
  save('holdout-scoring-plan.json', plan)
  console.log(plan)
  process.exit(0)
}
assert.deepEqual(JSON.parse(readFileSync(resolve(out, 'holdout-scoring-plan.json'), 'utf8')), plan)
const { inputs, loadEvidence } = holdoutInputs()
const idOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const round = (n: number) => Math.round(n * 1e6) / 1e6

// Recompute all three orders from the same complete channel scores. No label
// and no other ranking variant is consulted. The old order must match production.
function orders(hits: RankHit[]) {
  const positions = (key: 'bm25' | 'cosine') => new Map(hits.filter(h => h[key] > 0)
    .sort((a, b) => b[key] - a[key] || idOrder(a.id, b.id)).map((h, i) => [h.id, i + 1]))
  const lex = positions('bm25')
  const vec = positions('cosine')
  function fused(k: 5 | 60) {
    return hits.map(h => {
      const b = lex.get(h.id)
      const v = vec.get(h.id)
      const value = (b ? 1 / (k + b) : 0) + (v ? (k === 5 ? h.cosine : 1) / (k + v) : 0)
      return { id: h.id, value }
    }).sort((a, b) => b.value - a.value || idOrder(a.id, b.id)).map(r => r.id)
  }
  const result = { bm25: [...lex.keys()], k60: fused(60), k5cos: fused(5) }
  assert.deepEqual(result.k60, hits.map(h => h.id))
  assert.deepEqual(new Set(result.k5cos), new Set(result.k60))
  if (!vec.size) assert.deepEqual(result.bm25, result.k5cos)
  return result
}
function rank(query: string, records: RecordText[]) {
  const info = new Map<string, { key: string, chars: number }>()
  const corpus = records.map(t => {
    const body = ('[' + t.date + '] ' + t.role + '\n' + t.content).trim()
    const id = 'memory-' + sha256(JSON.stringify(['private-history', t.key]))
    info.set(id, { key: t.key, chars: body.length })
    return { id, text: body + ' general' }
  })
  const encoded = !!embed(query).length
  const hits = rankHybrid(corpus, query, encoded ? { k: 60, embed, strictVector: true } : {})
  const ids = orders(hits)
  const points = Object.fromEntries(cuts.flatMap(k => methods.map(m => {
    const picked = ids[m].slice(0, k).map(id => info.get(id)!)
    return [m + '@' + k, { turns: picked.map(d => d.key), chars: sum(picked.map(d => d.chars)) }] as const
  })))
  const hashes = Object.fromEntries(methods.map(m => [m, {
    all: digest(ids[m]), ...Object.fromEntries(cuts.map(k => [k, digest(ids[m].slice(0, k))])),
  }]))
  return { points, hashes, encoded, size: records.length, chars: sum([...info.values()].map(t => t.chars)) }
}
const native = inputs.map(t => rank(t.query, t.history))
const pressure = inputs.map(t => rank(t.query, [...t.history, ...t.distractors]))
save('holdout-order-hashes.json', { plan: digest(plan), native: native.map(r => r.hashes), pressure: pressure.map(r => r.hashes) })
const evidence = loadEvidence()
function evaluate(rows: ReturnType<typeof rank>[], strict: boolean) {
  const subset = rows.map((row, i) => ({ ...row, gold: evidence[i], strict: inputs[i].strict }))
    .filter(r => !strict || r.strict)
  const n = subset.length
  const gold = sum(subset.map(r => r.gold.size))
  const mean = (values: number[]) => round(sum(values) / n)
  const table = Object.fromEntries(cuts.flatMap(k => methods.map(m => {
    const name = m + '@' + k
    const selected = subset.map(row => {
      const point = row.points[name]
      const covered = point.turns.filter(key => row.gold.has(key)).length
      const full = (other: string) => row.points[other + '@' + k].turns.filter(key => row.gold.has(key)).length === row.gold.size
      return { covered, complete: covered === row.gold.size, recall: covered / row.gold.size,
        bm25: full('bm25'), k60: full('k60'), count: point.turns.length, chars: point.chars }
    })
    const complete = selected.filter(p => p.complete).length
    const hits = sum(selected.map(p => p.covered))
    const lengths = selected.map(p => p.chars).sort((a, b) => a - b)
    const paired = (ref: 'bm25' | 'k60') => ({
      gain: selected.filter(p => !p[ref] && p.complete).length,
      loss: selected.filter(p => p[ref] && !p.complete).length,
    })
    return [name, {
      complete, completeRate: round(complete / n), hits, microRecall: round(hits / gold),
      macroRecall: mean(selected.map(p => p.recall)), meanTurns: mean(selected.map(p => p.count)),
      meanChars: mean(lengths), p95Chars: lengths[Math.ceil(0.95 * n) - 1], relativeBM25: paired('bm25'), relativeK60: paired('k60'),
    }] as const
  })))
  return { n, gold, encoded: subset.filter(r => r.encoded).length,
    fullMeanTurns: mean(subset.map(r => r.size)), fullMeanChars: mean(subset.map(r => r.chars)), table }
}
const result = { plan, native: { all: evaluate(native, false), strict: evaluate(native, true) },
  pressure: { all: evaluate(pressure, false), strict: evaluate(pressure, true) } }
save('holdout-results.json', result)
for (const suite of ['native', 'pressure'] as const) for (const group of ['all', 'strict'] as const) {
  const { n, gold, table } = result[suite][group]
  console.log(suite, group, n, gold)
  console.table(Object.fromEntries(Object.entries(table).map(([key, m]) => [key, [
    m.complete, m.hits, m.macroRecall, m.meanChars, m.relativeK60.gain, m.relativeK60.loss,
  ]])))
}

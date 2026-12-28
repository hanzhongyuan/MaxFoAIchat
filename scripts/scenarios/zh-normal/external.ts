import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { verifiedCases } from '../zh-retrieval/cases.ts'
import { collect as hardLookup, limits as hardLimits, type Result } from '../zh-retrieval/ranking.ts'
import { aggregate, evidenceRanks } from '../zh-retrieval/metrics.ts'
import { checkedSet, hash, methods, root } from './cases.ts'
import { collect, type Scored } from './lookup.ts'
import { evaluate } from './metrics.ts'
import { formatComparison } from './external-report.ts'

const normal = checkedSet()
const pressure = verifiedCases()
const path = (name: string) => resolve(root, name)
const json = (name: string) => JSON.parse(readFileSync(path(name), 'utf8'))
const previous = json('artifacts/zh-normal/details.json') as { items: Scored[] }
const priorPressure = json('artifacts/zh-retrieval/details.json') as Result[]
for (const [suite, lock] of [['zh-normal', normal.lock], ['zh-retrieval', pressure.lock]] as const) {
  const summary = json('artifacts/' + suite + '/summary.json')
  assert.deepEqual(summary.lock, lock)
  assert.equal(summary.encoder.kind, 'builtin')
}
const files = () => Object.fromEntries([
  'src/harness/memory/index.ts', 'src/harness/memory/view.ts', 'src/harness/memory/types.ts',
  'src/harness/rag/rank.ts', 'src/harness/rag/vectors.ts', 'src/host/embeddings.ts',
  'scripts/scenarios/retrieval-pressure/fusion.ts', 'artifacts/vector-source/source.json',
  ...['cases.ts', 'lookup.ts', 'metrics.ts', 'external.ts', 'external-report.ts']
    .map(name => 'scripts/scenarios/zh-normal/' + name),
  ...['cases.ts', 'ranking.ts', 'metrics.ts'].map(name => 'scripts/scenarios/zh-retrieval/' + name),
  ...['zh-normal', 'zh-retrieval'].flatMap(suite =>
    ['details.json', 'summary.json', 'summary.md'].map(name => 'artifacts/' + suite + '/' + name)),
].map(name => [name, hash(readFileSync(path(name)))]))
const checksums = files()
// Standalone process, fixed path and content fingerprint. No download or source-table copy.
const expected = 'd213be24330c2b15d4a17af4aad887422b271014f3958ef72b8d6a96741c8d44'
const source = json('artifacts/vector-source/source.json')
const table = path('artifacts/vector-source/model.vec')
const stat = lstatSync(table)
assert(stat.isFile() && stat.size === 50854557 && source.bytes === stat.size)
const digest = createHash('sha256')
for await (const chunk of createReadStream(table)) digest.update(chunk)
assert.equal(digest.digest('hex'), expected)
assert.equal(source.sha256, expected)
process.env.MAXFO_VECTORS_FILE = table
const encoder = embeddingInfo()
assert.equal(encoder.kind, 'file')
assert.equal(encoder.id, 'word2vec/1/' + expected)
assert.equal(encoder.dimensions, 300)
assert.equal(encoder.words, 19971)
console.log('Verified local table', encoder)
const ordinary = collect(normal)
const hard = pressure.trials.map(hardLookup)
for (const [i, t] of ordinary.items.entries()) {
  const original = previous.items[i]
  assert.equal(t.id, original.id)
  assert.equal(t.query, original.query)
  assert.deepEqual(t.gold, original.gold)
  assert.deepEqual(t.results.bm25.order, original.results.bm25.order)
}
for (const [i, t] of hard.entries()) {
  assert.equal(t.id, priorPressure[i].id)
  assert.equal(t.query, priorPressure[i].query)
  assert.deepEqual(t.answerSlots, priorPressure[i].answerSlots)
  assert.deepEqual(t.candidates.map(c => c.key), priorPressure[i].candidates.map(c => c.key))
  assert.deepEqual(t.ranked.current, t.ranked.k60)
  assert.deepEqual(t.ranked.bm25, priorPressure[i].ranked.bm25)
}
assert.deepEqual(checksums, files(), 'Source files or original reports changed')
const comparison = {
  fullCatalog: {
    normal: ordinary.items.filter(t => t.results.k60.order.length === normal.records.length).length,
    pressure: hard.filter(t => t.ranked.k60.length === t.candidates.length).length,
  },
  normal: { builtin: evaluate(previous.items, normal.records), external: evaluate(ordinary.items, normal.records) },
  pressure: { builtin: aggregate(priorPressure), external: aggregate(hard) },
  ranks: {
    normal: ordinary.items.map((t, i) => ({ id: t.id, query: t.query, gold: t.gold,
      prior: previous.items[i].results.k60.evidenceRanks,
      k60: t.results.k60.evidenceRanks, k5cos: t.results.k5cos.evidenceRanks, bm25: t.results.bm25.evidenceRanks })),
    pressure: hard.map((t, i) => ({ id: t.id, query: t.query, gold: t.answerSlots,
      prior: evidenceRanks(priorPressure[i], 'k60'),
      k60: evidenceRanks(t, 'k60'), k5cos: evidenceRanks(t, 'k5cos'), bm25: evidenceRanks(t, 'bm25') })),
  },
}
const report = {
  encoder, node: process.version, icu: process.versions.icu, checksums,
  normalLock: normal.lock, pressureLock: pressure.lock,
  lookups: { normal: ordinary.lookups, pressure: hard.length * 2 * hardLimits.length },
  source: { author: source.author, revision: source.revision, changes: source.changes,
    sha256: expected, license: source.license, licenseUrl: source.licenseUrl, reference: source.reference },
  ...comparison,
}
const out = path('artifacts/zh-normal/external')
mkdirSync(out, { recursive: true })
const details = { normal: ordinary.items, pressure: hard }
for (const [name, value] of [['summary.json', report], ['details.json', details]] as const) {
  const dest = resolve(out, name)
  writeFileSync(dest, JSON.stringify(value, null, 2) + '\n')
  assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')), value)
}
const page = formatComparison(report)
writeFileSync(resolve(out, 'summary.md'), page)
assert.equal(readFileSync(resolve(out, 'summary.md'), 'utf8'), page)
console.table(comparison.normal.external.all)
console.table(comparison.pressure.external.all.filter(r =>
  methods.some(m => m === r.method) && [3, 10, 20, 'all'].includes(r.cut)))

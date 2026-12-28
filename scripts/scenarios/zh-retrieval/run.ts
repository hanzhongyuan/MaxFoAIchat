import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { cuts, methods } from '../retrieval-pressure/fusion.ts'
import { fileDigest, root, verifiedCases } from './cases.ts'
import { aggregate } from './metrics.ts'
import { collect, limits } from './ranking.ts'
import { markdown } from './report.ts'

const { lock, trials } = verifiedCases()
assert.deepEqual(lock.methods, methods)
assert.deepEqual(lock.cutoffs, limits)
assert(cuts.every(c => limits.includes(c)))
console.log('Frozen source', lock.rawSha256, 'expanded', lock.expandedSha256)
// Do not load an optional personal vector table, even if configured in the shell.
delete process.env.MAXFO_VECTORS_FILE
const encoder = embeddingInfo()
assert.equal(encoder.kind, 'builtin')
const out = resolve(root, 'artifacts/zh-retrieval')
const checksums = () => Object.fromEntries([
  'src/harness/memory/index.ts', 'src/harness/memory/view.ts', 'src/harness/rag/rank.ts',
  'src/harness/rag/vectors.ts', 'src/host/embeddings.ts', 'scripts/scenarios/retrieval-pressure/fusion.ts',
  ...['cases.ts', 'holdout.txt', 'holdout.lock.json', 'ranking.ts', 'metrics.ts', 'run.ts', 'report.ts']
    .map(name => 'scripts/scenarios/zh-retrieval/' + name),
].map(path => [path, fileDigest(path)]))
const files = checksums()
const items = trials.map(collect)
assert.deepEqual(checksums(), files, 'Inputs changed during scoring')
const report = {
  lock, files, encoder, node: process.version, icu: process.versions.icu,
  lookups: items.length * 2 * limits.length, ...aggregate(items),
}
mkdirSync(out, { recursive: true })
for (const [name, value] of [['summary', report], ['details', items]] as const) {
  const file = resolve(out, name + '.json')
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), value)
}
const page = markdown(items, report, lock)
writeFileSync(resolve(out, 'summary.md'), page)
assert.equal(readFileSync(resolve(out, 'summary.md'), 'utf8'), page)
console.log('Fallback', report.fallback, 'default', report.defaultMatches, 'evidence', report.goldChannel)
console.table(report.all.filter(r => r.cut === 10 || r.cut === 3 || r.cut === 20))

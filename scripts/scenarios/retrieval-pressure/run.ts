import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { sha256 } from '../longmem/data.ts'
import { loadTrials } from './cases.ts'
import { rank } from './ranking.ts'
import { aggregate, score } from './metrics.ts'
import { markdown } from './report.ts'

const root = resolve(import.meta.dirname, '../../..')
const out = resolve(root, 'artifacts/retrieval-pressure')
assert(!process.env.MAXFO_VECTORS_FILE?.trim() && embeddingInfo().kind === 'builtin')
const { selection, trials } = loadTrials()
const checksums = Object.fromEntries([
  'src/harness/memory/view.ts', 'src/harness/rag/rank.ts', 'src/harness/rag/vectors.ts',
  'src/host/embeddings.ts', 'scripts/scenarios/retrieval-pressure/cases.ts',
  'scripts/scenarios/retrieval-pressure/ranking.ts', 'scripts/scenarios/retrieval-pressure/metrics.ts',
  'scripts/scenarios/retrieval-pressure/run.ts', 'scripts/scenarios/retrieval-pressure/report.ts',
].map(path => [path, sha256(readFileSync(resolve(root, path)))]))
const native = []
const pressure = []
for (const trial of trials) {
  const { query, history, distractors } = trial
  native.push(score(trial, rank(query, history, true)))
  pressure.push(score(trial, rank(query, [...history, ...distractors], false)))
  if (native.length % 20 === 0) console.log('Checked %d / %d', native.length, trials.length)
}
const report = {
  selection, checksums, node: process.version, icu: process.versions.icu,
  encoder: embeddingInfo().id, lookupChecks: native.length * 3,
  native: aggregate(native), pressure: aggregate(pressure),
}
mkdirSync(out, { recursive: true })
const dest = resolve(out, 'summary.json')
writeFileSync(dest, JSON.stringify(report, null, 2) + '\n')
assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')), report)
writeFileSync(resolve(out, 'summary.md'), markdown(report))
for (const suite of ['native', 'pressure'] as const) {
  console.log(suite)
  console.table(report[suite].all)
}

import assert from 'node:assert/strict'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { checkedSet, hash, root } from './cases.ts'
import { collect } from './lookup.ts'
import { evaluate } from './metrics.ts'
import { markdown } from './report.ts'

const dataset = checkedSet()
console.log('Locked', dataset.lock)
delete process.env.MAXFO_VECTORS_FILE
const encoder = embeddingInfo()
assert.equal(encoder.kind, 'builtin')
const checksums = () => Object.fromEntries([
  'src/harness/memory/index.ts', 'src/harness/memory/view.ts', 'src/harness/memory/types.ts',
  'src/harness/rag/rank.ts', 'src/harness/rag/vectors.ts', 'src/host/embeddings.ts',
  'scripts/scenarios/retrieval-pressure/fusion.ts',
  ...['cases.ts', 'lookup.ts', 'metrics.ts', 'run.ts', 'report.ts']
    .map(name => 'scripts/scenarios/zh-normal/' + name),
].map(filename => [filename, hash(readFileSync(resolve(root, filename)))]))
const files = checksums()
const { items, lookups } = collect(dataset)
assert.deepEqual(checksums(), files)
assert.deepEqual(checkedSet().lock, dataset.lock)
const report = {
  lock: dataset.lock, node: process.version, icu: process.versions.icu,
  files, encoder, lookups, ...evaluate(items, dataset.records),
}
const output = resolve(root, 'artifacts/zh-normal')
mkdirSync(output, { recursive: true })
const details = { records: dataset.records.map(({ id, body }) => ({ id, body })), items }
for (const [name, data] of [['details.json', details], ['summary.json', report]] as const) {
  const path = resolve(output, name)
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), data)
}
const page = markdown(report, items)
const path = resolve(output, 'summary.md')
writeFileSync(path, page)
assert.equal(readFileSync(path, 'utf8'), page)
console.log('Verified calls', report.lookups, 'unencoded queries', report.unencoded)
console.table(report.all)

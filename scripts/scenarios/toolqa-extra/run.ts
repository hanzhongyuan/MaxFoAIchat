import assert from 'node:assert/strict'
import { globSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runSuite } from '../../evals/run.ts'
import { fixture } from './case.ts'
import { digest, output } from './history.ts'
import { select, sources } from './source.ts'

export function prepare() {
  const { chosen, excluded, prior } = select()
  const cases = chosen.map(fixture)
  const files = ['run.ts','history.ts','source.ts','case.ts','../../evals/run.ts','../../evals/engine.ts',
    '../../evals/queue.ts','../../../src/harness/runtime/loop.ts']
  const hashes = Object.fromEntries(files.map(f => [f, digest(join(import.meta.dirname, f))]))
  const manifest = {
    sources, prior, excluded, hashes, groups: [[1,6],[2,8],[3,4],[5,7]],
    selection: 'Remove previously used IDs and normalized first-line prompts. Among historical records with both endpoints present, ' +
      'take the smallest interval by row count, then lowest ID, for each of families 0,1,2,5,6,7,8,12. ' +
      'Require recomputed agreement with the upstream label or stop. No substitution.',
    table: { rows: 5683, first: '2000-01-03', last: '2022-06-03', upstreamReportedRows: 5746,
      note: 'Public CSV snapshot citing the same Kaggle dataset. Not the complete ToolQA external corpus.' },
    protocol: 'Discover tools, open the exact interval and read every block with the relevant aggregation. ' +
      'Require valid receipts and matching evidence, then trimmed exact match. Incorrect or incomplete cases count as zero.',
    cases: cases.map(({ task, index }) => ({ id: task.id, rows: index.rows, blocks: index.blocks.length })),
    deliveryMode: 'discover', attempt: 1,
  }
  return { cases, chosen, manifest }
}

if (import.meta.main) {
  delete process.env.MAXFO_VECTORS_FILE
  const { cases, manifest } = prepare()
  mkdirSync(output, { recursive: true })
  assert.equal(globSync('round-*/frozen.json', { cwd: output }).length, 0, 'First attempt is already frozen')
  const root = mkdtempSync(join(output, 'round-'))
  writeFileSync(join(root, 'frozen.json'), JSON.stringify({
    startedAt: new Date().toISOString(), node: process.version, ...manifest,
  }, null, 2) + '\n', { flag: 'wx' })
  const summary = await runSuite({ suite: 'toolqa', deliveryMode: 'discover' }, () => cases.map(c => c.task), root)
  if (summary.incomplete) process.exitCode = 1
}

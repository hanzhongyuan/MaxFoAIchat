import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runSuite } from '../../evals/run.ts'
import { digest, hashes, history, output, revision, select } from './data.ts'
import { instruction, makeCase } from './case.ts'

export function plan() {
  const items = select()
  const code = ['run.ts', 'case.ts', 'data.ts', '../../evals/queue.ts', '../../evals/engine.ts',
    '../../evals/run.ts', '../../../src/harness/runtime/loop.ts']
  return {
    revision, hashes, code: Object.fromEntries(code.map(file => [file, digest(join(import.meta.dirname, file))])),
    instruction, attempt: 1, deliveryMode: 'discover', source: 'TAT-QA dev',
    rules: 'Upstream TaTQAEmAndF1 on the first two fields (number as a string, scale). Local exact numeric and scale match, valid read receipts, all required numeric references and no unread citations. Incomplete cases count as failures.',
    cases: items.map(({ context, question, number, group, required, q, tableId }) =>
      ({ context, question, number, group, required, uid: q.uid, tableId })),
  }
}
if (import.meta.main) {
  delete process.env.MAXFO_VECTORS_FILE
  const items = select()
  const config = plan()
  const prior = history(items)
  console.log('历史首轮请求', prior.length, '入选题数', items.length)
  if (process.argv[2] === '--check') process.exit(0)
  assert.equal(process.argv.length, 2)
  const root = join(output, 'first')
  assert.ok(!existsSync(root), 'First round already exists')
  mkdirSync(root)
  writeFileSync(join(root, 'frozen.json'), JSON.stringify({ ...config, prior,
    started: new Date().toISOString(), node: process.version }, null, 2) + '\n', { flag: 'wx' })
  const summary = await runSuite({ suite: 'tables', deliveryMode: 'discover' }, () => items.map(makeCase), root)
  if (summary.incomplete) process.exitCode = 1
}

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runSuite } from '../../evals/run.ts'
import { buildCase, sample } from '../../evals/toolqa/index.ts'
import { corpus, load, questions } from '../../evals/toolqa/source.ts'
import type { EvalCase } from '../../evals/types.ts'

export const selected = ['0005', '0012', '0053', '0057', '0063', '0076'].map(n => 'hard-scirex-' + n)
export const output = resolve(import.meta.dirname, '../../../artifacts/multiturn-additional')
const files = ['run.ts', '../../evals/toolqa/index.ts', '../../evals/toolqa/source.ts',
  '../../evals/run.ts', '../../evals/queue.ts', '../../evals/engine.ts']
export function hashes() {
  return Object.fromEntries(files.map(file => [file,
    createHash('sha256').update(readFileSync(join(import.meta.dirname, file))).digest('hex')]))
}

// Keep upstream order and take the first eligible question for each new task type.
function cases() {
  const { rows, papers } = load()
  const picked = new Map<string, EvalCase>()
  for (const row of rows) {
    if (sample.includes(row.qid)) continue
    const match = /^Which method achieves the highest (.+) score on (.+) dataset for (.+) task\?$/.exec(row.question)
    if (!match || picked.has(match[3])) continue
    try {
      picked.set(match[3], buildCase(row, papers))
    } catch (error) {
      if (!(error instanceof Error && error.message === 'ToolQA evidence mismatch ' + row.qid)) throw error
    }
    if (picked.size === selected.length) break
  }
  const tasks = [...picked.values()]
  assert.deepEqual(tasks.map(t => t.id), selected)
  return tasks
}

if (import.meta.main) {
  delete process.env.MAXFO_VECTORS_FILE
  const tasks = cases()
  mkdirSync(output, { recursive: true })
  const root = mkdtempSync(join(output, 'round-'))
  writeFileSync(join(root, 'frozen.json'), JSON.stringify({
    startedAt: new Date().toISOString(), node: process.version, selected, excluded: sample,
    selection: 'Original order, first eligible question per distinct task, six tasks.',
    deliveryMode: 'discover', attempt: 1, hashes: hashes(),
    sources: [questions, corpus].map(({ raw, bytes, sha256 }) => ({ raw, bytes, sha256 })),
  }, null, 2) + '\n', { flag: 'wx' })
  const summary = await runSuite({ suite: 'toolqa', deliveryMode: 'discover' }, () => tasks, root)
  if (summary.incomplete) process.exitCode = 1
}

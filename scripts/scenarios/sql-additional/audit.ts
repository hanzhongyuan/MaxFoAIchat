import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import type { EvalResult } from '../../evals/engine.ts'
import { fingerprint } from '../../review/bridge.ts'
import { preflight } from './preflight.ts'

// Read-only report on the original exchanges. Never submit a new model reply.
const run = process.argv[2]
assert.match(run, /^run-[A-Za-z0-9]{6}$/u)
const directory = new URL('../../../artifacts/sql-additional/' + run + '/', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, directory), 'utf8')
const { selected, plan } = await preflight()
assert.deepEqual(JSON.parse(read('plan.json')), plan)
const summary = JSON.parse(read('summary.json'))
assert.equal(summary.length, selected.length)
const rows = selected.map((item, index) => {
  const { result, witnesses } = JSON.parse(read('results/' + item.id + '.json')) as {
    result: EvalResult, witnesses: { name: string, request: string, reply: string }[]
  }
  assert.equal(item.id, result.id)
  assert.equal(item.sourceId, summary[index].sourceId)
  assert.equal(result.score.passed, summary[index].passed)
  assert.equal(witnesses.length, result.turns)
  for (const [turn, witness] of witnesses.entries()) {
    assert.equal(witness.name, item.id + '-' + String(turn + 1).padStart(2, '0') + '.json')
    const reply = read('answers/' + witness.name)
    assert.equal(witness.request, fingerprint(read('requests/' + witness.name)))
    assert.equal(witness.reply, fingerprint(reply))
    if (turn < witnesses.length - 1) assert.ok(Array.isArray(JSON.parse(reply).calls))
    else if ('answer' in JSON.parse(reply)) assert.equal(JSON.parse(reply).answer, result.answer)
  }
  let parsed: unknown
  try { parsed = JSON.parse(result.answer) } catch { /* A raw text reply is not a JSON answer. */ }
  const checked = item.sourceId === '1217' ? Number((item.recomputed as string[])[1]) : item.recomputed
  const answerMatch = same(parsed, checked)
  if (result.score.details) assert.equal(answerMatch, result.score.details.answerMatch)
  const business = result.trace.filter(t => t.kind === 'business')
  const failures = result.trace.filter(t => t.status !== 'succeeded').map(t => ({ kind: t.kind, reason: t.reason }))
  const readOps = business.filter(t => 'operation' in t.args)
  const ordered = readOps.filter(t => 'orderBy' in t.args).length
  const counts = readOps.filter(t => t.args.operation === 'count' || t.args.operation === 'count_distinct').length
  const failure = result.score.passed ? null : result.score.reason
  return { sourceId: item.sourceId, id: item.id, turns: result.turns, business: business.length, counts, ordered,
    failures, answerMatch, queryMatch: result.score.details?.queryMatch, passed: result.score.passed, failure }
})
console.log(JSON.stringify({ run, rows, totals: {
  cases: rows.length, passed: rows.filter(row => row.passed).length,
  answers: rows.filter(row => row.answerMatch).length, queries: rows.filter(row => row.queryMatch).length,
  turns: rows.reduce((n, row) => n + row.turns, 0),
  business: rows.reduce((n, row) => n + row.business, 0),
  failedCalls: rows.reduce((n, row) => n + row.failures.length, 0),
} }, null, 2))

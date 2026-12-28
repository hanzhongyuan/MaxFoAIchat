import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runSuite } from '../../evals/run.ts'
import { cases as bfcl } from '../../evals/bfcl/index.ts'
import { cases as callmix } from '../../evals/callmix/index.ts'
import { cases as dbbench } from '../../evals/dbbench/index.ts'
import { cases as workflows } from '../../evals/workflows/index.ts'
import { cases as dbtransfer } from '../../evals/dbtransfer/index.ts'
import { cases as fntransfer } from '../../evals/fntransfer/index.ts'
import { cases as codetransfer } from '../../evals/codetransfer/index.ts'

export const root = resolve(import.meta.dirname, '../../..')
export const source = 'artifacts/eval-reports/report-fqFdfx'
const loaders = { bfcl, callmix, dbbench, workflows, dbtransfer, fntransfer, codetransfer }
type Suite = keyof typeof loaders
type Run = {
  suite: string, directory: string, total: number, passed: number, deliveryMode: string,
  failures: { number: number, id: string, location: string, incomplete: boolean }[]
}

// Take the entire set of failed direct cases from the first report, exactly once per ID.
export function selection() {
  const { first }: { first: { runs: Run[] } } = JSON.parse(readFileSync(resolve(root, source, 'report.json'), 'utf8'))
  assert.equal(first.runs.reduce((n, run) => n + run.total, 0), 120)
  assert.equal(first.runs.reduce((n, run) => n + run.passed, 0), 113)
  const rows = first.runs.flatMap(run => run.failures.map(failure => {
    assert.equal(run.deliveryMode, 'direct')
    assert.equal(failure.incomplete, false)
    assert(Object.hasOwn(loaders, run.suite))
    const suite = run.suite as Suite
    return { suite, original: run.directory, ...failure }
  }))
  assert.equal(rows.length, 7)
  assert.equal(new Set(rows.map(row => row.suite)).size, 7)
  return rows
}

export function selectCase({ suite, number, id }: ReturnType<typeof selection>[number]) {
  const loadCases = loaders[suite]
  const cases = loadCases()
  const chosen = cases[number - 1]
  for (const scenario of cases) if (scenario !== chosen) scenario.close?.()
  assert.equal(chosen?.id, id)
  return chosen
}

if (import.meta.main) {
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  const summaries = await Promise.all(selection().map(row =>
    runSuite({ suite: row.suite, deliveryMode: 'direct' }, () => [selectCase(row)], root, controller.signal)))
  if (summaries.some(summary => summary.incomplete)) process.exitCode = 1
}

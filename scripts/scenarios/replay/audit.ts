import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runEvaluation, type EvalResult, type EvalReply, type EvalPacket } from '../../evals/engine.ts'
import { root, selectCase, selection, source } from './run.ts'

type Row = ReturnType<typeof selection>[number]
type Stored = EvalResult & { number: number, attempt: number, deliveryMode?: string, incomplete: boolean }
const read = (path: string) => readFileSync(resolve(root, path))
const json = <T>(path: string): T => JSON.parse(read(path).toString('utf8').replace(/^\uFEFF/u, ''))
const digest = (path: string) => createHash('sha256').update(read(path)).digest('hex')
const pad = (n: number) => String(n).padStart(4, '0')

// Independently count the full first set, but only re-execute the 7 pairs below.
function baseline() {
  const report = json<{ first: { runs: {
    suite: string, directory: string, total: number, passed: number, calls: number, succeededCalls: number,
    failures: { number: number, id: string }[]
  }[], totals: Record<string, number> } }>(source + '/report.json')
  const seen = new Set<string>()
  let passed = 0, calls = 0
  for (const run of report.first.runs) {
    assert(/^[a-z]+-[a-zA-Z0-9]{6}$/u.test(run.directory) && run.directory.startsWith(run.suite + '-'))
    const results = Array.from({ length: run.total }, (_, i) => {
      const record = json<Stored>(`artifacts/evals/${run.directory}/results/${pad(i + 1)}.json`)
      assert.equal(record.suite, run.suite)
      assert.equal(record.deliveryMode ?? 'direct', 'direct')
      assert.equal(record.number, i + 1)
      assert.equal(record.attempt, 1)
      assert.equal(record.incomplete, false)
      seen.add(record.suite + '/' + record.id)
      return record
    })
    assert.deepEqual(results.filter(r => !r.score.passed).map(({ number, id }) => ({ number, id })),
      run.failures.map(({ number, id }) => ({ number, id })))
    assert.equal(results.filter(r => r.score.passed).length, run.passed)
    const trace = results.flatMap(r => r.trace)
    assert.equal(trace.length, run.calls)
    assert.equal(trace.filter(op => op.status === 'succeeded').length, run.succeededCalls)
    passed += run.passed
    calls += run.calls
  }
  assert.equal(seen.size, 120)
  assert.equal(passed, 113)
  assert.equal(calls, 220)
  assert.deepEqual(report.first.totals, { total: 120, completed: 120, incomplete: 0, passed,
    score: passed / 120, calls, succeededCalls: 220 })
  assert.equal(report.first.runs.reduce((n, run) => n + run.succeededCalls, 0), calls)
  return { source, total: seen.size, passed, calls,
    markdownSHA256: digest(source + '/report.md'), jsonSHA256: digest(source + '/report.json') }
}

// Feed archived replies to a fresh AgentLoop. Check every outgoing packet and the
// entire tool ledger, including arguments, output and receipts, before accepting the score.
async function verify(row: Row, directory: string, number: number) {
  const base = 'artifacts/evals/' + directory
  const location = base + '/results/' + pad(number) + '.json'
  const record = json<Stored>(location)
  assert.equal(record.deliveryMode ?? 'direct', 'direct')
  assert.equal(record.attempt, 1)
  assert.equal(record.number, number)
  assert.equal(record.incomplete, false)
  assert.equal(record.suite, row.suite)
  assert.equal(record.id, row.id)
  const packets: { file: string, packet: EvalPacket }[] = []
  const result = await runEvaluation(row.suite, selectCase(row), async packet => {
    const file = pad(number) + '-' + String(packet.turn).padStart(2, '0') + '.json'
    packets.push({ file, packet })
    return json<EvalReply>(base + '/answers/' + file)
  }, { deliveryMode: 'direct' })
  assert.equal(packets.length, record.turns)
  for (const { file, packet } of packets) {
    assert.deepEqual(packet, json<EvalPacket>(base + '/requests/' + file), directory + '/' + file)
  }
  assert.equal(result.turns, record.turns)
  assert.equal(result.answer, record.answer)
  assert.deepEqual(result.trace, record.trace)
  assert.deepEqual(result.score, record.score)
  const catalog = result.trace.filter(call => call.name === 'find_tool').length
  const operations = result.trace.map(call => call.name)
  const succeeded = result.trace.filter(call => call.status === 'succeeded').length
  return { packet: packets[0].packet, summary: {
    location, sha256: digest(location), turns: result.turns, operations,
    calls: operations.length, succeeded, catalog, business: operations.length - catalog, score: result.score,
  } }
}

export async function audit(directories: string[]) {
  const rows = selection()
  assert.equal(directories.length, rows.length)
  const first = baseline()
  type Summary = Awaited<ReturnType<typeof verify>>['summary']
  const pairs: { suite: string, id: string, first: Summary, retest: Summary }[] = []
  for (const row of rows) {
    const directory = directories.find(dir => dir.startsWith(row.suite + '-'))
    assert(directory && /^[a-z]+-[a-zA-Z0-9]{6}$/u.test(directory) && directory !== row.original)
    const before = await verify(row, row.original, row.number)
    const after = await verify(row, directory, 1)
    assert.equal(before.summary.location, row.location)
    assert.equal(before.summary.score.passed, false)
    assert.deepEqual(before.packet, after.packet)
    const saved = json<{ total: number, passed: number, incomplete: number, calls: number, succeededCalls: number }>(
      'artifacts/evals/' + directory + '/summary.json')
    assert.equal(saved.total, 1)
    assert.equal(saved.incomplete, 0)
    assert.equal(saved.passed, Number(after.summary.score.passed))
    assert.equal(saved.calls, after.summary.calls)
    assert.equal(saved.succeededCalls, after.summary.succeeded)
    pairs.push({ suite: row.suite, id: row.id, first: before.summary, retest: after.summary })
  }
  const totals = (key: 'first' | 'retest') => {
    const results = pairs.map(pair => pair[key])
    const sum = (field: 'calls' | 'succeeded' | 'turns' | 'catalog' | 'business') =>
      results.reduce((total, result) => total + result[field], 0)
    return { total: results.length, passed: results.filter(result => result.score.passed).length,
      turns: sum('turns'), calls: sum('calls'), succeeded: sum('succeeded'),
      catalog: sum('catalog'), business: sum('business') }
  }
  return { first, direct: { firstFailures: totals('first'), blindRetest: totals('retest') }, pairs }
}

if (import.meta.main) console.log(JSON.stringify(await audit(process.argv.slice(2)), null, 2))

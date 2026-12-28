import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { databaseCase } from '../scripts/evals/dbbench/index.ts'
import { holdoutCase } from '../scripts/evals/dbhard/index.ts'
import { businessRef, runEvaluation, type EvalPacket, type EvalReply } from '../scripts/evals/engine.ts'
import { checkSuite } from '../scripts/evals/queue.ts'
import { buildCase as tableCase } from '../scripts/evals/tables/index.ts'
import type { CaseLoader } from '../scripts/evals/types.ts'

const miss = { name: 'find_tool', args: { query: '', service: 'absent-service' } }
const load = { name: 'find_tool', args: { ref: businessRef('db_select') } }
const query = {
  name: 'db_select',
  args: { operation: 'list', column: 'City', filters: [{ column: 'Size', op: '<', value: 3 }] },
}

for (const suite of ['dbbench', 'dbhard']) {
  test(suite + ' distinguishes an empty catalog, a fabricated result and an executed empty query', async () => {
    const problem = {
      description: 'Which cities have size under three?', label: ['none'], type: ['comparison'],
      table: { table_name: 'Cities', table_info: { columns: [{ name: 'City' }, { name: 'Size' }], rows: [['Oslo', '3']] } },
    }
    const fixture = () => suite === 'dbbench' ? databaseCase(1, problem) : holdoutCase('sample', problem)
    const answer = suite === 'dbbench' ? '[]' : '["none"]'
    const run = (replies: EvalReply[]) => runEvaluation(suite, fixture(),
      async packet => replies[packet.turn - 1] ?? { answer }, { deliveryMode: 'discover' })
    const skipped = await run([{ calls: [miss] }])
    assert.deepEqual(skipped.trace[0].output, [])
    assert.equal(skipped.score.passed, false)
    assert.equal(skipped.businessScore?.passed, false)
    const actual = await run([{ calls: [miss] }, { calls: [load] }, { calls: [query] }])
    assert.equal(actual.score.passed, true)
    assert.equal(actual.businessScore?.passed, true)
    const call = actual.trace[2]
    assert.deepEqual(call.output, { values: [], truncated: false })
    assert.ok(call.receipt && call.receipt === call.operationId)

    const other = fixture()
    try {
      // Even a genuine receipt from an independent run cannot create private evidence.
      assert.equal((await other.score(answer, [call])).passed, false)
      await other.tools![0].execute(query.args)
      for (const status of ['unknown', 'unsettled', 'blocked', 'failed']) {
        const uncertain = { ...call, status }
        assert.equal((await other.score(answer, [uncertain])).passed, false)
      }
    } finally { other.close?.() }
  })
}

test('Changing only the private table answer changes the verdict and leaves the entire visible conversation intact', async () => {
  const observed: EvalPacket[][] = []
  for (const expected of ['43', '916271']) {
    const item = tableCase({ id: 'sample', question: 'Sum the entries.', table: '20 + 23', expected, unit: '' })
    const packets: EvalPacket[] = []
    const result = await runEvaluation('tables', item, async packet => {
      packets.push(packet)
      return packet.turn === 1 ? { calls: [{ name: 'read_table', args: {} }] } : { answer: '43' }
    })
    assert.equal(result.score.passed, expected === '43')
    observed.push(packets)
  }
  assert.deepEqual(observed[0], observed[1])
  assert.doesNotMatch(JSON.stringify(observed), /916271|golden_answer_list|businessScore/u)
})

// Opt in explicitly. The dated local archive and its data caches are not distributed with the repository.
// node tests/eval-integrity-extra.test.ts --replay-archive
if (process.argv.includes('--replay-archive')) test('Replay report-C3CsZn without writing any new runs', async () => {
  const root = join(import.meta.dirname, '..', 'artifacts')
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
  const report = read(join(root, 'eval-reports', 'report-C3CsZn', 'report.json'))
  const direct = new Map<string, { prompt: string, passed: boolean, businessPassed: boolean }>()
  const directReceipts = new Set<string>()
  const privateFields = /ground_truth|answer_md5|target_scores|evaluation_criteria|businessScore|golden_answer_list/u
  for (const [mode, group] of [['direct', report.first], ['discover', report.discover.retest]] as const) {
    let total = 0, turns = 0, business = 0, searches = 0, empty = 0, loads = 0, passed = 0, businessPassed = 0
    let matchedPassed = 0, reusedCatalog = 0, reusedBusiness = 0, namedCases = 0, namedQueries = 0
    const ids = new Set<string>()
    for (const run of group.runs) {
      const suite = checkSuite(run.suite)
      assert.match(run.directory, /^[a-z]+-[a-zA-Z0-9]{6}$/u)
      assert.equal(run.directory.split('-')[0], suite)
      assert.equal(run.deliveryMode, mode)
      const folder = join(root, 'evals', run.directory)
      const summary = read(join(folder, 'summary.json'))
      const { cases }: { cases: CaseLoader } = await import('../scripts/evals/' + suite + '/index.ts')
      const scenarios = await cases()
      assert.equal(scenarios.length, run.total)
      assert.equal(summary.cases.length, run.total)
      let count = 0, points = 0
      for (const [i, item] of scenarios.entries()) {
        const key = suite + '/' + item.id
        const number = String(i + 1).padStart(4, '0')
        const saved = read(join(folder, 'results', number + '.json'))
        const row = summary.cases[i]
        const { number: order, deliveryMode, attempt, incomplete, ...result } = saved
        assert.deepEqual([order, deliveryMode ?? 'direct', attempt, incomplete], [i + 1, mode, 1, false])
        assert.deepEqual([row.id, row.passed, row.calls, row.turns, row.reason],
          [item.id, result.score.passed, result.trace.length, result.turns, result.score.reason])
        const packets: EvalPacket[] = []
        const actual = await runEvaluation(suite, item, async packet => {
          packets.push(packet)
          return read(join(folder, 'answers', number + '-' + String(packet.turn).padStart(2, '0') + '.json'))
        }, { deliveryMode: mode })
        // Report only the mismatched file. Do not print raw customer data or tool responses.
        assert.ok(isDeepStrictEqual(actual, result), run.directory + '/results/' + number)
        if (mode === 'direct') {
          assert.ok(!direct.has(key))
          // Only callmix and workflows used the catalog in direct mode. Both have read-only graders.
          const filtered = actual.trace.filter(call => call.name !== 'find_tool')
          const projection = filtered.length === actual.trace.length ? actual.score : await item.score(actual.answer, filtered)
          direct.set(key, { prompt: item.prompt, passed: actual.score.passed, businessPassed: projection.passed })
        } else {
          const first = direct.get(key)
          assert.ok(first && first.prompt === item.prompt, key)
          matchedPassed += Number(first.passed)
          assert.equal(first.businessPassed, actual.businessScore?.passed, key)
          const given = item.tools!.map(tool => tool.name).filter(name => item.prompt.includes(name))
          namedCases += Number(given.length > 0)
          namedQueries += actual.trace.filter(call => call.kind === 'catalog' &&
            typeof call.args.query === 'string' && given.includes(call.args.query)).length
          assert.deepEqual([row.businessPassed, row.businessReason],
            [actual.businessScore?.passed, actual.businessScore?.reason])
        }
        for (const packet of packets) {
          const name = number + '-' + String(packet.turn).padStart(2, '0') + '.json'
          assert.ok(isDeepStrictEqual(packet, read(join(folder, 'requests', name))), run.directory + '/requests/' + name)
          assert.ok(!privateFields.test(JSON.stringify(packet)), run.directory + '/requests/' + name)
        }
        for (const entry of actual.trace) {
          assert.equal(entry.status, 'succeeded')
          const id = entry.operationId ?? entry.receipt
          if (id) {
            assert.match(id, /^[0-9a-f]{64}$/u)
            assert.ok(!ids.has(id))
            ids.add(id)
          }
          if (entry.name === 'find_tool') {
            assert.equal(entry.receipt, undefined)
            if (entry.operationId && directReceipts.has(entry.operationId)) reusedCatalog++
            if ('query' in entry.args) {
              searches++
              assert.ok(Array.isArray(entry.output))
              if (!entry.output.length) empty++
            } else loads++
          } else {
            business++
            assert.ok(entry.receipt)
            if (mode === 'direct') directReceipts.add(entry.receipt)
            else {
              assert.equal(entry.operationId, entry.receipt)
              if (directReceipts.has(entry.receipt)) reusedBusiness++
            }
          }
        }
        total++
        count += packets.length
        points += Number(actual.score.passed)
        businessPassed += Number(actual.businessScore?.passed === true)
      }
      for (const path of ['requests', 'answers']) {
        assert.equal(readdirSync(join(folder, path)).filter(file => file.endsWith('.json')).length, count)
      }
      assert.equal(points, run.passed)
      assert.equal(points, summary.passed)
      passed += points
      turns += count
    }
    assert.deepEqual([total, passed, turns, business, searches, empty, loads, businessPassed],
      mode === 'direct' ? [84, 80, 181, 142, 7, 4, 0, 0] : [50, 34, 241, 116, 91, 29, 77, 48])
    assert.deepEqual([group.totals.total, group.totals.passed, group.totals.incomplete], [total, passed, 0])
    assert.equal(group.totals.calls, business + searches + loads)
    assert.equal(group.totals.succeededCalls, group.totals.calls)
    assert.equal(group.totals.score, passed / total)
    if (mode === 'discover') {
      assert.deepEqual([group.totals.catalogCalls, group.totals.businessCalls, group.totals.businessPassed],
        [searches + loads, business, businessPassed])
      assert.equal(group.totals.businessScore, businessPassed / total)
      assert.deepEqual([matchedPassed, reusedCatalog, reusedBusiness], [47, 74, 8])
      assert.deepEqual([namedCases, namedQueries], [21, 26])
    }
  }
})

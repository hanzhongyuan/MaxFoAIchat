import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { cases, databaseCase } from '../scripts/evals/dbbench/index.ts'
import { openTable } from '../scripts/evals/dbbench/query.ts'
import { bytes, cache, verify } from '../scripts/evals/dbbench/source.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'

function sample(label: string[], rows = [['East', '5.'], ['West', '1,736'], ['WEST', '304']]) {
  return databaseCase(999, {
    description: 'Find the requested values.',
    label,
    table: { table_name: 'test', table_info: { columns: [{ name: 'Area' }, { name: 'Size' }], rows } },
  })
}
const west = { column: 'Area', op: '=', value: 'west' }
const request = { column: 'Size', operation: 'list', filters: [west] }
const name = 'db_select'

test('DBBench runs through AgentLoop with a blind first turn and a real SQLite result', async () => {
  const scenario = sample(['1736.0', '304'])
  const result = await runEvaluation('dbbench', scenario, async packet => {
    if (packet.turn === 1) {
      assert.doesNotMatch(JSON.stringify(packet), /1736|1,736|304|label|expected/)
      return { calls: [{ name, args: request }] }
    }
    const { output } = JSON.parse(packet.messages.at(-1)!.content)
    return { answer: JSON.stringify(output.values.reverse()) }
  })
  assert.equal(result.turns, 2)
  assert.equal(result.trace[0]?.status, 'succeeded')
  assert.deepEqual(result.trace[0]?.output, { values: [1736, 304], truncated: false })
  assert.equal(result.score.passed, true)
})

test('DBBench requires both an accurate answer and an authentic, complete, per-case query', async t => {
  const item = sample(['1736', '304'])
  const other = sample(['1736', '304'])
  t.after(() => { item.close?.(); other.close?.() })
  const output = await item.tools![0].execute(request)
  const call = { name, args: request, output }
  const answer = '["1,736",304]'
  assert.equal((await item.score(answer, [call])).passed, true)
  assert.equal((await item.score(answer, [])).passed, false)
  assert.equal((await other.score(answer, [call])).passed, false)
  assert.equal((await item.score(answer, [{ ...call, output: {} }])).passed, false)
  assert.equal((await item.score(answer, [{ ...call, args: {} }])).passed, false)
  const failed = { ...call, status: 'failed' }
  assert.equal((await item.score(answer, [failed])).passed, false)
  for (const text of ['[1736]', '[1736,304,304]', '[1736,304] extra', '[null]', '[[1736],304]']) {
    assert.equal((await item.score(text, [call])).passed, false)
  }
})

test('DBBench distinguishes empty results from an invalid submission or partial page', async t => {
  const item = sample(['none'])
  const answers = Array<string>(16).fill('2')
  const many = sample(answers, Array<string[]>(17).fill(['west', '2']))
  t.after(() => { item.close?.(); many.close?.() })
  const args = { ...request, filters: [{ column: 'Size', op: '<', value: 5 }] }
  const output = await item.tools![0].execute(args)
  assert.deepEqual(output, { values: [], truncated: false })
  assert.equal((await item.score('[]', [{ name, args, output }])).passed, true)
  assert.equal((await item.score('', [{ name, args, output }])).passed, false)
  const truncated = await many.tools![0].execute(request)
  assert.deepEqual(truncated, { values: answers.map(Number), truncated: true })
  assert.equal((await many.score(JSON.stringify(answers), [{ name, args: request, output: truncated }])).passed, false)
})

test('DBBench binds values, checks filters and disallows SQL and unknown identifiers', t => {
  const db = openTable(['Area', 'Size'], [['west', '1,736'], ['WEST', '304'], ['east', '1840']])
  t.after(db.close)
  const filters = [west, { column: 'Size', op: '<', value: 1736 }]
  assert.deepEqual(db.select({ ...request, filters }).values, [304])
  for (const [operation, value] of Object.entries({ count: 2, sum: 2040, min: 304, max: 1736, avg: 1020 })) {
    assert.deepEqual(db.select({ ...request, operation }).values, [value])
  }
  assert.deepEqual(db.select({ ...request, filters: [{ ...west, value: "' OR 1=1" }] }).values, [])
  for (const extra of [
    { sql: 'SELECT 1' }, { column: '*' }, { column: 'sqlite_master' }, { operation: 'update' },
    { filters: Array(7).fill(west) }, { filters: [{ ...west, value: 'x'.repeat(121) }] },
    { filters: [{ ...west, op: 'LIKE' }] }, { filters: [{ ...west, column: 'unlisted' }] },
  ]) assert.throws(() => db.select({ ...request, ...extra }))
  db.close()
  assert.throws(() => db.select(request))
})

test('DBBench refuses changed snapshots, even of the right length', () => {
  assert.throws(() => verify(new Uint8Array()))
  assert.throws(() => verify(new Uint8Array(bytes)))
})

test('DBBench loads only the eight pinned read-only cases when cached', { skip: !existsSync(cache) }, t => {
  const items = cases()
  t.after(() => items.forEach(item => item.close?.()))
  assert.deepEqual(items.map(item => Number(item.id.slice(-3))), [5, 8, 10, 11, 15, 17, 19, 20])
  for (const item of items) assert.deepEqual(item.tools?.map(tool => tool.name), [name])
})

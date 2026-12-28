import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { cases as original } from '../scripts/evals/dbbench/index.ts'
import { cache, loadLines } from '../scripts/evals/dbbench/source.ts'
import { cases, holdoutCase } from '../scripts/evals/dbhard/index.ts'
import { equivalent, parseAnswer, tableDigest } from '../scripts/evals/dbhard/result.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'
import type { EvalCase } from '../scripts/evals/types.ts'

const read = 'db_select', insert = 'db_insert', update = 'db_update'
const query = (operation: string, column: string, ...filters: [string, string, string | number][]) => ({
  name: read, args: { operation, column, filters: filters.map(([column, op, value]) => ({ column, op, value })) },
})

test('DBHard compares JSON values with the pinned processor semantics', () => {
  assert.equal(equivalent(['  "My, Team" '], ['My Team']), true)
  assert.equal(equivalent(['team'], ['Team']), false)
  assert.equal(equivalent(['2–0'], ['2-0']), false)
  assert.equal(equivalent(['y', 'x', 'x'], ['x', 'y']), true)
  assert.equal(equivalent(['1,240', '3%', 3], ['3.0', '1240', 3]), true)
  assert.equal(equivalent([3, 3], [3]), false)
  assert.equal(equivalent(['2.999e1'], [30]), false) // IEEE-754 difference slightly exceeds 0.01
  assert.equal(equivalent([0.01], [0]), true)
  assert.equal(equivalent([0.011], [0]), false)
  assert.equal(equivalent(['0x10'], [16]), false)
  for (const value of [null, 'None', ' null ', 'undefined', 'NaN', '-inf', 'INFINITY', '']) {
    assert.equal(equivalent([value], ['0']), true)
  }
  assert.equal(equivalent([], ['none']), false)
  assert.equal(equivalent(['2,000%'], [2000]), false)
  assert.deepEqual(parseAnswer('[null,1,"A"]'), [null, 1, 'A'])
  for (const text of ['', '0', '[(1,)]', '["ok"] extra', '[[]]', '[{}]', '[true]', '[1e999]']) {
    assert.equal(parseAnswer(text), undefined)
  }
})

const rows = [['West', '10'], ['East', '20'], ['WEST', '30']]
function fixture(label: string[], after?: string[][], data = rows) {
  return holdoutCase('sample', {
    description: 'Inspect this sample table.', label,
    type: [after ? 'UPDATE' : 'other'], answer_md5: after && "[('" + tableDigest(after) + "',)]",
    table: { table_name: 'Test', table_info: { columns: [{ name: 'Area' }, { name: 'Size' }], rows: data } },
  })
}
async function call(item: EvalCase, { name, args }: { name: string, args: Record<string, unknown> }) {
  const output = await item.tools!.find(tool => tool.name === name)!.execute(args)
  return { name, args, output }
}
const select = query('list', 'Size', ['Area', '=', 'west'])
const change = { name: update, args: { values: { Size: '40' }, filters: select.args.filters } }

test('DBHard sends the same request for different private keys and task types on identical visible input', async () => {
  const packets: unknown[] = []
  for (const item of [fixture(['hidden value']), fixture(['hidden SQL'], [['North', '80']])]) {
    const result = await runEvaluation('dbhard', item, async packet => {
      packets.push(packet)
      return { answer: 'done' }
    })
    assert.equal(result.score.passed, false)
  }
  assert.equal(packets.length, 2)
  assert.deepEqual(packets[0], packets[1])
  assert.doesNotMatch(JSON.stringify(packets), /hidden|North|West|East|answer_md5|UPDATE/u)
})

test('DBHard distinguishes matching row counts from totals and keeps display text intact', async () => {
  const item = fixture(['2'], undefined, [['West', '1,000'], ['East', '5'], ['West', '7.']])
  for (const [operation, value] of Object.entries({ count: 2, sum: 1007, min: 7, max: 1000, avg: 503.5 })) {
    const request = query(operation, operation === 'count' ? '*' : 'Size', ['Area', '=', 'West'])
    assert.deepEqual((await call(item, request)).output, { values: [value], truncated: false })
  }
  assert.deepEqual((await call(item, select)).output, { values: ['1,000', '7.'], truncated: false })
})

test('DBHard requires a genuine complete query and leaves no question state writable for scoring', async () => {
  const item = fixture(['10', '30'])
  const receipt = await call(item, select)
  const answer = '[30,10]'
  assert.equal((await item.score(answer, [receipt])).passed, true)
  assert.equal((await item.score('[10]', [receipt])).passed, false)
  assert.equal((await fixture(['10', '30']).score(answer, [receipt])).passed, false)
  const failed = { ...receipt, status: 'failed' }
  for (const trace of [[], [failed], [{ ...receipt, args: {} }], [{ ...receipt, output: {} }]]) {
    assert.equal((await item.score(answer, trace)).passed, false)
  }
  const write = await call(item, change)
  assert.equal((await item.score(answer, [receipt, write])).passed, false)
  const truncated = fixture(['Same'], undefined, Array.from({ length: 17 }, () => ['West', 'Same']))
  const partial = await call(truncated, select)
  assert.equal((await truncated.score('["Same"]', [partial])).reason, 'missing_matching_query')
})

test('DBHard preserves exact text, checks every row and isolates mutations from the next run', async () => {
  const after = [['West', '40'], ['East', '20'], ['WEST', '40']]
  const item = fixture([], after), other = fixture([], after)
  const write = await call(item, change)
  assert.deepEqual(write.output, { matched: 2 })
  assert.equal((await item.score('done', [write])).passed, true)
  assert.equal((await item.score('', [write])).passed, false)
  assert.equal((await other.score('done', [write])).passed, false)
  assert.deepEqual((await call(other, select)).output, { values: ['10', '30'], truncated: false })
  const more = await call(item, { name: insert, args: { values: { Area: 'East', Size: '20' } } })
  assert.equal((await item.score('done', [write, more])).passed, false)
  assert.equal(tableDigest(after), tableDigest(after.toReversed()))
  assert.notEqual(tableDigest([['2–0']]), tableDigest([['2-0']]))
  assert.notEqual(tableDigest([['1,000']]), tableDigest([['1000']]))
})

test('DBHard rejects raw SQL, unbounded updates, incomplete inserts and unknown fields', async () => {
  const item = fixture(['none'])
  for (const request of [
    { name: read, args: { ...select.args, sql: 'SELECT 1' } },
    query('list', '*'), query('list', 'Unknown'), query('list', 'Size', ['Area', 'LIKE', 'West']),
    { name: insert, args: { values: { Area: 'North' } } },
    { name: update, args: { ...change.args, filters: [] } },
    { name: update, args: { ...change.args, values: { other: '1' } } },
    { name: update, args: { ...change.args, values: {} } },
  ]) await assert.rejects(call(item, request))
  const empty = await call(item, query('list', 'Size', ['Area', '=', "' OR 1=1"]))
  assert.deepEqual(empty.output, { values: [], truncated: false })
  assert.equal((await item.score('[]', [empty])).passed, false)
  assert.equal((await item.score('["none"]', [empty])).passed, true)
})

// These four reference statements contain only quoted text. Extract literals as
// data in this regression test only. No database ever executes the source SQL.
function writeProof(sql: string, columns: string[]) {
  if (sql.startsWith('INSERT')) {
    const fields = [...sql.split('VALUES')[1].matchAll(/'([^']*)'/gu)].map(m => m[1])
    assert.equal(fields.length, columns.length)
    return { name: insert, args: { values: Object.fromEntries(columns.map((name, i) => [name, fields[i]])) } }
  }
  const pairs = (s: string) => [...s.matchAll(/\x60([^\x60]+)\x60\s*=\s*'([^']*)'/gu)].map(m => [m[1], m[2]])
  const [set, where] = sql.split(' SET ')[1].split(' WHERE ')
  const filters = pairs(where).map(([column, value]) => ({ column, op: '=', value }))
  return { name: update, args: { values: Object.fromEntries(pairs(set)), filters } }
}

test('DBHard replays all eight independent controls through AgentLoop without grading metadata in packets',
  { skip: !existsSync(cache) }, async t => {
    const data = loadLines()
    const first = original()
    t.after(() => first.forEach(item => item.close?.()))
    const source = [6, 31, 3, 47, 7, 25, 50, 9]
    const items = cases()
    assert.equal(items.length, source.length)
    assert.equal(new Set(items.map(item => item.id)).size, items.length)
    assert.equal(new Set([...source, ...first.map(item => Number(item.id.slice(-3)))]).size, 16)
    const checks = new Map([
      [6, query('count', '*', ['City or town', '=', 'Dover'])],
      [3, query('list', 'weeks at No. 1', ['Artist', '=', 'Julie Covington'], ['Title', 'contains', 'Argentina'])],
      [7, query('list', 'Wrestler:', ['Date:', 'contains', '1992'])],
      [9, query('list', 'Average', ['W-L-T', '=', '5-1'], ['Season', '<', 2001], ['Games', '<', 6])],
    ])
    for (const [i, item] of items.entries()) {
      const line = source[i], entry = JSON.parse(data[line - 1])
      const columns = entry.table.table_info.columns.map((c: { name: string }) => c.name)
      const action = checks.get(line) ?? writeProof(entry.label[0], columns)
      const result = await runEvaluation('dbhard', item, async packet => {
        const exposed = JSON.stringify(packet)
        assert.doesNotMatch(exposed, /answer_md5|aggregation-|counting|comparison|"label"|init\.sql|SELECT .* FROM/u)
        assert.ok(!entry.answer_md5 || !exposed.includes(entry.answer_md5.slice(3, 35)))
        if (packet.turn === 1) {
          assert.ok(item.prompt.includes(entry.description))
          assert.deepEqual(item.tools!.map(tool => tool.name), [read, insert, update])
          assert.ok(!exposed.includes(JSON.stringify(entry.table.table_info.rows)))
          return { calls: [action] }
        }
        if (action.name !== read) return { answer: 'done' }
        const { output } = JSON.parse(packet.messages.at(-1)!.content)
        assert.equal(output.truncated, false)
        const values = output.values.length ? output.values : ['none']
        assert.deepEqual(values.map(String), entry.label)
        return { answer: JSON.stringify(values) }
      })
      assert.equal(result.score.passed, true, item.id + ' ' + result.score.reason)
      assert.equal(result.trace[0]?.status, 'succeeded')
      assert.equal(result.turns, 2)
    }
  })

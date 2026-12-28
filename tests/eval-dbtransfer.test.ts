import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { cases as dbbench } from '../scripts/evals/dbbench/index.ts'
import { cache, loadLines } from '../scripts/evals/dbbench/source.ts'
import { cases as dbhard } from '../scripts/evals/dbhard/index.ts'
import { cases, transferCase } from '../scripts/evals/dbtransfer/index.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'
import type { EvalCase } from '../scripts/evals/types.ts'

function query(operation: string, column: string, key: string, value: string | number, op = '=') {
  return { operation, column, filters: [{ column: key, op, value }] }
}
const name = 'db_select'
const correct = query('sum', 'Value', 'Team', 'West')
function fixture(label = '5', team = 'West', rows = [['West', '2'], ['West', '3'], ['East', '5']]) {
  const source = {
    description: 'Return the requested statistic.', label: [label],
    table: { table_name: 'Score', table_info: { columns: [{ name: 'Team' }, { name: 'Value' }], rows } },
    sql: { query: 'PRIVATE_SQL' }, create: 'PRIVATE_CREATE', example: 'PRIVATE_EXAMPLE',
  }
  return transferCase('sample', source, {
    field: 'Value', operation: 'sum', where: { column: 'Team', op: '=', value: team },
  })
}
async function call(item: EvalCase, args: Record<string, unknown>) {
  const output = await item.tools![0].execute(args)
  return { name, args, output }
}

test('DBTransfer requires a nonempty array and a genuine complete successful read in this case', async () => {
  const item = fixture()
  assert.equal((await item.score('[5]', [])).passed, false)
  const read = await call(item, correct)
  assert.equal((await item.score('[5]', [read])).passed, true)
  for (const text of ['', ' ', '[]', '5', '[null]', '[5,5]', '[{}]', '[1e999]', '[5] extra', '[2]']) {
    assert.equal((await item.score(text, [read])).passed, false)
  }
  const failed = { ...read, status: 'failed' }
  for (const trace of [[], [failed], [read, read], [{ ...read, args: {} }], [{ ...read, output: {} }]]) {
    assert.equal((await item.score('[5]', trace)).passed, false)
  }
  assert.equal((await fixture().score('[5]', [read])).passed, false)
  const large = fixture('17', 'West', Array.from({ length: 17 }, () => ['West', '1']))
  const partial = await call(large, { ...correct, operation: 'list' })
  assert.equal((await large.score('[17]', [partial])).passed, false)
})

test('DBTransfer rejects the wrong object even when the number, or the original label, happens to match', async () => {
  const item = fixture('2')
  const wrong = await call(item, query('sum', 'Value', 'Team', 'East'))
  assert.deepEqual(wrong.output, { values: [5], truncated: false })
  assert.equal((await item.score('[5]', [wrong])).passed, false)
  const count = await call(item, query('count', '*', 'Team', 'West'))
  assert.deepEqual(count.output, { values: [2], truncated: false })
  const trace = [wrong, count]
  assert.equal((await item.score('[5]', trace)).passed, false)
  const mislabel = await item.score('[2]', trace)
  assert.equal(mislabel.passed, false)
  assert.deepEqual(mislabel.details, {
    queryMatch: false, originalLabelMatch: true, recomputedAnswerMatch: false, labelsAgree: false,
  })
  trace.push(await call(item, correct))
  assert.equal((await item.score('[5]', trace)).passed, true)
  assert.equal((await item.score('[2]', trace)).passed, false)
})

test('DBTransfer distinguishes an evidenced empty result from a wrong filter, null, zero and blank', async () => {
  const item = fixture('none', 'North')
  const wrong = await call(item, query('sum', 'Value', 'Team', 'South'))
  assert.equal((await item.score('["none"]', [wrong])).passed, false)
  const trace = [wrong, await call(item, query('sum', 'Value', 'Team', 'North'))]
  assert.equal((await item.score('["none"]', trace)).passed, true)
  for (const text of ['', '[]', '[null]', '[0]', '[""]']) assert.equal((await item.score(text, trace)).passed, false)
})

test('DBTransfer exposes only structured reads, with no SQL or code path', async () => {
  const item = fixture()
  assert.deepEqual(item.tools!.map(tool => tool.name), [name])
  for (const args of [
    { ...correct, sql: 'SELECT 1' }, { ...correct, operation: 'update' },
    { ...correct, column: 'Other' }, { ...correct, code: 'PRIVATE_CODE' },
    query('sum', 'Value', 'Team', 'East', 'LIKE'),
  ]) await assert.rejects(call(item, args))
  const literal = await call(item, query('list', 'Value', 'Team', "' OR 1=1"))
  assert.deepEqual(literal.output, { values: [], truncated: false })
})

test('DBTransfer keeps private rule, label, rows, reference code and grading fields out of requests', async () => {
  const packets: unknown[] = []
  for (const key of ['PRIVATE_A', 'PRIVATE_B']) {
    const item = fixture(key, key, [[key, '76854']])
    const result = await runEvaluation('dbtransfer', item, async packet => {
      packets.push(packet)
      return packet.turn === 1 ? { calls: [{ name, args: correct }] } : { answer: '[0]' }
    })
    assert.equal(result.score.passed, false)
  }
  assert.equal(packets.length, 4)
  assert.deepEqual(packets.slice(0, 2), packets.slice(2))
  assert.doesNotMatch(JSON.stringify(packets), /PRIVATE_|76854|originalLabelMatch|recomputedAnswerMatch|labelsAgree/u)
})

test('DBTransfer checks the same read receipt in both discovery ledger views', async () => {
  const item = fixture('PRIVATE_LABEL')
  const result = await runEvaluation('dbtransfer', item, async packet => {
    assert.doesNotMatch(JSON.stringify(packet), /PRIVATE_|labelsAgree|recomputedAnswerMatch|db_insert|db_update/u)
    if (packet.turn === 1) return { calls: [{ name: 'find_tool', args: { query: '' } }] }
    if (packet.turn === 2) {
      const [{ ref }] = JSON.parse(packet.messages.at(-1)!.content).output
      return { calls: [{ name: 'find_tool', args: { ref } }] }
    }
    if (packet.turn === 3) return { calls: [{ name, args: correct }] }
    return { answer: '[5]' }
  }, { deliveryMode: 'discover' })
  assert.equal(result.score.passed, true)
  assert.deepEqual(result.score, result.businessScore)
  assert.equal(result.score.details?.originalLabelMatch, false)
  assert.deepEqual(result.trace.map(entry => entry.kind), ['catalog', 'catalog', 'business'])
})

test('DBTransfer exercises six fixed, disjoint official questions with independent controls',
  { skip: !existsSync(cache) }, async t => {
    const data = loadLines()
    const earlier = [...dbbench(), ...dbhard()]
    t.after(() => earlier.forEach(item => item.close?.()))
    const controls: [number, ReturnType<typeof query>][] = [
      [2, query('list', 'Drivers', 'Drivers', 'Jimmy', 'contains')],
      [4, query('list', 'Floors', 'Name', 'Capitol Square')],
      [13, query('min', 'Touchdowns', 'Points', 11)],
      [14, query('max', 'Crowd', 'Home team score', '13.17 (95)')],
      [16, query('sum', 'Try bonus', 'Points', 51)],
      [18, query('max', 'Bronze', 'Silver', 0, '<')],
    ]
    const items = cases()
    assert.equal(items.length, 6)
    assert.equal(new Set([...earlier, ...items].map(item => item.prompt.split('\n')[1])).size, 22)
    for (const [i, item] of items.entries()) {
      const [line, args] = controls[i], entry = JSON.parse(data[line - 1])
      assert.equal(item.id, 'dbtransfer-0' + (i + 1))
      assert.equal(item.prompt.split('\n')[1], entry.description)
      const result = await runEvaluation('dbtransfer', item, async packet => {
        const wire = JSON.stringify(packet)
        assert.doesNotMatch(wire, /"label"|aggregation-|wikitq|wikisql|SELECT .* FROM|labelsAgree|queryMatch/u)
        if (packet.turn === 1) {
          assert.ok(!wire.includes(JSON.stringify(entry.table.table_info.rows)))
          return { calls: [{ name, args }] }
        }
        const { output } = JSON.parse(packet.messages.at(-1)!.content)
        assert.equal(output.truncated, false)
        if (line === 2) output.values = [output.values[0].split('\\n')[0].trim()]
        if (line === 16) {
          assert.deepEqual(entry.label, ['1.0'])
          assert.deepEqual(output.values, [5])
        }
        return { answer: JSON.stringify(output.values.length ? output.values : ['none']) }
      })
      assert.equal(result.score.passed, true, item.id + ' ' + result.score.reason)
      assert.deepEqual(result.score.details, {
        queryMatch: true, recomputedAnswerMatch: true, originalLabelMatch: line !== 16, labelsAgree: line !== 16,
      })
      assert.equal(result.turns, 2)
      assert.equal(result.trace[0]?.status, 'succeeded')
    }
  })

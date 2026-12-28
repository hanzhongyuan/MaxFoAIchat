import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import { sample as original } from '../scripts/evals/tables/index.ts'
import { cache, readData, select } from '../scripts/evals/tables/source.ts'
import { cases, draw, sample } from '../scripts/evals/tabletransfer/index.ts'

test('TableEval transfer keeps the six frozen source IDs disjoint from the previous eight', () => {
  assert.deepEqual(sample, ['140', '23', '6', '920', '137', '344'])
  assert.equal(new Set([...original, ...sample]).size, original.length + sample.length)
})

const skip = !existsSync(cache) && 'Prepare the TableEval cache for source and grader checks.'
test('TableEval transfer reproduces the draw without repeated tables or questions', { skip }, () => {
  const data = readData()
  const { eligible, rows } = draw(data)
  assert.equal(eligible, 329)
  assert.deepEqual(rows.map(row => row.id), sample)
  assert.deepEqual(rows.map(row => row.tableId), ['171', '194', '333', '4', '313', '193'])
  const combined = [...original.map(id => select(data, id)), ...rows]
  for (const key of ['tableId', 'table', 'question'] as const) {
    assert.equal(new Set(combined.map(row => row[key])).size, combined.length, key)
  }
})

// Reconstruct each official reference from the Markdown, without copying answer values.
function fromTable(id: string, table: string) {
  const [header, , ...rows] = table.split('\n').filter(line => line.startsWith('|'))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
  function value(label: string, column: string, after?: string) {
    const start = after ? rows.findIndex(row => row[0] === after) : 0
    assert.ok(start >= 0)
    const matches = rows.slice(start).filter(row => row[0] === label)
    assert.equal(matches.length, 1)
    const index = header.indexOf(column)
    assert.ok(index > 0)
    return matches[0][index]
  }
  switch (id) {
    case '140': return value('教育文化娱乐', '比上年名义增长(%)', '(四)农村居民人均消费支出') + '%'
    case '23': return value('固定资产', '2026E') + '百万元'
    case '6': return value('安全生產費', '本期增加') + '元'
    case '920': {
      const codes = rows.map(row => row[1])
      assert.ok(codes.every(code => /^\d{4,6}\.(SH|SZ|HK)$/u.test(code)))
      return new Set(codes).size + '家'
    }
    case '137': return value('現金的期末餘額', '本期數') + '百万元人民币'
    case '344': return value('现金净增加额', '2026E') + '百万元'
    default: throw new Error('Unreviewed TableEval row')
  }
}

test('TableEval transfer checks labels against the original cells and requires the matching read', { skip }, async () => {
  const data = readData()
  const scenarios = cases()
  assert.equal(scenarios.length, sample.length)
  for (const [i, scenario] of scenarios.entries()) {
    const row = select(data, sample[i])
    assert.equal(scenario.id, 'tabletransfer-' + String(i + 1).padStart(2, '0'))
    assert.ok(scenario.prompt.startsWith(row.question + '\n'))
    assert.doesNotMatch(JSON.stringify(scenario), /golden_answer_list|最终答案|expected|table_id/)
    assert.ok(!scenario.prompt.includes(row.table))
    const read = scenario.tools![0]
    assert.equal(read.name, 'read_table')
    assert.throws(() => read.execute({ id: 'other' }))
    const output = await read.execute({})
    assert.deepEqual(output, { table: row.table })
    assert.equal(fromTable(row.id, row.table), row.expected)
    const number = row.expected.replace(/[%\p{Script=Han},]/gu, '')
    const call = { name: read.name, args: {}, output }
    const other = select(data, sample[(i + 1) % sample.length])
    assert.equal((await scenario.score(number, [call])).passed, true)
    assert.equal((await scenario.score(row.expected, [call])).passed, true)
    assert.equal((await scenario.score(number, [])).passed, false)
    assert.equal((await scenario.score(number, [{ ...call, output: { table: other.table } }])).passed, false)
    assert.equal((await scenario.score(number + '1', [call])).passed, false)
  }
})

test('TableEval transfer sends the same prompt in both modes and reveals only this table after read',
  { skip }, async () => {
    const data = readData()
    for (const [i, scenario] of cases().entries()) {
      const row = select(data, sample[i])
      const direct = await runEvaluation('tabletransfer', scenario, async ({ messages, tools, turn }) => {
        if (turn === 1) {
          assert.deepEqual(messages, [{ role: 'user', content: scenario.prompt }])
          assert.deepEqual(tools.map(tool => tool.function.name), ['find_tool', 'read_table'])
          return { calls: [{ name: 'read_table', args: {} }] }
        }
        assert.deepEqual(JSON.parse(messages.at(-1)!.content).output, { table: row.table })
        return { answer: 'fixture-invalid-number' }
      })
      assert.equal(direct.answer, 'fixture-invalid-number', scenario.id)
      assert.equal(direct.turns, 2)
      assert.equal(direct.score.passed, false)
      const result = await runEvaluation('tabletransfer', scenario, async ({ messages, tools, turn }) => {
        const names = tools.map(tool => tool.function.name)
        const serialized = JSON.stringify([messages, tools])
        assert.doesNotMatch(serialized, /golden_answer_list|最终答案|expected|table_id|question_list/)
        if (turn < 4) assert.ok(!serialized.includes(JSON.stringify(row.table)))
        if (turn < 3) assert.deepEqual(names, ['find_tool'])
        if (turn === 1) {
          assert.deepEqual(messages, [{ role: 'user', content: scenario.prompt }])
          return { calls: [{ name: 'find_tool', args: { query: 'read_table' } }] }
        }
        const { output } = JSON.parse(messages.at(-1)!.content)
        if (turn === 2) return { calls: [{ name: 'find_tool', args: { ref: output[0].ref } }] }
        if (turn === 3) {
          assert.ok(names.includes('read_table'))
          return { calls: [{ name: 'read_table', args: {} }] }
        }
        assert.deepEqual(output, { table: row.table })
        return { answer: 'fixture-invalid-number' }
      }, { deliveryMode: 'discover' })
      assert.equal(result.answer, 'fixture-invalid-number', scenario.id)
      assert.deepEqual(result.trace.map(call => call.kind), ['catalog', 'catalog', 'business'])
      assert.ok(result.trace.every(call => call.status === 'succeeded'))
      assert.equal(result.score.passed, false)
      assert.equal(result.businessScore?.passed, false)
    }
  })

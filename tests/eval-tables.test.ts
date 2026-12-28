import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import { buildCase, cases, sample } from '../scripts/evals/tables/index.ts'
import { bytes, cache, readData, select, verify } from '../scripts/evals/tables/source.ts'

// The arithmetic, captions and key here are local test data, independent of the benchmark.
const table = '|区域|数量|\n|---|---|\n|甲|1000|\n|乙|234.5|'
function fixture() {
  return buildCase({ id: 'fixture', question: '数量之和为多少？', table, expected: '1234.50', unit: '' })
}

test('TableEval reveals only the current table, after a successful read through the Harness', async () => {
  const result = await runEvaluation('tables', fixture(), async packet => {
    assert.doesNotMatch(JSON.stringify(packet), /1234|golden_answer_list|最终答案|expected/)
    if (packet.turn === 1) {
      assert.doesNotMatch(JSON.stringify(packet), /区域|234\.5/)
      const tool = packet.tools.find(t => t.function.name === 'read_table')!
      assert.equal(tool.function.parameters.additionalProperties, false)
      return { calls: [{ name: tool.function.name, args: {} }] }
    }
    const receipt = JSON.parse(packet.messages.at(-1)!.content)
    assert.deepEqual(receipt.output, { table })
    return { answer: '1,234.50' }
  })
  assert.equal(result.turns, 2)
  assert.equal(result.trace.length, 1)
  assert.equal(result.trace[0].status, 'succeeded')
  assert.equal(result.score.passed, true)
})

test('TableEval rejects cross-table inputs and requires the correct table in the tool ledger', async () => {
  const scenario = fixture()
  const tool = scenario.tools![0]
  await assert.rejects(async () => tool.execute({ table_id: 'elsewhere' }))
  const output = await tool.execute({})
  assert.deepEqual(output, { table })
  const call = { name: tool.name, args: {}, output }
  const failed = { ...call, status: 'failed' }
  for (const trace of [[], [failed], [{ ...call, name: 'find_tool' }], [{ ...call, output: { table: 'other' } }],
    [{ ...call, args: { id: 'other' } }], [{ ...call, output: undefined }]]) {
    assert.equal((await scenario.score('1234.5', trace)).passed, false)
  }
})

test('TableEval compares the entire decimal answer and rejects guesses, incorrect scales and extra digits', async () => {
  const scenario = fixture()
  const tool = scenario.tools![0]
  const trace = [{ name: tool.name, args: {}, output: await tool.execute({}) }]
  for (const answer of ['1234.5', ' １，２３４．５００ ', '1234.50']) {
    assert.equal((await scenario.score(answer, trace)).passed, true, answer)
  }
  for (const answer of ['', '12,34.50', '1234.50 或 1', '0.12345', '1234.50%', '-1234.50', '1234.50000000000001',
    '1²34.5']) {
    assert.equal((await scenario.score(answer, trace)).passed, false, answer)
  }
})

test('TableEval verifies the pinned file before parsing the data', () => {
  assert.throws(() => verify(Buffer.alloc(0)), /校验失败/)
  assert.throws(() => verify(Buffer.alloc(bytes)), /校验失败/)
})

test('TableEval distinguishes a percentage from a fraction, an opposite sign and an incorrect unit', async () => {
  const row = buildCase({ id: 'test', question: '环比变化？', table, expected: '-12.30%', unit: '%', places: 2 })
  const tool = row.tools![0]
  const trace = [{ name: tool.name, args: {}, output: await tool.execute({}) }]
  assert.match(row.prompt, /百分数.*小数点后 2 位/)
  for (const matching of ['-12.30', '-12.3％', '−12.3']) assert.ok((await row.score(matching, trace)).passed)
  for (const wrong of ['12.30', '-0.123', '-12.3元', '-12.301']) assert.ok(!(await row.score(wrong, trace)).passed)
})

test('TableEval refuses to flatten multi-question or multi-value references', () => {
  const base = {
    id: '1', table_id: 'synthetic', question_list: ['总数？'], context: { context_markdown: table },
    golden_answer_list: [{ 问题列表: [{ 最终答案: ['1234.5'] }] }],
  }
  const source = (row: typeof base) => select(Buffer.from(JSON.stringify(row)), '1')
  assert.deepEqual(source(base), { id: '1', tableId: 'synthetic', question: '总数？', table, expected: '1234.5' })
  assert.throws(() => source({ ...base, id: '2' }), /题号/)
  assert.throws(() => source({ ...base, question_list: ['x', 'y'] }), /标注/)
  assert.throws(() => source({ ...base, golden_answer_list: [{ 问题列表: [{ 最终答案: ['x', 'y'] }] }] }), /标注/)
})

const skip = !existsSync(cache) && 'Run the TableEval downloader for cache checks.'
test('TableEval selects distinct pinned IDs and isolated tools without serializing the key', { skip }, async () => {
  const first = cases()
  const second = cases()
  assert.deepEqual(first.map(row => row.id), sample)
  assert.equal(new Set(sample).size, 8)
  const tables = new Set<string>()
  for (const [i, scenario] of first.entries()) {
    assert.notEqual(scenario.tools, second[i].tools)
    assert.equal(scenario.tools!.length, 1)
    const output = await scenario.tools![0].execute({}) as { table: string }
    assert.deepEqual(Object.keys(output), ['table'])
    assert.match(output.table, /\|/)
    assert.doesNotMatch(JSON.stringify([scenario, output]), /golden_answer_list|最终答案|expected/)
    assert.equal(scenario.prompt.includes(output.table), false)
    tables.add(output.table)
  }
  assert.equal(tables.size, 8)
})

test('Every selected official label passes the local scorer only with a matching read', { skip }, async () => {
  const data = readData()
  for (const scenario of cases()) {
    const ref = select(data, scenario.id)
    const tool = scenario.tools![0]
    const trace = [{ name: tool.name, args: {}, output: await tool.execute({}) }]
    assert.equal((await scenario.score(ref.expected, trace)).passed, true, scenario.id)
    assert.equal((await scenario.score(ref.expected, [])).passed, false, scenario.id)
    assert.equal((await scenario.score('no answer', trace)).passed, false, scenario.id)
  }
})

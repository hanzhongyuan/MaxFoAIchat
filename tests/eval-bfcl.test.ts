import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { buildCase, cases, sample } from '../scripts/evals/bfcl/index.ts'
import { answers, questions, readData, verify } from '../scripts/evals/bfcl/source.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'

// Synthetic fixture only. The test suite works without downloading any benchmark data.
function fixture() {
  const parameters = {
    type: 'dict', required: ['zone', 'point'],
    properties: {
      zone: { type: 'string' },
      point: { type: 'tuple', items: { type: 'float' } },
      detailed: { type: 'boolean', default: false },
    },
  }
  return buildCase({
    id: 'fixture', question: [[{ role: 'user', content: 'Read the grid cell.' }]],
    function: [
      { name: 'grid.preview', description: 'Preview a cell.', parameters },
      { name: 'grid.read', description: 'Read a cell.', parameters },
    ],
  }, {
    id: 'fixture', ground_truth: [{ 'grid.read': {
      zone: ['Secret key', 'North East'], point: [[1.5, 2]], detailed: ['', false],
    } }],
  })
}

const args = { zone: 'north-east', point: [1.5, 2] }

test('BFCL uses the harness call and receipt without exposing the grading key', async () => {
  const result = await runEvaluation('bfcl', fixture(), async packet => {
    assert.doesNotMatch(JSON.stringify(packet), /ground_truth|Secret key|function_and_arguments_match/)
    if (packet.turn === 1) {
      const names = packet.tools.map(tool => tool.function.name).filter(name => name !== 'find_tool')
      assert.deepEqual(names.sort(), ['grid_preview', 'grid_read'])
      return { calls: [{ name: 'grid_read', args }] }
    }
    return { answer: 'Call recorded.' }
  })
  assert.equal(result.turns, 2)
  assert.equal(result.trace.length, 1)
  assert.equal(result.trace[0].status, 'succeeded')
  assert.deepEqual(result.trace[0].output, { simulated: true, recorded: true })
  assert.equal(result.score.passed, true)
})

test('BFCL enforces one successful invocation, exact arguments, optional omission and ordered lists', async () => {
  const { tools, score } = fixture()
  const output = await tools![1].execute(args)
  assert.deepEqual(await tools![0].execute(args), output)
  const call = { name: 'grid_read', args, output }
  assert.equal((await score('', [call])).passed, true)
  assert.equal((await score('', [{ ...call, args: { ...args, detailed: false } }])).passed, true)
  assert.equal((await score(JSON.stringify(call), [])).reason, 'call_count')
  assert.equal((await score('', [call, call])).reason, 'call_count')
  assert.equal((await score('', [{ ...call, name: 'grid_preview' }])).reason, 'wrong_function')
  assert.equal((await score('', [{ ...call, output: undefined }])).reason, 'missing_receipt')
  const failed = { ...call, status: 'failed' }
  assert.equal((await score('', [failed])).reason, 'missing_receipt')
  assert.equal((await score('', [{ ...call, args: { zone: args.zone } }])).reason, 'missing_argument')
  assert.equal((await score('', [{ ...call, args: { ...args, extra: 0 } }])).reason, 'unexpected_argument')
  for (const invalid of [
    { point: [2, 1.5] }, { point: ['1.5', 2] }, { detailed: '' }, { detailed: 0 }, { zone: 'west' },
  ]) {
    assert.equal((await score('', [{ ...call, args: { ...args, ...invalid } }])).reason, 'wrong_argument')
  }
})

test('BFCL rejects truncated or corrupt cached files before parsing', () => {
  assert.throws(() => verify(questions, Buffer.alloc(0)), /校验失败/)
  assert.throws(() => verify(answers, Buffer.alloc(answers.bytes)), /校验失败/)
})

const skip = !existsSync(questions.cache) && !existsSync(answers.cache) && 'Run the BFCL downloader for cache checks.'

test('BFCL official sample is isolated, ordered and compatible with strict host schemas', { skip }, () => {
  const first = cases()
  const second = cases()
  assert.deepEqual(first.map(row => row.id), sample)
  assert.equal(first.length, 8)
  const validator = new Ajv2020({ strict: true, ownProperties: true })
  for (const [index, row] of first.entries()) {
    assert.notEqual(row.tools, second[index].tools)
    assert.doesNotMatch(JSON.stringify(row), /ground_truth|possible_answer/)
    assert.ok(row.tools && row.tools.length >= 2)
    for (const tool of row.tools) {
      assert.match(tool.name, /^[A-Za-z0-9_-]{1,64}$/)
      validator.compile(tool.inputSchema)
    }
  }
})

// Exercise only the local validator and grader, never a responder or the model queue.
test('BFCL grader accepts all reference value combinations in the pinned sample', { skip }, async () => {
  const validator = new Ajv2020({ strict: true, ownProperties: true })
  const keys = readData(answers)
  let count = 0
  for (const [i, row] of cases().entries()) {
    const label: Record<string, Record<string, unknown[]>> = JSON.parse(keys[i]).ground_truth[0]
    const [[name, choices]] = Object.entries(label)
    const tool = row.tools!.find(item => item.name === name.replaceAll('.', '_'))!
    const validate = validator.compile(tool.inputSchema)
    let inputs: Record<string, unknown>[] = [{}]
    for (const [field, values] of Object.entries(choices)) {
      inputs = inputs.flatMap(args => values.map(value => value === '' ? args : { ...args, [field]: value }))
    }
    for (const args of inputs) {
      assert.ok(validate(args), row.id)
      const output = await tool.execute(args)
      assert.ok((await row.score('', [{ name: tool.name, args, output }])).passed, row.id)
      count++
    }
  }
  assert.equal(count, 23)
})

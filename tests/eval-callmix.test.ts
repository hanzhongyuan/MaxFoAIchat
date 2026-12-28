import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { sample as original, type Key, type Question } from '../scripts/evals/bfcl/index.ts'
import { revision } from '../scripts/evals/bfcl/source.ts'
import { buildCase, cases, sample } from '../scripts/evals/callmix/index.ts'
import { files, groups, readData, verify } from '../scripts/evals/callmix/source.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'

const row: Question = {
  id: 'parallel_multiple_fixture',
  question: [[{ role: 'user', content: 'Read the west and east stations.' }]],
  function: ['stations.read', 'stations.list'].map(name => ({
    name, description: 'Station service',
    parameters: {
      type: 'dict', required: ['station'],
      properties: { station: { type: 'string' }, daily: { type: 'boolean', default: false } },
    },
  })),
}
const key: Key = {
  id: row.id,
  ground_truth: [
    { 'stations.read': { station: ['West', 'Private scoring alias'], daily: [false, ''] } },
    { 'stations.read': { station: ['East'], daily: [true] } },
  ],
}
const calls = [
  { name: 'stations_read', args: { station: 'east', daily: true } },
  { name: 'stations_read', args: { station: 'west' } },
]
const noMatch = { ...row, id: 'irrelevance_fixture' }

test('callmix hides labels and call counts and accepts reversed calls with distinct host receipts', async () => {
  const scenario = buildCase(1, row, key)
  const irrelevant = buildCase(1, noMatch, null)
  assert.equal(JSON.stringify(scenario), JSON.stringify(irrelevant))
  const run = await runEvaluation('callmix', scenario, async packet => {
    assert.equal(packet.id, 'task-01')
    assert.doesNotMatch(JSON.stringify(packet), /ground_truth|parallel_multiple|Private scoring alias|exactly one/i)
    return packet.turn === 1 ? { calls } : { answer: 'Recorded.' }
  })
  assert.equal(run.score.passed, true)
  assert.equal(run.turns, 2)
  assert.equal(new Set(run.trace.map(call => call.receipt)).size, 2)
  for (const call of run.trace) {
    assert.equal(call.status, 'succeeded')
    assert.ok(call.receipt)
    assert.deepEqual(call.output, { simulated: true, recorded: true })
  }
})

test('callmix checks the complete multiset of calls and rejects repeated, failed and fabricated evidence', async () => {
  const { score } = buildCase(2, row, key)
  const [east, west] = calls.map((call, i) => ({
    ...call, output: { simulated: true, recorded: true }, status: 'succeeded', receipt: 'operation-' + i,
  }))
  assert.equal((await score('done', [west, east])).passed, true)
  assert.equal((await score('done', [east, { ...west, args: { station: 'West', daily: false } }])).passed, true)
  assert.equal((await score(JSON.stringify(calls), [])).reason, 'call_count')
  assert.equal((await score('done', [west])).reason, 'call_count')
  assert.equal((await score('done', [west, east, east])).reason, 'call_count')
  assert.equal((await score('done', [west, { ...east, receipt: west.receipt }])).reason, 'duplicate_receipt')
  for (const change of [
    { args: west.args }, { args: { station: 'east' } }, { args: { station: 'east', daily: 'true' } },
    { args: { ...east.args, extra: 0 } }, { name: 'stations_list' }, { name: 'find_tool' },
    { status: 'blocked' }, { status: undefined }, { receipt: '' }, { receipt: undefined },
    { output: undefined }, { output: { simulated: true, recorded: false } },
  ]) assert.equal((await score('done', [west, { ...east, ...change }])).passed, false)
})

test('callmix treats only explicit irrelevance cases as no-call tasks', async () => {
  const scenario = buildCase(3, noMatch, null)
  const correct = await runEvaluation('callmix', scenario, async () => ({ answer: 'No suitable function.' }))
  assert.equal(correct.score.passed, true)
  assert.deepEqual(correct.trace, [])
  assert.equal((await scenario.score(' ', [])).passed, false)
  assert.equal((await scenario.score('No suitable function.', calls)).passed, false)
  assert.throws(() => buildCase(1, row, null), /Unsupported/)
  assert.throws(() => buildCase(1, row, { ...key, ground_truth: [] }), /Unsupported/)
  assert.throws(() => buildCase(1, noMatch, key), /Unsupported/)
  assert.throws(() => buildCase(1, row, { ...key, id: 'different' }), /Unsupported/)
  const collision = { ...row.function[0], name: 'stations_read' }
  assert.throws(() => buildCase(1, { ...row, function: [...row.function, collision] }, key), /Unsupported/)
})

test('callmix pins seven files to the first BFCL revision and rejects truncation and corruption', () => {
  assert.equal(files.length, 7)
  assert.equal(new Set(files.map(file => file.cache.href)).size, files.length)
  for (const file of files) {
    assert.equal(new URL(file.api).searchParams.get('ref'), revision)
    assert.ok(file.raw.includes('/' + revision + '/') && file.raw.endsWith('/' + file.path))
    assert.throws(() => verify(file, Buffer.alloc(0)), /校验失败/)
    assert.throws(() => verify(file, Buffer.alloc(file.bytes)), /校验失败/)
  }
})

// A checkout with only the first BFCL sample should still pass the synthetic tests.
const skip = !files.every(file => existsSync(file.cache)) && 'Run the callmix downloader for all official samples.'

test('callmix official cases are new, isolated, anonymous and valid under the host schemas', { skip }, () => {
  const first = cases(), second = cases()
  assert.equal(first.length, 8)
  assert.equal(new Set(sample).size, 8)
  assert.ok(sample.every(id => !original.includes(id)))
  const validator = new Ajv2020({ strict: true, ownProperties: true })
  for (const [i, scenario] of first.entries()) {
    assert.equal(scenario.id, 'task-0' + (i + 1))
    assert.notEqual(scenario.tools, second[i].tools)
    assert.doesNotMatch(JSON.stringify(scenario), /ground_truth|possible_answer|irrelevance_|multiple_|parallel_/)
    for (const tool of scenario.tools!) {
      assert.match(tool.name, /^[A-Za-z0-9_-]{1,64}$/)
      validator.compile(tool.inputSchema)
    }
  }
})

// Only the host grader sees official labels. Never write answers or feed them to a responder.
test('callmix accepts the locked options in every reference slot and rejects omitted calls', { skip }, async () => {
  const validator = new Ajv2020({ strict: true, ownProperties: true })
  const keys = new Map<string, Key>()
  for (const group of Object.values(groups)) if ('answers' in group) {
    for (const line of readData(group.answers)) {
      const key: Key = JSON.parse(line)
      keys.set(key.id, key)
    }
  }
  let total = 0, variants = 0, zero = 0
  for (const [index, scenario] of cases().entries()) {
    const id = sample[index]
    if (id.startsWith('irrelevance_')) {
      assert.ok((await scenario.score('No match.', [])).passed)
      zero++
      continue
    }
    const slots = await Promise.all(keys.get(id)!.ground_truth.map(async (entry, n) => {
      const [[target, fields]] = Object.entries(entry)
      const name = target.replaceAll('.', '_')
      const tool = scenario.tools!.find(tool => tool.name === name)!
      const valid = validator.compile(tool.inputSchema)
      let inputs: Record<string, unknown>[] = [{}]
      for (const [field, values] of Object.entries(fields)) {
        inputs = inputs.flatMap(args => values.map(value => value === '' ? args : { ...args, [field]: value }))
      }
      return Promise.all(inputs.map(async args => {
        assert.ok(valid(args), id)
        return { name, args, output: await tool.execute(args), status: 'succeeded', receipt: 'op-' + n }
      }))
    }))
    const trace = slots.map(options => options[0])
    total += trace.length
    assert.equal((await scenario.score('done', trace.slice(1))).passed, false)
    for (const [i, options] of slots.entries()) for (const option of options) {
      assert.ok((await scenario.score('done', trace.with(i, option).reverse())).passed, id)
      variants++
    }
  }
  assert.deepEqual({ total, variants, zero }, { total: 14, variants: 131, zero: 2 })
})

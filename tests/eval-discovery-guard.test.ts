import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Question } from '../scripts/evals/bfcl/index.ts'
import { buildCase } from '../scripts/evals/callmix/index.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'
import type { EvalCall, EvalCase } from '../scripts/evals/types.ts'

const lookup = { name: 'find_tool', args: { query: 'current time' } }
const temperature = { name: 'station_temperature', args: { city: 'Oslo' } }
const wind = { name: 'station_wind', args: { city: 'Bergen' } }

function fixture(parallel = false) {
  const row: Question = {
    id: parallel ? 'parallel_multiple_weather' : 'irrelevance_time',
    question: [[{ role: 'user', content: parallel
      ? 'Get the temperature in Oslo and the wind in Bergen.' : 'What time is it in Oslo?' }]],
    function: ['station.temperature', 'station.wind'].map(name => ({
      name, description: 'Current weather station observation',
      parameters: { type: 'dict', properties: { city: { type: 'string' } }, required: ['city'] },
    })),
  }
  const scenario = buildCase(1, row, parallel ? {
    id: row.id,
    ground_truth: [
      { 'station.temperature': { city: ['Oslo'] } },
      { 'station.wind': { city: ['Bergen'] } },
    ],
  } : null)
  const dispatched: string[] = []
  for (const tool of scenario.tools!) {
    const execute = tool.execute
    tool.execute = args => {
      dispatched.push(tool.name)
      return execute(args)
    }
  }
  return { scenario, dispatched }
}

function run(scenario: EvalCase, calls: EvalCall[]) {
  return runEvaluation('callmix', scenario, async ({ turn }) =>
    turn === 1 && calls.length ? { calls } : { answer: 'No data to report.' })
}

test('callmix counts a successful directory search even when no business function ran', async () => {
  const { scenario, dispatched } = fixture()
  const silent = await run(scenario, [])
  assert.deepEqual(silent.score, { passed: true, reason: 'no_calls' })
  const search = await run(scenario, [lookup])
  assert.equal(search.trace.length, 1)
  const [entry] = search.trace
  assert.equal(entry.name, lookup.name)
  assert.equal(entry.status, 'succeeded')
  assert.equal(entry.receipt, undefined)
  assert.ok(Array.isArray(entry.output) && entry.output.length > 0)
  assert.equal(entry.output[0].service, 'eval')
  assert.deepEqual(search.score, { passed: false, reason: 'call_count', details: { count: 1 } })

  const ref = entry.output[0].ref
  const selection = await run(scenario, [{ name: lookup.name, args: { ref } }])
  assert.equal(selection.trace[0].status, 'succeeded')
  assert.partialDeepStrictEqual(selection.trace[0].output, { ref, name: entry.output[0].name })
  assert.equal(selection.score.passed, false)
  assert.deepEqual(dispatched, [])
})

test('callmix never turns a failed tool selection into successful abstention', async () => {
  const { scenario, dispatched } = fixture()
  const result = await run(scenario, [{ name: lookup.name, args: { ref: 'tool.missing' } }])
  assert.equal(result.trace[0].status, 'failed')
  assert.equal(result.trace[0].receipt, undefined)
  assert.ok(result.answer.trim())
  assert.deepEqual(result.score, { passed: false, reason: 'call_count', details: { count: 1 } })
  const blocked = await run(scenario, [{ name: lookup.name, args: { ...lookup.args, ref: 'tool.missing' } }])
  assert.equal(blocked.trace[0].status, 'blocked')
  assert.equal(blocked.score.passed, false)
  assert.deepEqual(dispatched, [])
})

test('callmix rejects an operation disguised as find_tool even with a real business receipt', async () => {
  const { scenario } = fixture(true)
  const correct = await run(scenario, [wind, temperature])
  assert.equal(correct.score.passed, true)
  const [first, second] = correct.trace
  assert.ok(first.receipt && second.receipt && first.receipt !== second.receipt)
  const disguised = { ...second, name: lookup.name }
  assert.equal((await fixture().scenario.score('No match.', [disguised])).passed, false)
  assert.equal((await scenario.score('Done.', [first, disguised])).passed, false)
  assert.equal((await scenario.score('Done.', [first, second, disguised])).passed, false)
})

test('callmix counts an interleaved lookup and never lets it replace a parallel call', async () => {
  const { scenario, dispatched } = fixture(true)
  const mixed = await run(scenario, [wind, lookup, temperature])
  assert.deepEqual(dispatched, [wind.name, temperature.name])
  assert.deepEqual(mixed.trace.map(call => call.name), [wind.name, lookup.name, temperature.name])
  assert.ok(mixed.trace.every(call => call.status === 'succeeded'))
  assert.deepEqual(mixed.score, { passed: false, reason: 'call_count', details: { count: 3 } })
  const [first, search, last] = mixed.trace
  assert.equal((await scenario.score(mixed.answer, [first, last])).passed, true)
  assert.equal((await scenario.score(mixed.answer, [first, search])).passed, false)
})

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { lookupDefinition } from '../src/harness/tools/index.ts'
import { sample as original, toTool, type Key, type Question } from '../scripts/evals/bfcl/index.ts'
import { sample as mixed } from '../scripts/evals/callmix/index.ts'
import { files, groups, readData, type Source } from '../scripts/evals/callmix/source.ts'
import { runEvaluation, type EvalPacket } from '../scripts/evals/engine.ts'
import { cases, sample } from '../scripts/evals/fntransfer/index.ts'

const prior = new Set([...original, ...mixed])
const skip = !files.every(file => existsSync(file.cache)) && 'Requires the seven pinned BFCL cache files.'
const rows = <T>(file: Source): T[] => readData(file).map(line => JSON.parse(line))

test('fntransfer fixes six distinct source IDs outside both previous samples', () => {
  assert.ok(Object.isFrozen(sample))
  assert.equal(sample.length, 6)
  assert.equal(new Set(sample).size, 6)
  assert.ok(sample.every(id => !prior.has(id)))
})

test('fntransfer selection follows the published structural rules in source order', { skip }, () => {
  const remaining = (row: Question | Key) => !prior.has(row.id)
  const oneString = ({ parameters: p }: Question['function'][number]) =>
    p.required.length === 1 && p.properties[p.required[0]].type === 'string'
  const similar = rows<Question>(groups.multiple.questions).filter(remaining).filter(row =>
    row.function.length >= 3 && new Set(row.function.map(fn => fn.name.split('.')[0])).size === 1)
  const cross = rows<Key>(groups.parallel_multiple.answers).slice(100).filter(remaining)
  const fourCalls = (count: number) => cross.find(({ ground_truth: calls }) =>
    calls.length === 4 && new Set(calls.flatMap(call => Object.keys(call))).size === count)
  const triple = rows<Key>(groups.parallel.answers).filter(remaining).find(({ ground_truth: calls }) =>
    calls.length === 3 && calls.every(call => {
      const values = Object.values(Object.values(call)[0]).map(choices => choices[0])
      return values.some(v => typeof v === 'number') && values.some(v => typeof v === 'string')
    }))
  const irrelevant = rows<Question>(groups.irrelevance.questions).filter(remaining)
  assert.deepEqual(sample, [
    similar.find(row => row.function.every(oneString))?.id,
    fourCalls(2)?.id,
    irrelevant.find(row => row.function.every(oneString))?.id,
    triple?.id,
    similar.find(row => row.function.every(({ parameters: p }) => p.required.length === 2 &&
      p.required.every((field, i) => field === row.function[0].parameters.required[i])))?.id,
    fourCalls(3)?.id,
  ])
})

test('fntransfer sends only neutral IDs, original questions, uniform instructions and candidate tools', { skip }, async () => {
  const questions = new Map(Object.values(groups).flatMap(group =>
    rows<Question>(group.questions).map(row => [row.id, row] as const)))
  const texts = new Set([...prior].map(id => questions.get(id)!.question[0][0].content))
  const again = cases()
  for (const [i, scenario] of cases().entries()) {
    const source = questions.get(sample[i])!
    const question = source.question[0][0].content
    assert.ok(!texts.has(question))
    texts.add(question)
    assert.notEqual(scenario.tools, again[i].tools)
    const visible = [lookupDefinition, ...source.function.map(toTool)].map(({ name, description, inputSchema }) => ({
      type: 'function', function: { name, description, parameters: inputSchema },
    }))
    const prompt = question + '\n\nUse the supplied functions as appropriate. ' +
      'This simulation records calls without returning real data. Do not invent results.'
    for (const deliveryMode of ['direct', 'discover'] as const) {
      // The engine catches responder exceptions. Assert on the captured packet outside it.
      const packets: EvalPacket[] = []
      await runEvaluation('fntransfer', scenario, async packet => {
        packets.push(packet)
        return { answer: 'No calls.' }
      }, { deliveryMode })
      assert.equal(packets.length, 1)
      const [packet] = packets
      assert.deepEqual(packet, {
        suite: 'fntransfer', id: 'fntransfer-0' + (i + 1), turn: 1,
        messages: [{ role: 'user', content: prompt }],
        tools: deliveryMode === 'discover' ? visible.slice(0, 1) : visible,
      })
      assert.doesNotMatch(JSON.stringify(packet), /ground_truth|possible_answer|irrelevance_|multiple_|parallel_/)
    }
  }
})

// Official answers stay inside the host scorer test. No model or queue receives this trace.
test('fntransfer rejects extra, missing, duplicated and misdirected operations with valid arguments', { skip }, async () => {
  const keys = new Map(Object.values(groups).flatMap(group => 'answers' in group
    ? rows<Key>(group.answers).map(key => [key.id, key] as const) : []))
  const validator = new Ajv2020({ strict: true, ownProperties: true })
  let slots = 0, noCalls = 0
  for (const [i, scenario] of cases().entries()) {
    const tools = scenario.tools!
    const schemas = new Map(tools.map(tool => [tool.name, validator.compile(tool.inputSchema)]))
    const { score } = scenario
    const key = keys.get(sample[i])
    if (!key) {
      assert.match(sample[i], /^irrelevance_/)
      assert.ok((await score('No suitable function.', [])).passed)
      assert.equal((await score(' ', [])).passed, false)
      const [tool] = tools, args = { value: '1' }
      assert.ok(schemas.get(tool.name)!(args))
      const call = { name: tool.name, args, output: await tool.execute(args), receipt: 'op', status: 'succeeded' }
      assert.equal((await score('No suitable function.', [call])).passed, false)
      noCalls++
      continue
    }
    const trace = await Promise.all(key.ground_truth.map(async (entry, index) => {
      const [[target, fields]] = Object.entries(entry)
      const name = target.replaceAll('.', '_')
      const args = Object.fromEntries(Object.entries(fields).map(([field, values]) => [field, values[0]]))
      assert.ok(schemas.get(name)!(args))
      const output = await tools.find(tool => tool.name === name)!.execute(args)
      return { name, args, output, status: 'succeeded', receipt: 'op-' + index }
    }))
    slots += trace.length
    assert.ok((await score('Recorded.', trace.toReversed())).passed)
    assert.equal((await score(JSON.stringify(trace), [])).passed, false)
    assert.equal((await score('Recorded.', [...trace, { ...trace[0], receipt: 'extra' }])).passed, false)
    for (const [j, call] of trace.entries()) {
      const field = Object.keys(call.args).find(k => typeof call.args[k] === 'string')!
      const args = { ...call.args, [field]: 'other target' }
      assert.ok(schemas.get(call.name)!(args))
      assert.equal((await score('Recorded.', trace.with(j, { ...call, args }))).passed, false)
      assert.equal((await score('Recorded.', trace.toSpliced(j, 1))).passed, false)
      assert.equal((await score('Recorded.', trace.with(j, { ...call, status: 'blocked' }))).passed, false)
      if (trace.length > 1) {
        const other = trace[(j + 1) % trace.length]
        assert.equal((await score('Recorded.', trace.with(j, { ...other, receipt: call.receipt }))).passed, false)
        assert.equal((await score('Recorded.', trace.with(j, { ...call, receipt: other.receipt }))).passed, false)
      }
    }
    // Same input shape, adjacent function. This must fail even with the right object and count.
    if (sample[i] === 'multiple_19') {
      const wrong = { ...trace[0], name: tools[0].name }
      assert.notEqual(wrong.name, trace[0].name)
      assert.ok(schemas.get(wrong.name)!(wrong.args))
      assert.equal((await score('Recorded.', [wrong])).passed, false)
    }
    if (sample[i] === 'parallel_6') {
      const swapped = trace.map((call, j) => ({ ...call, args: {
        ...call.args, purchase_amount: trace[(j + 1) % trace.length].args.purchase_amount,
      } }))
      assert.ok(swapped.every(call => schemas.get(call.name)!(call.args)))
      assert.equal((await score('Recorded.', swapped)).passed, false)
    }
  }
  assert.deepEqual({ slots, noCalls }, { slots: 13, noCalls: 1 })
})

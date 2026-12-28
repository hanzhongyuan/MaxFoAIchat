import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import { planningCase } from '../scripts/evals/planning/index.ts'
import { readData, sources, type Source } from '../scripts/evals/planning/source.ts'
import { cases } from '../scripts/evals/plantransfer/index.ts'

const files = sources.filter(file => file.size === 7)
const skip = !files.some(file => existsSync(file.cache)) && 'Requires the local BIG-bench seven_objects files.'

// Count dependencies in the prompt only. Do not map them to initial objects or answers.
function exchanges(input: string) {
  let person = input.match(/At the end of the \w+, (\w+) /u)?.[1]
  assert.ok(person)
  const people = new Set([person])
  const steps = [...input.matchAll(/(?:First|Then|Finally), (\w+) and (\w+) (?:swap|trade)/gu)]
  assert.equal(steps.length, 7)
  let count = 0
  for (const [, left, right] of steps.reverse()) {
    if (person !== left && person !== right) continue
    person = person === left ? right : left
    people.add(person)
    count++
  }
  return { count, tie: people.size }
}

function sample(file: Source) {
  const { examples } = readData(file)
  const tracking = file.task === 'tracking_shuffled_objects'
  const size = tracking ? 350 : 140
  assert.equal(examples.length, size * 5)
  return [0, 1, 2].map(block => {
    const candidates = []
    for (let index = block * size; index < (block + 1) * size; index++) {
      const { input, target_scores } = examples[index] as { input: string, target_scores: object }
      if (!tracking && Object.keys(target_scores).some(choice => input.includes(choice))) continue
      const rank = tracking ? exchanges(input) : {
        count: [...input.matchAll(/to the (?:right|left) of|finished (?:above|below)/gu)].length,
        tie: -Math.abs(index % 7 - 3),
      }
      candidates.push({ index, ...rank })
    }
    return candidates.sort((a, b) => b.count - a.count || b.tie - a.tie || a.index - b.index)[0]
  })
}

test('plantransfer reproduces six structurally difficult prompts outside the original sample', { skip }, () => {
  const items = cases()
  const repeated = cases()
  assert.equal(items.length, 6)
  assert.equal(new Set(items.map(item => item.prompt)).size, 6)
  let offset = 0
  for (const file of files) {
    const data = readData(file)
    const selected = sample(file)
    assert.deepEqual(selected.map(row => row.count), file.task === 'tracking_shuffled_objects' ? [5, 5, 5] : [6, 5, 4])
    if (file.task === 'tracking_shuffled_objects') assert.deepEqual(selected.map(row => row.tie), [6, 6, 5])
    else assert.ok(selected.every(row => row.index % 7 === 3))
    for (const { index } of selected) {
      assert.ok(!file.indices.includes(index))
      assert.ok(file.indices.every(previous => data.examples[previous].input !== data.examples[index].input))
      const original = planningCase(file, index, data.task_prefix ?? '', data.examples[index])
      assert.equal(items[offset].id, original.id)
      assert.equal(items[offset].prompt, original.prompt)
      assert.notEqual(items[offset], repeated[offset])
      assert.equal(items[offset].prompt, repeated[offset].prompt)
      offset++
    }
  }
  assert.equal(offset, 6)
})

test('plantransfer uses a tool-free prompt and grades one letter locally on a synthetic case', async () => {
  const item = planningCase(files[1], 0, '', {
    input: 'There are seven objects. Object G is first. Which object is first?',
    target_scores: { G: 1, E: 0, D: 0, C: 0, F: 0, A: 0, B: 0 },
  })
  const result = await runEvaluation('plantransfer', item, async packet => {
    assert.deepEqual(packet.tools, [])
    assert.doesNotMatch(JSON.stringify(packet), /target_scores|expected|correct_answer/u)
    assert.ok(packet.messages.some(message => message.role === 'user' && message.content === item.prompt))
    return { answer: ' g ' }
  })
  assert.deepEqual(result.trace, [])
  assert.equal(result.turns, 1)
  assert.deepEqual(result.score, { passed: true, reason: 'matched' })
  assert.deepEqual(await item.score('A', []), { passed: false, reason: 'answer_mismatch' })
  for (const answer of ['G.', 'G)\n', 'GG', 'H', 'Ｇ']) {
    assert.deepEqual(await item.score(answer, []), { passed: false, reason: 'invalid_answer_format' })
  }
})

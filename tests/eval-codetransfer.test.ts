import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { cases, sample } from '../scripts/evals/codetransfer/index.ts'
import { cases as previous, outputCase } from '../scripts/evals/coding/index.ts'
import { cache, loadLines } from '../scripts/evals/coding/source.ts'
import { runEvaluation, type EvalPacket } from '../scripts/evals/engine.ts'

const skip = !existsSync(cache) && 'Requires the pinned CRUXEval cache.'
type Row = Parameters<typeof outputCase>[0]

test('codetransfer has eight fixed distinct rows in the 800-row test split', () => {
  assert.ok(Object.isFrozen(sample))
  assert.equal(sample.length, 8)
  assert.equal(new Set(sample).size, 8)
  assert.ok(sample.every(n => Number.isInteger(n) && n >= 0 && n < 800))
})

test('codetransfer reproduces the longest eligible input in each group outside coding', { skip }, () => {
  const seen = new Set(previous().map(row => row.id))
  const rows: Row[] = loadLines().map(line => JSON.parse(line))
  const pool = rows.filter(row => {
    if (!/\b(?:for|while) /u.test(row.code) || row.input.length > 100 ||
      row.output.length < 2 || row.output.length > 100) return false
    // The original scorer rejects unsupported Python literals without running them.
    try { return !outputCase(row).prompt.includes(row.output) } catch { return false }
  }).sort((a, b) => b.input.length - a.input.length || b.code.length - a.code.length)
  function pick(marker: string, type: 'array' | 'string' | 'integer') {
    const prefix = type === 'array' ? /^\[/u : type === 'string' ? /^'/u : /^\d+$/u
    const next = pool.find(row => !seen.has(row.id) && row.code.includes(marker) && prefix.test(row.output) &&
      (marker !== '.pop(' || row.code.includes('while ')))
    assert.ok(next)
    seen.add(next.id)
    return rows.indexOf(next)
  }
  assert.deepEqual(sample, [
    pick('.insert(', 'array'), pick('.remove(', 'string'), pick('.rindex(', 'array'), pick('.swapcase(', 'string'),
    pick('.translate(', 'string'), pick(' in ', 'integer'), pick('.pop(', 'array'), pick('.find(', 'string'),
  ])
})

test('codetransfer delivers the original prompts, no source labels, no answers and no tools', { skip }, async () => {
  const lines = loadLines()
  const prompts = new Set(previous().map(item => item.prompt))
  for (const [index, item] of cases().entries()) {
    const row: Row = JSON.parse(lines[sample[index]])
    assert.equal(row.id, 'sample_' + sample[index])
    assert.ok(!prompts.has(item.prompt))
    prompts.add(item.prompt)
    assert.ok(item.prompt.endsWith('\n\n' + row.code + '\n\nf(' + row.input + ')'))
    assert.ok(!item.prompt.includes(row.output))
    const packets: EvalPacket[] = []
    const result = await runEvaluation('codetransfer', item, async packet => {
      packets.push(packet)
      return { answer: 'null' }
    })
    assert.deepEqual(packets, [{
      suite: 'codetransfer', id: 'codetransfer-0' + (index + 1), turn: 1,
      messages: [{ role: 'user', content: outputCase(row).prompt }], tools: [],
    }])
    assert.deepEqual(result.trace, [])
    assert.equal(result.score.passed, false)
  }
})

test('codetransfer grades only the exact typed value without tool calls', { skip }, async () => {
  const lines = loadLines()
  for (const [index, item] of cases().entries()) {
    const { output }: Row = JSON.parse(lines[sample[index]])
    const answer = output.startsWith("'") ? JSON.stringify(output.slice(1, -1)) : output
    assert.equal((await item.score(answer, [])).passed, true)
    assert.equal((await item.score(answer, [{ name: 'unexpected', args: {} }])).passed, false)
    const value = JSON.parse(answer)
    const wrong = Array.isArray(value) ? JSON.stringify(value.slice(1)) :
      typeof value === 'string' ? JSON.stringify(value + ' ') : JSON.stringify(answer)
    for (const candidate of [wrong, answer + ' #', '', 'null']) {
      const score = await item.score(candidate, [])
      assert.equal(score.passed, false)
      assert.ok(!JSON.stringify(score).includes(output))
    }
  }
})

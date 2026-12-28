import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { cases, outputCase } from '../scripts/evals/coding/index.ts'
import { bytes, cache, loadLines, verify } from '../scripts/evals/coding/source.ts'
import { runEvaluation } from '../scripts/evals/engine.ts'

function fixture(output: string) {
  return outputCase({ id: 'synthetic', code: 'def f(x):\n    return x[::-1]', input: "'ofxam'", output })
}

test('Coding sends only the original function and call through AgentLoop', async () => {
  const scenario = fixture("'maxfo'")
  const result = await runEvaluation('coding', scenario, async packet => {
    assert.deepEqual(packet.tools, [])
    assert.doesNotMatch(JSON.stringify(packet), /"maxfo"|'maxfo'|expected|reference/i)
    assert.ok(packet.messages.some(message => message.content.includes("def f(x):\n    return x[::-1]\n\nf('ofxam')")))
    return { answer: '"maxfo"' }
  })
  assert.deepEqual(result.trace, [])
  assert.equal(result.turns, 1)
  assert.equal(result.score.passed, true)
})

test('Coding keeps string contents, list order, duplicate counts and numeric types significant', async () => {
  const item = fixture('[8, -4, 8]')
  assert.equal((await item.score(' [8,-4, 8]\n', [])).passed, true)
  for (const answer of ['[8,-4]', '[8,8,-4]', '[8,"-4",8]', '[8,-4.00000000000000001,8]', '[[8,-4,8]]',
    'answer: [8,-4,8]', '[8,-4,8] []', '[8,-4,8] #', '[8,-4,8,]', ' '.repeat(4096) + '[8,-4,8]']) {
    assert.equal((await item.score(answer, [])).passed, false)
  }
  const number = fixture('33')
  for (const answer of ['"33"', '33.0', '33e0', '11 * 3', 'null', 'true', '{}', '']) {
    assert.equal((await number.score(answer, [])).passed, false)
  }
  assert.equal((await number.score('33', [{ name: 'unexpected', args: {} }])).passed, false)
  const string = fixture("' 33 '")
  assert.equal((await string.score('" 33 "', [])).passed, true)
  assert.equal((await string.score('"33"', [])).passed, false)
  assert.equal((await string.score("' 33 '", [])).passed, false)
  assert.throws(() => fixture('11 * 3'))
})

test('Coding refuses modified source data, including replacements of the same length', () => {
  assert.throws(() => verify(new Uint8Array()))
  assert.throws(() => verify(new Uint8Array(bytes)))
})

test('Coding matches all pinned upstream rows without embedding their keys in prompts', {
  skip: !existsSync(cache),
}, async () => {
  const original = loadLines()
  assert.equal(original.length, 800)
  const scenarios = cases()
  const ids = [41, 75, 128, 158, 185, 201, 220, 575]
  assert.deepEqual(scenarios.map(row => row.id), ids.map(index => 'sample_' + index))
  for (const [i, scenario] of scenarios.entries()) {
    const { code, input, output } = JSON.parse(original[ids[i]])
    assert.ok(scenario.prompt.endsWith('\n\n' + code + '\n\nf(' + input + ')'))
    assert.ok(!scenario.prompt.includes(output))
    assert.equal(scenario.tools, undefined)
    const answer = output.startsWith("'") ? JSON.stringify(output.slice(1, -1)) : output
    assert.equal((await scenario.score(answer, [])).passed, true)
    const wrong = await scenario.score('null', [])
    assert.equal(wrong.passed, false)
    assert.ok(!JSON.stringify(wrong).includes(answer))
  }
})

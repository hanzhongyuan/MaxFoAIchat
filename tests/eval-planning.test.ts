import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import { cases, planningCase } from '../scripts/evals/planning/index.ts'
import { readData, sources, verify } from '../scripts/evals/planning/source.ts'

// Synthetic puzzle only. No official answer is included in this file.
function fixture(scores: Record<string, number> = { Zebra: 0, Yak: 1, Fox: 0 }) {
  return planningCase(sources[1], 99, 'Animal order. ', {
    input: 'Fox is first. Zebra is last. Who is in between?', target_scores: scores,
  })
}

test('planning keeps grading data out of a tool-free AgentLoop request', async () => {
  const item = fixture()
  const otherKey = fixture({ Fox: 1, Zebra: 0, Yak: 0 })
  assert.equal(item.prompt, otherKey.prompt)
  assert.match(item.prompt, /Animal order\. Fox is first\./u)
  assert.match(item.prompt, /A\) Fox\nB\) Yak\nC\) Zebra/u)
  const result = await runEvaluation('planning', item, async packet => {
    assert.deepEqual(packet.tools, [])
    assert.doesNotMatch(JSON.stringify(packet), /target_scores|expected|correct_answer/u)
    assert.ok(packet.messages.some(message => message.role === 'user' && message.content === item.prompt))
    return { answer: 'B' }
  })
  assert.equal(result.turns, 1)
  assert.deepEqual(result.trace, [])
  assert.deepEqual(result.score, { passed: true, reason: 'matched' })
  assert.equal((await otherKey.score('B', [])).passed, false)
})

test('planning grades exactly one offered letter and rejects ambiguous or invalid keys', async () => {
  const { score } = fixture()
  assert.equal((await score('  b\n', [])).passed, true)
  assert.deepEqual(await score('A', []), { passed: false, reason: 'answer_mismatch' })
  for (const answer of ['', 'AB', 'B\nC', 'B.', 'B) Yak', 'D', 'Ｂ', '1', 'Answer: B']) {
    assert.deepEqual(await score(answer, []), { passed: false, reason: 'invalid_answer_format' })
  }
  for (const scores of [{ Fox: 0, Yak: 0, Zebra: 0 }, { Fox: 1, Yak: 1, Zebra: 0 },
    { Fox: 1, Yak: 0.5, Zebra: 0 }]) {
    assert.throws(() => fixture(scores), /评分无效/u)
  }
  assert.throws(() => fixture({ Fox: 1, Yak: 0 }), /评分无效/u)
})

test('planning validates byte counts and SHA-256 before using any local JSON', () => {
  assert.throws(() => verify(sources[0], Buffer.alloc(0)), /校验失败/u)
  assert.throws(() => verify(sources[0], Buffer.alloc(sources[0].bytes)), /校验失败/u)
})

const skip = !sources.some(file => existsSync(file.cache)) && 'Run the BIG-bench downloader for cache checks.'

test('planning loads ten distinct cases with original indices and the complete choice text', { skip }, () => {
  const items = cases()
  assert.equal(items.length, 10)
  assert.equal(new Set(items.map(item => item.id)).size, 10)
  const again = cases()
  let n = 0
  for (const file of sources) {
    const data = readData(file)
    assert.match(data.canary, /canary GUID/u)
    for (const index of file.indices) {
      const question = data.examples[index]
      const item = items[n]
      assert.equal(item.id, `${file.path}#examples[${index}]`)
      assert.notEqual(item, again[n])
      assert.equal(item.prompt, again[n++].prompt)
      assert.ok(item.prompt.includes((data.task_prefix ?? '') + question.input))
      assert.doesNotMatch(item.prompt, /target_scores|expected|correct_answer/u)
      const displayed = [...item.prompt.matchAll(/^[A-G]\) (.+)$/gmu)].map(match => match[1])
      assert.deepEqual(displayed, Object.keys(question.target_scores).sort())
      assert.equal(displayed.length, file.size)
    }
  }
})

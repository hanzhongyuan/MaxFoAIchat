import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Input, Key } from './data.ts'
import { runCase } from './engine.ts'
import { decode } from './run.ts'
import { score, summarize } from './score.ts'

const input: Input = {
  question: 'What is the project name?', date: '2026/02/02 (Mon) 00:00',
  turns: [{ date: '2026/02/01 (Sun) 00:00', key: 's1t1', session: 1, role: 'user',
    content: 'The project name is Spruce.' }],
}
const key: Key = { number: 1, id: 'synthetic', type: 'single-session-user', answer: 'Spruce',
  evidence: ['s1t1'], sessions: [1] }

test('Only the selected memory and final question reach the in-process model', async () => {
  const trace = await runCase(input, async packet => {
    assert.deepEqual(Object.keys(packet), ['messages', 'tools'])
    assert.deepEqual(packet.tools, [])
    assert.equal(packet.messages.length, 3)
    assert.equal(packet.messages.at(-1)?.content, input.question)
    assert(packet.messages[1].content.endsWith(input.turns[0].content))
    assert(!/has_answer|answer_session_ids|synthetic/.test(JSON.stringify(packet)))
    return 'Spruce'
  })
  assert.equal(trace.writes.length, 1)
  assert(trace.top[0].cosine > 0 && trace.top[0].bm25 > 0)
  assert.equal(score(key, trace).diagnosis, 'correct')
  const wrong = { ...trace, answer: 'Pine' }
  assert.equal(score(key, wrong).diagnosis, 'wrong-with-evidence')
  assert.equal(score(key, { ...wrong, top: [], delivered: [] }).diagnosis, 'retrieval-gap')
  assert.equal(score(key, { ...wrong, delivered: [] }).diagnosis, 'context-gap')
  assert.equal(score(key, { ...trace, delivered: [] }).diagnosis, 'correct-incomplete-coverage')
  const missing = { ...key, type: 'abstention', answer: 'UNKNOWN', sessions: [], evidence: [] }
  assert.equal(score(missing, wrong).diagnosis, 'unsupported-answer')
  assert.equal(score(missing, { ...trace, answer: 'UNKNOWN' }).diagnosis, 'abstained')
  const total = summarize([{ grade: score(key, trace), trace }, { grade: score(missing, wrong), trace: wrong }])
  assert.equal(total.required, 1)
  assert.equal(total.correct, 1)
})

test('Empty or augmented responses and invalid encodings fail closed', () => {
  for (const data of ['{}', '{"answer":" "}', '{"answer":42}', '{"answer":"OK","score":1}']) {
    assert.throws(() => decode(Buffer.from(data)))
  }
  assert.throws(() => decode(Buffer.from([0xff])))
})

test('Only exact short answers match, with numerical spelling normalized', async () => {
  const trace = await runCase(input, async () => 'Four.')
  const count = { ...key, answer: '4 meals' }
  assert(score(count, trace).passed)
  for (const answer of ['14', '4 or 5', 'unknown 4', 'not 4']) {
    assert(!score(count, { ...trace, answer }).passed)
  }
})

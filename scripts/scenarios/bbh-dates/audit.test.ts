import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { buildCase, checkPrior, hash, readSource, root, select, sources } from './selection.ts'

const { plan, cases } = select()
const read = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8').replace(/^\uFEFF/u, ''))
test('local files match the Git object IDs recorded from the pinned upstream tree', () => {
  const blobs = {
    LICENSE: 'f3b47ea6da7ab08fd87b0cac96fbee655a211364',
    'README.md': 'a2267702efacd6a0eb7efed0393ea5b716d30f3c',
    'date_understanding.json': 'a577c0c4335aeda00997df7438f133a448d7562e',
    'temporal_sequences.json': 'd5a0ebdbd8227bbf6ae0073fc76d3b1dad5450f3',
  }
  for (const [name, expected] of Object.entries(blobs)) {
    const bytes = readFileSync(join(root, 'source', name))
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    assert.equal(blob, expected)
  }
})

test('the manifest is frozen before dispatch and independent of each target', () => {
  assert.deepEqual(read('plan.json'), plan)
  assert.equal(hash(readFileSync(join(root, 'plan.json'))), '5d13680eb31e3bb048cd71b799be1eb768b09b8a1f22ce3d2e54a3a352437a4b')
  assert.deepEqual(plan.questions.map(q => q.index), [20,20,62,62,104,104,146,145,187,187,229,229])
  assert.deepEqual(plan.questions.map(q => q.group), [1,1,1,2,2,2,3,3,3,4,4,4])
  assert.deepEqual(read('history.json'), {
    priorRequests: 1354, priorSHA256: 'c102a82b8830dfaeeb8db92a9b5e15d0deff79582516b6ad88d45a9e3d2b62ae', repeated: 0,
  })
  assert.equal(checkPrior(cases).repeated, 0)
  for (const [i, q] of plan.questions.entries()) {
    const row = readSource(sources[i % 2])[q.index]
    const changed = buildCase(q.id, { ...row, target: row.target === '(A)' ? '(B)' : '(A)' })
    assert.equal(changed.prompt, cases[i].prompt)
    const request = read(join('requests', q.name))
    assert.deepEqual(request, { messages: [{ role: 'user', content: changed.prompt }], tools: [] })
    assert.equal(request.messages[0].content.split('\n\nReply with ')[0], row.input)
  }
})

test('reject punctuation, lower case, whitespace, explanations, invalid choices, empty responses and tool use', async () => {
  const item = buildCase('synthetic', { input: '(A) first\n(B) second', target: '(A)' })
  for (const s of ['(A)', 'a', 'A ', 'A\n', 'A because', 'C', '', 'AB', 'B']) assert.equal((await item.score(s, [])).passed, false)
  assert.equal((await item.score('A', [{ name: 'other', args: {} }])).passed, false)
  assert.equal((await item.score('A', [])).passed, true)
})

// Independently transcribed time anchors. Dates are computed in UTC without daylight saving.
function dateValue(timestamp: number) {
  const [year, month, day] = new Date(timestamp).toISOString().slice(0, 10).split('-')
  return [month, day, year].join('/')
}
const day = 86_400_000
const dates = [
  Date.UTC(2011, 0, 21) + day - 7 * day,
  Date.UTC(1933, 10, 23) + 2 * day,
  Date.UTC(1985, 3, 10) - 10 * day,
  Date.UTC(2015, 0, 1) - 36 * 3_600_000 + day,
  Date.UTC(2002, 6, 29) - day - 10 * day,
  Date.UTC(2000 + 16, 2, 0) + 7 * day,
].map(dateValue)
test('date audit documents one absent option and one conflicting public label', () => {
  const pool = readSource(sources[0])
  const fifth = dateValue(Date.UTC(1958 + 5, 0, 2))
  assert.equal(pool[145].input.includes(fifth), false)
  const conflicts = []
  for (const [k, date] of dates.entries()) {
    const { name, index } = plan.questions[k * 2]
    const { input, target } = pool[index]
    const choices = input.split('\n').filter(s => s.endsWith(' ' + date))
    assert.equal(choices.length, 1)
    const label = choices[0].slice(0, 3)
    if (label !== target) conflicts.push({ name, index, label, target })
  }
  assert.deepEqual(conflicts, [{ name: 'q07.json', index: 146, label: '(D)', target: '(E)' }])
})

function hour(s: string) {
  const match = /^(\d{1,2})(am|pm)$/u.exec(s)
  assert.ok(match)
  return Number(match[1]) % 12 + (match[2] === 'pm' ? 12 : 0)
}
test('the six schedules each have exactly one available interval matching the public label', () => {
  const pool = readSource(sources[1])
  for (const { index } of plan.questions.filter(q => q.task === 'temporal_sequences')) {
    const { input, target } = pool[index]
    const start = hour(input.match(/woke up at (\d+[ap]m)\./u)![1])
    const end = hour(input.match(/closed after (\d+[ap]m)\./u)![1])
    const free = Array.from({ length: 24 }, (_, h) => h >= start && h < end)
    for (const [, a, b] of input.matchAll(/ from (\d+[ap]m) to (\d+[ap]m)\./gu)) {
      assert.ok(hour(a) < hour(b))
      free.fill(false, hour(a), hour(b))
    }
    const options = [...input.matchAll(/^(\([A-D]\)) (\d+[ap]m) to (\d+[ap]m)$/gmu)]
    assert.equal(options.length, 4)
    const matches = options.filter(([, , a, b]) => free.every((ok, h) => ok === (h >= hour(a) && h < hour(b))))
    assert.deepEqual(matches.map(m => m[1]), [target])
  }
})

test('raw first responses, loop results and strict original labels agree', () => {
  const summary = read('summary.json')
  let passed = 0
  for (const [i, q] of plan.questions.entries()) {
    const detail = read(join('results', q.name))
    const raw = read(join('answers', q.name))
    assert.equal(detail.answerSHA256, hash(readFileSync(join(root, 'answers', q.name))))
    assert.equal(detail.requestSHA256, hash(readFileSync(join(root, 'requests', q.name))))
    assert.deepEqual(raw, { answer: detail.result.answer })
    assert.equal(detail.attempt, 1)
    assert.equal(detail.result.turns, 1)
    assert.deepEqual(detail.result.trace, [])
    const expected = readSource(sources[i % 2])[q.index].target
    const hit = '(' + raw.answer + ')' === expected
    assert.equal(detail.passed, hit)
    assert.equal(summary.cases[i].passed, hit)
    passed += Number(hit)
  }
  assert.equal(summary.passed, passed)
  assert.equal(summary.total, 12)
  assert.equal(summary.turns, 12)
  assert.equal(summary.calls, 0)
})

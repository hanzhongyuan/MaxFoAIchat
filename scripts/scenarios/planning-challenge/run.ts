import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runEvaluation } from '../../evals/engine.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { select } from './selection.ts'

delete process.env.MAXFO_VECTORS_FILE
const mode = process.argv[2]
assert.ok(['--freeze', '--start', '--verify'].includes(mode) && process.argv.length === 3)
const verify = mode === '--verify'
const root = resolve('artifacts/planning-challenge')
const frozen = '6bf0a2418df6cb59f9fa2f6f31e64892e16eec5ddec754c2d8a363ce620b8186'
const { plan, selected } = select()
if (mode === '--freeze') {
  assert.equal(fingerprint(JSON.stringify(plan, null, 2) + '\n'), frozen)
  mkdirSync(root, { mode: 0o700 })
  writeNew(join(root, 'plan.json'), plan)
}
assert.equal(realpathSync.native(root), root)

function read(path: string) {
  const info = lstatSync(path)
  assert.ok(info.isFile() && info.size <= 32_768 && info.nlink === 1 && realpathSync.native(path) === path)
  return readFileSync(path)
}
function record(name: string, value: unknown) {
  const file = join(root, name)
  const text = JSON.stringify(value, null, 2) + '\n'
  if (verify) assert.equal(read(file).toString(), text)
  else writeNew(file, text)
  return fingerprint(text)
}
const manifest = read(join(root, 'plan.json')).toString()
assert.equal(fingerprint(manifest), frozen)
assert.deepEqual(JSON.parse(manifest), plan)
const appendix = selected.map(({ item, audit }) => ({ id: item.id, ...audit() }))
if (mode === '--freeze') {
  console.log(root, frozen)
  process.exit(0)
}
for (const part of ['requests', 'answers', 'results']) {
  const folder = join(root, part)
  if (!verify) mkdirSync(folder, { mode: 0o700 })
  assert.equal(realpathSync.native(folder), folder)
}
record('appendix.json', appendix)
const names = selected.map((_, i) => 'q' + String(i + 1).padStart(2, '0') + '.json')
const cases = await Promise.all(selected.map(async ({ item }, i) => {
  const name = names[i]
  const path = join(root, 'answers', name)
  let requestSHA256 = '', answerSHA256 = ''
  let accepted = false
  function decode(bytes: Buffer): { answer: string } {
    answerSHA256 = createHash('sha256').update(bytes).digest('hex')
    const response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    assert.deepEqual(Object.keys(response), ['answer'])
    assert.equal(typeof response.answer, 'string')
    return response
  }
  const result = await runEvaluation('planning-challenge', item, async ({ messages, tools, turn }, signal) => {
    assert.equal(turn, 1)
    assert.deepEqual(messages, [{ role: 'user', content: item.prompt }])
    assert.deepEqual(tools, [])
    if (!verify) assert.ok(!existsSync(path))
    requestSHA256 = record(join('requests', name), { messages, tools })
    if (!verify) console.log('requests/' + name)
    const reply = verify ? decode(read(path)) : await waitForReply(path, signal, 250, read, decode)
    assert.equal(fingerprint(read(join(root, 'requests', name)).toString()), requestSHA256)
    accepted = true
    return reply
  })
  const incomplete = !accepted || !result.answer.trim()
  const passed = !incomplete && result.turns === 1 && !result.trace.length && result.score.passed
  const detail = { attempt: 1, pair: plan.questions[i].pair, requestSHA256, answerSHA256, incomplete, result }
  record(join('results', name), detail)
  return {
    name, id: item.id, passed, incomplete, turns: result.turns,
    calls: result.trace.length, reason: result.score.reason,
  }
}))
const summary = {
  suite: 'planning-challenge', attempt: 1, planSHA256: frozen,
  total: cases.length, passed: cases.filter(c => c.passed).length,
  incomplete: cases.filter(c => c.incomplete).length,
  turns: cases.reduce((n, c) => n + c.turns, 0), calls: cases.reduce((n, c) => n + c.calls, 0), cases,
}
record('summary.json', summary)
console.table(cases)
for (const part of ['requests', 'answers', 'results']) assert.deepEqual(readdirSync(join(root, part)).sort(), names)
console.log(verify ? '重放核验通过' : '首轮完成', summary.passed + '/' + summary.total)

import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { runEvaluation } from '../../evals/engine.ts'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { hash, root, select, checkPrior } from './selection.ts'

delete process.env.MAXFO_VECTORS_FILE
const mode = process.argv[2]
assert.ok(['--freeze', '--start', '--verify'].includes(mode) && process.argv.length === 3)
const verify = mode === '--verify'
const frozen = '5d13680eb31e3bb048cd71b799be1eb768b09b8a1f22ce3d2e54a3a352437a4b'
const { plan, cases } = select()
assert.equal(realpathSync.native(root), root)
const encode = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const manifest = join(root, 'plan.json')
function read(path: string) {
  const info = lstatSync(path)
  assert.ok(info.isFile() && info.size <= 65536 && info.nlink === 1 && realpathSync.native(path) === path)
  return readFileSync(path)
}
function save(part: string, data: unknown) {
  const path = join(root, part)
  const content = encode(data)
  if (verify) assert.equal(read(path).toString(), content)
  else writeNew(path, content)
  return hash(content)
}
if (mode === '--freeze') {
  const history = checkPrior(cases)
  assert.equal(hash(encode(plan)), frozen)
  save('plan.json', plan)
  save('history.json', history)
  console.log(frozen, history)
  process.exit(0)
}
assert.equal(hash(read(manifest)), frozen)
assert.equal(read(manifest).toString(), encode(plan))
for (const dir of ['requests', 'answers', 'results']) {
  const path = join(root, dir)
  if (!verify) mkdirSync(path, { mode: 0o700 })
  assert.equal(realpathSync.native(path), path)
}
const names = plan.questions.map(q => q.name)
const rows = await Promise.all(cases.map(async (item, i) => {
  const { name, group, task } = plan.questions[i]
  const answer = join(root, 'answers', name)
  const request = join('requests', name)
  let requestSHA256 = '', answerSHA256 = '', accepted = false
  function decode(bytes: Buffer) {
    answerSHA256 = hash(bytes)
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    assert.deepEqual(Object.keys(data), ['answer'])
    assert.equal(typeof data.answer, 'string')
    return { answer: data.answer as string }
  }
  const result = await runEvaluation('bbh-dates', item, async ({ turn, messages, tools }, signal) => {
    assert.equal(turn, 1)
    assert.deepEqual(messages, [{ role: 'user', content: item.prompt }])
    assert.deepEqual(tools, [])
    if (!verify) assert.ok(!existsSync(answer))
    requestSHA256 = save(request, { messages, tools })
    if (!verify) console.log(request)
    const reply = verify ? decode(read(answer)) : await waitForReply(answer, signal, 250, read, decode)
    assert.equal(hash(read(join(root, request))), requestSHA256)
    accepted = true
    return reply
  })
  const incomplete = !accepted || !result.answer.trim() || result.turns !== 1 || !!result.trace.length
  const passed = !incomplete && result.score.passed
  save(join('results', name), { attempt: 1, group, requestSHA256, answerSHA256, incomplete, passed, result })
  return { name, task, group, id: item.id, passed, incomplete, turns: result.turns,
    calls: result.trace.length, reason: result.score.reason }
}))
function totals(items: typeof rows) {
  return { total: items.length, passed: items.filter(r => r.passed).length,
    incomplete: items.filter(r => r.incomplete).length, turns: items.reduce((a, r) => a + r.turns, 0),
    calls: items.reduce((a, r) => a + r.calls, 0) }
}
const byTask = Object.fromEntries(plan.sources.map(({ task }) => [task, totals(rows.filter(r => r.task === task))]))
const summary = { suite: 'bbh-dates', attempt: 1, planSHA256: frozen, ...totals(rows), byTask, cases: rows }
save('summary.json', summary)
for (const part of ['requests', 'results']) assert.deepEqual(readdirSync(join(root, part)).sort(), names)
assert.deepEqual(readdirSync(join(root, 'answers')).sort(), names.filter(name => existsSync(join(root, 'answers', name))))
console.table(byTask)
console.log(verify ? '离线核验通过' : '首次评测完成', summary.passed + '/' + summary.total)

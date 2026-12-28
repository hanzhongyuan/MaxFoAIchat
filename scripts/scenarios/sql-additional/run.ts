import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runEvaluation, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { scenario } from './cases.ts'
import { preflight } from './preflight.ts'

delete process.env.MAXFO_VECTORS_FILE
const { selected, plan } = await preflight()
const [mode, run] = process.argv.slice(2)
if (mode === '--check') {
  console.log(plan)
  process.exit(0)
}
const replay = mode === '--verify'
assert.ok((replay && /^run-[a-zA-Z0-9]{6}$/u.test(run)) || !mode)
const base = resolve('artifacts/sql-additional')
if (!replay) mkdirSync(base, { recursive: true, mode: 0o700 })
assert.equal(realpathSync.native(base), base)
const root = replay ? join(base, run) : mkdtempSync(join(base, 'run-'))
assert.equal(realpathSync.native(root), root)
for (const part of ['requests', 'answers', 'results']) {
  const path = join(root, part)
  if (!replay) mkdirSync(path, { mode: 0o700 })
  assert.equal(realpathSync.native(path), path)
}

function read(path: string) {
  const s = lstatSync(path)
  assert.ok(s.isFile() && s.nlink === 1 && s.size < 512_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}
function record(file: string, data: unknown) {
  const text = JSON.stringify(data, null, 2) + '\n'
  const path = join(root, file)
  if (replay) assert.equal(read(path).toString(), text)
  else writeNew(path, text)
  return fingerprint(text)
}
function decode(bytes: Buffer): { reply: EvalReply, digest: string } {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const reply: EvalReply = JSON.parse(text)
  assert.ok(reply && typeof reply === 'object' && Object.keys(reply).length === 1)
  if ('answer' in reply) assert.ok(typeof reply.answer === 'string' && reply.answer.trim())
  else assert.ok(Array.isArray(reply.calls) && reply.calls.length && reply.calls.every(c =>
    Object.keys(c).length === 2 && typeof c.name === 'string' && c.args && typeof c.args === 'object' && !Array.isArray(c.args)))
  return { reply, digest: fingerprint(bytes.toString()) }
}
function summarize(result: EvalResult) {
  const { trace } = result
  const catalogs = trace.filter(x => x.kind === 'catalog')
  const business = trace.filter(x => x.kind === 'business')
  return {
    id: result.id, turns: result.turns, searches: catalogs.filter(c => 'query' in c.args).length,
    loads: catalogs.filter(c => 'ref' in c.args).length, catalogOk: catalogs.filter(c => c.status === 'succeeded').length,
    queries: business.length, queriesOk: business.filter(c => c.status === 'succeeded' && !!c.receipt && c.receipt === c.operationId).length,
    passed: result.score.passed, businessPassed: result.businessScore?.passed ?? false, reason: result.score.reason,
  }
}

console.log(root)
record('plan.json', plan)
const files: string[] = []
const summary = await Promise.all(selected.map(async item => {
  const witnesses: { name: string, request: string, reply: string }[] = []
  let queueFailure: unknown
  const result = await runEvaluation('sql-additional', scenario(item), async ({ turn, messages, tools }, signal) => {
    try {
      assert.equal(turn, witnesses.length + 1)
      if (turn === 1) {
        assert.deepEqual(tools.map(t => t.function.name), ['find_tool'])
        assert.deepEqual(messages, [{ role: 'user', content: item.prompt }])
      }
      const name = item.id + '-' + String(turn).padStart(2, '0') + '.json'
      const answer = join(root, 'answers', name)
      if (!replay) assert.ok(!existsSync(answer))
      files.push(name)
      const request = record(join('requests', name), { messages, tools })
      if (!replay) console.log(name)
      const { reply, digest } = replay ? decode(read(answer)) : await waitForReply(answer, signal, 200, read, decode)
      assert.equal(request, fingerprint(read(join(root, 'requests', name)).toString()))
      witnesses.push({ name, request, reply: digest })
      return reply
    } catch (error) {
      queueFailure = error
      throw error
    }
  }, { deliveryMode: 'discover' })
  if (queueFailure) throw queueFailure
  assert.equal(result.turns, witnesses.length)
  assert.ok(witnesses.length)
  record(join('results', item.id + '.json'), { result, witnesses })
  return { sourceId: item.sourceId, ...summarize(result) }
}))
for (const part of ['requests', 'answers']) assert.deepEqual(readdirSync(join(root, part)).sort(), files.toSorted())
assert.deepEqual(readdirSync(join(root, 'results')).sort(), selected.map(s => s.id + '.json'))
record('summary.json', summary)
console.table(summary)
if (!replay) console.log('核对时运行 node scripts/scenarios/sql-additional/run.ts --verify ' + root.slice(-10))

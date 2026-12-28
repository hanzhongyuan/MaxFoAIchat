import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { runEvaluation, validLookup, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { controls, protocol, questions, scenario } from './cases.ts'

delete process.env.MAXFO_VECTORS_FILE
await controls()
const [mode, run] = process.argv.slice(2)
const replay = mode === '--verify'
const freeze = mode === '--freeze'
assert.ok(freeze || ((replay || mode === '--start') && /^run-[A-Za-z0-9_-]{6}$/.test(run)))
const base = resolve('artifacts/multilingual-discovery')
if (freeze) mkdirSync(base, { recursive: true, mode: 0o700 })
assert.equal(realpathSync.native(base), base)
const root = freeze ? mkdtempSync(join(base, 'run-')) : join(base, run)
assert.equal(realpathSync.native(root), root)
const dirs = ['requests', 'outbox', 'receipts', 'results']
for (const part of dirs) {
  const path = join(root, part)
  if (freeze) mkdirSync(path, { mode: 0o700 })
  assert.equal(realpathSync.native(path), path)
  if (!replay) assert.deepEqual(readdirSync(path), [])
}
const sources = ['cases.ts', 'run.ts', 'source.ts', '../../evals/callmix/index.ts', '../../evals/bfcl/index.ts', '../../../src/harness/rag/rank.ts', '../../evals/engine.ts', '../../wait-for-reply.ts', '../../review/bridge.ts',
  '../../../src/harness/runtime/loop.ts', '../../../src/harness/tools/catalog.ts', '../../../src/harness/tools/retrieval.ts',
  '../../../src/host/embeddings.ts']
const plan = {
  protocol, questions, node: process.version, encoder: embeddingInfo(),
  files: Object.fromEntries(sources.map(file => [file, fingerprint(readFileSync(new URL(file, import.meta.url), 'utf8'))])),
}
assert.equal(plan.encoder.kind, 'builtin')
function read(path: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size < 400_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}
const json = (file: string) => JSON.parse(read(join(root, file)).toString('utf8'))
const digest = (file: string) => fingerprint(read(join(root, file)).toString('utf8'))
if (freeze) {
  writeNew(join(root, 'plan.json'), { frozen: new Date().toISOString(), plan })
  writeNew(join(root, 'plan.sha256'), digest('plan.json') + '\n')
  console.log(root, digest('plan.json'))
  process.exit(0)
}
const stored = json('plan.json')
assert.equal(read(join(root, 'plan.sha256')).toString().trim(), digest('plan.json'))
assert.deepEqual(stored.plan, plan)
const files: string[] = []
const ops = new Set<string>()
const previous = new Map<number, number>()
const emit = (file: string, data: unknown) => replay ? assert.deepEqual(json(file), data) : writeNew(join(root, file), data)
function decode(bytes: Buffer) {
  const reply: EvalReply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.equal(Object.keys(reply).length, 1)
  if ('answer' in reply) assert.ok(typeof reply.answer === 'string' && reply.answer.trim())
  else assert.ok(Array.isArray(reply.calls) && reply.calls.length && reply.calls.every(c =>
    Object.keys(c).length === 2 && typeof c.name === 'string' && c.args && typeof c.args === 'object' && !Array.isArray(c.args)))
  return reply
}
function canonical(r: EvalResult) {
  return { ...r, trace: r.trace.map(({ operationId, receipt, ...entry }) =>
    ({ ...entry, receipt: receipt === undefined ? 'none' : receipt === operationId ? 'ok' : 'mismatch' })) }
}
async function evaluate(id: string, desk: number) {
  const q = questions.find(item => item.id === id)!
  const task = scenario(q)
  const replies: EvalReply[] = []
  let fault: unknown
  const result = await runEvaluation('multilingual-discovery', task, async ({ turn, messages, tools }, signal) => {
    try {
      assert.equal(turn, replies.length + 1)
      if (turn === 1) {
        assert.deepEqual(messages, [{ role: 'user', content: task.prompt }])
        assert.deepEqual(tools.map(t => t.function.name), ['find_tool'])
      }
      const name = id + '-' + String(turn).padStart(2, '0') + '.json'
      files.push(name)
      const request = join('requests', name), outbox = join('outbox', name), receipt = join('receipts', name)
      const answer = join(root, outbox)
      if (!replay) assert.ok(!existsSync(answer))
      const issued = replay ? json(receipt).issued : new Date().toISOString()
      emit(request, { messages, tools })
      if (!replay) console.log(name)
      const requestHash = digest(request)
      const bytes = replay ? read(answer) : await waitForReply(answer, signal, 200, read, data => data)
      const received = replay ? json(receipt).received : new Date().toISOString()
      assert.ok(Date.parse(issued) >= (previous.get(desk) ?? Date.parse(stored.frozen)))
      assert.ok(Date.parse(received) >= Date.parse(issued))
      previous.set(desk, Date.parse(received))
      assert.equal(requestHash, digest(request))
      emit(receipt, { issued, received, requestHash, replyHash: fingerprint(bytes.toString('utf8')) })
      const reply = decode(bytes)
      replies.push(reply)
      return reply
    } catch (error) { fault = error; throw error }
  }, { deliveryMode: 'discover' })
  const file = join('results', id + '.json')
  if (!replay) writeNew(join(root, file), { result })
  if (fault) throw fault
  const record = json(file)
  const original: EvalResult = record.result

  assert.deepEqual(canonical(original), canonical(result))
  assert.equal(result.turns, replies.length)
  if (result.answer) assert.deepEqual(replies.at(-1), { answer: result.answer })
  const proposed = replies.flatMap(r => 'calls' in r ? r.calls : [])
  assert.deepEqual(original.trace.map(({ name, args }) => ({ name, args })), proposed)
  for (const c of original.trace) {
    assert.ok(c.operationId && !ops.has(c.operationId))
    ops.add(c.operationId)
    if (c.kind === 'catalog' && c.status === 'succeeded') assert.ok(validLookup(c))
    if (c.kind === 'business' && c.status === 'succeeded') assert.equal(c.receipt, c.operationId)
  }
  const catalog = original.trace.filter(c => c.kind === 'catalog')
  return { id, desk, turns: result.turns, searches: catalog.filter(c => 'query' in c.args).length,
    loads: catalog.filter(c => 'ref' in c.args).length, businessCalls: original.trace.length - catalog.length,
    failures: original.trace.filter(c => c.status !== 'succeeded').length, strict: result.score.passed,
    business: result.businessScore?.passed ?? false, reason: result.businessScore?.reason ?? 'unknown', answerHash: fingerprint(result.answer) }
}
const rows = (await Promise.all(protocol.assignment.map(async (pair, i) => {
  const results = []
  for (const item of pair) results.push(await evaluate(item, i + 1))
  return results
}))).flat().sort((a, b) => a.id.localeCompare(b.id))
for (const part of dirs) {
  const names = part === 'results' ? rows.map(r => r.id + '.json') : files.toSorted()
  assert.deepEqual(readdirSync(join(root, part)).sort(), names)
}
const total = (key: 'turns' | 'searches' | 'loads' | 'businessCalls' | 'failures') => rows.reduce((n, r) => n + r[key], 0)
const totals = { turns: total('turns'), searches: total('searches'), loads: total('loads'),
  businessCalls: total('businessCalls'), failures: total('failures'), strict: rows.filter(r => r.strict).length,
  business: rows.filter(r => r.business).length }
emit('summary.json', { rows, totals })
console.log(replay ? 'replay ok' : 'finished', totals)
if (replay && existsSync(join(root, 'review.json'))) {
  const review = json('review.json')
  assert.equal(review.rows.length, rows.length)
  let quality = 0, overall = 0
  for (const [i, row] of rows.entries()) {
    const entry = review.rows[i]
    assert.equal(entry.id, row.id)
    assert.equal(entry.answerHash, row.answerHash)
    assert.ok(typeof entry.quality === 'boolean' && entry.reason.trim())
    assert.equal(entry.overall, entry.quality && row.business)
    quality += Number(entry.quality)
    overall += Number(entry.overall)
  }
  assert.deepEqual(review.totals, { quality, overall })
  console.log('review linkage ok', review.totals)
}

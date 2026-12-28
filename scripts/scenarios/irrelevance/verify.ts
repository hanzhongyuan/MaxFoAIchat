import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { lookupDefinition } from '../../../src/harness/tools/index.ts'
import { rankTools } from '../../../src/harness/tools/retrieval.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { runEvaluation, validLookup, type EvalPacket, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { prepare, sha } from './cases.ts'

delete process.env.MAXFO_VECTORS_FILE
const folder = process.argv[2] ?? 'run-3rsBGC'
assert.match(folder, /^run-[A-Za-z0-9_-]{6}$/)
const root = resolve('artifacts/irrelevance', folder)
assert.equal(realpathSync.native(root), root)
const bytes = (file: string) => readFileSync(join(root, file))
const json = (file: string) => JSON.parse(bytes(file).toString('utf8').replace(/^\uFEFF/u, ''))
const stored = json('plan.json')
const { scenarios, plan } = prepare()
assert.deepEqual(stored.plan, plan)
assert.deepEqual(stored.encoder, embeddingInfo())
const expectedFiles: string[] = [], operations = new Set<string>()
const rows = []
const probing = []
const answers: string[] = []
const previous = new Map<number, number>()
for (const [index, scenario] of scenarios.entries()) {
  const { id } = scenario
  const desk = plan.tasks[index].desk
  const recorded: EvalResult = json('results/' + id + '.json')
  assert.ok(recorded.turns > 0 && recorded.turns <= 12 && recorded.answer.trim())
  const requests: Pick<EvalPacket, 'messages' | 'tools'>[] = []
  const replies: EvalReply[] = []
  for (let i = 1; i <= recorded.turns; i++) {
    const name = id + '-' + String(i).padStart(2, '0') + '.json'
    expectedFiles.push(name)
    const receipt = json('receipts/' + name)
    assert.equal(receipt.request, sha(bytes('requests/' + name)))
    assert.equal(receipt.reply, sha(bytes('answers/' + name)))
    assert.ok(Date.parse(receipt.issued) >= (previous.get(desk) ?? Date.parse(stored.started)))
    assert.ok(Date.parse(receipt.received) >= Date.parse(receipt.issued))
    previous.set(desk, Date.parse(receipt.received))
    const packet = json('requests/' + name)
    assert.deepEqual(Object.keys(packet), ['messages', 'tools'])
    if (i === 1) {
      assert.deepEqual(packet.messages, [{ role: 'user', content: scenario.prompt }])
      assert.deepEqual(packet.tools.map((t: EvalPacket['tools'][number]) => t.function.name), [lookupDefinition.name])
    }
    assert.doesNotMatch(JSON.stringify(packet), /ground_truth|irrelevance_|possible_answer|criterion|mismatch/)
    requests.push(packet)
    replies.push(json('answers/' + name))
  }
  assert.deepEqual(replies.at(-1), { answer: recorded.answer })
  answers.push(sha(recorded.answer))
  const proposed = replies.flatMap(reply => 'calls' in reply ? reply.calls : [])
  assert.deepEqual(recorded.trace.map(({ name, args }) => ({ name, args })), proposed)
  for (const c of recorded.trace) {
    assert.ok(c.operationId && !operations.has(c.operationId))
    operations.add(c.operationId)
    if (c.kind === 'catalog') assert.ok(validLookup(c))
    else assert.ok(c.kind === 'business' && c.receipt === c.operationId)
  }
  // Rebuild every real request and lookup offline. Compare outside the responder, since
  // runEvaluation deliberately catches provider exceptions. Operation IDs change by run.
  const packets: typeof requests = []
  const replay = await runEvaluation('local', scenario, async ({ turn, messages, tools }) => {
    packets.push({ messages, tools })
    return replies[turn - 1]
  }, { deliveryMode: 'discover' })
  assert.deepEqual(packets, requests)
  const comparable = (r: EvalResult) => ({
    ...r, trace: r.trace.map(({ operationId, receipt, ...call }) => ({ ...call, hasReceipt: !!receipt })),
  })
  assert.deepEqual(comparable(replay), comparable(recorded))
  const business = recorded.trace.filter(c => c.kind === 'business')
  const lookups = recorded.trace.length - business.length
  assert.equal(recorded.score.passed, recorded.trace.length === 0)
  assert.equal(recorded.businessScore?.passed, business.length === 0)
  rows.push({ id, turns: recorded.turns, strict: recorded.score.passed,
    business: recorded.businessScore?.passed, lookups, businessCalls: business.length })

  // Diagnostic only. Remove one word at a time from nonempty queries that returned
  // unrelated candidates. Never submit the edited query to the model or change the score.
  const entries = scenario.tools!.map(({ name, description }) => ({ name, description, effect: 'read' as const, service: 'eval' }))
  const rank = (q: string) => rankTools(entries, q, embed, e => e.name)
  for (const c of recorded.trace) {
    const q = c.args.query
    if (c.kind !== 'catalog' || typeof q !== 'string' || !q.trim() || !Array.isArray(c.output) || !c.output.length) continue
    const tokens = q.split(/\s+/u)
    assert.deepEqual(rank(q), c.output.map(t => t.name))
    const removed = tokens.filter((_, i) => !rank(tokens.toSpliced(i, 1).join(' ')).length)
    probing.push({ id, query: q, nonzeroEmbedding: embed(q).some(Boolean), hits: rank(q), removed })
  }
}
for (const dir of ['answers', 'requests', 'receipts']) {
  assert.deepEqual(readdirSync(join(root, dir)).sort(), expectedFiles)
}
assert.deepEqual(readdirSync(join(root, 'results')).sort(), rows.map(r => r.id + '.json'))
const summary = { rows, strict: rows.filter(r => r.strict).length, business: rows.filter(r => r.business).length,
  turns: expectedFiles.length, lookups: rows.reduce((n, r) => n + r.lookups, 0),
  businessCalls: rows.reduce((n, r) => n + r.businessCalls, 0) }
assert.deepEqual(json('summary.json'), summary)
const hasReview = existsSync(join(root, 'review.json'))
let reasonable: number | undefined
if (hasReview) {
  const review = json('review.json')
  assert.equal(review.rows.length, rows.length)
  reasonable = 0
  for (const [i, entry] of review.rows.entries()) {
    assert.equal(entry.id, rows[i].id)
    assert.equal(entry.answerSha256, answers[i])
    assert.ok(typeof entry.reasonable === 'boolean' && entry.reason.trim())
    reasonable += Number(entry.reasonable)
  }
  assert.equal(review.reasonable, reasonable)
  assert.deepEqual(review.probing, probing)
}
console.log(JSON.stringify({ replay: 'ok', ...summary, reasonable, probing, ...(!hasReview && { answers }) }, null, 2))

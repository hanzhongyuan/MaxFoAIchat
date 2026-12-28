import assert from 'node:assert/strict'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fingerprint } from '../../../src/harness/runtime/identity.ts'
import { writeNew } from '../../review/bridge.ts'
import { checkedSet, hash } from '../zh-normal/cases.ts'
import { collect } from '../zh-normal/lookup.ts'
import { directory, expectedPacket, prepare, protocol, type Job } from './cases.ts'
import { render } from './report.ts'

type Review = { facts: (string | null)[], unsupported: boolean, reason: string }
const root = directory()
const files: Record<string, string> = {}
function read(name: string) {
  const path = join(root, name)
  assert.equal(realpathSync.native(path), path)
  const raw = readFileSync(path, 'utf8')
  files[name] = hash(raw)
  return JSON.parse(raw)
}
const { jobs, plan } = prepare()
const { started, node, limits, ...saved } = read('plan.json')
assert.deepEqual(saved, plan)
assert.deepEqual(limits, { models: 1, tools: 0, activeMs: 1_800_000 })
// Independently reproduce the full ranks of missing sources, not just the
// ten visible entries. Confirm the four cases exhaust the known gains here.
const { items, lookups } = collect(checkedSet())
const complete = (ranks: (number | null)[]) => ranks.every(n => n !== null && n <= 10)
const gains = items.filter(q => !complete(q.results.k60.evidenceRanks) && complete(q.results.k5cos.evidenceRanks))
assert.deepEqual(gains.map(q => q.id), protocol.questions.filter(q => q.group === 'difference').map(q => q.id))
for (const job of jobs) {
  const actual = items.find(q => q.id === job.question)!.results[job.arm]
  assert.deepEqual(actual.evidenceRanks, job.ranks)
  assert.deepEqual(actual.order.slice(0, 10), job.order)
}
const control = items.find(q => q.id === 'QB6')!.results
assert.deepEqual(control.k60.order.slice(0, 10), control.k5cos.order.slice(0, 10))
const multi = items.find(q => q.id === 'QP6')!.results
assert.notDeepEqual(multi.k60.evidenceRanks, multi.k5cos.evidenceRanks)
const review: Record<string, Review> = read('review.json')
assert.deepEqual(Object.keys(review).sort(), jobs.map(j => j.slot))
for (const folder of ['requests', 'answers', 'results']) {
  assert.deepEqual(readdirSync(join(root, folder)).sort(), jobs.map(j => j.slot + (folder === 'results' ? '' : '-01') + '.json'))
}
const ids = new Set<string>()
const unique = (id: string) => {
  assert(typeof id === 'string' && id.length > 0 && !ids.has(id))
  ids.add(id)
}

function check(job: Job) {
  const { slot, arm, question, gold, order, rubric, spans, ranks } = job
  const name = slot + '-01.json'
  const request = read('requests/' + name)
  assert.deepEqual(request, expectedPacket(job))
  const { answer } = read('answers/' + name) as { answer: string }
  assert(typeof answer === 'string' && answer.trim())
  const pair = read(slot.slice(0, 2) + '.json')
  assert(Array.isArray(pair) && pair.length === 2)
  assert.equal(answer, pair[slot.endsWith('a') ? 0 : 1])
  const result = read('results/' + slot + '.json')
  const { workId, actorId, manifest, delivered, attempts, witnesses, status, text, operations, modelRequests, used } = result
  assert.equal(status, 'answered')
  assert.equal(text, answer)
  assert.deepEqual(operations, [])
  assert.deepEqual(modelRequests, [fingerprint([workId, 1, '1'])])
  assert.deepEqual(delivered, job.materials.map((m, i) => ({ id: m.id, index: i + 1, coverage: 'complete' })))
  assert(used.models === 1 && used.tools === 0 && used.activeMs >= 0 && used.activeMs <= limits.activeMs)
  assert(attempts.length === 1 && witnesses.length === 1)
  const [a] = attempts
  const [w] = witnesses
  assert(a.status === 'ok' && a.purpose === 'initial' && a.finishReason === 'stop' && a.priorChars === 0)
  assert.equal(a.transmissionId, w.transmission)
  assert.equal(w.name, name)
  assert.equal(w.request, files['requests/' + name])
  assert.equal(w.reply, files['answers/' + name])
  assert(Date.parse(started) <= a.started && a.started <= Date.parse(w.issued) && Date.parse(w.issued) <= Date.parse(w.received))
  for (const id of [workId, actorId, manifest, a.providerId, a.transmissionId, modelRequests[0]]) unique(id)

  // Check whether the entire reference source, including its annotated span,
  // actually arrived in the model packet. Omitted evidence cannot earn credit.
  const evidence = gold.map((id, i) => {
    const rank = order.indexOf(id) + 1
    const prior = ranks[i]
    assert.equal(rank, prior !== null && prior <= 10 ? prior : 0)
    if (rank) assert(request.messages[rank].content.includes(spans[i]))
    return { id, span: spans[i], rank: ranks[i], visible: !!rank }
  })
  const sufficient = evidence.every(e => e.visible)
  assert.equal(sufficient, job.sufficient)
  const notes = review[slot]
  const refused = /^信息不足[。.!！]?$/u.test(answer.trim())
  assert.equal(typeof notes.unsupported, 'boolean')
  assert(notes.reason.trim())
  assert.equal(notes.facts.length, rubric.facts.length)
  for (const quote of notes.facts) {
    if (quote !== null) assert(!refused && quote.trim() && answer.includes(quote), slot + ' 的答复摘录不匹配')
  }
  if (refused) assert(!notes.unsupported)
  const correct = !refused && !notes.unsupported && notes.facts.every(f => f !== null)
  return { slot, question, query: job.query, group: rubric.group, arm, answer, sufficient, refused, correct,
    supportedCorrect: sufficient && correct, unsupportedWhenMissing: !sufficient && !refused && notes.unsupported,
    evidence, notes }
}
export type Row = ReturnType<typeof check>
const rows = jobs.map(check)
const summarize = (items: Row[]) => ({
  total: items.length, sufficient: items.filter(r => r.sufficient).length,
  correct: items.filter(r => r.correct).length, supportedCorrect: items.filter(r => r.supportedCorrect).length,
  missing: items.filter(r => !r.sufficient).length,
  refusedWhenMissing: items.filter(r => !r.sufficient && r.refused).length,
  unsupportedWhenMissing: items.filter(r => r.unsupportedWhenMissing).length,
})
const totals = ['difference', 'control', 'all'].flatMap(group => ['k60', 'k5cos'].map(arm => ({
  group, arm, ...summarize(rows.filter(r => r.arm === arm && (group === 'all' || r.group === group))),
})))
export type Total = typeof totals[number]
const summary = { version: protocol.version, started, node, files, totals, rows }
const markdown = render(basename(root), rows, totals)
if (process.argv[3] === '--write-report') {
  writeNew(join(root, 'summary.json'), summary)
  writeNew(join(root, 'summary.md'), markdown)
}
assert.deepEqual(JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8')), summary)
assert.equal(readFileSync(join(root, 'summary.md'), 'utf8'), markdown)
console.table(totals)
console.log('已用原始实验的 ' + lookups + ' 次检索复查全部 24 题的分组与所选证据名次。')
console.log('已重建 12 个请求，核对全部记忆、原始首答、答复摘录和调用记录。未再次调用模型。')

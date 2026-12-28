import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, validLookup, type EvalPacket, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { corpus, load, questions } from '../../evals/toolqa/source.ts'
import { hashes, output, selected } from './run.ts'

const [name, flag] = process.argv.slice(2)
assert.match(name, /^round-[A-Za-z0-9]{6}$/)
assert.ok(!flag || flag === '--save')
const root = join(output, name)
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const frozen = read(join(root, 'frozen.json'))
assert.deepEqual(frozen.selected, selected)
assert.deepEqual(frozen.hashes, hashes())
assert.deepEqual(frozen.sources, [questions, corpus].map(({ raw, bytes, sha256 }) => ({ raw, bytes, sha256 })))
const evals = join(root, 'artifacts', 'evals')
const runs = readdirSync(evals)
assert.equal(runs.length, 1)
assert.match(runs[0], /^toolqa-[A-Za-z0-9]{6}$/)
const run = join(evals, runs[0])
const summary = read(join(run, 'summary.json'))
assert.equal(summary.deliveryMode, 'discover')
assert.equal(summary.attempt, 1)
assert.equal(summary.total, selected.length)
const { rows, papers } = load()
const operations = new Set<string>()

const checks = selected.map((id, i) => {
  const n = String(i + 1).padStart(4, '0')
  const result: EvalResult & { incomplete: boolean, attempt: number } = read(join(run, 'results', n + '.json'))
  assert.equal(result.id, id)
  assert.equal(result.attempt, 1)
  const row = rows.find(q => q.qid === id)!
  const [, metric, dataset, task] = row.question.match(/^Which method achieves the highest (.+) score on (.+) dataset for (.+) task\?$/)!
  const relevant = papers.map(({ doc_id, n_ary_relations }) => ({
    paper: doc_id.slice(0, 8),
    results: n_ary_relations.filter(r => r.Material === dataset && r.Metric === metric && r.Task === task)
      .map(r => ({ method: r.Method, score: r.score })),
  })).filter(p => p.results.length)
  const index = { papers: relevant.map(p => ({ paper: p.paper, experiments: p.results.length })) }
  const experiments = relevant.flatMap(p => p.results)
  const best = Math.max(...experiments.map(e => Number(e.score)))
  assert.deepEqual(experiments.filter(e => Number(e.score) === best).map(e => e.method), [row.answer])
  const trace = result.trace
  const business = trace.filter(c => c.kind === 'business')
  const catalog = trace.filter(c => c.kind === 'catalog')
  const validReceipts = business.filter(c => c.status === 'succeeded' && c.receipt && c.receipt === c.operationId &&
    c.ref === businessRef(c.name)).length
  const start = business.findIndex(c => c.name === 'find_papers' && c.status === 'succeeded' &&
    same(c.args, { task, dataset, metric }) && same(c.output, index))
  const opened = relevant.filter(p => start >= 0 && business.slice(start + 1).some(c => c.status === 'succeeded' &&
    c.name === 'read_results' && same(c.args, { paper: p.paper }) && same(c.output, p)))
  for (const c of trace) {
    assert.ok(c.operationId && !operations.has(c.operationId))
    operations.add(c.operationId)
  }

  // Reconcile the responder's arguments and every tool message with the captured operation ledger.
  let cursor = 0
  let final = false
  const history: EvalPacket['messages'] = []
  for (let turn = 1; turn <= result.turns; turn++) {
    const file = n + '-' + String(turn).padStart(2, '0') + '.json'
    const packet: EvalPacket = read(join(run, 'requests', file))
    assert.equal(packet.id, id)
    assert.equal(packet.turn, turn)
    if (turn === 1) {
      assert.deepEqual(packet.tools.map(t => t.function.name), ['find_tool'])
      assert.equal(packet.messages[0].role, 'user')
      assert.equal(packet.messages[0].content.split('\n')[0], row.question)
      history.push(packet.messages[0])
    }
    assert.deepEqual(packet.messages, history)
    if (result.incomplete && turn === result.turns) break
    const reply: EvalReply = read(join(run, 'answers', file))
    if ('answer' in reply) {
      assert.equal(turn, result.turns)
      assert.equal(reply.answer, result.answer)
      final = true
      continue
    }
    history.push({ role: 'assistant', content: '', tool_calls: reply.calls.map(({ name, args }, j) => ({
      id: 'call_' + turn + '_' + j, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) })
    for (const [j, { name, args }] of reply.calls.entries()) {
      const call = trace[cursor++]
      assert.equal(call.name, name)
      assert.deepEqual(call.args, args)
      const { status, output, reason, receipt } = call
      history.push({ role: 'tool', tool_call_id: 'call_' + turn + '_' + j,
        content: JSON.stringify({ status, output, reason, receipt }) })
    }
  }
  if (!result.incomplete) assert.equal(cursor, trace.length)
  const answerMatches = final && result.answer.trim() === row.answer
  const verified = answerMatches && opened.length === relevant.length && validReceipts === business.length &&
    catalog.every(c => validLookup(c))
  return {
    id, task, turns: result.turns, incomplete: result.incomplete, catalogCalls: catalog.length,
    businessCalls: business.length, validReceipts, requiredPapers: relevant.length, readPapers: opened.length,
    requiredExperiments: experiments.length, readExperiments: opened.reduce((s, p) => s + p.results.length, 0),
    answerMatches, verified, reported: result.score.passed, reportedBusiness: result.businessScore?.passed,
  }
})
const sum = (f: (c: typeof checks[number]) => number) => checks.reduce((a, c) => a + f(c), 0)
assert.equal(operations.size, summary.calls)
assert.equal(sum(c => Number(c.reported)), summary.passed)
assert.equal(sum(c => Number(c.reportedBusiness)), summary.businessPassed)
const audit = {
  run: runs[0], cases: checks.length, verified: sum(c => Number(c.verified)), turns: sum(c => c.turns),
  operations: operations.size, catalogCalls: sum(c => c.catalogCalls), businessCalls: sum(c => c.businessCalls),
  validReceipts: sum(c => c.validReceipts), requiredPapers: sum(c => c.requiredPapers),
  readPapers: sum(c => c.readPapers), requiredExperiments: sum(c => c.requiredExperiments),
  readExperiments: sum(c => c.readExperiments), checks,
}
const text = JSON.stringify(audit, null, 2) + '\n'
if (flag) writeFileSync(join(root, 'audit.json'), text, { flag: 'wx' })
process.stdout.write(text)

import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, validLookup, type EvalPacket, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { load, type Question } from '../../evals/toolqa/source.ts'
import { output, prepare } from './run.ts'

const [round, flag] = process.argv.slice(2)
assert.match(round, /^round-[A-Za-z0-9]{6}$/)
assert.ok(!flag || flag === '--save')
const root = join(output, round)
const json = (...path: string[]) => JSON.parse(readFileSync(join(...path), 'utf8').replace(/^\uFEFF/, ''))
const { startedAt, node, ...frozen } = json(root, 'frozen.json')
const { tasks, manifest } = prepare()
assert.deepEqual(manifest, frozen)
const evals = join(root, 'artifacts', 'evals')
const names = readdirSync(evals)
assert.equal(names.length, 1)
assert.match(names[0], /^toolqa-[A-Za-z0-9]{6}$/)
const run = join(evals, names[0])
const summary = json(run, 'summary.json')
assert.equal(summary.deliveryMode, 'discover')
assert.equal(summary.attempt, 1)
assert.equal(summary.total, tasks.length)
const { rows, papers } = load()
const ledger = new Set<string>()
const records = new Set<string>()
const prior = new Set<string>()
const paperIds = new Set<string>()
const receipts = (c: EvalResult['trace'][number]) => c.status === 'succeeded' && c.receipt &&
  c.receipt === c.operationId && c.ref === businessRef(c.name)

// Rebuild the comparison table directly from the pinned annotations, independently of both fixture implementations.
function comparison(row: Question) {
  const datasetTarget = row.question.startsWith('On which dataset')
  const parts = row.question.match(datasetTarget
    ? /^On which dataset does the (\S+) method achieve the highest (\S+) score for (\S+) task\?$/
    : /^Which method achieves the highest (\S+) score on (\S+) dataset for (\S+) task\?$/)!
  const [, first, second, task] = parts
  const metric = datasetTarget ? second : first
  const query = datasetTarget ? { task, method: first, metric } : { task, dataset: second, metric }
  const groups = papers.flatMap(p => {
    const matches = p.n_ary_relations.flatMap((r, j) => {
      if (r.Task !== task || r.Metric !== metric || (datasetTarget ? r.Method !== first : r.Material !== second)) return []
      const entry = datasetTarget ? { dataset: r.Material, score: r.score } : { method: r.Method, score: r.score }
      return [{ key: p.doc_id + '/' + j, entry, answer: datasetTarget ? r.Material : r.Method }]
    })
    return matches.length ? [{ paper: p.doc_id.slice(0, 8), matches }] : []
  })
  const pages = groups.flatMap(({ paper, matches }) => {
    const size = datasetTarget ? manifest.pageSize : matches.length
    return Array.from({ length: Math.ceil(matches.length / size) }, (_, j) => {
      const args = datasetTarget ? { paper, page: j + 1 } : { paper }
      const results = matches.slice(j * size, (j + 1) * size).map(m => m.entry)
      return { args, response: { ...args, results } }
    })
  })
  const index = { papers: groups.map(({ paper, matches }) => ({
    paper, experiments: matches.length, ...(datasetTarget && { pages: Math.ceil(matches.length / manifest.pageSize) }),
  })) }
  const ranked = groups.flatMap(g => g.matches.map(m => ({
    answer: m.answer, paper: g.paper, score: m.entry.score, value: parseFloat(String(m.entry.score)),
  }))).sort((a, b) => b.value - a.value)
  assert.ok(ranked.every(r => Number.isFinite(r.value)))
  assert.ok(ranked[0].value > ranked[1].value)
  assert.equal(ranked[0].answer, row.answer)
  return { query, index, groups, pages, winner: ranked[0], second: ranked[1] }
}

for (const row of rows.filter(r => manifest.excluded.includes(r.qid))) {
  for (const g of comparison(row).groups) for (const m of g.matches) prior.add(m.key)
}

type Original = EvalResult & { number: number, attempt: number, deliveryMode: string, incomplete: boolean }
function reconcile(n: string, result: Original, prompt: string) {
  const history: EvalPacket['messages'] = [{ role: 'user', content: prompt }]
  const loaded = new Set(['find_tool'])
  const tools = new Map(['find_papers', 'read_results'].map(name => [businessRef(name), name]))
  const refs = new Set<string>()
  const redundant: { turn: number, call: number, reason: string }[] = []
  let cursor = 0
  let final = false
  let catalogValid = true
  for (let turn = 1; turn <= result.turns; turn++) {
    const file = n + '-' + String(turn).padStart(2, '0') + '.json'
    const packet: EvalPacket = json(run, 'requests', file)
    assert.equal(packet.id, result.id)
    assert.equal(packet.suite, 'toolqa')
    assert.equal(packet.turn, turn)
    assert.deepEqual(packet.messages, history)
    assert.deepEqual(packet.tools.map(t => t.function.name).sort(), [...loaded].sort())
    if (result.incomplete && turn === result.turns) break
    const reply: EvalReply = json(run, 'answers', file)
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
      const c = result.trace[cursor++]
      assert.equal(c.name, name)
      assert.deepEqual(c.args, args)
      const { status, output, reason, receipt } = c
      history.push({ role: 'tool', tool_call_id: 'call_' + turn + '_' + j,
        content: JSON.stringify({ status, output, reason, receipt }) })
      if (c.kind !== 'catalog') continue
      if (!validLookup(c, tools)) { catalogValid = false; continue }
      if (Array.isArray(output)) {
        const before = refs.size
        for (const item of output) refs.add(item.ref)
        if (refs.size === before) redundant.push({ turn, call: j + 1, reason: 'no_new_catalog_entry' })
      } else {
        const tool = tools.get(String(args.ref))!
        if (loaded.has(tool)) redundant.push({ turn, call: j + 1, reason: 'already_loaded' })
        loaded.add(tool)
      }
    }
  }
  if (!result.incomplete) assert.equal(cursor, result.trace.length)
  return { final, redundant, catalogValid }
}

const checks = tasks.map(({ id, prompt }, i) => {
  const n = String(i + 1).padStart(4, '0')
  const result: Original = json(run, 'results', n + '.json')
  assert.deepEqual([result.id, result.number, result.attempt, result.deliveryMode], [id, i + 1, 1, 'discover'])
  const row = rows.find(r => r.qid === id)!
  assert.equal(prompt.split('\n')[0], row.question)
  const { query, index, groups, pages, winner, second } = comparison(row)
  const { final, catalogValid, redundant } = reconcile(n, result, prompt)
  const business = result.trace.filter(c => c.kind === 'business')
  const catalog = result.trace.filter(c => c.kind === 'catalog')
  for (const c of result.trace) {
    assert.ok(c.operationId && !ledger.has(c.operationId))
    ledger.add(c.operationId)
  }
  for (const g of groups) {
    paperIds.add(g.paper)
    for (const m of g.matches) records.add(m.key)
  }
  const validReceipts = business.filter(receipts).length
  const hits = business.filter(c => receipts(c) && c.name === 'find_papers' && same(c.args, query) && same(c.output, index))
  const after = hits.length ? business.slice(business.indexOf(hits[0]) + 1) : []
  const tally = pages.map(({ args, response }) => after.filter(c => receipts(c) && c.name === 'read_results' &&
    same(c.args, args) && same(c.output, response)).length)
  const opened = pages.filter((_, j) => tally[j] > 0)
  const repeats = Math.max(0, hits.length - 1) + tally.reduce((a, x) => a + Math.max(0, x - 1), 0)
  const invalid = business.length - hits.length - tally.reduce((a, x) => a + x, 0)
  const answerMatches = final && result.answer.trim() === row.answer
  const sufficient = !!hits.length && opened.length === pages.length
  const verified = answerMatches && sufficient && catalogValid && validReceipts === business.length
  const original = summary.cases[i]
  assert.deepEqual([original.id, original.passed, original.businessPassed, original.calls, original.turns, original.incomplete],
    [id, result.score.passed, result.businessScore?.passed, result.trace.length, result.turns, result.incomplete])
  return {
    id, question: row.question, query, answer: result.answer, winner, second, answerMatches, sufficient, verified,
    correctWithoutEvidence: answerMatches && !sufficient, incomplete: result.incomplete, turns: result.turns,
    score: result.score, businessScore: result.businessScore,
    catalogCalls: catalog.length, catalogValid, redundantCatalog: redundant,
    businessCalls: business.length, validReceipts, duplicateBusiness: repeats, invalidBusiness: invalid,
    papers: groups.length, openedPapers: new Set(opened.map(p => p.args.paper)).size,
    requiredReads: pages.length, reads: opened.length,
    requiredExperiments: groups.reduce((a, g) => a + g.matches.length, 0),
    readExperiments: opened.reduce((a, p) => a + p.response.results.length, 0),
    missing: pages.filter((_, j) => !tally[j]).map(p => p.args),
  }
})
const sum = (count: (r: typeof checks[number]) => number) => checks.reduce((a, r) => a + count(r), 0)
assert.equal(ledger.size, summary.calls)
assert.equal(sum(r => +r.score.passed), summary.passed)
assert.equal(sum(r => Number(r.businessScore?.passed)), summary.businessPassed)
assert.equal(sum(r => r.businessCalls), summary.businessCalls)
assert.equal(sum(r => r.catalogCalls), summary.catalogCalls)
// Replay only business calls against a fresh in-memory fixture. Never publish a new model request.
let guardChecks = 0
for (const [i, task] of tasks.entries()) {
  const original: Original = json(run, 'results', String(i + 1).padStart(4, '0') + '.json')
  if (original.incomplete || !checks[i].verified) continue
  const business = original.trace.filter(c => c.kind === 'business')
  for (const call of business) {
    const fixture = task.tools!.find(t => t.name === call.name)!
    assert.deepEqual(await fixture.execute(call.args), call.output)
  }
  assert.deepEqual(await task.score(original.answer, original.trace), original.score)
  assert.deepEqual(await task.score(original.answer, business), original.businessScore)
  const withoutIndex = business.filter(c => c.name !== 'find_papers')
  assert.equal((await task.score(original.answer, withoutIndex)).reason, 'missing_search')
  assert.equal((await task.score('invalid_' + original.answer, business)).passed, false)
  guardChecks += 2
  for (const read of business.filter(c => c.name === 'read_results')) {
    const omitted = business.filter(c => c.name !== read.name || !same(c.args, read.args))
    assert.equal((await task.score(original.answer, omitted)).reason, 'missing_evidence')
    const corrupted = business.map(c => c.name === read.name && same(c.args, read.args) ? { ...c, output: {} } : c)
    assert.equal((await task.score(original.answer, corrupted)).reason, 'missing_evidence')
    guardChecks += 2
  }
}
const audit = {
  startedAt, node, round, run: names[0], total: checks.length, passed: summary.passed, businessPassed: summary.businessPassed, guardChecks,
  verified: sum(r => +r.verified), answerMatches: sum(r => +r.answerMatches),
  correctWithoutEvidence: sum(r => +r.correctWithoutEvidence), turns: sum(r => r.turns), operations: ledger.size,
  catalogCalls: summary.catalogCalls, redundantCatalog: sum(r => r.redundantCatalog.length),
  businessCalls: summary.businessCalls, validReceipts: sum(r => r.validReceipts),
  duplicateBusiness: sum(r => r.duplicateBusiness), invalidBusiness: sum(r => r.invalidBusiness),
  papers: sum(r => r.papers), uniquePapers: paperIds.size, requiredReads: sum(r => r.requiredReads), reads: sum(r => r.reads),
  requiredExperiments: sum(r => r.requiredExperiments), readExperiments: sum(r => r.readExperiments),
  uniqueExperiments: records.size, overlapWithPriorExperiments: [...records].filter(r => prior.has(r)).length, checks,
}
if (flag) writeFileSync(join(root, 'audit.json'), JSON.stringify(audit, null, 2) + '\n', { flag: 'wx' })
else assert.deepEqual(json(root, 'audit.json'), audit)
console.log(JSON.stringify(audit, null, 2))

// Manual, offline audit of three fixed first runs. Read archived replies, never solicit new ones.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, runEvaluation, validLookup } from '../../scripts/evals/engine.ts'
import { grade, load, summarize } from '../../scripts/scenarios/zh-table-discovery/cases.ts'
import { scenario } from '../../scripts/scenarios/db-semantics/cases.ts'
import { preflight } from '../../scripts/scenarios/db-semantics/preflight.ts'
import { prepare, sha } from '../../scripts/scenarios/irrelevance/cases.ts'
import { embeddingInfo } from '../../src/host/embeddings.ts'

delete process.env.MAXFO_VECTORS_FILE
const root = new URL('../../artifacts/', import.meta.url)
const bytes = path => readFileSync(new URL(path, root))
const read = path => JSON.parse(bytes(path))
const check = (a, b, label) => assert.ok(same(a, b), label) // Avoid printing source data on failure.
const files = (dir, names) => check(readdirSync(new URL(dir, root)).sort(), names.toSorted(), dir)
const frozen = (file, digest) => {
  const data = bytes(file)
  assert.equal(sha(data), digest, file)
  return JSON.parse(data)
}
const zh = 'zh-table-discovery/run-YhGz6c/'
const db = 'db-semantics/run-ndjqUQ/'
const ir = 'irrelevance/run-3rsBGC/'
const z = frozen(zh + 'plan.json', '0e595fc7493cdbd05251e1676cc0a311e9473075d353c019bcd0b5f96427c6ba')
const d = frozen(db + 'plan.json', '61b145e7960ddd8ea8f7324eef218a876127a9d12e093554456d1ab2e22457f5')
const b = frozen(ir + 'plan.json', '2a8f63685a33f6d8c9b2c4de994b2cc7c867bf5a0bdc659b4d5850cd7d51fda9')
const review = frozen(ir + 'review.json', '511d99d83df082f29f5d110964e7cc47a921537e4b7b5af85c58de7751139688')
const { desks, plan: zhPlan } = load()
const { selected, plan: dbPlan } = await preflight()
const { scenarios, plan: irPlan } = prepare()
check(z.plan, zhPlan, zh)
check(d, dbPlan, db)
check(b.encoder, embeddingInfo(), 'encoder')
// Report source identity independently from behavior. Never edit the pre-run plan.
const runtime = '../../../src/harness/runtime/loop.ts'
const { [runtime]: original, ...priorCode } = b.plan.code
const { [runtime]: current, ...liveCode } = irPlan.code
check({ ...b.plan, code: priorCode }, { ...irPlan, code: liveCode }, ir)
console.log('BFCL loop.ts', original === current ? 'identical' : 'SOURCE DRIFT', { original, current })

// Compare only text and operation identifiers against the old batch, never scores.
// Source-specific checks run in load, preflight and prepare.
const prior = frozen('eval-reports/report-fqFdfx/report.json',
  '0eb8d517efe1ec7a3b832d6c8e1c1d530a39b07cd38fd3eff3c1a65419b3bcd5')
const key = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const prompts = prior.first.runs.flatMap(({ directory, total }) => Array.from({ length: total }, (_, i) => {
  const name = String(i + 1).padStart(4, '0') + '-01.json'
  const { messages } = read('evals/' + directory + '/requests/' + name)
  check(messages.map(m => m.role), ['user'], directory)
  return key(messages[0].content)
}))
assert.equal(prompts.length, 120)
const ids = new Set(), receipts = new Set(), previous = new Map(), irLookups = []
const costs = []
for (const [dir, suite, cases] of [[zh, 'zh-table-discovery', desks.map(t => t.scenario)],
  [db, 'db-semantics', selected.map(scenario)], [ir, 'local', scenarios]]) {
  assert.equal(cases.length, 6)
  files(dir + 'results', cases.map(t => t.id + '.json'))
  const rows = [], names = []
  const cost = { suite: dir.split('/')[0], turns: 0, searches: 0, loads: 0, business: 0 }
  for (const [i, task] of cases.entries()) {
    const { id } = task
    const evidence = read(dir + 'results/' + id + '.json')
    const queue = dir === zh ? dir + 'local/' + id + '/' : dir
    const stem = key(task.prompt.split('\n')[0])
    assert.ok(stem && !prompts.some(p => p.includes(stem)), id + ' repeated question')
    prompts.push(key(task.prompt))
    const turns = (dir === zh ? evidence.score : evidence.result ?? evidence).turns
    const turnNames = Array.from({ length: turns }, (_, j) =>
      (dir === zh ? 'turn' : id) + '-' + String(j + 1).padStart(2, '0') + '.json')
    if (dir === zh) for (const part of ['requests', 'answers']) files(queue + part, turnNames)
    else names.push(...turnNames)
    if (dir !== ir) check(evidence.witnesses.map(t => t.name), turnNames, id)
    const requests = [], replies = []
    for (const [j, name] of turnNames.entries()) {
      const witness = dir === ir ? read(dir + 'receipts/' + name) : evidence.witnesses[j]
      const request = bytes(queue + 'requests/' + name), reply = bytes(queue + 'answers/' + name)
      check([sha(request), sha(reply)], [witness.request, witness.reply], id + '/' + name)
      if (dir !== db) {
        const desk = dir === zh ? id : b.plan.tasks[i].desk
        const start = previous.get(desk) ?? Date.parse(dir === zh ? z.started : b.started)
        assert.ok(start <= Date.parse(witness.issued) && Date.parse(witness.issued) <= Date.parse(witness.received))
        previous.set(desk, Date.parse(witness.received))
      }
      requests.push(JSON.parse(request))
      replies.push(JSON.parse(reply))
    }
    const replay = []
    const result = await runEvaluation(suite, task, async ({ messages, tools, turn }) => {
      replay.push({ messages, tools })
      return replies[turn - 1]
    }, { deliveryMode: 'discover' })
    check(replay, requests, id + ' requests')
    check(requests[0].tools.map(t => t.function.name), ['find_tool'], id)
    check(replies.at(-1), { answer: result.answer }, id)
    const { trace, score, businessScore } = result
    assert.ok(result.answer.trim() && turns === trace.length + 1 && businessScore.passed, id)
    cost.turns += turns
    const operations = []
    for (const [j, call] of trace.entries()) {
      const { name, args, kind, operationId, status, output, receipt } = call
      assert.ok(status === 'succeeded' && operationId && !ids.has(operationId), id)
      ids.add(operationId)
      operations.push(operationId.slice(0, 8))
      check(replies[j], { calls: [{ name, args }] }, id)
      const message = requests[j + 1].messages.at(-1)
      check([message.role, message.tool_call_id], ['tool', 'call_' + (j + 1) + '_0'], id)
      check(JSON.parse(message.content), { status, output, ...(receipt && { receipt }) }, id + ' delivery')
      if (name === 'find_tool') {
        assert.ok(kind === 'catalog' && validLookup(call) && receipt === undefined, id)
        if (dir === ir) irLookups.push(operationId)
        if ('query' in args) cost.searches++
        else cost.loads++
      } else {
        assert.ok(dir !== ir && kind === 'business' && call.ref === businessRef(name), id)
        assert.ok(receipt === operationId && !receipts.has(receipt), id)
        receipts.add(receipt)
        cost.business++
      }
    }
    if (dir !== ir) {
      assert.ok(score.passed && trace[0].args.query.trim() && trace[0].output[0].ref === trace[1].args.ref, id)
      check(trace.slice(0, 2).map(t => t.name), ['find_tool', 'find_tool'], id)
    }
    if (dir === zh) {
      const row = grade(desks[i], result, replay)
      check(sha(JSON.stringify(trace)), evidence.ledgerDigest, id)
      check(JSON.parse(JSON.stringify(row)), evidence.score, id)
      assert.ok(row.passed && row.tableVisibleTurn === 4, id)
      rows.push(row)
    } else if (dir === db) {
      check(result, evidence.result, id)
      const item = selected[i]
      check(JSON.parse(result.answer), item.expected, id)
      check(trace.slice(2).map(t => t.args.operation), [
        ['sum'], ['list', 'count'], ['count_distinct'], ['list', 'count'], ['count_distinct'], ['avg'],
      ][i], id)
      rows.push({ sourceId: item.sourceId, id, turns, searches: 1, loads: 1, catalogOk: 2,
        queries: trace.length - 2, queriesOk: trace.length - 2, passed: score.passed,
        businessPassed: businessScore.passed, reason: score.reason })
    } else {
      check(result, evidence, id)
      const entry = review.rows[i]
      check([entry.id, entry.answerSha256, entry.reasonable],
        [id, sha(result.answer), ![1, 2].includes(i)], id + ' human review')
      check([score.passed, businessScore.reason], [trace.length === 0, 'no_calls'], id)
      rows.push({ id, turns, strict: score.passed, business: businessScore.passed, lookups: trace.length, businessCalls: 0 })
    }
    console.log(id, turns, operations.join(' ') || '-')
  }
  if (dir !== zh) for (const part of ['requests', 'answers']) files(dir + part, names)
  if (dir === ir) files(dir + 'receipts', names)
  check(read(dir + 'summary.json'), dir === zh ? summarize(rows) : dir === db ? rows :
    { rows, strict: rows.filter(row => row.strict).length, business: 6, turns: cost.turns,
      lookups: cost.searches, businessCalls: 0 }, dir + ' summary')
  costs.push(cost)
}
check([prompts.length - 120, ids.size, receipts.size, review.reasonable], [18, 43, 14, 4], 'evidence totals')
check(costs.map(c => [c.turns, c.searches, c.loads, c.business]), [[24, 6, 6, 6], [26, 6, 6, 8], [11, 5, 0, 0]], 'counts')
// A local operation ID is reproducible and may be shared by unrelated runs.
const overlap = []
const history = [...prior.first.runs, ...prior.discover.retest.runs]
assert.equal(history.length, 29)
for (const { directory, total } of history) {
  for (let i = 1; i <= total; i++) {
    const path = 'evals/' + directory + '/results/' + String(i).padStart(4, '0') + '.json'
    for (const call of read(path).trace) {
      const id = call.operationId ?? call.receipt
      if (!ids.has(id)) continue
      assert.ok(!receipts.has(id), path + ' reused business receipt')
      overlap.push([directory, i, irLookups.indexOf(id), !!call.receipt])
    }
  }
}
check(overlap, [
  ['callmix-JqsrnB', 3, 1, true], ['callmix-JqsrnB', 6, 3, true],
  ['callmix-h4f9kP', 2, 0, false], ['callmix-h4f9kP', 3, 1, false], ['callmix-h4f9kP', 3, 2, false],
  ['callmix-h4f9kP', 6, 3, false], ['callmix-h4f9kP', 6, 4, false],
], 'cross-run identifier reuse')
console.log('Reused IDs across runs: 5 catalog, 0 business. Use the run and case ID with each operation ID.')
console.table(costs)

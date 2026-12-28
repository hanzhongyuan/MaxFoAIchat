import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { businessRef, validLookup, type EvalPacket, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { lookupDefinition } from '../../../src/harness/tools/index.ts'
import { decode, makeCase } from './case.ts'
import { digest, output, project, read, select, type Item } from './data.ts'
import { plan } from './run.ts'

const save = process.argv[2] === '--save'
assert.equal(process.argv.length, save ? 3 : 2)
const root = join(output, 'first')
const { prior, started, node, ...frozen } = read(join(root, 'frozen.json'))
assert.deepEqual(frozen, plan())
const items = select()
for (const [file, hash] of prior) assert.equal(digest(join(project, file)), hash)
const base = join(root, 'artifacts/evals')
const dirs = readdirSync(base)
assert.equal(dirs.length, 1)
assert.match(dirs[0], /^tables-[A-Za-z0-9]{6}$/)
const run = join(base, dirs[0])
const summary = read(join(run, 'summary.json'))
assert.deepEqual([summary.suite, summary.deliveryMode, summary.attempt, summary.total], ['tables', 'discover', 1, items.length])
const operations = new Set<string>()
type Stored = EvalResult & { attempt: number, deliveryMode: string, incomplete: boolean, number: number }
type Official = { EM: number, F1: number, scale: number,
  perItem: { uid: string, EM: number, F1: number, computed: number }[], cli: string, versions: Record<string, string> }

async function verify(item: Item) {
  const task = makeCase(item)
  const prefix = String(item.number).padStart(4, '0')
  const result: Stored = read(join(run, 'results', prefix + '.json'))
  assert.deepEqual([result.number, result.id, result.attempt, result.deliveryMode, result.suite],
    [item.number, task.id, 1, 'discover', 'tables'])
  const row = summary.cases[item.number - 1]
  assert.deepEqual([row.id, row.incomplete, row.turns, row.calls, row.passed, row.businessPassed],
    [task.id, result.incomplete, result.turns, result.trace.length, result.score.passed, result.businessScore?.passed])
  const history: EvalPacket['messages'] = [{ role: 'user', content: task.prompt }]
  const loaded = new Set(['find_tool'])
  const refs = new Map(task.tools!.map(t => [businessRef(t.name), t.name]))
  const validTools = [lookupDefinition, ...task.tools!]
  let cursor = 0, final = false, catalogValid = true
  for (let turn = 1; turn <= result.turns; turn++) {
    const file = prefix + '-' + String(turn).padStart(2, '0') + '.json'
    const packet: EvalPacket = read(join(run, 'requests', file))
    assert.deepEqual([packet.id, packet.turn, packet.suite, packet.messages], [task.id, turn, 'tables', history])
    assert.deepEqual(packet.tools.map(t => t.function.name).sort(), [...loaded].sort())
    for (const { function: def } of packet.tools) {
      const permitted = validTools.find(t => t.name === def.name)!
      assert.deepEqual([def.description, def.parameters], [permitted.description, permitted.inputSchema])
    }
    if (result.incomplete && turn === result.turns) break
    const reply: EvalReply = read(join(run, 'answers', file))
    if ('answer' in reply) {
      assert.equal(turn, result.turns)
      assert.equal(reply.answer, result.answer)
      final = true
      continue
    }
    history.push({ role: 'assistant', content: '', tool_calls: reply.calls.map((call, j) => ({
      id: 'call_' + turn + '_' + j, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
    })) })
    for (const [j, call] of reply.calls.entries()) {
      const op = result.trace[cursor++]
      assert.deepEqual([op.name, op.args], [call.name, call.args])
      assert.ok(op.operationId && !operations.has(op.operationId))
      operations.add(op.operationId)
      const { status, output, reason, receipt } = op
      history.push({ role: 'tool', tool_call_id: 'call_' + turn + '_' + j,
        content: JSON.stringify({ status, output, reason, receipt }) })
      if (op.kind === 'catalog') {
        if (!validLookup(op, refs)) catalogValid = false
        else if (typeof op.args.ref === 'string') loaded.add(refs.get(op.args.ref)!)
      } else if (op.status === 'succeeded') {
        assert.ok(loaded.has(op.name))
        assert.equal(op.receipt, op.operationId)
        assert.equal(op.ref, businessRef(op.name))
        assert.deepEqual(op.output, await task.tools!.find(t => t.name === op.name)!.execute(op.args))
      }
    }
  }
  const business = result.trace.filter(t => t.kind === 'business')
  const reads = business.filter(t => t.name === 'read_report')
  const prediction = final ? decode(result.answer) : undefined
  const receipts = business.filter(t => t.status === 'succeeded' && t.operationId === t.receipt).length
  const seen = new Set(reads.flatMap(t => Object.keys(t.output ?? {})))
  const evidence = !!prediction && prediction.ids.every(id => seen.has(id)) && item.required.every(id => prediction.ids.includes(id))
  const local = final && catalogValid && receipts === business.length && evidence && prediction?.length === 3 &&
    prediction.number === item.target && prediction.scale === item.q.scale
  assert.equal(local, row.passed)
  if (final && catalogValid && receipts === business.length) {
    assert.equal(cursor, result.trace.length)
    assert.deepEqual(await task.score(result.answer, result.trace), result.score)
    assert.deepEqual(await task.score(result.answer, business), result.businessScore)
  }
  let guards = 0
  if (local && prediction) {
    const invalid = async (text: string, trace = business) => {
      assert.equal((await task.score(text, trace)).passed, false)
      guards++
    }
    const { number, scale, ids } = prediction
    await invalid(JSON.stringify([number + 1, scale, ids]))
    await invalid(JSON.stringify([number, scale ? '' : 'million', ids]))
    await invalid(JSON.stringify([number, scale, ids.filter(id => id !== item.required[0])]))
    await invalid(JSON.stringify([number, scale, [...ids, 'P999']]))
    await invalid(result.answer, [])
    await invalid(result.answer, business.map(c => ({ ...c, receipt: 'incorrect' })))
    await invalid(result.answer, business.map(c => ({ ...c, output: {} })))
  }
  return {
    number: item.number, group: item.group, uid: item.q.uid, source: item.q.answer_from, type: item.q.answer_type,
    turns: result.turns, incomplete: result.incomplete, catalogValid, catalog: result.trace.length - business.length,
    business: business.length, receipts, reads: reads.map(t => t.args.part),
    calculations: business.filter(t => t.name === 'calculator').length,
    prediction: prediction ? [String(prediction.number), prediction.scale] : null, citations: prediction?.ids ?? [],
    gold: [item.target, item.q.scale], evidence, local, reason: result.score.reason, guards,
  }
}

const rows: Awaited<ReturnType<typeof verify>>[] = []
for (const item of items) rows.push(await verify(item))
const score = join(import.meta.dirname, 'score.py')
const official: Official = JSON.parse(execFileSync('python', ['-I', '-B', '-W', 'ignore::SyntaxWarning', score], {
  input: JSON.stringify(rows.map((r, i) => ({ ...frozen.cases[i], prediction: r.prediction }))), encoding: 'utf8',
}))
const checks = rows.map((r, i) => {
  const raw = official.perItem[i]
  assert.equal(raw.uid, r.uid)
  assert.equal(raw.computed, r.gold[0])
  return { ...r, ...raw }
})
type Check = (typeof checks)[number]
const sum = (f: (r: Check) => number) => checks.reduce((n, r) => n + f(r), 0)
const total = checks.length
const stats = { total, local: sum(r => +r.local), official: sum(r => r.EM), EM: official.EM, F1: official.F1,
  scale: official.scale, incomplete: sum(r => +r.incomplete), calls: operations.size, turns: sum(r => r.turns),
  catalog: sum(r => r.catalog), business: sum(r => r.business), receipts: sum(r => r.receipts),
  tables: sum(r => r.reads.filter(p => p === 'table').length), notes: sum(r => r.reads.filter(p => p === 'notes').length),
  calculations: sum(r => r.calculations), evidence: sum(r => +r.evidence), guards: sum(r => r.guards) }
assert.deepEqual([stats.calls, stats.business, stats.catalog, stats.incomplete, stats.local],
  [summary.calls, summary.businessCalls, summary.catalogCalls, summary.incomplete, summary.passed])
assert.equal(stats.official / total, stats.EM)
const files = ['summary.md', 'summary.json', ...['requests', 'answers', 'results'].flatMap(folder =>
  readdirSync(join(run, folder)).sort().map(name => folder + '/' + name))]
const hashes = Object.fromEntries(files.map(file => [file, digest(join(run, file))]))
const report = { run: dirs[0], node, started, firstAttempt: true, historicalRequests: prior.length, stats, checks,
  versions: official.versions, officialOutput: official.cli, frozen: digest(join(root, 'frozen.json')),
  code: { score: digest(score), verify: digest(import.meta.filename) }, hashes }
const target = join(root, 'audit.json')
if (save) writeFileSync(target, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
else assert.deepEqual(read(target), report)
console.table(checks.map(({ number, turns, prediction, citations, EM, local, reason }) =>
  ({ number, turns, prediction: prediction?.join(' '), citations: citations.join(' '), EM, local, reason })))
console.log(stats)

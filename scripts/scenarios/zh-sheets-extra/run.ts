import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, runEvaluation, validLookup, type EvalPacket, type EvalResult } from '../../evals/engine.ts'
import { writeNew, fingerprint } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { decode, snapshot, type Witness } from '../zh-table-discovery/run.ts'
import { answerMatches, scenario, type Item } from './cases.ts'
import { preflight, suite } from './preflight.ts'

type Packet = Pick<EvalPacket, 'messages' | 'tools'>
const digest = (value: unknown) => fingerprint(JSON.stringify(value))
const read = (path: string) => JSON.parse(snapshot(path).toString('utf8'))
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
function grade(item: Item, result: EvalResult, packets: Packet[]) {
  const { trace } = result
  const ref = businessRef('query_table')
  const catalog = trace.filter(c => c.kind === 'catalog')
  const business = trace.filter(c => c.kind === 'business')
  const search = trace.findIndex(c => c.kind === 'catalog' && typeof c.args.query === 'string' &&
    Array.isArray(c.output) && c.output.some(r => r.ref === ref))
  const load = trace.findIndex(c => c.kind === 'catalog' && c.args.ref === ref)
  const firstQuery = trace.findIndex(c => c.kind === 'business')
  const menus = packets.map(p => p.tools.map(t => t.function.name))
  const delivered = packets.flatMap((p, i) => p.messages.filter(m => m.role === 'tool').map(m => {
    const content = JSON.parse(m.content)
    return { output: content.output, enabled: menus[i - 1]?.includes('query_table') }
  }))
  const checks = {
    first: same(packets[0]?.messages, [{ role: 'user', content: item.prompt }]) && same(menus[0], ['find_tool']),
    discovery: search >= 0 && load > search && firstQuery > load &&
      catalog.every(c => validLookup(c, new Map([[ref, 'query_table']]))),
    receipts: business.length > 0 && business.every(c => c.ref === ref && c.status === 'succeeded' &&
      !!c.receipt && c.receipt === c.operationId),
    delivered: packets.length === result.turns && business.length > 0 &&
      business.every(c => delivered.some(d => d.enabled && same(d.output, c.output))),
    query: result.score.details?.queryMatch === true,
    answer: answerMatches(result.answer, item.expected),
    engine: result.score.passed && result.businessScore?.passed === true,
  }
  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k)
  return {
    id: item.id, sourceId: item.sourceId, desk: item.desk, passed: !failed.length, failed, checks,
    reason: result.score.reason, turns: result.turns, searches: catalog.filter(c => 'query' in c.args).length,
    loads: catalog.filter(c => 'ref' in c.args).length, queries: business.length,
    actions: business.map(c => c.args.operation), failedCalls: trace.filter(c => c.status !== 'succeeded').length,
    inputBytes: packets.reduce((sum, p) => sum + bytes(p), 0),
  }
}

delete process.env.MAXFO_VECTORS_FILE
const [mode, run] = process.argv.slice(2)
const { items, plan } = await preflight()
if (mode === '--check') {
  console.log(items.length, '题原表及 SQL 核对通过，判分检查', plan.controlsPerCase * items.length)
  console.table(plan.cases.map(({ id, desk, sourceId, tableId, rows }) => ({ id, desk, sourceId, tableId, rows })))
  process.exit(0)
}
const replay = mode === '--verify'
assert.ok(!mode || replay && /^run-[A-Za-z0-9_-]{6}$/u.test(run))
const base = resolve('artifacts', suite)
if (!replay) mkdirSync(base, { recursive: true, mode: 0o700 })
assert.equal(realpathSync.native(base), base)
const root = replay ? join(base, run) : mkdtempSync(join(base, 'run-'))
console.log(root)
function folder(...parts: string[]) {
  const path = join(root, ...parts)
  if (parts.length && !replay) mkdirSync(path, { mode: 0o700 })
  assert.equal(realpathSync.native(path), path)
  return path
}
folder()
folder('local')
folder('results')
const record = (path: string, data: unknown) => {
  if (replay) assert.deepEqual(read(path), JSON.parse(JSON.stringify(data)))
  else writeNew(path, data)
}
const registration = join(root, 'plan.json')
const started = replay ? read(registration).started : new Date().toISOString()
record(registration, { started, plan })
const opIds = new Set<string>()
async function conduct(item: Item) {
  const { id } = item
  folder('local', id)
  const requests = folder('local', id, 'requests'), answers = folder('local', id, 'answers')
  const resultPath = join(root, 'results', id + '.json')
  const previous: Witness[] = replay ? read(resultPath).witnesses : []
  const packets: Packet[] = [], witnesses: Witness[] = []
  let outputBytes = 0
  let latest = Date.parse(started)
  const result = await runEvaluation(suite, scenario(item), async ({ turn, messages, tools }, signal) => {
    assert.equal(turn, packets.length + 1)
    const name = 'turn-' + String(turn).padStart(2, '0') + '.json'
    const path = join(requests, name), answer = join(answers, name)
    const packet = { messages, tools }
    packets.push(packet)
    const raw = JSON.stringify(packet, null, 2) + '\n'
    const prev = previous[turn - 1]
    const witness: Witness = { name, request: fingerprint(raw), issued: replay ? prev.issued : new Date().toISOString() }
    witnesses.push(witness)
    assert.ok(Date.parse(witness.issued) >= latest)
    if (!replay) {
      assert.ok(!existsSync(answer))
      writeNew(path, raw)
      console.log(id, name)
    }
    const respond = (data: Buffer) => {
      assert.equal(snapshot(path).toString('utf8'), raw)
      witness.received = replay ? prev.received : new Date().toISOString()
      witness.reply = fingerprint(data.toString('utf8'))
      assert.ok(witness.received)
      latest = Date.parse(witness.received)
      assert.ok(latest >= Date.parse(witness.issued))
      const reply = decode(data)
      outputBytes += bytes(reply)
      return reply
    }
    return replay ? respond(snapshot(answer)) : await waitForReply(answer, signal, 200, snapshot, respond)
  }, { deliveryMode: 'discover' })
  const names = witnesses.map(w => w.name)
  assert.deepEqual(readdirSync(requests).sort(), names)
  assert.deepEqual(readdirSync(answers).sort(), witnesses.filter(w => w.reply).map(w => w.name))
  for (const w of witnesses) {
    assert.equal(fingerprint(snapshot(join(requests, w.name)).toString('utf8')), w.request)
    if (w.reply) assert.equal(fingerprint(snapshot(join(answers, w.name)).toString('utf8')), w.reply)
  }
  for (const op of result.trace) {
    assert.ok(op.operationId && !opIds.has(op.operationId))
    opIds.add(op.operationId)
  }
  const score = { ...grade(item, result, packets), outputBytes }
  const operations = result.trace.map(({ name, operationId, status, receipt, args, output }) =>
    ({ name, operationId, status, receipt, argsDigest: digest(args), outputDigest: digest(output ?? null) }))
  record(resultPath, { score, witnesses, operations, resultDigest: digest(result) })
  if (replay && score.passed) {
    const silent = packets.map(p => ({ ...p, messages: p.messages.filter(m => m.role !== 'tool') }))
    assert.equal(grade(item, result, silent).passed, false)
    const bypass = { ...result, trace: result.trace.filter(c => c.kind !== 'catalog') }
    assert.equal(grade(item, bypass, packets).passed, false)
  }
  return score
}
const rows = await Promise.all(items.map(conduct))
assert.deepEqual(readdirSync(join(root, 'local')).sort(), items.map(x => x.id))
assert.deepEqual(readdirSync(join(root, 'results')).sort(), items.map(x => x.id + '.json'))
const sum = (key: 'turns' | 'queries' | 'searches' | 'loads' | 'failedCalls' | 'inputBytes' | 'outputBytes') =>
  rows.reduce((s, r) => s + r[key], 0)
const totals = {
  count: rows.length, passed: rows.filter(r => r.passed).length, answers: rows.filter(r => r.checks.answer).length,
  queryMatch: rows.filter(r => r.checks.query).length, turns: sum('turns'), calls: opIds.size,
  searches: sum('searches'), loads: sum('loads'), queries: sum('queries'), failedCalls: sum('failedCalls'),
  inputBytes: sum('inputBytes'), outputBytes: sum('outputBytes'),
}
assert.equal(totals.calls, totals.searches + totals.loads + totals.queries)
record(join(root, 'summary.json'), { suite, totals, rows })
console.table(rows.map(({ checks, ...rest }) => rest))
console.log(replay ? '首测重放一致' : '首测汇总', totals)

import assert from 'node:assert/strict'
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Question } from '../scripts/evals/bfcl/index.ts'
import { buildCase } from '../scripts/evals/callmix/index.ts'
import {
  businessRef, catalogRef, runEvaluation, validLookup, type EvalPacket, type EvalReply,
} from '../scripts/evals/engine.ts'
import { options, runSuite } from '../scripts/evals/run.ts'
import type { EvalCase } from '../scripts/evals/types.ts'
import { embeddingInfo } from '../src/host/embeddings.ts'

const discover = { deliveryMode: 'discover' } as const
const lookup = (args: Record<string, unknown>) => ({ name: 'find_tool', args })
const read = (city: string) => ({ name: 'station_read', args: { city } })
const search = lookup({ query: '' })
const done = { answer: 'Recorded.' }

function fixture(cities = ['Oslo']): EvalCase {
  const row: Question = {
    id: cities.length ? 'parallel_fixture_private' : 'irrelevance_fixture_private',
    question: [[{ role: 'user', content: 'Look for a suitable station function.' }]],
    function: ['station.read', 'station.list'].map(name => ({
      name, description: 'Station data',
      parameters: {
        type: 'dict', required: ['city'],
        properties: { city: { type: 'string', description: name + ' input' } },
      },
    })),
  }
  return buildCase(1, row, cities.length ? {
    id: row.id, ground_truth: cities.map(city => ({ 'station.read': { city: [city, 'private-key-alternative'] } })),
  } : null)
}

function run(scenario: EvalCase, ...replies: EvalReply[]) {
  return runEvaluation('callmix', scenario, async packet => replies[packet.turn - 1] ?? done, discover)
}

test('Discovery is opt-in, works with either limit order and rejects duplicate or ambiguous flags', () => {
  assert.deepEqual(options(['bfcl']), { suite: 'bfcl' })
  assert.deepEqual(options(['bfcl', '--discover']), { suite: 'bfcl', ...discover })
  for (const args of [['--limit', '4', '--discover'], ['--discover', '--limit', '4']]) {
    assert.deepEqual(options(['callmix', ...args]), { suite: 'callmix', ...discover, limit: 4 })
  }
  for (const args of [['--discover', '--discover'], ['--limit', '2', '--limit', '4'],
    ['--discover', '--limit'], ['--limit', '--discover'], ['--discover=false'], ['--discover', 'true']]) {
    assert.throws(() => options(['bfcl', ...args]), /用法/)
  }
})

test('AgentLoop publishes only selected definitions, keeps all operations and isolates grading data', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('external request') })
  const packets: EvalPacket[] = []
  const scenario = fixture()
  const result = await runEvaluation('callmix', scenario, async packet => {
    packets.push(packet)
    if (packet.turn === 1) return { calls: [search] }
    if (packet.turn === 2) {
      const summaries = JSON.parse(packet.messages.at(-1)!.content).output
      const { ref } = summaries.find((item: { name: string }) => item.name === 'station_read')
      return { calls: [lookup({ ref })] }
    }
    return packet.turn === 3 ? { calls: [read('Oslo')] } : done
  }, discover)
  assert.equal(network.mock.callCount(), 0)
  assert.deepEqual(packets.map(p => p.tools.map(t => t.function.name)), [
    ['find_tool'], ['find_tool'], ['find_tool', 'station_read'], ['find_tool', 'station_read'],
  ])
  assert.doesNotMatch(JSON.stringify(packets[0]), /station_read|station_list|eval-fixture/)
  assert.doesNotMatch(JSON.stringify(packets[1]), /inputSchema|station\.read input/)
  assert.deepEqual(packets[2].tools[1].function.parameters, scenario.tools![0].inputSchema)
  assert.doesNotMatch(JSON.stringify(packets), /station\.list input|ground_truth|private-key|fixture_private|businessScore/)
  assert.deepEqual(result.trace.map(t => t.kind), ['catalog', 'catalog', 'business'])
  assert.deepEqual(result.trace.map(t => t.ref), [catalogRef, catalogRef, businessRef('station_read')])
  assert.equal(new Set(result.trace.map(t => t.operationId)).size, 3)
  const [query, load, formal] = result.trace
  assert.ok(validLookup(query) && validLookup(load))
  assert.equal(formal.receipt, formal.operationId)
  assert.match(formal.receipt!, /^[0-9a-f]{64}$/)
  assert.equal(JSON.parse(packets[3].messages.at(-1)!.content).receipt, formal.receipt)
  assert.deepEqual(result.score, { passed: false, reason: 'call_count', details: { count: 3 } })
  assert.deepEqual(result.businessScore, { passed: true, reason: 'calls_and_receipts_match' })

  for (const forged of [{ ...query, ref: formal.ref }, { ...query, receipt: formal.receipt },
    { ...load, args: { ref: catalogRef } }, { ...query, args: { query: '', ref: formal.ref } },
    { ...formal, name: 'find_tool' }, { ...query, output: [{ name: formal.name, ref: formal.ref }] }]) {
    assert.equal(validLookup(forged), false)
  }
  assert.equal(validLookup(query, new Map()), false)
})

test('Discovery uses host embeddings when enabled and cannot expose tools from a concurrent case', async () => {
  const outputs = await Promise.all(['vehicle', 'contract'].map(description => {
    const item = fixture([])
    item.tools = [{ ...item.tools![0], name: 'show_' + description, description }]
    return run(item, { calls: [lookup({ query: '汽车' }), search, lookup({ query: description })] })
  }))
  if (embeddingInfo().kind === 'builtin') {
    assert.partialDeepStrictEqual(outputs[0].trace[0].output, [{ name: 'show_vehicle' }])
    assert.deepEqual(outputs[1].trace[0].output, [])
  } else if (embeddingInfo().kind === 'unavailable') assert.deepEqual(outputs[0].trace[0].output, [])
  for (const [i, result] of outputs.entries()) {
    const catalog = result.trace[1].output
    assert.ok(Array.isArray(catalog) && catalog.length === 1)
    assert.equal(catalog[0].name, i ? 'show_contract' : 'show_vehicle')
    assert.deepEqual(result.trace[2].output, catalog)
    assert.equal(result.businessScore?.passed, true)
  }
})

test('Search never grants execution, a provider alias cannot name an unselected tool, and tool-free tasks stay closed', async () => {
  const scenario = fixture()
  let invoked = 0
  scenario.tools![0].execute = () => ++invoked
  for (const result of [await run(scenario, { calls: [read('Oslo')] }),
    await run(scenario, { calls: [search] }, { calls: [read('Oslo')] }),
    await run(scenario, { calls: [lookup({ ref: businessRef('station_list') })] }, { calls: [read('Oslo')] })]) {
    assert.match(result.score.reason, /invalid-response/)
    assert.equal(result.businessScore?.passed, false)
    assert.ok(result.trace.every(call => call.kind === 'catalog'))
  }
  assert.equal(invoked, 0)
  const none = await run({ ...fixture([]), tools: [] }, { calls: [search] })
  assert.equal(none.businessScore?.passed, false)
  assert.deepEqual(none.trace, [])
  const reserved = await run({ ...scenario, tools: [{ ...scenario.tools![0], name: 'find_tool' }] })
  assert.equal(reserved.turns, 0)
  assert.equal(reserved.businessScore?.passed, false)
})

test('A valid empty search may support abstention, but cannot stand in for the required business call', async () => {
  const empty = { calls: [lookup({ service: 'absent-service', query: '' })] }
  const abstained = await run(fixture([]), empty)
  assert.deepEqual(abstained.trace[0].output, [])
  assert.equal(abstained.score.passed, false)
  assert.deepEqual(abstained.businessScore, { passed: true, reason: 'no_calls' })
  const skipped = await run(fixture(), empty, { answer: JSON.stringify({ ...read('Oslo'), receipt: 'invented' }) })
  assert.deepEqual(skipped.businessScore, { passed: false, reason: 'call_count', details: { count: 0 } })
  const silent = await run(fixture([]))
  assert.equal(silent.score.passed && silent.businessScore?.passed, true)
})

test('Failed, blocked or self-referential lookups never count as valid abstention or successful grading', async () => {
  const scenario = { ...fixture([]), score: () => ({ passed: true, reason: 'too permissive' }) }
  for (const ref of ['tool.missing', businessRef('other_case'), catalogRef]) {
    const result = await run(scenario, { calls: [lookup({ ref })] })
    assert.equal(result.trace[0].status, ref === catalogRef ? 'succeeded' : 'failed')
    assert.deepEqual(result.score, { passed: false, reason: 'invalid_catalog_call' })
    assert.deepEqual(result.businessScore, result.score)
  }
  const blocked = await run(scenario, { calls: [lookup({ query: '', ref: catalogRef })] })
  assert.equal(blocked.trace[0].status, 'blocked')
  assert.equal(blocked.businessScore?.passed, false)
})

test('Mixed batches preserve order, grade every business argument and fail on a bad directory operation', async () => {
  const select = { calls: [lookup({ ref: businessRef('station_read') })] }
  const batch = (city: string, extra = search) => ({ calls: [read('Paris'), extra, read(city)] })
  const scenario = fixture(['Oslo', 'Paris'])
  const correct = await run(scenario, select, batch('Oslo'))
  assert.deepEqual(correct.trace.map(t => t.kind), ['catalog', 'business', 'catalog', 'business'])
  assert.notEqual(correct.trace[1].receipt, correct.trace[3].receipt)
  assert.equal(correct.score.passed, false)
  assert.equal(correct.businessScore?.passed, true)
  const wrong = await run(scenario, select, batch('Rome'))
  assert.equal(wrong.businessScore?.reason, 'wrong_argument')
  const failed = await run(scenario, select, batch('Oslo', lookup({ ref: 'missing' })))
  assert.deepEqual(failed.trace.map(t => t.status), ['succeeded', 'succeeded', 'failed', 'succeeded'])
  assert.equal(failed.businessScore?.reason, 'invalid_catalog_call')
})

test('An aliased, failing business operation keeps its identity and cannot be hidden by a lenient grader', async () => {
  const scenario = fixture()
  const name = '测量.查询'
  scenario.tools = [{ ...scenario.tools![0], name, execute() { throw new Error('private-detail') } }]
  scenario.score = () => ({ passed: true, reason: 'accepted' })
  const packets: EvalPacket[] = []
  const result = await runEvaluation('callmix', scenario, async packet => {
    packets.push(packet)
    if (packet.turn === 1) return { calls: [lookup({ ref: businessRef(name) })] }
    if (packet.turn === 2) return { calls: [{ ...read('Oslo'), name: packet.tools[1].function.name }] }
    return done
  }, discover)
  assert.match(packets[1].tools[1].function.name, /^tool_[0-9a-f]+$/)
  assert.partialDeepStrictEqual(result.trace[1], { kind: 'business', ref: businessRef(name), name, status: 'failed' })
  assert.deepEqual(result.businessScore, { passed: false, reason: 'missing_receipt' })
  assert.doesNotMatch(JSON.stringify([result, packets]), /private-detail/)
})

test('A grading or cleanup error preserves the original ledger, fails closed and hides the exception', async () => {
  const select = { calls: [lookup({ ref: businessRef('station_read') })] }
  const call = { calls: [read('Oslo')] }
  const scenario = fixture()
  let graded = 0
  const failed = await run({
    ...scenario,
    score(answer, trace) {
      graded++
      if (trace.length === 1) throw new Error('private business exception')
      trace[1].args.city = 'modified'
      return scenario.score(answer, trace)
    },
  }, select, call)
  assert.equal(graded, 2)
  assert.equal(failed.trace[1].args.city, 'Oslo')
  assert.deepEqual(failed.score, { passed: false, reason: 'call_count', details: { count: 2 } })
  assert.deepEqual(failed.businessScore, { passed: false, reason: '离线评分失败' })
  const cleanup = await run({ ...scenario, close() { throw new Error('private cleanup exception') } }, select, call)
  assert.deepEqual(cleanup.score, { passed: false, reason: '评测清理失败' })
  assert.deepEqual(cleanup.businessScore, cleanup.score)
  assert.doesNotMatch(JSON.stringify([failed, cleanup]), /private|modified/)
})

test('Synthetic batches retain the direct run and count discovery, failures and incomplete cases independently', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'eval-catalog-'))
  t.after(() => temp.remove())
  const base = join(temp.path, 'artifacts', 'evals')
  const paths = new Set<string>()
  async function batch(discovery: boolean) {
    const flags = discovery ? ['--discover'] : []
    const scenarios = discovery ? [fixture(), { ...fixture([]), id: 'task-02' }, { ...fixture(), id: 'task-03' }] : [fixture()]
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)])
    const running = runSuite(options(['callmix', ...flags]), () => scenarios, temp.path, signal)
    try {
      const name = readdirSync(base).find(name => !paths.has(name))!
      paths.add(name)
      const directory = join(base, name)
      async function reply(file: string, value: EvalReply) {
        const request = join(directory, 'requests', file)
        while (!existsSync(request)) await delay(25, undefined, { signal })
        const body = JSON.parse(readFileSync(request, 'utf8'))
        assert.deepEqual(Object.keys(body).sort(), ['id', 'messages', 'suite', 'tools', 'turn'])
        writeFileSync(join(directory, 'answers', file), JSON.stringify(value))
      }
      const call = { calls: [read('Oslo')] }
      if (discovery) {
        await reply('0001-01.json', { calls: [lookup({ ref: businessRef('station_read') })] })
        await reply('0002-01.json', { calls: [lookup({ ref: 'missing' })] })
        await reply('0003-01.json', { calls: [lookup({ invalid: true })] })
        await reply('0001-02.json', call)
        await reply('0002-02.json', done)
        await reply('0001-03.json', done)
      } else {
        await reply('0001-01.json', call)
        await reply('0001-02.json', done)
      }
      const summary = await running
      const saved = JSON.parse(readFileSync(join(directory, 'results', '0001.json'), 'utf8'))
      assert.equal(saved.deliveryMode, summary.deliveryMode)
      assert.deepEqual(JSON.parse(readFileSync(join(directory, 'summary.json'), 'utf8')), summary)
      return { directory, summary, saved }
    } finally {
      stop.abort()
      await running
    }
  }
  const first = await batch(false)
  assert.equal(first.summary.deliveryMode, 'direct')
  assert.equal(first.summary.score, 1)
  assert.ok(!('businessScore' in first.summary) && !('businessScore' in first.saved))
  const second = await batch(true)
  assert.notEqual(first.directory, second.directory)
  assert.deepEqual(JSON.parse(readFileSync(join(first.directory, 'summary.json'), 'utf8')), first.summary)
  assert.partialDeepStrictEqual(second.summary, {
    deliveryMode: 'discover', attempt: 1, total: 3, incomplete: 1, passed: 0, score: 0,
    calls: 4, succeededCalls: 2, catalogCalls: 3, succeededCatalogCalls: 1,
    businessCalls: 1, succeededBusinessCalls: 1, businessPassed: 1, businessScore: 1 / 3,
  })
  assert.deepEqual(second.summary.cases.map(row => row.businessScore), [1, 0, 0])
  assert.equal(second.summary.cases[1].businessReason, 'invalid_catalog_call')
  assert.equal(second.summary.cases[2].incomplete, true)
  assert.equal(second.saved.score.passed, false)
  assert.equal(second.saved.businessScore.passed, true)
  assert.match(readFileSync(join(second.directory, 'summary.md'), 'utf8'), /完整轨迹得分 0\/3[\s\S]+业务得分为 1\/3/)
})

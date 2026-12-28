import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { businessRef, catalogRef } from '../scripts/evals/engine.ts'
import { createQueue } from '../scripts/evals/queue.ts'
import { writeReport } from '../scripts/evals/report.ts'
import { runSuite } from '../scripts/evals/run.ts'
import type { EvalCase } from '../scripts/evals/types.ts'

function workspace(t: TestContext) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'eval-report-'))
  t.after(() => tmp.remove())
  return tmp.path
}

interface Sample {
  id: string
  passed: boolean
  incomplete?: boolean
  reason?: string
  statuses?: string[]
}

const pass = { id: 'multiple_0', passed: true }

function snapshot(root: string, suite: string, samples: Sample[] = [pass], legacy = false) {
  const queue = createQueue(suite, root)
  const mode = legacy ? {} : { deliveryMode: 'direct' }
  const cases = samples.map(({ id, passed, incomplete = false, reason = 'PRIVATE', statuses = [] }, index) => {
    const common = { number: index + 1, id, incomplete, turns: 2 }
    const trace = statuses.map((status, n) => ({ status, name: 'PRIVATE', args: { token: 'PRIVATE' }, output: 'PRIVATE',
      ...(!legacy && status === 'succeeded' && { receipt: String(index * 100 + n + 1).padStart(64, '0') }) }))
    queue.save(common.number, { ...common, ...mode, suite, attempt: 1, trace, answer: 'PRIVATE',
      score: { passed, reason, details: { expected: 'PRIVATE' } } })
    return { ...common, score: Number(passed), passed, reason, calls: trace.length,
      ...(!legacy && { succeededCalls: trace.filter(call => call.status === 'succeeded').length }) }
  })
  const passed = cases.filter(row => row.passed).length
  queue.summarize({ suite, ...mode, attempt: 1, total: cases.length, cases, passed, score: passed / cases.length,
    incomplete: cases.filter(row => row.incomplete).length, calls: cases.reduce((sum, row) => sum + row.calls, 0),
    ...(!legacy && { succeededCalls: cases.reduce((sum, row) => sum + row.succeededCalls!, 0) }),
    prompt: 'PRIVATE' }, 'PRIVATE')
  return basename(queue.directory)
}

test('Explicit first runs stay frozen and separate from retests, including legacy tool ledgers', t => {
  const root = workspace(t)
  const bfcl = snapshot(root, 'bfcl', [
    { ...pass, statuses: ['succeeded'] },
    { id: 'multiple_1', passed: false, reason: 'wrong_function', statuses: ['succeeded'] },
    { id: 'multiple_2', passed: false, incomplete: true, reason: '第 2 轮任务已停止', statuses: ['blocked', 'unsettled'] },
  ], true)
  const db = snapshot(root, 'dbbench', [{ id: 'dbbench-dev-005', passed: true, statuses: ['succeeded'] }])
  const retry = snapshot(root, 'bfcl', [{ ...pass, statuses: ['succeeded'] }])
  const ignored = snapshot(root, 'coding')
  writeFileSync(join(root, 'artifacts', 'evals', ignored, 'summary.json'), 'invalid')
  const args = ['--first', bfcl, db, '--retest', retry]
  const { report, directory } = writeReport(args, root)
  assert.deepEqual(report.first.totals, { total: 4, completed: 3, incomplete: 1, passed: 2, score: 0.5,
    calls: 5, succeededCalls: 3 })
  assert.deepEqual(report.retest.totals, { total: 1, completed: 1, incomplete: 0, passed: 1, score: 1,
    calls: 1, succeededCalls: 1 })
  assert.deepEqual(Object.keys(report.sources), ['bfcl', 'dbbench'])
  assert.deepEqual(report.first.runs[0].failures.map(row => row.reason), ['选错函数', '任务已停止'])
  const md = readFileSync(join(directory, 'report.md'), 'utf8')
  assert.match(md, /首轮[\s\S]+50\.00%[\s\S]+复测[\s\S]+100\.00%/u)
  assert.ok(md.includes(`artifacts/evals/${bfcl}/results/0002.json`))
  assert.ok(!md.includes(ignored))
  const again = writeReport(args, root)
  assert.notEqual(again.directory, directory)
  assert.equal(readFileSync(join(again.directory, 'report.md'), 'utf8'), md)
  assert.equal(readFileSync(join(root, 'artifacts', 'evals', bfcl, 'summary.md'), 'utf8'), 'PRIVATE')
})

test('Reports allow only safe identifiers, failure descriptions and pinned data URLs', t => {
  const root = workspace(t)
  const suites = ['bfcl', 'callmix', 'coding', 'dbbench', 'dbhard', 'ifeval', 'planning', 'retail', 'tables', 'toolqa',
    'workflows']
  const names = suites.map(suite => snapshot(root, suite, [{
    id: 'PRIVATE|\n<token>', passed: false, reason: 'PRIVATE|\nAPI key', statuses: ['succeeded', 'failed'],
  }]))
  const { report, directory } = writeReport(['--first', ...names], root)
  assert.equal(report.retest.totals.score, null)
  assert.deepEqual(readdirSync(directory).sort(), ['report.json', 'report.md'])
  const json = readFileSync(join(directory, 'report.json'), 'utf8')
  const md = readFileSync(join(directory, 'report.md'), 'utf8')
  assert.deepEqual(JSON.parse(json), report)
  assert.doesNotMatch(md + json, /PRIVATE|<token>|API key|possible_answer|file:\/\//u)
  assert.match(md, /本机盲答[\s\S]*小样本[\s\S]*非官方成绩[\s\S]*工具模拟/u)
  assert.deepEqual(Object.keys(report.sources), suites)
  assert.match(md, /Apple ToolSandbox[\s\S]*multiple_tool_call_scenarios\.py[\s\S]*base_scenarios\.py/u)
  for (const { urls } of Object.values(report.sources)) {
    assert.ok(urls.length)
    for (const url of urls) {
      assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[a-f0-9]{40}\//u)
      assert.ok(md.includes(url))
    }
  }
})

test('Ambiguous, repeated and out-of-tree run selections cannot produce a report', t => {
  const root = workspace(t)
  const name = snapshot(root, 'coding')
  const other = snapshot(root, 'coding')
  for (const args of [[], ['--first'], [name], ['--first', name, '--retest'], ['--first', name, other],
    ['--discover', '--first', name], ['--discover', '--discover', '--first', name],
    ['--first', name, '--retest', name], ['--first', '../' + name], ['--first', 'other-123456'],
    ['--first', name, '--retest', '--first', other]]) {
    assert.throws(() => writeReport(args, root))
  }
  assert.equal(existsSync(join(root, 'artifacts', 'eval-reports')), false)
})

test('Missing, malformed, linked or inconsistent evidence fails closed without echoing input', t => {
  const root = workspace(t)
  const name = snapshot(root, 'bfcl', [{ ...pass, statuses: ['succeeded'] }])
  const run = join(root, 'artifacts', 'evals', name)
  const path = join(run, 'results', '0001.json')
  const original = JSON.parse(readFileSync(path, 'utf8'))
  const summary = join(run, 'summary.json')
  const frozen = JSON.parse(readFileSync(summary, 'utf8'))
  const check = () => writeReport(['--first', name], root)
  for (const change of [{ total: 2 }, { passed: 0 }, { incomplete: 1 }, { score: 0 }, { calls: 2 },
    { deliveryMode: 'unknown' }, { deliveryMode: 'discover' }, { businessScore: 1 },
    { succeededCalls: 0 }, { cases: [{ ...frozen.cases[0], succeededCalls: 0 }] }]) {
    writeFileSync(summary, JSON.stringify({ ...frozen, ...change }))
    assert.throws(check, /记录不符/u)
  }
  writeFileSync(summary, JSON.stringify(frozen))
  for (const change of [{ attempt: 2 }, { number: 2 }, { suite: 'tables' }, { trace: [] },
    { deliveryMode: 'discover' }, { businessScore: original.score }, { trace: [{ status: 'succeeded', kind: 'catalog' }] },
    { trace: [{ ...original.trace[0], receipt: undefined }] }, { trace: [{ ...original.trace[0], name: 'find_tool' }] },
    { trace: [{ status: 'blocked' }] }, { trace: [{ status: 'PRIVATE' }] }, { incomplete: true },
    { score: { passed: false, reason: 'PRIVATE' } }]) {
    writeFileSync(path, JSON.stringify({ ...original, ...change }))
    assert.throws(check, /记录不符/u)
  }
  writeFileSync(path, '{"invalid": PRIVATE}')
  assert.throws(check, error => error instanceof Error && /JSON/u.test(error.message) && !error.message.includes('PRIVATE'))
  writeFileSync(path, JSON.stringify(original))
  linkSync(path, join(run, 'copy'))
  assert.throws(check, /链接/u)
  const missing = basename(createQueue('tables', root).directory)
  assert.throws(() => writeReport(['--first', missing], root), /缺失/u)
  assert.equal(existsSync(join(root, 'artifacts', 'eval-reports')), false)
})

// Exercise the real queue, runtime and both graders. No external fixture files or network access.
async function discoverBatch(root: string, silentOnly = false) {
  const tool = 'lookup'
  const search = { calls: [{ name: 'find_tool', args: { query: tool } }] }
  const load = { calls: [{ name: 'find_tool', args: { ref: businessRef(tool) } }] }
  const invoke = { calls: [{ name: tool, args: {} }] }
  const answer = { answer: 'PRIVATE' }
  const replies = silentOnly ? [[answer]] : [
    [search, load, invoke, answer],
    [{ calls: [{ name: 'find_tool', args: { ref: 'tool.missing' } }] }, answer],
    [answer], [{ answer: ' ' }], [search, answer],
    [{ calls: [{ name: 'find_tool', args: { ref: catalogRef } }] }, answer],
  ]
  const cases = replies.map((_, index): EvalCase => ({
    id: 'task-0' + (index + 1), prompt: 'PRIVATE',
    tools: [{ name: tool, description: 'PRIVATE', inputSchema: { type: 'object' }, execute: () => 'PRIVATE' }],
    score: (_answer, trace) => ({
      passed: trace.length === (!silentOnly && index === 0 ? 1 : 0), reason: 'PRIVATE', details: { key: 'PRIVATE' },
    }),
  }))
  const base = join(root, 'artifacts', 'evals')
  const prior = new Set(existsSync(base) ? readdirSync(base) : [])
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)])
  const batch = runSuite({ suite: 'callmix', deliveryMode: 'discover' }, () => cases, root, signal)
  try {
    const run = readdirSync(base).find(name => !prior.has(name))!
    await Promise.all(replies.map(async (messages, i) => {
      for (const [turn, message] of messages.entries()) {
        const name = `000${i + 1}-0${turn + 1}.json`
        while (!existsSync(join(base, run, 'requests', name))) await delay(25, undefined, { signal })
        writeFileSync(join(base, run, 'answers', name), JSON.stringify(message), { flag: 'wx' })
      }
    }))
    await batch
    return run
  } finally {
    stop.abort()
    await batch
  }
}

test('Discovery reports keep first and retest ledgers separate from the direct main score', async t => {
  const root = workspace(t)
  const direct = snapshot(root, 'callmix')
  const first = await discoverBatch(root)
  const retry = await discoverBatch(root, true)
  const run = join(root, 'artifacts', 'evals', first)
  const originals = ['summary.json', 'summary.md', ...readdirSync(join(run, 'results')).map(name => 'results/' + name)]
  const readOriginals = () => originals.map(name => readFileSync(join(run, name), 'utf8'))
  const before = readOriginals()
  const { report, directory } = writeReport(['--first', direct, first, '--retest', retry], root)
  assert.equal(report.first.totals.total, 1)
  assert.equal(report.first.totals.score, 1)
  assert.equal(report.first.runs[0].deliveryMode, 'direct')
  assert.equal(report.retest.totals.score, null)
  assert.ok(report.discover)
  const discovery = report.discover
  assert.deepEqual(discovery.first.totals, { total: 6, completed: 5, incomplete: 1, passed: 1, score: 1 / 6,
    calls: 6, succeededCalls: 5, catalogCalls: 5, succeededCatalogCalls: 4, businessCalls: 1, succeededBusinessCalls: 1,
    businessPassed: 3, businessScore: 0.5 })
  assert.equal(discovery.first.runs[0].deliveryMode, 'discover')
  assert.deepEqual(discovery.first.runs[0].failures.map(row => row.number), [1, 2, 4, 5, 6])
  assert.deepEqual(discovery.first.runs[0].businessFailures.map(row => row.number), [2, 4, 6])
  assert.equal(discovery.retest.totals.businessScore, 1)
  assert.equal(discovery.retest.totals.score, 1)
  const md = readFileSync(join(directory, 'report.md'), 'utf8')
  const json = readFileSync(join(directory, 'report.json'), 'utf8')
  assert.deepEqual(JSON.parse(json), report)
  assert.doesNotMatch(md + json, /PRIVATE|tool\.missing|operationId|receipt|inputSchema/u)
  assert.match(md, /direct[\s\S]+完整轨迹[\s\S]+16\.67%[\s\S]+仅评业务轨迹[\s\S]+50\.00% \| 4 \/ 5 \| 1 \/ 1/u)
  assert.match(md, /目录查询或加载失败[\s\S]+不混计/u)
  const only = writeReport(['--discover', '--first', first], root).report
  assert.equal(only.first.totals.score, null)
  assert.deepEqual(only.discover?.first, discovery.first)
  assert.equal(only.discover?.retest.totals.businessScore, null)
  assert.throws(() => writeReport(['--first', first, retry], root), /同一模式/u)
  assert.throws(() => writeReport(['--discover', '--first', first, '--retest', direct], root), /--discover/u)
  assert.deepEqual(readOriginals(), before)
})

test('Discovery reports reject conflicting totals, misclassified lookups and missing or reused receipts', async t => {
  const root = workspace(t)
  const name = await discoverBatch(root)
  const run = join(root, 'artifacts', 'evals', name)
  const summary = join(run, 'summary.json')
  const original = JSON.parse(readFileSync(summary, 'utf8'))
  const path = join(run, 'results', '0001.json')
  const result = JSON.parse(readFileSync(path, 'utf8'))
  const reject = () => assert.throws(() => writeReport(['--first', name], root), /记录不符/u)
  for (const key of ['catalogCalls', 'succeededCatalogCalls', 'businessCalls', 'succeededBusinessCalls',
    'businessPassed', 'businessScore', 'succeededCalls']) {
    writeFileSync(summary, JSON.stringify({ ...original, [key]: undefined }))
    reject()
    const cases = [{ ...original.cases[0], [key]: 42 }, ...original.cases.slice(1)]
    writeFileSync(summary, JSON.stringify({ ...original, cases }))
    reject()
  }
  writeFileSync(summary, JSON.stringify(original))
  const [search, load, business] = result.trace
  for (const change of [
    { deliveryMode: 'direct' }, { deliveryMode: undefined }, { businessScore: result.score },
    { businessScore: { passed: true, reason: 'other' } },
    { trace: [search, business, load] },
    ...[{ receipt: business.receipt }, { name: 'lookup' }, { ref: business.ref }, { output: [{}] },
      { kind: 'business' }, { operationId: 'PRIVATE' }].map(change => ({ trace: [{ ...search, ...change }, load, business] })),
    ...[{ receipt: undefined }, { receipt: search.operationId }, { ref: search.ref }, { name: 'find_tool' },
      { operationId: search.operationId, receipt: search.operationId }, { kind: 'catalog' }, { kind: undefined }]
      .map(change => ({ trace: [search, load, { ...business, ...change }] })),
  ]) {
    writeFileSync(path, JSON.stringify({ ...result, ...change }))
    reject()
  }
  assert.equal(existsSync(join(root, 'artifacts', 'eval-reports')), false)
})

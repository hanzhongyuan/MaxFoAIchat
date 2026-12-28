// Frozen, read-only archive audit. No responder, report writer, network or whole-run replay.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { buildCase, sample as mixed } from '../../scripts/evals/callmix/index.ts'
import { groups, readData } from '../../scripts/evals/callmix/source.ts'
import { sample as transfer } from '../../scripts/evals/fntransfer/index.ts'
import { cases as workflowCases } from '../../scripts/evals/workflows/index.ts'
import { loadLines } from '../../scripts/evals/dbbench/source.ts'
import { toolRef } from '../../src/harness/tools/catalog.ts'

const root = new URL('../../artifacts/', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n')
const json = path => JSON.parse(read(path))
const reportPath = 'eval-reports/report-fqFdfx/report.'
const report = json(reportPath + 'json')
const markdown = read(reportPath + 'md')
const catalogRef = toolRef({ service: 'local.tools', bindingRef: 'local.tools.lookup', name: 'find_tool', version: '1.0.0' })
const refFor = name => toolRef({ service: 'eval', bindingRef: 'eval-fixture', name, version: '1' })
const direct = report.first
const discover = report.discover.retest
const names = group => group.runs.map(r => r.directory)
// Pin the run directories, never pick the newest run, best score or attempt number.
assert.deepEqual(names(direct), [
  'bfcl-44okQV', 'callmix-JqsrnB', 'retail-RD1rzc', 'dbbench-7403j9', 'dbhard-a9Nz9v',
  'tables-D3CFXJ', 'toolqa-fV9pg9', 'workflows-ieic54', 'planning-6Wn71c', 'ifeval-hqNgwC',
  'coding-GdT8ml', 'dbtransfer-REyxWW', 'fntransfer-6ymO0E', 'retailtransfer-h1I6oV',
  'plantransfer-HuZkSD', 'codetransfer-zZZEjB', 'tabletransfer-i63AKG',
])
assert.deepEqual(names(discover), [
  'bfcl-TYKquZ', 'callmix-h4f9kP', 'retail-8UQCJ4', 'dbbench-ALKLkx', 'dbhard-mcwRKN',
  'tables-C2tHfm', 'toolqa-J9HAGo', 'workflows-V13cwT', 'fntransfer-UeImLn',
  'dbtransfer-4in9Hq', 'retailtransfer-QNpUrO', 'tabletransfer-weQI7k',
])
assert.deepEqual([names(report.retest), names(report.discover.first)], [[], []])
const tableReport = json('eval-reports/report-4Gq9sO/report.json').discover
assert.deepEqual(names(tableReport.first), ['tabletransfer-weQI7k'])
assert.deepEqual(names(tableReport.retest), ['tabletransfer-vS37FP'])

const pct = score => (score * 100).toFixed(2) + '%'
const code = text => '`' + text + '`'
const tableLines = []
function checkMarkdown(group, title, business = false) {
  assert.ok(markdown.includes('## ' + title + '\n'))
  for (const row of [...group.runs, group.totals]) {
    const label = row.directory ? code(row.directory) : '**合计**'
    const values = business
      ? [row.businessPassed, pct(row.businessScore), row.succeededCatalogCalls + ' / ' + row.catalogCalls,
        row.succeededBusinessCalls + ' / ' + row.businessCalls]
      : [row.completed, row.incomplete, row.passed, pct(row.score), row.calls, row.succeededCalls]
    tableLines.push([label, row.total, ...values])
  }
  for (const f of group.runs.flatMap(r => business ? r.businessFailures : r.failures)) {
    tableLines.push([f.number, code(f.id), f.incomplete ? '未完成' : '未通过', f.reason,
      f.succeededCalls + ' / ' + f.calls, code(f.location)])
  }
}
checkMarkdown(direct, '首轮（direct，直接提供工具）')
checkMarkdown(discover, '复测（discover，完整轨迹）')
checkMarkdown(discover, '复测（discover，仅评业务轨迹）', true)
assert.deepEqual(markdown.split('\n').filter(line => /^\| [`*0-9]/u.test(line)),
  tableLines.map(cells => '| ' + cells.join(' | ') + ' |'))

// Direct archives have no businessScore. Only four rows contain any catalog operations.
const irrelevant = readData(groups.irrelevance.questions)
const workflows = workflowCases()
async function businessPass(result, prompt, business) {
  const { id, number, suite, score, answer, trace } = result
  if (trace.length === business.length) return score.passed
  let scenario
  if (suite === 'workflows') {
    scenario = workflows.find(c => c.id === id)
    for (const call of business) {
      const tool = scenario.tools.find(t => t.name === call.name)
      assert.deepEqual(await tool.execute(call.args), call.output)
    }
  } else {
    const sourceId = ({ callmix: mixed, fntransfer: transfer })[suite][number - 1]
    assert.match(sourceId, /^irrelevance_\d+$/u)
    const row = JSON.parse(irrelevant[Number(sourceId.split('_')[1])])
    assert.equal(row.id, sourceId)
    assert.equal(business.length, 0)
    scenario = buildCase(number, row, null)
  }
  assert.equal(scenario.prompt, prompt)
  assert.deepEqual(await scenario.score(answer, trace), score)
  return (await scenario.score(answer, business)).passed
}

function counts(rows) {
  const sum = field => rows.reduce((n, r) => n + Number(r[field]), 0)
  const total = rows.length, incomplete = sum('incomplete'), passed = sum('passed')
  const calls = sum('calls'), catalogCalls = sum('catalogCalls'), businessCalls = calls - catalogCalls
  const businessPassed = sum('businessPassed')
  return { total, completed: total - incomplete, incomplete, passed, score: passed / total,
    calls, succeededCalls: calls, catalogCalls, succeededCatalogCalls: catalogCalls,
    businessCalls, succeededBusinessCalls: businessCalls, businessPassed, businessScore: businessPassed / total,
    turns: sum('turns'), queries: sum('queries'), empty: sum('empty'), loads: catalogCalls - sum('queries') }
}
function checkFields(target, expected, label, keys) {
  for (const key of keys) assert.deepEqual(target[key], expected[key], label + ' ' + key)
}
const common = ['incomplete', 'passed', 'score', 'calls']
const split = ['catalogCalls', 'succeededCatalogCalls', 'businessCalls', 'succeededBusinessCalls',
  'businessPassed', 'businessScore']
const reasonText = { wrong_function: '选错函数', call_count: '调用次数不符', answer_mismatch: '最终结果不符' }
function failures(rows, business) {
  return rows.filter(r => !(business ? r.businessPassed : r.passed)).map(r => {
    const calls = business ? r.businessCalls : r.calls
    const raw = business ? r.businessReason : r.reason
    const reason = r.incomplete ? '未能读取有效答复' : reasonText[raw] ?? raw
    return { id: r.id, number: r.number, location: r.location, incomplete: r.incomplete, reason, calls, succeededCalls: calls }
  })
}

const paired = new Map()
async function audit(group, mode) {
  const all = []
  const metrics = mode === 'discover' ? [...common, ...split] : common
  const reportFields = [...metrics, 'total', 'completed', 'succeededCalls']
  for (const run of group.runs) {
    const { directory, suite } = run
    const base = 'evals/' + directory + '/'
    const summary = json(base + 'summary.json')
    assert.equal(summary.suite, suite)
    assert.equal(summary.attempt, 1)
    const saved = 'succeededCalls' in summary ? [...metrics, 'succeededCalls'] : metrics
    if (summary.deliveryMode) assert.ok('succeededCalls' in summary)
    assert.equal(run.deliveryMode, mode)
    assert.equal(summary.deliveryMode ?? 'direct', mode)
    const rows = [], rounds = [], operations = new Set()
    const files = readdirSync(new URL(base + 'results/', root)).sort()
    assert.equal(files.length, summary.cases.length)
    for (const [i, file] of files.entries()) {
      const number = i + 1, prefix = String(number).padStart(4, '0')
      assert.equal(file, prefix + '.json')
      const location = base + 'results/' + file
      const r = json(location), request = json(base + 'requests/' + prefix + '-01.json')
      const { id, trace, score, incomplete, turns } = r
      const key = suite + '/' + id
      assert.deepEqual([r.suite, r.number, r.attempt, r.deliveryMode ?? 'direct', request.suite, request.id,
        request.turn, request.messages.map(m => m.role)], [suite, number, 1, mode, suite, id, 1, ['user']], key)
      const tools = request.tools.map(t => t.function.name)
      const initial = { number, messages: request.messages }
      if (mode === 'direct') {
        assert.ok(!paired.has(key))
        paired.set(key, { initial, tools })
      } else {
        assert.deepEqual(initial, paired.get(key)?.initial, key)
        assert.deepEqual(tools, ['find_tool'])
        assert.ok(paired.get(key).tools.length > 1 && paired.get(key).tools.includes('find_tool'))
      }
      for (let turn = 1; turn <= turns; turn++) rounds.push(prefix + '-' + String(turn).padStart(2, '0') + '.json')
      const business = [], loaded = new Set(), seen = new Set()
      const definitions = paired.get(key).tools
      let queries = 0, empty = 0
      for (const call of trace) {
        const catalog = call.name === 'find_tool'
        assert.equal(call.status, 'succeeded', key)
        if (mode === 'discover') {
          assert.equal(call.kind, catalog ? 'catalog' : 'business')
          assert.equal(call.ref, catalog ? catalogRef : refFor(call.name))
        }
        if (catalog) {
          assert.equal(call.receipt, undefined)
          if (typeof call.args.query === 'string') {
            assert.ok(Array.isArray(call.output))
            for (const item of call.output) {
              assert.ok(definitions.includes(item.name))
              assert.equal(item.ref, refFor(item.name))
              seen.add(item.ref)
            }
            queries++
            if (!call.output.length) empty++
          } else {
            assert.ok(seen.has(call.args.ref) && call.output.inputSchema)
            assert.equal(call.output.ref, refFor(call.output.name))
            assert.equal(call.args.ref, call.output.ref)
            loaded.add(call.output.ref)
          }
        } else {
          assert.ok(definitions.includes(call.name), key)
          if (mode === 'discover') {
            assert.ok(loaded.has(call.ref))
            assert.equal(call.receipt, call.operationId)
          }
          business.push(call)
        }
        if (!catalog || mode === 'discover') {
          const operation = mode === 'discover' ? call.operationId : call.receipt
          assert.match(operation, /^[0-9a-f]{64}$/u)
          assert.ok(!operations.has(operation))
          operations.add(operation)
        }
      }
      const businessPassed = mode === 'direct'
        ? await businessPass(r, request.messages[0].content, business) : r.businessScore.passed
      const row = { key, id, number, location: 'artifacts/' + location, turns, incomplete, passed: score.passed,
        reason: score.reason, score: Number(score.passed), calls: trace.length, succeededCalls: trace.length,
        queries, empty, catalogCalls: trace.length - business.length, businessCalls: business.length,
        succeededCatalogCalls: trace.length - business.length, succeededBusinessCalls: business.length,
        businessPassed, businessScore: Number(businessPassed), businessReason: r.businessScore?.reason,
        disputedLabel: score.details?.labelsAgree === false }
      checkFields(summary.cases[i], row, key, [...saved, 'number', 'id', 'reason', 'turns',
        ...(mode === 'discover' ? ['businessReason'] : [])])
      if (incomplete) {
        assert.equal(key, 'tabletransfer/tabletransfer-04')
        assert.match(score.reason, /EBUSY/u)
        assert.deepEqual(json(base + 'answers/0004-03.json'), { calls: [{ name: 'read_table', args: {} }] })
        assert.deepEqual([turns, trace.length, business.length, score.passed, businessPassed], [3, 2, 0, false, false])
      }
      rows.push(row)
    }
    for (const part of ['requests/', 'answers/']) assert.deepEqual(readdirSync(new URL(base + part, root)).sort(), rounds)
    checkFields(summary, counts(rows), directory, [...saved, 'total'])
    checkFields(run, counts(rows), directory, reportFields)
    for (const business of mode === 'discover' ? [false, true] : [false]) {
      const list = business ? run.businessFailures : run.failures
      assert.deepEqual(list, failures(rows, business))
    }
    all.push(...rows)
  }
  assert.equal(new Set(all.map(r => r.key)).size, all.length)
  checkFields(group.totals, counts(all), mode, reportFields)
  return all
}

const full = await audit(direct, 'direct')
const second = await audit(discover, 'discover')
const first = second.map(b => full.find(a => a.key === b.key))
const keys = rows => rows.map(r => r.key)
assert.deepEqual(first.filter(r => r.catalogCalls).map(r => r.key),
  ['callmix/task-02', 'workflows/W05', 'workflows/W06', 'fntransfer/fntransfer-03'])
assert.deepEqual(keys(first.filter(r => !r.passed && r.businessPassed)), ['callmix/task-02', 'fntransfer/fntransfer-03'])
for (const rows of [first, second]) assert.deepEqual(keys(rows.filter(r => r.disputedLabel)), ['dbtransfer/dbtransfer-05'])
const { label, table: { table_info: { rows, columns } } } = JSON.parse(loadLines()[15])
const index = field => columns.findIndex(c => c.name === field)
assert.deepEqual(label, ['1.0'])
assert.deepEqual(rows.filter(r => +r[index('Points')] === 51).map(r => +r[index('Try bonus')]), [5])
console.table({ direct120: counts(full), direct80: counts(first), discover80: counts(second) },
  ['total', 'completed', 'passed', 'businessPassed', 'turns', 'calls', 'catalogCalls', 'queries', 'empty', 'loads', 'businessCalls'])
const expected = {
  passed: { 'pass -> pass': 55, 'pass -> fail': 18, 'pass -> incomplete': 1, 'fail -> fail': 6 },
  businessPassed: { 'pass -> pass': 75, 'pass -> incomplete': 1, 'fail -> fail': 4 },
}
for (const field of ['passed', 'businessPassed']) {
  const state = r => r.incomplete ? 'incomplete' : r[field] ? 'pass' : 'fail'
  const matrix = Object.groupBy(first, (a, i) => state(a) + ' -> ' + state(second[i]))
  const changes = Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, v.length]))
  assert.deepEqual(changes, expected[field])
  console.log(field, changes)
  console.log('direct non-pass', keys(first.filter(r => !r[field])))
  console.log('discover non-pass', keys(second.filter(r => !r[field])))
}
console.log('Business call changes', first.flatMap((a, i) => a.businessCalls === second[i].businessCalls
  ? [] : [[a.key, a.businessCalls, second[i].businessCalls]]))

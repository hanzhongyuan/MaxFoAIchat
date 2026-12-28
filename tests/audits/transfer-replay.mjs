// Read-only archive audit, deliberately outside npm test. Requires all six runs and local fixtures.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { isDeepStrictEqual as same } from 'node:util'
import { loadLines } from '../../scripts/evals/dbbench/source.ts'
import { groups, readData } from '../../scripts/evals/callmix/source.ts'
import { load as loadShops } from '../../scripts/evals/retailtransfer/source.ts'

delete process.env.MAXFO_VECTORS_FILE
const revision = process.argv[2] ?? '--archive'
assert.ok(['--archive', '--candidate', '--live'].includes(revision))
const ranker = 'harness/tools/retrieval.ts'
const filesByHash = {
  [ranker]: revision === '--candidate'
    ? 'bfce041f418aa6c7563aa7533837e7cf116549cdc506305a289aa8f5b613be00'
    : 'd0330f4da9cb6ac2a342403f06a40cca93007e2d08f19ff574d84147e4bc5a47',
  'harness/tools/catalog.ts': 'b5df5267d8b4578ce5fed5589b59555cd7bc7bc25b0f18d622ae412a105c1329',
  'harness/rag/index.ts': '724a9995bc65d3af73dacd0615785331d471403420937d01003c5892697be742',
  'harness/rag/rank.ts': 'a8cad8d75ced52e30e2c0cdaeeb22a66fd7bf6432f62485b263517c0ee8e8470',
  'host/embeddings.ts': 'e9f292862c4345616b8b9951de4f03f71730144e05dba3f68d508a2e39c231bb',
}
const sha = data => createHash('sha256').update(data).digest('hex')
const fromRoot = path => new URL('../../' + path, import.meta.url)
if (revision !== '--live') {
  const sources = new Map()
  for (const [path, digest] of Object.entries(filesByHash)) {
    const file = fromRoot('src/' + path)
    let source = readFileSync(file, 'utf8')
    if (sha(source) !== digest) {
      source = readFileSync(fromRoot('artifacts/verification/discovery-QyHxYP/' + digest + '.source'), 'utf8')
    }
    assert.equal(sha(source), digest, path)
    sources.set(file.href, source)
  }
  registerHooks({
    load(url, context, next) {
      if (!sources.has(url)) return next(url, context)
      return { format: 'module-typescript', shortCircuit: true, source: sources.get(url) }
    },
  })
}
console.log(revision, revision === '--live' ? sha(readFileSync(fromRoot('src/' + ranker))) : filesByHash[ranker])
const { runEvaluation } = await import('../../scripts/evals/engine.ts')
const runs = {
  direct: ['dbtransfer-REyxWW', 'fntransfer-6ymO0E', 'retailtransfer-h1I6oV'],
  discover: ['dbtransfer-4in9Hq', 'fntransfer-UeImLn', 'retailtransfer-QNpUrO'],
}
const tables = loadLines()
const shops = loadShops()
const functions = ['multiple_18', 'parallel_multiple_100', 'irrelevance_8',
  'parallel_6', 'multiple_19', 'parallel_multiple_101']
const queries = [
  [2, 'Drivers', 'list', 'Drivers', 'contains', 'jimmy'],
  [4, 'Floors', 'list', 'Name', '=', 'Capitol Square'],
  [13, 'Touchdowns', 'min', 'Points', '=', 11],
  [14, 'Crowd', 'max', 'Home team score', '=', '13.17 (95)'],
  [16, 'Try bonus', 'sum', 'Points', '=', 51],
  [18, 'Bronze', 'max', 'Silver', '<', 0],
]

// These checks are specific to the recorded actions. They do not reuse the graders' comparison
// functions or attempt to accept every possible alternative answer.
function database(i, result, calls) {
  const [line, column, operation, field, op, value] = queries[i]
  const { label, table: { table_info: { rows, columns } } } = JSON.parse(tables[line - 1])
  const index = name => columns.findIndex(c => c.name === name)
  const selected = rows.filter(row => {
    const v = row[index(field)]
    return op === 'contains' ? v.toLowerCase().includes(value) : op === '<' ? Number(v) < value : v === String(value)
  }).map(row => row[index(column)])
  assert.equal(selected.length, line === 18 ? 0 : 1)
  const numbers = selected.map(v => Number(v.replaceAll(',', '')))
  const values = operation === 'list' ? selected : !numbers.length ? [] :
    [operation === 'sum' ? numbers.reduce((a, b) => a + b, 0) :
      operation === 'min' ? Math.min(...numbers) : Math.max(...numbers)]
  const args = { column, operation, filters: [{ column: field, op, value }] }
  assert.ok(same(calls.map(({ name, args, output }) => ({ name, args, output })),
    [{ name: 'db_select', args, output: { values, truncated: false } }]), result.id)
  const norm = v => Number.isFinite(Number(v)) ? Number(v) : v
  const target = line === 2 ? selected[0].split('\\n')[0] : values.length ? norm(values[0]) : 'none'
  const answer = JSON.parse(result.answer)
  assert.ok(Array.isArray(answer) && answer.length === 1)
  assert.equal(label.length, 1)
  const passed = norm(answer[0]) === target, original = norm(answer[0]) === norm(label[0])
  assert.deepEqual(result.score.details, { queryMatch: true, recomputedAnswerMatch: passed,
    originalLabelMatch: original, labelsAgree: target === norm(label[0]) })
  if (line === 16) assert.deepEqual([label[0], target], ['1.0', 5])
  return { passed, original }
}

function functionsMatch(i, calls) {
  const id = functions[i], split = id.lastIndexOf('_')
  const group = groups[id.slice(0, split)], row = Number(id.slice(split + 1))
  assert.equal(JSON.parse(readData(group.questions)[row]).id, id)
  const key = group.answers && JSON.parse(readData(group.answers)[row])
  if (key) assert.equal(key.id, id)
  const expected = key?.ground_truth ?? []
  // All recorded calls even follow source order and match literal options without fuzzy comparison.
  assert.equal(calls.length, expected.length)
  for (const [j, entry] of expected.entries()) {
    const [[name, options]] = Object.entries(entry)
    const call = calls[j]
    assert.equal(call.name, name.replaceAll('.', '_'))
    assert.deepEqual(Object.keys(call.args).sort(), Object.keys(options).sort())
    for (const [field, allowed] of Object.entries(options)) assert.ok(allowed.includes(call.args[field]), id)
    assert.deepEqual(call.output, { simulated: true, recorded: true })
  }
}

function retail(i, result, calls, discover) {
  const { task, orders, user } = shops[i]
  assert.equal(task.id, result.id)
  const write = c => /^(cancel_|modify_|return_|exchange_)/u.test(c.name)
  const actual = calls.filter(write).map(c => [c.name, c.args])
  const expected = task.evaluation_criteria.actions.filter(write).map(c => [c.name, c.arguments])
  assert.ok(same(actual, expected), result.id)
  const inspected = calls.filter(c => c.name === 'get_order_details').map(c => c.args.order_id)
  assert.ok(same(inspected.sort(), orders.map(o => o.order_id).sort()), result.id)
  const errors = calls.filter(c => c.output?.error)
  assert.equal(errors.length, discover && task.id === '55' ? 1 : 0)
  if (errors.length) {
    assert.equal(errors[0], calls[0])
    assert.equal(calls[0].name, 'find_user_id_by_email')
    assert.equal(calls[1].name, 'find_user_id_by_email')
    assert.equal(calls[0].output.error, 'Customer not found.')
    assert.ok(calls[1].output === user.user_id && calls[0].args.email !== calls[1].args.email)
    assert.ok(calls.slice(0, 2).every(c => task.user_scenario.instructions.known_info.includes(c.args.email)))
  }
  return actual.length
}

const pairs = new Map(), receipts = new Map()
const overlap = { catalog: 0, business: 0 }
const changes = [], changedPackets = []
// In comparison modes, allow only differences in directory search hits and their exact echoes in
// later requests. Fail if an operation, a business response, a loaded tool or a score changes.
function compareResult(saved, actual, location) {
  const echoes = new Map()
  if (revision === '--archive') {
    assert.ok(same(saved, actual), location)
    return echoes
  }
  const { trace, ...rest } = actual, { trace: prior, ...before } = saved
  assert.ok(same(rest, before) && prior.length === trace.length, location)
  for (const [index, call] of trace.entries()) {
    if (same(call, prior[index])) continue
    const { output, ...entry } = call, { output: oldOutput, ...oldEntry } = prior[index]
    assert.ok(call.name === 'find_tool' && 'query' in call.args && same(entry, oldEntry), location)
    const names = hits => hits.map(hit => hit.name)
    changes.push({ location, index, before: names(oldOutput), after: names(output) })
    const content = output => JSON.stringify({ status: 'succeeded', output })
    echoes.set(content(oldOutput), content(output))
  }
  return echoes
}
function compareRequest(saved, actual, echoes, location) {
  if (same(saved, actual)) return
  const messages = saved.messages.map(m => m.role === 'tool' && echoes.has(m.content)
    ? { ...m, content: echoes.get(m.content) } : m)
  assert.ok(echoes.size && same({ ...saved, messages }, actual), location)
  changedPackets.push(location)
}
const totals = []
for (const [mode, directories] of Object.entries(runs)) {
  const discover = mode === 'discover', ids = new Set()
  const aggregate = { mode, suite: 'all' }
  for (const directory of directories) {
    const suite = directory.split('-')[0]
    const { cases } = await import('../../scripts/evals/' + suite + '/index.ts')
    const scenarios = cases()
    const root = new URL('../../artifacts/evals/' + directory + '/', import.meta.url)
    const read = path => JSON.parse(readFileSync(new URL(path, root), 'utf8').replace(/^\uFEFF/u, ''))
    const summary = read('summary.json')
    const files = [], results = []
    const stats = { mode, suite, total: scenarios.length, turns: 0, queries: 0, empty: 0, loads: 0,
      business: 0, writes: 0, fullPass: 0, businessPass: 0, originalFull: 0, originalBusiness: 0 }
    for (const [i, item] of scenarios.entries()) {
      const number = i + 1, prefix = String(number).padStart(4, '0')
      const path = 'results/' + prefix + '.json'
      results.push(prefix + '.json')
      const exchanges = []
      const actual = await runEvaluation(suite, item, async packet => {
        const filename = prefix + '-' + String(packet.turn).padStart(2, '0') + '.json'
        files.push(filename)
        const reply = read('answers/' + filename)
        exchanges.push({ packet, filename, reply })
        return reply
      }, { deliveryMode: mode })
      // The engine catches responder errors. Check the full replay outside its callback.
      const echoes = compareResult(read(path), { attempt: 1, number, incomplete: false, deliveryMode: mode, ...actual },
        directory + '/' + path)
      assert.ok(actual.answer.trim() && same(exchanges.at(-1).reply, { answer: actual.answer }), item.id)
      assert.equal(exchanges.length, actual.turns)
      const proposals = []
      for (const [j, { packet, filename, reply }] of exchanges.entries()) {
        compareRequest(read('requests/' + filename), packet, echoes, directory + '/requests/' + filename)
        const visible = packet.tools.map(t => t.function.name)
        if (j === 0) {
          const initial = discover ? [] : item.tools.map(t => t.name)
          assert.deepEqual(visible.sort(), ['find_tool', ...initial].sort())
        }
        if (j < exchanges.length - 1) {
          assert.deepEqual(Object.keys(reply), ['calls'])
          for (const call of reply.calls) assert.ok(visible.includes(call.name), filename)
          proposals.push(...reply.calls)
        }
      }
      const { id, trace, score, turns } = actual
      assert.ok(same(proposals, trace.map(({ name, args }) => ({ name, args }))), id)
      const found = new Set(), loaded = new Set(), business = []
      for (const call of trace) {
        assert.equal(call.status, 'succeeded')
        const op = discover ? call.operationId : call.receipt
        if (op) {
          assert.match(op, /^[a-f0-9]{64}$/u)
          assert.ok(!ids.has(op))
          ids.add(op)
          if (!discover) receipts.set(op, call.name)
          else if (receipts.has(op)) {
            assert.notEqual(receipts.get(op), call.name)
            overlap[call.kind]++
          }
        }
        if (call.name === 'find_tool') {
          assert.equal(call.receipt, undefined)
          if ('query' in call.args) {
            stats.queries++
            if (!call.output.length) stats.empty++
            for (const hit of call.output) found.add(hit.ref)
          } else {
            stats.loads++
            assert.ok(found.has(call.args.ref) && call.output.ref === call.args.ref)
            loaded.add(call.args.ref)
          }
        } else {
          assert.ok(call.receipt && call.receipt === op)
          if (discover) assert.ok(loaded.has(call.ref))
          business.push(call)
        }
      }
      let passed = true, original = true
      if (suite === 'dbtransfer') ({ passed, original } = database(i, actual, business))
      else if (suite === 'fntransfer') functionsMatch(i, business)
      else stats.writes += retail(i, actual, business, discover)
      const countOK = suite !== 'fntransfer' || trace.length === business.length
      const projected = await item.score(actual.answer, business)
      assert.equal(projected.passed, passed)
      assert.equal(score.passed, countOK && passed)
      if (discover) {
        assert.deepEqual(actual.businessScore, projected)
        assert.ok(same(pairs.get(id), [item.prompt, passed, original]), id)
      } else pairs.set(id, [item.prompt, passed, original])
      const n = business.length, catalog = trace.length - n
      assert.deepEqual(summary.cases[i], { number, id, turns, calls: trace.length, succeededCalls: trace.length,
        passed: score.passed, score: Number(score.passed), incomplete: false, reason: score.reason,
        ...(discover && { catalogCalls: catalog, succeededCatalogCalls: catalog, businessCalls: n,
          succeededBusinessCalls: n, businessPassed: passed, businessScore: Number(passed), businessReason: projected.reason }) })
      stats.turns += turns
      stats.business += n
      stats.fullPass += Number(countOK && passed)
      stats.businessPass += Number(passed)
      stats.originalFull += Number(countOK && original)
      stats.originalBusiness += Number(original)
    }
    for (const folder of ['requests', 'answers', 'results']) {
      assert.deepEqual(readdirSync(new URL(folder + '/', root)).filter(f => f.endsWith('.json')).sort(),
        folder === 'results' ? results : files)
    }
    const { total, fullPass: passed, businessPass, business, queries, loads } = stats
    const catalog = queries + loads, calls = catalog + business
    assert.equal(summary.cases.length, total)
    assert.deepEqual(summary, { suite, attempt: 1, deliveryMode: mode, total, passed, incomplete: 0,
      score: passed / total, calls, succeededCalls: calls, cases: summary.cases,
      ...(discover && { catalogCalls: catalog, succeededCatalogCalls: catalog, businessCalls: business,
        succeededBusinessCalls: business, businessPassed: businessPass, businessScore: businessPass / total }) })
    totals.push(stats)
    for (const [key, value] of Object.entries(stats)) {
      if (typeof value === 'number') aggregate[key] = (aggregate[key] ?? 0) + value
    }
  }
  totals.push(aggregate)
}
assert.equal(pairs.size, 16)
console.table(totals)
console.log('Discovery operation IDs shared with direct receipts (different tool names)', overlap)
console.log(JSON.stringify({ changes, changedPackets }, null, 2))

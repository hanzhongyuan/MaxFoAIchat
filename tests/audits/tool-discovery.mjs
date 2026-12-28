// Deliberately outside npm test. This read-only audit needs the original, local run archives.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const mode = process.argv[2] ?? '--compare'
assert.ok(['--compare', '--legacy-replay', '--mcp', '--new-run',
  '--formsword', '--formsword-mcp', '--formsword-vectors', '--wordwise', '--wordwise-mcp', '--wordwise-vectors',
  '--live', '--live-mcp', '--live-vectors'].includes(mode))
const live = mode.startsWith('--live')
const pinned = mode.startsWith('--formsword') || mode.startsWith('--wordwise')
const recent = live || pinned
delete process.env.MAXFO_VECTORS_FILE
const fromRoot = path => new URL('../../' + path, import.meta.url)
const read = path => readFileSync(fromRoot(path), 'utf8')
const json = path => JSON.parse(read(path))
const sha = text => createHash('sha256').update(text).digest('hex')

// Revert only the two reviewed edits in memory. Never execute proposals or stored answers.
// Pin the retrieval code by digest. Later changes can use a byte-identical local snapshot.
const frozen = new Map()
function snapshot(path, digest) {
  let text = read(path)
  if (sha(text) !== digest) text = read('artifacts/verification/discovery-QyHxYP/' + digest + '.source')
  assert.equal(sha(text), digest, 'Unavailable snapshot: ' + path)
  frozen.set(fromRoot(path).href, text)
  return text
}
snapshot('src/harness/tools/catalog.ts', '1d3337c8bd4659ea501797bd5da8559c820ecbbf25ca5ab0cda7fa249ae3a631')
snapshot('src/harness/rag/rank.ts', 'a8cad8d75ced52e30e2c0cdaeeb22a66fd7bf6432f62485b263517c0ee8e8470')
snapshot('src/harness/rag/index.ts', '724a9995bc65d3af73dacd0615785331d471403420937d01003c5892697be742')
snapshot('src/harness/mcp/index.ts', 'd4862a024a53775d981b0d54494320257a721f71764f831d8bb1dfb7ca0f87c6')
function pin(file, after, before, reverse) {
  const path = 'src/host/' + file
  const text = snapshot(path, after)
  const original = reverse(text)
  assert.equal(sha(original), before, 'Baseline mismatch: ' + path)
  frozen.set(fromRoot(path).href + (mode === '--legacy-replay' ? '' : '?before'), original)
}
pin('embeddings.ts', 'e9f292862c4345616b8b9951de4f03f71730144e05dba3f68d508a2e39c231bb',
  'c40334efe24cf5cce3ae1bab08e12b46e3480ce1d94e994da63c4a8240ff0526', text => text
    .replace(' sheet 数据表 数据库 database db', ' sheet')
    .replace("  '行记录 记录 record records row rows',\n", '')
    .replace(' retrieve query select', ' retrieve')
    .replace(' view 查询 query select', ' view'))
pin('connectors.ts', 'a06c7a072f6dd546939cc6693fad5d3281ed116c67a16902fa179af7585bdcbf',
  '7eb62b2da9d4533627d711a61926db80eeaacb0ed9dc98ede23a1146e142ce91', text => text
    .replace("import { embed } from './embeddings.ts'\n\n", '')
    .replace('      embed,\n', ''))
const ranker = 'src/harness/tools/retrieval.ts'
const frozenRanker = mode.startsWith('--wordwise')
  ? 'd0330f4da9cb6ac2a342403f06a40cca93007e2d08f19ff574d84147e4bc5a47'
  : 'e418aa03d51ce2658b984d18b8cd1f662ba030556a136748400e6b7be670bbf0'
const encoderUrl = fromRoot('src/host/embeddings.ts').href
if (pinned) {
  snapshot('src/harness/tools/catalog.ts', 'b5df5267d8b4578ce5fed5589b59555cd7bc7bc25b0f18d622ae412a105c1329')
  snapshot('src/harness/mcp/index.ts', '450795f9d52ce4d780750b3e6991b6d281bcf7e9ca99fa38d2830ce1c104752e')
  snapshot(ranker, frozenRanker)
} else if (live) {
  // The active side always imports disk files unmodified. Keep only explicitly named
  // baseline modules in the hook. Validate the control side against all archived hits.
  for (const url of frozen.keys()) if (!url.endsWith('?before')) frozen.delete(url)
}
registerHooks({
  load(url, context, next) {
    const key = pinned && url.startsWith(encoderUrl + '?test=') ? encoderUrl : url
    if (!frozen.has(key)) return next(url, context)
    return { format: 'module-typescript', shortCircuit: true, source: frozen.get(key) }
  },
})
const { ToolManager } = await import('../../src/harness/tools/index.ts')
const { rankHybrid } = await import('../../src/harness/rag/index.ts')

if (mode === '--legacy-replay') {
  process.argv.push('--replay-archive')
  await import('../eval-integrity-extra.test.ts')
} else {
  const before = await import('../../src/host/embeddings.ts?before')
  const after = await import('../../src/host/embeddings.ts')
  for (const encoder of [before, after]) assert.equal(encoder.embeddingInfo().kind, 'builtin')
  if (mode.endsWith('mcp')) {
    if (!recent) await checkMcp('before', (await import('../../src/host/connectors.ts?before')).HostConnectors, before.embed)
    await checkMcp('after', (await import('../../src/host/connectors.ts')).HostConnectors, after.embed)
    await checkHost()
  } else if (mode.endsWith('vectors')) {
    const { auditVectors } = await import('./tool-vectors.mjs')
    await auditVectors(after, encoder => compare(before, encoder))
  } else {
    console.log(JSON.stringify(await compare(before, after), null, 2))
    if (mode === '--new-run') await replayDbHard()
  }
}

async function replayDbHard() {
  const { cases } = await import('../../scripts/evals/dbhard/index.ts')
  const { runEvaluation } = await import('../../scripts/evals/engine.ts')
  const path = 'artifacts/evals/dbhard-B2lGd4/'
  const summary = json(path + 'summary.json')
  const counts = { packets: 0, results: 0, receipts: 0, firstChoice: 0, reads: 0, writes: 0 }
  for (const [i, scenario] of cases().entries()) {
    const key = String(i + 1).padStart(4, '0')
    const { attempt, number, deliveryMode, incomplete, ...saved } = json(path + 'results/' + key + '.json')
    assert.deepEqual([attempt, number, deliveryMode, incomplete], [1, i + 1, 'discover', false])
    const result = await runEvaluation('dbhard', scenario, async packet => {
      const name = key + '-' + String(packet.turn).padStart(2, '0') + '.json'
      assert.ok(isDeepStrictEqual(packet, json(path + 'requests/' + name)), 'Request mismatch: ' + name)
      counts.packets++
      return json(path + 'answers/' + name)
    }, { deliveryMode })
    assert.ok(isDeepStrictEqual(result, saved), 'Result mismatch: ' + key)
    assert.equal(result.score.passed, true)
    assert.equal(result.businessScore.passed, true)
    const business = result.trace.filter(t => t.kind === 'business')
    const lookup = result.trace.find(t => t.kind === 'catalog' && t.args.query?.trim())
    if (lookup.output[0]?.name === business[0].name) counts.firstChoice++
    for (const call of business) {
      assert.ok(call.status === 'succeeded' && call.receipt && call.receipt === call.operationId)
      counts.receipts++
      if (call.name === 'db_select') counts.reads++
      else counts.writes++
    }
    counts.results++
  }
  assert.equal(counts.results, summary.total)
  assert.equal(counts.receipts, summary.businessCalls)
  console.log({ comparison: 'dbhard-B2lGd4', ...counts })
}

async function compare(before, after) {
  const report = json('artifacts/eval-reports/report-C3CsZn/report.json')
  const oldRun = 'artifacts/evals/dbhard-mcwRKN/'
  const newRun = 'artifacts/evals/dbhard-B2lGd4/'
  const stats = {}
  const activeSha256 = live ? sha(read(ranker)) : pinned ? frozenRanker : undefined
  // A deliberately small stress test. No catalogue in this sample offers these operations.
  const probes = ['query DNS', 'select font', 'database backup', 'record audio', 'volcanology']
  // Keep these variants separate from the original four-query comparison.
  if (recent && !mode.endsWith('vectors')) {
    probes.push('select a font', 'DNS lookup query', '查询星座 搜索', 'record an audio clip')
  }
  const negatives = Object.fromEntries(probes.map(q => [q, {
    before: 0, after: 0, uniqueBefore: 0, uniqueAfter: 0, tools: new Set(),
  }]))
  const distinct = new Set()
  const positive = { before: 0, after: 0, trials: 0 }
  const shortDb = { before: 0, after: 0, trials: 0 }
  const tableQueries = new Map()
  const changes = []
  const delayed = []
  const observed = []
  for (const run of report.discover.retest.runs) {
    const direct = report.first.runs.find(row => row.suite === run.suite)
    for (const item of [run, direct]) assert.match(item.directory, /^[a-z]+-[a-zA-Z0-9]{6}$/u)
    if (mode === '--new-run' && run.suite !== 'dbhard') continue
    const path = mode === '--new-run' ? newRun : 'artifacts/evals/' + run.directory + '/'
    const summary = json(path + 'summary.json')
    assert.equal(summary.total, run.total)
    const s = stats[run.suite] = { cases: 0, queries: 0, browse: 0, before: 0, after: 0,
      changed: 0, topChanged: 0, removed: 0, firstCovered: [0, 0], allCovered: [0, 0],
      priorCoverage: [0, 0], usedCases: 0, catalog: 0, business: 0, turns: 0 }
    for (let i = 1; i <= run.total; i++) {
      const number = String(i).padStart(4, '0')
      const directPacket = json('artifacts/evals/' + direct.directory + '/requests/' + number + '-01.json')
      const packet = json(path + 'requests/' + number + '-01.json')
      const saved = json(path + 'results/' + number + '.json')
      assert.equal(saved.id, directPacket.id)
      assert.ok(isDeepStrictEqual(packet.messages, directPacket.messages), saved.id + ': different prompt')
      if (mode === '--new-run') {
        const original = json(oldRun + 'requests/' + number + '-01.json')
        assert.ok(isDeepStrictEqual(original, packet), saved.id + ': first packet changed')
      }
      const catalogue = directPacket.tools.map(t => t.function).filter(t => t.name !== 'find_tool')
      const signature = sha(JSON.stringify(catalogue.map(t => [t.name, t.description])))
      const unique = !distinct.has(signature)
      distinct.add(signature)
      const needed = new Set(saved.trace.filter(t => t.kind === 'business').map(t => t.name))
      if (needed.size) s.usedCases++
      const queries = saved.trace.filter(t => t.kind === 'catalog' && typeof t.args.query === 'string')
      s.cases++
      s.turns += saved.turns
      s.catalog += saved.trace.filter(t => t.kind === 'catalog').length
      s.business += saved.trace.filter(t => t.kind === 'business').length
      const answers = []
      for (const [version, encoder] of [['before', before], ['after', after]]) {
        const db = new SqliteStore(':memory:')
        try {
          const ctx = { actorId: 'auditor', taskId: saved.id, runId: version, main: true }
          const rank = recent && version === 'before' ? (q, visible) => rankHybrid(visible.map(t => ({
            id: t.ref, text: [t.name, t.description, t.service].join(' '),
          })), q, { embed: encoder.embed }).map(hit => hit.id) : undefined
          const manager = new ToolManager(db, { embed: encoder.embed, maxRetries: 0,
            rank,
            authorize: (actual, tool) => actual.actorId === ctx.actorId && actual.main && tool.effect === 'read' })
          for (const { name, description, parameters } of catalogue) {
            manager.register({ name, description, service: 'eval', bindingRef: 'eval-fixture',
              version: '1', effect: 'read', inputSchema: parameters, execute: () => assert.fail('business invocation') })
          }
          const [lookup] = manager.definitions(ctx)
          const results = []
          for (const [index, query] of queries.entries()) {
            const call = await manager.execute(ctx, { id: 'lookup-' + index, ref: lookup.ref, args: query.args })
            assert.equal(call.status, 'succeeded')
            assert.ok(Array.isArray(call.output) && call.output.every(tool => !('inputSchema' in tool)))
            if (version === (mode === '--new-run' ? 'after' : 'before')) {
              assert.ok(isDeepStrictEqual(call.output, query.output), saved.id + ': lookup ' + index)
            }
            results.push(call.output.map(tool => tool.name))
          }
          answers.push(results)
          if (version === 'after') observed.push([run.suite, number, results])
          assert.deepEqual(manager.search({ ...ctx, actorId: 'other' }, ''), [])
          assert.deepEqual(manager.search({ ...ctx, main: false }, ''), [])
          assert.deepEqual(manager.search(ctx, 'query', { service: 'other' }), [])
          for (const q of probes) {
            const hits = manager.search(ctx, q)
            if (hits.length) negatives[q][version]++
            if (hits.length && unique) negatives[q][version === 'before' ? 'uniqueBefore' : 'uniqueAfter']++
            if (version === 'after') for (const hit of hits) negatives[q].tools.add(hit.name)
          }
          if (['dbbench', 'dbhard'].includes(run.suite)) {
            if (version === 'before') shortDb.trials++
            if (manager.search(ctx, '查询数据库')[0]?.name === 'db_select') shortDb[version]++
            for (const q of ['query database rows', '查询数据库行记录']) {
              if (version === 'before') positive.trials++
              if (manager.search(ctx, q)[0]?.name === 'db_select') positive[version]++
            }
          }
          assert.deepEqual(manager.selected(ctx), [])
        } finally { db.close() }
      }
      for (const [index, query] of queries.entries()) {
        const [a, b] = answers.map(side => side[index])
        if (!query.args.query.trim()) { assert.deepEqual(a, b); s.browse++; continue }
        s.queries++
        if (a.length) s.before++
        if (b.length) s.after++
        if (!isDeepStrictEqual(a, b)) {
          s.changed++
          if (run.suite !== 'dbhard') changes.push({ suite: run.suite, number, lookup: index + 1,
            before: a, after: b, used: [...needed] })
        }
        if (a.length && a[0] !== b[0]) s.topChanged++
        s.removed += a.filter(name => !b.includes(name)).length
        if (run.suite === 'dbhard') {
          const q = query.args.query
          const entry = tableQueries.get(q) ?? { count: 0, before: a, after: b }
          assert.deepEqual([entry.before, entry.after], [a, b])
          entry.count++
          tableQueries.set(q, entry)
        }
      }
      const first = queries.findIndex(q => q.args.query.trim())
      if (first >= 0 && needed.size) answers.forEach((side, version) => {
        if ([...needed].every(name => side[first].includes(name))) s.firstCovered[version]++
        const retrieved = new Set(side.flatMap((names, i) => queries[i].args.query.trim() ? names : []))
        if ([...needed].every(name => retrieved.has(name))) s.allCovered[version]++
      })
      // A later search cannot supply a reference to a previous definition load.
      // Include actual browsing here, since it also disclosed references to the model.
      if (needed.size) answers.forEach((side, version) => {
        const visible = new Set()
        const missing = new Set()
        let index = 0
        for (const step of saved.trace.filter(t => t.kind === 'catalog')) {
          if (typeof step.args.query === 'string') {
            for (const name of side[index++]) visible.add(name)
          } else if (!visible.has(step.output.name)) missing.add(step.output.name)
        }
        if (!missing.size) s.priorCoverage[version]++
        else delayed.push({ suite: run.suite, number, version, missing: [...missing] })
      })
    }
    assert.deepEqual([s.catalog, s.business], [summary.catalogCalls, summary.businessCalls])
  }
  const sum = key => Object.values(stats).reduce((n, row) => n + row[key], 0)
  const pair = key => [0, 1].map(i => Object.values(stats).reduce((n, row) => n + row[key][i], 0))
  const totals = Object.fromEntries(['cases', 'queries', 'browse', 'before', 'after',
    'changed', 'topChanged', 'removed', 'usedCases'].map(key => [key, sum(key)]))
  if (live) assert.equal(sha(read(ranker)), activeSha256, 'Ranker changed during replay')
  return {
    mode, activeSha256, resultsSha256: sha(JSON.stringify(observed)), distinct: distinct.size,
    words: [before, after].map(x => x.embeddingInfo().words),
    totals: { ...totals, firstCovered: pair('firstCovered'), allCovered: pair('allCovered'),
      priorCoverage: pair('priorCoverage') }, stats,
    tableQueries: Object.fromEntries(tableQueries), changes, delayed, positive, shortDb,
    negatives: Object.fromEntries(Object.entries(negatives).map(([q, row]) => [q, { ...row, tools: [...row.tools] }])),
  }
}

async function checkMcp(version, HostConnectors, embed) {
  const { startServer } = await import('../fixtures/mcp/network.ts')
  const api = await startServer()
  const db = new SqliteStore(':memory:')
  const host = new HostConnectors(db, 'owner')
  try {
    const ctx = { actorId: 'planner', taskId: 'active', runId: version, main: true }
    host.configure([{ id: 'warehouse', url: api.url, actors: [ctx.actorId], serverName: 'fixture', tools: ['inspect'] }])
    const tools = new ToolManager(db, { embed, authorize: (actual, tool) =>
      actual.actorId === ctx.actorId && actual.main && tool.effect === 'read' })
    host.bind(tools, ctx, () => true)
    const [lookup] = tools.definitions(ctx)
    const find = async (id, query) => {
      const result = await tools.execute(ctx, { id, ref: lookup.ref, args: { query } })
      assert.equal(result.status, 'succeeded')
      assert.ok(Array.isArray(result.output) && result.output.every(t => !('inputSchema' in t)))
      return result.output.map(t => t.name)
    }
    assert.deepEqual(await find('cold', 'checklist'), [])
    assert.equal(api.calls.length, 0)
    assert.deepEqual(await host.refresh({ ...ctx, taskId: 'earlier' }), [{ service: 'warehouse', count: 1 }])
    assert.deepEqual(host.search(ctx).map(t => [t.name, t.availability]), [['inspect', 'verify']])
    assert.deepEqual(host.search({ ...ctx, actorId: 'other' }), [])
    assert.deepEqual(host.search({ ...ctx, main: false }), [])
    assert.deepEqual(host.search(ctx, 'checklist', 'other'), [])
    const prior = api.calls.length
    const crossTask = await find('cross', 'checklist')
    const recheck = api.calls.slice(prior).map(row => row.method)
    const localized = await find('cached', 'checklist')
    assert.equal(api.calls.length, prior + recheck.length)
    const direct = await find('exact', 'inspect')
    const broad = await find('irrelevant', 'query DNS')
    // Repeat the out-of-domain request before this separate task has a verified session.
    const other = { ...ctx, taskId: 'broad-only' }
    const fresh = new ToolManager(db, { embed, authorize: (actual, tool) =>
      actual.actorId === other.actorId && actual.main && tool.effect === 'read' })
    host.bind(fresh, other, () => true)
    const [search] = fresh.definitions(other)
    const start = api.calls.length
    const miss = await fresh.execute(other, { id: 'first-query', ref: search.ref, args: { query: 'query DNS' } })
    const noiseRPC = api.calls.slice(start).map(row => row.method)
    assert.equal(miss.status, 'succeeded')
    assert.deepEqual(miss.output.map(t => t.name), broad)
    if (!recent) {
      assert.deepEqual(broad, version === 'after' ? ['inspect'] : [])
      assert.deepEqual(noiseRPC, recheck)
    } else if (pinned) {
      assert.deepEqual(broad, [])
      assert.deepEqual(noiseRPC, [])
    }
    assert.deepEqual(crossTask, version === 'after' ? ['inspect'] : [])
    assert.deepEqual(localized, crossTask)
    assert.deepEqual(direct, ['inspect'])
    assert.deepEqual(tools.selected(ctx), [])
    host.configure([])
    assert.deepEqual(await find('revoked', 'checklist'), [])
    assert.deepEqual(await find('revoked-exact', 'inspect'), [])
    assert.ok(api.calls.every(row => row.method !== 'tools/call' && !/checklist|query DNS/.test(JSON.stringify(row.rpc))))
    console.log({ version, crossTask, recheck, localized, direct, broad, noiseRPC, totalRPC: api.calls.length })
  } finally { host.close(); db.close(); await api.close() }
}

// Drive the actual desktop assembly. Only the model response is scripted.
async function checkHost() {
  const { startServer } = await import('../fixtures/mcp/network.ts')
  const { Intelligence } = await import('../../src/host/intelligence.ts')
  const api = await startServer()
  const db = new SqliteStore(':memory:')
  const actors = ['planner', 'peer', 'manager', 'disabled']
  const packets = []
  const brain = new Intelligence(db, {
    accountId: 'owner', deviceId: 'desk', memory: async () => [],
    settings: () => ({ workspace: '', notifications: false, retryCount: 0, retentionDays: 1, skillDepth: 5,
      model: { provider: 'local', model: 'fixture', endpoint: 'http://127.0.0.1:1/v1', effort: 'default', roles: ['chat'] } }),
    agents: () => actors.map(id => ({ id, name: id, ownerId: 'owner', ownerName: 'owner', role: 'assistant',
      manager: id === 'manager', shared: false })),
    canRun: id => id !== 'disabled',
    modelPort: { fetch: async (_, init) => {
      const { messages, tools = [] } = JSON.parse(init.body)
      const last = messages.at(-1)
      const names = tools.map(t => t.function.name)
      const result = last.role === 'tool' ? JSON.parse(last.content) : undefined
      packets.push({ names, result })
      const use = !result && names.includes('find_tool')
      const message = use ? { role: 'assistant', content: null, tool_calls: [{
        id: 'lookup', type: 'function', function: { name: 'find_tool', arguments: JSON.stringify({ query: 'checklist' }) },
      }] } : { role: 'assistant', content: 'done' }
      return Response.json({ choices: [{ message, finish_reason: use ? 'tool_calls' : 'stop' }] })
    } },
  })
  try {
    await brain.start()
    brain.connectors.configure([{ id: 'warehouse', url: api.url, actors: ['planner'], serverName: 'fixture', tools: ['inspect'] }])
    const refresh = await brain.connectors.refresh({ actorId: 'planner', taskId: 'earlier', runId: 'cache', main: true })
    assert.deepEqual(refresh, [{ service: 'warehouse', count: 1 }])
    const roles = [
      ['owner', {}, 'inspect'], ['other-actor', { actorId: 'peer' }, 'empty'],
      ['group', { scopeId: 'group' }, 'empty'], ['isolated', { isolated: true }, 'none'],
      ['private', { privateOnly: true }, 'none'], ['manager', { actorId: 'manager' }, 'denied'],
      ['disabled', { actorId: 'disabled' }, 'denied'], ['revoked', {}, 'empty'],
    ]
    for (const [requestId, filter, expected] of roles) {
      if (requestId === 'revoked') brain.connectors.configure([])
      packets.length = 0
      const prior = api.calls.length
      const answer = brain.answer({ actorId: 'planner', scopeId: 'owner', prompt: 'checklist', requestId, ...filter })
      if (expected === 'denied') await assert.rejects(answer, /执行权限/)
      else assert.equal(await answer, 'done')
      const lookup = ['inspect', 'empty'].includes(expected)
      assert.equal(packets.length, lookup ? 2 : expected === 'denied' ? 0 : 1)
      for (const p of packets) assert.deepEqual(p.names, lookup ? ['find_tool'] : [])
      if (lookup) {
        const { status, output } = packets[1].result
        assert.equal(status, 'succeeded')
        assert.deepEqual(output.map(t => t.name), expected === 'inspect' ? ['inspect'] : [])
        assert.ok(output.every(t => !('inputSchema' in t)))
      }
      if (expected !== 'inspect') assert.equal(api.calls.length, prior)
      console.log({ requestId, expected, model: packets.length, rpc: api.calls.length - prior })
    }
    assert.ok(api.calls.every(row => row.method !== 'tools/call' && !JSON.stringify(row.rpc).includes('checklist')))
  } finally { await brain.close(); db.close(); await api.close() }
}

// Local audit. Only archived, authorized tool descriptions are used.
// No model calls or business operations, and no customer vectors.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { ToolManager } from '../../src/harness/tools/index.ts'
import { embed, embeddingInfo } from '../../src/host/embeddings.ts'

delete process.env.MAXFO_VECTORS_FILE
const root = path => new URL('../../' + path, import.meta.url)
const read = path => readFileSync(root(path), 'utf8')
const json = path => JSON.parse(read(path))
const sha = s => createHash('sha256').update(s).digest('hex')
const source = 'src/harness/tools/retrieval.ts'
const versions = [
  'd0330f4da9cb6ac2a342403f06a40cca93007e2d08f19ff574d84147e4bc5a47',
  'bfce041f418aa6c7563aa7533837e7cf116549cdc506305a289aa8f5b613be00',
]
if (process.argv.includes('--live')) {
  const current = sha(read(source))
  if (!versions.includes(current)) versions.push(current)
}
assert.equal(embeddingInfo().kind, 'builtin')
assert.equal(sha(read('src/host/embeddings.ts')), 'e9f292862c4345616b8b9951de4f03f71730144e05dba3f68d508a2e39c231bb')
const snapshots = new Map()
for (const hash of versions) {
  let text = read(source)
  if (sha(text) !== hash) text = read('artifacts/verification/discovery-QyHxYP/' + hash + '.source')
  assert.equal(sha(text), hash)
  snapshots.set(root(source).href + '?audit=' + hash, text)
}
const hooks = registerHooks({
  load(url, ctx, next) {
    return snapshots.has(url)
      ? { format: 'module-typescript', source: snapshots.get(url), shortCircuit: true }
      : next(url, ctx)
  },
})
const rankers = await Promise.all([...snapshots.keys()].map(async url => (await import(url)).rankTools))
hooks.deregister()

function fixtures() {
  const report = json('artifacts/eval-reports/report-C3CsZn/report.json')
  const tasks = []
  for (const run of report.discover.retest.runs) {
    const direct = report.first.runs.find(x => x.suite === run.suite)
    for (const item of [run, direct]) assert.match(item.directory, /^[a-z]+-[a-zA-Z0-9]{6}$/u)
    for (let i = 1; i <= run.total; i++) {
      const key = String(i).padStart(4, '0')
      const packet = json('artifacts/evals/' + direct.directory + '/requests/' + key + '-01.json')
      const result = json('artifacts/evals/' + run.directory + '/results/' + key + '.json')
      assert.equal(packet.id, result.id)
      const tools = packet.tools.map(x => x.function).filter(t => t.name !== 'find_tool')
      const queries = result.trace.filter(t => t.kind === 'catalog' && t.args.query?.trim()).map(t => t.args)
      tasks.push({ tools, queries, suite: run.suite, key })
    }
  }
  assert.equal(tasks.length, 50)
  assert.equal(tasks.flatMap(t => t.queries).length, 83)
  return tasks
}

const ctx = { taskId: 'usage', runId: 'audit', actorId: 'reader', main: true }
const stores = []
function managers(tools, synthetic = false) {
  return rankers.map(rank => {
    const db = new SqliteStore(':memory:')
    stores.push(db)
    const manager = new ToolManager(db, { maxRetries: 0, embed,
      authorize: (actual, tool) => actual.actorId === ctx.actorId && actual.main && tool.effect === 'read',
      rank: (query, visible) => rank(visible, query, embed, item => item.ref),
    })
    for (const [i, { name, description, parameters }] of tools.entries()) {
      manager.register({ name, description, service: 'eval', version: '1', effect: 'read',
        bindingRef: synthetic ? 'binding-' + i : 'eval-fixture',
        inputSchema: synthetic ? { type: 'object' } : parameters,
        execute() { assert.fail('business operation') },
      })
    }
    return manager
  })
}

async function checkLoading(tasks) {
  const stats = rankers.map(() => ({ tried: 0, first: 0, loaded: 0, failures: [], retail: [] }))
  for (const { tools, runners, suite, key } of tasks) {
    for (const [index, manager] of runners.entries()) {
      const row = stats[index]
      for (const { name } of tools) {
        const scope = { ...ctx, taskId: 'load-' + ++row.tried }
        const [lookup] = manager.definitions(scope)
        const call = (id, args) => manager.execute(scope, { id, ref: lookup.ref, args })
        const found = await call('query', { query: name })
        assert.equal(found.status, 'succeeded')
        assert.ok(Array.isArray(found.output) && found.output.every(t => !('inputSchema' in t)))
        assert.deepEqual(manager.selected(scope), [])
        const match = found.output.find(t => t.name === name)
        if (!match) { row.failures.push({ suite, key, name }); continue }
        if (found.output[0] === match) row.first++
        const loaded = await call('load', { ref: match.ref })
        assert.equal(loaded.status, 'succeeded')
        assert.ok('inputSchema' in loaded.output)
        assert.deepEqual(manager.selected(scope).map(t => t.ref), [match.ref])
        row.loaded++
      }
      if (suite === 'retail' && ['0003', '0004'].includes(key)) {
        for (const query of ['user details', 'get_user_details']) {
          const names = manager.search(ctx, query).map(t => t.name)
          row.retail.push({ key, query, position: names.indexOf('get_user_details') + 1 })
        }
      }
    }
  }
  return stats
}

function measure(inputs, rounds) {
  const durations = rankers.map(() => [])
  let sequence = 0
  for (let round = -2; round < rounds; round++) {
    for (const { runners, query, service } of inputs) {
      for (let i = 0; i < runners.length; i++) {
        const index = (i + sequence) % runners.length
        const start = performance.now()
        runners[index].search(ctx, query, { service })
        const elapsed = performance.now() - start
        if (round >= 0) durations[index].push(elapsed)
      }
      sequence++
    }
  }
  return durations.map(values => {
    values.sort((a, b) => a - b)
    const ms = fraction => +values[Math.ceil(values.length * fraction) - 1].toFixed(3)
    return { samples: values.length, medianMs: ms(0.5), p95Ms: ms(0.95) }
  })
}

try {
  const tasks = fixtures().map(task => ({ ...task, runners: managers(task.tools) }))
  const exact = await checkLoading(tasks)
  const historical = tasks.flatMap(({ queries, runners }) => queries.map(args => ({ ...args, runners })))
  const times = { historical: measure(historical, 12) }
  const pool = tasks.flatMap(t => t.tools)
  for (const count of [100, 500]) {
    const runners = managers(Array.from({ length: count }, (_, i) => pool[i % pool.length]), true)
    const inputs = ['查询数据库记录', 'query DNS', 'order', 'user details', 'select a font', 'read']
      .map(query => ({ query, runners }))
    times[count] = measure(inputs, 6)
  }
  console.log(JSON.stringify({ versions, exact, times }, null, 2))
} finally {
  for (const db of stores) db.close()
}

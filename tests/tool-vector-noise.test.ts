import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { loadWordVectors } from '../src/harness/rag/index.ts'
import { cosine } from '../src/harness/rag/rank.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

// Independent directions for unrelated concepts. The final coordinate introduces
// a tiny shared component without changing the vocabulary or the catalogue.
const groups = [
  'read lookup query 检索 查询',
  'warehouse inventory',
  'shipment parcel 快递',
  'volcano 火山',
  'status pending reserved damaged available incoming active missing blocked expired',
]
const longBrief = 'Read warehouse status. Report quantities for pending, reserved, damaged, available, ' +
  'incoming and active batches. Mark missing, blocked or expired lots separately.'
const ctx = { taskId: 'review', actorId: 'planner', runId: 'current', main: true }

function model(shared: number) {
  const rows = groups.flatMap((group, index) => {
    const vector = groups.map((_, i) => Number(i === index))
    return group.split(' ').map(term => [term, ...vector, 0, shared].join(' '))
  })
  // A real synonym need not be identical to its counterpart in the other language.
  rows.push(['库存', 0, 0.8, 0, 0, 0, 0.6, shared].join(' '))
  return loadWordVectors([String(rows.length) + ' 7', ...rows].join('\n'), () => true).embed
}

function catalogue(t: TestContext, shared: number) {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const embed = model(shared)
  const tools = new ToolManager(db, { embed, authorize: () => true })
  for (const [name, description] of [
    ['summary', 'Read warehouse.'], ['breakdown', longBrief], ['delivery', 'Read shipment.'],
  ]) {
    tools.register({ name, description, service: 'desk', version: '1', bindingRef: 'local', effect: 'read',
      inputSchema: { type: 'object' }, execute() { assert.fail('search must not execute an operation') } })
  }
  return { tools, embed, names: (q: string) => tools.search(ctx, q).map(item => item.name).sort() }
}

test('orthogonal word vectors support both short and long descriptions without a literal match', t => {
  const { names, embed } = catalogue(t, 0)
  assert.equal(cosine(embed('query'), embed('volcano')), 0)
  assert.ok(cosine(embed('库存'), embed('warehouse'))! > 0.79)
  assert.ok(cosine(embed('库存'), embed(longBrief))! < 0.1)
  assert.deepEqual(names('查询库存'), ['breakdown', 'summary'])
  assert.deepEqual(names('lookup parcel'), ['delivery'])
  assert.deepEqual(names('query volcano'), [])
})

test('a tiny positive cosine cannot provide evidence for the missing domain of a lookup', async t => {
  const { tools, embed } = catalogue(t, 0.001)
  const noise = cosine(embed('query'), embed('volcano'))!
  assert.ok(noise > 0 && noise < 0.000002)
  const [lookup] = tools.definitions(ctx)
  for (const query of ['query volcano', '查询火山']) {
    const result = await tools.execute(ctx, { id: query, ref: lookup.ref, args: { query } })
    assert.equal(result.status, 'succeeded')
    assert.deepEqual(result.output, [], query)
  }
  assert.deepEqual(tools.selected(ctx), [])
})

test('shared background preserves the same cross-language positives and excludes unrelated tools', t => {
  const { names } = catalogue(t, 0.001)
  for (const query of ['查询库存', 'lookup inventory', '库存']) {
    assert.deepEqual(names(query), ['breakdown', 'summary'], query)
  }
  assert.deepEqual(names('lookup parcel'), ['delivery'])
  assert.deepEqual(names('volcano'), [])
  assert.equal(names('breakdown')[0], 'breakdown')
  assert.equal(names('').length, 3)
})

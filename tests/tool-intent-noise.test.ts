import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { loadWordVectors } from '../src/harness/rag/index.ts'
import { ToolManager, type ToolEffect } from '../src/harness/tools/index.ts'
import { embed } from '../src/host/embeddings.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

delete process.env.MAXFO_VECTORS_FILE
const ctx = { taskId: 'lookup', actorId: 'planner', runId: 'review', main: true }

function catalogue(t: TestContext, encoder: (s: string) => readonly number[] = embed) {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const manager = new ToolManager(db, { embed: encoder, authorize: () => true })
  function add(name: string, description: string, effect: ToolEffect = 'read') {
    manager.register({ name, description, effect, service: 'desk', bindingRef: 'local', version: '1',
      inputSchema: { type: 'object' }, execute() { assert.fail('discovery cannot invoke a handler') } })
  }
  const names = (query: string) => manager.search(ctx, query).map(item => item.name)
  add('mail_search', 'Search the mail archive.')
  add('annual_totals', 'Read an annual sales record.')
  return { manager, add, names }
}

test('articles and short substrings cannot provide the missing subject of a query', t => {
  const { names } = catalogue(t)
  assert.deepEqual(['select font', 'select a font', 'record audio', 'record an audio clip'].map(names),
    [[], [], [], []])
})

test('repeated search actions do not provide evidence for a missing domain in either language', t => {
  const { names } = catalogue(t)
  assert.deepEqual(['DNS lookup query', '查询星座 搜索', 'search lookup volcano'].map(names), [[], [], []])
})

test('matching subjects still surface with articles, repeated actions and unknown domain terms', t => {
  const { add, names, manager } = catalogue(t)
  add('typography', 'Select a font.')
  add('recorder', 'Record an audio clip.')
  add('resolver', 'Perform a DNS lookup.')
  add('astronomy', '搜索星座。')
  for (const [query, tool] of [['select a font', 'typography'], ['record an audio clip', 'recorder'],
    ['DNS lookup query', 'resolver'], ['查询星座 搜索', 'astronomy']]) {
    assert.deepEqual(names(query), [tool], query)
  }
  assert.deepEqual(manager.selected(ctx), [])
})

test('ordinary short and multiword requests, exact identifiers and browsing remain available', t => {
  const { names } = catalogue(t)
  for (const query of ['search', '检索邮件', 'search the mail archive', 'mail_search']) {
    assert.equal(names(query)[0], 'mail_search', query)
  }
  assert.equal(names('annual_totals')[0], 'annual_totals')
  assert.equal(names('').length, 2)
})

test('an orthogonal file can match a concept found only inside an identifier before pagination', t => {
  const encoder = loadWordVectors([
    '7 2', 'table 1 0', '表 1 0', 'db 1 0', 'read 0 1', 'rows 0 1', 'append 0 1', 'mail 0 1',
  ].join('\n'), () => true).embed
  const { add, names, manager } = catalogue(t, encoder)
  add('orders_db_append', 'Append rows.', 'write')
  add('ordersDbScan', 'Read rows.')
  assert.deepEqual(encoder('ordersDbScan Read rows.'), [0, 1])
  assert.deepEqual(encoder('db'), encoder('table'))
  for (const query of ['table', '表']) {
    assert.deepEqual(names(query), ['ordersDbScan', 'orders_db_append'], query)
    assert.equal(manager.search(ctx, query, { limit: 1 })[0]?.name, 'ordersDbScan')
    assert.deepEqual(manager.search({ ...ctx, main: false }, query).map(item => item.name), ['ordersDbScan'])
  }
})

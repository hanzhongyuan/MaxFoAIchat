import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ToolManager, createTextReader, createTextStats, type ToolEffect } from '../src/harness/tools/index.ts'
import { embed } from '../src/host/embeddings.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

delete process.env.MAXFO_VECTORS_FILE
const ctx = { taskId: 'inventory', actorId: 'planner', runId: 'first', main: true }

function catalogue(t: TestContext) {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const manager = new ToolManager(db, { embed, authorize: (_, tool) => tool.service !== 'hidden' })
  function add(name: string, description: string, effect: ToolEffect = 'read', service = 'store') {
    return manager.register({
      name, description, effect, service, version: '1', bindingRef: 'desktop',
      inputSchema: { type: 'object' }, execute() { assert.fail('discovery must not invoke a handler') },
    })
  }
  add('stock_db_update', 'Update a matching row.', 'write')
  add('stock_db_append', 'Append a record.', 'write')
  add('stock_db_select', 'Read all matching rows. Count or sum quantities by warehouse.')
  add('mail_search', 'Search the mail archive.')
  add('private_reader', 'Query constellation. 查询星座。', 'read', 'hidden')
  manager.register(createTextStats())
  manager.register(createTextReader({ read() { assert.fail('discovery must not read a file') } }))
  const names = (query: string) => manager.search(ctx, query).map(tool => tool.name)
  return { manager, add, names }
}

test('one shared action or noun cannot supply a missing domain in English or Chinese', t => {
  const { names } = catalogue(t)
  for (const q of ['query constellation', 'select ringtone', 'record podcast', 'database rotation',
    '查询星座', '读取潮汐', '打开音乐', '表格签章']) assert.deepEqual(names(q), [], q)
})

test('the same query succeeds once an authorized matching tool exists, even with an unknown domain word', async t => {
  const { manager, add } = catalogue(t)
  const [finder] = manager.definitions(ctx)
  const ref = add('astronomy', 'Query constellation. 查询星座。')
  for (const query of ['query constellation', '查询星座']) {
    const result = await manager.execute(ctx, { id: 'find-' + query, ref: finder.ref, args: { query } })
    assert.equal(result.status, 'succeeded')
    assert.ok(Array.isArray(result.output))
    assert.deepEqual(result.output.map(item => item.ref), [ref])
    assert.ok(!('inputSchema' in result.output[0]))
  }
  assert.deepEqual(manager.selected(ctx), [])
})

test('real host tools and cross-language database, mail and file matches retain full intent', t => {
  const { names } = catalogue(t)
  for (const [query, name] of [
    ['统计字符', 'text_stats'], ['read file', 'read_text'], ['读取文件', 'read_text'],
    ['检索邮件', 'mail_search'], ['query database rows', 'stock_db_select'],
    ['查询数据库记录', 'stock_db_select'], ['查询库存数据表中的记录', 'stock_db_select'],
  ]) assert.equal(names(query)[0], name, query)
  assert.ok(names('query').includes('stock_db_select'))
  assert.ok(names('表').includes('stock_db_select'))
  assert.equal(names('').length, 6)
})

test('a broad catalogue read favors read tools before pagination and preserves explicit write intent', t => {
  const { manager, names } = catalogue(t)
  for (const query of ['table', '表格', '记录']) {
    const ranked = manager.search(ctx, query, { service: 'store' })
    assert.equal(ranked[0]?.name, 'stock_db_select', query)
    assert.ok(ranked.some(t => t.effect === 'write'))
    assert.deepEqual(manager.search(ctx, query, { service: 'store', limit: 1 }), ranked.slice(0, 1))
    assert.deepEqual(manager.search(ctx, query, { service: 'store', offset: 1 }), ranked.slice(1))
  }
  for (const [query, name] of [['update rows', 'stock_db_update'], ['append record', 'stock_db_append'],
    ['stock_db_update', 'stock_db_update']]) {
    assert.equal(names(query)[0], name, query)
    assert.ok(manager.search({ ...ctx, main: false }, query).every(tool => tool.effect === 'read'))
  }
  assert.deepEqual(manager.selected(ctx), [])
})

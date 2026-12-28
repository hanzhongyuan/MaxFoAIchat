import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { loadWordVectors } from '../src/harness/rag/index.ts'
import { ToolManager, createTextReader, createTextStats } from '../src/harness/tools/index.ts'
import { embed } from '../src/host/embeddings.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

delete process.env.MAXFO_VECTORS_FILE
const ctx = { taskId: 'discovery', actorId: 'writer', runId: 'first', main: true }

function directory(t: TestContext, encoder: (text: string) => readonly number[] = embed) {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const manager = new ToolManager(db, { embed: encoder, authorize: () => true })
  function add(name: string, description: string) {
    manager.register({ name, description, effect: 'read', service: 'desk', bindingRef: 'local', version: '1',
      inputSchema: { type: 'object' }, execute() { assert.fail('a lookup must not invoke a handler') } })
  }
  add('mail_search', 'Search the mail archive.')
  add('stock_count', 'Count available products by warehouse.')
  manager.register(createTextReader({ read() { assert.fail('a lookup must not read files') } }))
  manager.register(createTextStats())
  const names = (query: string) => manager.search(ctx, query).map(item => item.name)
  return { manager, add, names }
}

test('conversational Chinese character and line counts return only the real text statistics tool', t => {
  const { names } = directory(t)
  for (const q of ['数一下字数', '算一下字数', '数一下行数', '多少字', '多少行', '统计一下字数']) {
    assert.deepEqual(names(q), ['text_stats'], q)
  }
})

test('an English character-count request distinguishes text statistics from stock counts', t => {
  const { names } = directory(t)
  assert.deepEqual(names('Count characters in a string'), ['text_stats'])
})

test('conversational wording alone cannot match an unrelated count or lookup', t => {
  const { names } = directory(t)
  for (const q of ['数一下火山', '多少火山', '统计一下星座', 'count earthquakes in a city']) {
    assert.deepEqual(names(q), [], q)
  }
})

function shortNames(t: TestContext) {
  const encoder = loadWordVectors([
    '6 4', 'x 1 0 0 0', 'y 0 0 0 1', 'query 0 1 0 0', 'search 0 1 0 0', 'mail 0 0 1 0', 'email 0 0 1 0',
  ].join('\n'), () => true).embed
  const tools = directory(t, encoder)
  tools.add('X', 'Query the X social platform.')
  tools.add('Y', 'Query the Y archive.')
  return tools
}

test('an encoded single-letter tool name can be found and then loaded explicitly by reference', async t => {
  const { manager } = shortNames(t)
  const [find] = manager.definitions(ctx)
  const call = (id: string, args: { query: string } | { ref: string }) => manager.execute(ctx, { id, ref: find.ref, args })
  const result = await call('query', { query: 'X' })
  assert.equal(result.status, 'succeeded')
  assert.ok(Array.isArray(result.output))
  assert.deepEqual(result.output.map(item => item.name), ['X'])
  assert.ok(!('inputSchema' in result.output[0]))
  assert.deepEqual(manager.selected(ctx), [])
  assert.equal((await call('load', { ref: result.output[0].ref })).status, 'succeeded')
  assert.deepEqual(manager.selected(ctx).map(item => item.name), ['X'])
})

test('a short explicit subject distinguishes matching tools from other search services', t => {
  const { names } = shortNames(t)
  assert.deepEqual(names('search X'), ['X'])
  assert.deepEqual(names('query Y'), ['Y'])
})

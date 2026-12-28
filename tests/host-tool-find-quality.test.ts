import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolManager } from '../src/harness/tools/index.ts'
import { embed } from '../src/host/embeddings.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

// Pin the bundled vocabulary in this test process, even on a configured desktop.
delete process.env.MAXFO_VECTORS_FILE

test('find_tool retrieves English database operations by intent without listing the directory', async t => {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const ctx = { taskId: 'inventory', actorId: 'planner', runId: 'first', main: true }
  const encoded: string[] = []
  const tools = new ToolManager(db, {
    authorize: (_, tool) => tool.service !== 'restricted',
    embed(text) { encoded.push(text); return embed(text) },
  })
  let invoked = 0
  function add(service: string, name: string, description: string) {
    return tools.register({
      service, name, description, bindingRef: 'warehouse', version: '1', effect: 'read',
      inputSchema: { type: 'object', properties: { internalSku: { type: 'string' } } },
      execute: () => ({ output: ++invoked }),
    })
  }
  add('dispatch', 'shipping_status', 'Track a parcel.')
  add('restricted', 'billing_db_select', 'Query the restricted payroll table.')
  add('stock', 'warehouse_db_history', 'Show past changes to a row.')
  const read = add('stock', 'warehouse_db_select', 'Read matching rows by location. Count or sum units.')
  const [finder] = tools.definitions(ctx)
  async function find(query: string, service?: string) {
    const call = await tools.execute(ctx, {
      id: 'find-' + query + '-' + (service ?? 'all'), ref: finder.ref,
      args: service ? { query, service } : { query },
    })
    assert.equal(call.status, 'succeeded')
    assert.ok(Array.isArray(call.output))
    assert.ok(call.output.every(item => !('inputSchema' in item) && item.service === 'stock'), query)
    return call.output.map(item => item.ref)
  }

  for (const query of ['query', '查询库存数据表中的记录', 'warehouse_db_select']) {
    assert.equal((await find(query))[0], read, query)
  }
  for (const query of ['table', '表', '记录', 'record']) {
    assert.ok((await find(query)).includes(read), query)
  }
  assert.deepEqual(await find('query', 'dispatch'), [])
  assert.deepEqual(await find('volcanology'), [])
  assert.doesNotMatch(encoded.join('\n'), /payroll|internalSku/)
  assert.deepEqual(tools.selected(ctx), [])
  assert.equal(invoked, 0)
})

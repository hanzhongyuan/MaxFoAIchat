import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolManager } from '../src/harness/tools/index.ts'
import { HostConnectors } from '../src/host/connectors.ts'
import { embed } from '../src/host/embeddings.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { startServer } from './fixtures/mcp/network.ts'

// The fixture describes inspect as 读取本机清单. Only the bundled vocabulary links it to checklist.
delete process.env.MAXFO_VECTORS_FILE

test('find_tool can match a cached MCP brief across languages without forwarding the query', async t => {
  const api = await startServer()
  const db = new SqliteStore(':memory:')
  const host = new HostConnectors(db, 'local')
  t.after(async () => { host.close(); db.close(); await api.close() })
  const ctx = { actorId: 'planner', taskId: 'inventory', runId: 'first', main: true }
  host.configure([{ id: 'warehouse', url: api.url, actors: [ctx.actorId], serverName: 'fixture', tools: ['inspect'] }])
  const tools = new ToolManager(db, { authorize: () => true, embed })
  host.bind(tools, ctx, () => true)
  const [finder] = tools.definitions(ctx)
  const find = async (id: string) => {
    const result = await tools.execute(ctx, { id, ref: finder.ref, args: { query: 'checklist' } })
    assert.equal(result.status, 'succeeded')
    assert.ok(Array.isArray(result.output))
    return result.output
  }

  assert.deepEqual(await find('cold'), [])
  assert.equal(api.calls.length, 0)
  assert.deepEqual(await host.refresh(ctx), [{ service: 'warehouse', count: 1 }])
  const calls = api.calls.length
  assert.deepEqual(host.search({ ...ctx, actorId: 'other' }, 'checklist'), [])
  const hits = await find('cached')
  assert.deepEqual(hits.map(item => item.name), ['inspect'])
  assert.equal('inputSchema' in hits[0], false)
  assert.deepEqual(tools.selected(ctx), [])
  assert.equal(api.calls.length, calls)
  assert.ok(api.calls.every(call => call.method !== 'tools/call' && !JSON.stringify(call.rpc).includes('checklist')))
})

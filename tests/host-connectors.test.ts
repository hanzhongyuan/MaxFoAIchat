import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { HostConnectors, type LocalConnector } from '../src/host/connectors.ts'
import { startServer } from './fixtures/mcp/network.ts'

const ctx = { actorId: 'xiaocheng', taskId: 'annual', runId: 'draft', main: true }
function local(url: string): LocalConnector {
  return { id: 'reports', tools: ['inspect'], url, actors: ['xiaocheng'], serverName: 'fixture' }
}

test('R18 host defaults to no connectors and rejects nonlocal endpoints, command, credentials and invalid configuration', () => {
  const store = new SqliteStore()
  const host = new HostConnectors(store, 'one')
  const base = local('http://127.0.0.1:8181/mcp')
  assert.deepEqual(host.list(), [])
  assert.throws(() => host.configure([base, base]))
  for (const patch of [
    { url: 'https://example.invalid/mcp' }, { url: 'http://127.0.0.1:8181/mcp?token=1' },
    { url: 'http://127.0.0.1:8181/mcp/../admin' }, { url: 'http://127.0.0.1:8181/api/' },
    { url: 'http://127.0.0.1:81/mcp' }, { url: 'http://a@127.0.0.1:8181/mcp' },
    { command: 'unsafe' }, { token: 'unsafe' }, { headers: {} }, { args: [] }, { tools: [] },
    { actors: [] }, { serverName: '' }, { protocol: 'unknown' }, { tools: ['*'] }, { id: 'local.tools' },
  ]) assert.throws(() => host.configure([{ ...base, ...patch }]))
  assert.deepEqual(host.list(), [])
  host.configure([base])
  const second = new HostConnectors(store, 'two')
  assert.deepEqual(second.list(), [])
  host.close()
  assert.equal(new HostConnectors(store, 'one').list()[0].id, 'reports')
  second.close()
  store.close()
})

test('R18 host lazily activates the configured local tool via find_tool, verifies user and service, then revokes', async t => {
  const api = await startServer()
  t.after(() => api.close())
  const db = new SqliteStore()
  const host = new HostConnectors(db, 'one')
  t.after(() => { host.close(); db.close() })
  const tools = new ToolManager(db, { authorize: () => true, maxRetries: 0 })
  let appPermission = true
  const config = local(api.url)
  host.configure([config])
  const unbind = host.bind(tools, ctx, () => appPermission)
  assert.equal(api.calls.length, 0)
  const entry = tools.definitions(ctx)
  assert.deepEqual(entry.map(item => item.name), ['find_tool'])
  const [finder] = entry
  const discover = (query: string, id: string, service?: string) => tools.execute(ctx, {
    id, ref: finder.ref, args: service ? { query, service } : { query },
  })
  await discover('absent', 'search1')
  await discover('inspect', 'search2', 'not-enabled')
  assert.equal(api.calls.length, 0)
  const search = await discover('inspect', 'search3')
  assert.equal(search.status, 'succeeded')
  assert.ok(Array.isArray(search.output))
  assert.equal(search.output.length, 1)
  const ref = search.output[0].ref
  assert.deepEqual(api.calls.map(x => x.method), ['initialize', 'notifications/initialized', 'tools/list'])
  assert.equal(host.search(ctx).length, 1)
  assert.equal(host.search({ ...ctx, actorId: 'xiaoheng' }).length, 0)
  await assert.rejects(host.refresh({ ...ctx, actorId: 'xiaoheng' }, 'reports'))
  assert.equal(tools.load(ctx, ref).name, 'inspect')
  assert.equal(tools.search(ctx, '', { name: 'erase' }).length, 0)
  assert.equal(tools.selected(ctx)[0].ref, ref)
  const result = await tools.execute(ctx, { id: 'read', ref, args: { text: 'hello' } })
  assert.equal(result.status, 'succeeded')
  assert.match(JSON.stringify(result.output), /已检索/)
  assert.equal(api.calls.at(-1)?.headers.authorization, undefined)
  appPermission = false
  assert.throws(() => tools.load(ctx, ref))
  appPermission = true
  host.configure([])
  assert.throws(() => tools.load(ctx, ref))
  await tools.execute(ctx, { id: 'read2', ref, args: {} })
  assert.equal(api.calls.filter(x => x.method === 'tools/call').length, 1)
  unbind?.()
})

test('R18 explicit refresh validates service identity, preserves other authorized peers, and never invokes a tool', async t => {
  const api = await startServer()
  const db = new SqliteStore()
  const host = new HostConnectors(db, 'one')
  t.after(async () => { host.close(); db.close(); await api.close() })
  host.configure([local(api.url), { ...local(api.url), id: 'other', serverName: 'other' }])
  const results = await host.refresh(ctx)
  assert.deepEqual(results, [{ service: 'other', error: 'SERVER_MISMATCH' }, { service: 'reports', count: 1 }])
  assert.deepEqual(host.search(ctx).map(row => row.name), ['inspect'])
  assert.equal(api.calls.filter(x => x.method === 'tools/call').length, 0)
})

test('account refresh provides searchable briefs in a new task; sessions, task refs and source payloads are isolated', async t => {
  const api = await startServer()
  const db = new SqliteStore()
  let host = new HostConnectors(db, 'one')
  t.after(async () => { host.close(); db.close(); await api.close() })
  host.configure([local(api.url)])
  await host.refresh({ ...ctx, taskId: 'refresh' })
  host.close()
  host = new HostConnectors(db, 'one')
  assert.equal(host.search(ctx, '读取本机清单')[0]?.availability, 'verify')
  assert.equal(api.calls.length, 3)
  const tools = new ToolManager(db, { authorize: () => true })
  const release = host.bind(tools, ctx, () => true)
  const lookup = tools.definitions(ctx)[0]
  const result = await tools.execute(ctx, { id: 'find', ref: lookup.ref, args: { query: '读取本机清单' } })
  assert.equal(result.status, 'succeeded')
  assert.ok(Array.isArray(result.output))
  assert.equal(result.output[0].name, 'inspect')
  assert.ok(!('inputSchema' in result.output[0]))
  assert.equal(api.calls.filter(row => row.method === 'initialize').length, 2)
  assert.ok(!api.calls.some(row => row.method === 'tools/call'))
  const ref = result.output[0].ref
  assert.equal(tools.load(ctx, ref).effect, 'read')
  release?.()
  assert.throws(() => tools.load(ctx, ref))
  assert.equal(host.search(ctx, '读取本机清单')[0]?.availability, 'verify')
  assert.ok(!api.calls.some(row => JSON.stringify(row.rpc).includes('读取本机清单')))
})

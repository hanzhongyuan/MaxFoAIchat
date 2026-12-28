import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { ProcessBudget } from '../src/kernel/rpc/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { McpBridge, type McpOptions, type McpService } from '../src/harness/mcp/index.ts'
import { ToolManager, type ToolExecutionContext } from '../src/harness/tools/index.ts'
import { startServer, description, respond } from './fixtures/mcp/network.ts'

const ctx = { actorId: 'agent', taskId: 'task', runId: 'first', main: true }
const allow: McpOptions['authorize'] = c => c.actorId === 'agent'
const current = (signal = new AbortController().signal): ToolExecutionContext => ({
  ...ctx, signal, attempt: 1, operationId: randomUUID(), effectId: randomUUID(), requestId: randomUUID(),
  deadline: Date.now() + 15_000,
})
const stdio: McpService = {
  id: 'stdio', bindingRef: 'profile', expectedServer: 'fixture',
  transport: { type: 'stdio', launcherId: 'fixture' }, tools: { inspect: { effect: 'read' } },
}
function local(url: string, id = 'http'): McpService {
  return { ...stdio, id, transport: { type: 'http', url } }
}

test('R18 no host grant or isolation evidence means no launch, no credential and no MCP RPC', async () => {
  const db = new SqliteStore()
  const bridge = new McpBridge(db, { authorize: allow })
  bridge.register(stdio)
  await assert.rejects(bridge.refresh(ctx, 'stdio'), /NO_TRUSTED_LAUNCHER/)
  await assert.rejects(bridge.refresh({ ...ctx, actorId: 'another' }, 'stdio'), /DENIED/)
  assert.throws(() => bridge.register(local('http://example.invalid/mcp')), /INVALID_ENDPOINT/)
  assert.throws(() => bridge.register(local('https://app:pwd@example.invalid/mcp')), /INVALID_ENDPOINT/)
  assert.throws(() => bridge.register(local('https://example.invalid/mcp?credential=123')), /INVALID_ENDPOINT/)
  assert.deepEqual(bridge.search(ctx), [])
  bridge.close()
  db.close()
})

test('real trusted stdio supports bounded framing, external resources, cancellation and notification invalidation', async t => {
  const db = new SqliteStore()
  let cancelled: Promise<unknown> | undefined
  let launches = 0
  const pool = new ProcessBudget(4, 1)
  const bridge = new McpBridge(db, {
    authorize: allow, processBudget: pool,
    launch(_caller, service, launcher) {
      assert.equal(launcher, 'fixture')
      launches++
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/mcp/server.mjs', import.meta.url))], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, env: {},
      })
      cancelled = once(child, 'close')
      return { process: child, verified: true, bindingRef: service.bindingRef }
    },
  })
  t.after(async () => { bridge.close(); await cancelled; db.close() })
  bridge.register(stdio)
  assert.equal(launches, 0)
  assert.deepEqual(await bridge.find(ctx, 'inspect'), [])
  assert.equal(launches, 0)
  const found = await bridge.find(ctx, 'inspect', { service: 'stdio' })
  assert.equal(launches, 1)
  assert.equal(pool.usage.tools, 1)
  await assert.rejects(bridge.refresh({ ...ctx, taskId: 'second' }, 'stdio'), /BUSY/)
  assert.equal(launches, 1)
  assert.equal(found.length, 1)
  assert.equal(found[0].availability, 'ready')
  assert.ok(!('inputSchema' in found[0]))
  assert.deepEqual(bridge.search({ ...ctx, actorId: 'other' }), [])
  await assert.rejects(bridge.load(ctx, 'stdio', 'unapproved'), /DENIED/)
  const resource = await bridge.readResource(ctx, 'stdio', 'report://m/one')
  assert.equal(resource.source.kind, 'external')
  assert.deepEqual(resource.payload, [{ uri: 'report://m/one', text: '材料' }])
  assert.equal((await bridge.getPrompt(ctx, 'stdio', 'sample')).source.action, 'prompt')
  const tool = await bridge.load(ctx, 'stdio', 'inspect')
  const controller = new AbortController()
  const pending = tool.execute({ query: 'wait' }, current(controller.signal))
  controller.abort()
  assert.equal((await pending).code, 'STOPPED')
  const out = await tool.execute({ query: '中文' }, current())
  assert.equal(out.outcome, 'committed')
  assert.match(JSON.stringify(out.output), /中文:1/)
  assert.equal((await tool.execute({ query: 'changed' }, current())).outcome, 'committed')
  assert.equal(tool.available?.(), false)
  assert.equal(bridge.search(ctx)[0].availability, 'verify')
  await bridge.refresh(ctx, 'stdio')
  assert.equal(launches, 1)
  assert.equal((await tool.execute({ query: 'offline' }, current())).outcome, 'unknown')
  assert.equal(tool.available?.(), false)
  assert.equal(bridge.search(ctx).length, 1)
  await cancelled
  assert.equal(pool.usage.tools, 0)
})

test('2025 HTTP negotiates session, reuses one client binding, accepts SSE and applies live authorization', async t => {
  const api = await startServer((rpc, res) => {
    if (rpc.method !== 'tools/call') return false
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write(': keepalive\r\n\r\n')
    res.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\r')
    res.write('\n\r\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {
      content: [{ type: 'text', text: '报告' }],
    } }) + '\n\n')
    // Intentionally keep the server stream open. The matching response completes the request.
    return true
  })
  let binding = 'profile'
  let approved = true
  const db = new SqliteStore()
  const bridge = new McpBridge(db, {
    authorize: (c, service, action) => allow(c, service, action) && (action !== 'execute' || approved),
    credential: () => ({ bindingRef: binding, token: 'fixture-only' }),
  })
  t.after(async () => { bridge.close(); db.close(); await api.close() })
  bridge.register(local(api.url))
  const manager = new ToolManager(db, { authorize: () => true, maxRetries: 0 })
  const ref = await bridge.attach(manager, ctx, 'http', 'inspect')
  assert.deepEqual(api.calls.map(c => c.method), ['initialize', 'notifications/initialized', 'tools/list'])
  assert.ok(api.calls.every(c => c.headers.authorization === 'Bearer fixture-only'))
  assert.ok(api.calls.slice(1).every(c => c.headers['mcp-session-id'] === 'fixture-session'))
  const hit = await manager.execute(ctx, { ref, id: 'read', args: {} })
  assert.equal(hit.status, 'succeeded')
  assert.match(JSON.stringify(hit.output), /报告/)
  assert.equal(api.calls.at(-1)?.rpc.id, hit.requestId)
  approved = false
  assert.notEqual((await manager.execute(ctx, { ref, id: 'denied', args: {} })).status, 'succeeded')
  approved = true
  binding = 'other-profile'
  assert.notEqual((await manager.execute(ctx, { ref, id: 'changed', args: {} })).status, 'succeeded')
  assert.equal(api.calls.filter(c => c.method === 'tools/call').length, 1)
  assert.doesNotMatch(JSON.stringify(db.list('harness.mcp.directory.v1')), /fixture-only|inputSchema/)
})

test('2026 HTTP uses stateless discovery, metadata and safe parameter headers and omits malformed definitions', async t => {
  const api = await startServer((rpc, res) => {
    if (rpc.method !== 'tools/list') return false
    const tool = (name: string, type: string) => ({ name, inputSchema: {
      type: 'object', properties: { category: { type, 'x-mcp-header': 'Region' } },
    } })
    respond(res, rpc, { tools: [tool('inspect', 'string'), tool('broken', 'number')] })
    return true
  })
  const db = new SqliteStore()
  const bridge = new McpBridge(db, { authorize: allow })
  t.after(async () => { bridge.close(); db.close(); await api.close() })
  bridge.register({ ...local(api.url), protocol: '2026-07-28',
    tools: { inspect: { effect: 'read' }, broken: { effect: 'read' } } })
  const list = await bridge.refresh(ctx, 'http')
  assert.deepEqual(list.map(row => row.name), ['inspect'])
  const manager = new ToolManager(db, { authorize: () => true })
  const ref = await bridge.attach(manager, ctx, 'http', 'inspect')
  const result = await manager.execute(ctx, { ref, id: 'report', args: { category: '华南' } })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(api.calls.map(c => c.method), ['server/discover', 'tools/list', 'tools/call'])
  assert.ok(api.calls.every(c => c.headers['mcp-method'] === c.method && c.headers['mcp-session-id'] === undefined))
  const last = api.calls.at(-1)!
  assert.equal(last.headers['mcp-param-region'], '=?base64?' + Buffer.from('华南').toString('base64') + '?=')
  assert.equal(last.headers['mcp-name'], 'inspect')
  assert.equal(last.headers['mcp-protocol-version'], '2026-07-28')
  assert.equal((last.rpc.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'], '2026-07-28')
})

test('P36 HX16 failed, revoked, overlapping and late list pages do not replace verified generations', async t => {
  const delayed = Promise.withResolvers<void>()
  const captured = Promise.withResolvers<void>()
  let mode = 'first'
  let revoked = false
  const api = await startServer(async (rpc, res) => {
    if (rpc.method !== 'tools/list') return false
    if (!rpc.params.cursor) {
      if (mode === 'last') respond(res, rpc, { tools: [description('fresh')] })
      else respond(res, rpc, { tools: [description('inspect')], nextCursor: 'page2' })
    } else if (mode === 'first') respond(res, rpc, { tools: [description('second'), description('third')] })
    else if (mode === 'failed') res.destroy()
    else {
      captured.resolve()
      await delayed.promise
      respond(res, rpc, { tools: [description('outdated')] })
    }
    return true
  })
  const peer = await startServer()
  const db = new SqliteStore()
  const bridge = new McpBridge(db, { authorize: (c, service, action, name) =>
    allow(c, service, action) && !(revoked && name === 'second') })
  t.after(async () => { delayed.resolve(); bridge.close(); db.close(); await Promise.all([api.close(), peer.close()]) })
  bridge.register({ ...local(api.url), tools: Object.fromEntries(
    ['inspect', 'second', 'third', 'fresh', 'outdated'].map(n => [n, { effect: 'read' as const }])) })
  bridge.register(local(peer.url, 'peer'))
  const cached = () => bridge.search(ctx, '', { service: 'http' })
  assert.equal((await bridge.refresh(ctx, 'http')).length, 3)
  assert.equal(peer.calls.length, 0)
  const tool = await bridge.load(ctx, 'http', 'inspect')
  assert.equal(tool.available?.(), true)
  mode = 'failed'
  const updates = await bridge.refreshAll(ctx)
  assert.equal(updates.find(s => s.service === 'peer')?.count, 1)
  assert.equal(updates.find(s => s.service === 'http')?.error, 'NETWORK')
  assert.equal(tool.available?.(), false)
  assert.equal(cached().length, 3)
  assert.ok(cached().every(item => item.availability === 'verify'))
  revoked = true
  assert.deepEqual(cached().map(r => r.name), ['inspect', 'third'])
  mode = 'delayed'
  const first = bridge.refresh(ctx, 'http')
  await captured.promise
  mode = 'last'
  await bridge.refresh(ctx, 'http')
  delayed.resolve()
  await assert.rejects(first, /STALE_REFRESH/)
  assert.deepEqual(cached().map(r => r.name), ['fresh'])
  bridge.disconnect('http')
  assert.equal(cached()[0].availability, 'verify')
  assert.ok(!api.calls.some(c => c.method === 'tools/call'))
})

test('MCP delivered action with lost reply is reconciled by original effect and cannot be replayed or rebound', async t => {
  let accepted: string | undefined
  const api = await startServer((rpc, res) => {
    if (rpc.method !== 'tools/call') return false
    accepted = (rpc.params._meta as Record<string, string>)['test.example/effect']
    res.destroy()
    return true
  })
  const db = new SqliteStore()
  let bridge = new McpBridge(db, { authorize: allow })
  t.after(async () => { bridge.close(); db.close(); await api.close() })
  const service: McpService = { ...local(api.url), tools: { inspect: {
    effect: 'external', effectKey: 'test.example/effect',
    verify: () => ({ outcome: 'unknown' }),
    lookup: async item => item.effectId === accepted ? { outcome: 'committed', receipt: 'receipt-one' } : { outcome: 'unknown' },
  } } }
  bridge.register(service)
  const manager = new ToolManager(db, { authorize: () => true, preapproved: () => true })
  const ref = await bridge.attach(manager, ctx, 'http', 'inspect')
  const input = { ref, id: 'send', args: { text: 'v1' } }
  const first = await manager.execute(ctx, input)
  assert.equal(first.status, 'unknown')
  assert.equal(first.effectId, accepted)
  assert.ok(accepted)
  bridge.close()
  bridge = new McpBridge(db, { authorize: allow })
  bridge.register({ ...service, bindingRef: 'switched' })
  await assert.rejects(bridge.reconcile(ctx, accepted), /DENIED/)
  bridge.register(service)
  const tool = await bridge.load(ctx, 'http', 'inspect')
  const repeat = await tool.execute(input.args, { ...current(), operationId: input.id, effectId: accepted })
  assert.equal(repeat.outcome, 'unknown')
  const receipt = await bridge.reconcile(ctx, accepted)
  assert.equal(receipt.outcome, 'committed')
  assert.equal(receipt.receipt, 'receipt-one')
  const confirmed = manager.reconcile(ctx, input.id, {
    operationId: input.id, effectId: accepted, digest: first.digest!, ref, outcome: 'committed', receipt: receipt.receipt!,
  })
  assert.equal(confirmed.status, 'succeeded')
  assert.equal(api.calls.filter(c => c.method === 'tools/call').length, 1)
})

test('MCP missing external receipt contract and unknown server errors never become implicit approval', async t => {
  const api = await startServer()
  const db = new SqliteStore()
  const bridge = new McpBridge(db, { authorize: allow })
  t.after(async () => { bridge.close(); db.close(); await api.close() })
  bridge.register({ ...local(api.url), tools: { inspect: { effect: 'external' } } })
  const manager = new ToolManager(db, { authorize: () => true, preapproved: () => true })
  const ref = await bridge.attach(manager, ctx, 'http', 'inspect')
  const response = await manager.execute(ctx, { id: 'unsupported', ref, args: {} })
  assert.equal(response.status, 'blocked')
  assert.equal(response.reason, 'MANUAL_OUTLET_REQUIRED')
  assert.equal(api.calls.filter(c => c.method === 'tools/call').length, 0)
})

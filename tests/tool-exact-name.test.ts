import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  ToolManager, createTextStats, lookupDefinition, toolRef, type ToolArgs, type ToolContext, type ToolManagerOptions,
} from '../src/harness/tools/index.ts'
import { HostConnectors } from '../src/host/connectors.ts'
import { startServer } from './fixtures/mcp/network.ts'

const ctx = { taskId: 'report', actorId: 'writer', runId: 'draft', main: true }
const target = { service: 'local.text', name: 'text_stats' }
const allow = { authorize: () => true }
const enabled = { ...allow, exactNameLookup: true }

function database(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  return db
}

function lookup(tools: ToolManager, id: string, args: ToolArgs, actual: ToolContext = ctx) {
  return tools.execute(actual, { id, ref: tools.definitions(actual)[0].ref, args })
}

test('find_tool v1 is still the default and can replay in the same store as the opt-in v2 entry', async t => {
  const db = database(t)
  const legacy = new ToolManager(db, allow)
  const [original] = legacy.definitions(ctx)
  assert.equal(original.ref, toolRef({
    service: 'local.tools', bindingRef: 'local.tools.lookup', name: 'find_tool', version: '1.0.0',
  }))
  assert.equal(original.description, lookupDefinition.description)
  assert.deepEqual(original.inputSchema, lookupDefinition.inputSchema)
  assert.equal(db.get<{ fingerprint: string }>('harness.tools.definitions.v1', original.ref)?.fingerprint,
    '7b2ee8235d63b831a8326f635187245a02aea0255a032cd236b35294c342c342')
  assert.equal(lookupDefinition.inputSchema.oneOf.length, 2)
  assert.equal((await lookup(legacy, 'unsupported', target)).reason, 'INVALID_ARGUMENTS')
  assert.throws(() => legacy.find(ctx, target), /INVALID_ARGUMENTS/)
  const first = await lookup(legacy, 'legacy-search', { query: '' })

  const options: ToolManagerOptions = { ...enabled }
  const tools = new ToolManager(db, options)
  options.exactNameLookup = false
  const [current] = tools.definitions(ctx)
  assert.equal(current.name, original.name)
  assert.equal(current.version, '2.0.0')
  assert.notEqual(current.ref, original.ref)
  assert.equal((current.inputSchema.oneOf as unknown[]).length, 3)
  const replay = new ToolManager(db, { ...allow, exactNameLookup: false })
  assert.deepEqual(replay.definitions(ctx), [original])
  assert.deepEqual(await lookup(replay, 'legacy-search', { query: '' }), first)
})

test('v2 rejects incomplete, mixed and invalid selectors before any discovery hook', async t => {
  const tools = new ToolManager(database(t), enabled)
  const ref = tools.register(createTextStats())
  let hooks = 0
  tools.setDiscoveryHook(async () => { hooks++ })
  const invalid = [
    { name: target.name }, { service: target.service }, { ...target, ref }, { ...target, query: '' },
    { query: target.name, ref }, { ref, service: target.service }, { ...target, bindingRef: 'other' },
    { ...target, service: '' }, { ...target, name: '  ' }, { ...target, name: 12 }, { ...target, service: 'x'.repeat(1025) },
  ]
  for (const [i, args] of invalid.entries()) {
    assert.equal((await lookup(tools, 'invalid-' + i, args)).reason, 'INVALID_ARGUMENTS')
  }
  assert.throws(() => tools.find(ctx, { query: '', ref }), /INVALID_ARGUMENTS/)
  assert.throws(() => tools.find(ctx, { ...target, query: '' }), /INVALID_ARGUMENTS/)
  assert.equal(hooks, 0)
  assert.deepEqual(tools.selected(ctx), [])
})

test('exact service and name skip ranking, preserve query and ref behavior, and never dispatch a tool', async t => {
  let ranks = 0
  let executions = 0
  const tools = new ToolManager(database(t), {
    ...enabled, rank: (_, rows) => { ranks++; return rows.map(row => row.ref) },
  })
  const stats = { ...createTextStats(), execute: () => { executions++; return { output: 3 } } }
  const ref = tools.register(stats)
  tools.register({ ...stats, service: 'another.service' })
  tools.register({ ...stats, name: 'text_stats_extra' })
  for (const args of [{ ...target, name: 'TEXT_STATS' }, { ...target, service: 'LOCAL.TEXT' },
    { ...target, name: 'text' }, { ...target, name: 'text_stats ' }]) {
    assert.equal((await lookup(tools, 'miss-' + JSON.stringify(args), args)).reason, 'UNAVAILABLE')
  }
  assert.equal(ranks, 0)
  const search = await lookup(tools, 'query', { query: target.name, service: target.service })
  assert.ok(Array.isArray(search.output))
  assert.equal(search.output.length, 2)
  assert.ok(search.output.every(item => !('inputSchema' in item)))
  assert.deepEqual(tools.selected(ctx), [])
  const exact = await lookup(tools, 'exact', target)
  assert.equal(exact.status, 'succeeded')
  assert.deepEqual(exact.output, tools.selected(ctx)[0])
  assert.deepEqual(tools.selected(ctx).map(item => item.ref), [ref])
  assert.deepEqual(tools.selected({ ...ctx, taskId: 'another' }), [])
  assert.deepEqual((await lookup(tools, 'by-ref', { ref })).output, exact.output)
  assert.deepEqual(tools.find(ctx, target), exact.output)
  assert.equal(ranks, 1)
  assert.equal(executions, 0)
})

test('conflicting visible bindings and versions cannot be resolved by readiness or load permission', async t => {
  const tools = new ToolManager(database(t), {
    ...enabled, authorize: (_, tool, action) => tool.version !== '2' || action !== 'load',
  })
  let hooks = 0
  tools.setDiscoveryHook(async () => { hooks++ })
  const stats = createTextStats()
  tools.register(stats)
  const second = tools.register({ ...stats, bindingRef: 'different', available: () => false })
  assert.equal((await lookup(tools, 'bindings', target)).reason, 'AMBIGUOUS_TOOL')
  tools.unregister(second)
  tools.register({ ...stats, version: '2' })
  assert.equal((await lookup(tools, 'versions', target)).reason, 'AMBIGUOUS_TOOL')
  assert.deepEqual(tools.selected(ctx), [])
  assert.equal(hooks, 0)
})

test('one lazy refresh may only supply the exact requested pair and cannot choose between two bindings', async t => {
  const tools = new ToolManager(database(t), enabled)
  let refreshes = 0
  tools.setDiscoveryHook(async () => {
    const stats = createTextStats()
    if (++refreshes === 1) {
      tools.register({ ...stats, name: 'text_stats_extra' })
      tools.register({ ...stats, service: 'other' })
    } else {
      tools.register(stats)
      tools.register({ ...stats, bindingRef: 'different' })
    }
  })
  assert.equal((await lookup(tools, 'near', target)).reason, 'UNAVAILABLE')
  assert.equal(refreshes, 1)
  assert.equal((await lookup(tools, 'multiple', target)).reason, 'AMBIGUOUS_TOOL')
  assert.equal(refreshes, 2)
  assert.deepEqual(tools.selected(ctx), [])
})

test('a visibility change during the live binding check rolls back the pending task selection', t => {
  let visible = true
  const tools = new ToolManager(database(t), {
    ...enabled, authorize: (_, __, action) => action !== 'discover' || visible,
  })
  tools.register({ ...createTextStats(), available: () => { visible = false; return true } })
  assert.throws(() => tools.find(ctx, target), /UNAVAILABLE/)
  assert.deepEqual(tools.selected(ctx), [])
})

test('discovery and load are separate grants, checked again after lazy discovery and for each new selection', async t => {
  let deny = 'load'
  let online = true
  const tools = new ToolManager(database(t), {
    ...enabled,
    authorize: (caller, tool, action) => tool.name === 'find_tool' ||
      (caller.actorId === ctx.actorId && caller.taskId === ctx.taskId && tool.bindingRef !== 'hidden' && action !== deny),
  })
  const hooks: unknown[] = []
  tools.setDiscoveryHook(async (_, input) => {
    hooks.push(input)
    tools.register({ ...createTextStats(), available: () => online })
    tools.register({ ...createTextStats(), bindingRef: 'hidden' })
  })
  assert.equal((await lookup(tools, 'load-denied', target)).reason, 'UNAVAILABLE')
  deny = 'discover'
  assert.equal((await lookup(tools, 'hidden', target)).reason, 'UNAVAILABLE')
  deny = 'execute'
  online = false
  assert.equal((await lookup(tools, 'offline', target)).reason, 'OFFLINE_OR_IDENTITY_CHANGED')
  assert.deepEqual(tools.selected(ctx), [])
  online = true
  assert.equal((await lookup(tools, 'permitted', target)).status, 'succeeded')
  const other = { ...ctx, actorId: 'another-actor' }
  assert.equal((await lookup(tools, 'other', target, other)).reason, 'UNAVAILABLE')
  assert.deepEqual(tools.selected(other), [])
  const foreign = { ...ctx, taskId: 'another-task' }
  assert.equal((await lookup(tools, 'foreign', target, foreign)).reason, 'UNAVAILABLE')
  assert.deepEqual(tools.selected(foreign), [])
  assert.deepEqual(hooks, [{ query: target.name, service: target.service, exact: true }])
})

test('a task cannot silently replace a previously selected binding or version after restart', async t => {
  const db = database(t)
  const first = new ToolManager(db, enabled)
  first.register(createTextStats())
  assert.equal((await lookup(first, 'pin', target)).status, 'succeeded')
  for (const change of [{ bindingRef: 'new-account' }, { version: '2' }]) {
    const resumed = new ToolManager(db, enabled)
    const ref = resumed.register({ ...createTextStats(), ...change })
    const id = 'resume-' + ref
    const denied = await lookup(resumed, id, target, { ...ctx, runId: id })
    assert.equal(denied.reason, 'OFFLINE_OR_IDENTITY_CHANGED')
    assert.deepEqual(resumed.selected(ctx), [])
    const fresh = { ...ctx, taskId: id }
    assert.equal((await lookup(resumed, id, target, fresh)).status, 'succeeded')
    assert.deepEqual(resumed.selected(fresh).map(tool => tool.ref), [ref])
  }
})

test('HostConnectors exact discovery only refreshes the requested configured MCP tool and never calls it', async t => {
  const api = await startServer()
  const unrelated = await startServer()
  const db = new SqliteStore()
  const host = new HostConnectors(db, 'owner')
  t.after(async () => { host.close(); db.close(); await api.close(); await unrelated.close() })
  const config = { tools: ['inspect', 'erase'], actors: [ctx.actorId], serverName: 'fixture' }
  host.configure([{ ...config, id: 'reports', url: api.url }, { ...config, id: 'other', url: unrelated.url }])
  const tools = new ToolManager(db, enabled)
  let granted = true
  host.bind(tools, ctx, () => granted)
  const input = { service: 'reports', name: 'inspect' }
  const misses = [{ ...input, service: 'Reports' }, { ...input, name: 'Inspect' }, { ...input, name: 'ins' }]
  for (const [i, args] of misses.entries()) {
    assert.equal((await lookup(tools, 'miss-' + i, args)).reason, 'UNAVAILABLE')
  }
  assert.equal(api.calls.length, 0)
  const found = await lookup(tools, 'load', input)
  assert.equal(found.status, 'succeeded')
  assert.deepEqual(found.output, tools.selected(ctx)[0])
  assert.deepEqual(tools.search(ctx, '').map(item => item.name), ['inspect'])
  granted = false
  assert.equal((await lookup(tools, 'revoked', input)).reason, 'OFFLINE_OR_IDENTITY_CHANGED')
  assert.deepEqual(tools.selected(ctx), [])
  assert.deepEqual(api.calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list'])
  assert.deepEqual(unrelated.calls, [])
})

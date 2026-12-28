import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { EffectAuthority } from '../src/kernel/effects/index.ts'
import { ProviderActionGateway } from '../src/harness/model/gateway.ts'
import {
  ToolManager, createTextReader, createTextStats, intentDigest, toolRef,
  type Tool, type ToolCall, type ToolContext, type ToolManagerOptions,
  type ToolResponse, type ToolResult,
} from '../src/harness/tools/index.ts'

const ctx: ToolContext = { taskId: 'annual', actorId: 'writer', runId: 'run1', main: true, purpose: 'report' }
const allow = { authorize: () => true }
const msg = { to: '甲', file: 'yearly@3' }
const call = (id: string, ref: string, args: Record<string, unknown> = msg): ToolCall => ({ id, ref, args })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function db(t: TestContext): SqliteStore {
  const store = new SqliteStore()
  t.after(() => store.close())
  return store
}

function sender(execute: Tool['execute'], bindingRef = 'sender-a'): Tool {
  return {
    name: 'send', service: 'mail', bindingRef, version: '1', description: '发邮件',
    effect: 'external', recoverable: true,
    inputSchema: { type: 'object', required: ['to', 'file'], additionalProperties: false,
      properties: { to: { type: 'string' }, file: { type: 'string' } } },
    execute,
  }
}

function fakeClock() {
  let now = 0
  const delays: number[] = []
  return {
    delays,
    now: () => now,
    sleep: async (ms: number) => { delays.push(ms); now += ms },
    advance: (ms: number) => { now += ms },
  }
}

test('Only permitted descriptions are discoverable. Selection stays in its task and never grants access.', t => {
  const store = db(t)
  const deny = new ToolManager(store)
  const ref = deny.register(createTextStats())
  assert.deepEqual(deny.search(ctx, ''), [])
  assert.throws(() => deny.load(ctx, ref), /UNAVAILABLE/)
  let permitted = true
  let seen: string[] = []
  const tools = new ToolManager(store, {
    authorize: (_, tool) => permitted && tool.effect === 'read',
    rank: (_, summaries) => {
      seen = summaries.map(item => item.name)
      return ['foreign-ref', ...summaries.map(item => item.ref)]
    },
  })
  tools.register(createTextStats())
  tools.register(sender(() => { throw new Error('not called') }))
  assert.deepEqual(tools.selected(ctx), [])
  const summaries = tools.search(ctx, '统计')
  assert.deepEqual(seen, ['text_stats'])
  assert.equal(summaries.length, 1)
  assert.equal('inputSchema' in summaries[0], false)
  assert.equal(tools.load(ctx, ref).inputSchema.type, 'object')
  assert.equal(tools.selected({ ...ctx, runId: 'run2' })[0].ref, ref)
  assert.deepEqual(tools.selected({ ...ctx, taskId: 'another' }), [])
  permitted = false
  assert.deepEqual(tools.selected(ctx), [])
  assert.throws(() => tools.load(ctx, ref), /UNAVAILABLE/)
})

test('Hybrid discovery keeps a cached offline reference, but requires a live match before loading', t => {
  const tools = new ToolManager(db(t), allow)
  let online = false
  const reader = { ...createTextReader({ read: () => '' }), available: () => online }
  const ref = tools.register(reader)
  assert.equal(tools.search(ctx, '读取')[0].availability, 'verify')
  assert.throws(() => tools.load(ctx, ref), /OFFLINE/)
  online = true
  assert.equal(tools.load(ctx, ref).availability, 'ready')
  assert.throws(() => tools.register({ ...reader, effect: 'external' }), /DEFINITION_VERSION_REUSED/)
  assert.deepEqual(tools.search(ctx, '', { service: 'not-here' }), [])
  assert.throws(() => tools.search(ctx, '', { offset: -1 }), /INVALID_PAGE/)
})

test('Arguments are checked without coercion, and reads resolve only through the caller-supplied view', async t => {
  const tools = new ToolManager(db(t), allow)
  let reads = 0
  const ref = tools.register(createTextReader({
    read: path => { reads++; assert.equal(path, 'report/2026.txt'); return '已核对' },
  }))
  for (const [id, args] of Object.entries({ wrong: { path: 1 }, extra: { path: 'a', write: true }, bad: { path: NaN } })) {
    assert.equal((await tools.execute(ctx, call(id, ref, args))).status, 'blocked')
  }
  for (const path of ['C:/secret', '../secret', '/secret', 'foo//x', 'foo/LPT1.txt', 'foo/file:stream', 'a\\x']) {
    assert.equal((await tools.execute(ctx, call(path, ref, { path }))).reason, 'INVALID_PATH')
  }
  assert.equal(reads, 0)
  const read = call('read', ref, { path: 'report/2026.txt' })
  assert.equal((await tools.execute(ctx, read)).output, '已核对')
  assert.equal((await tools.execute({ ...ctx, runId: 'resume' }, read)).output, '已核对')
  assert.equal(reads, 1)
  const stats = tools.register(createTextStats())
  const result = await tools.execute(ctx, call('stats', stats, { text: '甲\n😀' }))
  assert.deepEqual(result.output, { lines: 2, bytes: 8, characters: 3 })
})

test('P23 changing accounts invalidates a prior approval, even for identical names and definitions', async t => {
  const store = db(t)
  let executions = 0
  const execute: Tool['execute'] = () => { executions++; return { outcome: 'committed', receipt: 'mail-17' } }
  const first = new ToolManager(store, allow)
  const a = first.register(sender(execute))
  const request = call('send-one', a)
  const waiting = await first.execute(ctx, request)
  assert.equal(waiting.status, 'approval')
  assert.equal(first.approve(ctx, request.id, { digest: 'wrong' }).status, 'blocked')
  first.approve(ctx, request.id, { digest: waiting.digest })
  const resumed = new ToolManager(store, allow)
  const b = resumed.register(sender(execute, 'sender-b'))
  assert.notEqual(a, b)
  assert.equal((await resumed.execute(ctx, request)).status, 'blocked')
  assert.equal((await resumed.execute(ctx, { ...request, ref: b })).reason, 'INTENT_CHANGED')
  assert.equal(executions, 0)
  resumed.register(sender(execute))
  const result = await resumed.execute({ ...ctx, runId: 'run2' }, request)
  assert.equal(result.receipt, 'mail-17')
  assert.equal((await resumed.execute(ctx, request)).receipt, result.receipt)
  assert.equal(executions, 1)
  assert.equal(resumed.inspect({ ...ctx, actorId: 'other' }, request.id), undefined)
})

test('P38 final filtering and exact inputs govern release. A draft cannot stand in for the receipt.', async t => {
  const store = db(t)
  const sends: unknown[] = []
  let mode: 'change' | 'reject' | 'pass' = 'change'
  const options: ToolManagerOptions = {
    ...allow,
    filters: [() => mode === 'change' ? { type: 'replace', args: { ...msg, to: '乙' } } :
      mode === 'reject' ? { type: 'deny' } : { type: 'allow' }],
  }
  const tools = new ToolManager(store, options)
  const ref = tools.register(sender(args => {
    sends.push(args.to)
    return { outcome: 'committed', receipt: 'sent-to-a' }
  }))
  for (const next of ['change', 'reject', 'pass'] as const) {
    mode = next
    const item = call(next, ref)
    const pending = await tools.execute(ctx, item)
    assert.equal(pending.status, 'approval')
    assert.equal(sends.length, 0)
    assert.equal(tools.approve(ctx, next).status, 'pending')
    assert.equal((await tools.execute({ ...ctx, inputVersions: { source: '4' } }, item)).reason, 'INTENT_CHANGED')
    assert.equal((await tools.execute(ctx, call(next, ref, { ...msg, file: 'yearly@4' }))).reason, 'INTENT_CHANGED')
    const result = await tools.execute(ctx, item)
    assert.equal(result.status, mode === 'pass' ? 'succeeded' : 'blocked')
    assert.equal(result.receipt, mode === 'pass' ? 'sent-to-a' : undefined)
  }
  assert.deepEqual(sends, ['甲'])
})

test('External release requires a main run, an idempotent outlet, current authorization and unexpired approval', async t => {
  const clock = fakeClock()
  let granted = true
  let count = 0
  const tools = new ToolManager(db(t), {
    now: clock.now,
    authorize: (_, __, action) => action !== 'execute' || granted,
  })
  const adapter = sender(() => { count++; return { outcome: 'committed', receipt: 'x' } })
  const ref = tools.register(adapter)
  const request = call('target', ref)
  assert.equal((await tools.execute({ ...ctx, main: false }, request)).status, 'blocked')
  const unsupported = tools.register({ ...adapter, bindingRef: 'legacy', recoverable: false })
  assert.equal((await tools.execute(ctx, call('legacy', unsupported))).reason, 'MANUAL_OUTLET_REQUIRED')
  await tools.execute(ctx, request)
  tools.approve(ctx, 'target', { expiresAt: 12 })
  clock.advance(13)
  assert.equal((await tools.execute(ctx, request)).status, 'approval')
  tools.approve(ctx, 'target')
  granted = false
  assert.equal((await tools.execute(ctx, request)).status, 'blocked')
  assert.equal(count, 0)
})

test('Safe transport retries use 1/2/4 seconds, one effect ID and a fresh metered attempt each time', async t => {
  const clock = fakeClock()
  const store = db(t)
  const attempts: string[] = []
  const effects = new Set<string>()
  const tools = new ToolManager(store, { ...clock, ...allow, preapproved: () => true })
  const ref = tools.register(sender((_, actual) => {
    attempts.push(actual.requestId)
    effects.add(actual.effectId)
    return actual.attempt < 4 ? { outcome: 'not_started', retryable: true, code: 'BUSY' }
      : { outcome: 'committed', receipt: 'mailed' }
  }))
  const result = await tools.execute({ ...ctx, beforeAttempt: info => {
    store.set('test.debits', info.requestId, info.attempt)
    return true
  } }, call('send', ref))
  assert.equal(result.attempts, 4)
  assert.equal(result.receipt, 'mailed')
  assert.deepEqual(clock.delays, [1000, 2000, 4000])
  assert.equal(new Set(attempts).size, 4)
  assert.equal(effects.size, 1)
  assert.deepEqual(store.list('test.debits'), [1, 2, 3, 4])
})

test('Retry caps, service wait time, authorization, deadline and attempt budget are all enforced', async t => {
  const store = db(t)
  for (const variant of ['cap', 'deadline', 'meter', 'permission', 'normal']) {
    let enabled = true
    const clock = fakeClock()
    const tools = new ToolManager(store, {
      now: clock.now,
      maxRetries: variant === 'cap' ? 0 : 1,
      authorize: (_, __, action) => action !== 'execute' || enabled,
      sleep: async ms => { await clock.sleep(ms); if (variant === 'permission') enabled = false },
    })
    const ref = tools.register({ ...createTextStats(), execute: () =>
      ({ code: 'BUSY', retryable: true, outcome: 'not_started', retryAfterMs: 8000 }) })
    const request = call(variant, ref, { text: 'hello' })
    const result = await tools.execute({
      ...ctx, deadline: variant === 'deadline' ? 8000 : 30_000,
      beforeAttempt: info => variant !== 'meter' || info.attempt < 2,
    }, request)
    assert.equal(tools.inspect(ctx, variant)?.attempts, variant === 'normal' ? 2 : 1)
    assert.equal(result.status, variant === 'meter' || variant === 'permission' ? 'blocked' : 'failed')
    assert.deepEqual(clock.delays, ['cap', 'deadline'].includes(variant) ? [] : [8000])
  }
})

test('Independent reads overlap, writes stay serial, failures hold dependants, duplicate call ids never dispatch', async t => {
  const tools = new ToolManager(db(t), { ...allow, parallelism: 2, preapproved: () => true })
  const events: string[] = []
  const release = deferred<void>()
  const reader = tools.register({ ...createTextStats(), execute: async (_, actual) => {
    events.push(actual.operationId)
    if (actual.operationId === 'a') await release.promise
    if (actual.operationId === 'b') release.resolve()
    return { output: actual.operationId }
  } })
  const writer = tools.register(sender(async (_, actual) => {
    events.push(actual.operationId)
    await Promise.resolve()
    events.push('finish-' + actual.operationId)
    return { outcome: 'committed', receipt: actual.operationId }
  }))
  const read = (id: string) => call(id, reader, { text: 'report' })
  const results = await tools.batch(ctx, [
    read('a'), read('b'), { ...call('c', writer), dependsOn: ['a', 'b'] }, call('d', writer),
    { ...read('e'), dependsOn: ['missing'] }, read('f'),
  ])
  assert.deepEqual(events, ['a', 'b', 'c', 'finish-c', 'd', 'finish-d', 'f'])
  assert.equal(results[4].reason, 'DEPENDENCY_UNRESOLVED')
  assert.deepEqual(results.map(r => r.id), ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.ok((await tools.batch(ctx, [read('z'), read('z')])).every(r => r.status === 'blocked'))
  assert.ok(!events.includes('z'))
})

test('Unknown sends survive reconnect. Only precise evidence unlocks a later write.', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'maxfo-tools-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'test.sqlite')
  let db = new SqliteStore(path)
  let count = 0
  const adapter = sender(() => {
    count++
    return count === 1 ? { outcome: 'unknown', code: 'TIMEOUT', retryable: true }
      : { outcome: 'committed', receipt: 'second' }
  })
  const configure = () => {
    const manager = new ToolManager(db, { ...allow, preapproved: () => true })
    manager.register(adapter)
    return manager
  }
  let tools = configure()
  const first = call('old', toolRef(adapter))
  const result = await tools.execute(ctx, first)
  assert.equal(result.status, 'unknown')
  db.close()
  db = new SqliteStore(path)
  tools = configure()
  try {
    assert.equal((await tools.execute(ctx, first)).status, 'unknown')
    const second = call('new', first.ref)
    assert.equal((await tools.execute(ctx, second)).reason, 'PREVIOUS_WRITE_PENDING')
    const read = call('read', tools.register(createTextStats()), { text: 'other' })
    assert.equal((await tools.execute(ctx, read)).status, 'succeeded')
    const evidence = { operationId: first.id, effectId: result.effectId!, ref: first.ref,
      digest: intentDigest(ctx, first), receipt: 'mail-id', outcome: 'committed' as const }
    assert.equal(tools.reconcile(ctx, first.id, { ...evidence, ref: 'other' }).status, 'blocked')
    assert.equal(tools.reconcile(ctx, first.id, { ...evidence, outcome: 'not_started' }).reason, 'UNSEALED')
    assert.equal(count, 1)
    assert.equal(tools.reconcile(ctx, first.id, evidence).status, 'succeeded')
    assert.equal(tools.reconcile(ctx, first.id, evidence).status, 'succeeded')
    assert.equal(tools.reconcile(ctx, first.id, { ...evidence, receipt: 'other' }).status, 'blocked')
    assert.equal((await tools.execute(ctx, second)).receipt, 'second')
    assert.equal(count, 2)
  } finally {
    db.close()
  }
})

test('Cancellation releases a caller, retains the late result and reports it once without restarting the task', async t => {
  const started = deferred<void>()
  const exported = deferred<ToolResponse>()
  const arrived = deferred<void>()
  const completed: ToolResult[] = []
  const tools = new ToolManager(db(t), { ...allow, preapproved: () => true,
    onResult: (_, result) => { completed.push(result); arrived.resolve() } })
  const ref = tools.register(sender(() => { started.resolve(); return exported.promise }))
  const pending = tools.execute(ctx, call('export', ref))
  await started.promise
  tools.cancel(ctx, 'export')
  const stopped = await pending
  assert.equal(stopped.status, 'unknown')
  assert.equal(stopped.stopped, true)
  exported.resolve({ outcome: 'committed', receipt: 'export-1', output: '报告已生成' })
  await arrived.promise
  assert.equal(completed[0].output, '报告已生成')
  assert.equal(completed[0].stopped, true)
  assert.equal((await tools.execute(ctx, call('export', ref))).receipt, 'export-1')
  assert.equal(completed.length, 1)
})

test('P39 sensitive material is removed before local retention, notification and model return', async t => {
  const store = db(t)
  const reports: ToolResult[] = []
  const tools = new ToolManager(store, { ...allow, onResult: (_, result) => reports.push(result) })
  const ref = tools.register({ ...createTextStats(), execute: () =>
    ({ output: { normal: '年度报告', password: 'do-not-record-123' } }) })
  const result = await tools.execute(ctx, call('sensitive', ref, { text: 'test' }))
  for (const value of [result, reports, store.list('harness.tools.operations.v1')]) {
    assert.doesNotMatch(JSON.stringify(value), /do-not-record/)
    assert.match(JSON.stringify(value), /年度报告/)
  }
})

test('The resident discovery tool returns summaries, then a single schema and no execution', async t => {
  const tools = new ToolManager(db(t), {
    ...allow, embed: text => text.includes('统计') || text.includes('长度') ? [1, 0] : [0, 1],
  })
  let reads = 0
  const stats = tools.register({ ...createTextStats(), execute: () => { reads++; return { output: 3 } } })
  tools.register(createTextReader({ read: () => 'unused' }))
  const [lookup] = tools.definitions(ctx)
  assert.equal(lookup.name, 'find_tool')
  assert.equal(tools.definitions(ctx).length, 1)
  const search = await tools.execute(ctx, call('search', lookup.ref, { query: '长度' }))
  assert.deepEqual((search.output as { ref: string }[]).map(item => item.ref), [stats])
  assert.doesNotMatch(JSON.stringify(search.output), /inputSchema/)
  const load = await tools.execute(ctx, call('select', lookup.ref, { ref: stats }))
  assert.match(JSON.stringify(load.output), /inputSchema/)
  assert.deepEqual(tools.selected(ctx).map(item => item.ref), [stats])
  assert.deepEqual(tools.definitions(ctx, [stats]).map(item => item.ref), [lookup.ref, stats])
  assert.equal(reads, 0)
})

test('P35 gateway callbacks are bound to the original parent request and real tool evidence', async t => {
  const store = db(t)
  const sends: string[] = []
  const manager = new ToolManager(store, {
    ...allow, preapproved: (_, __, request) => request.args.to === '甲' && request.args.file === 'yearly@3',
  })
  const ref = manager.register(sender(args => {
    sends.push(String(args.to))
    return { outcome: 'committed', receipt: 'provider-delivery' }
  }))
  const gateway = () => new ProviderActionGateway(store, {
    authorize: (_, request) => request.args.to === '甲' && request.args.file === 'yearly@3',
    execute: async (_, request) => {
      await manager.execute(ctx, request)
      throw new Error('Simulated lost response after successful delivery')
    },
    inspect: (_, id) => manager.inspect(ctx, id),
  })
  const proposal = call('a', ref)
  const first = gateway()
  first.open('ordinary', { mode: 'suggest' })
  assert.equal((await first.propose('ordinary', proposal)).status, 'blocked')
  first.open('fixed', { mode: 'fixed', call: proposal })
  assert.equal((await first.propose('fixed', call('a', ref, { ...msg, file: 'yearly@4' }))).status, 'blocked')
  assert.throws(() => first.open('uncontrolled', { mode: 'dynamic', maxCalls: 1, intercept: false }))
  first.open('parent', { mode: 'dynamic', intercept: true, maxCalls: 1 })
  const sent = await first.propose('parent', proposal)
  assert.equal(sent.status, 'unknown')
  assert.equal(first.inspect('parent').sealed, false)
  assert.equal((await first.propose('parent', call('b', ref, { ...msg, to: '乙' }))).status, 'blocked')
  assert.equal((await first.propose('parent', call('c', ref))).status, 'blocked')
  const resumed = gateway()
  resumed.seal('parent')
  const log = resumed.reconcile('parent')
  assert.equal(log.actions.length, 1)
  assert.equal(log.actions[0].result?.receipt, 'provider-delivery')
  assert.equal((await resumed.propose('parent', proposal)).receipt, 'provider-delivery')
  assert.deepEqual(sends, ['甲'])
})

test('P37 a revoked parent grant invalidates prior tool approval at the final authority check', async t => {
  const store = db(t)
  const clock = fakeClock()
  const authority = new EffectAuthority(store, { now: clock.now })
  const lease = authority.acquire({ domain: 'project', deviceId: 'primary', expectedFence: 0, ttlMs: 10_000 })
  const scope = { actions: ['write'], resource: 'report', purpose: 'report', expiresAt: 9000 }
  authority.grant({ ...scope, id: 'owner', subject: 'primary', delegable: true, lease })
  authority.delegate('owner', { ...scope, id: 'tool', subject: ctx.actorId })
  let writes = 0
  const tools = new ToolManager(store, {
    now: clock.now,
    authorize: (current, _, action) => action !== 'execute' ||
      authority.allows({ grantId: 'tool', subject: current.actorId, action: 'write', resource: 'report', purpose: 'report' }),
    filters: [() => { authority.revoke('owner'); return { type: 'allow' } }],
  })
  const ref = tools.register(sender(() => { writes++; return { outcome: 'committed', receipt: 'r' } }))
  const attempt = call('attempt', ref)
  assert.equal((await tools.execute(ctx, attempt)).status, 'approval')
  tools.approve(ctx, 'attempt')
  assert.equal((await tools.execute(ctx, attempt)).status, 'blocked')
  assert.equal(writes, 0)
})

test('Only reviewed parameter renames on unstarted reads survive a service upgrade', async t => {
  const store = db(t)
  const original = createTextReader({ read: path => 'v1 ' + path })
  const newer: Tool = {
    ...original, version: '2',
    inputSchema: {
      type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'],
      additionalProperties: false,
    },
    execute: args => ({ output: 'v2 ' + args.file_path }),
  }
  const other = { ...newer, bindingRef: 'other-account' }
  const first = new ToolManager(store, allow)
  const from = first.register(original)
  first.load(ctx, from)
  const read = (id: string) => call(id, from, { path: id + '.txt' })
  assert.equal((await first.execute(ctx, read('20'))).output, 'v1 20.txt')
  const after = new ToolManager(store, { ...allow,
    readMigrations: [newer, other].map(tool => ({ from, to: toolRef(tool), rename: { path: 'file_path' } })),
  })
  const to = after.register(newer)
  assert.throws(() => after.adaptRead(ctx, read('20'), to), /PRIOR_OPERATION/)
  assert.throws(() => after.adaptRead(ctx, read('21'), after.register(other)), /UNVERIFIED_UPGRADE/)
  const mapped = after.adaptRead(ctx, read('21'), to)
  assert.deepEqual(mapped.args, { file_path: '21.txt' })
  assert.equal((await after.execute(ctx, mapped)).output, 'v2 21.txt')
  assert.equal(after.inspect(ctx, '20')?.output, 'v1 20.txt')
})

test('A late first reader cannot overwrite the recovered result in another run', async t => {
  const store = db(t)
  const slow = new ToolManager(store, allow)
  const fast = new ToolManager(store, allow)
  const release = deferred<ToolResponse>()
  const ref = slow.register({ ...createTextStats(), execute: () => release.promise })
  fast.register({ ...createTextStats(), execute: () => ({ output: 'new' }) })
  const read = call('recover', ref, { text: 'x' })
  const inFlight = slow.execute(ctx, read)
  const recovered = await fast.execute({ ...ctx, runId: 'new-run' }, read)
  assert.equal(recovered.output, 'new')
  assert.equal(recovered.attempts, 2)
  release.resolve({ output: 'old' })
  await inFlight
  assert.equal(slow.inspect(ctx, read.id)?.output, 'new')
})

test('Cancelling during metering rolls back the debit and never reaches the outlet', async t => {
  const store = db(t)
  const tools = new ToolManager(store, { ...allow, preapproved: () => true })
  const stop = new AbortController()
  let count = 0
  const ref = tools.register(sender(() => { count++; return { outcome: 'committed', receipt: 'x' } }))
  const result = await tools.execute({ ...ctx, signal: stop.signal, beforeAttempt: () => {
    store.set('test.debits', 'attempt', 1)
    stop.abort()
    return true
  } }, call('cancel', ref))
  assert.equal(result.status, 'blocked')
  assert.equal(store.list('test.debits').length, 0)
  assert.equal(count, 0)
})

test('P39 a credential in a purported external receipt cannot become a stored reference', async t => {
  const store = db(t)
  const manager = new ToolManager(store, { ...allow, preapproved: () => true })
  const ref = manager.register(sender(() => ({
    outcome: 'committed', receipt: 'password=should-never-be-stored',
  })))
  const pending = await manager.execute(ctx, call('secret-receipt', ref))
  assert.equal(pending.status, 'unknown')
  assert.equal(pending.receipt, undefined)
  assert.equal(manager.reconcile(ctx, pending.id, {
    operationId: pending.id, ref, digest: pending.digest!, effectId: pending.effectId!,
    receipt: 'Bearer should-never-be-stored', outcome: 'committed',
  }).status, 'blocked')
  assert.doesNotMatch(JSON.stringify(store.list('harness.tools.operations.v1')), /should-never-be-stored/)
})

test('Preparation cannot dispatch inside an outer transaction or pass extra host credentials to a tool', async t => {
  const store = db(t)
  const tools = new ToolManager(store, { ...allow, preapproved: () => true })
  let actual: unknown
  const ref = tools.register(sender((_, current) => {
    actual = current
    return { outcome: 'committed', receipt: 'sent' }
  }))
  const item = call('separate', ref)
  let pending!: Promise<ToolResult>
  store.transaction(() => { pending = tools.execute(ctx, item) })
  assert.equal((await pending).reason, 'OUTER_TRANSACTION')
  assert.equal(actual, undefined)
  const hostContext = { ...ctx, privateHostData: 'do-not-forward' }
  assert.equal((await tools.execute(hostContext, item)).status, 'succeeded')
  assert.doesNotMatch(JSON.stringify(actual), /do-not-forward/)
})

test('Policy failures are never an implicit allow, tool failure message, or execution debit', async t => {
  const store = db(t)
  const throws = (): never => { throw new Error('Bearer do-not-forward') }
  const adapter = sender(throws)
  const request = call('policy-blocked', toolRef(adapter))
  for (const options of [
    { preapproved: throws }, { preapproved: () => true, filters: [throws] }, { preapproved: () => true },
  ]) {
    const manager = new ToolManager(store, { ...allow, ...options })
    manager.register(adapter)
    const result = await manager.execute({ ...ctx, beforeAttempt: () => {
      store.set('test.debits', 'denied', 'pending')
      return false
    } }, request)
    assert.equal(result.status, 'blocked')
    assert.doesNotMatch(JSON.stringify(result), /do-not-forward/)
    assert.equal(store.list('test.debits').length, 0)
    assert.equal(manager.inspect(ctx, request.id), undefined)
  }
})

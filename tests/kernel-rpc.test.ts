import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { AssemblyHost, type AssemblySpec } from '../src/kernel/assembly/index.ts'
import { FrameDecoder, FrameError, ProcessBudget, RpcError, RpcSupervisor, encodeFrame, createRpcAdapter,
  transportAttempt, type Fault, type RpcBinding, type RpcCallback, type RpcSupervisorOptions } from '../src/kernel/rpc/index.ts'

const fixture = readFileSync(new URL('./fixtures/rpc/plugin.mjs', import.meta.url), 'utf8')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const fails = (code: Fault) => (error: unknown) => error instanceof RpcError && error.code === code

function setup(t: TestContext, fault = 'none', options: Partial<RpcSupervisorOptions> = {},
               callbacks: RpcCallback[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-fixture-'))
  const entry = join(root, 'plugin.mjs')
  const source = fixture.replace("const fault = 'none'", "const fault = '" + fault + "'")
    .replaceAll('text@1', fault === 'assembly' ? 'org.example.text@1' : 'text@1')
  writeFileSync(entry, source, { flag: 'wx' })
  const pool = new RpcSupervisor({
    allowed: [{ entry, sha256: hash(source) }],
    authorize: () => true, killMs: 1000, ...options
  })
  const binding: RpcBinding = {
    profileId: 'desktop', partitionId: 'space', pluginId: 'test', activationId: 'active',
    planDigest: hash('plan'), entry, trust: 'trusted', callbacks,
    services: ['echo', 'delay', 'info', 'reverse', 'stream', 'crash', 'malformed', 'write']
      .map(method => ({ slot: 'text@1', method, version: '1.0.0', effect: method === 'write' ? 'write' : 'read' }))
  }
  t.after(async () => {
    await pool.close()
    assert.equal(pool.usage.hosts, 0)
    unlinkSync(entry)
    rmdirSync(root)
  })
  const host = pool.bind(binding)
  const invoke = (method: string, value: unknown = {}) =>
    host.invoke('text@1', method, value, { operationId: randomUUID() })
  return { host, pool, binding, invoke }
}

test('T25 · fragmented and coalesced UTF-8 frames, even inside emoji', () => {
  const message = { jsonrpc: '2.0', id: 3, result: { '键': ['值', '😊', 'escaped" :'] } }
  const one = encodeFrame(message)
  const bytes = Buffer.concat([one, one])
  for (let split = 0; split <= bytes.length; split++) {
    const decoder = new FrameDecoder()
    const output: unknown[] = []
    decoder.push(bytes.subarray(0, split), value => output.push(value))
    decoder.push(bytes.subarray(split), value => output.push(value))
    decoder.end()
    assert.deepEqual(output, [message, message])
  }
  const decoder = new FrameDecoder()
  let count = 0
  for (const byte of bytes) decoder.push(Buffer.of(byte), () => count++)
  decoder.end()
  assert.equal(count, 2)
})

test('T25 · length, malformed JSON, duplicate escaped keys, invalid numbers and partial stream', () => {
  const push = (bytes: Buffer) => new FrameDecoder().push(bytes, () => assert.fail('accepted invalid frame'))
  for (const header of ['Content-Length: 1048577', 'Content-Length: 999999999999999999999999',
    'Content-Length: -1', 'Content-Length: 0', 'Content-Length: 5\r\nContent-Length: 5',
    'Content-Length: 1.9', 'Content-Length: 2\r\nContent-Type: application/octet-stream',
    'Content-Length: ' + '1'.repeat(1200)]) {
    assert.throws(() => push(Buffer.from(header + '\r\n\r\n')), FrameError)
  }
  for (const body of [Buffer.from('{"x":1,"\\u0078":2}'), Buffer.from('[{}]'),
    Buffer.from('{"x":1e999}'), Buffer.from('{"x":9007199254740992}'), Buffer.from('{"x":}'),
    Buffer.from([123, 34, 255, 34, 58, 49, 125])]) {
    assert.throws(() => push(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body])), FrameError)
  }
  for (const value of [undefined, NaN, Infinity, BigInt(1), new Date(), { f: () => true }]) {
    assert.throws(() => encodeFrame({ value }), FrameError)
  }
  const decoder = new FrameDecoder()
  decoder.push(Buffer.from('Content-Length: 8\r\n\r\n{'), () => assert.fail())
  assert.throws(() => decoder.end(), FrameError)
})

test('T11/KX04 · cold startup coalesces, waiters expire independently, responses correlate by id', async t => {
  const { host, invoke } = setup(t, 'slow', { protocols: [2, 1] })
  const early = host.start(10)
  const batch = Promise.all(Array.from({ length: 20 }, () => invoke('info')))
  await assert.rejects(early, fails('DEADLINE_EXCEEDED'))
  assert.equal(host.status.inFlight, 0)
  assert.equal(host.status.queued, 0)
  const infos = await batch as { pid: number, keys: string[], write: boolean, child: boolean }[]
  assert.equal(new Set(infos.map(v => v.pid)).size, 1)
  assert.equal(infos[0].write, false)
  assert.equal(infos[0].child, false)
  assert.ok(!infos[0].keys.some(key => /node_options|secret|password|token|api_key/i.test(key)))
  assert.equal(host.status.protocol, 2)
  assert.deepEqual(await Promise.all([
    invoke('delay', { value: '一', delay: 60 }), invoke('echo', '二')
  ]), ['一', '二'])
  await host.pause()
  await assert.rejects(invoke('echo'), fails('NOT_READY'))
  assert.deepEqual(await host.checkpoint(), { cancelled: 0, acknowledged: 0 })
  await host.resume()
  assert.equal(await invoke('echo', 'abc'), 'abc')
})

test('T26/T31 · only current call, declared callback, live authorization and actual partition can grant access', async t => {
  let calls = 0
  let allowed = true
  const { invoke } = setup(t, 'none', {
    authorize: ctx => ctx.identity.partitionId === 'space' && (ctx.direction === 'forward' || allowed)
  }, [{
    slot: 'facts@1', method: 'get', version: '1.0.0', effect: 'read',
    handle(input, context) {
      calls++
      assert.equal(context.identity.pluginId, 'test')
      return 'value-' + String(input)
    }
  }])
  assert.equal(await invoke('reverse', { key: 2 }), 'value-2')
  assert.deepEqual(await invoke('reverse', { key: 3, impostor: true }), { denied: 1300 })
  assert.deepEqual(await invoke('reverse', { key: 3, override: 'stale' }), { denied: 1300 })
  assert.deepEqual(await invoke('reverse', { key: 3, control: 'host.approve' }), { denied: -32601 })
  allowed = false
  assert.deepEqual(await invoke('reverse', { key: 3 }), { denied: 1300 })
  assert.equal(calls, 1)
})

test('T27 · host and tool reservations are independent, no fallback or shared partition', async t => {
  const budget = new ProcessBudget(1, 8)
  const release = budget.reserve('tool', 8)
  assert.throws(() => budget.reserve('tool'), fails('BUSY'))
  assert.throws(() => budget.preflight(1, 1, 0), fails('BUSY'))
  const { host, binding, pool } = setup(t, 'none', { budget })
  const second = pool.bind({ ...binding, partitionId: 'distinct' })
  await host.start()
  assert.deepEqual(pool.usage, { hosts: 1, tools: 8, total: 9 })
  await assert.rejects(second.start(), fails('BUSY'))
  assert.equal(second.status.ready, false)
  release()
  release()
  await host.close()
  await second.start()
  assert.notEqual(host.identity?.hostEpoch, second.identity?.hostEpoch)
})

for (const fault of ['transport', 'challenge', 'contract', 'additional', 'duplicate', 'timeout', 'earlyExit']) {
  test('T28 · failed startup publishes nothing and reaps child · ' + fault, async t => {
    const { host, pool } = setup(t, fault, fault === 'timeout' ? { handshakeMs: 50 } : {})
    await assert.rejects(host.start(), fails(
      fault === 'timeout' ? 'DEADLINE_EXCEEDED' : fault === 'duplicate' ? 'PROTOCOL_VIOLATION' :
        fault === 'earlyExit' ? 'UNAVAILABLE' : 'INCOMPATIBLE'))
    assert.equal(host.status.ready, false)
    assert.equal(host.status.live, false)
    assert.equal(pool.usage.hosts, 0)
  })
}

test('T29 · abort both queued and active requests, then ignore late results', async t => {
  const { host, invoke } = setup(t, 'none', { slots: 1, maxWaiters: 1 })
  await host.start()
  const first = new AbortController()
  const second = new AbortController()
  const active = host.invoke('text@1', 'delay', { delay: 250, value: 'late' }, {
    operationId: '1', signal: first.signal
  })
  await delay(10)
  const queued = host.invoke('text@1', 'echo', {}, { operationId: '2', signal: second.signal })
  await delay(5)
  assert.equal(host.status.inFlight, 1)
  assert.equal(host.status.queued, 1)
  await assert.rejects(invoke('echo'), fails('BUSY'))
  second.abort()
  await assert.rejects(queued, fails('CANCELLED'))
  first.abort()
  await assert.rejects(active, fails('CANCELLED'))
  await delay(275)
  assert.equal((await invoke('info') as { cancelled: number }).cancelled, 1)
  assert.equal(await invoke('echo', 'new'), 'new')
})

test('T29 · progress requires ordered consumption, window overflow withdraws the worker', async t => {
  const { host, invoke } = setup(t)
  const observed: unknown[] = []
  const onProgress = async ({ value }: { value: unknown }) => {
    await delay(2)
    observed.push(value)
  }
  const result = await host.invoke('text@1', 'stream', { count: 4 }, { operationId: 'op1', onProgress })
  assert.equal(result, 'done')
  assert.deepEqual(observed, [1, 2, 3, 4])
  assert.equal((await invoke('info') as { acknowledged: number }).acknowledged, 4)
  await assert.rejects(host.invoke('text@1', 'stream', { count: 17 }, { operationId: 'op2', onProgress }),
    fails('PROTOCOL_VIOLATION'))
  assert.equal(host.status.ready, false)
})

test('T29 · a volatile journal rejects a write before the worker receives it', async t => {
  const store = new SqliteStore()
  const { host, invoke } = setup(t, 'none', { store })
  t.after(() => store.close())
  const workerPid = async () => (await invoke('info') as { pid: number }).pid
  const pid = await workerPid()
  const identity = host.identity!
  // This fixture exits immediately on receipt of a write with drop=true.
  await assert.rejects(host.invoke('text@1', 'write', { drop: true }, { operationId: 'volatile' }),
    error => error instanceof RpcError && error.code === 'STORE_UNAVAILABLE' && error.outcome === 'not_started')
  assert.equal(transportAttempt(store, identity, 'volatile'), undefined)
  assert.equal(await workerPid(), pid)
  assert.equal(host.identity!.hostEpoch, identity.hostEpoch)
})

test('T29 · journal precedes a dispatched write, timeout and lost pipe both require reconciliation', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-rpc-write-'))
  const store = new SqliteStore(join(dir.path, 'transport.sqlite'))
  const { host } = setup(t, 'none', { store })
  t.after(() => { store.close(); dir.remove() })
  await host.start()
  await assert.rejects(host.invoke('text@1', 'write', { wait: true }, { operationId: 'timeout', timeoutMs: 55 }),
    fails('OUTCOME_UNKNOWN'))
  assert.equal(transportAttempt(store, host.identity!, 'timeout')?.state, 'unknown')
  await assert.rejects(host.invoke('text@1', 'write', { wait: true }, { operationId: 'timeout', attempt: 2 }),
    fails('IDEMPOTENCY_CONFLICT'))
  await delay(150)
  assert.equal(transportAttempt(store, host.identity!, 'timeout')?.state, 'unknown')
  assert.deepEqual(await host.invoke('text@1', 'write', {}, { operationId: 'ok' }), { accepted: true })
  assert.equal(transportAttempt(store, host.identity!, 'ok')?.state, 'replied')
  await assert.rejects(host.invoke('text@1', 'write', { drop: true }, { operationId: 'lost' }),
    fails('OUTCOME_UNKNOWN'))
  assert.equal(transportAttempt(store, host.identity!, 'lost')?.state, 'unknown')
})

test('T33 · no untrusted fallback, no launch for replaced approved bytes', async t => {
  const { pool, binding, host } = setup(t)
  assert.throws(() => pool.bind({ ...binding, pluginId: 'self-declared-admin', trust: 'restricted' }),
    fails('SANDBOX_UNAVAILABLE'))
  writeFileSync(binding.entry, '// replacement')
  await assert.rejects(host.start(), fails('UNTRUSTED_PACKAGE'))
  assert.equal(host.status.state, 'QUARANTINED')
  assert.equal(pool.usage.hosts, 0)
})

test('T34 · trusted worker ignoring stop is reclaimed, no slot leaked', async t => {
  const { host, pool } = setup(t, 'hungStop', { killMs: 400 })
  await host.start()
  await Promise.all([host.close(), host.close()])
  assert.equal(host.status.state, 'CLOSED')
  assert.equal(pool.usage.hosts, 0)
  await assert.rejects(host.start(), fails('SCOPE_CLOSED'))
})

test('supervision · three restart attempts, then quarantine until explicit reset', async t => {
  const { host, invoke } = setup(t, 'none', { circuitMs: 5 })
  const epochs = new Set<string>()
  for (let attempt = 0; attempt < 4; attempt++) {
    await host.start()
    epochs.add(host.identity!.hostEpoch)
    await assert.rejects(invoke('crash'), fails('UNAVAILABLE'))
    await delay(15)
  }
  assert.equal(epochs.size, 4)
  await assert.rejects(host.start(), fails('QUARANTINED'))
  host.reset()
  assert.equal(await invoke('echo', 'after explicit reset'), 'after explicit reset')
})

test('KX04 · assembly invokes the exact verified worker and withdraws it after worker failure', async t => {
  const { pool, binding } = setup(t, 'assembly')
  const pluginId = 'org.example.plugin'
  const bundleDigest = hash('verified-bundle')
  const spec: AssemblySpec = {
    profileId: 'desktop', planRev: 1,
    plugins: { [pluginId]: { mode: 'B', phase: 2, enabled: true, start: 'auto' } },
    bundles: [{
      bundle: pluginId, publisher: 'org.example', digest: bundleDigest, version: '1.0.0',
      plugins: [{ id: pluginId, version: '1.0.0', modes: ['B'],
        provides: [{ name: 'service', contract: 'org.example.text@1.0.0' }] }]
    }],
    contracts: [{
      id: 'org.example.text', version: '1.0.0', kind: 'single',
      methods: Object.fromEntries(binding.services.map(s => [
        s.method, { input: true, output: true, effect: s.effect }
      ]))
    }]
  }
  let assembly: AssemblyHost
  const failure = Promise.withResolvers<boolean>()
  const isolated = createRpcAdapter(pool, [{ pluginId, bundleDigest, entry: binding.entry, trust: 'trusted' }],
    identity => failure.resolve(assembly.fault(identity.pluginId, identity.activationId)))
  assembly = new AssemblyHost(spec, {}, {
    isolated, partitionId: 'trusted-preview',
    trust: (bundle, manifest, mode) => bundle.digest === bundleDigest && manifest.id === pluginId && mode === 'B'
  })
  try {
    await assembly.start()
    assert.equal(assembly.status, 'SERVING')
    assert.equal(await assembly.invoke('org.example.text', 'echo', 'real IPC'), 'real IPC')
    await assembly.pause(pluginId)
    await assembly.resume(pluginId)
    await assert.rejects(assembly.invoke('org.example.text', 'crash', {}))
    assert.ok(await failure.promise)
    assert.equal(assembly.inspect().plugins[0].state, 'FAULTED')
    assert.equal(pool.usage.hosts, 0)
  } finally {
    await assembly.stop()
  }
})

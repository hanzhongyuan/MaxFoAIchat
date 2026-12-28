import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'
import { TaskReviewer, TaskScheduler } from '../src/harness/tasks/index.ts'
import { AssemblyHost, createAssembly, PackageCatalog, packageBytes, preflight, Publication, type AssemblySpec,
  type Loader, type Manifest, type PackageManifest } from '../src/kernel/assembly/index.ts'
import { EffectLedger, paymentResource, type EffectIntent } from '../src/kernel/effects/index.ts'
import { EventBus, validateEventSnapshot } from '../src/kernel/events/index.ts'
import { eventNamespace } from '../src/kernel/events/registry.ts'
import { DomainStore, SqliteStore } from '../src/kernel/store/index.ts'

function disk(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-kernel-trace-'))
  const connections: SqliteStore[] = []
  t.after(() => {
    for (const db of connections) db.close()
    dir.remove()
  })
  const path = (name: string) => join(dir.path, name + '.sqlite')
  return Object.assign((name: string) => {
    const db = new SqliteStore(path(name))
    connections.push(db)
    return db
  }, { path })
}

const partition = { spaceId: 'team', writerDomainId: 'project', authorize: () => true }
const binding = { scopeId: 'room', id: 'job', type: 'work', endpoint: 'local.worker' }
const request = { scopeId: 'room', source: 'host', id: 'request', type: 'work', data: 'draft' }

test('T10/T39 manual observer retains exactly one undelivered item across restart and two replays', async t => {
  const open = disk(t)
  const first = open('events')
  let bus = new EventBus(first, partition)
  bus.start()
  bus.openScope('room')
  assert.throws(() => bus.subscribe({ ...binding, manual: true }), /MANUAL_MUST_BE_OBSERVER/)
  bus.subscribe({ ...binding, manual: true, role: 'observer' })
  const original = bus.publish(request)
  assert.deepEqual(original.targets, ['job'])
  bus.subscribe({ ...binding, id: 'late', endpoint: 'local.other' })
  assert.deepEqual(bus.publish(request), original)
  first.close()

  const calls: unknown[] = []
  const host = createAssembly([{
    id: binding.endpoint, start: 'manual',
    methods: { run: { input: true, output: true, handle: value => { calls.push(value); return value } } },
  }])
  t.after(() => host.stop())
  bus = new EventBus(open('events'), partition)
  bus.start()
  await host.start()
  assert.deepEqual(bus.publish(request), original)
  assert.throws(() => bus.publish({ ...request, data: 'changed' }), /IDEMPOTENCY_CONFLICT/)
  assert.equal(bus.claim(), undefined)
  assert.equal(host.inspect().plugins[0].ready, false)
  await assert.rejects(host.invoke(binding.endpoint, 'run', 'early'), { code: 'NOT_READY' })
  assert.deepEqual(bus.deliveries(original.key).map(d => [d.subscriptionId, d.attempt, d.failures, d.state]),
    [['job', 0, 0, 'PENDING']])
  assert.deepEqual(calls, [])

  await host.enable(binding.endpoint)
  assert.ok(host.inspect().plugins[0].ready)
  const result = await bus.drain({ job: async item => { await host.invoke(binding.endpoint, 'run', item.event.data) } })
  assert.deepEqual(result, { accepted: 1, consumed: 1, failed: [] })
  assert.deepEqual(calls, ['draft'])
  assert.deepEqual(bus.deliveries(original.key).map(d => [d.attempt, d.state]), [[1, 'ACKED']])
  assert.equal(bus.claim({ ready: ['job', 'late'] }), undefined)
  assert.deepEqual(bus.publish({ ...request, id: 'next' }).targets.sort(), ['job', 'late'])
})

function paymentFixture(db: SqliteStore, slot: string, strictUsage = false) {
  const ledger = new EffectLedger(db, { now: () => 100, strictUsage })
  const target = 'local.model'
  const payment = { payer: 'owner', grantId: 'pay' }
  const access = { subject: 'worker', resource: 'draft', action: 'write', grantId: 'work', purpose: 'edit' }
  const approver = { ...access, subject: 'owner', action: 'approve', grantId: 'approve' }
  const pay = { ...access, resource: paymentResource(payment.payer, target), action: 'pay', grantId: payment.grantId }
  for (const { subject, resource, purpose, action, grantId } of [access, approver, pay]) {
    ledger.authority.grant({ id: grantId, subject, resource, purpose, actions: [action], expiresAt: 900 })
  }
  const lease = ledger.authority.acquire({ domain: 'project', deviceId: 'old', expectedFence: 0, ttlMs: 500 })
  const intent: EffectIntent = {
    slot, lease, access, payment, target, operationId: 'op', businessKey: 'model-job', effectId: 'draft-revision',
    inputVersion: '1', parameters: { text: request.data }, kind: 'irreversible', recovery: 'idempotent', chargeable: true,
  }
  return { ledger, intent, payment, approver }
}

function paidRequest(db: SqliteStore, slot: string) {
  const { ledger, intent, payment, approver } = paymentFixture(db, slot)
  ledger.approve(intent, { id: 'accepted', approver, expiresAt: 500 })
  const decision = ledger.prepare(intent, { decisionId: 'release', approvalId: 'accepted', deadline: 400 })
  return { ledger, intent, decision, payment }
}

test('T66 an ACK without an inbox blocks takeover while the authoritative paid attempt settles exactly once', async t => {
  const open = disk(t)
  const source = new DomainStore(open('old'), 'team', 'project', 1)
  const bus = new EventBus(source, partition)
  bus.start()
  bus.openScope('room')
  bus.subscribe(binding)
  const work = bus.publish(request)
  const claim = bus.claim()!
  const receipt = bus.accept(claim)
  assert.ok(bus.ack(claim, receipt.id))
  assert.equal(validateEventSnapshot(source, partition), true)

  const control = open('authority')
  const { ledger, intent, decision, payment } = paidRequest(control, work.key)
  const send = t.mock.fn(() => undefined)
  const sent = await ledger.dispatch(decision.id, intent, send)
  assert.ok(sent.issued)
  assert.equal(ledger.attempt(decision.id).state, 'UNKNOWN')
  ledger.authority.relinquish(intent.lease)
  control.close()

  source.delete(eventNamespace(partition) + 'inbox', receipt.deliveryId)
  const bad = source.snapshot()
  const next = new EffectLedger(open('authority'), { now: () => 200 })
  const lease = next.authority.acquire({ domain: 'project', deviceId: 'new', expectedFence: 1, ttlMs: 500 })
  const target = new DomainStore(open('new'), 'team', 'project', lease.fence)
  const head = target.head()
  target.beginImport(bad.manifest, bad.digest)
  bad.chunks.forEach((rows, i) => target.stageChunk(bad.digest, i, rows))
  assert.throws(() => target.publish(bad.digest, view => validateEventSnapshot(view, partition)), /MISSING_RECEIPT/)
  assert.deepEqual(target.head(), head)
  assert.equal(target.publication(bad.digest), undefined)

  const original = next.atSlot(lease.domain, work.key)
  assert.ok(original?.attemptId)
  assert.deepEqual(original, sent.decision)
  assert.equal(next.claimQuery(original.id)?.attemptId, original.attemptId)
  assert.equal(next.claimUsageQuery(original.attemptId)?.attemptId, original.attemptId)
  assert.equal((await next.dispatch(original.id, intent, send)).issued, false)
  assert.equal(send.mock.callCount(), 1)
  assert.equal(next.usage(payment.payer).unknown, 1)
  const { attemptId, effectId, digest, businessKey } = original
  next.recordReceipt(original.id, { attemptId, effectId, digest, businessKey, outcome: 'confirmed', receiptRef: 'ok' })
  const bill = { attemptId, receiptRef: 'bill', units: { tokens: 17 } }
  assert.equal(next.recordUsage(bill), true)
  assert.equal(next.recordUsage(bill), false)
  assert.deepEqual(next.usage(payment.payer), { known: { tokens: 17 }, unknown: 0, complete: true })
  assert.deepEqual(next.pending(), [])
  assert.deepEqual(target.head(), head)
})

const trusted = { trust: () => true }
const version = '1.1.0'
const text = 'local.text'
const ids = ['local.tools.first', 'local.tools.second', 'local.tools.third']
const shape = { type: 'object', required: ['text'], additionalProperties: false,
  properties: { text: { type: 'string', maxLength: 4096 } } }

function bundlePlan(plugins: Manifest[], planRev = 1): AssemblySpec {
  return {
    profileId: 'office', planRev,
    contracts: plugins.map(({ id }) => ({ id, version, kind: 'single', methods: { run: { input: true, output: true } } })),
    plugins: Object.fromEntries(plugins.map(({ id }) => [id, { enabled: true, mode: 'A', phase: 2, start: 'auto' }])),
    bundles: [{ bundle: 'local.tools', publisher: 'local.tools', version: '1.0.' + planRev,
      digest: String(planRev).repeat(64), plugins }],
  }
}

function manifest(id: string, contract = id): Manifest {
  return { id, version, modes: ['A'], provides: [{ name: 'main', contract: contract + '@' + version, exportToChildren: true }] }
}

test('T13/T14 two implementations agree on the text contract and a third cannot take the locked slot', async () => {
  const plan = (count: number): AssemblySpec => ({
    ...bundlePlan(ids.slice(0, count).map(id => manifest(id, text))),
    contracts: [{ id: text, version, kind: 'single', methods: { normalize: { input: shape, output: shape } } }],
  })
  const slot = text + '@1'
  assert.throws(() => preflight(plan(2)), { code: 'AMBIGUOUS' })
  const calls: string[] = []
  const implementation = (normalize: (input: string) => string): Loader => ctx => ({
    services: { main: () => ({ normalize: input => {
      calls.push(ctx.plugin)
      return { text: normalize((input as { text: string }).text) }
    } }) },
  })
  const loaders = {
    [ids[0]]: implementation(s => s.replace(/^ +| +$/g, '')),
    [ids[1]]: implementation(s => {
      let start = 0, end = s.length
      while (start < end && s[start] === ' ') start++
      while (start < end && s[end - 1] === ' ') end--
      return s.slice(start, end)
    }),
    [ids[2]]: implementation(() => 'unexpected'),
  }
  const boundary = '中'.repeat(4095) + '😀'
  for (const id of ids.slice(0, 2)) {
    const key = id + '#main'
    const locked = preflight({ ...plan(2), bindings: { [slot]: key } }).bindings
    const host = new AssemblyHost(plan(3), loaders, { ...trusted, locked })
    try {
      await host.start()
      assert.deepEqual(host.plan.bindings[slot], [key])
      calls.length = 0
      const samples = [['', ''], ['   ', ''], ['  Ab  c  ', 'Ab  c'], [' \t a\n ', '\t a\n'], [boundary, boundary]]
      for (const [input, expected] of samples) {
        const result = await host.invoke(text, 'normalize', { text: input })
        assert.deepEqual(result, { text: expected })
        assert.deepEqual(await host.invoke(text, 'normalize', result), result)
      }
      for (const input of [null, {}, { text: 1 }, { text: 'ok', extra: true }, { text: boundary + 'x' }]) {
        await assert.rejects(host.invoke(text, 'normalize', input), { code: 'INVALID_ARGUMENT' })
      }
      assert.deepEqual(calls, Array(samples.length * 2).fill(id))
    } finally { await host.stop() }
  }
})

async function migration(t: TestContext, db: SqliteStore) {
  const plugins = ids.slice(0, 2).map(id => manifest(id))
  const started: string[] = []
  const load: Loader = ctx => {
    started.push(ctx.plugin + (ctx.trial ? ':trial' : ':live'))
    return { services: { main: () => ({ run: () => ctx.planRev }) } }
  }
  const loaders = { [ids[0]]: load, [ids[1]]: load }
  const host = new AssemblyHost(bundlePlan(plugins), loaders, trusted)
  t.after(() => host.stop())
  await host.start()
  const journal = new Publication(db, host.plan.profileId)
  const active = journal.initial(host.plan, 'current')
  const spec = bundlePlan(plugins, 2)
  const proposal = journal.preview(host.plan, preflight(spec), 'candidate')
  const options = { approvedId: proposal.id, host: trusted, trial: loaders, live: loaders, verifyData: () => true }
  started.length = 0
  return { host, journal, active, spec, proposal, options, started }
}

test('T51 failure of the second plugin in one bundle preserves both active services', async t => {
  const { host, journal, active, spec, proposal, options, started } = await migration(t, disk(t)('profile'))
  const handles = await Promise.all(ids.slice(0, 2).map(id => host.resolve(id)))
  t.after(async () => { for (const handle of handles) await handle.release() })
  const fail: Loader = () => {
    started.push(ids[1] + ':failed')
    throw new Error('second plugin failed to load')
  }
  await assert.rejects(journal.publish(host, proposal, spec, {
    ...options, trial: { ...options.trial, [ids[1]]: fail },
  }), { code: 'UNAVAILABLE' })
  assert.deepEqual(started.sort(), [ids[0] + ':trial', ids[1] + ':failed'])
  assert.deepEqual(journal.read(), active)
  assert.equal(journal.history(proposal.id)?.phase, 'CANCELLED')
  assert.equal(host.status, 'SERVING')
  for (const handle of handles) assert.equal(await handle.invoke('run', null), 1)
})

test('T52 revocation and a late bill remain effective when a frozen upgrade rolls back', async t => {
  const open = disk(t)
  const db = open('control')
  const { host, journal, active, spec, proposal, options } = await migration(t, db)
  const { intent, ledger, decision, payment } = paidRequest(db, 'edit')
  const sent = ledger.release(decision.id, intent)
  assert.ok(sent.issued && sent.decision.attemptId)
  const bill = { attemptId: sent.decision.attemptId, receiptRef: 'late', units: { tokens: 12 } }
  await assert.rejects(journal.publish(host, proposal, spec, {
    ...options,
    onPhase(phase) {
      if (phase !== 'FROZEN') return
      assert.equal(host.frozen, true)
      db.transaction(() => {
        ledger.authority.revoke(payment.grantId)
        assert.equal(ledger.recordUsage(bill), true)
        journal.controlChanged()
      })
    },
  }), { code: 'REV_CONFLICT' })
  assert.equal(host.frozen, false)
  assert.equal(await host.invoke(ids[0], 'run', null), 1)
  assert.equal(journal.history(proposal.id)?.phase, 'CANCELLED')
  db.close()
  const restored = open('control')
  assert.deepEqual(new Publication(restored, host.plan.profileId).read(), { ...active, controlRev: active.controlRev + 1 })
  const recovered = new EffectLedger(restored, { now: () => 150 })
  assert.equal(recovered.recordUsage(bill), false)
  assert.deepEqual(recovered.usage(payment.payer), { known: { tokens: 12 }, unknown: 0, complete: true })
  assert.equal(recovered.approval('accepted')?.consumedBy, decision.id)
  assert.equal(recovered.release(decision.id, intent).issued, false)
  assert.equal(recovered.authority.allows({ ...intent.access, grantId: payment.grantId, action: 'pay',
    resource: paymentResource(payment.payer, intent.target) }), false)
})

test('T17 a root singleton reads only the calling scope in either first-access order', async t => {
  const records = new SqliteStore()
  t.after(() => records.close())
  for (const user of ['alice', 'bob']) records.set('private', user, user + '-only')
  const id = ids[0]
  const spec = { ...bundlePlan([manifest(id)]), scopes: { user: {} } }
  for (const order of [['alice', 'bob'], ['bob', 'alice']]) {
    const owners: string[] = []
    const load: Loader = () => ({ services: { main: instance => {
      owners.push(instance.scopeId)
      return { run: (_, call) => records.get('private', call.scopeId) }
    } } })
    const host = new AssemblyHost(spec, { [id]: load }, trusted)
    try {
      await host.start()
      for (const user of order) host.openScope(user, 'user')
      for (const scope of [...order, ...order]) {
        assert.equal(await host.invoke(id, 'run', null, { scope }), scope + '-only')
      }
      assert.deepEqual(owners, ['root'])
      await host.closeScope(order[0])
      assert.equal(await host.invoke(id, 'run', null, { scope: order[1] }), order[1] + '-only')
    } finally { await host.stop() }
  }
})

test('T21 closing a parent fences new calls, drains its child, cancels timers once and keeps stored data', async t => {
  const open = disk(t)
  const db = open('scopes')
  const id = ids[0]
  const item = manifest(id)
  const spec = { ...bundlePlan([{ ...item, provides: [{ ...item.provides![0], lifetime: 'scoped' }] }]),
    scopes: { work: {} } }
  const running = Promise.withResolvers<void>()
  const trace: string[] = []
  const timers = new Set<NodeJS.Timeout>()
  const load: Loader = () => ({ services: { main: instance => {
    const timer = setInterval(() => {}, 60_000)
    timer.unref()
    timers.add(timer)
    instance.defer(() => {
      clearInterval(timer)
      timers.delete(timer)
      trace.push('released:' + instance.scopeId)
    })
    return { run: async (_, call) => {
      db.set('durable', call.scopeId, 'saved')
      if (call.scopeId === 'child') {
        running.resolve()
        await new Promise<void>(resolve => call.signal.addEventListener('abort', () => resolve(), { once: true }))
        trace.push('drained:' + call.scopeId)
      }
      return true
    } }
  } } })
  const host = new AssemblyHost(spec, { [id]: load }, trusted)
  t.after(() => host.stop())
  await host.start()
  host.openScope('parent', 'work')
  host.openScope('child', 'work', 'parent')
  await host.invoke(id, 'run', null, { scope: 'parent' })
  const active = host.invoke(id, 'run', null, { scope: 'child' })
  await Promise.race([running.promise, active])
  assert.equal(timers.size, 2)
  const closed = host.closeScope('parent')
  assert.throws(() => host.openScope('late', 'work', 'parent'), { code: 'SCOPE_CLOSED' })
  await Promise.all([closed, host.closeScope('parent'),
    assert.rejects(active, { code: 'SCOPE_CLOSED' }),
    assert.rejects(host.invoke(id, 'run', null, { scope: 'child' }), { code: 'SCOPE_CLOSED' })])
  assert.deepEqual(trace, ['drained:child', 'released:child', 'released:parent'])
  assert.equal(timers.size, 0)
  assert.equal(host.inspect().instances, 0)
  assert.deepEqual(host.inspect().unclean, [])
  db.close()
  const reopened = open('scopes')
  for (const scope of ['parent', 'child']) assert.equal(reopened.get('durable', scope), 'saved')
})

test('T23/T57 losing the optional logger degrades service without backfill, a failed audit blocks release', async t => {
  const open = disk(t)
  const db = open('audit')
  const logger = 'local.logger'
  const service = 'local.service'
  const operations: string[] = []
  const host = createAssembly([{
    id: logger,
    methods: { write: { input: true, output: true, effect: 'external', permission: 'local.write',
      handle: value => { db.set('log', String(value), value); return true } } },
  }, {
    id: service, permissions: ['local.write'],
    requires: [{ alias: 'log', contract: logger, range: '^1.0.0', required: false, access: 'call' }],
    methods: { run: { input: true, output: true, handle: async (value, call) => {
      try { await call.invoke('log', 'write', value, undefined, { operationId: 'log-' + value }) }
      catch (error) {
        if ((error as { code: string }).code !== 'NOT_READY') throw error
      }
      return value
    } } },
  }], {
    authorize: access => !access.permission || access.permission === 'local.write',
    external: async (_, __, call, run) => { operations.push(call.operationId); return run() },
  })
  t.after(() => host.stop())
  await host.start()
  const before = host.inspect().plugins.find(plugin => plugin.id === logger)!
  assert.equal(await host.invoke(service, 'run', 'before'), 'before')
  assert.equal(await host.fault(logger, before.activationId!), true)
  assert.equal(host.status, 'DEGRADED')
  assert.deepEqual(host.inspect().plugins.find(p => p.id === service)?.degraded, ['log'])
  assert.equal(await host.invoke(service, 'run', 'during'), 'during')
  await host.restart(logger, true)
  assert.equal(host.status, 'SERVING')
  assert.equal(await host.invoke(service, 'run', 'after'), 'after')
  assert.deepEqual(operations, ['log-before', 'log-after'])
  assert.deepEqual(db.list('log'), ['before', 'after'])

  const { ledger, decision, intent, payment } = paidRequest(db, 'high-risk')
  const media = new DatabaseSync(open.path('audit'))
  try {
    media.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON kv
      WHEN NEW.bucket = '"kernel.effects.audit"' BEGIN SELECT RAISE(ABORT, 'audit offline'); END`)
  } finally { media.close() }
  const send = t.mock.fn(() => undefined)
  await assert.rejects(ledger.dispatch(decision.id, intent, send), /audit offline/)
  assert.equal(send.mock.callCount(), 0)
  db.close()
  const reopened = new EffectLedger(open('audit'), { now: () => 100 })
  assert.equal(reopened.state(decision.id), 'PREPARED')
  assert.equal(reopened.approval('accepted')?.consumedBy, null)
  assert.deepEqual(reopened.pending(), [])
  assert.deepEqual(reopened.pendingUsage(payment.payer), [])
})

test('T69 the skipped failure branch never occupies a slot while ANY succeeds', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const jobs = new TaskScheduler(db, { scopeId: 'room', authorize: () => true, canRelease: () => true })
  const task = { assignee: 'author', requirement: '校对草稿' }
  jobs.dispatch({ roundId: 'draft', sourceId: 'owner', requestId: 'work', tasks: [
    { ...task, id: 'A' },
    { ...task, id: 'B', dependencies: [{ taskId: 'A', outcome: 'FAILED' }] },
    { ...task, id: 'C', mode: 'ANY', dependencies: [{ taskId: 'A' }, { taskId: 'B' }] },
  ] })
  const finish = (id: string) => jobs.submit(jobs.claim(id, 'author', 'run-' + id), { ref: id, version: 'v1' })
  const admitted = () => jobs.list('owner').filter(job => job.admitted).map(job => job.id)
  assert.deepEqual(admitted(), ['A'])
  assert.equal(jobs.stats('owner').occupied, 1)
  finish('A')
  assert.equal(jobs.get('B', 'author').status, 'SKIPPED')
  assert.deepEqual(admitted(), ['C'])
  assert.equal(jobs.stats('owner').occupied, 1)
  assert.deepEqual(jobs.ready('author').map(job => job.id), ['C'])
  finish('C')
  assert.equal(jobs.stats('owner').occupied, 0)
})

test('T04/T49/T55 conflicting and oversized packages cannot alter active profiles or remove shared data', async t => {
  const db = disk(t)('catalog')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publisher = 'local.tools'
  const catalog = new PackageCatalog(db, id => id === publisher ? { key: publicKey, modes: ['A'] } : undefined, () => 100)
  const plugin = manifest(ids[0])
  function envelope(files: Buffer[], release = '1.0.1') {
    const entries = files.map((file, index) => ['file-' + index + '.js', file] as const)
    const manifest: PackageManifest = {
      format: 1, publisher, bundle: publisher, version: release, plugins: [plugin], validFrom: 10, expiresAt: 200,
      entries: { [plugin.id]: { A: entries[0][0] } },
      files: Object.fromEntries(entries.map(([name, file]) => [name, {
        size: file.length, sha256: createHash('sha256').update(file).digest('hex'),
      }])),
    }
    return { manifest, files: Object.fromEntries(entries), signature: sign(null, packageBytes(manifest), privateKey) }
  }
  const installed = catalog.install(envelope([Buffer.from('active')]))
  const profile = (profileId: string) => ({ ...bundlePlan([plugin]), profileId, bundles: [installed] })
  const starts: string[] = []
  const load: Loader = ctx => {
    starts.push(ctx.profileId)
    return { services: { main: () => ({ run: () => db.get('reports', ctx.profileId) }) } }
  }
  const hosts = []
  for (const id of ['office', 'home']) {
    db.set('reports', id, 'draft-' + id)
    const host = new AssemblyHost(profile(id), { [plugin.id]: load }, { trust: catalog.trust })
    t.after(() => host.stop())
    await host.start()
    const journal = new Publication(db, id)
    hosts.push({ host, journal, active: journal.initial(host.plan, 'gen-' + id) })
  }
  assert.throws(() => catalog.install(envelope([Buffer.from('other')])), { code: 'PACKAGE_CONFLICT' })
  const byte = Buffer.from('x')
  const mib = Buffer.alloc(1024 * 1024)
  assert.throws(() => catalog.install(envelope(Array(257).fill(byte), '1.0.2')),
    { code: 'INVALID_MANIFEST', detail: 'file count' })
  assert.throws(() => catalog.install(envelope([Buffer.alloc(mib.length + 1)], '1.0.2')),
    { code: 'INVALID_MANIFEST', detail: 'positive integer' })
  assert.throws(() => catalog.install(envelope([...Array(8).fill(mib), byte], '1.0.2')),
    { code: 'UNTRUSTED_PACKAGE', detail: 'file' })
  assert.deepEqual(catalog.references(installed.digest).map(ref => [ref.kind, ref.id]).sort(),
    [['profile', 'home'], ['profile', 'office']])
  assert.throws(() => catalog.remove(installed.digest), { code: 'MIGRATION_BLOCKED' })
  assert.equal(Buffer.from(catalog.entry(installed.digest, plugin.id, 'A')).toString(), 'active')
  for (const { host, journal, active } of hosts) {
    assert.deepEqual(journal.read(), active)
    assert.equal(await host.invoke(plugin.id, 'run', null), 'draft-' + active.profileId)
  }
  assert.deepEqual(starts, ['office', 'home'])
})

test('T12 failed disk writes and logger initialization keep the public queue closed in SAFE', async t => {
  const open = disk(t)
  const db = open('foundation')
  const diskError = 'private-storage-location'
  const logError = 'private-log-location'
  const media = new DatabaseSync(open.path('foundation'))
  try {
    media.exec(`CREATE TRIGGER refuse_writes BEFORE INSERT ON kv BEGIN SELECT RAISE(ABORT, 'private-storage-location'); END`)
  } finally { media.close() }
  const [store, log, events] = ids
  const spec = bundlePlan(ids.map(id => manifest(id)))
  const verify = t.mock.fn(() => { db.verify() })
  const logger = t.mock.fn(() => { throw new Error(logError) })
  const publish = t.mock.fn(() => { db.set('pending', 'request', request); return true })
  const foundation = (initialize: () => void): Loader => () => ({
    initialize, services: { main: () => ({ run: () => true }) },
  })
  const host = new AssemblyHost({
    ...spec, plugins: { ...spec.plugins, [store]: { ...spec.plugins[store], phase: 1 },
      [log]: { ...spec.plugins[log], phase: 1 } },
  }, {
    [store]: foundation(verify), [log]: foundation(logger),
    [events]: () => ({ services: { main: () => ({ run: publish }) } }),
  }, trusted)
  t.after(() => host.stop())
  await host.start()
  assert.equal(host.status, 'SAFE')
  assert.equal(verify.mock.callCount(), 1)
  assert.equal(logger.mock.callCount(), 1)
  assert.match(String(verify.mock.calls[0].error), new RegExp(diskError))
  assert.ok(host.inspect().reason)
  for (const secret of [logError, diskError]) assert.ok(!JSON.stringify(host.inspect()).includes(secret))
  await assert.rejects(host.invoke(events, 'run', request), { code: 'NOT_READY' })
  assert.equal(publish.mock.callCount(), 0)
  assert.deepEqual(db.list('pending'), [])
})

test('T02/T05 a fresh process preflights the same complete plan without sqlite, application imports or network', () => {
  const plugins = [manifest(ids[0]), {
    ...manifest(ids[1]), requires: [{ alias: 'read', contract: ids[0], range: '^1.0.0', required: true }],
  }]
  const spec = bundlePlan(plugins)
  const expected = preflight(spec)
  const src = new URL('../src/', import.meta.url).href
  // This process already loaded the store. Check the L0 import graph from a clean module cache.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module'
    import { Socket } from 'node:net'
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    const src = ${JSON.stringify(src)}
    const attempts = []
    Socket.prototype.connect = globalThis.fetch = () => { attempts.push('network'); assert.fail('offline') }
    registerHooks({ resolve: (name, context, next) => {
      const resolved = next(name, context)
      const url = resolved.url
      if (url === 'node:sqlite' || (url.startsWith(src) && !url.startsWith(src + 'kernel/assembly/'))) {
        attempts.push(url)
        assert.fail(url)
      }
      return resolved
    } })
    const { preflight } = await import(src + 'kernel/assembly/plan.ts')
    const spec = JSON.parse(readFileSync(0, 'utf8'))
    spec.bundles[0].plugins.reverse()
    spec.contracts.reverse()
    const result = preflight(spec)
    spec.contracts[0].methods.run.input = { $ref: 'https://invalid.invalid/contract' }
    assert.throws(() => preflight(spec), { code: 'INVALID_MANIFEST' })
    assert.deepEqual(attempts, [])
    process.stdout.write(JSON.stringify(result))
  `], { input: JSON.stringify(spec), encoding: 'utf8', timeout: 20_000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(expected)))
})

test('T35/T36 two disk writers contest 700 of 1000 units, missing strict bounds never reach the sender', async t => {
  const open = disk(t)
  const db = open('strict')
  const { ledger, intent, payment, approver } = paymentFixture(db, 'strict', true)
  ledger.configureLimits(payment.payer, { requests: 2, tokens: 1000 })
  function prepare(id: string, upperBounds?: Record<string, number>) {
    const command = {
      ...intent, slot: id, effectId: id, operationId: id, businessKey: id,
      payment: { ...payment, strict: true, ...(upperBounds && { upperBounds }) },
    }
    ledger.approve(command, { id, approver, expiresAt: 500 })
    ledger.prepare(command, { approvalId: id, decisionId: id, deadline: 400 })
    return command
  }
  const send = t.mock.fn(() => undefined)
  await assert.rejects(ledger.dispatch('missing', prepare('missing'), send), { code: 'UNSUPPORTED_EFFECT' })
  assert.equal(send.mock.callCount(), 0)
  assert.equal(ledger.approval('missing')?.consumedBy, null)
  assert.deepEqual(ledger.pendingUsage(payment.payer), [])

  const code = `
    import { once } from 'node:events'
    import { parentPort, workerData } from 'node:worker_threads'
    const { SqliteStore } = await import(workerData.store)
    const { EffectLedger } = await import(workerData.effects)
    const db = new SqliteStore(workerData.path)
    try {
      const ledger = new EffectLedger(db, { strictUsage: true, now: () => 110 })
      parentPort.postMessage('ready')
      await once(parentPort, 'message')
      const { command } = workerData
      try { parentPort.postMessage(ledger.release(command.slot, command).issued) }
      catch (e) { parentPort.postMessage(e.code) }
    } finally { db.close() }
  `
  const commands = ['a', 'b'].map(id => prepare(id, { requests: 1, tokens: 700 }))
  const workers = commands.map(command => new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
    workerData: {
      path: open.path('strict'), command,
      store: new URL('../src/kernel/store/index.ts', import.meta.url).href,
      effects: new URL('../src/kernel/effects/index.ts', import.meta.url).href,
    },
  }))
  try {
    const ready = await Promise.all(workers.map(worker => once(worker, 'message')))
    assert.deepEqual(ready, [['ready'], ['ready']])
    const results = Promise.all(workers.map(worker => once(worker, 'message')))
    const exits = Promise.all(workers.map(worker => once(worker, 'exit')))
    for (const worker of workers) worker.postMessage('start')
    const outcomes = (await results).flat()
    assert.deepEqual(new Set(outcomes), new Set([true, 'LIMIT_EXCEEDED']))
    assert.deepEqual(await exits, [[0], [0]])
    const loser = commands[outcomes.indexOf('LIMIT_EXCEEDED')].slot
    assert.equal(ledger.state(loser), 'ABORTED')
    assert.equal(ledger.approval(loser)?.consumedBy, null)
  } finally { await Promise.all(workers.map(worker => worker.terminate())) }
  db.close()
  const recovered = new EffectLedger(open('strict'), { strictUsage: true, now: () => 120 })
  assert.equal(recovered.pending().length, 1)
  assert.equal(recovered.pendingUsage(payment.payer).length, 1)
  assert.deepEqual(recovered.limits(payment.payer), {
    requests: { maximum: 2, held: 1, used: 0, frozen: false },
    tokens: { maximum: 1000, held: 700, used: 0, frozen: false },
  })
})

test('T36 changing the approved soft limit is denied, a larger final bill preserves the original result', async t => {
  const { ledger, intent, payment, approver } = paymentFixture(disk(t)('soft'), 'soft')
  const command = { ...intent, parameters: { softLimit: 10 } }
  ledger.approve(command, { id: 'approval', approver, expiresAt: 500 })
  const prepare = (decisionId: string) => ledger.prepare(command, { decisionId, approvalId: 'approval', deadline: 400 })
  const send = t.mock.fn(() => undefined)
  await assert.rejects(ledger.dispatch(prepare('changed').id, { ...command, parameters: { softLimit: 11 } }, send),
    { code: 'APPROVAL_INVALID' })
  assert.equal(send.mock.callCount(), 0)
  const id = prepare('approved').id
  const { decision } = await ledger.dispatch(id, command, delivery => ({
    ...delivery, outcome: 'confirmed', receiptRef: 'draft-ready',
  }))
  assert.ok(decision.attemptId)
  assert.equal(ledger.limits(payment.payer), undefined)
  assert.deepEqual(ledger.usage(payment.payer), { known: {}, unknown: 1, complete: false })
  const bill = { attemptId: decision.attemptId, receiptRef: 'bill', units: { tokens: 14 } }
  assert.equal(ledger.recordUsage(bill), true)
  assert.equal(ledger.recordUsage(bill), false)
  assert.deepEqual(ledger.usage(payment.payer), { known: { tokens: 14 }, unknown: 0, complete: true })
  assert.equal(ledger.attempt(id).receipt?.receiptRef, 'draft-ready')
  assert.equal(ledger.attempt(id).state, 'CONFIRMED')
})

test('T71 review runs during saturation and cannot apply a capacity or quarantine request in its report', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const jobs = new TaskScheduler(db, { scopeId: 'room', capacity: 1, canRelease: () => true,
    authorize: a => a.action !== 'quarantine' || a.actorId === 'controller' })
  const review = new TaskReviewer(db, jobs)
  for (let i = 0; i < 11; i++) jobs.dispatch({
    sourceId: 'owner', roundId: 'round', requestId: 'r' + i,
    tasks: [{ id: 't' + i, assignee: 'author', requirement: '核对表格' }],
  })
  const full = jobs.stats('owner')
  assert.equal(full.free, 0)
  assert.equal(full.queued, 10)
  const reports = await review.review('reviewer', 'round', async () => ({
    reason: 'same input', suspects: ['t1'], capacity: 1000, quarantine: ['r1'],
  }))
  assert.equal(reports.length, 1)
  assert.deepEqual(reports[0].suspects, ['t1'])
  assert.ok(!('capacity' in reports[0]) && !('quarantine' in reports[0]))
  assert.deepEqual(jobs.stats('owner'), full)
  assert.ok(review.inspect('owner').waiting.every(row => row.reason === 'capacity'))
  assert.throws(() => jobs.restrict('reviewer', 'owner', 'r1', 'q', 'same input'), /authorized/)
  jobs.restrict('controller', 'owner', 'r1', 'q', 'separate evidence')
  assert.equal(review.inspect('owner').waiting.filter(row => row.reason === 'restricted').length, 1)
  jobs.unrestrict('controller', 'owner', 'r1', 'q')
  assert.ok(review.inspect('owner').waiting.every(row => row.reason === 'capacity'))
  assert.deepEqual(jobs.stats('owner'), full)
})

test('T54 rollback to the previous bundle cannot discard a committed role record in a newer format', async t => {
  const { RoleManager } = await import('../src/harness/roles/index.ts')
  const open = disk(t)
  const db = open('upgrade')
  const { host, journal, active, spec, proposal, options } = await migration(t, db)
  const current = await journal.publish(host, proposal, spec, options)
  t.after(() => current.stop())
  const pointer = journal.read()
  assert.deepEqual(pointer, proposal.candidate)
  assert.equal(await current.invoke(ids[0], 'run', null), 2)

  const previous = { roleId: 'memory', purpose: 'recall', contract: 'memory@1', implementation: 'program',
    publisher: 'local.tools', version: '1.0.1', artifactDigest: '1'.repeat(64), schemaVersions: ['fact:1'] }
  const upgraded = { ...previous, version: '1.0.2', artifactDigest: '2'.repeat(64), schemaVersions: ['fact:1', 'fact:2'] }
  const roleOptions = { accountId: 'team', environment: () => ({
    purpose: previous.purpose, contract: previous.contract, capabilities: [], dependencies: {}, trusted: true,
    permissionRevision: '1',
  }) }
  const domain = new DomainStore(db, 'team', pointer.dataGen, 1)
  const roles = new RoleManager(domain, roleOptions)
  const plan = roles.prepare(upgraded)
  const live = await roles.activate(upgraded.roleId, plan.bindingId, { start: () => true, verify: view => view.records })
  domain.set('bodies', 'draft@1', { text: 'committed after upgrade' })
  roles.commit(live, 'write', [{ kind: 'set', id: 'draft', expectedRevision: 0,
    record: { kind: 'fact', scopeId: 'room', schemaVersion: 'fact:2', bodyRef: 'draft@1' } }])
  const snapshot = roles.snapshot(live)
  const head = domain.head()
  const verify = (definition: typeof previous) => roles.verifyImport(domain, snapshot.checksum, definition,
    row => !!row.bodyRef && !!domain.get('bodies', row.bodyRef))
  assert.equal(verify(upgraded), true)

  const rollback = { ...bundlePlan(ids.slice(0, 2).map(id => manifest(id))), planRev: 3 }
  const reverse = journal.preview(current.plan, preflight(rollback), active.dataGen)
  assert.deepEqual(reverse.candidate.artifacts, active.artifacts)
  await assert.rejects(journal.publish(current, reverse, rollback, {
    ...options, approvedId: reverse.id, verifyData: () => verify(previous),
  }), /Unsupported role schema fact:2/)
  assert.equal(journal.history(reverse.id)?.phase, 'CANCELLED')
  assert.deepEqual(journal.read(), pointer)
  assert.equal(await current.invoke(ids[0], 'run', null), 2)
  await current.stop()
  db.close()

  const reopened = open('upgrade')
  assert.deepEqual(new Publication(reopened, 'office').read(), pointer)
  const recovered = new DomainStore(reopened, 'team', pointer.dataGen, 1)
  assert.deepEqual(recovered.head(), head)
  assert.deepEqual(new RoleManager(recovered, roleOptions).snapshot(live), snapshot)
  assert.deepEqual(recovered.get('bodies', 'draft@1'), { text: 'committed after upgrade' })
})

test('T01 BARE rejects the public event method without recording a second event or delivery', async t => {
  const db = disk(t)('events')
  const bus = new EventBus(db, partition)
  bus.start()
  bus.openScope('room')
  bus.subscribe(binding)
  const publish = t.mock.fn((value: unknown) => bus.publish(value as typeof request))
  const app = createAssembly([{
    id: 'public.events', methods: { publish: { input: true, output: true, handle: publish } },
  }])
  t.after(() => app.stop())
  await app.start()
  await app.invoke('public.events', 'publish', request)
  await app.stop()
  const namespace = eventNamespace(partition)
  const events = () => db.list(namespace + 'event')
  const deliveries = () => db.list(namespace + 'delivery')
  const before = { events: events(), deliveries: deliveries() }
  assert.equal(before.events.length, 1)
  assert.equal(before.deliveries.length, 1)

  const bare = createAssembly([])
  t.after(() => bare.stop())
  await bare.start()
  assert.equal(bare.status, 'BARE')
  assert.deepEqual(bare.inspect().plugins, [])
  assert.ok(preflight(bundlePlan([manifest(ids[0])])).batches.flat().includes(ids[0]))
  await assert.rejects(bare.invoke('public.events', 'publish', { ...request, id: 'second' }),
    { code: 'STORE_UNAVAILABLE' })
  assert.equal(publish.mock.callCount(), 1)
  assert.deepEqual({ events: events(), deliveries: deliveries() }, before)
})

test('T03 a stale foundation digest keeps the boot plan and stored generation unchanged', async t => {
  const open = disk(t)
  const db = open('boot')
  const plugins = [manifest(ids[0])]
  const stored = bundlePlan(plugins)
  const boot = bundlePlan(plugins, 2)
  const expected = preflight(boot)
  db.set('config', 'office', stored)
  const start = t.mock.fn(() => ({ services: { main: () => ({ run: () => 'unexpected' }) } }))
  const restore = t.mock.fn(() => preflight(db.get<AssemblySpec>('config', 'office')!).digest)
  const host = new AssemblyHost(boot, { [ids[0]]: start }, { ...trusted, restore })
  t.after(() => host.stop())
  await host.start()
  assert.equal(host.status, 'SAFE')
  assert.equal(host.inspect().reason, 'CONFIG_MISMATCH')
  assert.equal(host.inspect().digest, expected.digest)
  assert.equal(host.inspect().planRev, 2)
  assert.equal(restore.mock.callCount(), 1)
  assert.equal(start.mock.callCount(), 0)
  await host.stop()
  db.close()
  assert.deepEqual(open('boot').get('config', 'office'), stored)
})

test('T60 releasing 1000 scopes drains scoped timers, worker processes and live write leases', async t => {
  const { spawn } = await import('node:child_process')
  const { setTimeout: delay } = await import('node:timers/promises')
  const db = new SqliteStore()
  t.after(() => db.close())
  const { authority } = new EffectLedger(db, { now: () => 100 })
  const id = ids[0]
  const item = manifest(id)
  const spec = { ...bundlePlan([{ ...item, provides: [{ ...item.provides![0], lifetime: 'scoped' }] }]),
    scopes: { work: {} } }
  const workers: ReturnType<typeof spawn>[] = []
  const timers = new Set<NodeJS.Timeout>()
  let lateTicks = 0
  const load: Loader = () => ({ services: { main: async instance => {
    const domain = instance.scopeId
    const lease = authority.acquire({ domain, expectedFence: 0, ttlMs: 500, deviceId: 'local' })
    instance.defer(() => authority.relinquish(lease))
    let disposed = false
    const timer = setInterval(() => { if (disposed) lateTicks++ }, 1)
    timer.unref()
    timers.add(timer)
    instance.defer(() => {
      disposed = true
      clearInterval(timer)
      timers.delete(timer)
    })
    // Every hundredth scope also owns a real process. Closing its input lets it exit normally.
    if (domain.endsWith('00')) {
      const worker = spawn(process.execPath, ['-e', "process.stdin.resume(); process.stdout.write('ready')"],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      workers.push(worker)
      const done = once(worker, 'close')
      instance.defer(async () => {
        worker.stdin.end()
        const [code] = await done
        assert.equal(code, 0)
      })
      await Promise.race([once(worker.stdout, 'data'), done.then(() => assert.fail('worker exited before ready'))])
      assert.equal(worker.exitCode, null)
    }
    return { run: () => authority.assertLease(lease).domain }
  } } })
  const host = new AssemblyHost(spec, { [id]: load }, trusted)
  try {
    await host.start()
    for (let i = 1; i <= 1000; i++) {
      const scope = 'job-' + i
      host.openScope(scope, 'work')
      assert.equal(await host.invoke(id, 'run', null, { scope }), scope)
      assert.equal(timers.size, 1)
      await host.closeScope(scope)
      assert.equal(authority.current(scope)?.expiresAt, 0)
      assert.equal(timers.size, 0)
      assert.equal(host.inspect().instances, 0)
    }
    await delay(15)
    assert.equal(lateTicks, 0)
    assert.equal(workers.length, 10)
    assert.ok(workers.every(worker => worker.exitCode === 0))
    assert.equal(host.inspect().scopes, 1)
    assert.deepEqual(host.inspect().unclean, [])
  } finally {
    await host.stop()
    for (const worker of workers) if (worker.exitCode === null) worker.kill()
  }
})

test('T30 native and MCP names do not bind one another and a changed endpoint needs a fresh approval', async t => {
  const { McpBridge } = await import('../src/harness/mcp/index.ts')
  const { ToolManager } = await import('../src/harness/tools/index.ts')
  const db = disk(t)('tools')
  const ctx = { actorId: 'agent', runId: 'run', taskId: 'report', main: true }
  const descriptor = { name: 'send', description: 'send report',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false } }
  const sends: string[] = []
  const bridge = new McpBridge(db, { authorize: () => true, fetch: async (url, init) => {
    const { method, id, params } = JSON.parse(String(init?.body))
    const reply = (result: object) => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion,
      serverInfo: { name: 'fixture', version: '1.0' }, capabilities: { tools: {} } })
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (method === 'tools/list') return reply({ tools: [descriptor] })
    if (method === 'tools/call') {
      sends.push(String(url))
      return reply({ content: [{ type: 'text', text: 'received' }] })
    }
    return new Response(null, { status: 400 })
  } })
  t.after(() => bridge.close())
  const manager = new ToolManager(db, { authorize: () => true })
  const native = manager.register({ ...descriptor, service: 'native', bindingRef: 'owner', version: '1',
    effect: 'external', recoverable: true, execute: () => {
      sends.push('native')
      return { outcome: 'committed', receipt: 'native-receipt' }
    } })
  const attach = (url: string) => {
    bridge.register({ id: 'mail', bindingRef: 'owner', expectedServer: 'fixture', transport: { type: 'http', url },
      tools: { send: { effect: 'external', effectKey: 'test.example/effect',
        verify: () => ({ outcome: 'committed', receipt: 'mail-receipt' }), lookup: async () => ({ outcome: 'unknown' }) } } })
    return bridge.attach(manager, ctx, 'mail', descriptor.name)
  }
  const a = await attach('http://127.0.0.1:18081/mcp')
  assert.notEqual(a, native)
  const request = { id: 'original', ref: a, args: { text: 'draft' } }
  const pending = await manager.execute(ctx, request)
  assert.equal(pending.status, 'approval')
  manager.approve(ctx, request.id, { digest: pending.digest })
  assert.equal((await manager.execute(ctx, { ...request, ref: native })).reason, 'INTENT_CHANGED')
  assert.equal((await manager.execute(ctx, { ...request, id: 'native', ref: native })).status, 'approval')

  const endpoint = 'http://127.0.0.1:18082/mcp'
  const b = await attach(endpoint)
  assert.notEqual(b, a)
  assert.equal((await manager.execute(ctx, request)).status, 'blocked')
  assert.equal((await manager.execute(ctx, { ...request, ref: b })).reason, 'INTENT_CHANGED')
  const fresh = { ...request, id: 'changed', ref: b }
  const approval = await manager.execute(ctx, fresh)
  assert.equal(approval.status, 'approval')
  assert.notEqual(approval.digest, pending.digest)
  assert.deepEqual(sends, [])
  manager.approve(ctx, fresh.id, { digest: approval.digest })
  assert.equal((await manager.execute(ctx, fresh)).receipt, 'mail-receipt')
  assert.equal((await manager.execute(ctx, fresh)).receipt, 'mail-receipt')
  assert.deepEqual(sends, [endpoint])
})

test('T72 both original edits remain independently readable after a conflicting human edit and restart', async t => {
  const { realpathSync, writeFileSync } = await import('node:fs')
  const { Workspace } = await import('../src/app/workspace/index.ts')
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-edits-'))
  t.after(() => dir.remove())
  const open = disk(t)
  const db = open('edits')
  const opts = { ownerId: 'owner', projectId: 'annual' }
  const ws = new Workspace(db, opts)
  const root = realpathSync.native(dir.path)
  ws.bind(root, opts.ownerId)
  const path = 'draft.md'
  const file = join(root, path)
  writeFileSync(file, 'a1 b2')
  const one = ws.patch({ path, authorId: opts.ownerId, taskId: 'one',
    patches: [{ start: 1, end: 2, before: '1', replacement: '3' }] })
  const two = ws.patch({ path, authorId: opts.ownerId, taskId: 'two',
    patches: [{ start: 4, end: 5, before: '2', replacement: '4' }] })
  const merged = ws.merge([one.id, two.id], opts.ownerId, 'together')
  ws.accept(merged.id, opts.ownerId, 'checked')
  ws.approve(merged.id, opts.ownerId)
  writeFileSync(file, 'human revision')
  assert.throws(() => ws.commit(merged.id, opts.ownerId), { code: 'baseline' })
  db.close()
  const restored = new Workspace(open('edits'), opts)
  assert.deepEqual(restored.candidate(merged.id).parents, [one.id, two.id])
  assert.equal(restored.preview(one.id).toString(), 'a3 b2')
  assert.equal(restored.preview(two.id).toString(), 'a1 b4')
  assert.equal(restored.preview(merged.id).toString(), 'a3 b4')
  assert.equal(restored.read(path).toString(), 'human revision')
  assert.deepEqual(restored.deliveries(), [])
})

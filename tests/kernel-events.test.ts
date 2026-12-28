import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventBus, validateEventSnapshot, type Binding, type BusOptions, type ChangeSet, type EventInput } from '../src/kernel/events/index.ts'
import { eventNamespace } from '../src/kernel/events/registry.ts'
import { DomainStore, SqliteStore } from '../src/kernel/store/index.ts'

const options: BusOptions = { spaceId: 'alice', authorize: () => true, random: () => 0.5 }
const binding: Binding = { id: 'job', type: 'work', scopeId: 'project', endpoint: 'worker' }
const request = (id: string, extra: Partial<EventInput> = {}): EventInput => ({
  source: 'host', scopeId: 'project', type: 'work', id, data: { a: 1, b: 2 }, ...extra,
})

function fixture(t: TestContext, overrides: Partial<BusOptions> = {}) {
  const db = new SqliteStore()
  t.after(() => db.close())
  const bus = new EventBus(db, { ...options, ...overrides })
  bus.start()
  bus.openScope('project')
  return { db, bus }
}

function pathFor(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-events-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return join(dir, 'events.sqlite')
}

function acceptNext(bus: EventBus, ready?: string[]) {
  const lease = bus.claim({ ready })
  assert.ok(lease)
  const receipt = bus.accept(lease)
  assert.equal(bus.ack(lease, receipt.id), true)
  return bus.read(lease.deliveryId)
}

test('T37 • binding requires an existing concrete authorized scope, openBound is atomic', t => {
  const { bus } = fixture(t, { authorize: g => g.scopeId !== 'other' && g.endpoint !== 'denied' })
  assert.throws(() => bus.subscribe({ ...binding, scopeId: 'later' }), /SCOPE_NOT_FOUND/)
  assert.throws(() => bus.openScope('*'), /INVALID_ARGUMENT/)
  assert.throws(() => bus.openScope('other'), /FORBIDDEN/)
  const input = {
    scopeId: 'child', parent: 'project', templateRev: 4, bindings: [binding],
    creationEvent: request('first'),
  }
  assert.throws(() => bus.openBound({ ...input, bindings: [binding, { ...binding, id: 'x', endpoint: 'denied' }] }),
    /FORBIDDEN/)
  assert.throws(() => bus.subscribe({ ...binding, scopeId: 'child' }), /SCOPE_NOT_FOUND/)
  const first = bus.openBound(input)
  assert.deepEqual(first.targets, ['job'])
  assert.deepEqual(bus.openBound(input), first)
  assert.equal(bus.publish(request('parent')).status, 'NO_TARGETS')
  bus.setScopeState('project', 'closing')
  bus.setScopeState('project', 'closed')
  assert.throws(() => bus.openScope('project'), /SCOPE_RETIRED/)
})

test('T38 • process exit after business write, after enqueue, and after WAL commit', t => {
  const filename = pathFor(t)
  const child = `
    import { SqliteStore } from '${new URL('../src/kernel/store/index.ts', import.meta.url).href}'
    import { EventBus } from '${new URL('../src/kernel/events/index.ts', import.meta.url).href}'
    const db = new SqliteStore(process.argv[1])
    const bus = new EventBus(db, { spaceId: 'alice', authorize: () => true })
    bus.start()
    bus.openScope('project')
    bus.subscribe(${JSON.stringify(binding)})
    db.transaction(() => {
      db.set('test', 'business', { version: 1 })
      if (process.argv[2] === 'before') process.exit(72)
      bus.publish(${JSON.stringify(request('crash'))})
      if (process.argv[2] === 'inside') process.exit(72)
    })
    process.exit(72)
  `
  for (const when of ['before', 'inside', 'after']) {
    const childResult = spawnSync(process.execPath, ['--input-type=module', '-e', child, filename, when], {
      encoding: 'utf8', timeout: 20_000,
    })
    assert.equal(childResult.status, 72, childResult.error?.message ?? childResult.stderr)
    const db = new SqliteStore(filename)
    try {
      const bus = new EventBus(db, options)
      bus.start()
      if (when === 'after') {
        assert.deepEqual(db.get('test', 'business'), { version: 1 })
        assert.equal(acceptNext(bus).event.id, 'crash')
      } else {
        assert.equal(db.get('test', 'business'), undefined)
        assert.equal(bus.claim(), undefined)
      }
    } finally {
      db.close()
    }
  }
})

test('T39 • canonical event keys keep the original audience and reject conflicting content', t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  const first = bus.publish(request('1'))
  bus.subscribe({ ...binding, id: 'new' })
  assert.deepEqual(bus.publish(request('1', { data: { b: 2, a: 1 } })), first)
  assert.deepEqual(first.targets, ['job'])
  assert.throws(() => bus.publish(request('1', { data: { b: 3 } })), /IDEMPOTENCY_CONFLICT/)
  assert.throws(() => bus.publish(request('bad', { data: { missing: undefined } })), /INVALID_JSON/)
  assert.throws(() => bus.publish(request('bad', { data: NaN })), /INVALID_JSON/)
  assert.throws(() => bus.publish(request('bad', { target: 'absent' })), /NO_TARGETS/)
  assert.deepEqual(bus.publish(request('2')).targets.sort(), ['job', 'new'])
  assert.equal(bus.publish(request('self', { source: 'worker' })).status, 'NO_TARGETS')
})

test('T40, KX07 • ACKed, accepted without ACK and absent inbox recover separately across two restarts', t => {
  let db: SqliteStore
  t.after(() => db?.close())
  const path = pathFor(t)
  db = new SqliteStore(path)
  let bus = new EventBus(db, options)
  bus.start()
  bus.openScope('project')
  for (const id of ['a', 'b', 'c']) bus.subscribe({ ...binding, id, mode: 'parallel', group: 'shared' })
  const event = bus.publish(request('triple'))
  const a = acceptNext(bus)
  assert.equal(a.receipt.subscriptionId, 'a')
  const b = bus.claim()!
  assert.equal(b.subscriptionId, 'b')
  assert.equal(bus.ack(b, 'untrusted'), false)
  const accepted = bus.accept(b)
  assert.deepEqual(bus.accept(b), accepted)
  const c = bus.claim()!
  assert.equal(c.subscriptionId, 'c')
  for (let i = 0; i < 2; i++) {
    db.close()
    db = new SqliteStore(path)
    bus = new EventBus(db, options)
    assert.throws(() => bus.claim(), /NOT_READY/)
    bus.start()
    const recovered = bus.deliveries(event.key)
    assert.deepEqual(recovered.map(r => r.state), ['ACKED', 'ACKED', 'PENDING'])
    assert.equal(recovered[1].receiptId, accepted.id)
    assert.equal(bus.ack(b, accepted.id), false)
  }
  assert.throws(() => bus.accept(c), /STALE_CLAIM/)
  const second = bus.claim()!
  assert.equal(second.subscriptionId, 'c')
  assert.equal(second.attempt, 2)
  const proof = bus.accept(second)
  assert.ok(bus.ack(second, proof.id))
  assert.equal(bus.claim(), undefined)
  assert.deepEqual(bus.deliveries(event.key).map(d => d.attempt), [1, 1, 2])
})

test('T41 • a late ACK cannot settle a lease and a revoked binding cannot rejoin', t => {
  let time = 0
  const { bus } = fixture(t, { now: () => time })
  bus.subscribe(binding)
  const pub = bus.publish(request('leased'))
  const lease = bus.claim()!
  time = lease.ackBy
  assert.equal(bus.ack(lease, 'late'), false)
  bus.reconcile()
  assert.equal(bus.nextWakeAt(), time + 1000)
  time += 1000
  const renewed = bus.claim()!
  assert.notEqual(lease.token, renewed.token)
  bus.unsubscribe('job')
  assert.throws(() => bus.accept(renewed), /STALE_CLAIM/)
  assert.equal(bus.deliveries(pub.key)[0].state, 'REVOKED')
  assert.throws(() => bus.subscribe(binding), /SUBSCRIPTION_CONFLICT/)
  bus.subscribe({ ...binding, id: 'job-v2' })
  assert.equal(bus.claim(), undefined)
})

test('T42 • blocked sequential head survives startup, resume is explicit, ACK permits the next target', t => {
  const { bus, db } = fixture(t)
  const common = { ...binding, group: 'ordered', failurePolicy: 'block' as const }
  bus.subscribe({ ...common, id: 'b', sort: 2 })
  bus.subscribe({ ...common, id: 'a', sort: 1 })
  const pub = bus.publish(request('1'))
  bus.publish(request('2'))
  assert.equal(bus.claim({ ready: ['b'] }), undefined)
  const first = acceptNext(bus)
  assert.equal(first.receipt.subscriptionId, 'a')
  const next = bus.claim()!
  assert.equal(next.subscriptionId, 'b')
  assert.equal(bus.fail(next, 'OFFLINE'), true)
  const after = new EventBus(db, options)
  after.start()
  assert.throws(() => bus.claim(), /STALE_HOST/)
  assert.equal(after.claim(), undefined)
  const blocked = after.deliveries(pub.key).find(v => v.subscriptionId === 'b')!
  assert.equal(blocked.state, 'BLOCKED')
  after.setQueuePaused(blocked.queueId, true)
  after.redrive(blocked.id, 'repaired')
  assert.equal(after.claim(), undefined)
  after.setQueuePaused(blocked.queueId, false)
  assert.equal(after.claim({ ready: ['a'] }), undefined)
  assert.equal(acceptNext(after).receipt.subscriptionId, 'b')
  assert.equal(acceptNext(after).event.id, '2')
  assert.equal(after.inboxReceipt(first.receipt.deliveryId)?.status, 'READY')
})

test('T43 • skip has bounded fairness and wakes up even if the main queue is empty', t => {
  let time = 0
  const { bus } = fixture(t, { now: () => time })
  bus.subscribe({ ...binding, failurePolicy: 'skip' })
  for (let i = 0; i < 7; i++) bus.publish(request(String(i)))
  bus.fail(bus.claim()!, 'OFFLINE')
  assert.equal(acceptNext(bus).event.id, '1')
  time = 1000
  for (const id of ['2', '3', '4', '5', '0', '6']) assert.equal(acceptNext(bus).event.id, id)
  bus.publish(request('lone'))
  bus.fail(bus.claim()!, 'NETWORK')
  assert.equal(bus.claim(), undefined)
  assert.equal(bus.nextWakeAt(), 2000)
  time = 2000
  assert.equal(acceptNext(bus).event.id, 'lone')
})

test('T44 • retry uses persisted delays, parks at the original position, waiver is not ACK', t => {
  let time = 0
  const now = () => time
  const { bus, db } = fixture(t, { now })
  bus.subscribe(binding)
  const first = bus.publish(request('first'))
  bus.publish(request('later'))
  for (const delay of [1000, 2000]) {
    bus.fail(bus.claim()!, 'NETWORK')
    assert.equal(bus.nextWakeAt(), time + delay)
    assert.equal(bus.claim(), undefined)
    time += delay
  }
  const after = new EventBus(db, { ...options, now })
  after.start()
  const current = after.deliveries(first.key)[0]
  assert.equal(current.nextAt, 3000)
  assert.equal(current.failures, 2)
  after.fail(after.claim()!, 'NETWORK')
  assert.equal(after.nextWakeAt(), 7000)
  time = 7000
  after.fail(after.claim()!, 'NETWORK')
  assert.equal(after.deliveries(first.key)[0].state, 'PARKED')
  assert.equal(after.claim(), undefined)
  assert.throws(() => after.waive(current.id, ''), /INVALID_ARGUMENT/)
  after.waive(current.id, 'approved-closure')
  assert.equal(after.deliveries(first.key)[0].state, 'WAIVED')
  assert.equal(acceptNext(after).event.id, 'later')
})

test('T44 • corrupt payload is isolated before a body leaves the host', t => {
  const { bus, db } = fixture(t)
  bus.subscribe(binding)
  const pub = bus.publish(request('damaged'))
  // Simulate an on-disk payload change without updating the saved digest.
  const bucket = eventNamespace(options) + 'event'
  const row = db.get<{ body: { data: unknown } }>(bucket, pub.key)!
  row.body.data = 'damaged'
  db.set(bucket, pub.key, row)
  assert.equal(bus.claim(), undefined)
  assert.equal(bus.deliveries(pub.key)[0].reason, 'CORRUPT_PAYLOAD')
})

test('T45 • revocation after durable acceptance preserves the proof but denies consumption', t => {
  let allowed = true
  const { bus } = fixture(t, { authorize: gate => gate.action !== 'consume' || allowed })
  bus.subscribe(binding)
  const pub = bus.publish(request('inbox'))
  const lease = bus.claim()!
  const proof = bus.accept(lease)
  const item = bus.read(proof.deliveryId)
  allowed = false
  assert.throws(() => bus.commit(item), /FORBIDDEN/)
  bus.unsubscribe('job')
  assert.throws(() => bus.read(proof.deliveryId), /REVOKED/)
  assert.equal(bus.ack(lease, proof.id), false)
  const [row] = bus.deliveries(pub.key)
  assert.equal(row.state, 'ACKED')
  assert.equal(row.receiptId, proof.id)
  assert.equal(bus.inboxReceipt(row.id)?.status, 'REVOKED')
})

test('T46, Q12 • failed successor rolls back, retries reuse the committed result despite projection failure', t => {
  const { bus, db } = fixture(t)
  bus.subscribe(binding)
  bus.publish(request('begin'))
  const item = acceptNext(bus)
  const change: ChangeSet = {
    writes: [{ id: 'report', expectedVersion: 0, value: 'ready' }],
    checkpoint: { next: 'publish' },
    outbox: [{ id: 'end', type: 'done', data: { ref: 'report' }, requireTarget: true }],
  }
  assert.throws(() => bus.commit(item, change), /NO_TARGETS/)
  assert.equal(bus.state('project', 'report'), undefined)
  assert.equal(bus.inboxReceipt(item.receipt.deliveryId)?.status, 'READY')
  bus.subscribe({ ...binding, id: 'review', endpoint: 'judge', type: 'done' })
  const result = bus.commit(item, change)
  assert.equal(result.publications[0].commitSeq, result.commitSeq)
  assert.throws(() => db.transaction(() => {
    db.set('local-index', 'report', { id: 'report' })
    throw new Error('projection interrupted')
  }), /projection interrupted/)
  assert.deepEqual(bus.commit(item, change), result)
  assert.throws(() => bus.commit(item, {}), /IDEMPOTENCY_CONFLICT/)
  assert.deepEqual(bus.consumption(item.receipt.deliveryId), result)
  assert.deepEqual(bus.state('project', 'report'), { version: 1, value: 'ready' })
  assert.equal(db.get('local-index', 'report'), undefined)
  assert.equal(acceptNext(bus).event.id, 'end')
  assert.equal(bus.claim(), undefined)
})

test('Q04 • segment advance needs a committed proof and applies to one named successor only', t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  bus.subscribe({ ...binding, id: 'verify', endpoint: 'auditor' })
  const root = bus.eventKey('host', 'start')
  const plan = { scopeId: 'project', root, planRev: 3, steps: [{ from: 'work', to: 'done', confirmer: 'verify' }] }
  bus.registerPlan(plan)
  bus.publish(request('start'))
  const task = acceptNext(bus, ['job'])
  const proof = acceptNext(bus, ['verify'])
  const advance = {
    root, segment: 0, from: 'work', to: 'done', planRev: 3, receiptId: proof.receipt.id, eventId: 'promote',
  }
  const change: ChangeSet = {
    advance,
    writes: [{ id: 'step', expectedVersion: 0, value: 1 }],
    outbox: [{ type: 'done', id: 'promote', data: 1 }, { type: 'done', id: 'side', data: 2 }],
  }
  assert.throws(() => bus.commit(task, change), /PROGRESS_NOT_FOUND/)
  assert.throws(() => bus.commit(task, { confirmProgress: true }), /INVALID_CONFIRMER/)
  bus.commit(proof, { confirmProgress: true })
  assert.throws(() => bus.commit(task, { ...change, advance: { ...advance, planRev: 4 } }), /INVALID_ADVANCE/)
  assert.throws(() => bus.commit(task, change), /NO_TARGETS/)
  assert.equal(bus.state('project', 'step'), undefined)
  bus.subscribe({ ...binding, id: 'judge', endpoint: 'review', type: 'done' })
  const result = bus.commit(task, change)
  const [promoted, side] = result.publications
  assert.deepEqual(promoted.cause, { root, parent: root, segment: 1, hops: 0, totalHops: 1 })
  assert.deepEqual(side.cause, { root, parent: root, segment: 0, hops: 1, totalHops: 1 })
  assert.deepEqual(bus.commit(task, change), result)
  assert.throws(() => bus.registerPlan({ ...plan, planRev: 4, steps: [...plan.steps, ...plan.steps] }),
    /PLAN_CONFLICT/)
})

test('Q04 • hop exhaustion isolates the consumer without committing its business writes', t => {
  const { bus } = fixture(t, { maxHops: 1 })
  bus.subscribe(binding)
  bus.subscribe({ ...binding, id: 'check', endpoint: 'second', type: 'other' })
  bus.publish(request('root'))
  const root = acceptNext(bus)
  bus.commit(root, { outbox: [{ type: 'other', id: 'child', data: null }] })
  const child = acceptNext(bus)
  assert.throws(() => bus.commit(child, {
    writes: [{ id: 'should-rollback', expectedVersion: 0, value: true }],
    outbox: [{ type: 'work', id: 'cycle', data: null, requireTarget: true }],
  }), /HOP_LIMIT/)
  assert.equal(bus.inboxReceipt(child.receipt.deliveryId)?.reason, 'HOP_LIMIT')
  assert.equal(bus.state('project', 'should-rollback'), undefined)
  assert.equal(bus.claim(), undefined)
})

test('T47 • a reserved terminal event is guaranteed space and ignores newly bound recipients', t => {
  const { bus } = fixture(t)
  bus.subscribe({ ...binding, maxPending: 1 })
  bus.subscribe({ ...binding, id: 'log', endpoint: 'monitor', role: 'observer', maxPending: 1 })
  const row = {
    id: 'r1', type: 'work', scopeId: 'project', source: 'host', maxPayloadBytes: 500,
  }
  assert.deepEqual(bus.reserve(row), ['job'])
  assert.deepEqual(bus.reserve(row), ['job'])
  assert.throws(() => bus.reserve({ ...row, id: 'r2' }), /QUEUE_FULL/)
  assert.throws(() => bus.publish(request('compete'), {
    writes: [{ id: 'not-admitted', expectedVersion: 0, value: 1 }],
  }), /QUEUE_FULL/)
  assert.equal(bus.state('project', 'not-admitted'), undefined)
  bus.subscribe({ ...binding, id: 'later' })
  const terminal = bus.publish(request('complete'), { reservationId: row.id })
  assert.deepEqual(terminal.targets, ['job', 'log'])
  assert.deepEqual(bus.publish(request('complete'), { reservationId: row.id }), terminal)
  assert.throws(() => bus.publish(request('stolen'), { reservationId: row.id }), /RESERVATION_SPENT/)
  const item = acceptNext(bus, ['job'])
  bus.commit(item)
  const next = bus.publish(request('next'))
  assert.deepEqual(next.targets, ['job', 'later'])
  assert.deepEqual(next.omitted, [{ subscriptionId: 'log', reason: 'QUEUE_FULL' }])
  assert.equal(bus.auditLog('project').at(-1)?.reason, 'OPTIONAL_QUEUE_FULL')
})

test('T47 • lost mandatory grant rejects publication without falsely confirming business state', t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  bus.reserve({ id: 'r', type: 'work', scopeId: 'project', source: 'host', maxPayloadBytes: 100 })
  bus.unsubscribe('job')
  assert.throws(() => bus.publish(request('result'), {
    reservationId: 'r', writes: [{ id: 'final', expectedVersion: 0, value: true }],
  }), /RESERVATION_REVOKED/)
  assert.equal(bus.state('project', 'final'), undefined)
  const key = bus.eventKey('host', 'result')
  assert.deepEqual(bus.blockedPublication(key)?.event.data, { a: 1, b: 2 })
  assert.throws(() => bus.publication(key), /EVENT_NOT_FOUND/)
  assert.equal(bus.auditLog('project').at(-1)?.reason, 'RESERVATION_REVOKED')
  bus.cancelReservation('r', 'abandoned')
})

test('T48 • closing blocks new work without losing unresolved items or their evidence', t => {
  const { bus, db } = fixture(t)
  bus.subscribe(binding)
  const pub = bus.publish(request('1'))
  db.set('log', 'ordinary', 1)
  db.delete('log', 'ordinary')
  bus.setScopeState('project', 'closing')
  assert.throws(() => bus.publish(request('2')), /SCOPE_NOT_ACTIVE/)
  assert.throws(() => bus.setScopeState('project', 'closed'), /UNRESOLVED_DELIVERIES/)
  const item = acceptNext(bus)
  bus.commit(item)
  bus.setScopeState('project', 'closed')
  assert.equal(bus.deliveries(pub.key)[0].state, 'ACKED')
  assert.equal(bus.inboxReceipt(item.receipt.deliveryId)?.status, 'CONSUMED')
})

test('AR01 • same endpoint as observer cannot answer, observer errors stay local, early reply resumes once', async t => {
  const { bus, db } = fixture(t)
  bus.subscribe(binding)
  bus.subscribe({ ...binding, id: 'mirror', role: 'observer' })
  bus.subscribe({ ...binding, id: 'audit', endpoint: 'monitor', role: 'observer' })
  assert.throws(() => bus.subscribe({ ...binding, id: 'mix', group: 'job', role: 'observer' }), /GROUP_CONFIG_CONFLICT/)
  const directed = bus.publish(request('ask', { target: 'job', replyType: 'result' }))
  const observers = await bus.drain({
    mirror: () => ({ reply: { type: 'result', data: 'false-success' } }),
    audit: () => { throw new Error('sensitive failure') },
  })
  assert.equal(observers.failed.length, 2)
  assert.deepEqual(observers.failed.map(f => f.code).sort(), ['HANDLER_FAILURE', 'REPLY_MISMATCH'])
  assert.equal(bus.reply(directed.key), undefined)
  const item = acceptNext(bus, ['job'])
  assert.equal(bus.takeReply(directed.key), undefined)
  bus.commit(item)
  assert.equal(bus.reply(directed.key), undefined)
  assert.throws(() => bus.respond(item, { type: 'incorrect', data: 'no' }), /REPLY_MISMATCH/)
  const response = { type: 'result', data: { success: false } }
  const entry = bus.respond(item, response)
  assert.deepEqual(bus.respond(item, response), entry)
  assert.throws(() => bus.respond(item, { ...response, data: { success: true } }), /IDEMPOTENCY_CONFLICT/)
  const restarted = new EventBus(db, options)
  restarted.start()
  assert.deepEqual(restarted.takeReply(directed.key), entry)
  assert.equal(restarted.takeReply(directed.key), undefined)
  assert.deepEqual(restarted.reply(directed.key), entry)
})

test('P24 • handover invalidates old consumers, not the inbox identity', t => {
  const { bus } = fixture(t)
  const bindingState = bus.subscribe(binding)
  bus.publish(request('waiting'))
  const old = acceptNext(bus)
  assert.throws(() => bus.transfer(binding.id, 1, 'compatible'), /PAUSE_REQUIRED/)
  bus.setQueuePaused(bindingState.queueId, true)
  bus.transfer(binding.id, 1, 'compatible')
  bus.setQueuePaused(bindingState.queueId, false)
  assert.throws(() => bus.commit(old), /STALE_CONSUMER/)
  const current = bus.read(old.receipt.deliveryId)
  assert.equal(current.receipt.id, old.receipt.id)
  bus.commit(current)
  assert.equal(bus.claim(), undefined)
})

test('P04 • tenant namespaces and writer fences isolate requests sharing all other identifiers', t => {
  let current = true
  const { db, bus } = fixture(t, { canWrite: () => current })
  bus.subscribe(binding)
  const first = bus.publish(request('common'))
  const other = new EventBus(db, { ...options, spaceId: 'bob' })
  other.start()
  assert.throws(() => other.publication(first.key), /EVENT_NOT_FOUND/)
  other.openScope('project')
  other.subscribe(binding)
  const second = other.publish(request('common'))
  assert.notEqual(first.key, second.key)
  current = false
  assert.throws(() => bus.claim(), /STALE_WRITER/)
  assert.equal(acceptNext(other).receipt.eventKey, second.key)
})

test('parallel drains cannot evaluate the same local inbox twice', async t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  const requestReceipt = bus.publish(request('ask', { target: 'job', replyType: 'result' }))
  let handled = 0
  const handlers = { job: async () => {
    handled++
    await Promise.resolve()
    return { reply: { type: 'result', data: 'done' } }
  } }
  await Promise.all([bus.drain(handlers), bus.drain(handlers)])
  assert.equal(handled, 1)
  assert.equal(bus.reply(requestReceipt.key)?.data, 'done')
})

test('inspecting an early response does not grant the right to consume the wait', t => {
  let resume = false
  const { bus, db } = fixture(t, { authorize: gate => gate.action !== 'resume' || resume })
  bus.subscribe(binding)
  const command = bus.publish(request('approval', { target: 'job', replyType: 'closed' }))
  bus.commit(acceptNext(bus), { reply: { type: 'closed', data: false } })
  assert.equal(bus.reply(command.key)?.data, false)
  assert.throws(() => bus.takeReply(command.key), /FORBIDDEN/)
  resume = true
  assert.throws(() => db.transaction(() => {
    bus.takeReply(command.key)
    throw new Error('resume rolled back')
  }), /resume rolled back/)
  assert.equal(bus.takeReply(command.key)?.data, false)
  assert.equal(bus.takeReply(command.key), undefined)
})

test('T46 • relay ACKs from separate transaction domains never resolve the original request', t => {
  let verified = false
  const from = fixture(t, { authorize: gate => gate.action !== 'reply' || verified })
  const to = fixture(t, { spaceId: 'recipient' })
  from.bus.subscribe({ ...binding, endpoint: 'transport' })
  to.bus.subscribe({ ...binding, id: 'fixed', endpoint: 'remote-worker' })
  const requestId = from.bus.publish(request('remote', {
    target: 'job', replyType: 'result', data: { target: 'fixed', payload: 'approved-excerpt' },
  }))
  const sourceInbox = acceptNext(from.bus)
  const frozen = sourceInbox.event.data as { target: string; payload: string }
  const forward = () => to.bus.publish(request(requestId.key, {
    source: 'trusted-gateway', target: frozen.target, data: frozen.payload, replyType: 'result',
  }))
  const targetReceipt = forward()
  // The source lost the response before saving its own checkpoint.
  to.bus.subscribe({ ...binding, id: 'later', endpoint: 'other' })
  assert.deepEqual(forward(), targetReceipt)
  assert.deepEqual(targetReceipt.targets, ['fixed'])
  from.bus.commit(sourceInbox, { checkpoint: { pending: targetReceipt.key } })
  const remoteInbox = acceptNext(to.bus)
  assert.equal(from.bus.reply(requestId.key), undefined)
  assert.throws(() => from.bus.respond(sourceInbox, { type: 'result', data: 'transport-ack' }), /FORBIDDEN/)
  const done = to.bus.commit(remoteInbox, {
    writes: [{ id: 'work', value: 'done', expectedVersion: 0 }],
    reply: { type: 'result', data: 'signed-off' },
  })
  const proof = to.bus.reply(targetReceipt.key)!
  verified = proof.receiptId === done.receiptId && proof.subscriptionId === frozen.target
  const final = from.bus.respond(sourceInbox, proof)
  assert.equal(final.data, 'signed-off')
  assert.equal(from.bus.takeReply(requestId.key)?.data, 'signed-off')
  assert.equal(from.bus.takeReply(requestId.key), undefined)
})

test('a paused scope stores new notifications but never delivers until resumed', t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  bus.setScopeState('project', 'paused')
  const pub = bus.publish(request('held'))
  assert.equal(pub.status, 'ACCEPTED')
  assert.equal(bus.claim(), undefined)
  bus.setScopeState('project', 'active')
  assert.equal(acceptNext(bus).event.id, 'held')
})

test('event contracts and template revocations abort the entire registration transaction', t => {
  const { bus } = fixture(t, {
    authorize: gate => gate.action !== 'subscribe' || gate.templateRev === 3,
    validateEvent: event => event.data === 'valid',
  })
  const input = {
    scopeId: 'group', parent: 'project', templateRev: 2, bindings: [binding], creationEvent: request('created'),
  }
  assert.throws(() => bus.openBound(input), /FORBIDDEN/)
  assert.throws(() => bus.openBound({ ...input, templateRev: 3 }), /EVENT_CONTRACT_MISMATCH/)
  assert.throws(() => bus.subscribe({ ...binding, scopeId: 'group' }), /SCOPE_NOT_FOUND/)
  const receipt = bus.openBound({ ...input, templateRev: 3, creationEvent: request('created', { data: 'valid' }) })
  assert.equal(receipt.status, 'ACCEPTED')
})

test('a failed local handover batch leaves no durable ACK or visible callback until retry', async t => {
  const { db, bus } = fixture(t)
  bus.subscribe(binding)
  const events = [bus.publish(request('a')), bus.publish(request('b'))]
  const save = db.set.bind(db)
  let accepted = 0
  let callbacks = 0
  db.set = (bucket, id, value) => {
    if (bucket.endsWith('.inbox') && ++accepted === 2) throw new Error('handover failed')
    save(bucket, id, value)
  }
  const handlers = { job: () => { callbacks++ } }
  await assert.rejects(bus.drain(handlers), /handover failed/)
  assert.equal(callbacks, 0)
  assert.deepEqual(events.map(event => bus.deliveries(event.key)[0].state), ['PENDING', 'PENDING'])
  db.set = save
  assert.equal((await bus.drain(handlers)).consumed, 2)
  assert.equal(callbacks, 2)
  assert.ok(validateEventSnapshot(db, options))
})

test('a revoked successor reservation preserves the candidate but cannot advance the parent', t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  bus.subscribe({ ...binding, type: 'final', id: 'approval', endpoint: 'review' })
  bus.reserve({ id: 'terminal', type: 'final', scopeId: 'project', source: 'worker', maxPayloadBytes: 512 })
  bus.publish(request('preparing'))
  const parent = acceptNext(bus)
  bus.unsubscribe('approval')
  const event = { id: 'result', type: 'final', reservationId: 'terminal', data: { candidate: 'draft-ref' } }
  assert.throws(() => bus.commit(parent, {
    writes: [{ id: 'accepted', expectedVersion: 0, value: true }], outbox: [event],
  }), /RESERVATION_REVOKED/)
  assert.deepEqual(bus.blockedPublication(bus.eventKey('worker', 'result'))?.event.data, event.data)
  assert.equal(bus.inboxReceipt(parent.receipt.deliveryId)?.status, 'ISOLATED')
  assert.equal(bus.state('project', 'accepted'), undefined)
  assert.equal(bus.consumption(parent.receipt.deliveryId), undefined)
})

test('large revocations resume after an interrupted sweep without restoring the old binding', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const domain = new DomainStore(db, 'alice', 'alice', 1)
  const bus = new EventBus(domain, options)
  bus.start()
  bus.openScope('project')
  bus.subscribe(binding)
  const events = Array.from({ length: 90 }, (_, index) => bus.publish(request('event-' + index)))
  const first = acceptNext(bus)
  const original = domain.set.bind(domain)
  let writes = 0
  domain.set = (bucket, id, value) => {
    if (bucket.endsWith('.delivery') && ++writes === 36) throw new Error('simulated interruption')
    original(bucket, id, value)
  }
  assert.throws(() => bus.unsubscribe(binding.id), /simulated interruption/)
  assert.throws(() => bus.commit(first), /REVOKED/)
  domain.set = original
  const next = new EventBus(domain, options)
  next.start()
  assert.throws(() => next.subscribe(binding), /SUBSCRIPTION_CONFLICT/)
  assert.equal(next.claim(), undefined)
  assert.equal(next.inboxReceipt(first.receipt.deliveryId)?.status, 'REVOKED')
  assert.equal(next.deliveries(events[0].key)[0].state, 'ACKED')
  for (const event of events.slice(1)) assert.equal(next.deliveries(event.key)[0].state, 'REVOKED')
  assert.ok(validateEventSnapshot(domain, options))
})

test('32 hops stop the 33rd successor across restarts, with no reset from duplicate delivery', t => {
  const { bus, db } = fixture(t)
  bus.subscribe({ ...binding, id: 'up', endpoint: 'up', type: 'up' })
  bus.subscribe({ ...binding, id: 'down', endpoint: 'down', type: 'down' })
  const root = bus.publish(request('0', { type: 'up' })).key
  let runtime = bus
  for (let hop = 0; hop <= 32; hop++) {
    if (hop === 16) {
      runtime = new EventBus(db, options)
      runtime.start()
    }
    const item = acceptNext(runtime)
    assert.equal(item.cause.root, root)
    assert.equal(item.cause.totalHops, hop)
    const changes = {
      outbox: [{ type: hop % 2 === 0 ? 'down' : 'up', id: String(hop + 1), data: null, requireTarget: true }],
    }
    if (hop < 32) {
      const result = runtime.commit(item, changes)
      assert.deepEqual(runtime.commit(item, changes), result)
    } else {
      assert.throws(() => runtime.commit(item, changes), /HOP_LIMIT/)
      assert.equal(runtime.inboxReceipt(item.receipt.deliveryId)?.status, 'ISOLATED')
    }
  }
  assert.equal(runtime.claim(), undefined)
  assert.ok(validateEventSnapshot(db, options))
})

test('eligibility and current object version are rechecked at commit, with no partial write', t => {
  let canReceive = true
  const { bus } = fixture(t, { authorize: gate => gate.action !== 'receive' || canReceive })
  bus.subscribe(binding)
  bus.publish(request('prepare'), { writes: [{ id: 'shared', expectedVersion: 0, value: 'v1' }] })
  const item = acceptNext(bus)
  canReceive = false
  assert.throws(() => bus.commit(item), /FORBIDDEN/)
  canReceive = true
  bus.publish(request('elsewhere'), { writes: [{ id: 'shared', expectedVersion: 1, value: 'v2' }] })
  assert.throws(() => bus.commit(item, { writes: [
    { id: 'partial', expectedVersion: 0, value: 'no' },
    { id: 'shared', expectedVersion: 1, value: 'v3' },
  ] }), /VERSION_CONFLICT/)
  assert.equal(bus.state('project', 'partial'), undefined)
  assert.equal(bus.state('project', 'shared')?.value, 'v2')
  assert.equal(bus.inboxReceipt(item.receipt.deliveryId)?.status, 'READY')
})

test('the host never exports the active bearer token in a delivery row', t => {
  const { bus, db } = fixture(t)
  bus.subscribe(binding)
  const event = bus.publish(request('sealed'))
  const claim = bus.claim()!
  assert.equal(JSON.stringify(bus.deliveries(event.key)).includes(claim.token), false)
  assert.equal(JSON.stringify(db.entries(eventNamespace(options) + 'active')).includes(claim.token), false)
  assert.throws(() => bus.accept({ ...claim, token: 'not-a-token' }), /STALE_CLAIM/)
  assert.ok(bus.ack(claim, bus.accept(claim).id))
})

test('an observer timeout is isolated, late completion cannot alter the directed answer', async t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  bus.subscribe({ ...binding, id: 'watch', role: 'observer' })
  const requestReceipt = bus.publish(request('slow-watch', { target: 'job', replyType: 'done' }))
  let cancelled = false
  const progress = await bus.drain({
    job: () => ({ reply: { type: 'done', data: 'real' } }),
    watch: (_, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => {
        cancelled = true
        resolve({ writes: [{ id: 'late', expectedVersion: 0, value: 'ignored' }] })
      }, { once: true })
    }),
  }, { handlerTimeoutMs: 15 })
  assert.equal(cancelled, true)
  assert.equal(progress.failed[0]?.code, 'HANDLER_TIMEOUT')
  assert.equal(progress.consumed, 1)
  assert.equal(bus.reply(requestReceipt.key)?.data, 'real')
  assert.equal(bus.state('project', 'late'), undefined)
})

test('a late ACK at the head is reconciled before taking the next sorted item', t => {
  const { bus } = fixture(t)
  for (const id of ['评', '核', 'b', 'a']) {
    bus.subscribe({ ...binding, id, group: 'strict', sort: id === '评' ? 0 : 1 })
  }
  bus.publish(request('order'))
  const first = bus.claim()!
  const original = bus.accept(first)
  assert.equal(first.subscriptionId, '评')
  assert.equal(acceptNext(bus).receipt.subscriptionId, 'a')
  assert.equal(bus.ack(first, original.id), false)
  assert.equal(acceptNext(bus).receipt.subscriptionId, 'b')
  assert.equal(acceptNext(bus).receipt.subscriptionId, '核')
})

test('a new terminal reservation cannot be displaced by ordinary traffic or a rate limit', t => {
  const { bus } = fixture(t, { maxPerMinute: 1, maxPending: 2 })
  bus.subscribe(binding)
  bus.reserve({ id: 'r', type: 'work', scopeId: 'project', source: 'host', maxPayloadBytes: 100 })
  bus.publish(request('unrelated'))
  assert.throws(() => bus.publish(request('overload')), /RATE_LIMIT/)
  assert.equal(bus.publish(request('terminal'), { reservationId: 'r' }).status, 'ACCEPTED')
})

test('manual queue pause and host restart never grant early delivery rights', t => {
  const { bus, db } = fixture(t)
  const sub = bus.subscribe(binding)
  const event = bus.publish(request('paused'))
  bus.setQueuePaused(sub.queueId, true)
  const next = new EventBus(db, options)
  next.start()
  assert.equal(next.claim(), undefined)
  assert.equal(next.deliveries(event.key)[0].attempt, 0)
  next.setQueuePaused(sub.queueId, false)
  assert.equal(acceptNext(next).event.id, 'paused')
})

test('T66 • validate the staged event domain before publishing a new generation', t => {
  const originalDb = new SqliteStore()
  const restoredDb = new SqliteStore()
  t.after(() => { originalDb.close(); restoredDb.close() })
  const partition = { spaceId: 'alice', writerDomainId: 'group' }
  const oldDomain = new DomainStore(originalDb, partition.spaceId, partition.writerDomainId, 1)
  const replacement = new DomainStore(restoredDb, partition.spaceId, partition.writerDomainId, 2)
  const opts = { ...options, ...partition }
  const bus = new EventBus(oldDomain, opts)
  bus.start()
  bus.openScope('project')
  bus.subscribe(binding)
  const r = bus.publish(request('source', { target: 'job', replyType: 'output' }))
  assert.equal(r.commitSeq, oldDomain.head().commitSeq)
  const item = acceptNext(bus)
  const final = bus.commit(item, {
    reply: { type: 'output', data: 'verified' }, writes: [{ id: 'summary', expectedVersion: 0, value: 'ok' }],
    outbox: [{ type: 'followup', id: 'child', data: null }],
  })
  assert.equal(final.commitSeq, oldDomain.head().commitSeq)
  assert.equal(final.commitSeq, final.publications[0].commitSeq)
  const pending = bus.publish(request('waiting'))
  const accepted = acceptNext(bus)
  bus.publish(request('abandoned'))
  const oldLease = bus.claim()!
  const snapshot = oldDomain.snapshot(undefined, 5)
  replacement.beginImport(snapshot.manifest, snapshot.digest)
  for (const [i, rows] of snapshot.chunks.entries()) replacement.stageChunk(snapshot.digest, i, rows)
  const restored = replacement.publish(snapshot.digest, reader => validateEventSnapshot(reader, partition))
  assert.equal(restored.commitSeq, oldDomain.head().commitSeq)
  const next = new EventBus(replacement, opts)
  next.start()
  assert.equal(next.reply(r.key)?.data, 'verified')
  assert.deepEqual(next.state('project', 'summary'), { version: 1, value: 'ok' })
  assert.equal(next.inboxReceipt(accepted.receipt.deliveryId)?.status, 'READY')
  assert.equal(next.deliveries(pending.key)[0].receiptId, accepted.receipt.id)
  assert.throws(() => next.accept(oldLease), /STALE_CLAIM/)
  assert.equal(acceptNext(next).event.id, 'abandoned')
  assert.equal(validateEventSnapshot(replacement, partition), true)
  oldDomain.advanceFence(oldDomain.head(), 2)
  assert.throws(() => bus.publish(request('stale')), /Stale writer fence/)
})

test('T66 • an otherwise valid snapshot with ACK but missing inbox leaves the previous head in place', t => {
  const db1 = new SqliteStore()
  const db2 = new SqliteStore()
  t.after(() => { db1.close(); db2.close() })
  const source = new DomainStore(db1, 'alice', 'alice', 1)
  const destination = new DomainStore(db2, 'alice', 'alice', 2)
  const bus = new EventBus(source, options)
  bus.start()
  bus.openScope('project')
  bus.subscribe(binding)
  bus.publish(request('1'))
  const accepted = acceptNext(bus)
  source.delete(eventNamespace(options) + 'inbox', accepted.receipt.deliveryId)
  const snapshot = source.snapshot()
  const before = destination.head()
  destination.beginImport(snapshot.manifest, snapshot.digest)
  snapshot.chunks.forEach((rows, i) => destination.stageChunk(snapshot.digest, i, rows))
  assert.throws(() => destination.publish(snapshot.digest, view => validateEventSnapshot(view, options)),
    /MISSING_RECEIPT/)
  assert.deepEqual(destination.head(), before)
  assert.equal(destination.publication(snapshot.digest), undefined)
})

test('manual observers wait without spending retries and do not block a required queue', async t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  bus.subscribe({ ...binding, id: 'watch', role: 'observer', manual: true })
  const event = bus.publish(request('wait'))
  assert.equal((await bus.drain({ job: () => {} })).consumed, 1)
  assert.equal(bus.claim(), undefined)
  assert.equal(bus.deliveries(event.key).find(d => d.subscriptionId === 'watch')?.attempt, 0)
  assert.equal((await bus.drain({ watch: () => {} })).consumed, 1)
})

test('a failed handler is isolated and can be redriven without a new delivery or a new audience', async t => {
  const { bus } = fixture(t)
  bus.subscribe(binding)
  const r = bus.publish(request('retry'))
  const failed = await bus.drain({ job: () => { throw new Error('internal error') } })
  const d = bus.deliveries(r.key)[0]
  assert.deepEqual(failed.failed, [{ code: 'HANDLER_FAILURE', deliveryId: d.id }])
  assert.equal(bus.inboxReceipt(d.id)?.status, 'ISOLATED')
  const retry = { job: () => ({ writes: [{ id: 'one', expectedVersion: 0, value: 'saved' }] }) }
  assert.equal((await bus.drain(retry)).consumed, 0)
  bus.redrive(d.id, 'diagnosis complete')
  const result = await bus.drain(retry)
  assert.equal(result.accepted, 0)
  assert.equal(result.consumed, 1)
  assert.equal(bus.deliveries(r.key)[0].attempt, 1)
  assert.equal(bus.state('project', 'one')?.value, 'saved')
})

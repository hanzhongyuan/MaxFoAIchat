import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  EventBus, validateEventSnapshot, type BusOptions, type ChangeSet, type Envelope, type Handler,
} from '../src/kernel/events/index.ts'
import { DomainStore, SqliteStore } from '../src/kernel/store/index.ts'

const options: BusOptions = { spaceId: 'batch', authorize: () => true }
const input = { scopeId: 'work', source: 'host', type: 'task', id: 'one', data: 'x'.repeat(1024) }
const names = ['alpha', 'bravo', 'charlie']
const effect = (id: string): ChangeSet => ({ writes: [{ id, expectedVersion: 0, value: id }], checkpoint: id })
const consume = ({ receipt }: Envelope) => effect(receipt.subscriptionId)
const handlers = { alpha: consume, bravo: consume, charlie: consume }
const limits = { limit: 3, concurrency: 3 }

function fixture(t: TestContext, extra: Partial<BusOptions> = {}, observer = false) {
  const db = new SqliteStore()
  t.after(() => db.close())
  const store = new DomainStore(db, options.spaceId, options.spaceId, 1)
  const bus = new EventBus(store, { ...options, ...extra })
  bus.start()
  bus.openScope(input.scopeId)
  for (const id of names) bus.subscribe({
    id, endpoint: id, type: input.type, scopeId: input.scopeId,
    role: observer && id === 'charlie' ? 'observer' : 'recipient',
  })
  return { bus, store }
}

function verifyEffects(bus: EventBus, key: string) {
  const deliveries = bus.deliveries(key)
  assert.equal(deliveries.length, names.length)
  assert.equal(new Set(deliveries.map(d => d.receiptId)).size, names.length)
  for (const d of deliveries) {
    assert.equal(d.state, 'ACKED')
    assert.equal(d.released, true)
    assert.equal(d.lease, undefined)
    const receipt = bus.inboxReceipt(d.id)!
    assert.equal(receipt.id, d.receiptId)
    assert.equal(receipt.status, 'CONSUMED')
    assert.equal(bus.consumption(d.id)?.receiptId, receipt.id)
    assert.equal(bus.consumption(d.id)?.checkpoint, d.subscriptionId)
    assert.deepEqual(bus.state(input.scopeId, d.subscriptionId), { version: 1, value: d.subscriptionId })
  }
}

test('three independent local consumers share one outer write after publication and durable handover', async t => {
  // Keep this transaction-count check independent of preemption on a busy test host.
  t.mock.method(performance, 'now', () => 0)
  const { bus, store } = fixture(t)
  const initial = store.head().commitSeq
  const pub = bus.publish(input, { requireTarget: true })
  const seen: Envelope[] = []
  const observe: Handler = item => {
    assert.equal(store.inTransaction, false)
    assert.equal(store.head().commitSeq, initial + 2)
    assert.equal(bus.inboxReceipt(item.receipt.deliveryId)?.status, 'READY')
    seen.push(item)
    return consume(item)
  }
  const result = await bus.drain({ alpha: observe, bravo: observe, charlie: observe }, limits)
  assert.deepEqual(result, { accepted: 3, consumed: 3, failed: [] })
  assert.equal(seen.length, names.length)
  verifyEffects(bus, pub.key)
  const committed = store.head().commitSeq
  // DomainStore advances its head once per committed outer write. This does not count device syncs.
  assert.equal(committed - initial, 3)
  for (const item of seen) {
    const saved = bus.consumption(item.receipt.deliveryId)
    assert.equal(saved?.commitSeq, committed)
    assert.deepEqual(bus.commit(item, consume(item)), saved)
    assert.throws(() => bus.commit(item, { checkpoint: 'different' }), /IDEMPOTENCY_CONFLICT/)
  }
  assert.equal(store.head().commitSeq, committed)
  assert.ok(validateEventSnapshot(store, options))
})

for (const code of ['VERSION_CONFLICT', 'FORBIDDEN']) {
  test('a single ' + code + ' preserves the other receipts and retries only the isolated item', async t => {
    const calls: string[] = []
    let deny = false
    const { bus, store } = fixture(t, {
      authorize: gate => !(deny && gate.subscriptionId === 'bravo' && gate.action === 'consume'),
    })
    const pub = bus.publish(input)
    const handle: Handler = item => {
      const id = item.receipt.subscriptionId
      calls.push(id)
      const changes = consume(item)
      if (id === 'bravo') {
        if (code === 'FORBIDDEN') deny = true
        else changes.writes!.push({ id: 'missing', expectedVersion: 1, value: 'invalid' })
      }
      return changes
    }
    const result = await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits)
    const bad = bus.deliveries(pub.key).find(d => d.subscriptionId === 'bravo')!
    assert.deepEqual(result, { accepted: 3, consumed: 2, failed: [{ deliveryId: bad.id, code }] })
    assert.deepEqual(calls.sort(), names)
    assert.equal(bus.inboxReceipt(bad.id)?.status, 'ISOLATED')
    assert.deepEqual(bus.auditLog(input.scopeId).filter(r => r.objectId === bad.receiptId).map(r => r.reason), [code])
    assert.equal(bus.consumption(bad.id), undefined)
    assert.equal(bus.state(input.scopeId, 'bravo'), undefined)
    assert.equal(bus.state(input.scopeId, 'missing'), undefined)
    for (const id of ['alpha', 'charlie']) assert.equal(bus.state(input.scopeId, id)?.version, 1)
    assert.ok(validateEventSnapshot(store, options))
    deny = false
    bus.redrive(bad.id, 'reviewed and corrected')
    assert.deepEqual(await bus.drain(handlers, limits), { accepted: 0, consumed: 1, failed: [] })
    assert.equal(bus.inboxReceipt(bad.id)?.id, bad.receiptId)
    verifyEffects(bus, pub.key)
    assert.ok(validateEventSnapshot(store, options))
  })
}

test('slow observer cannot hold fast commits and its late result cannot survive cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, store } = fixture(t, {}, true)
  const pub = bus.publish(input)
  let aborted = false
  const pending = bus.drain({
    ...handlers,
    charlie: (_, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => {
        aborted = true
        resolve(effect('late'))
      }, { once: true })
    }),
  }, { ...limits, handlerTimeoutMs: 100 })
  await nextTurn()
  const beforeTimeout = names.map(id => bus.state(input.scopeId, id)?.version)
  t.mock.timers.tick(100)
  const result = await pending
  const slow = bus.deliveries(pub.key).find(d => d.subscriptionId === 'charlie')!
  assert.deepEqual(beforeTimeout, [1, 1, undefined])
  assert.equal(aborted, true)
  assert.deepEqual(result, {
    accepted: 3, consumed: 2, failed: [{ deliveryId: slow.id, code: 'HANDLER_TIMEOUT' }],
  })
  assert.equal(bus.state(input.scopeId, 'late'), undefined)
  assert.equal(bus.inboxReceipt(slow.id)?.status, 'ISOLATED')
  assert.deepEqual(bus.auditLog(input.scopeId).filter(r => r.objectId === slow.receiptId).map(r => r.reason),
    ['HANDLER_TIMEOUT'])
  assert.ok(validateEventSnapshot(store, options))
})

test('writer fencing after handler evaluation leaves the original inbox ready for the next writer', async t => {
  let live = true
  const { bus, store } = fixture(t, { canWrite: () => live })
  const pub = bus.publish(input)
  const outcome = await bus.drain({ ...handlers, bravo: item => {
    live = false
    return consume(item)
  } }, limits)
  assert.equal(outcome.consumed, 0)
  assert.deepEqual(outcome.failed.map(f => f.code), names.map(() => 'STALE_WRITER'))
  live = true
  const next = new EventBus(store, options)
  next.start()
  for (const d of next.deliveries(pub.key)) assert.equal(next.inboxReceipt(d.id)?.status, 'READY')
  assert.deepEqual(await next.drain(handlers, limits), { accepted: 0, consumed: 3, failed: [] })
  verifyEffects(next, pub.key)
  assert.ok(validateEventSnapshot(store, options))
})

test('outer commit failure publishes no partial success and keeps every ACK available for recovery', async t => {
  t.mock.method(performance, 'now', () => 0)
  const { bus, store } = fixture(t)
  const pub = bus.publish(input)
  const transaction = store.transaction.bind(store)
  let calls = 0
  let beforeRollback = 0
  store.transaction = <T>(run: () => T): T => {
    if (store.inTransaction || calls < 3 || beforeRollback) return transaction(run)
    return transaction(() => {
      const value = run()
      beforeRollback = names.filter(id => bus.state(input.scopeId, id)).length
      if (beforeRollback) throw new Error('injected failure before outer COMMIT')
      return value
    })
  }
  const handle: Handler = item => { calls++; return consume(item) }
  const result = await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits)
  assert.equal(beforeRollback, names.length)
  assert.equal(calls, names.length)
  assert.equal(result.consumed, 0)
  assert.deepEqual(result.failed.map(f => f.code), names.map(() => 'COMMIT_FAILURE'))
  const deliveries = bus.deliveries(pub.key)
  for (const d of deliveries) {
    assert.equal(bus.state(input.scopeId, d.subscriptionId), undefined)
    assert.equal(bus.inboxReceipt(d.id)?.status, 'READY')
    assert.equal(bus.consumption(d.id), undefined)
  }
  assert.ok(validateEventSnapshot(store, options))
  const next = new EventBus(store, options)
  next.start()
  assert.deepEqual(await next.drain(handlers, limits), { accepted: 0, consumed: 3, failed: [] })
  for (const d of deliveries) assert.equal(next.inboxReceipt(d.id)?.id, d.receiptId)
  verifyEffects(next, pub.key)
})

test('successive versions of one business key retain independent commit boundaries', async t => {
  const { bus, store } = fixture(t)
  const pub = bus.publish(input)
  let version = 0
  const handle: Handler = item => ({
    writes: [{ id: 'shared', expectedVersion: version++, value: item.receipt.subscriptionId }],
  })
  const result = await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits)
  assert.deepEqual(result, { accepted: 3, consumed: 3, failed: [] })
  assert.equal(bus.state(input.scopeId, 'shared')?.version, 3)
  const seqs = bus.deliveries(pub.key).map(d => bus.consumption(d.id)!.commitSeq)
  assert.equal(new Set(seqs).size, names.length)
  assert.ok(validateEventSnapshot(store, options))
})

test('failure persisting the second consumption rolls back the admitted group without replaying policy', async t => {
  t.mock.method(performance, 'now', () => 0)
  const checked: string[] = []
  const { bus, store } = fixture(t, {
    authorize: gate => {
      if (gate.action === 'write') checked.push(gate.subscriptionId!)
      return true
    },
  })
  const pub = bus.publish(input)
  const before = store.head().commitSeq
  const set = store.set.bind(store)
  let attempted = 0
  store.set = (bucket, id, value) => {
    set(bucket, id, value)
    if (bucket.endsWith('.consumed') && ++attempted === 2) throw new Error('failed to persist second receipt')
  }
  const result = await bus.drain(handlers, limits)
  assert.equal(attempted, 2)
  assert.equal(new Set(checked).size, checked.length)
  assert.equal(result.accepted, 3)
  assert.equal(result.consumed, 0)
  assert.deepEqual(result.failed.map(f => f.code), names.map(() => 'COMMIT_FAILURE'))
  assert.equal(store.head().commitSeq, before + 1)
  const original = bus.deliveries(pub.key)
  for (const d of original) {
    assert.equal(d.state, 'ACKED')
    assert.equal(bus.inboxReceipt(d.id)?.status, 'READY')
    assert.equal(bus.consumption(d.id), undefined)
    assert.equal(bus.state(input.scopeId, d.subscriptionId), undefined)
  }
  assert.ok(validateEventSnapshot(store, options))
  store.set = set
  const next = new EventBus(store, options)
  next.start()
  assert.deepEqual(await next.drain(handlers, limits), { accepted: 0, consumed: 3, failed: [] })
  for (const d of original) assert.equal(next.inboxReceipt(d.id)?.id, d.receiptId)
  verifyEffects(next, pub.key)
  assert.ok(validateEventSnapshot(store, options))
})

test('an exhausted lock budget splits independent writes without losing receipts', async t => {
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  const { bus, store } = fixture(t, {
    authorize: gate => {
      if (gate.action === 'write') elapsed += 1000
      return true
    },
  })
  const pub = bus.publish(input)
  assert.deepEqual(await bus.drain(handlers, limits), { accepted: 3, consumed: 3, failed: [] })
  const seqs = bus.deliveries(pub.key).map(d => bus.consumption(d.id)!.commitSeq)
  assert.equal(new Set(seqs).size, names.length)
  verifyEffects(bus, pub.key)
  assert.ok(validateEventSnapshot(store, options))
})

test('a lost result after durable commit is reconciled without repeating the handlers', async t => {
  t.mock.method(performance, 'now', () => 0)
  const { bus, store } = fixture(t)
  const pub = bus.publish(input)
  const transaction = store.transaction.bind(store)
  const set = store.set.bind(store)
  let marked = false
  store.set = (bucket, id, value) => {
    set(bucket, id, value)
    if (bucket.endsWith('.consumed')) marked = true
  }
  store.transaction = <T>(run: () => T): T => {
    if (store.inTransaction) return transaction(run)
    const result = transaction(run)
    if (marked) {
      marked = false
      throw new Error('lost response after physical commit')
    }
    return result
  }
  let calls = 0
  const handle: Handler = item => { calls++; return consume(item) }
  const actions = { alpha: handle, bravo: handle, charlie: handle }
  const result = await bus.drain(actions, limits)
  assert.equal(result.consumed, 0)
  assert.deepEqual(result.failed.map(f => f.code), names.map(() => 'COMMIT_FAILURE'))
  assert.equal(calls, 3)
  store.transaction = transaction
  store.set = set
  const next = new EventBus(store, options)
  next.start()
  assert.deepEqual(await next.drain(actions, limits), { accepted: 0, consumed: 0, failed: [] })
  assert.equal(calls, 3)
  verifyEffects(next, pub.key)
  assert.ok(validateEventSnapshot(store, options))
})

test('a failed second group cannot erase or count again the first group of eight', async t => {
  t.mock.method(performance, 'now', () => 0)
  const { bus, store } = fixture(t)
  const events = Array.from({ length: 4 }, (_, n) => bus.publish({ ...input, id: 'event-' + n }))
  const set = store.set.bind(store)
  let attempts = 0
  store.set = (bucket, id, value) => {
    set(bucket, id, value)
    if (bucket.endsWith('.consumed') && ++attempts === 9) throw new Error('failed second group')
  }
  const handle: Handler = item => effect(item.event.id + '/' + item.receipt.subscriptionId)
  const actions = { alpha: handle, bravo: handle, charlie: handle }
  const result = await bus.drain(actions, { limit: 12, concurrency: 12 })
  assert.equal(attempts, 9)
  assert.equal(result.accepted, 12)
  assert.equal(result.consumed, 8)
  assert.equal(result.failed.length, 4)
  const all = events.flatMap(event => bus.deliveries(event.key))
  const remaining = all.filter(d => bus.inboxReceipt(d.id)?.status === 'READY')
  assert.deepEqual(result.failed.map(f => f.deliveryId).sort(), remaining.map(d => d.id).sort())
  const first = all.filter(d => bus.consumption(d.id)).map(d => bus.consumption(d.id)!)
  assert.equal(first.length, 8)
  assert.equal(new Set(first.map(r => r.commitSeq)).size, 1)
  assert.ok(validateEventSnapshot(store, options))
  store.set = set
  const next = new EventBus(store, options)
  next.start()
  assert.deepEqual(await next.drain(actions), { accepted: 0, consumed: 4, failed: [] })
  for (const d of all) {
    const result = next.consumption(d.id)!
    assert.equal(result.receiptId, d.receiptId)
    assert.equal(next.state(input.scopeId, String(result.checkpoint))?.version, 1)
  }
  assert.ok(validateEventSnapshot(store, options))
})

for (const cause of ['invalid outbox', 'throwing policy']) {
  test('one observer with ' + cause + ' cannot make the other receipts fail or reappear', async t => {
    t.mock.method(performance, 'now', () => 0)
    const { bus, store } = fixture(t, {
      authorize: gate => {
        if (cause === 'throwing policy' && gate.action === 'write' && gate.subscriptionId === 'charlie') {
          throw new Error('observer policy failed')
        }
        return true
      },
    }, true)
    const pub = bus.publish(input)
    const actions = { ...handlers, charlie: (item: Envelope) => cause === 'invalid outbox'
      ? { ...consume(item), outbox: null } as unknown as ChangeSet : consume(item) }
    const result = await bus.drain(actions, limits)
    const observer = bus.deliveries(pub.key).find(d => d.subscriptionId === 'charlie')!
    assert.deepEqual(result, {
      accepted: 3, consumed: 2, failed: [{ deliveryId: observer.id, code: 'COMMIT_FAILURE' }],
    })
    assert.equal(bus.inboxReceipt(observer.id)?.status, 'ISOLATED')
    assert.deepEqual(bus.auditLog(input.scopeId).filter(r => r.objectId === observer.receiptId).map(r => r.reason),
      ['COMMIT_FAILURE'])
    assert.equal(bus.state(input.scopeId, 'charlie'), undefined)
    for (const id of ['alpha', 'bravo']) assert.equal(bus.state(input.scopeId, id)?.version, 1)
    assert.deepEqual(await bus.drain(actions, limits), { accepted: 0, consumed: 0, failed: [] })
    assert.ok(validateEventSnapshot(store, options))
  })
}

test('rejecting the last proposal never replays earlier authorizations or handlers', async t => {
  t.mock.method(performance, 'now', () => 0)
  const authorized: string[] = []
  const { bus, store } = fixture(t, {
    authorize: gate => {
      if (gate.action !== 'write') return true
      const allowed = !authorized.includes(gate.subscriptionId!)
      authorized.push(gate.subscriptionId!)
      return allowed
    },
  })
  const pub = bus.publish(input)
  const evaluated: string[] = []
  const handle: Handler = item => {
    const id = item.receipt.subscriptionId
    evaluated.push(id)
    return { writes: [{ id, expectedVersion: evaluated.length === 3 ? 1 : 0, value: id }] }
  }
  const result = await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits)
  assert.equal(evaluated.length, 3)
  assert.deepEqual(authorized, evaluated)
  const last = bus.deliveries(pub.key).find(d => d.subscriptionId === evaluated[2])!
  assert.deepEqual(result, {
    accepted: 3, consumed: 2, failed: [{ deliveryId: last.id, code: 'VERSION_CONFLICT' }],
  })
  for (const id of evaluated.slice(0, 2)) assert.equal(bus.state(input.scopeId, id)?.version, 1)
  assert.equal(bus.inboxReceipt(last.id)?.status, 'ISOLATED')
  assert.ok(validateEventSnapshot(store, options))
})

test('a fenced writer cannot isolate an invalid payload while the other receipts are waiting', async t => {
  let live = true
  const { bus, store } = fixture(t, { canWrite: () => live })
  const pub = bus.publish(input)
  let calls = 0
  const handle: Handler = item => {
    if (++calls !== 3) return consume(item)
    live = false
    return { checkpoint: NaN }
  }
  const result = await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits)
  assert.equal(result.consumed, 0)
  assert.deepEqual(result.failed.map(f => f.code), names.map(() => 'STALE_WRITER'))
  live = true
  for (const d of bus.deliveries(pub.key)) {
    assert.equal(bus.inboxReceipt(d.id)?.status, 'READY')
    assert.equal(bus.state(input.scopeId, d.subscriptionId), undefined)
  }
  assert.ok(validateEventSnapshot(store, options))
})

test('later authorizations in a group see the isolation of a rejected predecessor', async t => {
  let first = ''
  const observed: string[] = []
  const { bus, store } = fixture(t, { authorize: gate => {
    if (gate.action === 'write' && first) observed.push(bus.inboxReceipt(first)!.status)
    return true
  } })
  bus.publish(input)
  const handle: Handler = item => {
    if (first) return consume(item)
    first = item.receipt.deliveryId
    return { writes: [{ id: 'missing', expectedVersion: 1, value: false }] }
  }
  const result = await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits)
  assert.deepEqual(result, { accepted: 3, consumed: 2, failed: [{ deliveryId: first, code: 'VERSION_CONFLICT' }] })
  assert.deepEqual(observed, ['READY', 'ISOLATED', 'ISOLATED'])
  assert.ok(validateEventSnapshot(store, options))
})

test('individually valid large proposals cannot overflow the shared domain transaction', async t => {
  const { bus, store } = fixture(t)
  const pub = bus.publish(input)
  const handle: Handler = item => ({
    writes: Array.from({ length: 96 }, (_, i) => ({
      id: item.receipt.subscriptionId + '/' + i, expectedVersion: 0, value: i,
    })),
  })
  assert.deepEqual(await bus.drain({ alpha: handle, bravo: handle, charlie: handle }, limits),
    { accepted: 3, consumed: 3, failed: [] })
  for (const d of bus.deliveries(pub.key)) {
    assert.equal(bus.inboxReceipt(d.id)?.status, 'CONSUMED')
    assert.equal(bus.state(input.scopeId, d.subscriptionId + '/95')?.value, 95)
  }
  assert.ok(validateEventSnapshot(store, options))
})

test('a process exit during or after grouped consumption recovers all original ACKs and one effect per item', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-consumption-'))
  t.after(() => dir.remove())
  const child = `
    import { mock } from 'node:test'
    import { SqliteStore } from '${new URL('../src/kernel/store/index.ts', import.meta.url).href}'
    import { EventBus } from '${new URL('../src/kernel/events/index.ts', import.meta.url).href}'
    // Force the interruption inside one group even when the test process gets preempted.
    mock.method(performance, 'now', () => 0)
    const db = new SqliteStore(process.argv[1])
    const bus = new EventBus(db, { spaceId: 'batch', authorize: () => true })
    bus.start()
    bus.openScope('work')
    const names = ${JSON.stringify(names)}
    for (const id of names) bus.subscribe({ id, endpoint: id, type: 'task', scopeId: 'work' })
    bus.publish(${JSON.stringify(input)})
    let markers = 0
    const set = db.set.bind(db)
    db.set = (bucket, id, value) => {
      set(bucket, id, value)
      if (bucket.endsWith('.consumed') && ++markers === 2 && process.argv[2] === 'inside') process.exit(72)
    }
    const actions = Object.fromEntries(names.map(id =>
      [id, () => ({ writes: [{ id, expectedVersion: 0, value: id }], checkpoint: id })]))
    const result = await bus.drain(actions, { limit: 3, concurrency: 3 })
    if (result.consumed === names.length) process.exit(73)
  `
  for (const stage of ['inside', 'after']) {
    const path = join(dir.path, stage + '.sqlite')
    const exited = spawnSync(process.execPath, ['--input-type=module', '-e', child, path, stage], {
      encoding: 'utf8', timeout: 20_000,
    })
    assert.equal(exited.status, stage === 'inside' ? 72 : 73, exited.error?.message ?? exited.stderr)
    const db = new SqliteStore(path)
    try {
      const info = db.verify()
      assert.equal(info.synchronous, 2)
      assert.equal(info.journal, 'wal')
      const bus = new EventBus(db, options)
      bus.start()
      const key = bus.eventKey(input.source, input.id)
      const original = bus.deliveries(key)
      assert.equal(original.length, 3)
      for (const d of original) {
        assert.equal(d.state, 'ACKED')
        assert.equal(bus.inboxReceipt(d.id)?.status, stage === 'inside' ? 'READY' : 'CONSUMED')
        assert.equal(bus.state(input.scopeId, d.subscriptionId)?.version, stage === 'inside' ? undefined : 1)
      }
      assert.ok(validateEventSnapshot(db, options))
      assert.deepEqual(await bus.drain(handlers, limits), {
        accepted: 0, consumed: stage === 'inside' ? 3 : 0, failed: [],
      })
      for (const d of original) assert.equal(bus.inboxReceipt(d.id)?.id, d.receiptId)
      verifyEffects(bus, key)
      assert.ok(validateEventSnapshot(db, options))
    } finally { db.close() }
  }
})

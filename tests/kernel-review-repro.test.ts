import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AssemblyHost, preflight, Publication, type AssemblySpec, type Loaders } from '../src/kernel/assembly/index.ts'
import { EventBus, validateEventSnapshot } from '../src/kernel/events/index.ts'
import { eventNamespace } from '../src/kernel/events/registry.ts'
import { beforeWrite, transportAttempt, type TransportAttempt } from '../src/kernel/rpc/policy.ts'
import { DomainStore, SqliteStore } from '../src/kernel/store/index.ts'

function attempt(): TransportAttempt {
  return {
    identity: {
      profileId: 'local', partitionId: 'project', pluginId: 'demo.writer',
      hostEpoch: 'host-1', activationId: 'activation-1', planDigest: 'a'.repeat(64),
    },
    operationId: 'outbound-1', attempt: 1, slot: 'demo.writer@1', method: 'write',
    digest: 'b'.repeat(64), state: 'possible',
  }
}

test('T29 a volatile IPC journal cannot authorize a write', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const entry = attempt()
  assert.throws(() => beforeWrite(store, entry), { code: 'STORE_UNAVAILABLE' })
  assert.equal(transportAttempt(store, entry.identity, entry.operationId), undefined)
})

test('T29 a savepoint cannot release an IPC write, a committed disk record prevents replay', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-rpc-journal-'))
  const path = join(dir.path, 'transport.sqlite')
  let store = new SqliteStore(path)
  t.after(() => { store.close(); dir.remove() })
  const entry = attempt()
  store.transaction(() => {
    assert.equal(store.inTransaction, true)
    assert.throws(() => beforeWrite(store, entry), { code: 'STORE_UNAVAILABLE' })
    assert.equal(transportAttempt(store, entry.identity, entry.operationId), undefined)
  })
  beforeWrite(store, entry)
  store.close()
  store = new SqliteStore(path)
  assert.deepEqual(transportAttempt(store, entry.identity, entry.operationId), entry)
  assert.throws(() => beforeWrite(store, entry), { code: 'IDEMPOTENCY_CONFLICT' })
})

test('T50 two different approved candidates on one baseline report a version conflict to the loser', async t => {
  const id = 'demo.plain'
  const version = '1.0.0'
  function spec(planRev: number, setting: string): AssemblySpec {
    return {
      profileId: 'local', planRev,
      contracts: [{ id, version, kind: 'single', methods: { run: { input: true, output: true } } }],
      bundles: [{
        bundle: id, publisher: id, version, digest: 'a'.repeat(64),
        plugins: [{ id, version, modes: ['A'], provides: [{ name: 'svc', contract: id + '@' + version }] }],
      }],
      plugins: { [id]: { enabled: true, mode: 'A', start: 'auto', phase: 2, config: { setting } } },
    }
  }
  const host = { trust: () => true }
  const loaders: Loaders = { [id]: () => ({ services: { svc: () => ({ run: value => value }) } }) }
  const approval = (approvedId: string) => ({
    approvedId, host, trial: loaders, live: loaders, verifyData: () => true,
  })
  const store = new SqliteStore()
  let current = new AssemblyHost(spec(1, 'a'), loaders, host)
  t.after(async () => { await current.stop(); store.close() })
  await current.start()
  const journal = new Publication(store, 'local')
  journal.initial(current.plan, 'data-1')
  const first = spec(2, 'b')
  const second = spec(2, 'c')
  const winner = journal.preview(current.plan, preflight(first), 'data-2')
  const loser = journal.preview(current.plan, preflight(second), 'data-3')
  await assert.rejects(journal.publish(current, loser, second, approval(winner.id)), { code: 'DENIED' })
  current = await journal.publish(current, winner, first, approval(winner.id))
  await assert.rejects(journal.publish(current, loser, second, approval(loser.id)), { code: 'REV_CONFLICT' })
  assert.deepEqual(journal.read(), winner.candidate)
  assert.equal(await current.invoke(id, 'run', 'still available'), 'still available')
})

test('T66 a changed reply body under the same receipt must block snapshot publication', t => {
  const first = new SqliteStore()
  const second = new SqliteStore()
  t.after(() => { first.close(); second.close() })
  const source = new DomainStore(first, 'alice', 'alice', 1)
  const target = new DomainStore(second, 'alice', 'alice', 2)
  const opts = { spaceId: 'alice', authorize: () => true }
  const bus = new EventBus(source, opts)
  bus.start()
  bus.openScope('project')
  bus.subscribe({ id: 'job', type: 'work', scopeId: 'project', endpoint: 'worker' })
  const request = bus.publish({
    source: 'host', id: 'order', scopeId: 'project', type: 'work', data: null, target: 'job', replyType: 'result',
  })
  const lease = bus.claim()!
  const receipt = bus.accept(lease)
  assert.ok(bus.ack(lease, receipt.id))
  const item = bus.read(receipt.deliveryId)
  const committed = bus.commit(item, { reply: { type: 'result', data: { version: 1 } } })
  assert.deepEqual(bus.reply(request.key), committed.reply)
  assert.equal(validateEventSnapshot(source, opts), true)

  // A fresh, internally well-formed archive can still contain two incompatible business facts.
  source.set(eventNamespace(opts) + 'reply', request.key, { ...committed.reply!, data: { version: 2 } })
  const snapshot = source.snapshot()
  const previous = target.head()
  target.beginImport(snapshot.manifest, snapshot.digest)
  snapshot.chunks.forEach((rows, i) => target.stageChunk(snapshot.digest, i, rows))
  assert.throws(() => target.publish(snapshot.digest, view => validateEventSnapshot(view, opts)),
    /MISMATCHED_REPLY|MISSING_REPLY/)
  assert.deepEqual(target.head(), previous)
  assert.equal(target.publication(snapshot.digest), undefined)
})

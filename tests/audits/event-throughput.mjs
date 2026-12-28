// Run by itself with Node 24. Saturate one temporary disk database with the T59
// event shape. This is a phase profiler, separate from the scheduled soak and its verdict.
import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, rmdirSync, statfsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EventBus } from '../../src/kernel/events/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { Metrics, now, TimedStore } from '../../scripts/bench/metrics.ts'

const spaceId = 'kernel-soak'
const scopeId = 'work'
const source = 'producer'
const type = 'probe'
const subscribers = ['one', 'two', 'three']
const capacity = 64
const input = id => ({ id, source, type, scopeId, data: id.padEnd(1024, '.') })
const round = value => Math.round(value * 1000) / 1000

function authorize(gate) {
  if (gate.spaceId !== spaceId || gate.scopeId !== scopeId) return false
  if (gate.type !== undefined && gate.type !== type) return false
  if (gate.source !== undefined && gate.source !== source) return false
  if (gate.subscriptionId !== undefined && (!subscribers.includes(gate.subscriptionId) ||
    gate.endpoint !== gate.subscriptionId || gate.grantRev !== 1 || gate.role !== 'recipient')) return false
  return ['open', 'subscribe', 'publish', 'receive', 'consume', 'write', 'inspect'].includes(gate.action)
}

// Only the standalone process installs the timer, just around the measured loop.
// COMMIT includes any work SQLite does there, including automatic checkpoints.
// It is neither a count nor a direct timing of physical device flushes.
async function profile(store, count, run) {
  const samples = new Metrics()
  const totals = new Map()
  function record(key, ms) {
    samples.sample(key, ms)
    totals.set(key, (totals.get(key) ?? 0) + ms)
  }
  store.metrics = new Metrics()
  const exec = DatabaseSync.prototype.exec
  const usage = process.cpuUsage()
  const start = now()
  try {
    DatabaseSync.prototype.exec = function (sql) {
      const before = now()
      const value = exec.call(this, sql)
      const elapsed = now() - before
      if (sql === 'COMMIT') {
        record(store.phase + 'Commit', elapsed)
        if (store.phase !== 'read') record('writeCommit', elapsed)
      } else record(sql.split(' ')[0], elapsed)
      return value
    }
    await run()
  } finally {
    DatabaseSync.prototype.exec = exec
  }
  const elapsedMs = now() - start
  const cpu = process.cpuUsage(usage)
  const { counts } = store.metrics.report()
  const { latencyMs } = samples.report()
  // This workload gives each pump three independent synchronous proposals.
  // Direct commits take one transaction each. Grouped commits use one savepoint
  // per proposal and may split when the lock budget expires.
  const direct = counts.directCommitCalls ?? 0
  const consumes = latencyMs.consumeCommit?.n
  if (direct) {
    assert.equal(direct, 3 * count)
    assert.equal(consumes, direct)
  } else {
    assert.ok(consumes >= count && consumes <= 3 * count, 'unexpected consumption transaction count')
  }
  const savepoints = (direct ? 9 : 12) * count
  const transactions = 5 * count + consumes // publication, handover, three reads, then consumption
  const writes = 2 * count + consumes
  assert.equal(counts.sqliteTransactions, transactions)
  assert.equal(counts.sqliteWriteTransactions, writes)
  // The event sequence row is written once per outer consumption transaction.
  assert.equal(counts.sqliteLogicalWrites, 63 * count + consumes)
  assert.equal(counts.sqliteRollbacks ?? 0, 0)
  assert.equal(latencyMs.ROLLBACK?.n ?? 0, 0)
  for (const [key, n] of Object.entries({
    publishCommit: count, handoverCommit: count, readCommit: 3 * count, writeCommit: writes,
    BEGIN: transactions, SAVEPOINT: savepoints, RELEASE: savepoints,
  })) assert.equal(latencyMs[key]?.n, n, key)
  return {
    count, elapsedMs: round(elapsedMs), eventsPerSecond: round(count * 1000 / elapsedMs),
    msPerEvent: round(elapsedMs / count), cpuMsPerEvent: round((cpu.user + cpu.system) / 1000 / count),
    writeCommitPercent: round(totals.get('writeCommit') * 100 / elapsedMs),
    msPerEventByCall: Object.fromEntries([...totals].map(([key, ms]) => [key, round(ms / count)])),
    counts, latencyMs,
  }
}

async function run(path, count) {
  const options = {
    spaceId, authorize, canWrite: () => true, maxPending: capacity * subscribers.length + 1,
    validateEvent: event => event.schemaMajor === 1 && event.data === input(event.id).data,
  }
  const seen = new Map(subscribers.map(sub => [sub, 0]))
  const handlers = Object.fromEntries(subscribers.map(sub => [sub, ({ event, receipt }) => {
    assert.equal(receipt.subscriptionId, sub)
    assert.equal(event.id, 'steady-' + seen.get(sub))
    assert.equal(event.data, input(event.id).data)
    seen.set(sub, seen.get(sub) + 1)
    const id = event.id + '/' + sub
    return { writes: [{ id, expectedVersion: 0, value: id }], checkpoint: id }
  }]))
  let db = new SqliteStore(path)
  try {
    const initial = db.verify()
    assert.ok(initial.durability === 'disk' && initial.journal === 'wal' &&
      initial.synchronous === 2 && initial.foreignKeys)
    const timed = new TimedStore(db, new Metrics())
    class MeasuredBus extends EventBus {
      read(id) {
        timed.phase = 'read'
        // Grouped consumption runs after the reads without calling public commit().
        try { return super.read(id) } finally { timed.phase = 'consume' }
      }
      commit(item, changes) {
        timed.metrics.add('directCommitCalls')
        return super.commit(item, changes)
      }
    }
    const bus = new MeasuredBus(timed, options)
    bus.start()
    bus.openScope(scopeId)
    for (const id of subscribers) bus.subscribe({ id, scopeId, endpoint: id, type })
    let offered = 0
    function publish() {
      timed.phase = 'publish'
      const pub = bus.publish(input('steady-' + offered++), { requireTarget: true })
      assert.equal(pub.status, 'ACCEPTED')
      assert.deepEqual(pub.targets, subscribers)
      assert.deepEqual(pub.omitted, [])
    }
    async function pump() {
      timed.phase = 'handover'
      const batch = await bus.drain(handlers, { limit: subscribers.length, concurrency: subscribers.length })
      assert.deepEqual(batch, { accepted: subscribers.length, consumed: subscribers.length, failed: [] })
    }
    // Retain the same bounded backlog throughout the measurement. Check every
    // warm-up and tail event too, after closing and reopening the file.
    for (let i = 1; i < capacity; i++) publish()
    const report = await profile(timed, count, async () => {
      for (let i = 0; i < count; i++) {
        publish()
        await pump()
      }
    })
    for (let i = 1; i < capacity; i++) await pump()
    for (const n of seen.values()) assert.equal(n, offered)
    bus.stop()
    db.close()
    db = new SqliteStore(path)
    const checked = db.verify()
    assert.equal(checked.transactionDomainId, initial.transactionDomainId)
    const audit = new EventBus(db, options)
    audit.start()
    const measuredCommits = new Set()
    for (let n = 0; n < offered; n++) {
      const id = 'steady-' + n
      const key = audit.eventKey(source, id)
      const rows = audit.deliveries(key)
      assert.deepEqual(rows.map(row => row.subscriptionId), subscribers)
      for (const row of rows) {
        assert.ok(row.state === 'ACKED' && row.released && !row.lease && row.eventKey === key)
        const receipt = audit.inboxReceipt(row.id)
        assert.ok(receipt.status === 'CONSUMED' && receipt.id === row.receiptId &&
          receipt.deliveryId === row.id && receipt.eventKey === key && receipt.subscriptionId === row.subscriptionId)
        const effect = id + '/' + row.subscriptionId
        const consumed = audit.consumption(row.id)
        assert.equal(consumed.receiptId, receipt.id)
        assert.equal(consumed.checkpoint, effect)
        // Each subscriber consumes in order, so the first count events were
        // drained under the timer even though publication started earlier.
        assert.ok(Number.isSafeInteger(consumed.commitSeq) && consumed.commitSeq > 0)
        if (n < count) measuredCommits.add(consumed.commitSeq)
        assert.deepEqual(audit.state(scopeId, effect), { version: 1, value: effect })
      }
    }
    assert.equal(measuredCommits.size, report.latencyMs.consumeCommit.n, 'durable consumption sequences')
    assert.equal(audit.claim({ ready: subscribers }), undefined)
    audit.stop()
    return {
      kind: 'event-throughput-profile', node: process.version, sqlite: process.versions.sqlite,
      volume: parse(path).root, journal: initial.journal, synchronous: initial.synchronous,
      checkedEvents: offered, checkedTargets: offered * subscribers.length, sizeBytes: checked.sizeBytes, ...report,
    }
  } finally { db.close() }
}

if (import.meta.main) {
  const count = Number(process.argv[2] ?? 256)
  assert.ok(process.argv.length <= 3 && Number.isSafeInteger(count) && count >= 1 && count <= 4096)
  const disk = statfsSync(tmpdir())
  assert.ok(disk.bavail * disk.bsize >= 2048 * 1024 ** 2)
  const folder = mkdtempSync(join(tmpdir(), 'event-throughput-'))
  const path = join(folder, 'events.sqlite')
  try {
    console.log(JSON.stringify(await run(path, count), null, 2))
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = path + suffix
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) unlinkSync(file)
    }
    rmdirSync(folder)
  }
}

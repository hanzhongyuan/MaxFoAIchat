import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { cpus, release, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EventBus, EventBusError, type Gate, type Handler } from '../../src/kernel/events/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { Metrics, now, safeCode, TimedStore, until, verify } from './metrics.ts'

const root = resolve(import.meta.dirname, '../..')
const profiles = {
  smoke: { seconds: 2, hz: 5 },
  light: { seconds: 1800, hz: 2 },
  events: { seconds: 600, hz: 50 },
}
type Profile = keyof typeof profiles
const MiB = 1024 ** 2
const limits = { maxFileBytes: 1024 * MiB, minFreeBytes: 2048 * MiB }
const subscribers = ['one', 'two', 'three']
const source = 'producer'
const scopeId = 'work'
const spaceId = 'kernel-soak'
const type = 'probe'
const capacity = 64
const attempts = capacity + 16
const files = ['events.sqlite', 'events.sqlite-wal', 'events.sqlite-shm', 'events.sqlite-journal']
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')

function environment() {
  const cpu = cpus()
  const inputs = ['package-lock.json', 'scripts/bench/kernel-soak.ts', 'scripts/bench/metrics.ts',
    'src/kernel/store/index.ts', ...['index', 'registry', 'router', 'dispatch', 'internal'].map(
      name => 'src/kernel/events/' + name + '.ts')]
  return {
    platform: process.platform, osRelease: release(), arch: process.arch, node: process.version,
    sqlite: process.versions.sqlite, cpu: cpu[0]?.model, logicalCpus: cpu.length, ramBytes: totalmem(),
    sha256: Object.fromEntries(inputs.map(file => [file, sha(readFileSync(join(root, file)))])),
  }
}

function outputDirectory(profile: Profile) {
  const base = resolve(root, 'artifacts')
  const dir = join(base, 'bench')
  for (const path of [base, dir]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path)
    verify(lstatSync(path).isDirectory(), 'REPORT_DIR')
  }
  return mkdtempSync(join(dir, 'kernel-' + profile + '-'))
}

function monitor(dir: string) {
  const stats = { samples: 0, peakBytes: 0, peakWalBytes: 0, minFreeBytes: Infinity, peakRssBytes: 0 }
  function check() {
    const fs = statfsSync(dir)
    const sizes = files.map(name => lstatSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0)
    stats.samples++
    stats.peakBytes = Math.max(stats.peakBytes, sizes.reduce((a, b) => a + b, 0))
    stats.peakWalBytes = Math.max(stats.peakWalBytes, sizes[1])
    stats.minFreeBytes = Math.min(stats.minFreeBytes, fs.bsize * fs.bavail)
    stats.peakRssBytes = Math.max(stats.peakRssBytes, process.memoryUsage.rss())
    verify(stats.minFreeBytes >= limits.minFreeBytes && stats.peakBytes <= limits.maxFileBytes, 'DISK_LIMIT')
  }
  return { stats, check }
}

function input(id: string) {
  return { id, source, type, scopeId, data: id.padEnd(1024, '.') }
}

function authorize(gate: Gate) {
  if (gate.spaceId !== spaceId || gate.scopeId !== scopeId) return false
  if (gate.type !== undefined && gate.type !== type) return false
  if (gate.source !== undefined && gate.source !== source) return false
  if (gate.subscriptionId !== undefined && (!subscribers.includes(gate.subscriptionId) ||
    gate.endpoint !== gate.subscriptionId || gate.grantRev !== 1 || gate.role !== 'recipient')) return false
  return ['open', 'subscribe', 'publish', 'receive', 'consume', 'write', 'inspect'].includes(gate.action)
}

function expectCode(code: string, run: () => unknown) {
  try { run() }
  catch (error) {
    if (error instanceof EventBusError && error.code === code) return
    throw error
  }
  throw new Error('BENCH_EXPECTED_' + code)
}

// Independent read-only census after the final close. The store uses JSON string keys.
function inventory(path: string, eventCount: number) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db.prepare('SELECT bucket, count(*) AS n FROM kv GROUP BY bucket').all()
    const counts: Record<string, number> = {}
    for (const row of rows) {
      const name = JSON.parse(String(row.bucket)).split('.').pop()
      counts[name] = (counts[name] ?? 0) + Number(row.n)
    }
    verify(counts.event === eventCount && !counts.ready && !counts.active, 'INVENTORY_EVENTS')
    for (const name of ['delivery', 'inbox', 'consumed', 'state']) {
      verify(counts[name] === eventCount * subscribers.length, 'INVENTORY_' + name.toUpperCase())
    }
    const queues = db.prepare(`SELECT value FROM kv WHERE json_extract(bucket, '$') LIKE '%.queue'
      OR (json_extract(bucket, '$') LIKE '%.meta' AND json_extract(id, '$') = 'usage')`).all()
    verify(queues.length === subscribers.length + 1 && queues.every(row => {
      const value = JSON.parse(String(row.value))
      return value.pending === 0 && value.bytes === 0
    }), 'QUEUE_ACCOUNTING')
    return counts
  } finally { db.close() }
}

async function measure(profile: Profile, dir: string, check: () => void) {
  const path = join(dir, files[0])
  const { seconds, hz } = profiles[profile]
  const n = seconds * hz
  const metrics = new Metrics()
  const phase = new Metrics()
  const pending = new Map<string, { started: number, due: number, left: number }>()
  let peakPending = 0
  let open = true
  let db = new SqliteStore(path)
  function start() {
    const bus = new EventBus(new TimedStore(db, metrics), {
      spaceId, canWrite: () => open, authorize,
      validateEvent: event => event.schemaMajor === 1 && event.data === input(event.id).data,
      // Reject after allocating the first of three recipients to exercise atomic rollback.
      maxPending: capacity * subscribers.length + 1,
    })
    bus.start()
    return bus
  }
  let bus: EventBus
  try {
    const inspected = db.verify()
    verify(inspected.durability === 'disk' && inspected.journal === 'wal' &&
      inspected.synchronous === 2 && inspected.foreignKeys, 'DURABILITY')
    bus = start()
    bus.openScope(scopeId)
    for (const id of subscribers) bus.subscribe({ id, scopeId, endpoint: id, type })
    expectCode('FORBIDDEN', () => bus.publish({ ...input('probe'), source: 'unauthorized' }))
    expectCode('EVENT_CONTRACT_MISMATCH', () => bus.publish({ ...input('probe'), data: '' }))
    open = false
    expectCode('STALE_WRITER', () => bus.publish(input('probe')))
    open = true
    function reopen() {
      bus.stop()
      db.close()
      db = new SqliteStore(path)
      verify(db.inspect().transactionDomainId === inspected.transactionDomainId, 'DATABASE_CHANGED')
      bus = start()
    }

    let queued = 0
    function publish(id: string, due: number, prefix: string) {
      const started = now()
      const pub = bus.publish(input(id), { requireTarget: true })
      phase.sample(prefix + 'Publish', now() - started)
      verify(pub.status === 'ACCEPTED' && pub.targets.length === subscribers.length &&
        subscribers.every(target => pub.targets.includes(target)) && !pub.omitted.length, 'PUBLISH')
      pending.set(id, { started, due, left: subscribers.length })
      queued += subscribers.length
      peakPending = Math.max(peakPending, queued)
    }
    async function pump(prefix: string) {
      const touched: string[] = []
      const handlers: Record<string, Handler> = Object.fromEntries(subscribers.map(sub =>
        [sub, (({ event, receipt }) => {
          verify(receipt.subscriptionId === sub && event.data === input(event.id).data, 'PAYLOAD')
          const id = event.id + '/' + sub
          touched.push(event.id)
          return { writes: [{ id, expectedVersion: 0, value: id }], checkpoint: id }
        }) satisfies Handler]))
      const batch = await bus.drain(handlers, { limit: subscribers.length, concurrency: subscribers.length })
      verify(!batch.failed.length && batch.consumed > 0 && batch.consumed === touched.length, 'DRAIN_FAILED')
      const completed = now()
      for (const id of touched) {
        const item = pending.get(id)
        verify(item && item.left > 0, 'UNEXPECTED_DELIVERY')
        queued--
        if (--item.left === 0) {
          phase.sample(prefix + 'ToAllCommitted', completed - item.started)
          phase.sample(prefix + 'ScheduledToAllCommitted', completed - item.due)
          pending.delete(id)
        }
      }
    }

    check()
    const cpu = process.cpuUsage()
    const begin = now()
    let offered = 0
    let lastOfferAt = begin
    let lastCheck = begin
    let nextLog = 60_000
    while (offered < n || queued) {
      const due = begin + offered * 1000 / hz
      // Bound the producer even if the storage device falls behind. Keep the original deadlines.
      if (offered < n && pending.size < capacity && now() >= due) {
        phase.sample('scheduleLag', now() - due)
        publish('steady-' + offered++, due, 'steady')
        lastOfferAt = now()
      } else if (queued) await pump('steady')
      else await until(due)
      if (now() - lastCheck >= 2000) {
        check()
        lastCheck = now()
        if (lastCheck - begin >= nextLog) {
          console.log(JSON.stringify({ elapsedMs: Math.round(lastCheck - begin), offered, queued }))
          nextLog += 60_000
        }
      }
    }
    const finished = now()
    await until(begin + seconds * 1000)
    const elapsedMs = now() - begin
    const steady = {
      seconds, hz, offered, elapsedMs, cpuUs: process.cpuUsage(cpu), peakQueuedTargets: peakPending,
      finalAcceptedMs: lastOfferAt - begin, afterLastAcceptanceMs: finished - lastOfferAt,
      pastScheduleMs: Math.max(0, finished - begin - seconds * 1000),
      actualHz: n * 1000 / elapsedMs, queued,
    }
    check()
    peakPending = 0
    const burst = now()
    for (let i = 0; i < attempts; i++) {
      const id = 'burst-' + i
      if (i < capacity) publish(id, burst, 'burst')
      else expectCode('QUEUE_FULL', () => bus.publish(input(id), { requireTarget: true }))
    }
    const sent = now()
    const stale = bus.claim({ ready: subscribers })
    verify(stale, 'NO_RECOVERY_LEASE')
    const lostAck = bus.accept(stale)
    const restart = now()
    reopen()
    const restartMs = now() - restart
    verify(!bus.ack(stale, lostAck.id) && bus.inboxReceipt(stale.deliveryId)?.id === lostAck.id, 'STALE_ACK')
    for (let i = 0; i < capacity; i++) {
      const key = bus.eventKey(source, 'burst-' + i)
      const before = bus.publication(key)
      const replay = bus.publish(input('burst-' + i), { requireTarget: true })
      verify(replay.key === key && replay.commitSeq === before.commitSeq, 'REPLAY')
    }
    while (queued) await pump('burst')
    const overload = {
      attempted: attempts, accepted: capacity, rejectedQueueFull: attempts - capacity, replayed: capacity,
      peakQueuedTargets: peakPending, publishMs: sent - burst, restartMs, drainIncludingRestartMs: now() - sent,
      lostAckRecovered: true, staleAckRejected: true, queued,
    }
    check()
    const auditStart = now()
    reopen()
    db.verify()
    let checkedTargets = 0
    for (let i = 0; i < n + attempts; i++) {
      const id = i < n ? 'steady-' + i : 'burst-' + (i - n)
      const key = bus.eventKey(source, id)
      if (i >= n + capacity) {
        expectCode('EVENT_NOT_FOUND', () => bus.publication(key))
        for (const sub of subscribers) verify(!bus.state(scopeId, id + '/' + sub), 'REJECTED_EFFECT')
        continue
      }
      const deliveries = bus.deliveries(key)
      verify(deliveries.length === subscribers.length, 'TARGET_COUNT')
      for (const sub of subscribers) {
        const d = deliveries.find(item => item.subscriptionId === sub)
        verify(d?.state === 'ACKED' && d.eventKey === key && d.released && !d.lease, 'ACK_MISSING')
        const receipt = bus.inboxReceipt(d.id)
        verify(receipt?.status === 'CONSUMED' && receipt.id === d.receiptId && receipt.deliveryId === d.id &&
          receipt.subscriptionId === sub && receipt.eventKey === key, 'INBOX_MISSING')
        const effect = id + '/' + sub
        const consumed = bus.consumption(d.id)
        verify(consumed?.receiptId === receipt.id && consumed.checkpoint === effect, 'CONSUMPTION_MISSING')
        const value = bus.state(scopeId, effect)
        verify(value?.version === 1 && value.value === effect, 'EFFECT_MISMATCH')
        checkedTargets++
      }
      if (i % 512 === 0) check()
    }
    verify(!bus.claim({ ready: subscribers }) && !pending.size, 'BACKLOG')
    const sizeBytes = db.inspect().sizeBytes
    bus.stop()
    db.close()
    const census = inventory(path, n + capacity)
    check()
    const verification = {
      checkedEvents: n + capacity, checkedTargets, absentRejected: attempts - capacity,
      emptyQueues: true, integrity: true, census, ms: now() - auditStart,
    }
    const { counts, latencyMs } = metrics.report()
    return {
      steady, overload, verification, sizeBytes, sqlite: counts,
      latencyMs: { ...phase.report().latencyMs, ...latencyMs },
      controls: { wal: true, synchronous: 'FULL', authorizationDenied: true, invalidBodyDenied: true,
        staleWriterDenied: true, subscribers, payloadBytes: 1024, capacity },
    }
  } finally { db.close() }
}

export async function runKernelSoak(profile: Profile) {
  verify(Object.hasOwn(profiles, profile), 'PROFILE')
  const dir = outputDirectory(profile)
  const disk = monitor(dir)
  const base = { kind: 'kernel-soak', profile, started: new Date().toISOString(), environment: environment(), limits }
  const report = join(dir, 'report.json')
  console.log(JSON.stringify({ report, profile, ...profiles[profile] }))
  try {
    disk.check()
    const result = await measure(profile, dir, disk.check)
    const ok = result.steady.pastScheduleMs <= 180_000 && result.steady.afterLastAcceptanceMs <= 180_000
    const data = { ...base, ok, finished: new Date().toISOString(), resources: disk.stats, ...result }
    writeFileSync(report, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
    return data
  } catch (error) {
    const failure = error instanceof EventBusError ? error.code : safeCode(error)
    writeFileSync(join(dir, 'failure.json'), JSON.stringify({ ...base, ok: false, failure, resources: disk.stats },
      null, 2) + '\n', { flag: 'wx' })
    throw error
  } finally {
    // Only our own generated database files, never an input directory or a user path.
    for (const name of files) {
      const path = join(dir, name)
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path)
    }
  }
}

if (import.meta.main) {
  const mode = process.argv[2]
  verify(process.argv.length === 3 && mode.startsWith('--'), 'USAGE_SMOKE_LIGHT_EVENTS')
  const result = await runKernelSoak(mode.slice(2) as Profile)
  console.log(JSON.stringify({ ok: result.ok, steady: result.steady, overload: result.overload,
    verification: result.verification, resources: result.resources }))
  if (!result.ok) process.exitCode = 1
}

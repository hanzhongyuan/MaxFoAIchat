import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { cpus, release, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'
import { EventBus, EventBusError, type BusOptions, type Delivery } from '../../src/kernel/events/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { Metrics, now, verify } from './metrics.ts'

const base = resolve(import.meta.dirname, '../../artifacts/bench')
const modes = ['offline', 'contract', 'full', 'takeover'] as const
type Mode = typeof modes[number]
const scopeId = 'recovery'
const source = 'author'
const binding = { id: 'original', endpoint: 'reader', scopeId, type: 'sync', maxPending: 10_000, maxBytes: 32 * 1024 ** 2 }
const options: BusOptions = {
  spaceId: 't59', canWrite: () => true,
  authorize: g => g.scopeId === scopeId && g.spaceId === 't59' && (!g.source || g.source === source) &&
    (!g.type || g.type === binding.type) && (!g.endpoint || g.endpoint === binding.endpoint) &&
    ['open', 'subscribe', 'publish', 'receive', 'consume', 'inspect', 'write'].includes(g.action),
  validateEvent: event => event.schemaMajor === 1 && event.data === event.id.padEnd(1024, 'x'),
}
const stem = 'backlog.sqlite'
const suffixes = ['', '-wal', '-shm', '-journal']
const eventId = (i: number) => 'pending-' + i

function denied(code: string, fn: () => unknown) {
  try { fn() } catch (error) {
    if (error instanceof EventBusError && error.code === code) return
    throw error
  }
  throw new Error('BENCH_EXPECTED_' + code)
}

class ObservedStore extends SqliteStore {
  injectFull = false
  rows = 0
  pages = 0
  largest = 0
  override page<T>(bucket: string, count: number, after?: string, range?: [string, string], maxBytes?: number) {
    const rows = super.page<T>(bucket, count, after, range, maxBytes)
    if (bucket.endsWith('.active') && !range) {
      this.pages++
      this.rows += rows.length
      this.largest = Math.max(this.largest, rows.length)
    }
    return rows
  }
  override set<T>(bucket: string, id: string, value: T) {
    super.set(bucket, id, value)
    // Force a real transaction rollback at lease repair without filling the host volume.
    if (this.injectFull && bucket.endsWith('.delivery')) {
      throw Object.assign(new Error('simulated SQLITE_FULL'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })
    }
  }
}

function inspectPending(bus: EventBus, n: number) {
  let totalAttempts = 0
  for (let i = 0; i < n; i++) {
    const key = bus.eventKey(source, eventId(i))
    const deliveries = bus.deliveries(key)
    const d = deliveries[0]
    verify(deliveries.length === 1 && d.eventKey === key && d.subscriptionId === binding.id &&
      d.state === 'PENDING' && !d.lease && !d.released && !bus.inboxReceipt(d.id), 'PREMATURE_DELIVERY')
    totalAttempts += d.attempt
  }
  return totalAttempts
}

async function child(mode: Mode, count: number) {
  const dir = process.cwd()
  verify(modes.includes(mode) && [96, 10_000].includes(count) && dirname(dir) === base &&
    /^kernel-recovery-[a-zA-Z0-9]{6}$/.test(basename(dir)) && lstatSync(dir).isDirectory() &&
    lstatSync(stem).isFile(), 'CHILD_INPUT')
  const db = new ObservedStore(stem)
  try {
    let booting = true
    let earlyReceives = 0
    const bus = new EventBus(db, { ...options, authorize(gate) {
      if (gate.action === 'receive' && booting) { earlyReceives++; return false }
      return options.authorize(gate)
    } })
    denied('NOT_READY', () => bus.claim({ ready: [binding.id] }))
    let rollbackMs: number | undefined
    if (mode === 'full') {
      db.injectFull = true
      const t = now()
      try {
        bus.start()
        throw new Error('BENCH_FAULT_NOT_INJECTED')
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 13) throw error
      }
      rollbackMs = now() - t
      denied('NOT_READY', () => bus.claim({ ready: [binding.id] }))
      db.injectFull = false
      db.rows = db.pages = db.largest = 0
    }
    const started = Date.now()
    const t = now()
    const nextTick = tick().then(() => now() - t)
    bus.start()
    const restoreMs = now() - t
    const finished = Date.now()
    const nextTickMs = await nextTick
    verify(!earlyReceives && db.rows === count && db.largest <= 24, 'RESTORE_BATCH')
    booting = false
    if (mode === 'contract') {
      denied('SUBSCRIPTION_CONFLICT', () => bus.subscribe({ ...binding, schemaMajor: 2 }))
      bus.subscribe({ ...binding, id: 'v2', schemaMajor: 2 })
      verify(!bus.claim({ ready: ['v2'] }), 'CONTRACT_MISMATCH')
    }
    verify(!bus.claim({ ready: [] }), 'OFFLINE_DELIVERY')
    const attempts = inspectPending(bus, count)
    verify(attempts === (mode === 'full' ? 1 : mode === 'takeover' ? 2 : 0), 'UNEXPECTED_ATTEMPT')
    bus.stop()
    return {
      mode, started, finished, restoreMs, nextTickMs, rollbackMs, rows: db.rows, pages: db.pages,
      largestPage: db.largest, pending: count, attempts, earlyReceives,
    }
  } finally { db.close() }
}

// Probe via another connection while a separate Node process executes synchronous start().
async function probe(dir: string, mode: Mode, count: number, key: string) {
  const reader = new DatabaseSync(join(dir, stem), { readOnly: true, timeout: 1000 })
  const samples: { at: number, end: number, ms: number, ok: boolean }[] = []
  try {
    const bucket = reader.prepare("SELECT bucket FROM kv WHERE json_extract(bucket,'$') LIKE '%.event' LIMIT 1").get()!.bucket
    const query = reader.prepare("SELECT json_extract(value, '$.publication.status') AS status FROM kv WHERE bucket=? AND id=?")
    const timer = setInterval(() => {
      const at = Date.now()
      const t = now()
      let ok = false
      try { ok = query.get(bucket, JSON.stringify(key))?.status === 'ACCEPTED' }
      catch { /* Count a read error even when the writer subsequently recovers. */ }
      samples.push({ at, end: Date.now(), ms: now() - t, ok })
    }, 5)
    let output = ''
    let errors = ''
    try {
      const worker = spawn(process.execPath, [import.meta.filename, '--worker', mode, String(count)], {
        cwd: dir, windowsHide: true, shell: false, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'],
      })
      worker.stdout.on('data', b => { output += b })
      worker.stderr.on('data', b => { errors += b })
      await new Promise<void>((resolve, reject) => {
        worker.once('error', reject)
        worker.once('close', code => code === 0 ? resolve() : reject(new Error(errors || 'Recovery child failed')))
      })
    } finally { clearInterval(timer) }
    const result: Awaited<ReturnType<typeof child>> = JSON.parse(output)
    const inside = samples.filter(sample => sample.at >= result.started && sample.end <= result.finished)
    const metrics = new Metrics()
    for (const sample of inside) metrics.sample('read', sample.ms)
    verify(samples.every(sample => sample.ok), 'READER_UNAVAILABLE')
    return { ...result, independentReads: inside.length, independentReadMs: metrics.report().latencyMs.read ?? null }
  } finally { reader.close() }
}

async function run(count: number) {
  for (const path of [dirname(base), base]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path)
    verify(lstatSync(path).isDirectory(), 'REPORT_DIR')
  }
  const dir = mkdtempSync(join(base, 'kernel-recovery-'))
  const path = join(dir, stem)
  const report = join(dir, 'report.json')
  const started = new Date().toISOString()
  const resources = { peakBytes: 0, minFreeBytes: Infinity }
  const check = () => {
    const fs = statfsSync(dir)
    const bytes = suffixes.reduce((n, s) => n + (lstatSync(path + s, { throwIfNoEntry: false })?.size ?? 0), 0)
    resources.peakBytes = Math.max(resources.peakBytes, bytes)
    resources.minFreeBytes = Math.min(resources.minFreeBytes, fs.bavail * fs.bsize)
    verify(resources.peakBytes < 512 * 1024 ** 2 && resources.minFreeBytes > 2 * 1024 ** 3, 'DISK_LIMIT')
  }
  const sources = ['package-lock.json', 'scripts/bench/kernel-recovery.ts', 'src/kernel/store/index.ts',
    ...['index', 'registry', 'internal', 'dispatch', 'router'].map(n => 'src/kernel/events/' + n + '.ts')]
  const environment = {
    platform: process.platform, osRelease: release(), arch: process.arch, node: process.version,
    sqlite: process.versions.sqlite, logicalCpus: cpus().length, cpu: cpus()[0]?.model, ramBytes: totalmem(),
    sha256: Object.fromEntries(sources.map(name => [name, createHash('sha256').update(
      readFileSync(resolve(base, '../..', name))).digest('hex')])),
  }
  console.log(JSON.stringify({ report, started, count }))
  check()
  const db = new SqliteStore(path)
  try {
    const info = db.verify()
    verify(info.journal === 'wal' && info.synchronous === 2, 'DURABILITY')
    const seed = new EventBus(db, options)
    seed.start()
    seed.openScope(scopeId)
    seed.subscribe(binding)
    const key = seed.eventKey(source, eventId(0))
    for (let i = 0; i < count; i += 24) {
      db.transaction(() => {
        for (let j = i; j < Math.min(i + 24, count); j++) {
          const id = eventId(j)
          const pub = seed.publish({ scopeId, source, type: binding.type, id, data: id.padEnd(1024, 'x') },
            { requireTarget: true })
          verify(pub.targets.length === 1 && pub.status === 'ACCEPTED', 'SEED_EVENT')
        }
      })
      if (i % 240 === 0) check()
    }
    seed.stop()
    db.flush()
    const results = []
    for (const mode of modes) {
      const previous = new EventBus(db, options)
      previous.start()
      const lease = mode === 'takeover' || mode === 'full' ? previous.claim({ ready: [binding.id] }) : undefined
      if (mode === 'takeover' || mode === 'full') verify(lease, 'NO_OLD_CLAIM')
      const result = await probe(dir, mode, count, key)
      denied('STALE_HOST', () => previous.claim({ ready: [binding.id] }))
      if (lease) denied('STALE_HOST', () => previous.accept(lease))
      previous.stop()
      check()
      results.push({ ...result, previousWriterFenced: true })
      console.log(JSON.stringify(result))
    }
    const bus = new EventBus(db, options)
    bus.start()
    let completed = 0
    const t = now()
    while (completed < count) {
      const batch = await bus.drain({
        [binding.id]: ({ event }) => ({
          writes: [{ id: event.id, expectedVersion: 0, value: event.id }], checkpoint: event.id,
        }),
      }, { limit: 96 })
      verify(batch.consumed && !batch.failed.length, 'FINAL_DRAIN')
      completed += batch.consumed
      check()
    }
    const drainMs = now() - t
    bus.stop()
    const final = new EventBus(db, options)
    final.start()
    for (let i = 0; i < count; i++) {
      const id = eventId(i)
      const [delivery]: Delivery[] = final.deliveries(final.eventKey(source, id))
      const state = final.state(scopeId, id)
      verify(delivery.state === 'ACKED' && delivery.released && delivery.subscriptionId === binding.id &&
        final.inboxReceipt(delivery.id)?.status === 'CONSUMED' && final.consumption(delivery.id)?.checkpoint === id &&
        state?.version === 1 && state.value === id, 'FINAL_RECONCILIATION')
    }
    verify(!final.claim({ ready: [binding.id] }) && completed === count, 'BACKLOG')
    final.stop()
    db.verify()
    check()
    const data = { kind: 'kernel-recovery', started, finished: new Date().toISOString(), environment, count,
      results, resources, drainMs, completed, ok: true }
    writeFileSync(report, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
    console.log(JSON.stringify({ ok: true, completed, drainMs, resources }))
  } finally {
    db.close()
    for (const suffix of suffixes) {
      if (lstatSync(path + suffix, { throwIfNoEntry: false })?.isFile()) unlinkSync(path + suffix)
    }
  }
}

if (import.meta.main) {
  const [mode, scenario, count] = process.argv.slice(2)
  if (mode === '--worker') console.log(JSON.stringify(await child(scenario as Mode, Number(count))))
  else {
    verify(process.argv.length === 3 && ['--smoke', '--full'].includes(mode), 'USAGE_SMOKE_FULL')
    await run(mode === '--smoke' ? 96 : 10_000)
  }
}

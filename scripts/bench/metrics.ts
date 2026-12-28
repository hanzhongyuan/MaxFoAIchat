import { createHistogram, type RecordableHistogram } from 'node:perf_hooks'
import { setTimeout as wait } from 'node:timers/promises'
import type { SqliteStore, Store } from '../../src/kernel/store/index.ts'

export const now = () => performance.now()

export function verify(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('BENCH_' + reason)
}

export function safeCode(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  const system = (error as NodeJS.ErrnoException | undefined)?.code
  if (system && ['EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ENOSPC', 'ABORT_ERR', 'ERR_SQLITE_ERROR'].includes(system)) {
    return system
  }
  return /^(AUTH|CHAT|CLOUD|CONTROL|FILES?|SYNC|BENCH)_[A-Z0-9_]{1,90}$/.test(code) ? code : 'UNEXPECTED'
}

// 30 min of scheduled work plus 30 min for draining. Later events share one overflow row.
const windowMs = 10_000
const windowLimit = 360
type PeakKey = 'clientQueue' | 'domainQueue' | 'scheduleLag' | 'receipt' | 'controlReceipt'
type Window = Partial<Record<PeakKey, { maxMs: number, atMs: number }>> & {
  startMs: number
  overflow?: true
  maxPending: number
  maxPendingAtMs?: number
  failures: number
  firstFailureAtMs?: number
  transportErrors: number
}

// Only these fixture method names are safe to include in transport diagnostics.
const transportActions = new Set([
  'auth.register', 'auth.login', 'auth.trustDevice', 'auth.me',
  'chat.private', 'chat.create', 'chat.request', 'chat.respond', 'chat.archiveHistory',
  'chat.messages', 'chat.state', 'chat.send', 'chat.receipt', 'chat.received',
  'files.begin', 'files.status', 'files.put', 'files.complete', 'files.get',
  'control.acquire', 'control.pause', 'control.check', 'control.acceptPause', 'control.ackPause',
  'control.resume', 'control.revokeLease', 'control.renew', 'control.append', 'control.tombstone',
  'control.sync', 'control.commit', 'control.status', 'control.stage', 'control.chunk',
])

/** Bounded histograms, in microseconds. Sample count grows without retaining payloads. */
export class Metrics {
  readonly #histograms = new Map<string, RecordableHistogram>()
  readonly counts: Record<string, number> = {}
  readonly failures: Record<string, number> = {}
  readonly rejected: Record<string, number> = {}
  #inflight = 0
  #peak = 0
  #pending = 0
  #maxPending = 0
  #slots: (() => void)[] = []
  readonly #limit: number
  readonly #traffic = new Map<number, [number, number]>()
  readonly #windows: Window[] = []
  readonly #transportSamples: { atMs: number, action: string, reused: boolean, idleMs?: number }[] = []
  readonly #started = now()

  constructor(concurrency = 16) {
    this.#limit = concurrency
  }

  // Relative to this phase. Create rows lazily and carry outstanding RPCs across boundaries.
  #window(atMs: number): Window {
    const startMs = Math.min(windowLimit, Math.floor(atMs / windowMs)) * windowMs
    let row = this.#windows.at(-1)
    if (row?.startMs === startMs) return row
    let offset = row && this.#pending ? row.startMs + windowMs : startMs
    do {
      row = { startMs: offset, maxPending: this.#pending, failures: 0, transportErrors: 0 }
      if (this.#pending) row.maxPendingAtMs = offset
      if (offset === windowLimit * windowMs) row.overflow = true
      this.#windows.push(row)
      offset += windowMs
    } while (offset <= startMs)
    return row
  }

  transport(action: string, reused: boolean, idleMs?: number) {
    const atMs = Math.floor(now() - this.#started)
    this.#window(atMs).transportErrors++
    if (this.#transportSamples.length >= 10) return
    this.#transportSamples.push({
      atMs, action: transportActions.has(action) ? action : 'other', reused: reused === true,
      idleMs: idleMs !== undefined && Number.isFinite(idleMs) && idleMs >= 0 ? Math.floor(idleMs) : undefined,
    })
  }

  add(key: string, amount = 1) { this.counts[key] = (this.counts[key] ?? 0) + amount }
  transfer(up: number, down: number) {
    const second = Math.floor((now() - this.#started) / 1000)
    const bin = this.#traffic.get(second) ?? [0, 0]
    bin[0] += up
    bin[1] += down
    this.#traffic.set(second, bin)
    this.add('jsonBytesUp', up)
    this.add('jsonBytesDown', down)
  }
  sample(key: string, ms: number) {
    let h = this.#histograms.get(key)
    if (!h) {
      h = createHistogram({ figures: 3 })
      this.#histograms.set(key, h)
    }
    const us = Math.max(1, Math.round(ms * 1000))
    h.record(us)
    if (key === 'clientQueue' || key === 'domainQueue' || key === 'scheduleLag' ||
        key === 'receipt' || key === 'controlReceipt') {
      const atMs = Math.floor(now() - this.#started)
      const row = this.#window(atMs)
      const peak = row[key]
      if (!peak || us / 1000 > peak.maxMs) row[key] = { maxMs: us / 1000, atMs }
    }
  }
  async time<T>(key: string, run: () => Promise<T>): Promise<T> {
    const start = now()
    try { return await run() }
    finally { this.sample(key, now() - start) }
  }
  fail(phase: string, error: unknown) {
    this.add('failures')
    const key = phase + '/' + safeCode(error)
    this.failures[key] = (this.failures[key] ?? 0) + 1
    const atMs = Math.floor(now() - this.#started)
    const row = this.#window(atMs)
    row.failures++
    row.firstFailureAtMs ??= atMs
  }
  reject(action: string, error: unknown) {
    this.add('rpcErrors')
    const key = action + '/' + safeCode(error)
    this.rejected[key] = (this.rejected[key] ?? 0) + 1
  }
  async rpc<T>(f: () => Promise<T>): Promise<T> {
    const start = now()
    const atMs = Math.floor(start - this.#started)
    const row = this.#window(atMs)
    this.#maxPending = Math.max(this.#maxPending, ++this.#pending)
    if (this.#pending > row.maxPending) {
      row.maxPending = this.#pending
      row.maxPendingAtMs = atMs
    }
    if (this.#inflight >= this.#limit) await new Promise<void>(resume => this.#slots.push(resume))
    else this.#inflight++
    this.#peak = Math.max(this.#peak, this.#inflight)
    this.sample('clientQueue', now() - start)
    this.add('requests')
    try { return await f() }
    finally {
      this.#window(Math.floor(now() - this.#started))
      this.#pending--
      const next = this.#slots.shift()
      if (next) next()
      else this.#inflight--
    }
  }
  report() {
    const latencyMs = Object.fromEntries(Array.from(this.#histograms, ([key, h]) => [key, {
      n: h.count, p50: h.percentile(50) / 1000, p95: h.percentile(95) / 1000,
      p99: h.percentile(99) / 1000, max: h.max / 1000,
    }]))
    const bins = [...this.#traffic.values()]
    return {
      counts: { ...this.counts }, failures: { ...this.failures }, rejected: { ...this.rejected }, latencyMs,
      concurrency: { maxInflight: this.#peak, maxPending: this.#maxPending, pending: this.#pending },
      timeline: {
        windowMs, windows: structuredClone(this.#windows),
        transportErrors: this.#windows.reduce((sum, row) => sum + row.transportErrors, 0),
        transportSamples: structuredClone(this.#transportSamples),
      },
      peakJsonBytesPerSecond: {
        up: Math.max(0, ...bins.map(b => b[0])), down: Math.max(0, ...bins.map(b => b[1])),
      },
    }
  }
}

/** Count committed outer transactions separately from logical writes and fsyncs. */
export class TimedStore implements Store {
  readonly db: SqliteStore
  metrics: Metrics
  #writes = 0
  constructor(db: SqliteStore, metrics: Metrics) { this.db = db; this.metrics = metrics }
  get inTransaction() { return this.db.inTransaction }
  get<T>(b: string, k: string) { return this.db.get<T>(b, k) }
  list<T>(b: string) { return this.db.list<T>(b) }
  entries<T>(b: string) { return this.db.entries<T>(b) }
  page<T>(b: string, n: number, after?: string, range?: [string, string]) {
    return this.db.page<T>(b, n, after, range)
  }
  set<T>(b: string, k: string, v: T) { this.db.set(b, k, v); this.#writes++ }
  delete(b: string, k: string) {
    const removed = this.db.delete(b, k)
    if (removed) this.#writes++
    return removed
  }
  close() { this.db.close() }
  transaction<T>(run: () => T): T {
    if (this.inTransaction) return this.db.transaction(run)
    const start = now()
    this.#writes = 0
    try {
      const value = this.db.transaction(() => {
        this.metrics.sample('sqliteBeginWait', now() - start)
        return run()
      })
      this.metrics.add('sqliteTransactions')
      if (this.#writes) {
        this.metrics.add('sqliteWriteTransactions')
        this.metrics.add('sqliteLogicalWrites', this.#writes)
        this.metrics.sample('sqliteWrite', now() - start)
      }
      return value
    } catch (error) {
      this.metrics.add('sqliteRollbacks')
      throw error
    }
  }
}

/** Wait for workers to settle on error before closing the server or database. */
export async function parallel<T>(count: number, width: number, task: (index: number) => Promise<T>) {
  const values = new Array<T>(count)
  let next = 0
  let stopped = false
  const jobs = Array.from({ length: Math.min(count, width) }, async () => {
    while (!stopped && next < count) {
      const index = next++
      try { values[index] = await task(index) }
      catch (error) { stopped = true; throw error }
    }
  })
  const results = await Promise.allSettled(jobs)
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return values
}

export async function until(t: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const ms = t - now()
  if (ms > 0) await wait(Math.ceil(ms), undefined, { signal })
}

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, cpus, freemem, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { Client, provision } from './client.ts'
import { authority, cursorProbe, stream } from './control.ts'
import { Metrics, now, parallel, safeCode, TimedStore, until, verify } from './metrics.ts'
import { options, workload, type Options, type Plan } from './plan.ts'
import { attachment, body, reconnect, wave } from './traffic.ts'
import { BenchProcess, mergePhase, monitorProcess } from './process.ts'

async function prepare(client: Client, opts: Options, plan: Plan) {
  const { users, groups, everyone } = await provision(client, opts)
  const width = opts.concurrency
  await parallel(users.length, width, i => body(client, users[i], plan.historyBytes, true))
  const control = await authority(client, users[0], everyone.room.id)
  const streams = opts.omit === 'recovery' ? [] :
    await parallel(users.length, width, i => stream(client, users[i]))
  return { users, groups, everyone, control, streams }
}

async function mix(c: Client, opts: Options, plan: Plan, state: Awaited<ReturnType<typeof prepare>>) {
  const { users, groups, everyone, control, streams } = state
  const { concurrency: width, accounts } = opts
  const duration = opts.seconds * 1000
  const { sizes } = plan
  const start = now()
  const m = c.metrics
  // Jobs are generated lazily. Under pressure, keep the original due times and
  // report accumulated lateness. Do not drop scheduled work to improve latency.
  function schedule(name: string, count: number, task: (i: number) => Promise<void>, concurrency = width,
    due = (index: number) => duration * index / count) {
    return parallel(count, concurrency, async index => {
      const deadline = start + due(index)
      await until(deadline, c.signal)
      const lag = Math.max(0, now() - deadline)
      m.sample('scheduleLag', lag)
      m.sample('scheduleLag.' + name, lag)
      try { await m.time(name, () => task(index)) }
      catch (error) { c.signal?.throwIfAborted(); m.fail(name, error) }
    })
  }

  const text = (what: 'tool' | 'model') =>
    schedule(what, accounts * plan[what], async i => {
      const user = users[i % accounts]
      await body(c, user, sizes[what][0])
      await body(c, user, sizes[what][1])
      m.add(what + 'Calls')
    })
  const recovery = (what: 'delta' | 'snapshot') =>
    schedule(what, accounts * plan[what], async i => {
      const events = accounts * plan[what]
      const hot = opts.domains === 'hot' || (opts.domains === 'mixed' && (i * 3 >= 2 * events || i === events - 1))
      await streams[hot ? 0 : i % accounts](what, sizes[what])
      m.add(hot ? 'hotCommits' : 'splitCommits')
    })

  const jobs = [
    text('model'), text('tool'), recovery('delta'), recovery('snapshot'),
    schedule('controlCycle', opts.seconds, control, 1),
    schedule('fanout', plan.messages, async round => {
      if (round * 3 >= 2 * plan.messages || round === plan.messages - 1) {
        await wave(c, everyone, round, width, sizes.message)
        m.add('largeGroupRounds')
      } else {
        await parallel(groups.length, width, i => wave(c, groups[i], round, width, sizes.message))
      }
    }, 1, round => plan.messages === 2 ? plan.largeGroupMs * round : duration * round / plan.messages),
    schedule('attachment', plan.expected.attachments, i => attachment(c, groups[i % groups.length], sizes.attachment), width,
      i => Math.floor(i / groups.length) * duration / plan.attachments),
    schedule('reconnectBurst', 1, () => reconnect(c, users, plan.historyBytes), 1, () => plan.firstReconnectMs),
    schedule('expiredCursor', streams.length ? 1 : 0, () => cursorProbe(c, users[0]), 1, () => plan.firstReconnectMs),
    until(start + duration, c.signal),
  ]
  try { await Promise.all(jobs) }
  catch (error) {
    // Do not close the database while cancelled workers still hold their RPC slots.
    await Promise.allSettled(jobs)
    c.signal?.throwIfAborted()
    throw error
  }
  const elapsedMs = now() - start
  m.add('devices', c.devices)
  for (const [item, expected] of Object.entries(plan.expected)) {
    if ((m.counts[item] ?? 0) !== expected) m.fail(item, new Error('BENCH_COUNT_MISMATCH'))
  }
  if (opts.loopback && (await c.stats())?.connections !== plan.expected.devices) m.fail('sockets', new Error('BENCH_SOCKET_LOST'))
  if ((m.counts.rpcErrors ?? 0) !== (m.counts.expectedRejections ?? 0)) {
    m.fail('responses', new Error('BENCH_UNEXPECTED_RPC_ERRORS'))
  }
  const { latencyMs } = m.report()
  for (const [category, limit] of [['controlReceipt', opts.controlP99Ms], ['receipt', opts.receiptP99Ms]] as const) {
    if (limit !== undefined && (!latencyMs[category] || latencyMs[category].p99 > limit)) {
      m.fail(category, new Error('BENCH_P99_EXCEEDED'))
    }
  }
  return { elapsedMs, drainMs: Math.max(0, elapsedMs - duration) }
}

const bytes = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0

function hostCpu() {
  let total = 0
  let idle = 0
  for (const { times } of cpus()) {
    total += times.user + times.sys + times.idle + times.irq + times.nice
    idle += times.idle
  }
  return { total, idle }
}

export async function runBench(opts: Options) {
  verify(!opts.serverProcess || opts.loopback, 'LOOPBACK_REQUIRED')
  const plan = workload(opts)
  const root = mkdtempSync(join(tmpdir(), 'p25-'))
  const file = join(root, 'b.sqlite')
  const objects = join(root, 'files')
  let db: SqliteStore | undefined
  let server: BenchProcess | undefined
  let c: Client | undefined
  let timer: NodeJS.Timeout | undefined
  let finishClient: ReturnType<typeof monitorProcess> | undefined
  try {
    const disk = statfsSync(root)
    const startedUTC = new Date().toISOString()
    const availableRamBytes = freemem()
    verify(disk.bavail * disk.bsize > plan.plannedBytes * 2 + 128_000_000, 'INSUFFICIENT_DISK')
    const setupStart = now()
    if (!opts.serverProcess) db = new SqliteStore(file)
    const local = db?.verify()
    const initial = new Metrics(opts.concurrency)
    if (opts.serverProcess) server = await BenchProcess.open(root, initial)
    const verified = server?.ready ?? local!
    const timed = server ?? new TimedStore(db!, initial)
    c = new Client(timed, opts, objects)
    await c.open()
    let peakRss = 0
    let peakWal = 0
    let peakDatabaseFiles = 0
    const sample = () => {
      peakRss = Math.max(peakRss, process.memoryUsage.rss())
      const wal = bytes(file + '-wal')
      peakWal = Math.max(peakWal, wal)
      peakDatabaseFiles = Math.max(peakDatabaseFiles, bytes(file) + bytes(file + '-shm') + wal)
    }
    sample()
    timer = setInterval(sample, 250)
    const state = await prepare(c, opts, plan)
    const setupMs = now() - setupStart
    const setupPhase = server && await server.begin()
    const before = setupPhase ?? db!.inspect()
    const baseline = hostCpu()
    const startCpu = process.cpuUsage()
    const startIO = process.resourceUsage()
    finishClient = server && monitorProcess()
    const m = timed.metrics = new Metrics(opts.concurrency)
    const { elapsedMs, drainMs } = await mix(c, opts, plan, state)
    sample()
    const io = process.resourceUsage()
    const cpu = process.cpuUsage(startCpu)
    const host = hostCpu()
    const clientResources = finishClient?.()
    finishClient = undefined
    const serverPhase = server && await server.end()
    const after = serverPhase ?? db!.inspect()
    const attachmentBytes = statSync(objects, { throwIfNoEntry: false }) ?
      readdirSync(objects).reduce((n, entry) => n + bytes(join(objects, entry)), 0) : 0
    const result = mergePhase(m.report(), serverPhase)
    const seconds = elapsedMs / 1000
    return {
      version: 1, startedUTC, ok: !result.counts.failures && !initial.counts.failures, opts, plan,
      environment: {
        node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
        processors: availableParallelism(), ramBytes: totalmem(), availableRamBytes, freeDiskBytes: disk.bavail * disk.bsize,
        storage: 'temporary local SQLite WAL + files',
        sqlite: process.versions.sqlite, synchronous: verified.synchronous,
        transport: opts.loopback ? '127.0.0.1 HTTP + WebSocket' : 'direct simulated sessions, no sockets',
        requestScheduling: opts.loopback ? 'native HTTP' : 'one event-loop turn per RPC',
        dataset: 'isolated synthetic accounts and encrypted payloads, allowTestMessages enabled',
        topology: server ? 'separate client and server processes on one host' : 'single process, not a remote PostgreSQL capacity test',
        ...(server ? { resourceScope: 'cpuMs and fs operations include both processes. peakRssBytes samples client only. Per-process lifetime max RSS includes setup.' } : {}),
      },
      setup: { ms: setupMs, ...mergePhase(initial.report(), setupPhase) },
      measurement: { elapsedMs, drainMs, ...result,
        requestsPerSecond: result.counts.requests / seconds,
        deliveredPerSecond: (result.counts.delivered ?? 0) / seconds,
        jsonBytesUpPerSecond: (result.counts.jsonBytesUp ?? 0) / seconds,
        jsonBytesDownPerSecond: (result.counts.jsonBytesDown ?? 0) / seconds,
        peakRssBytes: peakRss, peakWalBytes: peakWal, dbBeforeBytes: before.sizeBytes,
        peakTemporaryBytes: peakDatabaseFiles + attachmentBytes,
        dbAfterBytes: after.sizeBytes, dbGrowthBytes: after.sizeBytes - before.sizeBytes, attachmentBytes,
        hostCpuBusyPercent: host.total > baseline.total ?
          100 * (1 - (host.idle - baseline.idle) / (host.total - baseline.total)) : null,
        cpuMs: (clientResources?.cpuMs ?? (cpu.user + cpu.system) / 1000) + (serverPhase?.resources.cpuMs ?? 0),
        fsReadOps: (clientResources?.fsReadOps ?? io.fsRead - startIO.fsRead) + (serverPhase?.resources.fsReadOps ?? 0),
        fsWriteOps: (clientResources?.fsWriteOps ?? io.fsWrite - startIO.fsWrite) + (serverPhase?.resources.fsWriteOps ?? 0),
        ...(serverPhase && clientResources ? { processes: { client: clientResources, server: serverPhase.resources } } : {}),
        writesPerWriteTransaction: (result.counts.sqliteLogicalWrites ?? 0) / (result.counts.sqliteWriteTransactions || 1),
      },
      listenerIncludingSetup: serverPhase?.stats ?? await c.stats(),
    }
  } finally {
    clearInterval(timer)
    finishClient?.()
    // A locked Windows fixture must not hide the failed child shutdown.
    let failure: unknown
    try { await c?.close() } catch (error) { failure = error }
    try { await server?.close() } catch (error) { failure = error }
    try { db?.close() } catch (error) { failure ??= error }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
    catch { failure ??= new Error('BENCH_TEMP_CLEANUP_FAILED') }
    if (failure) throw failure
  }
}

function reportPath(name: string): string {
  const artifacts = resolve(import.meta.dirname, '../../artifacts')
  const output = join(artifacts, 'bench')
  for (const folder of [artifacts, output]) {
    mkdirSync(folder, { recursive: true })
    verify(lstatSync(folder).isDirectory(), 'INVALID_REPORT_DIR')
  }
  const file = join(output, name)
  verify(!lstatSync(file, { throwIfNoEntry: false }), 'REPORT_EXISTS')
  return file
}

if (import.meta.main) {
  try {
    const opts = options(process.argv.slice(2))
    if (opts.plan) console.log(JSON.stringify({ opts, plan: workload(opts) }, null, 2))
    else {
      const target = opts.report && reportPath(opts.report)
      const report = await runBench(opts)
      const json = JSON.stringify(report, null, 2)
      if (target) {
        writeFileSync(target, json + '\n', { flag: 'wx' })
        const { counts, elapsedMs, latencyMs, failures, peakTemporaryBytes } = report.measurement
        console.log(JSON.stringify({ report: opts.report, ok: report.ok, elapsedMs, requests: counts.requests,
          controlP99Ms: latencyMs.controlReceipt?.p99, receiptP99Ms: latencyMs.receipt?.p99, peakTemporaryBytes, failures }))
      } else console.log(json)
      if (!report.ok) process.exitCode = 1
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, failure: safeCode(error) }))
    process.exitCode = 1
  }
}

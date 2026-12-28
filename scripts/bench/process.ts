import childProcess, { type ChildProcess } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { createCloud, listenCloud, type CloudListener } from '../../src/cloud/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { Metrics, TimedStore, safeCode, verify } from './metrics.ts'

type Stats = ReturnType<CloudListener['stats']>
type Report = ReturnType<Metrics['report']>
type Phase = { sizeBytes: number, counts: Report['counts'], latencyMs: Report['latencyMs'], stats: Stats }
type Ready = { port: number, synchronous: number, journal: string }
type Action = 'open' | 'begin' | 'end' | 'stats' | 'close'
type Command = { action: Action }
type End = Phase & { resources: ReturnType<ReturnType<typeof monitorProcess>> }
const closeMs = 5_000

// Never forward a path, command line, payload or child stderr in a report.
function serverError(stage: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const known = ['ENOENT', 'EPERM', 'EMFILE', 'EAGAIN', 'EADDRINUSE', 'EPIPE', 'ERR_IPC_CHANNEL_CLOSED']
  const reason = code && known.includes(code) ? code : safeCode(error)
  return new Error('BENCH_SERVER_' + stage + '_' + reason)
}

export function monitorProcess() {
  const loop = monitorEventLoopDelay({ resolution: 10 })
  const begin = performance.eventLoopUtilization()
  const cpu = process.cpuUsage()
  const io = process.resourceUsage()
  loop.enable()
  return () => {
    loop.disable()
    const used = process.cpuUsage(cpu)
    const after = process.resourceUsage()
    return {
      cpuMs: (used.user + used.system) / 1000,
      fsReadOps: after.fsRead - io.fsRead, fsWriteOps: after.fsWrite - io.fsWrite,
      lifetimeMaxRssBytes: after.maxRSS * 1024,
      eventLoopUtilization: performance.eventLoopUtilization(begin).utilization,
      eventLoopDelayP99Ms: loop.count ? loop.percentile(99) / 1e6 : null,
      eventLoopDelayMaxMs: loop.count ? loop.max / 1e6 : null,
    }
  }
}

/** Only SQLite counters and timings live on the server. All request and
 * rejection counters, queueing, due times and deadlines remain client-side. */
export function mergePhase(report: Report, phase?: Phase) {
  if (!phase) return report
  for (const key of [...Object.keys(phase.counts), ...Object.keys(phase.latencyMs)]) {
    verify(key.startsWith('sqlite') && !(key in report.counts) && !(key in report.latencyMs), 'SQLITE_STATS')
  }
  Object.assign(report.counts, phase.counts)
  Object.assign(report.latencyMs, phase.latencyMs)
  return report
}

export class BenchProcess {
  metrics: Metrics
  readonly #child: ChildProcess
  readonly #closed = Promise.withResolvers<void>()
  readonly #controller = new AbortController()
  #pending?: { action: Action, resolve: (value: unknown) => void, reject: (error: Error) => void }
  #closing?: Promise<void>
  #acknowledged = false
  #ended = false
  #forced = false
  #failure?: Error
  #ready?: Ready

  private constructor(root: string, initial: Metrics) {
    this.metrics = initial
    verify(lstatSync(root).isDirectory() && !readdirSync(root).length, 'NONEMPTY_FIXTURE')
    try {
      this.#child = childProcess.fork(new URL('./process.ts', import.meta.url), [], {
        cwd: root, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: root, TMP: root, TMPDIR: root },
      })
    } catch (error) { throw serverError('SPAWN', error) }
    const child = this.#child
    child.on('error', error => this.#fail(serverError(child.pid ? 'IPC' : 'SPAWN', error)))
    child.once('disconnect', () => {
      if (!this.#acknowledged) this.#fail(new Error('BENCH_SERVER_DISCONNECTED'))
    })
    child.once('close', (code, signal) => {
      this.#ended = true
      if (!this.#acknowledged || code !== 0 || signal) {
        const reason = signal ?? (code === null ? 'UNKNOWN' : String(code).replace('-', 'NEG_'))
        const error = new Error('BENCH_SERVER_EXIT_' + reason)
        // IPC can disappear one turn before Windows delivers the real exit status.
        if (!this.#forced && this.#failure?.message === 'BENCH_SERVER_DISCONNECTED') this.#failure = error
        this.#fail(error)
      }
      this.#closed.resolve()
    })
    child.on('message', (reply: { failure?: string, value?: unknown }) => {
      if (reply.failure) return this.#pending?.reject(new Error(reply.failure))
      if (this.#pending?.action === 'close' && reply.value === true) this.#acknowledged = true
      this.#pending?.resolve(reply.value)
    })
  }

  #fail(error: Error) {
    this.#failure ??= error
    this.#controller.abort(this.#failure)
    this.#pending?.reject(this.#failure)
  }

  static async open(root: string, initial: Metrics) {
    const server = new BenchProcess(root, initial)
    try {
      const ready = server.#ready = await server.#send<Ready>('open')
      verify(Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535 &&
        ready.synchronous === 2 && ready.journal === 'wal', 'SERVER_START')
      return server
    } catch (error) { await server.close(); throw error }
  }
  get ready() { return this.#ready! }
  get signal() { return this.#controller.signal }
  async #send<T>(action: Action): Promise<T> {
    const child = this.#child
    this.signal.throwIfAborted()
    verify(!this.#pending && (!this.#closing || action === 'close') && !this.#ended && child.connected,
      'SERVER_UNAVAILABLE')
    let timeout: NodeJS.Timeout | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        this.#pending = { action, resolve: value => resolve(value as T), reject }
        timeout = setTimeout(() => this.#fail(new Error('BENCH_SERVER_' + action.toUpperCase() + '_TIMEOUT')),
          action === 'close' ? closeMs : 30_000)
        try {
          child.send({ action }, error => { if (error) this.#fail(serverError('IPC', error)) })
        } catch (error) { this.#fail(serverError('IPC', error)) }
      })
    } finally { clearTimeout(timeout); this.#pending = undefined }
  }
  begin() { return this.#send<Phase>('begin') }
  stats() { return this.#send<Stats>('stats') }
  end() { return this.#send<End>('end') }
  close() { return this.#closing ??= this.#shutdown() }

  async #waitForClose() {
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([this.#closed.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, closeMs) })])
    } finally { clearTimeout(timer) }
  }

  async #shutdown() {
    const child = this.#child
    if (!this.#failure && child.connected) {
      try { await this.#send('close') }
      catch (error) { this.#fail(error as Error) }
    }
    if (!this.#ended && (!child.connected || this.#acknowledged)) await this.#waitForClose()
    if (!this.#ended) {
      this.#fail(new Error('BENCH_SERVER_EXIT_TIMEOUT'))
      this.#forced = true
      try { child.kill('SIGKILL') } catch { /* Wait for close even if the process just exited. */ }
      await this.#waitForClose()
      if (!this.#ended) {
        if (child.connected) child.disconnect()
        child.unref()
        child.channel?.unref()
        throw new Error('BENCH_SERVER_REAP_TIMEOUT')
      }
    }
    if (this.#failure) throw this.#failure
  }
}

async function serve() {
  let db: SqliteStore | undefined
  let timed: TimedStore | undefined
  let listener: CloudListener | undefined
  let finish: ReturnType<typeof monitorProcess> | undefined
  let closed: Promise<void> | undefined
  const close = () => closed ??= (async () => {
    finish?.()
    finish = undefined
    try { await listener?.close() }
    finally { db?.close() }
  })()
  const reply = (message: object) => {
    if (process.connected) process.send!(message, error => { if (error && process.connected) process.disconnect() })
  }
  process.once('disconnect', () => {
    // The parent may have died without sending close. Bound any stuck HTTP drain.
    setTimeout(() => process.exit(1), closeMs).unref()
    void close().catch(() => { process.exitCode = 1 })
  })
  process.on('message', async (command: Command) => {
    try {
      if (command.action === 'close') {
        await close()
        if (process.connected) process.send!({ value: true }, () => { if (process.connected) process.disconnect() })
        return
      }
      if (command.action === 'open') {
        verify(!db && !readdirSync('.').length, 'NONEMPTY_FIXTURE')
        db = new SqliteStore(join(process.cwd(), 'b.sqlite'))
        const verified = db.verify()
        timed = new TimedStore(db, new Metrics())
        const cloud = createCloud(timed, { allowTestMessages: true, files: { objectRoot: join(process.cwd(), 'files') } })
        listener = await listenCloud(cloud, { host: '127.0.0.1', port: 0 })
        if (!process.connected) { await listener.close(); return }
        const url = new URL(listener.url)
        verify(url.hostname === '127.0.0.1', 'LOOPBACK_REQUIRED')
        return reply({ value: { port: Number(url.port), synchronous: verified.synchronous, journal: verified.journal } })
      }
      verify(db && timed && listener, 'SERVER_UNAVAILABLE')
      const stats = listener.stats()
      if (command.action === 'stats') return reply({ value: stats })
      const resources = command.action === 'end' ? finish?.() : undefined
      const { counts, latencyMs } = timed.metrics.report()
      const phase: Phase = { counts, latencyMs, sizeBytes: db.inspect().sizeBytes, stats }
      if (command.action === 'begin') {
        verify(!finish && !stats.pending, 'SERVER_PHASE')
        timed.metrics = new Metrics()
        finish = monitorProcess()
        return reply({ value: phase })
      }
      verify(command.action === 'end' && resources, 'SERVER_PHASE')
      finish = undefined
      return reply({ value: { ...phase, resources } })
    } catch (error) { reply({ failure: serverError(command.action.toUpperCase(), error).message }) }
  })
}

if (import.meta.main && process.send) await serve()

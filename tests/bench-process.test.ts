import assert from 'node:assert/strict'
import childProcess, { type ChildProcess, type ForkOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runBench } from '../scripts/bench/index.ts'
import { Metrics, safeCode, until } from '../scripts/bench/metrics.ts'
import { options, workload } from '../scripts/bench/plan.ts'
import { BenchProcess, mergePhase } from '../scripts/bench/process.ts'
import { summarize } from '../scripts/bench/summary.ts'

test('P25 server process requires explicit loopback and leaves default workload unchanged', async () => {
  const original = options(['--smoke', '--loopback'])
  const separate = options(['--smoke', '--loopback', '--server-process'])
  assert.equal('serverProcess' in original, false)
  assert.equal(separate.serverProcess, true)
  assert.deepEqual(workload(original), workload(separate))
  assert.throws(() => options(['--server-process']), /BENCH_LOOPBACK_REQUIRED/)
  await assert.rejects(runBench({ ...separate, loopback: false }), /BENCH_LOOPBACK_REQUIRED/)
  for (const flag of ['--url', '--db', '--host', '--port']) {
    assert.throws(() => options(['--loopback', '--server-process', flag, 'invalid']))
  }
  const root = mkdtempSync(join(tmpdir(), 'p25-guard-'))
  try {
    writeFileSync(join(root, 'occupied'), 'fixture')
    await assert.rejects(BenchProcess.open(root, new Metrics()), /BENCH_NONEMPTY_FIXTURE/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P25 phase merge cannot duplicate RPC counts or overwrite client histograms', () => {
  const m = new Metrics()
  m.add('requests', 4)
  m.sample('clientQueue', 1)
  const phase = {
    counts: { sqliteTransactions: 3 }, latencyMs: {}, sizeBytes: 0,
    stats: { connections: 0, pending: 0, requests: 0, failures: 0, receivedBytes: 0, sentBytes: 0 },
  }
  const report = mergePhase(m.report(), phase)
  assert.equal(report.counts.requests, 4)
  assert.equal(report.counts.sqliteTransactions, 3)
  assert.throws(() => mergePhase(report, phase), /BENCH_SQLITE_STATS/)
  assert.throws(() => mergePhase(m.report(), { ...phase, counts: { requests: 99 } }), /BENCH_SQLITE_STATS/)
  assert.throws(() => mergePhase(m.report(), { ...phase, latencyMs: report.latencyMs }), /BENCH_SQLITE_STATS/)
})

test('P25 hidden Windows spawn preserves the error code without the command or environment', async t => {
  let launch: ForkOptions | undefined
  t.mock.method(childProcess, 'fork', (_path: URL, _args: string[], opts: ForkOptions) => {
    launch = opts
    throw Object.assign(new Error('private path'), { code: 'EPERM' })
  })
  await assert.rejects(runBench(options(['--smoke', '--loopback', '--server-process'])), error => {
    assert.equal(safeCode(error), 'BENCH_SERVER_SPAWN_EPERM')
    assert.doesNotMatch(String(error), /private path/)
    return true
  })
  assert.equal(launch?.windowsHide, true)
  assert.deepEqual(launch?.execArgv, [])
  assert.deepEqual(Object.keys(launch!.env!).sort(), ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR'])
  assert.equal(existsSync(String(launch!.cwd)), false)
})

// Control-channel failures need neither a listener nor a real stalled process.
async function fixture(t: TestContext, stop: 'hang' | 'never-reaped' | 'error' | 'exit' | 'ack-only') {
  const root = mkdtempSync(join(tmpdir(), 'p25-process-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const child = new class extends EventEmitter {
    pid = 123
    connected = true
    killed = ''
    unreferenced = false
    send({ action }: { action: string }) {
      if (action === 'open') this.emit('message', { value: { port: 1234, synchronous: 2, journal: 'wal' } })
      if (action !== 'close') return
      if (stop === 'error') this.emit('message', { failure: 'BENCH_SERVER_CLOSE_ERR_SQLITE_ERROR' })
      if (stop === 'ack-only') this.emit('message', { value: true })
      if (stop === 'exit') {
        this.emit('message', { value: true })
        this.emit('close', 17, null)
      }
    }
    kill(signal: string) {
      this.killed = signal
      if (stop !== 'never-reaped') this.emit('close', null, signal)
    }
    disconnect() { this.connected = false }
    unref() { this.unreferenced = true }
  }()
  t.mock.method(childProcess, 'fork', () => child)
  const server = await BenchProcess.open(root, new Metrics())
  return { server, child }
}

test('P25 unexpected disconnect interrupts an idle schedule and reports the final Windows exit code', async t => {
  const { server, child } = await fixture(t, 'hang')
  const waiting = until(performance.now() + 60_000, server.signal)
  child.connected = false
  child.emit('disconnect')
  child.emit('close', 3221225477, null)
  await assert.rejects(waiting, { name: 'AbortError' })
  await assert.rejects(server.close(), { message: 'BENCH_SERVER_EXIT_3221225477' })
  assert.equal(child.killed, '')
})

test('P25 a close failure remains visible after forced termination', async t => {
  const { server, child } = await fixture(t, 'error')
  await assert.rejects(server.close(), { message: 'BENCH_SERVER_CLOSE_ERR_SQLITE_ERROR' })
  assert.equal(child.killed, 'SIGKILL')
})

test('P25 an IPC error rejects a pending request and preserves its code through shutdown', async t => {
  const { server, child } = await fixture(t, 'hang')
  const pending = server.stats()
  child.emit('error', Object.assign(new Error('private detail'), { code: 'EPIPE' }))
  await assert.rejects(pending, { message: 'BENCH_SERVER_IPC_EPIPE' })
  await assert.rejects(server.close(), { message: 'BENCH_SERVER_IPC_EPIPE' })
  assert.equal(child.killed, 'SIGKILL')
})

test('P25 a successful close reply cannot hide a nonzero exit', async t => {
  const { server } = await fixture(t, 'exit')
  await assert.rejects(server.close(), { message: 'BENCH_SERVER_EXIT_17' })
})

for (const [stop, message] of [
  ['hang', 'BENCH_SERVER_CLOSE_TIMEOUT'],
  ['ack-only', 'BENCH_SERVER_EXIT_TIMEOUT'],
  ['never-reaped', 'BENCH_SERVER_REAP_TIMEOUT'],
] as const) {
  test('P25 bounds child shutdown and final reap when ' + stop, async t => {
    const { server, child } = await fixture(t, stop)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const closing = server.close()
    assert.equal(server.close(), closing)
    const checked = assert.rejects(closing, { message })
    await nextTurn()
    t.mock.timers.tick(5_000)
    await nextTurn()
    assert.equal(child.killed, 'SIGKILL')
    t.mock.timers.tick(5_000)
    await checked
    assert.equal(child.unreferenced, stop === 'never-reaped')
    if (stop === 'never-reaped') assert.equal(child.connected, false)
  })
}

if (process.env.MAXFO_BENCH_LOOPBACK === '1') {
  test('P25 a real child crash interrupts the replay and releases its temporary store', { timeout: 20_000 }, async t => {
    const fork = childProcess.fork
    const begin = BenchProcess.prototype.begin
    let child: ChildProcess
    let root = ''
    t.mock.method(childProcess, 'fork', (path: URL, args: string[], opts: ForkOptions) => {
      root = String(opts.cwd)
      return child = fork(path, args, opts)
    })
    t.mock.method(BenchProcess.prototype, 'begin', async function (this: BenchProcess) {
      const phase = await begin.call(this)
      setImmediate(() => child.kill('SIGKILL'))
      return phase
    })
    const opts = options(['--smoke', '--loopback', '--server-process', '--payload-percent', '1'])
    // A long deadline makes a leaked schedule timer observable. Only two fixture accounts are created.
    await assert.rejects(runBench({ ...opts, seconds: 60 }), error => {
      const status = child.signalCode ?? child.exitCode
      assert.notEqual(status, null)
      assert.equal(safeCode(error), 'BENCH_SERVER_EXIT_' + status)
      return true
    })
    assert.ok(root && !existsSync(root))
  })

  test('P25 both loopback modes preserve business counts and client sample counts', { timeout: 60_000 }, async () => {
    const args = ['--smoke', '--loopback', '--concurrency', '4']
    const original = await runBench(options(args))
    const report = await runBench(options([...args, '--server-process']))
    assert.equal(original.ok, true, JSON.stringify(original.measurement.failures))
    assert.equal(report.ok, true, JSON.stringify(report.measurement.failures))
    assert.equal(summarize(original).mode, 'loopback')
    assert.equal(summarize(report).mode, 'loopback-process')
    assert.equal(original.measurement.processes, undefined)
    assert.deepEqual(original.plan, report.plan)
    for (const key of [...Object.keys(original.plan.expected), 'expectedRejections', 'delivered', 'controlChunks']) {
      assert.equal(report.measurement.counts[key], original.measurement.counts[key], key)
    }
    for (const key of ['controlReceipt', 'receipt', 'delivery', 'recovery', 'scheduleLag', 'domainQueue']) {
      assert.equal(report.measurement.latencyMs[key].n, original.measurement.latencyMs[key].n, key)
    }
    const listener = report.listenerIncludingSetup!
    const { setup, measurement: m } = report
    assert.equal(listener.connections, 4)
    assert.equal(listener.pending, 0)
    assert.equal(listener.requests, setup.counts.requests + m.counts.requests)
    assert.equal(listener.receivedBytes, setup.counts.jsonBytesUp + m.counts.jsonBytesUp)
    assert.equal(listener.sentBytes, setup.counts.jsonBytesDown + m.counts.jsonBytesDown)
    assert.equal(listener.failures, m.counts.expectedRejections)
    assert.equal(m.counts.sqliteTransactions + m.counts.sqliteRollbacks, m.counts.requests)
    assert.equal(m.counts.sqliteWriteTransactions, m.latencyMs.sqliteWrite.n)
    assert.ok(setup.counts.sqliteWriteTransactions > 0)
    assert.equal(m.counts.delivered, 16)
    assert.equal(m.latencyMs.controlReceipt.n, 1)
    assert.equal(m.latencyMs['scheduleLag.controlCycle'].n, 1)
    assert.equal(m.timeline.transportErrors, 0)
    assert.equal(m.concurrency.pending, 0)
    assert.ok(m.concurrency.maxInflight <= 4)
    assert.ok(m.processes?.client.cpuMs && m.processes.server.cpuMs)
    assert.equal(m.cpuMs, m.processes.client.cpuMs + m.processes.server.cpuMs)
    for (const p of [m.processes.client, m.processes.server]) {
      assert.ok(p.eventLoopUtilization >= 0 && p.eventLoopUtilization <= 1)
      assert.ok(p.lifetimeMaxRssBytes > 0)
    }
    assert.equal(report.environment.synchronous, 2)
    assert.ok(m.dbAfterBytes >= m.dbBeforeBytes && m.dbBeforeBytes > 0)
  })

  test('P25 child owns one temporary listener and shuts down idempotently', { timeout: 20_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'p25-stop-'))
    let child: BenchProcess | undefined
    try {
      child = await BenchProcess.open(root, new Metrics())
      assert.equal((await child.stats()).requests, 0)
      assert.equal(child.ready.journal, 'wal')
      await Promise.all([child.close(), child.close()])
      await assert.rejects(child.stats(), /BENCH_SERVER_UNAVAILABLE/)
    } finally {
      await child?.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
}

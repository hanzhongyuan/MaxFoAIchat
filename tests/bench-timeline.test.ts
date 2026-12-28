import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Metrics } from '../scripts/bench/metrics.ts'
import { options } from '../scripts/bench/plan.ts'
import { summarize } from '../scripts/bench/summary.ts'

function phaseClock(t: TestContext) {
  let elapsed = 0
  t.mock.method(performance, 'now', () => 81_234 + elapsed)
  return (ms: number) => { elapsed = ms }
}

function summary(m: Metrics, legacy = false) {
  const report = m.report()
  return summarize(JSON.parse(JSON.stringify({
    version: 1, opts: options(['--seconds', '30']), ok: !report.counts.failures,
    measurement: {
      ...report, timeline: legacy ? undefined : report.timeline,
      elapsedMs: 30_000, drainMs: 0, requestsPerSecond: 4, peakTemporaryBytes: 1_500_000,
    },
  })))
}

test('P25 records the first occurrence of each peak in phase-relative 10-second windows', t => {
  const at = phaseClock(t)
  const m = new Metrics()
  at(12)
  m.sample('clientQueue', 1.25)
  m.sample('domainQueue', 8)
  at(9_999.75)
  m.sample('clientQueue', 2)
  m.sample('scheduleLag', 4)
  m.sample('receipt', 9)
  m.sample('controlReceipt', 5)
  at(10_000)
  m.sample('clientQueue', 3)
  m.sample('domainQueue', 1)
  m.sample('scheduleLag', 6.125)
  at(10_080)
  m.sample('clientQueue', 3)
  m.sample('scheduleLag', 2)
  m.sample('scheduleLag.fanout', 99)

  const { timeline, latencyMs } = m.report()
  assert.equal(timeline.windowMs, 10_000)
  assert.deepEqual(timeline.windows.map(w => w.startMs), [0, 10_000])
  const [first, second] = timeline.windows
  assert.deepEqual(first.clientQueue, { maxMs: 2, atMs: 9_999 })
  assert.deepEqual(first.domainQueue, { maxMs: 8, atMs: 12 })
  assert.deepEqual(first.receipt, { maxMs: 9, atMs: 9_999 })
  assert.deepEqual(first.controlReceipt, { maxMs: 5, atMs: 9_999 })
  assert.deepEqual(second.clientQueue, { maxMs: 3, atMs: 10_000 })
  assert.deepEqual(second.scheduleLag, { maxMs: 6.125, atMs: 10_000 })
  assert.equal(latencyMs.clientQueue.n, 4)
  assert.equal(latencyMs['scheduleLag.fanout'].n, 1)
  assert.partialDeepStrictEqual(summary(m), {
    queueMaxMs: 3, queueWinMs: 10_000, domainMaxMs: 8, domainWinMs: 0,
    lagMaxMs: 6.125, lagWinMs: 10_000, pendingMax: 0, pendingAtMs: null, firstFailMs: null,
  })
})

test('P25 carries queued and active RPCs through quiet windows until they drain', async t => {
  const at = phaseClock(t)
  const m = new Metrics(1)
  const gate = Promise.withResolvers<void>()
  at(5)
  const active = m.rpc(() => gate.promise)
  at(8)
  const queued = m.rpc(async () => {})
  at(25_000)
  gate.resolve()
  await Promise.all([active, queued])

  const { concurrency, timeline } = m.report()
  assert.deepEqual(concurrency, { maxInflight: 1, maxPending: 2, pending: 0 })
  assert.deepEqual(timeline.windows.map(w => [w.startMs, w.maxPending, w.maxPendingAtMs]),
    [[0, 2, 8], [10_000, 2, 10_000], [20_000, 2, 20_000]])
  assert.deepEqual(timeline.windows[2].clientQueue, { maxMs: 24_992, atMs: 25_000 })
  assert.partialDeepStrictEqual(summary(m), { pendingMax: 2, pendingAtMs: 8, queueWinMs: 20_000 })
})

test('P25 bounds transport samples, excludes account data and totals each error category independently', t => {
  const at = phaseClock(t)
  const m = new Metrics()
  at(15)
  m.transport('chat.send', true, 19.75)
  m.transport('chat.send/bench-private', false, Infinity)
  m.transport('files.get', false, -1)
  m.reject('chat.send', new Error('CHAT_FORBIDDEN'))
  m.add('expectedRejections')
  at(20)
  m.fail('fanout', new Error('bench-private@example.invalid'))
  at(22)
  m.fail('fanout', new Error('bench-private@example.invalid'))
  at(10_005)
  for (let i = 0; i < 12; i++) m.transport('auth.me', true)
  m.fail('model', Object.assign(new Error('bench-private'), { code: 'ECONNRESET' }))

  const report = m.report()
  const { transportSamples, transportErrors, windows } = report.timeline
  assert.equal(transportSamples.length, 10)
  assert.deepEqual(transportSamples[0], { atMs: 15, action: 'chat.send', reused: true, idleMs: 19 })
  assert.equal(transportSamples[1].action, 'other')
  assert.equal(transportSamples[1].idleMs, undefined)
  assert.equal(transportSamples[2].idleMs, undefined)
  assert.doesNotMatch(JSON.stringify(report), /bench-private/)
  assert.equal(transportErrors, 15)
  assert.deepEqual(windows.map(w => [w.transportErrors, w.failures, w.firstFailureAtMs]), [[3, 2, 20], [12, 1, 10_005]])
  assert.deepEqual(report.failures, { 'fanout/UNEXPECTED': 2, 'model/ECONNRESET': 1 })
  assert.deepEqual(report.rejected, { 'chat.send/CHAT_FORBIDDEN': 1 })
  assert.equal(report.counts.rpcErrors, 1)
  assert.partialDeepStrictEqual(summary(m), { firstFailMs: 20, transportErrors: 15, failures: 3, expectedRejects: 1 })
})

test('P25 report snapshots isolate nested peaks and transport samples from later reports', t => {
  const at = phaseClock(t)
  const m = new Metrics()
  at(40)
  m.sample('receipt', 7)
  m.transport('chat.send', true, 9)
  const first = m.report().timeline
  const peak = first.windows[0].receipt
  assert.ok(peak)
  peak.maxMs = 999
  first.transportSamples[0].action = 'bench-private'

  const next = m.report().timeline
  assert.deepEqual(next.windows[0].receipt, { maxMs: 7, atMs: 40 })
  assert.deepEqual(next.transportSamples, [{ atMs: 40, action: 'chat.send', reused: true, idleMs: 9 }])
})

test('P25 folds late events into a single overflow window after an hour', async t => {
  const at = phaseClock(t)
  const m = new Metrics()
  await m.rpc(async () => { at(3_600_000) })
  m.sample('receipt', 7)
  at(4_000_000)
  m.sample('receipt', 12)
  const { windows } = m.report().timeline
  assert.equal(windows.length, 361)
  assert.partialDeepStrictEqual(windows.at(-1), {
    startMs: 3_600_000, overflow: true, receipt: { maxMs: 12, atMs: 4_000_000 },
  })
})

test('P25 preserves the original summary for version 1 reports without a timeline', () => {
  const m = new Metrics()
  m.sample('receipt', 12)
  m.sample('controlReceipt', 3)
  m.sample('clientQueue', 2)
  assert.deepEqual(summary(m, true), {
    mode: 'direct', users: 30, profile: 'light', payloadPct: 100, scheduledMs: 30_000,
    elapsedMs: 30_000, drainMs: 0, rpcPerSec: 4, ctrlN: 1, ctrl99: 3, receipt99: 12,
    delivery99: null, recovery99: null, queue99: 2, lag99: null, cpuPct: null, tempMB: 2,
    expectedRejects: 0, failures: 0, ok: true,
  })
})

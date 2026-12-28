import assert from 'node:assert/strict'
import test from 'node:test'
import { runBench } from '../scripts/bench/index.ts'
import { options, workload } from '../scripts/bench/plan.ts'
import { Metrics, parallel } from '../scripts/bench/metrics.ts'
import { summarize } from '../scripts/bench/summary.ts'

test('P25/Q-20 full 30-minute plans match all three payload profiles and account tiers', () => {
  for (const [profile, body, cut] of [
    ['light', 1_740_000, 700_000], ['collaboration', 21_400_000, 5_500_000],
    ['reading', 186_000_000, 28_000_000],
  ] as const) {
    for (const accounts of [30, 100, 300]) {
      const opts = options(['--plan', '--seconds', '1800', '--accounts', String(accounts), '--profile', profile])
      const { expected, firstReconnectMs, largeGroupMs } = workload(opts)
      assert.equal(expected.devices, accounts * 2)
      assert.equal(expected.reconnects, accounts)
      assert.equal(expected.bodyBytes, accounts * body)
      assert.equal(expected.recoveryBytes, accounts * cut)
      assert.equal(expected.messages, accounts * 180)
      assert.equal(expected.attachmentBytes, accounts * 3 * 2_000_000)
      assert.equal(expected.historyBytes, accounts * 10_000_000)
      assert.equal(firstReconnectMs, 600_000)
      assert.equal(largeGroupMs, 1_200_000)
    }
  }
})

test('P25 setup is isolated by default and accepts no external server or data source', () => {
  assert.equal(options([]).loopback, false)
  assert.equal(options(['--loopback']).loopback, true)
  for (const args of [
    ['--accounts', '301'], ['--accounts', '75'], ['--seconds', '-1'], ['--seconds', '0'],
    ['--profile', 'unknown'], ['--concurrency', '0'], ['--domains', 'other'],
    ['--url', 'https://example.invalid'], ['--db', 'external.db'], ['--smoke', '--accounts', '300'],
    ['--report', '../bad.json'], ['--report', 'bad.exe'], ['--plan', '--report', 'file.json'],
    ['--payload-percent', '0'], ['--payload-percent', '101'],
  ]) assert.throws(() => options(args))
  for (const omitted of ['attachments', 'recovery', 'body']) {
    const { expected } = workload(options(['--omit', omitted]))
    assert.equal(expected.attachmentBytes === 0, omitted === 'attachments')
    assert.equal(expected.recoveryBytes === 0, omitted === 'recovery')
    assert.equal(expected.bodyBytes === 0, omitted === 'body')
  }
})

test('P25 short-load scaling retains account, connection, message and control counts', () => {
  const args = ['--accounts', '300', '--profile', 'reading', '--seconds', '5']
  const full = workload(options(args))
  const scaled = workload(options([...args, '--payload-percent', '2']))
  assert.equal(scaled.plannedBytes, 96_948_000)
  assert.equal(scaled.plannedBytes, full.plannedBytes / 50)
  for (const field of ['devices', 'reconnects', 'messages', 'attachments', 'modelCalls',
    'toolCalls', 'deltas', 'snapshots', 'controls'] as const) {
    assert.equal(scaled.expected[field], full.expected[field])
  }
})

test('P25 measures percentiles, limits concurrency and keeps failure data free of payloads', async () => {
  const m = new Metrics(3)
  for (let i = 1; i <= 100; i++) m.sample('delivery', i)
  await parallel(10, 10, () => m.rpc(async () => Promise.resolve()))
  m.fail('load', new Error('password must not reach the report'))
  m.reject('chat.send', new Error('CHAT_FORBIDDEN'))
  const report = m.report()
  assert.equal(report.concurrency.maxInflight, 3)
  assert.equal(report.concurrency.pending, 0)
  assert.equal(report.counts.failures, 1)
  assert.equal(report.rejected['chat.send/CHAT_FORBIDDEN'], 1)
  assert.ok(!JSON.stringify(report).includes('password'))
  const { delivery } = report.latencyMs
  for (const p of [50, 95, 99] as const) assert.ok(Math.abs(delivery[`p${p}`] - p) < 0.1)
})

test('P25 isolated replay validates durable receipts, revoked writers, gaps and recovery', { timeout: 60_000 }, async () => {
  const report = await runBench(options(['--smoke', '--concurrency', '4']))
  assert.equal(report.ok, true, JSON.stringify(report.measurement.failures))
  assert.equal(report.listenerIncludingSetup, undefined)
  const summary = summarize(report)
  assert.equal(summary.mode, 'direct')
  assert.equal(summary.ctrlN, 1)
  assert.equal(summary.failures, 0)
  assert.equal(summary.ctrl99, Math.round(report.measurement.latencyMs.controlReceipt.p99))
  assert.equal(report.measurement.latencyMs['scheduleLag.fanout'].n, 2)
  assert.equal(report.measurement.latencyMs['scheduleLag.controlCycle'].n, 1)
  const { counts, latencyMs, concurrency } = report.measurement
  assert.equal(counts.devices, 4)
  assert.equal(counts.delivered, 16)
  assert.equal(counts.staleWritersRejected, 1)
  assert.ok(counts.incompleteRejected > 0)
  assert.equal(counts.rpcErrors, counts.expectedRejections)
  assert.equal(counts.cursorRecoveries, 1)
  assert.equal(counts.downloadedAttachmentBytes, 4_000_000)
  assert.ok(counts.hotCommits > 0 && counts.splitCommits > 0)
  assert.ok(concurrency.maxInflight <= 4)
  for (const key of ['controlIngress', 'schedulerAccepted', 'controlReceipt', 'receipt', 'delivery', 'recovery']) {
    assert.ok(latencyMs[key].n > 0)
    assert.ok(latencyMs[key].p99 >= latencyMs[key].p95)
  }
})

// Network tests are opt-in. The endpoint is an ephemeral literal IPv4 loopback.
if (process.env.MAXFO_BENCH_LOOPBACK === '1') {
  test('P25 HTTP and WebSocket replay verifies a staged 5 MB hot-domain snapshot', { timeout: 90_000 }, async () => {
    const report = await runBench(options(['--smoke', '--loopback', '--profile', 'reading', '--domains', 'hot']))
    assert.equal(report.ok, true, JSON.stringify(report.measurement.failures))
    assert.equal(report.listenerIncludingSetup?.connections, 4)
    assert.equal(report.listenerIncludingSetup?.failures, report.measurement.counts.expectedRejections)
    assert.ok(report.measurement.counts.socketWakeups > 0)
    assert.equal(report.measurement.counts.snapshots, 2)
    assert.equal(report.measurement.latencyMs['control.chunk'].n, 40)
  })
}

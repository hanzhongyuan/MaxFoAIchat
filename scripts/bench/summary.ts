import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { runBench } from './index.ts'
import { safeCode, verify } from './metrics.ts'
import { profiles, validReportName } from './plan.ts'

type Report = Awaited<ReturnType<typeof runBench>>

function diagnostics(timeline?: Report['measurement']['timeline']) {
  if (!timeline) return {} // Older version 1 reports predate timeline sampling.
  const { windows } = timeline
  const worst = (key: 'clientQueue' | 'domainQueue' | 'scheduleLag') => {
    let peak: (typeof windows)[number] | undefined
    for (const row of windows) {
      if (row[key] && row[key].maxMs > (peak?.[key]?.maxMs ?? -1)) peak = row
    }
    return peak
  }
  const queue = worst('clientQueue')
  const domain = worst('domainQueue')
  const lag = worst('scheduleLag')
  const pending = windows.reduce<(typeof windows)[number] | undefined>((peak, row) =>
    row.maxPending > (peak?.maxPending ?? 0) ? row : peak, undefined)
  return {
    queueMaxMs: queue?.clientQueue?.maxMs ?? null, queueWinMs: queue?.startMs ?? null,
    domainMaxMs: domain?.domainQueue?.maxMs ?? null, domainWinMs: domain?.startMs ?? null,
    lagMaxMs: lag?.scheduleLag?.maxMs ?? null, lagWinMs: lag?.startMs ?? null,
    pendingMax: pending?.maxPending ?? 0, pendingAtMs: pending?.maxPendingAtMs ?? null,
    firstFailMs: windows.find(row => row.failures)?.firstFailureAtMs ?? null,
    transportErrors: timeline.transportErrors,
  }
}

/** Reprint existing measurements without reopening a database or starting a server. */
export function summarize(r: Report) {
  verify(r?.version === 1 && Object.hasOwn(profiles, r.opts?.profile) &&
    Number.isSafeInteger(r.opts?.accounts) && typeof r.ok === 'boolean', 'INVALID_REPORT')
  const { counts, latencyMs, requestsPerSecond, elapsedMs, drainMs, peakTemporaryBytes } = r.measurement
  const p99 = (name: string) => latencyMs[name] ? Math.round(latencyMs[name].p99) : null
  return {
    mode: r.opts.serverProcess ? 'loopback-process' : r.opts.loopback ? 'loopback' : 'direct',
    users: r.opts.accounts, profile: r.opts.profile, payloadPct: r.opts.payloadPercent,
    scheduledMs: r.opts.seconds * 1000, elapsedMs: Math.round(elapsedMs), drainMs: Math.round(drainMs),
    rpcPerSec: Math.round(requestsPerSecond), ctrlN: latencyMs.controlReceipt?.n ?? 0,
    ctrl99: p99('controlReceipt'), receipt99: p99('receipt'), delivery99: p99('delivery'),
    recovery99: p99('recovery'), queue99: p99('clientQueue'), lag99: p99('scheduleLag'),
    cpuPct: r.measurement.hostCpuBusyPercent == null ? null : Math.round(r.measurement.hostCpuBusyPercent),
    tempMB: Math.ceil(peakTemporaryBytes / 1e6),
    expectedRejects: counts.expectedRejections ?? 0, failures: counts.failures ?? 0, ok: r.ok,
    ...diagnostics(r.measurement.timeline),
  }
}

if (import.meta.main) {
  try {
    const base = resolve(import.meta.dirname, '../../artifacts')
    const dir = join(base, 'bench')
    for (const path of [base, dir]) verify(lstatSync(path, { throwIfNoEntry: false })?.isDirectory(), 'NO_REPORT_DIR')
    const specified = process.argv.slice(2)
    const files = specified.length ? specified : readdirSync(dir).filter(validReportName)
    verify(files.length, 'NO_REPORTS')
    const rows = files.map(name => {
      verify(validReportName(name), 'REPORT_NAME')
      const file = join(dir, name)
      const stat = lstatSync(file, { throwIfNoEntry: false })
      verify(stat?.isFile() && stat.size < 1_000_000, 'INVALID_REPORT')
      return { name, ...summarize(JSON.parse(readFileSync(file, 'utf8'))) }
    })
    console.table(rows.sort((a, b) => a.users - b.users || a.name.localeCompare(b.name)))
    if (rows.some(r => !r.ok)) process.exitCode = 1
  } catch (error) {
    console.error(JSON.stringify({ ok: false, failure: safeCode(error) }))
    process.exitCode = 1
  }
}

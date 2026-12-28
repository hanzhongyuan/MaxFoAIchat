import { parseArgs } from 'node:util'

/** P25/Q-20 uses decimal kB and MB, including both sides of each call. */
export const profiles = {
  light:         { model: [10, 60, 10], tool: [20, 2, 50], delta: [100, 2], snapshot: [1, 500] },
  collaboration: { model: [50, 200, 20], tool: [100, 4, 100], delta: [500, 3], snapshot: [2, 2000] },
  reading:       { model: [200, 400, 20], tool: [400, 5, 250], delta: [2000, 4], snapshot: [4, 5000] },
} as const

export interface Options {
  accounts: number
  profile: keyof typeof profiles
  seconds: number
  concurrency: number
  payloadPercent: number
  report?: string
  domains: 'mixed' | 'split' | 'hot'
  omit: 'none' | 'attachments' | 'body' | 'recovery'
  loopback: boolean
  serverProcess?: boolean
  smoke: boolean
  plan: boolean
  controlP99Ms?: number
  receiptP99Ms?: number
}

export const validReportName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.json$/.test(name)

function number(value: string, min: number, max: number): number {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new Error('BENCH_INVALID_OPTION')
  return Number(value)
}

export function options(args: string[]): Options {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: {
    accounts: { type: 'string' }, profile: { type: 'string', default: 'light' }, seconds: { type: 'string' },
    concurrency: { type: 'string', default: '16' }, domains: { type: 'string', default: 'mixed' },
    'payload-percent': { type: 'string', default: '100' }, report: { type: 'string' },
    omit: { type: 'string', default: 'none' }, loopback: { type: 'boolean', default: false },
    'server-process': { type: 'boolean' },
    smoke: { type: 'boolean', default: false }, plan: { type: 'boolean', default: false },
    'control-p99-ms': { type: 'string' }, 'receipt-p99-ms': { type: 'string' },
  } })
  if (values.smoke && (values.accounts || values.seconds)) throw new Error('BENCH_SMOKE_IS_FIXED')
  if (values['server-process'] && !values.loopback) throw new Error('BENCH_LOOPBACK_REQUIRED')
  if (values.report !== undefined && (values.plan || !validReportName(values.report))) {
    throw new Error('BENCH_REPORT_NAME')
  }
  const accounts = values.smoke ? 2 : number(values.accounts ?? '30', 30, 300)
  if ((!values.smoke && ![30, 100, 300].includes(accounts)) || !Object.hasOwn(profiles, values.profile) ||
      !['mixed', 'split', 'hot'].includes(values.domains) ||
      !['none', 'attachments', 'body', 'recovery'].includes(values.omit)) throw new Error('BENCH_INVALID_OPTION')
  return {
    accounts, seconds: values.smoke ? 1 : number(values.seconds ?? '10', 1, 1800),
    payloadPercent: number(values['payload-percent'], 1, 100), report: values.report,
    profile: values.profile as Options['profile'], domains: values.domains as Options['domains'],
    omit: values.omit as Options['omit'], concurrency: number(values.concurrency, 1, 64),
    loopback: values.loopback, smoke: values.smoke, plan: values.plan,
    ...(values['server-process'] ? { serverProcess: true } : {}),
    controlP99Ms: values['control-p99-ms'] === undefined ? undefined : number(values['control-p99-ms'], 1, 600000),
    receiptP99Ms: values['receipt-p99-ms'] === undefined ? undefined : number(values['receipt-p99-ms'], 1, 600000),
  }
}

export function workload(opts: Options) {
  const { accounts, profile, seconds, omit } = opts
  const p = profiles[profile]
  const groups = Math.ceil(accounts / 10)
  const iterations = (count: number) => Math.ceil(count * seconds / 1800)
  const model = omit === 'body' ? 0 : iterations(p.model[0])
  const tool = omit === 'body' ? 0 : iterations(p.tool[0])
  const delta = omit === 'recovery' ? 0 : iterations(p.delta[0])
  const snapshot = omit === 'recovery' ? 0 : iterations(p.snapshot[0])
  const messages = Math.max(2, Math.ceil(seconds / 10))
  const attachments = omit === 'attachments' ? 0 : Math.ceil(seconds / 60)
  const bytes = (kb: number) => kb * 10 * opts.payloadPercent
  const historyBytes = bytes(opts.smoke ? 64 : 10_000)
  const sizes = {
    model: [bytes(p.model[1]), bytes(p.model[2])],
    tool: [bytes(p.tool[1]), bytes(p.tool[2])],
    delta: bytes(p.delta[1]), snapshot: bytes(p.snapshot[1]),
    message: bytes(2), attachment: bytes(2000),
  }
  const expected = {
    messages: accounts * messages, attachments: groups * attachments, devices: 2 * accounts,
    reconnects: accounts, modelCalls: accounts * model, toolCalls: accounts * tool,
    deltas: accounts * delta, snapshots: accounts * snapshot, controls: seconds,
    bodyBytes: accounts * (model * (sizes.model[0] + sizes.model[1]) + tool * (sizes.tool[0] + sizes.tool[1])),
    recoveryBytes: accounts * (delta * sizes.delta + snapshot * sizes.snapshot),
    attachmentBytes: groups * attachments * sizes.attachment, historyBytes: accounts * historyBytes,
  }
  return {
    groups, model, tool, delta, snapshot, messages, attachments, historyBytes, expected, sizes,
    plannedBytes: expected.messages * sizes.message + expected.bodyBytes + expected.recoveryBytes +
      expected.attachmentBytes + expected.historyBytes,
    firstReconnectMs: Math.floor(seconds * 1000 / 3), largeGroupMs: Math.floor(seconds * 2000 / 3),
  }
}

export type Plan = ReturnType<typeof workload>

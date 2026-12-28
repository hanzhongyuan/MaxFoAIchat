import { createHash } from 'node:crypto'
import type { Binding, Delivery, EventBody, EventInput, Publication, Subscription } from './types.ts'

export class EventBusError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'EventBusError'
    this.code = code
  }
}

export function check(condition: unknown, code = 'INVALID_ARGUMENT'): asserts condition {
  if (!condition) throw new EventBusError(code)
}

export function name(value: string): string {
  check(typeof value === 'string' && !!value.trim() && value.length <= 512 && !/[\u0000-\u001f*]/.test(value))
  return value
}

export function count(n: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  check(Number.isSafeInteger(n) && n >= min && n <= max)
  return n
}

// The digest is independent of key order. Do not silently coerce non-JSON values.
export function canonical(value: unknown, depth = 0): string {
  check(depth <= 64, 'INVALID_JSON')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    check(Number.isFinite(value), 'INVALID_JSON')
    return JSON.stringify(value)
  }
  check(typeof value === 'object', 'INVALID_JSON')
  if (Array.isArray(value)) {
    check(Object.keys(value).length === value.length, 'INVALID_JSON')
    return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']'
  }
  check(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null, 'INVALID_JSON')
  return '{' + Object.entries(value).sort(([a], [b]) => compare(a, b))
    .map(([key, v]) => JSON.stringify(key) + ':' + canonical(v, depth + 1)).join(',') + '}'
}

export function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export function eventBody(input: EventInput): EventBody {
  const { scopeId, id, source, type, schemaMajor = 1, target, replyType, data } = input
  check(!replyType || target, 'TARGET_REQUIRED')
  return {
    specversion: '1.0', scopeId: name(scopeId), id: name(id), source: name(source), type: name(type),
    schemaMajor: count(schemaMajor), data,
    ...(target === undefined ? {} : { target: name(target) }),
    ...(replyType === undefined ? {} : { replyType: name(replyType) }),
  }
}

export function normalize(binding: Binding): Required<Binding> {
  const mode = binding.mode ?? 'sequential'
  const role = binding.role ?? 'recipient'
  const failurePolicy = binding.failurePolicy ?? 'retry'
  const manual = binding.manual ?? false
  const ackMs = count(binding.ackMs ?? 15_000)
  check(mode === 'sequential' || mode === 'parallel')
  check(role === 'recipient' || role === 'observer')
  check(['block', 'retry', 'skip'].includes(failurePolicy))
  check(typeof manual === 'boolean' && (!manual || role === 'observer'), 'MANUAL_MUST_BE_OBSERVER')
  return {
    id: name(binding.id), scopeId: name(binding.scopeId), type: name(binding.type),
    endpoint: name(binding.endpoint), group: name(binding.group ?? binding.id), schemaMajor: count(binding.schemaMajor ?? 1),
    sort: count(binding.sort ?? 0, 0), grantRev: count(binding.grantRev ?? 1),
    mode, role, failurePolicy, manual, parallelism: mode === 'sequential' ? 1 : count(binding.parallelism ?? 8),
    maxPending: count(binding.maxPending ?? 1024), maxBytes: count(binding.maxBytes ?? 16 * 1024 * 1024),
    maxRetries: count(binding.maxRetries ?? 3, 0, 30), ackMs, leaseMs: count(binding.leaseMs ?? 30_000, ackMs),
  }
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function byPosition(a: Delivery, b: Delivery): number {
  return a.queueSeq - b.queueSeq || a.sort - b.sort || compare(a.subscriptionId, b.subscriptionId)
}

/** SQLite's binary key order must agree with byPosition, including non-ASCII ids. */
export function activeKey(item: Delivery): string {
  const sequence = String(item.queueSeq).padStart(16, '0')
  const sort = String(item.sort).padStart(16, '0')
  const name = Buffer.from(item.subscriptionId, 'utf16le').swap16().toString('hex')
  return [item.queueId, sequence, sort, name].join(':')
}

export interface EventRow {
  body: EventBody
  digest: string
  requestDigest: string
  publication: Publication
}

export interface Queue {
  id: string
  scopeId: string
  config: string
  strictHead: boolean
  seq: number
  pending: number
  bytes: number
  paused: boolean
  burst: number
}

export function configDigest(binding: Required<Binding>): string {
  const { role, manual, mode, failurePolicy, parallelism, maxPending,
    maxBytes, maxRetries, ackMs, leaseMs } = binding
  return digest({ role, manual, mode, failurePolicy, parallelism, maxPending, maxBytes, maxRetries, ackMs, leaseMs })
}

export function targetGate(binding: Subscription) {
  return {
    scopeId: binding.scopeId, subscriptionId: binding.id, type: binding.type, endpoint: binding.endpoint,
    grantRev: binding.grantRev, schemaMajor: binding.schemaMajor, role: binding.role,
  }
}

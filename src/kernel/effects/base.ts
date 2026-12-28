import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../store/index.ts'

export type EffectFailure =
  | 'INVALID_INPUT' | 'ACCESS_DENIED' | 'LEASE_EXPIRED' | 'FENCE_CONFLICT' | 'DOMAIN_BLOCKED'
  | 'IDEMPOTENCY_CONFLICT' | 'APPROVAL_INVALID' | 'RECEIPTS_INCOMPLETE' | 'DECISION_ABORTED'
  | 'PENDING_REVIEW' | 'UNSUPPORTED_EFFECT' | 'TRANSACTION_ACTIVE' | 'UNTRUSTED_RECEIPT'
  | 'LIMIT_EXCEEDED' | 'PAYMENT_REQUIRED' | 'NOT_FOUND'

export class EffectError extends Error {
  readonly code: EffectFailure
  constructor(code: EffectFailure) {
    super(code)
    this.name = 'EffectError'
    this.code = code
  }
}

export function requireEffect(condition: unknown, code: EffectFailure = 'INVALID_INPUT'): asserts condition {
  if (!condition) throw new EffectError(code)
}

export function ids(...values: string[]): void {
  for (const value of values) requireEffect(typeof value === 'string' && value.trim() && value.length <= 1024)
}

export function count(n: number): number {
  requireEffect(Number.isSafeInteger(n) && n >= 0)
  return n
}

// Hash the complete JSON value. Reject lossy coercions, getters, sparse arrays and
// special objects, so a silently dropped field cannot reuse the old approval.
function canonical(value: unknown, depth: number): string {
  requireEffect(depth <= 64)
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  requireEffect(typeof value === 'object')
  const array = Array.isArray(value)
  const proto = Object.getPrototypeOf(value)
  requireEffect(array || proto === null || proto === Object.prototype)
  const keys = Object.keys(value)
  requireEffect(Reflect.ownKeys(value).length === keys.length + Number(array))
  if (array) requireEffect(keys.length === value.length && keys.every((key, i) => key === String(i)))
  else keys.sort()
  const items = keys.map(key => {
    const d = Object.getOwnPropertyDescriptor(value, key)
    requireEffect(d && 'value' in d)
    return (array ? '' : JSON.stringify(key) + ':') + canonical(d.value, depth + 1)
  })
  return array ? '[' + items.join(',') + ']' : '{' + items.join(',') + '}'
}

export function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value, 0)).digest('hex')
}

export function snapshot<T>(value: T): T {
  return JSON.parse(canonical(value, 0), (_key, node: unknown) =>
    node && typeof node === 'object' ? Object.freeze(node) : node) as T
}

/** An outer transaction could still roll back after a nested call returns. */
export function requireDurableBoundary(store: Store, simulation = false): void {
  requireEffect(store.inTransaction === false, 'TRANSACTION_ACTIVE')
  if (simulation) return
  const disk = store as Store & { inspect?: () => { durability: string } }
  requireEffect(disk.inspect?.().durability === 'disk', 'UNSUPPORTED_EFFECT')
}

export interface AuditEntry {
  at: number
  event: string
  ref: string
  reason?: EffectFailure
}

const auditBucket = 'kernel.effects.audit'

export function audit(store: Store, at: number, event: string, key: unknown, reason?: EffectFailure): void {
  store.set(auditBucket, randomUUID(), { at, event, ref: digest(key), reason })
}

export function auditEntries(store: Store): AuditEntry[] {
  return store.list<AuditEntry>(auditBucket)
}

// Record a denial outside the rolled-back operation. If the caller includes it in
// an existing transaction, that caller owns its final commit or rollback.
export function audited<T>(store: Store, clock: () => number, event: string, key: string, run: () => T): T {
  try {
    return store.transaction(run)
  } catch (err) {
    if (err instanceof EffectError) audit(store, clock(), event + '.denied', String(key), err.code)
    throw err
  }
}

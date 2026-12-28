import type { Store } from '../store/index.ts'
import { count, digest, ids, requireEffect, snapshot } from './base.ts'

export interface Payment {
  grantId: string
  payer: string
  /** Strict mode is opt-in, all dimensions must have a provable bound. */
  strict?: boolean
  upperBounds?: Record<string, number>
}

export interface UsageReceipt {
  attemptId: string
  receiptRef: string
  units: Record<string, number>
}

interface UsageRecord {
  payer: string
  attemptId: string
  receipt: UsageReceipt | null
  bounds: Record<string, number> | null
  verifyUsage: boolean
}

export interface PendingUsage {
  payer: string
  attemptId: string
  checkUntil: number
  queriesRemaining: number
}

interface Limit {
  maximum: number
  held: number
  used: number
  frozen: boolean
}

interface Totals {
  known: Record<string, number>
  unknown: number
}

const quotas = 'kernel.effects.quotas'
const usage = 'kernel.effects.usage'
const totals = 'kernel.effects.totals'
const unverified = 'kernel.effects.unverifiedUsage'

/** Keep payer and actual destination in one exact grant scope. */
export function paymentResource(payer: string, target: string): string {
  ids(payer, target)
  return 'payment:' + digest([payer, target])
}

function dimensions(units: Record<string, number>) {
  requireEffect(units && !Array.isArray(units) && typeof units === 'object')
  const names = Object.keys(units).sort()
  requireEffect(names.length > 0 && names.length <= 64)
  ids(...names)
  for (const name of names) count(units[name])
  return names
}

/** Independent of delivery status. A received file is not a usage receipt. */
export class UsageBook {
  readonly #db: Store
  readonly #strict: boolean
  readonly #verify?: (receipt: Readonly<UsageReceipt>) => boolean

  constructor(db: Store, enabled: boolean, verify?: (receipt: Readonly<UsageReceipt>) => boolean) {
    this.#db = db
    this.#strict = enabled
    this.#verify = verify
  }

  /** Initial limits are immutable for a billing scope. */
  configure(payer: string, maximum: Record<string, number>): void {
    ids(payer)
    requireEffect(this.#strict, 'UNSUPPORTED_EFFECT')
    const names = dimensions(maximum)
    this.#db.transaction(() => {
      const old = this.#db.get<Record<string, Limit>>(quotas, payer)
      if (old) {
        const original = Object.fromEntries(Object.entries(old).map(([k, v]) => [k, v.maximum]))
        requireEffect(digest(maximum) === digest(original), 'IDEMPOTENCY_CONFLICT')
        return
      }
      const limits = Object.fromEntries(names.map(name =>
        [name, { maximum: maximum[name], used: 0, held: 0, frozen: false }]))
      this.#db.set(quotas, payer, limits)
    })
  }

  limits(payer: string): Record<string, Limit> | undefined {
    return this.#db.get(quotas, payer)
  }

  // Invoked inside the release transaction only. No soft fallback is allowed
  // for a strict payer, including after a restart without the strict adapter.
  reserve(payment: Payment, attemptId: string, checkUntil: number, queriesRemaining: number): void {
    const { payer, upperBounds } = payment
    const limits = this.limits(payer)
    if (payment.strict || limits) {
      requireEffect(payment.strict && this.#strict && upperBounds && limits, 'UNSUPPORTED_EFFECT')
      const names = dimensions(upperBounds)
      requireEffect(digest(names) === digest(Object.keys(limits).sort()), 'UNSUPPORTED_EFFECT')
      for (const key of names) {
        const item = limits[key]
        requireEffect(!item.frozen && upperBounds[key] <= item.maximum - item.used - item.held, 'LIMIT_EXCEEDED')
        item.held += upperBounds[key]
      }
      this.#db.set(quotas, payer, limits)
    }
    requireEffect(!this.#db.get(usage, attemptId), 'IDEMPOTENCY_CONFLICT')
    this.#db.set(usage, attemptId, {
      payer, attemptId, receipt: null, bounds: payment.strict ? upperBounds : null, verifyUsage: !!this.#verify,
    })
    this.#db.set(unverified, attemptId, { payer, attemptId, checkUntil, queriesRemaining })
    const { known, unknown } = this.summary(payer)
    this.#db.set(totals, payer, { known, unknown: count(unknown + 1) })
  }

  pending(payer: string): PendingUsage[] {
    ids(payer)
    return this.#db.list<PendingUsage>(unverified).filter(row => row.payer === payer)
  }

  /** Independent budget: a completed delivery need not include a billing receipt. */
  query(attemptId: string, now: () => number): { attemptId: string, requestId: string } | null {
    ids(attemptId)
    return this.#db.transaction(() => {
      const row = this.#db.get<PendingUsage>(unverified, attemptId)
      if (!row?.queriesRemaining) return null
      if (now() >= row.checkUntil) {
        this.#db.set(unverified, attemptId, { ...row, queriesRemaining: 0 })
        return null
      }
      row.queriesRemaining--
      this.#db.set(unverified, attemptId, row)
      return { attemptId, requestId: digest(['usage', attemptId, row.queriesRemaining]) }
    })
  }

  settle(input: UsageReceipt): boolean {
    const receipt = { attemptId: input.attemptId, receiptRef: input.receiptRef, units: snapshot(input.units) }
    const { attemptId, receiptRef, units } = receipt
    ids(attemptId, receiptRef)
    const names = dimensions(units)
    return this.#db.transaction(() => {
      const record = this.#db.get<UsageRecord>(usage, attemptId)
      requireEffect(record, 'NOT_FOUND')
      if (this.#verify || record.verifyUsage) {
        requireEffect(this.#verify?.(Object.freeze(receipt)) === true, 'UNTRUSTED_RECEIPT')
      }
      if (record.receipt) {
        requireEffect(digest(record.receipt) === digest(receipt), 'IDEMPOTENCY_CONFLICT')
        return false
      }
      if (record.bounds) {
        const limits = this.limits(record.payer)
        requireEffect(limits && digest(names) === digest(Object.keys(limits).sort()), 'UNTRUSTED_RECEIPT')
        for (const key of names) {
          const item = limits[key]
          const reserved = record.bounds[key]
          requireEffect(item.held >= reserved, 'IDEMPOTENCY_CONFLICT')
          item.held -= reserved
          item.used = count(item.used + units[key])
          if (units[key] > reserved) item.frozen = true
        }
        this.#db.set(quotas, record.payer, limits)
      }
      const { known, unknown } = this.summary(record.payer)
      const values = new Map(Object.entries(known))
      for (const key of names) values.set(key, count((values.get(key) ?? 0) + units[key]))
      this.#db.set(totals, record.payer, { known: Object.fromEntries(values), unknown: count(unknown - 1) })
      this.#db.set(usage, attemptId, { ...record, receipt })
      this.#db.delete(unverified, attemptId)
      return true
    })
  }

  summary(payer: string): { known: Record<string, number>, unknown: number, complete: boolean } {
    ids(payer)
    const row = this.#db.get<Totals>(totals, payer) ?? { known: {}, unknown: 0 }
    return { ...row, complete: row.unknown === 0 }
  }
}

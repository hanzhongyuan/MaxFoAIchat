import type { Store } from '../store/index.ts'
import { audit, count, digest, ids, requireEffect } from './base.ts'

export interface EffectReceipt {
  attemptId: string
  effectId: string
  digest: string
  businessKey: string
  /** Immutable evidence reference from a trusted adapter, never a model's statement. */
  receiptRef: string
  outcome: 'confirmed' | 'not_started'
  /** Negative evidence must also exclude later execution by the provider. */
  sealed?: boolean
}

export interface Attempt {
  id: string
  decisionId: string
  effectId: string
  operationId: string
  digest: string
  businessKey: string
  sentAt: number
  state: 'SENT' | 'CONFIRMED' | 'UNKNOWN' | 'VOID'
  receipt: EffectReceipt | null
  resolution: { subject: string, proof: EffectReceipt } | null
  queryCount: number
  queriesRemaining: number
  checkUntil: number
}

const attempts = 'kernel.effects.attempts'
const open = 'kernel.effects.openAttempts'

export class AttemptBook {
  readonly #store: Store
  readonly #now: () => number

  constructor(db: Store, now: () => number) {
    this.#store = db
    this.#now = now
  }

  register(attempt: Attempt): void {
    requireEffect(!this.#store.get(attempts, attempt.decisionId), 'IDEMPOTENCY_CONFLICT')
    this.#store.set(attempts, attempt.decisionId, attempt)
    this.#store.set(open, attempt.decisionId, attempt.decisionId)
  }

  get(decisionId: string): Attempt {
    const attempt = this.#store.get<Attempt>(attempts, decisionId)
    requireEffect(attempt, 'NOT_FOUND')
    return attempt
  }

  pending(): Attempt[] {
    return this.#store.transaction(() => this.#store.list<string>(open).map(id => this.get(id)))
  }

  unknown(decisionId: string): Attempt {
    return this.#store.transaction(() => {
      const attempt = this.get(decisionId)
      if (attempt.state === 'SENT') {
        attempt.state = 'UNKNOWN'
        this.#store.set(attempts, decisionId, attempt)
        audit(this.#store, this.#now(), 'unknown', decisionId)
      }
      return attempt
    })
  }

  /** Budget is consumed durably before querying. Lack of a result proves nothing. */
  query(decisionId: string): { attemptId: string, requestId: string } | null {
    return this.#store.transaction(() => {
      const attempt = this.unknown(decisionId)
      if (attempt.state !== 'UNKNOWN' || !attempt.queriesRemaining) return null
      if (this.#now() >= attempt.checkUntil) {
        attempt.queriesRemaining = 0
        this.#store.set(attempts, decisionId, attempt)
        return null
      }
      attempt.queriesRemaining--
      attempt.queryCount = count(attempt.queryCount + 1)
      this.#store.set(attempts, decisionId, attempt)
      return { attemptId: attempt.id, requestId: digest([attempt.id, attempt.queryCount]) }
    })
  }

  record(decisionId: string, receipt: EffectReceipt, verifiedBy?: string): Attempt {
    ids(receipt.receiptRef)
    const { attemptId, effectId, businessKey, digest: binding, outcome, receiptRef } = receipt
    const proof: EffectReceipt = { attemptId, effectId, businessKey, digest: binding, outcome, receiptRef }
    requireEffect(outcome === 'confirmed' || (outcome === 'not_started' && receipt.sealed === true), 'UNTRUSTED_RECEIPT')
    if (outcome === 'not_started') proof.sealed = true
    return this.#store.transaction(() => {
      const attempt = this.get(decisionId)
      requireEffect(attempt.id === attemptId && attempt.effectId === effectId &&
        attempt.digest === binding && attempt.businessKey === businessKey, 'UNTRUSTED_RECEIPT')
      const newState = outcome === 'confirmed' ? 'CONFIRMED' : 'VOID'
      requireEffect(attempt.state === 'SENT' || attempt.state === 'UNKNOWN' ||
        attempt.state === newState, 'IDEMPOTENCY_CONFLICT')
      const prior = verifiedBy ? attempt.resolution?.proof : attempt.receipt
      if (prior) {
        requireEffect(digest(prior) === digest(proof), 'IDEMPOTENCY_CONFLICT')
        return attempt
      }
      // Keep the human verification and the actual provider receipt separate.
      if (verifiedBy) attempt.resolution = { subject: verifiedBy, proof }
      else attempt.receipt = proof
      attempt.state = newState
      attempt.queriesRemaining = 0
      this.#store.set(attempts, decisionId, attempt)
      this.#store.delete(open, decisionId)
      audit(this.#store, this.#now(), verifiedBy ? 'evidence' : 'receipt', [decisionId, receiptRef])
      return attempt
    })
  }
}

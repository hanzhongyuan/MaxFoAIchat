import { randomUUID } from 'node:crypto'
import type { Store } from '../store/index.ts'
import { count, digest, ids, requireDurableBoundary, requireEffect } from './base.ts'

export interface Branch {
  participant: string
  branch: string
  rev: number
}

export type DecisionState = 'PREPARED' | 'ABORTED' | 'RELEASED_TO_SEND'

export interface BranchMessage extends Branch {
  decisionId: string
  digest: string
  state: DecisionState
}

export interface BranchRecord extends BranchMessage {
  receiptId: string
  reservation: string | null
}

const branches = 'kernel.effects.branches'
const holds = 'kernel.effects.holds'

export function branchKey(branch: Branch): string {
  ids(branch.participant, branch.branch)
  count(branch.rev)
  return digest([branch.participant, branch.branch, branch.rev])
}

/** The verifier checks previously authenticated authority evidence locally.
 * Never infer an abort from the participant's clock or a network timeout. */
export class DecisionParticipant {
  readonly #db: Store
  readonly #participant: string
  readonly #verify: (evidence: Readonly<BranchMessage>) => boolean
  readonly #simulation: boolean

  constructor(store: Store, participant: string, verify: (evidence: Readonly<BranchMessage>) => boolean,
    options: { simulation?: boolean } = {}) {
    ids(participant)
    this.#db = store
    this.#participant = participant
    this.#verify = verify
    this.#simulation = options.simulation === true
  }

  apply(message: BranchMessage, reservation?: string): BranchRecord {
    requireDurableBoundary(this.#db, this.#simulation)
    const { participant, branch, rev, decisionId, digest: binding, state } = message
    const msg = Object.freeze({ participant, branch, rev, decisionId, digest: binding, state })
    ids(decisionId, binding)
    requireEffect(participant === this.#participant && this.#verify(msg) === true, 'UNTRUSTED_RECEIPT')
    requireEffect(state === 'PREPARED' || state === 'ABORTED' || state === 'RELEASED_TO_SEND')
    const key = digest([decisionId, branchKey(msg)])
    return this.#db.transaction(() => {
      const old = this.#db.get<BranchRecord>(branches, key)
      if (old) {
        requireEffect(old.digest === binding, 'IDEMPOTENCY_CONFLICT')
        // Both terminal records are immutable, including abort-before-prepare.
        if (old.state !== 'PREPARED') return old
        if (state === 'PREPARED') {
          requireEffect(reservation === old.reservation, 'IDEMPOTENCY_CONFLICT')
          return old
        }
      }
      const record: BranchRecord = {
        ...msg, receiptId: old?.receiptId ?? randomUUID(), reservation: old?.reservation ?? null,
      }
      if (state === 'PREPARED') {
        requireEffect(reservation)
        ids(reservation)
        const holdKey = digest([participant, reservation])
        requireEffect(!this.#db.get(holds, holdKey), 'PENDING_REVIEW')
        this.#db.set(holds, holdKey, key)
        record.reservation = reservation
      } else if (state === 'ABORTED') {
        if (old?.reservation) {
          const holdKey = digest([participant, old.reservation])
          requireEffect(this.#db.get(holds, holdKey) === key, 'IDEMPOTENCY_CONFLICT')
          this.#db.delete(holds, holdKey)
          record.reservation = null
        }
      } else {
        // A committed branch retains its one-shot claim. A sender may not
        // allocate it again, even when the final response was lost.
        requireEffect(old?.reservation, 'RECEIPTS_INCOMPLETE')
      }
      this.#db.set(branches, key, record)
      return record
    })
  }

  reserved(resource: string): boolean {
    return !!this.#db.get(holds, digest([this.#participant, resource]))
  }
}

import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { fingerprint, required } from './identity.ts'

export type ProgressKind = 'milestone' | 'wait' | 'exception' | 'finished' | 'receipt' | 'periodic'
export interface ProgressFact {
  workId: string
  factId: string
  revision: number
  kind: ProgressKind
  /** Safe, structured status only. Exclude source names and paths. */
  status: string
  detail?: string
  resultRef?: string
}
export type Visibility = 'none' | 'status' | 'detail'
export interface ProgressOptions {
  audiences: (fact: Readonly<ProgressFact>) => readonly string[]
  visibility: (fact: Readonly<ProgressFact>, audience: string) => Visibility
  now?: () => number
}
export type DeliveryState = 'ready' | 'checking' | 'sent' | 'withheld'
export interface Report extends ProgressFact {
  id: string
  audience: string
  time: number
  state: DeliveryState
  attempts: number
  receipt?: string
}

interface Delivery {
  id: string
  source: string
  audience: string
  time: number
  state: DeliveryState
  attempts: number
  visibility: Visibility
  receipt?: string
}

const facts = 'harness.runtime.progress.facts'
const deliveries = 'harness.runtime.progress.deliveries'
const schedule = 'harness.runtime.progress.last'

/** Transactional outbox. Record inside the caller's checkpoint transaction. Dispatch only after commit. */
class BuiltinProgressManager {
  readonly #db: Store
  readonly #opts: ProgressOptions
  readonly #clock: () => number

  constructor(store: Store, options: ProgressOptions) {
    this.#db = store
    this.#opts = options
    this.#clock = options.now ?? Date.now
  }

  record(fact: ProgressFact, intervalMs = 0): string[] {
    if (!Number.isSafeInteger(fact.revision) || fact.revision < 1 || !Number.isFinite(intervalMs) || intervalMs < 0) {
      throw new Error('Invalid report revision or interval')
    }
    const source = fingerprint([required(fact.workId), required(fact.factId), fact.revision, fact.kind])
    return this.#db.transaction(() => {
      const previous = this.#db.get<ProgressFact>(facts, source)
      if (previous) {
        if (fingerprint(previous) !== fingerprint(fact)) throw new Error('Conflicting progress fact')
        return []
      }
      const now = this.#clock()
      const ids: string[] = []
      this.#db.set(facts, source, fact)
      for (const audience of new Set(this.#opts.audiences(structuredClone(fact)))) {
        const visibility = this.#opts.visibility(structuredClone(fact), required(audience))
        if (visibility !== 'detail' && visibility !== 'status') continue
        const key = JSON.stringify([fact.workId, audience])
        const last = this.#db.get<number>(schedule, key)
        if (fact.kind === 'periodic' && last !== undefined && now - last < intervalMs) continue
        const id = fingerprint([source, audience])
        this.#db.set<Delivery>(deliveries, id, {
          id, source, audience, time: now, state: 'ready', attempts: 0, visibility,
        })
        this.#db.set(schedule, key, now)
        ids.push(id)
      }
      return ids
    })
  }

  #view(row: Delivery): Report | undefined {
    const fact = this.#db.get<ProgressFact>(facts, row.source)
    if (!fact || row.state === 'withheld') return
    const current = this.#opts.visibility(structuredClone(fact), row.audience)
    if (current !== 'detail' && current !== 'status') return
    const { workId, factId, revision, kind, status } = fact
    const { id, audience, time, state, attempts, receipt } = row
    const display = { workId, factId, revision, kind, status, id, audience, time, state, attempts }
    if (row.visibility === 'detail' && current === 'detail') {
      return { ...display, detail: fact.detail, resultRef: fact.resultRef, receipt }
    }
    return display
  }

  list(audience: string, workId?: string) {
    const reports: Report[] = []
    for (const row of this.#db.list<Delivery>(deliveries)) {
      if (row.audience !== audience) continue
      const view = this.#view(row)
      if (view && (workId === undefined || view.workId === workId)) reports.push(view)
    }
    return reports
  }

  /** A crash between claiming and receipt remains checking. Never guess whether a network send happened. */
  async deliver(id: string, send: (report: Report) => Promise<string | undefined>): Promise<DeliveryState> {
    const inOuterTransaction = this.#db.inTransaction === true
    const claim = this.#db.transaction(() => {
      const row = this.#db.get<Delivery>(deliveries, id)
      if (!row) throw new Error('Unknown report')
      if (row.state !== 'ready') return { state: row.state }
      if (inOuterTransaction) throw new Error('Cannot deliver a progress report inside an outer transaction')
      const view = this.#view(row)
      if (view) {
        row.state = 'checking'
        row.attempts++
        if (view.detail === undefined && view.resultRef === undefined) row.visibility = 'status'
      } else {
        row.state = 'withheld'
      }
      this.#db.set(deliveries, id, row)
      return { state: row.state, view: view && { ...view, attempts: row.attempts, state: row.state } }
    })
    if (!claim.view) return claim.state
    let receipt: string | undefined
    try { receipt = await send(claim.view) } catch { return 'checking' }
    return receipt ? this.reconcile(id, { received: receipt }) : 'checking'
  }

  /** Only explicit proof of non-delivery makes a retry eligible. */
  reconcile(id: string, proof: { received: string } | { notSent: string; attempt: number }): DeliveryState {
    return this.#db.transaction(() => {
      const row = this.#db.get<Delivery>(deliveries, id)
      if (!row) throw new Error('Unknown report')
      if (row.state !== 'checking') return row.state
      if ('received' in proof) {
        row.receipt = required(proof.received)
        row.state = 'sent'
      } else {
        if (proof.attempt !== row.attempts) return row.state
        required(proof.notSent)
        row.state = this.#view(row) ? 'ready' : 'withheld'
      }
      this.#db.set(deliveries, id, row)
      return row.state
    })
  }
}

export type ProgressManager = BuiltinProgressManager
export const ProgressManager = harnessClass('ProgressManager', BuiltinProgressManager, import.meta.url)

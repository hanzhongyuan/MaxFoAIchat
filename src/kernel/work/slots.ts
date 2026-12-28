import type { Store } from '../store/index.ts'
import { hash, id, positive, requireWork } from './base.ts'

export interface SlotOptions {
  name?: string
  capacity?: number
  concurrency?: number
  maxPending?: number
  /** Recheck eligibility before admitting a waiting batch. */
  eligible?: (batch: Readonly<SlotBatch>) => boolean
}

export interface SlotBatch {
  batchId: string
  members: string[]
  priority?: number
  /** Holders proven able to finish independently of the new batch. */
  independent?: string[]
  /** Only safe after persisting a continuation and fencing the holder in this transaction. */
  surrender?: string[]
}
export type SlotDecision = 'admitted' | 'queued' | 'released'
interface Holder { member: string; batchId: string; callId?: string }
interface QueueItem { batch: SlotBatch; seq: number }
interface State {
  capacity: number
  concurrency: number
  seq: number
  active: Holder[]
  queue: QueueItem[]
}
interface Admission { digest: string; decision: SlotDecision }

const POOLS = 'kernel.work.pools'
const ADMISSIONS = 'kernel.work.batches'

/**
 * This is the allocation primitive. The scheduler verifies dependency closures,
 * permissions and checkpoints, then changes its plan in the same Store transaction.
 * An allocated member need not occupy an execution slot.
 */
export class SlotPool {
  readonly store: Store
  readonly name: string
  readonly capacity: number
  readonly concurrency: number
  readonly #maxPending: number
  readonly #eligible: (batch: Readonly<SlotBatch>) => boolean

  constructor(store: Store, options: SlotOptions = {}) {
    this.store = store
    this.name = id(options.name ?? 'local')
    this.capacity = positive(options.capacity ?? 200)
    this.concurrency = positive(options.concurrency ?? Math.min(16, this.capacity))
    requireWork(this.concurrency <= this.capacity, 'BAD_CONCURRENCY')
    this.#maxPending = positive(options.maxPending ?? 10000)
    this.#eligible = options.eligible ?? (() => true)
  }

  #key(batch: string) { return JSON.stringify([this.name, batch]) }

  #load(): State {
    const s = this.store.get<State>(POOLS, this.name) ?? {
      capacity: this.capacity, concurrency: this.concurrency, seq: 0, active: [], queue: [],
    }
    requireWork(this.capacity === s.capacity && this.concurrency === s.concurrency, 'POOL_CONFIGURATION_CHANGED')
    return s
  }

  #setDecision(batchId: string, decision: SlotDecision) {
    const key = this.#key(batchId)
    const a = this.store.get<Admission>(ADMISSIONS, key)
    requireWork(a, 'MISSING_ADMISSION')
    this.store.set(ADMISSIONS, key, { ...a, decision })
  }

  #drop(s: State, member: string, callId?: string) {
    const old = s.active.find(m => m.member === member)
    requireWork(old && old.callId === callId, 'STALE_HOLDER')
    s.active = s.active.filter(m => m !== old)
    if (!s.active.some(m => m.batchId === old.batchId)) this.#setDecision(old.batchId, 'released')
  }

  #fill(s: State) {
    // Order by priority plus age. Smaller eligible batches can use holes.
    const rank = (q: QueueItem) => (q.batch.priority ?? 0) + Math.floor((s.seq - q.seq) / 10)
    s.queue.sort((a, b) => rank(b) - rank(a) || a.seq - b.seq)
    s.queue = s.queue.filter(({ batch }) => {
      if (s.active.length + batch.members.length > this.capacity || this.#eligible(structuredClone(batch)) !== true) return true
      s.active.push(...batch.members.map(member => ({ member, batchId: batch.batchId })))
      this.#setDecision(batch.batchId, 'admitted')
      return false
    })
  }

  request(batch: SlotBatch): SlotDecision {
    return this.store.transaction(() => {
      const key = this.#key(id(batch.batchId))
      const digest = hash(batch)
      const prior = this.store.get<Admission>(ADMISSIONS, key)
      if (prior) {
        requireWork(prior.digest === digest, 'BATCH_CONFLICT')
        return prior.decision
      }
      const s = this.#load()
      const wanted = batch.members.map(id)
      requireWork(wanted.length && wanted.length <= this.capacity, 'BATCH_TOO_LARGE')
      requireWork(Number.isSafeInteger(batch.priority ?? 0), 'INVALID_PRIORITY')
      const known = new Set([...s.active.map(m => m.member), ...s.queue.flatMap(q => q.batch.members)])
      requireWork(new Set(wanted).size === wanted.length && wanted.every(m => !known.has(m)), 'DUPLICATE_MEMBER')
      for (const member of batch.surrender ?? []) this.#drop(s, member)
      const shortage = s.active.length + wanted.length - this.capacity
      if (shortage > 0) {
        requireWork(batch.independent, 'DEPENDENCIES_UNKNOWN')
        const allowed = new Set(batch.independent)
        requireWork(s.active.filter(m => allowed.has(m.member)).length >= shortage, 'CAPACITY_DEADLOCK')
      }
      // The proposed plan has priority over its own released parent slots.
      const admit = shortage <= 0 && this.#eligible(structuredClone(batch)) === true
      const decision = admit ? 'admitted' : 'queued'
      this.store.set(ADMISSIONS, key, { digest, decision })
      if (admit) s.active.push(...wanted.map(member => ({ member, batchId: batch.batchId })))
      else {
        requireWork(s.queue.reduce((n, q) => n + q.batch.members.length, 0) + wanted.length <= this.#maxPending, 'BACKLOG_FULL')
        s.queue.push({ batch, seq: ++s.seq })
      }
      this.store.set(POOLS, this.name, s)
      return decision
    })
  }

  start(member: string, callId: string) {
    this.store.transaction(() => {
      const s = this.#load()
      const holder = s.active.find(m => m.member === member)
      requireWork(holder && !holder.callId, 'NOT_AVAILABLE')
      requireWork(s.active.filter(m => m.callId).length < this.concurrency, 'EXECUTION_BUSY')
      holder.callId = id(callId)
      this.store.set(POOLS, this.name, s)
    })
  }

  release(member: string, callId?: string) {
    this.store.transaction(() => {
      const s = this.#load()
      this.#drop(s, member, callId)
      this.#fill(s)
      this.store.set(POOLS, this.name, s)
    })
  }

  recheck() {
    this.store.transaction(() => {
      const s = this.#load()
      this.#fill(s)
      this.store.set(POOLS, this.name, s)
    })
  }

  inspect() {
    const s = this.#load()
    return {
      admitted: s.active.map(m => m.member),
      running: s.active.filter(m => m.callId).map(m => m.member),
      pending: s.queue.map(q => q.batch.batchId),
      available: this.capacity - s.active.length,
    }
  }
}

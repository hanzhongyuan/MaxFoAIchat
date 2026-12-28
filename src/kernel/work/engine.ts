import { randomUUID } from 'node:crypto'
import type { Store } from '../store/index.ts'
import { hash, id, positive, requireWork, snapshot } from './base.ts'
import { SlotPool } from './slots.ts'

export interface WorkRequest {
  domain: string
  requestId: string
  input: unknown
  source?: string
  origin?: 'direct' | 'review' | 'observer' | 'echo'
  /** Absolute job deadline. A new physical call never refreshes it. */
  deadline?: number
  inputVersion?: string
  grantRev?: string
}

export interface Condition {
  id: string
  kind: string
  operationId?: string
  responder?: string
  /** Stored for later dispatch by operation id. Never calls a service in a transaction. */
  child?: unknown
}

export interface Evidence {
  operationId?: string
  responder?: string
  origin?: 'direct' | 'observer' | 'echo' | 'ack'
}

export interface WaitPoint {
  planRev: string
  step: string
  version: string
  inputDigest: string
  state: unknown
}

export interface Waiting {
  rev: number
  conditions: Condition[]
  answers: { id: string; value: unknown }[]
  point?: WaitPoint
}

export type WorkStatus = 'ready' | 'running' | 'waiting' | 'failed' | 'completed' | 'cancelled' | 'expired'
export interface WorkRecord {
  workRef: string
  domain: string
  requestId: string
  source: string
  input: unknown
  inputVersion: string
  grantRev: string
  createdAt: number
  deadline?: number
  status: WorkStatus
  revision: number
  waitRev: number
  attempt: number
  waiting?: Waiting
  result?: unknown
  reason?: string
}

export interface CallTicket {
  workRef: string
  callId: string
  attempt: number
  expiresAt: number
  planRev: string
  waitRev: number
}

export interface ChildDispatch {
  workRef: string
  waitRev: number
  id: string
  operationId: string
  input: unknown
  deadline?: number
}

export type WorkAction = 'accept' | 'read' | 'claim' | 'execute' | 'checkpoint' | 'receipt'
  | 'dispatch' | 'cancel' | 'recover' | 'retry' | 'suspend' | 'complete' | 'fail' | 'cleanup'

export interface WorkOptions {
  now?: () => number
  /** Synchronous host policy. Check the current writer generation and grants. */
  authorize?: (action: WorkAction, work: Readonly<WorkRecord>, detail?: unknown) => boolean
  slots?: SlotPool
  callTimeoutMs?: number
  maxAttempts?: number
}

interface EarlyAnswer { condition: Condition; value: unknown; late?: boolean }
const JOBS = 'kernel.work.jobs'
const REQUESTS = 'kernel.work.requests'
const CALLS = 'kernel.work.calls'
const INBOX = 'kernel.work.early'
const ANSWERS = 'kernel.work.answers'
const OUTBOX = 'kernel.work.dispatch'
const POSITIONS = 'kernel.work.child-positions'

function position(workRef: string, rev: number, condition: string) {
  return JSON.stringify([workRef, rev, condition])
}

function checkCondition(c: Condition) {
  id(c.id)
  id(c.kind)
  if (c.operationId !== undefined) id(c.operationId)
  if (c.responder !== undefined) id(c.responder)
  if (c.child !== undefined) requireWork(c.operationId, 'CHILD_NEEDS_OPERATION')
}
function matches(c: Condition, evidence: Evidence): boolean {
  return (evidence.origin ?? 'direct') === 'direct'
    && c.operationId === evidence.operationId && c.responder === evidence.responder
}
function terminal(w: WorkRecord): boolean {
  return ['completed', 'cancelled', 'expired'].includes(w.status)
}

/** Host-facing service. Hand plugins bound methods, never the Store or a raw ticket. */
export class WorkEngine {
  readonly store: Store
  readonly now: () => number
  readonly #allow: NonNullable<WorkOptions['authorize']>
  readonly #timeout: number
  readonly #attempts: number
  readonly #slots: SlotPool
  readonly #abort = new Map<string, AbortController>()

  constructor(store: Store, options: WorkOptions = {}) {
    this.store = store
    this.now = options.now ?? Date.now
    this.#allow = options.authorize ?? (() => true)
    this.#timeout = Math.min(30000, positive(options.callTimeoutMs ?? 30000))
    this.#attempts = positive(options.maxAttempts ?? 1000)
    this.#slots = options.slots ?? new SlotPool(store)
    requireWork(this.#slots.store === store, 'SPLIT_TRANSACTION')
  }

  #read(ref: string): WorkRecord {
    const job = this.store.get<WorkRecord>(JOBS, id(ref))
    requireWork(job, 'WORK_NOT_FOUND')
    return job
  }

  #guard(action: WorkAction, job: WorkRecord, detail?: unknown) {
    requireWork(this.#allow(action, structuredClone(job), structuredClone(detail)) === true, 'WORK_DENIED')
  }

  #save(job: WorkRecord) {
    job.revision++
    this.store.set(JOBS, job.workRef, job)
    return job
  }

  get(workRef: string): WorkRecord {
    const job = this.#read(workRef)
    this.#guard('read', job)
    return job
  }

  accept(request: WorkRequest): WorkRecord {
    const origin = request.origin ?? 'direct'
    requireWork(origin === 'direct' || origin === 'review', 'NOT_AN_INSTRUCTION')
    const source = id(request.source ?? 'local')
    const key = JSON.stringify([id(request.domain), source, id(request.requestId)])
    const input = snapshot(request.input)
    const version = id(request.inputVersion ?? '1')
    const grant = id(request.grantRev ?? 'local')
    if (request.deadline !== undefined) positive(request.deadline)
    const digest = hash([input, version, grant, request.deadline ?? null])
    return this.store.transaction(() => {
      const prior = this.store.get<{ workRef: string; digest: string }>(REQUESTS, key)
      if (prior) {
        const work = this.get(prior.workRef)
        requireWork(prior.digest === digest, 'REQUEST_CONFLICT')
        return work
      }
      const now = this.now()
      requireWork(!request.deadline || request.deadline > now, 'WORK_EXPIRED')
      const work: WorkRecord = {
        workRef: randomUUID(), requestId: request.requestId, source, domain: request.domain,
        input, inputVersion: version, grantRev: grant, createdAt: now,
        status: 'ready', revision: 0, attempt: 0, waitRev: 0,
      }
      if (request.deadline !== undefined) work.deadline = request.deadline
      this.#guard('accept', work)
      this.store.set(REQUESTS, key, { workRef: work.workRef, digest })
      return this.#save(work)
    })
  }

  claim(workRef: string, planRev = '1'): CallTicket {
    return this.store.transaction(() => {
      const w = this.#read(workRef)
      this.#guard('claim', w, planRev)
      requireWork(w.status === 'ready', 'WORK_NOT_READY')
      requireWork(w.attempt < this.#attempts, 'ATTEMPT_LIMIT')
      const now = this.now()
      const expiresAt = Math.min(now + this.#timeout, w.deadline ?? Infinity)
      requireWork(expiresAt > now, 'WORK_EXPIRED')
      const ticket: CallTicket = {
        workRef, callId: randomUUID(), planRev: id(planRev),
        attempt: ++w.attempt, waitRev: w.waitRev, expiresAt,
      }
      // The nested allocations roll back with the claim on any error.
      requireWork(this.#slots.inspect().available > 0, 'WORK_BUSY')
      requireWork(this.#slots.request({ batchId: ticket.callId, members: [workRef], independent: [] }) === 'admitted', 'WORK_BUSY')
      this.#slots.start(workRef, ticket.callId)
      w.status = 'running'
      this.#save(w)
      this.store.set(CALLS, workRef, ticket)
      return Object.freeze(ticket)
    })
  }

  #active(ticket: CallTicket, action: WorkAction): WorkRecord {
    const w = this.#read(ticket.workRef)
    const saved = this.store.get<CallTicket>(CALLS, w.workRef)
    requireWork(w.status === 'running' && saved && hash(saved) === hash(ticket), 'STALE_CALL')
    this.#guard(action, w, ticket)
    requireWork(saved.expiresAt > this.now(), 'CALL_EXPIRED')
    return w
  }

  /** For small synchronous local writes only. A rejected write cannot advance the work. */
  commit<T>(ticket: CallTicket, save: () => T): T {
    return this.store.transaction(() => {
      this.#active(ticket, 'checkpoint')
      const result = save()
      this.#active(ticket, 'checkpoint')
      return result
    })
  }

  /** Reclamation does not confer permission to run or forget any work or receipt. */
  cleanup<T>(workRef: string, clear: () => T): T {
    return this.store.transaction(() => {
      const job = this.#read(workRef)
      this.#guard('cleanup', job)
      requireWork(terminal(job), 'WORK_STILL_ACTIVE')
      return clear()
    })
  }

  check(ticket: CallTicket) {
    return this.#active(ticket, 'execute')
  }

  /** Call in the same transaction as the step result that consumed the wait. */
  consumeWait(ticket: CallTicket, rev: number) {
    this.store.transaction(() => {
      const w = this.#active(ticket, 'checkpoint')
      requireWork(w.waiting?.rev === rev, 'STALE_WAIT')
      delete w.waiting
      this.#save(w)
    })
  }

  signal(ticket: CallTicket): AbortSignal {
    this.check(ticket)
    let c = this.#abort.get(ticket.callId)
    if (!c) this.#abort.set(ticket.callId, c = new AbortController())
    return c.signal
  }

  #release(ticket: CallTicket) {
    this.#slots.release(ticket.workRef, ticket.callId)
    this.store.delete(CALLS, ticket.workRef)
  }

  #closeSignal(callId: string) {
    const controller = this.#abort.get(callId)
    this.#abort.delete(callId)
    controller?.abort()
  }

  #clearPending(w: WorkRecord) {
    for (const c of w.waiting?.conditions ?? []) {
      this.store.delete(OUTBOX, position(w.workRef, w.waitRev, c.id))
    }
  }

  complete(ticket: CallTicket, result: unknown): WorkRecord {
    const final = snapshot(result)
    const job = this.store.transaction(() => {
      const w = this.#active(ticket, 'complete')
      w.status = 'completed'
      w.result = final
      delete w.waiting
      this.#release(ticket)
      return this.#save(w)
    })
    this.#closeSignal(ticket.callId)
    return job
  }

  fail(ticket: CallTicket, reason: string): WorkRecord {
    const job = this.store.transaction(() => {
      const w = this.#active(ticket, 'fail')
      w.status = 'failed'
      w.reason = id(reason)
      this.#release(ticket)
      return this.#save(w)
    })
    this.#closeSignal(ticket.callId)
    return job
  }

  retry(ref: string, revision: number): WorkRecord {
    return this.store.transaction(() => {
      const w = this.#read(ref)
      this.#guard('retry', w)
      requireWork(w.status === 'failed' && revision === w.revision, 'STALE_RETRY')
      requireWork(!w.deadline || this.now() < w.deadline, 'WORK_EXPIRED')
      delete w.reason
      w.status = 'ready'
      return this.#save(w)
    })
  }

  /** Receipts may beat the transaction committing their matching wait. */
  early(ticket: CallTicket, condition: Condition, value: unknown, proof: Evidence = {}) {
    const c = snapshot(condition)
    checkCondition(c)
    requireWork(c.operationId, 'EARLY_NEEDS_OPERATION')
    requireWork(matches(c, proof), 'WRONG_RESPONDER')
    const answer = { condition: c, value: snapshot(value) }
    this.store.transaction(() => {
      const w = this.#active(ticket, 'execute')
      this.#guard('receipt', w, { condition: c, value, proof })
      const key = position(ticket.callId, w.waitRev + 1, c.id)
      const prev = this.store.get<EarlyAnswer>(INBOX, key)
      requireWork(!prev || hash(prev) === hash(answer), 'RECEIPT_CONFLICT')
      if (!prev) this.store.set(INBOX, key, answer)
    })
  }

  suspend(ticket: CallTicket, conditions: Condition[], point?: WaitPoint): WorkRecord {
    const waiting: Waiting = { rev: ticket.waitRev + 1, conditions: snapshot(conditions), answers: [] }
    if (point !== undefined) {
      requireWork(ticket.planRev === point.planRev, 'STALE_PLAN')
      waiting.point = snapshot(point)
    }
    requireWork(conditions.length && conditions.length <= 128, 'INVALID_WAITS')
    requireWork(new Set(conditions.map(c => c.id)).size === conditions.length, 'DUPLICATE_WAIT')
    for (const c of conditions) checkCondition(c)
    const job = this.store.transaction(() => {
      const w = this.#active(ticket, 'suspend')
      w.waiting = waiting
      w.waitRev = waiting.rev
      for (const c of waiting.conditions) {
        const key = position(w.workRef, w.waitRev, c.id)
        const inboxKey = position(ticket.callId, w.waitRev, c.id)
        const early = this.store.get<EarlyAnswer>(INBOX, inboxKey)
        if (c.child !== undefined) {
          const op = JSON.stringify([w.domain, c.operationId])
          requireWork(this.store.get(POSITIONS, op) === undefined, 'CHILD_OPERATION_REUSED')
          this.store.set(POSITIONS, op, key)
        }
        if (early) {
          requireWork(hash(c) === hash(early.condition), 'EARLY_CONDITION_CONFLICT')
          this.#guard('receipt', w, { condition: c, value: early.value })
          waiting.answers.push({ id: c.id, value: early.value })
          this.store.set(ANSWERS, key, early)
          this.store.delete(INBOX, inboxKey)
        } else if (c.child !== undefined) {
          const item: ChildDispatch = {
            workRef: w.workRef, waitRev: w.waitRev, id: c.id,
            operationId: c.operationId!, input: c.child,
          }
          if (w.deadline) item.deadline = w.deadline
          this.store.set(OUTBOX, key, item)
        }
      }
      w.status = waiting.answers.length === waiting.conditions.length ? 'ready' : 'waiting'
      this.#release(ticket)
      return this.#save(w)
    })
    this.#closeSignal(ticket.callId)
    return job
  }

  /** A child may be redelivered. Accept it using operationId as the stable requestId. */
  pendingChildren(): ChildDispatch[] {
    requireWork(!this.store.inTransaction, 'TRANSACTION_ACTIVE')
    return this.store.list<ChildDispatch>(OUTBOX).filter(child => {
      const job = this.#read(child.workRef)
      return job.status === 'waiting' && job.waitRev === child.waitRev
        && (!job.deadline || this.now() < job.deadline)
        && this.#allow('dispatch', job, structuredClone(child)) === true
    })
  }

  /**
   * One-shot handoff for jobs that cannot blindly be dispatched again. Commit
   * the claim first. A crash after this point requires a reply or reconciliation.
   */
  takeChild(workRef: string, rev: number, conditionId: string): ChildDispatch | undefined {
    requireWork(!this.store.inTransaction, 'TRANSACTION_ACTIVE')
    return this.store.transaction(() => {
      const key = position(workRef, rev, conditionId)
      const w = this.#read(workRef)
      const child = this.store.get<ChildDispatch>(OUTBOX, key)
      if (!child || w.status !== 'waiting' || w.waitRev !== rev) return undefined
      this.#guard('dispatch', w, child)
      requireWork(!w.deadline || this.now() < w.deadline, 'WORK_EXPIRED')
      this.store.delete(OUTBOX, key)
      this.store.set(POSITIONS, JSON.stringify([w.domain, child.operationId]), { key, claimedAt: this.now() })
      return child
    })
  }

  /** Return true only for a newly accepted answer. A replay cannot overwrite evidence. */
  receipt(workRef: string, rev: number, conditionId: string, value: unknown, proof: Evidence = {}): boolean {
    const answer = snapshot(value)
    return this.store.transaction(() => {
      const w = this.#read(workRef)
      const key = position(workRef, rev, conditionId)
      const waiting = w.waiting
      const c = waiting?.conditions.find(x => x.id === conditionId)
      if (!waiting || waiting.rev !== rev || !c || !matches(c, proof)) return false
      this.#guard('receipt', w, { condition: c, proof, value: answer })
      const previous = this.store.get<EarlyAnswer>(ANSWERS, key)
      if (previous) {
        requireWork(hash(previous.value) === hash(answer), 'RECEIPT_CONFLICT')
        return false
      }
      if (w.status !== 'waiting' || (w.deadline && this.now() >= w.deadline)) {
        // Keep a late result for reconciliation. It cannot reactivate the job.
        this.store.set(ANSWERS, key, { condition: c, value: answer, late: true })
        return false
      }
      waiting.answers.push({ id: c.id, value: answer })
      this.store.set(ANSWERS, key, { condition: c, value: answer })
      this.store.delete(OUTBOX, key)
      if (waiting.answers.length === waiting.conditions.length) w.status = 'ready'
      this.#save(w)
      return true
    })
  }

  evidence(workRef: string, rev: number, conditionId: string) {
    this.get(workRef)
    const answer = this.store.get<EarlyAnswer>(ANSWERS, position(workRef, rev, conditionId))
    return answer && { value: answer.value, late: answer.late === true }
  }

  cancel(workRef: string, reason = 'cancelled', expectedRevision?: number): WorkRecord {
    let call: CallTicket | undefined
    const job = this.store.transaction(() => {
      const w = this.#read(workRef)
      this.#guard('cancel', w)
      if (terminal(w)) return w
      requireWork(expectedRevision === undefined || w.revision === expectedRevision, 'STALE_CANCEL')
      call = this.store.get<CallTicket>(CALLS, workRef)
      if (call) this.#release(call)
      this.#clearPending(w)
      w.status = 'cancelled'
      w.reason = id(reason)
      return this.#save(w)
    })
    if (call) this.#closeSignal(call.callId)
    return job
  }

  /** No wall-clock guess of a dead writer. Only the persisted deadline can expire a claim. */
  recover(workRef: string): WorkRecord {
    let call: CallTicket | undefined
    const result = this.store.transaction(() => {
      const w = this.#read(workRef)
      this.#guard('recover', w)
      if (terminal(w)) return w
      const current = this.store.get<CallTicket>(CALLS, workRef)
      const now = this.now()
      if (w.deadline && now >= w.deadline) {
        w.status = 'expired'
        w.reason = 'WORK_EXPIRED'
      } else if (current && current.expiresAt <= now) {
        // Explicit retry is required. External effects are reconciled separately.
        w.status = 'failed'
        w.reason = 'CALL_EXPIRED'
      } else return w
      if (current) this.#release(call = current)
      this.#clearPending(w)
      return this.#save(w)
    })
    if (call) this.#closeSignal(call.callId)
    return result
  }

  /** Returns only the caller's visible resumable work. Does not start it. */
  scan(): WorkRecord[] {
    return this.store.list<WorkRecord>(JOBS)
      .filter(w => !terminal(w) && this.#allow('read', structuredClone(w)) === true)
      .map(w => this.recover(w.workRef))
      .filter(w => !terminal(w))
  }
}

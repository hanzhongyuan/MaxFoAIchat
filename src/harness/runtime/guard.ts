import type { Store } from '../../kernel/store/index.ts'
import { harnessClass, harnessFunction } from '../parts/index.ts'
import { fingerprint, required } from './identity.ts'
import { ApprovalWait } from './approval-wait.ts'

export interface RunLimits {
  models: number
  tools: number
  activeMs: number
}

export interface BudgetPlan {
  batches: Array<{ id: string; limits: RunLimits }>
  window: RunLimits
  deadline?: number
}

export type AttemptKind = 'model' | 'compression' | 'embedding' | 'tool'
export interface WindowRef { workId: string; batchId: string; runId: string }
type Counter = { limits: RunLimits; used: RunLimits }
interface BudgetState {
  plan: BudgetPlan
  work: Counter
  batches: Array<Counter & { id: string }>
  runs: Array<Counter & { id: string; batchId: string; startedAt: number; reservedMs: number; closed: boolean }>
}

export interface AttemptDecision {
  allowed: boolean
  /** Only a fresh admission permits transmission. */
  send: boolean
  reason?: 'deadline' | 'active' | 'model-limit' | 'tool-limit' | 'closed' | 'released'
}

const budgets = 'harness.runtime.budgets'
const attempts = 'harness.runtime.attempts'
const zero = (): RunLimits => ({ models: 0, tools: 0, activeMs: 0 })
const units = ['models', 'tools', 'activeMs'] as const
const fieldFor = (kind: AttemptKind) => kind === 'tool' ? 'tools' : 'models'

function validate(limits: RunLimits) {
  if (units.some(k => !Number.isSafeInteger(limits[k]) || limits[k] < 0) || !limits.activeMs) {
    throw new RangeError('Invalid execution limits')
  }
}

function total(plan: BudgetPlan) {
  if (!plan.batches.length) throw new Error('Empty plan')
  if (plan.deadline !== undefined && !Number.isSafeInteger(plan.deadline)) throw new RangeError('Invalid deadline')
  validate(plan.window)
  const sum = zero()
  const known = new Set<string>()
  for (const { id, limits } of plan.batches) {
    if (known.has(required(id))) throw new Error('Duplicate batch')
    known.add(id)
    validate(limits)
    for (const k of units) sum[k] += limits[k]
  }
  validate(sum)
  return sum
}

function builtinSingleWindow(limits: Partial<RunLimits> = {}, deadline?: number): BudgetPlan {
  const window = { models: 30, tools: 100, activeMs: 1_800_000, ...limits }
  return { window, batches: [{ id: 'default', limits: window }], deadline }
}

/** One authoritative plan per original work. No branch or adapter can create new quota on retry. */
class BuiltinLoopGuard {
  readonly #store: Store
  readonly #clock: () => number
  readonly #wait?: ApprovalWait

  constructor(store: Store, clock: () => number = Date.now, wait?: ApprovalWait) {
    this.#store = store
    this.#clock = clock
    this.#wait = wait
  }

  register(workId: string, plan: BudgetPlan) {
    required(workId)
    const limits = total(plan)
    this.#store.transaction(() => {
      const current = this.#store.get<BudgetState>(budgets, workId)
      if (current) {
        if (fingerprint(current.plan) !== fingerprint(plan)) throw new Error('Work plan already registered')
        return
      }
      const state: BudgetState = {
        work: { limits, used: zero() },
        batches: plan.batches.map(b => ({ ...b, used: zero() })),
        plan, runs: [],
      }
      this.#store.set(budgets, workId, state)
    })
  }

  inspect(workId: string): Readonly<BudgetState> {
    const state = this.#store.get<BudgetState>(budgets, workId)
    if (!state) throw new Error('Unregistered work')
    return state
  }

  /** Caller must validate authorization and supply a new batch id. Prior consumption is immutable. */
  extend(workId: string, batch: BudgetPlan['batches'][number]) {
    this.#store.transaction(() => {
      const state = this.inspect(workId)
      const prior = state.plan.batches.find(b => b.id === batch.id)
      if (prior) {
        if (fingerprint(prior) !== fingerprint(batch)) throw new Error('Conflicting batch')
        return
      }
      state.plan.batches.push(batch)
      state.work.limits = total(state.plan)
      state.batches.push({ ...batch, used: zero() })
      this.#store.set(budgets, workId, state)
    })
  }

  #find(ref: WindowRef) {
    const state = this.inspect(ref.workId)
    const batch = state.batches.find(b => b.id === ref.batchId)
    const run = state.runs.find(r => r.id === ref.runId)
    if (!batch || !run || run.batchId !== ref.batchId) throw new Error('Unknown execution window')
    return { state, batch, run, counters: [state.work, batch, run] }
  }

  /** Reserve wall time before releasing a worker. Concurrent branches cannot each spend the same last minute. */
  open(ref: WindowRef, activeMs?: number): number {
    return this.#store.transaction(() => {
      const state = this.inspect(ref.workId)
      const batch = state.batches.find(b => b.id === ref.batchId)
      if (!batch) throw new Error('Unplanned batch')
      if (state.runs.some(r => r.id === required(ref.runId))) throw new Error('Run already claimed')
      const duration = activeMs ?? state.plan.window.activeMs
      if (!Number.isSafeInteger(duration) || duration < 1) throw new RangeError('Invalid duration')
      const now = this.#clock()
      const reserved = state.runs.filter(r => !r.closed && r.batchId === ref.batchId)
        .reduce((sum, r) => sum + r.reservedMs, 0)
      const reservedMs = Math.min(
        duration, state.plan.window.activeMs, batch.limits.activeMs - batch.used.activeMs - reserved,
        (state.plan.deadline ?? Number.MAX_SAFE_INTEGER) - now,
      )
      if (reservedMs <= 0) return 0
      state.runs.push({
        id: ref.runId, batchId: ref.batchId, limits: state.plan.window, used: zero(),
        startedAt: now, reservedMs, closed: false,
      })
      this.#store.set(budgets, ref.workId, state)
      return reservedMs
    })
  }

  #reason(ref: WindowRef, kind?: AttemptKind): AttemptDecision['reason'] {
    const { run, counters, state } = this.#find(ref)
    const now = this.#clock()
    if (run.closed) return 'closed'
    if (state.plan.deadline !== undefined && now >= state.plan.deadline) return 'deadline'
    if (now < run.startedAt || now >= this.#activeUntil(run, now)) return 'active'
    if (kind) {
      const key = fieldFor(kind)
      if (counters.some(c => c.used[key] >= c.limits[key])) return key === 'tools' ? 'tool-limit' : 'model-limit'
    }
    return undefined
  }

  #activeUntil(run: BudgetState['runs'][number], now: number) {
    const base = run.startedAt + run.reservedMs
    return this.#wait?.deadline(run.startedAt, base, now) ?? base
  }

  deadline(ref: WindowRef, allowPending = false) {
    const { state, run } = this.#find(ref)
    const until = allowPending && this.#wait
      ? run.startedAt + run.reservedMs + ApprovalWait.limitMs : this.#activeUntil(run, this.#clock())
    return Math.min(until, state.plan.deadline ?? Infinity)
  }

  watch(ref: WindowRef, expire: () => void) {
    const { state, run } = this.#find(ref)
    const until = run.startedAt + run.reservedMs
    if (this.#wait) return this.#wait.watch(run.startedAt, until, state.plan.deadline ?? Infinity, expire)
    const timer = setTimeout(expire, Math.max(1, Math.min(until - this.#clock(), 2_147_483_647)))
    return () => clearTimeout(timer)
  }

  remaining(ref: WindowRef, kind?: AttemptKind) {
    return !this.#reason(ref, kind)
  }

  /** The attempt id belongs to the original work, not the replaceable worker or run. */
  reserve(ref: WindowRef, kind: AttemptKind, attemptId: string): AttemptDecision {
    return this.#store.transaction(() => {
      const key = JSON.stringify([ref.workId, required(attemptId)])
      const old = this.#store.get<{ kind: AttemptKind; decision: AttemptDecision }>(attempts, key)
      if (old) {
        if (old.kind !== kind) throw new Error('Attempt changed kind')
        return { ...old.decision, send: false }
      }
      const reason = this.#reason(ref, kind)
      const decision: AttemptDecision = { allowed: !reason, send: !reason, reason }
      if (!reason) {
        const { state, counters } = this.#find(ref)
        for (const c of counters) c.used[fieldFor(kind)]++
        this.#store.set(budgets, ref.workId, state)
      }
      this.#store.set(attempts, key, { ref, kind, decision })
      return decision
    })
  }

  /** Release only against affirmative non-dispatch evidence. Missing receipts do not qualify. */
  releaseUnsent(ref: WindowRef, attemptId: string, evidence: string) {
    return this.#store.transaction(() => {
      const key = JSON.stringify([ref.workId, required(attemptId)])
      const old = this.#store.get<{ ref: WindowRef; kind: AttemptKind; decision: AttemptDecision }>(attempts, key)
      if (!old?.decision.allowed || old.ref.runId !== ref.runId) return false
      const { state, counters } = this.#find(ref)
      for (const c of counters) c.used[fieldFor(old.kind)]--
      this.#store.set(budgets, ref.workId, state)
      this.#store.set(attempts, key, {
        ...old, evidence: required(evidence), decision: { allowed: false, send: false, reason: 'released' },
      })
      return true
    })
  }

  close(ref: WindowRef) {
    this.#store.transaction(() => {
      const { state, run, counters } = this.#find(ref)
      if (run.closed) return
      const now = this.#clock()
      const remaining = Math.max(0, this.#activeUntil(run, now) - now)
      const charge = now < run.startedAt ? run.reservedMs : run.reservedMs - Math.min(run.reservedMs, remaining)
      for (const c of counters) c.used.activeMs += charge
      run.closed = true
      this.#store.set(budgets, ref.workId, state)
    })
  }
}

/** Distinct from event hop count and total work usage. Returned frames leave the stack. */
function builtinEnterDelegation(path: readonly string[], actorId: string, maxDepth: number): string[] {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || path.length >= maxDepth) throw new Error('Delegation depth exceeded')
  if (path.includes(required(actorId))) throw new Error('Recursive delegation')
  return [...path, actorId]
}

export const singleWindow = harnessFunction('singleWindow', builtinSingleWindow, import.meta.url)
export const enterDelegation = harnessFunction('enterDelegation', builtinEnterDelegation, import.meta.url)
export type LoopGuard = BuiltinLoopGuard
export const LoopGuard = harnessClass('LoopGuard', BuiltinLoopGuard, import.meta.url)

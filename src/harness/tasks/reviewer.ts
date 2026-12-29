import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass, harnessFunction } from '../parts/index.ts'
import { bucket, ensure, fingerprint, positive } from './contracts.ts'
import type { Task, TaskComparison } from './contracts.ts'
import type { TaskScheduler } from './scheduler.ts'

export type ReviewInput = Pick<Task, 'id' | 'scopeId' | 'roundId' | 'requirement' | 'revision'
  | 'comparison' | 'inputVersions' | 'retired' | 'delivery' | 'acceptance'>

export interface SimilarGroup {
  id: string
  roundId: string
  revision: string
  items: ReviewInput[]
}
export interface ReviewResult {
  suspects: string[]
  reason: string
  contrary?: string
  uncertain?: string
}
export type ReviewModel = (input: SimilarGroup) => Promise<ReviewResult>
export interface ReviewReport extends ReviewResult {
  groupId: string
  roundId: string
  revision: string
  count: number
  at: number
}
type ReviewRecord = {
  revision: string
  nonce: string
  status: 'checking' | 'reported' | 'blocked' | 'superseded'
  report?: ReviewReport
}

type Segment = { first: number; last: number }
function text(value?: string) { return value?.replace(/\r\n?/g, '\n').trim() ?? '' }
function numeric(value: TaskComparison['range']): value is Segment {
  return !!value && typeof value === 'object' && Number.isSafeInteger(value.first)
    && Number.isSafeInteger(value.last) && value.first <= value.last
}

function separated(items: ReviewInput[]): Set<string> {
  const excluded = new Set<string>()
  const partitions = new Map<string, ReviewInput[]>()
  for (const task of items) {
    const c = task.comparison
    const d = c?.division
    if (!c || !d || !text(d.planItem) || !text(c.object) || !text(c.version)) continue
    if (typeof c.range === 'object' && !numeric(c.range)) continue
    const range = typeof c.range === 'string' && text(c.range)
    if (!range && !numeric(c.range) && !(text(d.role) && text(c.output)) && !text(d.independentResult)) continue
    const key = fingerprint([task.scopeId, task.roundId, c.object, c.version, c.period, d.role ?? '',
      numeric(c.range) ? 'interval' : c.range ?? ''])
    const group = partitions.get(key) ?? []
    group.push(task)
    excluded.add(task.id)
    partitions.set(key, group)
  }
  // Keep all members of overlapping intervals. An explicitly required second result is independent.
  for (const partition of partitions.values()) {
    const start = (t: ReviewInput) => {
      const value = t.comparison!.range
      return numeric(value) ? value.first : 0
    }
    partition.sort((a, b) => start(a) - start(b))
    for (let i = 0; i < partition.length; i++) {
      const left = partition[i]
      const c = left.comparison!
      const until = numeric(c.range) ? c.range.last : 0
      for (let j = i + 1; j < partition.length && start(partition[j]) <= until; j++) {
        const right = partition[j]
        const a = c.division!
        const b = right.comparison!.division!
        if (text(a.independentResult) && text(b.independentResult)
          && a.independentResult !== b.independentResult && a.planItem !== b.planItem) continue
        excluded.delete(left.id)
        excluded.delete(right.id)
      }
    }
  }
  return excluded
}

/** Pure grouping. Never merges work or changes priority. */
function builtinGroupForReview(input: ReviewInput[]): SimilarGroup[] {
  const byRound = new Map<string, Map<string, ReviewInput>>()
  for (const item of input) {
    const key = JSON.stringify([item.scopeId, item.roundId])
    const unique = byRound.get(key) ?? new Map<string, ReviewInput>()
    if (!unique.has(item.id) || unique.get(item.id)!.revision < item.revision) unique.set(item.id, item)
    byRound.set(key, unique)
  }
  const groups = new Map<string, ReviewInput[]>()
  for (const round of byRound.values()) {
    const active = [...round.values()].filter(t => !t.retired)
    const skip = separated(active)
    for (const task of active) {
      if (skip.has(task.id)) continue
      const { division, ...known } = task.comparison ?? {}
      const complete = text(known.object) && text(known.version) && text(known.operation) && text(known.output)
      const fullText = text(task.requirement)
      if (!complete && !fullText) continue
      const key = fingerprint([task.scopeId, task.roundId, known, division?.role ?? '',
        task.delivery, task.inputVersions, task.acceptance ?? false, complete ? null : fullText])
      const members = groups.get(key) ?? []
      members.push(task)
      groups.set(key, members)
    }
  }
  return [...groups].map(([id, items]) => {
    items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const revision = fingerprint(items.map(({ revision: _planVersion, ...requirements }) => requirements))
    return { id, roundId: items[0].roundId, revision, items }
  })
}

class BuiltinTaskReviewer {
  readonly #db: Store
  readonly #scheduler: TaskScheduler
  readonly #now: () => number
  readonly #key: string
  readonly #threshold: number | (() => number)

  constructor(store: Store, scheduler: TaskScheduler, options: { threshold?: number | (() => number); now?: () => number } = {}) {
    ensure(scheduler.usesStore(store), 'Reviewer and scheduler must share a transaction domain')
    this.#db = store
    this.#scheduler = scheduler
    this.#key = bucket(scheduler.scopeId, 'reviews')
    this.#threshold = typeof options.threshold === 'function' ? options.threshold : positive(options.threshold ?? 10, 'review threshold')
    this.#now = options.now ?? Date.now
  }

  get threshold() {
    return typeof this.#threshold === 'function' ? positive(this.#threshold(), 'review threshold') : this.#threshold
  }

  groups(actorId: string, roundId: string): SimilarGroup[] {
    const history = this.#scheduler.list(actorId, roundId)
    const revised = new Set(history.map(t => t.supersedes))
    const rows = history.filter(t => !revised.has(t.id))
      .filter(t => this.#scheduler.can('inspect', actorId, t, t.id))
      .map(({ id, scopeId, roundId, requirement, revision, comparison, inputVersions, retired, delivery, acceptance }) =>
        ({ id, scopeId, roundId, requirement, revision, comparison, inputVersions, retired, delivery, acceptance }))
    return groupForReview(rows)
  }

  #permitted(actorId: string, action: 'review' | 'report', group: SimilarGroup) {
    return group.items.every(row => this.#scheduler.can(action, actorId,
      this.#scheduler.get(row.id, actorId), group.id, row))
  }

  #existing(group: SimilarGroup) {
    const prior = this.#db.get<ReviewRecord>(this.#key, group.id)
    if (prior?.status === 'checking' || (prior?.revision === group.revision && prior.status === 'reported')) {
      return prior.status
    }
  }

  /** Read-only feedback for a manual wake-up. The actual reservation still checks live facts. */
  reviewStatus(actorId: string, roundId: string): 'none' | 'ready' | 'checking' | 'reported' {
    let status: 'none' | 'checking' | 'reported' = 'none'
    for (const group of this.groups(actorId, roundId)) {
      if (group.items.length <= this.threshold || !this.#permitted(actorId, 'review', group)) continue
      const prior = this.#existing(group)
      if (!prior) return 'ready'
      if (prior === 'checking') status = prior
      else if (status === 'none' && this.#permitted(actorId, 'report', group)) status = prior
    }
    return status
  }

  /** The caller runs this wake-up outside dispatch. Never hold SQLite open across inference. */
  async review(actorId: string, roundId: string, model: ReviewModel): Promise<ReviewReport[]> {
    const reports: ReviewReport[] = []
    for (const group of this.groups(actorId, roundId)) {
      if (group.items.length <= this.threshold) continue
      const nonce = randomUUID()
      const reserved = this.#db.transaction(() => {
        const live = this.groups(actorId, roundId).find(g => g.id === group.id)
        if (!live || group.revision !== live.revision || !this.#permitted(actorId, 'review', live)) return false
        if (this.#existing(group)) return false
        this.#db.set<ReviewRecord>(this.#key, group.id, { nonce, revision: group.revision, status: 'checking' })
        return true
      })
      if (!reserved) continue
      let finding: ReviewResult | undefined
      try {
        const result = await model(structuredClone(group))
        const ids = new Set(group.items.map(item => item.id))
        if (typeof result?.reason === 'string' && result.reason.trim() && Array.isArray(result.suspects)
          && result.suspects.every(id => ids.has(id))) {
          finding = { suspects: [...new Set(result.suspects)], reason: result.reason,
            contrary: result.contrary, uncertain: result.uncertain }
        }
      } catch {
        // Model unavailability affects review only. Never forward the provider's raw error.
      }
      this.#db.transaction(() => {
        const prior = this.#db.get<ReviewRecord>(this.#key, group.id)
        if (prior?.status !== 'checking' || prior.nonce !== nonce) return
        const current = this.groups(actorId, roundId).find(g => g.id === group.id)
        if (!current || current.revision !== group.revision || current.items.length <= this.threshold ||
          !this.#permitted(actorId, 'report', current)) {
          prior.status = 'superseded'
        } else if (!finding) {
          prior.status = 'blocked'
        } else {
          prior.status = 'reported'
          prior.report = { ...finding, count: group.items.length, groupId: group.id, revision: group.revision,
            roundId: group.roundId, at: this.#now() }
          reports.push(prior.report)
        }
        this.#db.set(this.#key, group.id, prior)
      })
    }
    // A later model call may have outlived a grant for an earlier group.
    const visible = new Set(this.reports(actorId, roundId).map(r => r.revision))
    return reports.filter(r => visible.has(r.revision))
  }

  reports(actorId: string, roundId: string): ReviewReport[] {
    const reports: ReviewReport[] = []
    for (const group of this.groups(actorId, roundId)) {
      const record = this.#db.get<ReviewRecord>(this.#key, group.id)
      if (record?.report && record.revision === group.revision && this.#permitted(actorId, 'report', group)) {
        reports.push(record.report)
      }
    }
    return reports
  }

  /** Only after reconciling the pending provider request. Never retry just because a process restarted. */
  releaseInterrupted(actorId: string, groupId: string, evidence: string) {
    return this.#db.transaction(() => {
      const prior = this.#db.get<ReviewRecord>(this.#key, groupId)
      ensure(prior?.status === 'checking' && text(evidence)
        && this.#scheduler.can('recover', actorId, undefined, groupId, evidence), 'Unverified review recovery')
      prior.status = 'blocked'
      prior.nonce = randomUUID()
      this.#db.set(this.#key, groupId, prior)
    })
  }

  inspect(actorId: string) {
    const snapshot = this.#scheduler.stats(actorId)
    const batches = this.#scheduler.batches(actorId)
    const tasks = this.#scheduler.list(actorId)
    return {
      ...snapshot,
      waiting: batches.filter(b => b.status === 'queued').map(b => ({
        batchId: b.id, ageMs: Math.max(0, this.#now() - b.createdAt), required: b.required,
        reason: b.required > snapshot.capacity ? 'oversized' : b.restricted ? 'restricted'
          : b.required > snapshot.free ? 'capacity' : 'waiting for eligibility',
      })),
      rejected: batches.filter(b => b.status === 'rejected').map(b => ({ batchId: b.id, reason: b.reason })),
      expiredAttempts: tasks.filter(t => t.leaseUntil !== undefined && t.leaseUntil <= this.#now()).map(t => t.id),
      pendingActions: tasks.filter(t => {
        if (!t.operation) return false
        const latest = t.receipts.findLast(r => r.operationId === t.operation!.operationId)
        return !latest || latest.state === 'unknown'
      }).map(t => t.id),
    }
  }
}

export const groupForReview = harnessFunction('groupForReview', builtinGroupForReview, import.meta.url)
export type TaskReviewer = BuiltinTaskReviewer
export const TaskReviewer = harnessClass('TaskReviewer', BuiltinTaskReviewer, import.meta.url)

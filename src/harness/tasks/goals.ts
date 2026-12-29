import { bucket, ensure, final, fingerprint, name, positive, same } from './contracts.ts'
import type { Artifact, Batch, InputFact, Task, TaskSpec } from './contracts.ts'
import type { TaskScheduler } from './scheduler.ts'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass, harnessFunction } from '../parts/index.ts'

export interface GoalSpec {
  id: string
  owner: string
  type: 'ACHIEVEMENT' | 'MAINTENANCE'
  requirement: string
  criteria: string[]
  /** 0 passive, 1 suggest, 2 plan, 3 autonomous execution. */
  autonomy: 0 | 1 | 2 | 3
  cadence?: { firstDue: number; everyMs: number }
}
export interface Goal extends GoalSpec {
  revision: number
  status: 'ACTIVE' | 'OBSERVING' | 'DONE' | 'TERMINATED'
}
export interface DuePeriod { id: string; dueAt: number }
export interface CriterionCheck {
  id: string
  criterion: string
  met: boolean
  evidence: string[]
  resolves?: string[]
}
export interface GoalPeriod extends DuePeriod {
  goalId: string
  roundId: string
  revision: number
  requirement: string
  criteria: string[]
  taskIds: string[]
  checks: CriterionCheck[]
  gaps: string[]
  status: 'planned' | 'active' | 'checking' | 'done' | 'cancelled' | 'skipped'
}
export interface CatchUp {
  through?: number
  /** An application calendar can supply stable local periods instead of fixed elapsed intervals. */
  periods?: DuePeriod[]
  policy?: 'all' | 'latest' | 'skip'
  plan?: (period: Readonly<GoalPeriod>) => TaskSpec[]
}
export interface Proposal {
  id: string
  basedOn: number
  requirement: string
  criteria: string[]
  affected: string[]
  basis: string
}
export interface StoredProposal extends Proposal {
  actorId: string
  goalId: string
  periodId: string
  expanded: string[]
  decided?: { by: string; selected: boolean; basis: string; revision: number }
}
export interface Decision {
  revision: number
  proposals: string[]
  /** Omitting the selection rejects all named proposals. */
  select?: string
  basis: string
  /** Explicitly revalidated items only. Unlisted affected work is retired. */
  retain?: string[]
  tasks?: TaskSpec[]
  /** Optional applicability date for later periods. Current period is always explicit. */
  effectiveFrom?: number
}
export interface PlanningAdvice {
  id: string
  taskId: string
  revision: number
  chain: string[]
  plannerId: string
  advice: string
  evidence: string[]
}

function validateCriteria(items: string[]) {
  ensure(items.length && items.length === new Set(items).size, 'Missing or duplicate criteria')
  for (const item of items) name(item, 'criterion')
}
function periodKey(goalId: string, periodId: string) { return JSON.stringify([name(goalId), name(periodId)]) }
function proposalKey(goalId: string, periodId: string, proposalId: string) {
  return JSON.stringify([name(goalId), name(periodId), name(proposalId)])
}

function uses(task: Task, sourceId: string, version?: string) {
  const match = (ref: Artifact) => version === undefined || version === ref.version
  return task.selections.some(s => s.taskId === sourceId && s.result && match(s.result))
    || [...task.inputVersions ?? [], ...task.progress.flatMap(p => p.inputs)]
      .some(input => input.sourceId === sourceId && match(input))
}

/** Trace actual inputs, not hierarchy or FINISHED-only ordering. Unknown provenance still needs judgment. */
function builtinAffectedTasks(tasks: Task[], changed: (Pick<InputFact, 'sourceId'> & { version?: string })[]) {
  const affected = new Set<string>()
  const frontier = [...changed]
  for (const { sourceId, version } of frontier) {
    for (const task of tasks) {
      if (!affected.has(task.id) && uses(task, sourceId, version)) {
        affected.add(task.id)
        frontier.push({ sourceId: task.id })
      }
    }
  }
  return [...affected]
}

class BuiltinGoalManager {
  readonly #db: Store
  readonly #scheduler: TaskScheduler
  readonly #now: () => number

  constructor(store: Store, scheduler: TaskScheduler, options: { now?: () => number } = {}) {
    ensure(scheduler.usesStore(store), 'Goal and scheduler must share a transaction domain')
    this.#db = store
    this.#scheduler = scheduler
    this.#now = options.now ?? Date.now
  }
  #key(section: string) { return bucket(this.#scheduler.scopeId, 'goals.' + section) }
  #auth(action: 'read' | 'editGoal' | 'checkGoal' | 'delegatePlan' | 'plan' | 'recover',
    actorId: string, id: string, detail?: unknown) {
    ensure(this.#scheduler.can(action, actorId, undefined, id, detail), 'Goal or authorization unavailable')
  }
  get(id: string, actorId: string): Goal {
    this.#auth('read', actorId, id)
    const goal = this.#db.get<Goal>(this.#key('current'), id)
    ensure(goal, 'Goal or authorization unavailable')
    return goal
  }
  #save(goal: Goal) { this.#db.set(this.#key('current'), goal.id, goal) }
  #savePeriod(period: GoalPeriod) {
    this.#db.set(this.#key('periods'), periodKey(period.goalId, period.id), period)
  }
  period(id: string, actorId: string, periodId: string): GoalPeriod {
    this.#auth('read', actorId, id, { periodId })
    const period = this.#db.get<GoalPeriod>(this.#key('periods'), periodKey(id, periodId))
    ensure(period, 'Goal period unavailable')
    return period
  }

  create(spec: GoalSpec, actorId = spec.owner): Goal {
    return this.#db.transaction(() => {
      name(spec.owner)
      name(spec.requirement)
      validateCriteria(spec.criteria)
      this.#auth('editGoal', actorId, name(spec.id), spec)
      ensure(!this.#db.get(this.#key('current'), spec.id), 'Duplicate goal')
      ensure(['ACHIEVEMENT', 'MAINTENANCE'].includes(spec.type) && [0, 1, 2, 3].includes(spec.autonomy), 'Invalid goal')
      if (spec.cadence) {
        ensure(spec.type === 'MAINTENANCE' && Number.isSafeInteger(spec.cadence.firstDue), 'Invalid cadence')
        positive(spec.cadence.everyMs, 'interval')
      }
      const goal: Goal = { ...spec, revision: 1, status: 'ACTIVE' }
      this.#save(goal)
      this.#db.set(this.#key('versions'), periodKey(goal.id, '1'), goal)
      return goal
    })
  }

  #due(goal: Goal, request: CatchUp): DuePeriod[] {
    const now = Math.min(request.through ?? Infinity, this.#now())
    ensure(Number.isSafeInteger(now), 'Invalid calendar boundary')
    if (goal.type === 'ACHIEVEMENT') return [{ id: 'once', dueAt: 0 }]
    if (request.periods) {
      const requested = new Map<string, DuePeriod>()
      for (const row of request.periods) {
        ensure(Number.isSafeInteger(row.dueAt), 'Invalid period')
        const previous = requested.get(name(row.id))
        ensure(!previous || previous.dueAt === row.dueAt, 'Inconsistent calendar period')
        if (row.dueAt <= now) requested.set(row.id, row)
      }
      return [...requested.values()].sort((a, b) => a.dueAt - b.dueAt)
    }
    ensure(goal.cadence, 'Missing period calendar')
    const { firstDue, everyMs } = goal.cadence
    const count = Math.floor((now - firstDue) / everyMs) + 1
    ensure(count <= 10000, 'Supply explicit calendar periods in smaller windows')
    return Array.from({ length: Math.max(count, 0) }, (_, i) => {
      const dueAt = firstDue + i * everyMs
      return { id: String(dueAt), dueAt }
    })
  }

  #newPeriod(goal: Goal, due: DuePeriod): GoalPeriod {
    const versions = this.#db.list<Goal & { effectiveFrom?: number }>(this.#key('versions'))
      .filter(v => v.id === goal.id && (v.effectiveFrom ?? -Infinity) <= due.dueAt)
      .sort((a, b) => b.revision - a.revision)
    const applicable = versions[0]
    return {
      id: due.id, dueAt: due.dueAt, goalId: goal.id,
      roundId: 'goal.' + fingerprint([this.#scheduler.scopeId, goal.id, due.id]),
      requirement: applicable.requirement, criteria: applicable.criteria, revision: applicable.revision,
      taskIds: [], checks: [], gaps: [], status: 'planned',
    }
  }

  #attach(goal: Goal, period: GoalPeriod, actorId: string, requestId: string, tasks: TaskSpec[]) {
    this.#auth('plan', actorId, goal.id, { period, tasks })
    ensure(goal.status !== 'TERMINATED' && !['done', 'skipped', 'cancelled'].includes(period.status),
      'Goal period closed')
    const batch = this.#scheduler.dispatch({
      sourceId: goal.owner, actorId, requestId: fingerprint([period.roundId, requestId]),
      roundId: period.roundId, tasks,
    })
    if (batch.status !== 'rejected') {
      period.taskIds = [...new Set([...period.taskIds, ...batch.taskIds])]
      period.status = 'active'
      goal.status = 'ACTIVE'
      this.#savePeriod(period)
      this.#save(goal)
    }
    return batch
  }

  /** On restart only missing periods can create work. A missing policy is intentionally report-only. */
  catchUp(id: string, actorId: string, request: CatchUp = {}) {
    const goal = this.get(id, actorId)
    const due = this.#due(goal, request)
    const missing: GoalPeriod[] = []
    const existing: GoalPeriod[] = []
    const dispatched: Batch[] = []
    for (const candidate of due) {
      const key = periodKey(id, candidate.id)
      const prior = this.#db.get<GoalPeriod>(this.#key('periods'), key)
      if (prior) {
        ensure(prior.dueAt === candidate.dueAt, 'Calendar identity changed')
        this.#auth('read', actorId, id, { periodId: candidate.id })
        existing.push(prior)
      } else missing.push(this.#newPeriod(goal, candidate))
    }
    const policy = goal.type === 'ACHIEVEMENT' ? 'all' : request.policy
    if (!policy || goal.status === 'TERMINATED' || goal.autonomy < 3 ||
        !this.#scheduler.can('recover', actorId, undefined, id, goal)) return { missing, existing, dispatched }
    ensure(['all', 'latest', 'skip'].includes(policy), 'Invalid catch-up policy')
    for (const period of missing) {
      const skip = policy === 'skip' || (policy === 'latest' && due.at(-1)?.id !== period.id)
      const tasks = skip ? [] : request.plan?.(structuredClone(period))
      if (!tasks) continue
      this.#db.transaction(() => {
        const fresh = this.get(id, actorId)
        ensure(fresh.status !== 'TERMINATED' && fresh.revision === goal.revision, 'Goal changed during planning')
        this.#auth('recover', actorId, id, period)
        const key = periodKey(id, period.id)
        if (this.#db.get(this.#key('periods'), key)) return
        if (skip) {
          this.#auth('editGoal', actorId, id, { period, skip })
          period.status = 'skipped'
          this.#savePeriod(period)
        } else dispatched.push(this.#attach(fresh, period, actorId, 'initial', tasks))
      })
    }
    return { missing, existing, dispatched }
  }

  /** Explicit user-approved dispatch, independent of autonomous scheduling authority. */
  append(id: string, actorId: string, due: DuePeriod, requestId: string, tasks: TaskSpec[]) {
    return this.#db.transaction(() => {
      const goal = this.get(id, actorId)
      ensure(Number.isSafeInteger(due.dueAt) &&
        (goal.type === 'MAINTENANCE' || (due.id === 'once' && due.dueAt === 0)), 'Invalid period')
      const prior = this.#db.get<GoalPeriod>(this.#key('periods'), periodKey(id, due.id))
      const period = prior ?? this.#newPeriod(goal, due)
      ensure(due.dueAt === period.dueAt, 'Calendar identity changed')
      return this.#attach(goal, period, actorId, 'append:' + name(requestId), tasks)
    })
  }

  evaluate(id: string, actorId: string, periodId: string, revision: number, checks: CriterionCheck[]) {
    return this.#db.transaction(() => {
      const goal = this.get(id, actorId)
      const period = this.period(id, actorId, periodId)
      ensure(period.revision === revision && !['cancelled', 'skipped'].includes(period.status)
        && goal.status !== 'TERMINATED', 'Stale or cancelled goal')
      this.#auth('checkGoal', actorId, id, { period, checks })
      const history = period.taskIds.map(key => this.#scheduler.get(key, actorId))
      const revised = new Set(history.map(t => t.supersedes))
      const tasks = history.filter(t => !revised.has(t.id))
      const open = tasks.filter(t => !t.optional && !t.retired && (t.status !== 'DONE'
        || (!t.container && !this.#scheduler.usable(t.id, actorId, 'goal acceptance'))))
      const gaps = open.map(t => 'task:' + t.id)
      if (!tasks.some(t => !t.retired && !t.optional && !t.container)) gaps.push('missing required work')
      if (this.proposals(id, actorId, periodId).some(p => !p.decided)) gaps.push('pending decision')
      for (const check of checks) {
        name(check.id)
        ensure(period.criteria.includes(check.criterion) && typeof check.met === 'boolean'
          && check.evidence.length, 'Incomplete evidence')
        for (const ref of check.evidence) name(ref, 'evidence')
        const previous = period.checks.find(c => c.id === check.id)
        if (previous) ensure(same(check, previous), 'Conflicting check replay')
        else {
          if (check.resolves?.length) {
            this.#auth('editGoal', actorId, id, check)
            ensure(check.resolves.every(key => period.checks.some(c => c.id === key && c.criterion === check.criterion)),
              'Unknown disputed evidence')
          }
          period.checks.push(check)
        }
      }
      const resolved = new Set(period.checks.flatMap(check => check.resolves ?? []))
      for (const key of period.criteria) {
        const applicable = period.checks.filter(c => c.criterion === key && !resolved.has(c.id))
        if (!applicable.length || !applicable.every(c => c.met && this.#scheduler.can(
          'checkGoal', actorId, undefined, id, c))) gaps.push(key)
      }
      period.gaps = gaps
      period.status = gaps.length ? 'checking' : 'done'
      this.#savePeriod(period)
      goal.status = this.#db.list<GoalPeriod>(this.#key('periods')).some(
        p => p.goalId === id && ['active', 'checking', 'planned'].includes(p.status))
        ? 'ACTIVE' : goal.type === 'ACHIEVEMENT' ? 'DONE' : 'OBSERVING'
      this.#save(goal)
      this.#db.set(this.#key('checks'), fingerprint([id, periodId, revision, period.checks, gaps]),
        { period, actorId, evaluatedAt: this.#now() })
      return period
    })
  }

  proposals(id: string, actorId: string, periodId: string) {
    this.#auth('read', actorId, id, { periodId })
    return this.#db.list<StoredProposal>(this.#key('proposals')).filter(p => p.goalId === id && p.periodId === periodId)
  }

  propose(id: string, actorId: string, periodId: string, change: Proposal) {
    return this.#db.transaction(() => {
      const period = this.period(id, actorId, periodId)
      this.#auth('editGoal', actorId, id, change)
      name(change.requirement)
      name(change.basis)
      validateCriteria(change.criteria)
      ensure(positive(change.basedOn) <= period.revision && change.affected.every(key => period.taskIds.includes(key)),
        'Unknown requirement or scope')
      const key = proposalKey(id, periodId, change.id)
      const original = this.#db.get<StoredProposal>(this.#key('proposals'), key)
      const proposal: StoredProposal = {
        ...change, actorId, goalId: id, periodId, expanded: original?.expanded ?? [],
      }
      delete proposal.decided
      if (original) {
        ensure(same({ ...original, decided: undefined }, proposal), 'Conflicting proposal replay')
        return original
      }
      ensure(!['done', 'cancelled', 'skipped'].includes(period.status), 'Period is closed')
      const tasks = period.taskIds.map(key => this.#scheduler.get(key, actorId))
      proposal.expanded = [...new Set([...change.affected,
        ...affectedTasks(tasks, change.affected.map(sourceId => ({ sourceId })))])]
      for (const taskId of proposal.expanded) {
        this.#scheduler.pause(taskId, actorId, { id: 'goal:' + key, revision: change.basedOn, reason: 'pending decision' })
      }
      this.#db.set(this.#key('proposals'), key, proposal)
      return proposal
    })
  }

  decide(id: string, actorId: string, periodId: string, decision: Decision) {
    return this.#db.transaction(() => {
      const goal = this.get(id, actorId)
      const period = this.period(id, actorId, periodId)
      this.#auth('editGoal', actorId, id, decision)
      name(decision.basis)
      ensure(period.revision === decision.revision && !['done', 'cancelled', 'skipped'].includes(period.status),
        'Stale resolution')
      const pending = this.proposals(id, actorId, periodId).filter(p => !p.decided)
      const keys = new Set(decision.proposals)
      ensure(pending.length && pending.length === keys.size && pending.every(p => keys.has(p.id)),
        'Resolve all current conflicting requests')
      const selected = pending.find(p => p.id === decision.select)
      if (decision.select !== undefined) ensure(selected, 'Unknown selected proposal')
      if (selected) {
        const retain = new Set(decision.retain ?? [])
        ensure([...retain].every(key => selected.expanded.includes(key)), 'Retention outside affected work')
        const remove = selected.expanded.filter(key => !retain.has(key))
        const amendments = remove.map(taskId => ({
          taskId, revision: this.#scheduler.get(taskId, actorId).revision, remove: true, basis: decision.basis,
        }))
        if (amendments.length || decision.tasks?.length) {
          const batch = this.#scheduler.dispatch({
            actorId, sourceId: goal.owner, roundId: period.roundId,
            requestId: fingerprint([period.roundId, 'decision', decision.revision, selected.id]),
            expectedPlanVersion: this.#scheduler.planVersion(period.roundId, actorId),
            amendments, tasks: decision.tasks ?? [],
          })
          ensure(batch.status !== 'rejected', batch.reason ?? 'Replan rejected')
          period.taskIds = [...period.taskIds, ...batch.taskIds]
        }
        period.revision = ++goal.revision
        period.requirement = selected.requirement
        period.criteria = selected.criteria
        period.checks = []
        period.gaps = []
        period.status = 'active'
        goal.status = 'ACTIVE'
        if (decision.effectiveFrom !== undefined) {
          ensure(Number.isSafeInteger(decision.effectiveFrom), 'Invalid applicability date')
          goal.criteria = selected.criteria
          goal.requirement = selected.requirement
          this.#db.set(this.#key('versions'), periodKey(id, String(goal.revision)), { ...goal, effectiveFrom: decision.effectiveFrom })
        }
        this.#save(goal)
        this.#savePeriod(period)
      }
      for (const proposal of pending) {
        const key = proposalKey(id, periodId, proposal.id)
        for (const taskId of proposal.expanded) {
          this.#scheduler.resume(taskId, actorId, { id: 'goal:' + key, revision: proposal.basedOn })
        }
        proposal.decided = { by: actorId, selected: selected === proposal, basis: decision.basis, revision: period.revision }
        this.#db.set(this.#key('proposals'), key, proposal)
      }
      return period
    })
  }

  advice(actorId: string, request: PlanningAdvice) {
    return this.#db.transaction(() => {
      const task = this.#scheduler.get(request.taskId, actorId)
      ensure(!final(task) && task.revision === request.revision && task.assignee === actorId, 'Stale planning request')
      ensure(new Set([...request.chain, request.plannerId]).size === request.chain.length + 1 &&
        actorId !== request.plannerId, 'Circular planning delegation')
      this.#auth('delegatePlan', actorId, task.id, request)
      this.#auth('plan', request.plannerId, task.id, request)
      const key = JSON.stringify([task.id, name(request.id)])
      name(request.advice)
      const original = this.#db.get<PlanningAdvice>(this.#key('advice'), key)
      if (original) ensure(same(original, request), 'Planning advice conflict')
      else this.#db.set(this.#key('advice'), key, request)
      return request
    })
  }

  cancel(id: string, actorId: string, periodId: string, reason: string) {
    return this.#db.transaction(() => {
      const goal = this.get(id, actorId)
      const period = this.period(id, actorId, periodId)
      this.#auth('editGoal', actorId, id, { periodId, reason: name(reason) })
      if (period.status === 'cancelled') return period
      ensure(goal.status !== 'TERMINATED', 'Goal terminated')
      ensure(!['done', 'skipped'].includes(period.status), 'Period already closed')
      for (const taskId of period.taskIds) this.#scheduler.cancel(taskId, actorId, reason)
      period.status = 'cancelled'
      period.gaps = [reason]
      this.#savePeriod(period)
      if (!this.#db.list<GoalPeriod>(this.#key('periods')).some(
        p => p.goalId === id && ['active', 'checking', 'planned'].includes(p.status))) {
        goal.status = goal.type === 'ACHIEVEMENT' ? 'TERMINATED' : 'OBSERVING'
        this.#save(goal)
      }
      return period
    })
  }

  terminate(id: string, actorId: string, reason: string) {
    return this.#db.transaction(() => {
      const goal = this.get(id, actorId)
      this.#auth('editGoal', actorId, id, { terminate: name(reason) })
      if (goal.status === 'TERMINATED') return goal
      for (const period of this.#db.list<GoalPeriod>(this.#key('periods'))) {
        if (period.goalId === id && ['active', 'checking', 'planned'].includes(period.status)) {
          this.cancel(id, actorId, period.id, reason)
        }
      }
      goal.status = 'TERMINATED'
      this.#save(goal)
      return goal
    })
  }
}

export const affectedTasks = harnessFunction('affectedTasks', builtinAffectedTasks, import.meta.url)
export type GoalManager = BuiltinGoalManager
export const GoalManager = harnessClass('GoalManager', BuiltinGoalManager, import.meta.url)

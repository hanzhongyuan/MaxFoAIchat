import type { EventBus, SegmentPlan } from '../../kernel/events/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { bucket, ensure, final, name, positive, same } from './contracts.ts'
import type { Task } from './contracts.ts'
import type { TaskScheduler } from './scheduler.ts'

export interface TaskTransition {
  kind: 'internal' | 'split' | 'rework'
  from: string
  to: string
  confirmer: string
}

export interface TransitionChoice {
  taskId: string
  revision: number
  expectedPlanRev: number
  segment: number
  kind: TaskTransition['kind']
  evidence: string
}

interface BoundPlan {
  workId: string
  root: string
  planRev: number
  template: TaskTransition[][]
  chosen: TaskTransition[]
  decisions: (TransitionChoice & { actorId: string })[]
}

type EventPlans = Pick<EventBus, 'registerPlan' | 'publication'>

function concrete(scopeId: string, record: BoundPlan): SegmentPlan {
  return {
    scopeId, root: record.root, planRev: record.planRev,
    steps: record.chosen.map(({ from, to, confirmer }) => ({ from, to, confirmer })),
  }
}

/**
 * Bridge for applications using causal event segments. A task's internal step changes
 * do not mint hops. The event authority still validates committed proofs, prefix,
 * used segments and hop limits. Bind both services to the same transactional store.
 */
class BuiltinTaskTransitions {
  readonly #store: Store
  readonly #scheduler: TaskScheduler
  readonly #events: EventPlans
  readonly #key: string

  constructor(store: Store, scheduler: TaskScheduler, events: EventPlans) {
    ensure(scheduler.usesStore(store), 'Transition and scheduler stores differ')
    this.#store = store
    this.#scheduler = scheduler
    this.#events = events
    this.#key = bucket(scheduler.scopeId, 'transitions')
  }

  #authorized(actorId: string, taskId: string, detail: unknown): Task {
    const task = this.#scheduler.get(taskId, actorId)
    ensure(!final(task) && !task.retired && task.assignee !== actorId &&
      this.#scheduler.can('registerTransition', actorId, task, task.workId, detail),
    'Independent transition authorization required')
    return task
  }

  /** The number of slots is the non-renewable ceiling for this work, including its revisions. */
  register(actorId: string, taskId: string, root: string, template: TaskTransition[][]) {
    return this.#store.transaction(() => {
      const task = this.#authorized(actorId, taskId, { root: name(root), template })
      ensure(template.length > 0 && template.length <= 1024, 'Invalid segment ceiling')
      for (const row of template) {
        ensure(row.length > 0 && row.length <= 3 && new Set(row.map(t => t.kind)).size === row.length,
          'Invalid transition alternatives')
        for (const step of row) {
          ensure(['internal', 'split', 'rework'].includes(step.kind), 'Unsupported transition')
          name(step.from)
          name(step.to)
          name(step.confirmer)
        }
      }
      const old = this.#store.get<BoundPlan>(this.#key, task.workId)
      if (old) {
        ensure(old.root === root && same(old.template, template), 'Cannot reset work segment budget')
        return concrete(task.scopeId, old)
      }
      ensure(!task.supersedes && !this.#store.list<BoundPlan>(this.#key).some(p => p.root === root),
        'Invalid initial work root')
      const plan: BoundPlan = {
        workId: task.workId, root, planRev: 1, decisions: [],
        template, chosen: template.map(options => options[0]),
      }
      const result = concrete(task.scopeId, plan)
      this.#events.registerPlan(result)
      this.#store.set(this.#key, task.workId, plan)
      return result
    })
  }

  /** Choose only a preauthorized alternative before the independent confirmer commits its proof. */
  select(actorId: string, choice: TransitionChoice) {
    return this.#store.transaction(() => {
      const task = this.#authorized(actorId, choice.taskId, choice)
      const plan = this.#store.get<BoundPlan>(this.#key, task.workId)
      ensure(plan && task.revision === positive(choice.revision), 'Stale task transition')
      ensure(Number.isSafeInteger(choice.segment) && choice.segment >= 0
        && choice.segment < plan.template.length, 'Segment budget exhausted')
      name(choice.evidence)
      const selected = plan.template[choice.segment].find(step => step.kind === choice.kind)
      ensure(selected, 'Transition outside template')
      // A scheduler-only restore must never initialize a new event root with fresh segment capacity.
      const publication = this.#events.publication(plan.root)
      ensure(publication.status === 'ACCEPTED' && publication.cause.root === plan.root, 'Missing active event root')
      const decision = { ...choice, actorId }
      if (same(plan.decisions.at(-1), decision)) return concrete(task.scopeId, plan)
      ensure(choice.expectedPlanRev === plan.planRev, 'Stale transition decision')
      ensure(!plan.decisions.some(d => d.segment === choice.segment), 'Transition already chosen')
      plan.planRev++
      plan.chosen[choice.segment] = selected
      plan.decisions.push(decision)
      const result = concrete(task.scopeId, plan)
      this.#events.registerPlan(result)
      this.#store.set(this.#key, task.workId, plan)
      return result
    })
  }
}

export type TaskTransitions = BuiltinTaskTransitions
export const TaskTransitions = harnessClass('TaskTransitions', BuiltinTaskTransitions, import.meta.url)

import { isDeepStrictEqual } from 'node:util'
import { MemoryManager, type MemoryContext, type MemoryPolicy } from '../harness/memory/index.ts'
import { TaskScheduler, type ConditionEvidence, type SchedulerOptions, type Wait } from '../harness/tasks/index.ts'
import { SqliteStore, type Store } from '../kernel/store/index.ts'
import { componentBindings as bindings, openReceiptRole,
  type Implementation, type Match, type ReceiptOptions } from './components/index.ts'

/** The trusted host registers versioned policies at startup. Only their identifiers
 * are durable. A renderer cannot supply an encoder, callback or plugin path. */
export interface ComponentProfile {
  memoryId: string
  memory: MemoryPolicy
  tasks: Omit<SchedulerOptions, 'scopeId' | 'now'> & { authorize: NonNullable<SchedulerOptions['authorize']> }
}
export interface ComponentSetOptions extends Omit<ReceiptOptions, 'beforePublish'> {
  context: MemoryContext
  profiles: Record<Implementation, ComponentProfile>
}
interface Binding {
  bindingId: string
  scopeId: string
  memoryId: string
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

// Both orders keep the scheduler's eligibility, dependency and authorization checks.
// Only ordering among independently executable tasks changes.
class ArrivalScheduler extends TaskScheduler {
  override ready(actorId: string) {
    return super.ready(actorId).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }
}
const schedulers = { scan: ArrivalScheduler, priority: TaskScheduler }

/** One authenticated project in one account Store. The host owns the Store and
 * must close the set before closing it. This is not a cross-device transfer. */
export async function openComponentSet(store: Store, options: ComponentSetOptions) {
  const { accountId, authorize, now = Date.now } = options
  const context = structuredClone(options.context)
  const { scopeId, actorId } = context
  let closed = false
  let live: ReturnType<typeof bind>
  let successor: ReturnType<typeof bind> | undefined

  function profile(name: Implementation) {
    const selected = options.profiles[name]
    check(selected?.memoryId?.trim() && typeof selected.memory?.authorize === 'function' &&
      typeof selected.tasks?.authorize === 'function', 'Missing component profile')
    return selected
  }

  function bind(name: Implementation, bindingId: string, previous?: MemoryManager) {
    const selected = profile(name)
    const binding: Binding = { bindingId, scopeId, memoryId: selected.memoryId }
    const guard = () => {
      check(!closed && store.get<Binding>(bindings, accountId)?.bindingId === bindingId, 'Stale component set')
    }
    const policy: MemoryPolicy = {
      ...selected.memory, now,
      authorize(...args) {
        guard()
        return selected.memory.authorize(...args)
      },
    }
    const Scheduler = schedulers[name]
    const scheduler = new Scheduler(store, {
      ...selected.tasks, scopeId,
      now: () => { guard(); return now() },
      authorize(access) {
        guard()
        return selected.tasks.authorize(access)
      },
    })
    const memory = previous ? previous.replace(context, policy) : new MemoryManager(store, policy)
    return { binding, memory, scheduler, guard }
  }

  const receipts = await openReceiptRole(store, {
    accountId, now,
    authorize: (action, scope) => (scope === undefined || scope === scopeId) && authorize(action, scope),
    beforePublish(plan) {
      live.guard()
      const name = plan.definition.implementation as Implementation
      const selected = profile(name)
      // Re-read after the asynchronous matcher trial. No running ticket may be
      // carried over. Validate the public task state on a detached SQLite store.
      const transfer = live.scheduler.exportState(actorId)
      const trial = new SqliteStore()
      try {
        const target = new schedulers[name](trial, { ...selected.tasks, scopeId, now })
        target.importState(actorId, transfer, transfer.head.digest)
        target.ready(actorId)
      } finally { trial.close() }
      // MemoryManager verifies every scope, pending edit, deletion and condition.
      // Both writer fences and the role publication commit on the same connection.
      successor = bind(name, plan.bindingId, live.memory)
      store.set(bindings, accountId, successor.binding)
    },
  })

  try {
    live = store.transaction(() => {
      const { implementation, bindingId } = receipts.inspect()
      const active = bind(implementation, bindingId)
      const existing = store.get<Binding>(bindings, accountId)
      if (existing) {
        check(existing.bindingId === bindingId && existing.scopeId === scopeId &&
          existing.memoryId === active.binding.memoryId, 'Component binding mismatch')
      } else {
        check(authorize('replace') === true, 'Component registration denied')
        store.set(bindings, accountId, active.binding)
      }
      return active
    })
  } catch (error) {
    await receipts.close()
    throw error
  }

  function inspect() {
    live.guard()
    return { ...receipts.inspect(), memoryId: live.binding.memoryId, scopeId }
  }

  return {
    inspect,
    get memory(): Omit<MemoryManager, 'replace'> { live.guard(); return live.memory },
    get scheduler() { live.guard(); return live.scheduler },
    wait: receipts.wait,
    receive: receipts.receive,
    withdraw: receipts.withdraw,
    next: () => receipts.next(scopeId),
    async replace(name: Implementation, expectedBindingId: string) {
      live.guard()
      const result = await receipts.replace(name, expectedBindingId)
      if (result.bindingId !== live.binding.bindingId) {
        check(successor?.binding.bindingId === result.bindingId, 'Missing component successor')
        live = successor
        successor = undefined
      }
      return inspect()
    },
    /** The caller resolves the authenticated receipt reference to its original
     * evidence. Never reconstruct approval revisions from the current task. */
    confirmMemoryReview(taskId: string, match: Match, evidence: ConditionEvidence) {
      return store.transaction(() => {
        live.guard()
        const wait = evidence.wait
        check(evidence.proof === match.receiptRef && wait.step === 'memory.confirm' &&
          wait.operationId === match.waitRef, 'Mismatched memory approval')
        const result = receipts.consume(evidence.id, match)
        const task = live.scheduler.get(taskId, actorId)
        if (result.duplicate) {
          check(task.conditions.some(row => isDeepStrictEqual(row, { ...evidence, actorId })),
            'Conflicting memory approval replay')
          return result
        }
        check(task.scopeId === match.scopeId && task.workId === match.workId && task.attempt === match.attempt &&
          task.status === 'PAUSED' && task.checkpoint === match.waitRef, 'Stale task checkpoint')
        const matches = (row: Wait) => row.id === wait.id && row.operationId === wait.operationId &&
          row.step === wait.step && row.revision === wait.revision
        check(task.waits.some(matches), 'Stale memory approval')
        const updated = live.scheduler.recordCondition(task.id, actorId, evidence)
        check(updated.released.some(matches), 'Memory approval not released')
        live.memory.confirm(context, wait.id, wait.revision)
        return result
      })
    },
    async close() {
      closed = true
      await receipts.close()
    },
  }
}

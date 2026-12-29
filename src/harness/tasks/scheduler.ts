import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import type {
  Adoption, Artifact, Batch, ConditionEvidence, Delivery, DeliveryReceipt, Dispatch, SchedulerOptions, Task,
  TaskAction, TaskFact, Ticket, Wait,
} from './contracts.ts'
import { artifact, bucket, ensure, final, name, positive, same } from './contracts.ts'
import { resourcesConflict, TaskGraph } from './graph.ts'
import { batchKey, discardCandidate, dispatch } from './plan.ts'
import { authorized, endAttempt, roundTasks, sameDelivery, Session } from './session.ts'
import type { Settings } from './session.ts'
import { exportTasks, importTasks, requireMovableScope } from './snapshot.ts'
import type { TaskCheckpoint, TaskTransfer } from './snapshot.ts'

function coordinate(a: Wait, b: Wait): boolean {
  return a.id === b.id && a.step === b.step && a.operationId === b.operationId
}
function registerWait(task: Task, wait: Wait) {
  positive(wait.revision)
  name(wait.id, 'wait condition')
  if (task.released.some(w => coordinate(wait, w) && w.revision >= wait.revision)) return false
  const existing = task.waits.find(w => coordinate(wait, w))
  if (existing && existing.revision >= wait.revision) return false
  task.waits = task.waits.filter(w => !coordinate(wait, w))
  task.waits.push(structuredClone(wait))
  return true
}
function consumeCondition(s: Session, task: Task, wait: Wait) {
  const fact = task.conditions.find(f => f.revision === task.revision && f.inputRevision === task.inputRevision
    && f.assignmentRev === task.assignmentRev && f.wait.revision === wait.revision && coordinate(f.wait, wait))
  if (!fact || !s.allow('resume', fact.actorId, task, task.id, fact)) return false
  task.released = task.released.filter(w => !coordinate(w, wait))
  task.released.push(structuredClone(wait))
  task.waits = task.waits.filter(w => !coordinate(w, wait) || w.revision !== wait.revision)
  return true
}
function visible(task: Task): Task {
  const copy = JSON.parse(JSON.stringify(task)) as Task
  // The private claim token travels only on the claim response.
  delete copy.ticket
  return copy
}
function live(s: Session, ticket: Ticket, action: TaskAction, detail?: unknown) {
  const task = s.task(ticket.taskId, ticket.actorId, action, detail)
  ensure(task.ticket && same(task.ticket, ticket) && task.revision === ticket.revision
    && task.inputRevision === ticket.inputRevision && task.assignmentRev === ticket.assignmentRev
    && task.assignee === ticket.actorId && task.status === 'RUNNING' && task.admitted
    && (task.leaseUntil ?? 0) > s.now, 'Expired or superseded attempt')
  ensure(!task.waits.length && !s.graph.parents(task).some(t => t.waits.length || t.retired)
    && s.graph.evaluate(task, s.readResult).state === 'ready', 'Blocked work or input')
  return task
}

class BuiltinTaskScheduler {
  readonly #db: Store
  readonly #options: Settings
  readonly scopeId: string

  constructor(store: Store, options: SchedulerOptions) {
    this.#db = store
    this.scopeId = name(options.scopeId, 'scope')
    this.#options = Object.freeze({
      ...options,
      capacity: positive(options.capacity ?? 200, 'capacity'),
      concurrency: positive(options.concurrency ?? 6, 'concurrency'),
      maxDepth: positive(options.maxDepth ?? 5, 'tree depth'),
      maxPlanSize: positive(options.maxPlanSize ?? 10000, 'plan size'),
      leaseMs: positive(options.leaseMs ?? 300000, 'lease duration'),
      reserveAfterMs: positive(options.reserveAfterMs ?? 60000, 'reservation threshold'),
      reserveForMs: positive(options.reserveForMs ?? 15000, 'reservation duration'),
      now: options.now ?? Date.now,
    })
  }

  #key(key: string) { return bucket(this.scopeId, key) }
  #transaction<T>(fn: (session: Session) => T): T {
    return this.#db.transaction(() => {
      const s = new Session(this.#db, this.#options)
      s.reconcile()
      const value = fn(s)
      s.reconcile()
      s.flush()
      return value
    })
  }
  #mutate(fn: (session: Session) => Task) { return visible(this.#transaction(fn)) }

  can(action: TaskAction, actorId: string, task?: Task, subjectId?: string, detail?: unknown): boolean {
    return authorized(this.#options, action, actorId, task, subjectId, detail)
  }

  usesStore(store: Store): boolean { return this.#db === store }

  get(taskId: string, actorId: string): Task {
    const row = this.#db.get<Task>(this.#key('tasks'), taskId)
    ensure(row && this.can('read', actorId, row, taskId), 'Unavailable task or authorization')
    return visible(row)
  }
  list(actorId: string, roundId?: string): Task[] {
    const rows = roundId === undefined ? this.#db.list<Task>(this.#key('tasks'))
      : roundTasks(this.#db, this.scopeId, roundId)
    return rows.filter(t => this.can('read', actorId, t, t.id)).map(visible)
  }
  batches(actorId: string): Batch[] {
    return this.#db.list<Batch>(this.#key('batches')).filter(b =>
      this.can('inspect', actorId, undefined, b.id, b) && b.taskIds.every(id => {
        const task = this.#db.get<Task>(this.#key('tasks'), id)
        return task && this.can('read', actorId, task, id)
      }))
  }
  planVersion(roundId: string, actorId: string): number {
    ensure(this.can('read', actorId, undefined, roundId), 'Not authorized')
    return this.#db.get<number>(this.#key('plans'), roundId) ?? 0
  }
  plans(roundId: string, actorId: string): Dispatch[] {
    ensure(this.can('export', actorId, undefined, roundId), 'Not authorized')
    return this.#db.list<Dispatch>(this.#key('planHistory')).filter(p =>
      p.roundId === roundId && this.can('export', actorId, undefined, roundId, p))
  }
  facts(actorId: string, after = 0): TaskFact[] {
    const current = new Map(this.list(actorId).map(t => [t.id, t]))
    return this.#db.list<TaskFact>(this.#key('facts')).filter(fact => fact.seq > after
      && current.has(fact.taskId) && this.can('read', actorId, current.get(fact.taskId), fact.taskId, fact))
  }
  stats(actorId: string) {
    ensure(this.can('inspect', actorId), 'Not authorized')
    const s = new Session(this.#db, this.#options)
    return { ...s.slots, capacity: this.#options.capacity, concurrency: this.#options.concurrency,
      queued: [...s.batches.values()].filter(b => b.status === 'queued').length }
  }
  refresh(actorId: string) {
    this.#transaction(s => s.check('recover', actorId))
    return this.list(actorId)
  }

  exportState(actorId: string, base?: TaskCheckpoint) {
    return exportTasks(this.#db, this.#options, actorId, base)
  }

  importState(actorId: string, transfer: TaskTransfer, expectedDigest: string,
    choice?: { base: TaskTransfer, expectedLocal: string }) {
    return importTasks(this.#db, this.#options, actorId, transfer, expectedDigest, choice)
  }

  exportScope(actorId: string): TaskTransfer {
    const snapshot = this.exportState(actorId)
    requireMovableScope(snapshot)
    return snapshot
  }

  /** The host must authenticate the entire packet and its source before handing it to this adapter. */
  importScope(actorId: string, snapshot: unknown): void {
    requireMovableScope(snapshot)
    this.importState(actorId, snapshot, snapshot.head.digest)
  }

  dispatch(plan: Dispatch): Batch {
    return this.#db.transaction(() => dispatch(new Session(this.#db, this.#options), plan))
  }

  ready(actorId: string) {
    return this.list(actorId).filter(t => t.admitted && t.status === 'CONFIRMED'
      && t.assignee === actorId && this.can('claim', actorId, t, t.id))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.createdAt - b.createdAt)
  }

  claim(taskId: string, actorId: string, runId: string): Ticket {
    return this.#transaction(s => {
      const task = s.task(taskId, actorId, 'claim', name(runId))
      ensure(task.assignee === actorId && task.admitted && !task.ticket && task.status === 'CONFIRMED'
        && s.allow('admit', actorId, task, task.id), 'Task is not ready')
      ensure(s.slots.running < s.settings.concurrency, 'Concurrent execution limit')
      for (const other of s.tasks.values()) {
        if (other.ticket) ensure(!resourcesConflict(task, other), 'Conflicting resource claim')
      }
      const inputs = s.graph.evaluate(task, s.readResult)
      ensure(inputs.state === 'ready', 'Prerequisite unavailable')
      task.selections = inputs.selections
      task.ticket = {
        scopeId: this.scopeId, taskId, workId: task.workId, actorId, runId, attempt: ++task.attempt,
        inputRevision: task.inputRevision, assignmentRev: task.assignmentRev, revision: task.revision,
        nonce: randomUUID(),
      }
      task.leaseUntil = s.now + s.settings.leaseMs
      s.note(task, 'claim', { actorId, runId, inputs: inputs.selections })
      return structuredClone(task.ticket)
    })
  }

  verify(ticket: Ticket, action: 'progress' | 'submit' | 'deliver' = 'progress', detail?: unknown) {
    return this.#mutate(s => live(s, ticket, action, detail))
  }

  /** A completed status is historical. Consumers must separately verify the current release context. */
  usable(taskId: string, actorId: string, purpose: string) {
    const row = this.get(taskId, actorId)
    if (row.status !== 'DONE' || !row.result || row.retired ||
      !this.can('readInput', actorId, row, taskId, { purpose: name(purpose) })) return false
    const graph = new TaskGraph(new Map(roundTasks(this.#db, this.scopeId, row.roundId)
      .map(task => [task.id, task])), this.#options.maxDepth)
    if (!graph.available(row, (source, subjectId, result) =>
      this.can('readInput', actorId, source, subjectId, result)
        && (!this.#options.validity || this.#options.validity(source, result) === 'valid'))) return false
    return !this.#options.validity || this.#options.validity(row, row.result) === 'valid'
  }
  renew(ticket: Ticket) {
    return this.#mutate(s => {
      const task = live(s, ticket, 'progress')
      task.leaseUntil = s.now + s.settings.leaseMs
      return task
    })
  }

  saveProgress(ticket: Ticket, update: Omit<Adoption, 'actorId' | 'inputRevision'>) {
    return this.adopt(ticket, { ...update, actorId: ticket.actorId, inputRevision: ticket.inputRevision })
  }

  /** A late result is evidence for the new owner, never permission for the old run to commit. */
  adopt(ticket: Ticket, update: Adoption) {
    return this.#mutate(s => {
      const task = live(s, ticket, update.actorId === ticket.actorId ? 'progress' : 'adopt', update)
      name(update.id)
      name(update.actorId)
      name(update.evidence)
      name(update.part)
      artifact(update.result)
      ensure(update.inputRevision === task.inputRevision && same(task.inputVersions ?? [], update.inputs),
        'Changed input revision')
      const previous = task.progress.find(item => item.id === update.id)
      if (previous) {
        ensure(same(previous, update), 'Progress replay mismatch')
        return task
      }
      const conflict = task.progress.find(item => item.part === update.part
        && item.inputRevision === update.inputRevision && !same(item.result, update.result))
      task.progress.push(structuredClone(update))
      if (conflict) {
        registerWait(task, { id: 'evidence:' + update.part, revision: task.progress.length, reason: 'conflicting evidence' })
        endAttempt(task)
      }
      s.note(task, 'progress', { part: update.part, origin: update.actorId, conflict: !!conflict })
      return task
    })
  }

  suspend(ticket: Ticket, waits: Wait[], checkpoint: string) {
    return this.#mutate(s => {
      const task = live(s, ticket, 'pause', waits)
      ensure(waits.length, 'Empty suspension')
      for (const wait of waits) {
        if (registerWait(task, wait)) consumeCondition(s, task, wait)
      }
      if (task.waits.length) {
        s.release(task, name(checkpoint))
        s.note(task, 'suspend', { waits, checkpoint })
      }
      return task
    })
  }

  pause(taskId: string, actorId: string, wait: Wait, checkpoint?: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'pause', wait)
      if (!final(task) && registerWait(task, wait)) {
        if (consumeCondition(s, task, wait)) return task
        if (checkpoint) s.release(task, name(checkpoint))
        s.note(task, 'pause', wait)
      }
      return task
    })
  }

  /** Persist a verified result before its waiter exists. Bare approvals cannot satisfy a future attempt. */
  recordCondition(taskId: string, actorId: string, evidence: ConditionEvidence) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'resume', evidence)
      name(evidence.id)
      name(evidence.proof)
      name(evidence.wait.step)
      name(evidence.wait.operationId)
      name(evidence.wait.id)
      positive(evidence.wait.revision)
      const record = { ...evidence, actorId }
      const previous = task.conditions.find(c => c.id === evidence.id)
      if (previous) {
        ensure(same(previous, record), 'Conflicting condition replay')
        return task
      }
      ensure(task.revision === evidence.revision && task.inputRevision === evidence.inputRevision
        && task.assignmentRev === evidence.assignmentRev, 'Stale condition')
      task.conditions.push(record)
      if (!final(task) && !task.ticket && task.waits.some(w =>
        coordinate(w, evidence.wait) && w.revision === evidence.wait.revision)) consumeCondition(s, task, evidence.wait)
      s.note(task, 'condition', evidence)
      return task
    })
  }

  /** A verified stop acknowledgment relinquishes a running slot after an asynchronous pause request. */
  stopped(taskId: string, actorId: string, attempt: number, checkpoint: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'recover', { attempt, checkpoint })
      ensure(task.ticket && attempt === task.attempt &&
        (task.status === 'PAUSED' || task.status === 'BLOCKED' || (task.leaseUntil ?? 0) <= s.now),
      'No matching suspended or expired attempt')
      s.release(task, name(checkpoint))
      for (const wait of task.waits) consumeCondition(s, task, wait)
      s.note(task, 'stopped', { attempt, checkpoint })
      return task
    })
  }

  resume(taskId: string, actorId: string, wait: Wait) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'resume', wait)
      positive(wait.revision)
      name(wait.id)
      const match = task.waits.find(w => coordinate(wait, w) && w.revision === wait.revision)
      if (!final(task) && match) {
        ensure(!task.ticket, 'Await safe handoff before resuming')
        task.waits = task.waits.filter(w => w !== match)
        task.released = task.released.filter(w => !coordinate(wait, w))
        task.released.push(match)
        s.note(task, 'resume', wait)
      }
      return task
    })
  }

  reassign(taskId: string, actorId: string, assignee: string, expectedAssignment: number) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'reassign', { assignee, expectedAssignment })
      ensure(!final(task) && task.assignmentRev === expectedAssignment, 'Stale assignment')
      name(assignee)
      // Policy above certifies that any old external lease has been reclaimed or expired.
      endAttempt(task)
      task.assignmentRev++
      task.assignee = assignee
      task.admitted = false
      s.note(task, 'reassign', { actorId, assignee, assignmentRev: task.assignmentRev })
      return task
    })
  }

  submit(ticket: Ticket, result: Artifact) {
    return this.#mutate(s => {
      const task = live(s, ticket, 'submit', result)
      ensure(!task.previous?.some(item => item.version === result.version), 'Candidate version already used')
      task.candidate = artifact(result)
      endAttempt(task)
      s.note(task, 'submit', { candidate: task.candidate })
      return task
    })
  }

  accept(taskId: string, actorId: string, version: string, evidence: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'accept', { version, evidence: name(evidence) })
      ensure(task.candidate?.version === version && task.acceptance, 'Candidate version mismatch')
      if (task.accepted) {
        ensure(same(task.accepted, { actorId, version, evidence }), 'Conflicting acceptance')
        return task
      }
      ensure(task.status === 'WAITING_ACCEPT', 'Candidate not ready for acceptance')
      ensure(!s.settings.validity || s.settings.validity(structuredClone(task), structuredClone(task.candidate)) === 'valid',
        'Invalid candidate')
      task.accepted = { actorId, version, evidence }
      s.note(task, 'accept', task.accepted)
      return task
    })
  }

  requestChanges(taskId: string, actorId: string, version: string, reason: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'accept', { version, reason: name(reason) })
      ensure(!final(task) && task.candidate?.version === version && !task.operation, 'Candidate already released or stale')
      task.change = reason
      s.note(task, 'change', { version, reason })
      return task
    })
  }

  rework(taskId: string, actorId: string, version: string, basis: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'dispatch', { version, basis: name(basis) })
      ensure(task.status === 'CHANGES_REQUESTED' && task.candidate?.version === version, 'No matching rework')
      discardCandidate(task)
      task.revision++
      task.inputRevision++
      task.admitted = false
      s.note(task, 'rework', { version, basis })
      return task
    })
  }

  /** Independent workspace command. It cannot issue a new worker lease or consume a model slot. */
  beginDelivery(taskId: string, actorId: string, intent: Delivery) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'deliver', intent)
      ensure(task.status === 'ACCEPTED' && !task.reason && !task.operation
        && (!task.delivery?.writerId || actorId === task.delivery.writerId)
        && task.accepted?.version === intent.version && task.candidate?.ref === intent.ref
        && task.delivery?.target === intent.target && task.delivery.baseline === intent.baseline,
      'Delivery not authorized for this candidate and baseline')
      name(intent.operationId)
      ensure(!s.store.get(s.key('actions'), intent.operationId), 'Operation already registered')
      task.operation = structuredClone(intent)
      s.store.set(s.key('actions'), intent.operationId, { taskId, intent })
      s.note(task, 'delivery', { actorId, intent })
      return task
    })
  }

  receipt(taskId: string, actorId: string, receipt: DeliveryReceipt) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'receipt', receipt)
      name(receipt.evidence)
      name(receipt.operationId)
      ensure(['confirmed', 'unknown', 'conflict', 'rejected'].includes(receipt.state), 'Invalid receipt state')
      if (receipt.state === 'confirmed') {
        ensure(receipt.result, 'Missing delivered result')
        artifact(receipt.result)
      }
      const previous = task.receipts.findLast(r => r.operationId === receipt.operationId)
      if (previous && same(previous, receipt)) return task
      ensure(!previous || previous.state === 'unknown', 'Conflicting receipt')
      if (task.operation) {
        ensure(sameDelivery(task.operation, receipt), 'Wrong delivery receipt')
      } else {
        // An authorized independent verifier can report a previously dispatched operation early.
        ensure(task.candidate?.version === receipt.version && task.candidate.ref === receipt.ref
          && task.delivery?.target === receipt.target && task.delivery.baseline === receipt.baseline,
        'Receipt target or version mismatch')
        ensure(!s.store.get(s.key('actions'), receipt.operationId), 'Operation already registered')
        task.operation = {
          operationId: receipt.operationId, target: receipt.target, baseline: receipt.baseline,
          version: receipt.version, ref: receipt.ref,
        }
        s.store.set(s.key('actions'), receipt.operationId, { taskId, intent: task.operation })
      }
      task.receipts.push(structuredClone(receipt))
      s.note(task, 'receipt', receipt)
      return task
    })
  }

  fail(ticket: Ticket, reason: string) {
    return this.#mutate(s => {
      const task = live(s, ticket, 'submit', { failure: name(reason) })
      task.admitted = false
      task.status = 'FAILED'
      task.reason = reason
      endAttempt(task)
      s.note(task, 'failure', reason)
      return task
    })
  }

  cancel(taskId: string, actorId: string, reason: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'cancel', reason)
      s.cancel(task, name(reason))
      s.rebuild()
      return task
    })
  }

  replaceInput(taskId: string, actorId: string, inputRevision: number, alternate: string, evidence: string) {
    return this.#mutate(s => {
      const task = s.task(taskId, actorId, 'replaceInput', { alternate, evidence: name(evidence) })
      const selected = task.selections[0]
      ensure(!final(task) && !task.ticket && !task.operation && task.mode === 'ANY' &&
        task.inputRevision === inputRevision && selected && task.dependencies?.find(
          dep => dep.taskId === selected.taskId)?.substitutes?.includes(alternate), 'Substitute outside the plan')
      ensure(s.graph.evaluate(task, s.readResult).state !== 'ready', 'Current selection remains valid')
      const candidate = { ...task, dependencies: task.dependencies?.filter(dep => dep.taskId === alternate), selections: [] }
      const replacement = s.graph.evaluate(candidate, s.readResult)
      ensure(replacement.state === 'ready', 'Substitute is not ready')
      if (task.candidate) discardCandidate(task)
      task.selections = replacement.selections
      task.inputRevision++
      s.note(task, 'replaceInput', { selected, replacement: task.selections[0], evidence })
      return task
    })
  }

  /** Apply an independently established anomaly only to a queued dispatch, never a similarity score. */
  restrict(actorId: string, sourceId: string, requestId: string, restrictionId: string, evidence: string) {
    return this.#transaction(s => {
      const batch = s.batch(batchKey(sourceId, requestId))
      const detail = { actorId, requestId: name(restrictionId), evidence: name(evidence) }
      ensure(batch && batch.status === 'queued', 'Not a queued dispatch')
      s.check('quarantine', actorId, undefined, batch.id, detail)
      if (batch.restricted) ensure(same(batch.restricted, detail), 'Conflicting restriction')
      else if (!this.#db.get(s.key('resolved'), JSON.stringify([batch.id, restrictionId]))) {
        batch.restricted = detail
      }
      return batch
    })
  }

  unrestrict(actorId: string, sourceId: string, requestId: string, restrictionId: string) {
    return this.#transaction(s => {
      const batch = s.batch(batchKey(sourceId, requestId))
      ensure(batch, 'Unknown batch')
      s.check('quarantine', actorId, undefined, batch.id, { resolving: restrictionId })
      if (batch.restricted?.requestId === restrictionId) {
        this.#db.set(s.key('resolved'), JSON.stringify([batch.id, restrictionId]), batch.restricted)
        delete batch.restricted
      }
      return batch
    })
  }
}

export type TaskScheduler = BuiltinTaskScheduler
export const TaskScheduler = harnessClass('TaskScheduler', BuiltinTaskScheduler, import.meta.url)

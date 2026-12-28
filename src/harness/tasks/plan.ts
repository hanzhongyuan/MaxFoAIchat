import { ensure, final, fingerprint, name, positive } from './contracts.ts'
import type { Amendment, Batch, Dispatch, Task, TaskSpec } from './contracts.ts'
import { validateSpec } from './graph.ts'
import { endAttempt } from './session.ts'
import type { Session } from './session.ts'

export function newTask(spec: TaskSpec, plan: Dispatch, batch: Batch, s: Session): Task {
  validateSpec(spec)
  // Copy only known fields. A plan may not inject lease state, a prior acceptance, or a result.
  const task: Task = {
    id: spec.id, requirement: spec.requirement, assignee: spec.assignee,
    workId: spec.id, supersedes: spec.supersedes,
    container: spec.container, parentId: spec.parentId, optional: spec.optional,
    sharedWith: spec.sharedWith, acceptance: spec.acceptance, delivery: spec.delivery,
    dependencies: spec.dependencies, mode: spec.mode, priority: spec.priority, weight: spec.weight,
    readResources: spec.readResources, writeResources: spec.writeResources,
    comparison: spec.comparison, inputVersions: spec.inputVersions,
    scopeId: s.settings.scopeId, roundId: plan.roundId, sourceId: plan.sourceId,
    batchId: batch.id, revision: 1, assignmentRev: 1, inputRevision: 1,
    planVersion: batch.planVersion, status: 'CONFIRMED', admitted: false, attempt: 0,
    waits: [], released: [], conditions: [], selections: [], progress: [], receipts: [], childrenToRun: [],
    createdAt: s.now, updatedAt: s.now,
  }
  if (spec.supersedes !== undefined) {
    const prior = s.task(name(spec.supersedes), plan.actorId ?? plan.sourceId, 'dispatch', spec)
    ensure(prior.sourceId === plan.sourceId && prior.roundId === plan.roundId
      && prior.status === 'DONE' && prior.result, 'Invalid superseded result')
    task.workId = prior.workId
    task.inputRevision = prior.inputRevision + 1
    task.attempt = prior.attempt
  }
  return structuredClone(task)
}

export function discardCandidate(task: Task) {
  if (task.operation) {
    const receipt = task.receipts.findLast(r => r.operationId === task.operation?.operationId)
    ensure(receipt && (receipt.state === 'conflict' || receipt.state === 'rejected'),
      'Unresolved or already successful external action')
  }
  if (task.candidate) (task.previous ??= []).push(task.candidate)
  delete task.candidate
  delete task.operation
  delete task.accepted
  delete task.change
}

const mutableFields = new Set([
  'requirement', 'parentId', 'optional', 'sharedWith', 'acceptance', 'delivery', 'dependencies',
  'mode', 'priority', 'weight', 'readResources', 'writeResources', 'comparison', 'inputVersions',
])

function amend(s: Session, change: Amendment, plan: Dispatch, version: number) {
  const task = s.task(change.taskId, plan.actorId ?? plan.sourceId, 'dispatch', change)
  ensure(task.sourceId === plan.sourceId && task.roundId === plan.roundId, 'Wrong dispatch owner or round')
  ensure(task.revision === change.revision && !task.retired, 'Stale amendment')
  name(change.basis, 'amendment basis')
  if (change.remove) {
    ensure(!change.replace && !change.waitFor, 'Ambiguous amendment')
    s.cancel(task, change.basis)
    task.retired = true
  } else {
    ensure(!final(task), 'Terminal work cannot restart')
    if (change.checkpoint) s.release(task, name(change.checkpoint))
    ensure(!task.ticket, 'Running task needs safe handoff')
    if (change.replace) {
      for (const field of Object.keys(change.replace)) ensure(mutableFields.has(field), 'Invalid amendment field')
      discardCandidate(task)
      Object.assign(task, structuredClone(change.replace))
      task.selections = []
      task.inputRevision++
      validateSpec(task)
    }
    if (change.waitFor) {
      ensure(!task.candidate, 'Re-evaluate candidate before extending its prerequisites')
      task.childrenToRun = [...new Set([...task.childrenToRun, ...change.waitFor])]
    }
    endAttempt(task)
  }
  task.revision++
  task.planVersion = version
  s.note(task, 'amend', change)
}

export function batchKey(sourceId: string, requestId: string) {
  return fingerprint([name(sourceId, 'source'), name(requestId, 'dispatch request')])
}

export function dispatch(s: Session, plan: Dispatch): Batch {
  const id = batchKey(plan.sourceId, plan.requestId)
  const actorId = plan.actorId ?? plan.sourceId
  name(plan.roundId, 'round')
  s.check('dispatch', actorId, undefined, plan.sourceId, plan)
  ensure(['direct', 'review', 'echo'].includes(plan.origin ?? 'direct'), 'An observer cannot dispatch')
  const { actorId: _actor, origin: _origin, ...content } = plan
  const digest = fingerprint(content)
  const previous = s.batch(id)
  if (previous) {
    ensure(s.store.get<string>(s.key('digests'), id) === digest, 'Request content conflict')
    for (const key of previous.taskIds) s.task(key, actorId, 'read')
    return previous
  }
  ensure(plan.origin !== 'echo', 'Echo has no dispatched request')
  s.loadRound(plan.roundId)
  ensure(plan.tasks.length || plan.amendments?.length, 'Empty plan')
  ensure(Number.isSafeInteger(plan.priority ?? 0), 'Invalid priority')
  const current = s.store.get<number>(s.key('plans'), plan.roundId) ?? 0
  if (plan.amendments?.length || plan.expectedPlanVersion !== undefined) {
    ensure(current === plan.expectedPlanVersion, 'Stale plan revision')
  }
  const batch: Batch = {
    id, sourceId: plan.sourceId, requestId: plan.requestId, roundId: plan.roundId,
    taskIds: plan.tasks.map(t => t.id), required: plan.tasks.filter(t => !t.container).length,
    capacity: s.settings.capacity, priority: plan.priority ?? 0, planVersion: current + 1,
    createdAt: s.now, status: 'queued', reason: 'waiting for admission',
  }
  const reject = (reason: string): Batch => {
    batch.taskIds = []
    batch.planVersion = current
    batch.status = 'rejected'
    batch.reason = reason
    s.store.set(s.key('digests'), id, digest)
    s.store.set(s.key('batches'), id, batch)
    return batch
  }
  if (batch.required > s.settings.capacity) return reject('batch exceeds capacity')
  const planned = [...s.tasks.values()].filter(t => !final(t)).length
  if (planned + plan.tasks.length > s.settings.maxPlanSize) return reject('plan size limit')
  const original = new Map([...s.tasks.values()].map(t => [t.id, t.status]))
  for (const spec of plan.tasks) {
    ensure(!s.tasks.has(spec.id) && !s.store.get(s.key('tasks'), spec.id), 'Task identity conflict')
    const task = newTask(spec, plan, batch, s)
    s.check('dispatch', actorId, task, task.id)
    s.tasks.set(spec.id, task)
    s.note(task, 'dispatch', { requestId: plan.requestId, sourceId: plan.sourceId })
  }
  for (const task of plan.tasks) {
    for (const owner of [task.parentId, ...task.sharedWith ?? []]) {
      if (owner) {
        const parent = s.tasks.get(owner)
        ensure(parent && !final(parent) && !parent.retired && parent.roundId === plan.roundId, 'Invalid parent')
        s.check('dispatch', actorId, parent, task.id)
      }
    }
  }
  const touched = new Set<string>()
  for (const change of plan.amendments ?? []) {
    ensure(original.has(change.taskId) && !touched.has(change.taskId), 'Invalid amended item')
    touched.add(change.taskId)
    amend(s, change, plan, positive(batch.planVersion))
  }
  const graph = s.rebuild()
  for (const id of [...batch.taskIds, ...touched]) {
    const task = graph.require(id)
    if (task.retired) continue
    for (const dep of [...task.dependencies ?? [], ...task.childrenToRun.map(taskId => ({ taskId }))]) {
      const upstream = graph.require(dep.taskId)
      ensure(!upstream.retired && upstream.roundId === task.roundId, 'Out-of-scope prerequisite')
      s.check('read', actorId, upstream, task.id)
    }
  }
  const blocked = graph.blockedBy(new Set(batch.taskIds))
  const trapped = [...s.tasks.values()].filter(t => t.admitted && !final(t) && blocked.has(t.id)).length
  // No staged task is flushed on refusal. Only the durable decision survives the request.
  if (trapped + batch.required > s.settings.capacity) return reject('insufficient independent releases')
  s.batches.set(id, batch)
  s.store.set(s.key('digests'), id, digest)
  s.store.set(s.key('plans'), plan.roundId, batch.planVersion)
  s.store.set(s.key('planHistory'), JSON.stringify([plan.roundId, batch.planVersion]), content)
  s.reconcile()
  s.flush()
  return batch
}

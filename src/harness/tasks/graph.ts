import { harnessClass } from '../parts/index.ts'
import { artifact, ensure, final, name, positive, same } from './contracts.ts'
import type { Dependency, Selection, Task, TaskSpec } from './contracts.ts'

export type PrerequisiteState = 'ready' | 'pending' | 'impossible'
export type ReadResult = (consumer: Task, source: Task) => 'valid' | 'pending' | 'invalid'

export function validateSpec(task: TaskSpec) {
  name(task.id)
  name(task.requirement, 'requirement')
  name(task.assignee, 'assignee')
  if (task.mode !== undefined) ensure(['ANY', 'ALL'].includes(task.mode), 'Invalid dependency mode')
  if (task.priority !== undefined) ensure(Number.isSafeInteger(task.priority), 'Invalid priority')
  if (task.weight !== undefined) positive(task.weight, 'weight')
  if (task.delivery) {
    name(task.delivery.target, 'delivery target')
    name(task.delivery.baseline, 'delivery baseline')
    if (task.delivery.writerId !== undefined) name(task.delivery.writerId, 'workspace owner')
    ensure(task.acceptance === true, 'Official delivery requires explicit acceptance')
  }
  ensure(!task.container || (!task.acceptance && !task.delivery), 'Aggregate cannot submit a candidate')
  if (task.parentId !== undefined) name(task.parentId, 'parent')
  const seen = new Set<string>()
  for (const edge of task.dependencies ?? []) {
    name(edge.taskId)
    ensure(!seen.has(edge.taskId), 'Duplicate prerequisite')
    seen.add(edge.taskId)
    ensure(['SUCCESS', 'FAILED', 'FINISHED'].includes(edge.outcome ?? 'SUCCESS'), 'Invalid prerequisite')
  }
  for (const edge of task.dependencies ?? []) {
    for (const substitute of edge.substitutes ?? []) {
      ensure(task.mode === 'ANY' && substitute !== edge.taskId && seen.has(substitute), 'Invalid substitute')
    }
  }
  for (const ref of task.inputVersions ?? []) {
    name(ref.sourceId)
    artifact(ref)
  }
  for (const id of [...task.readResources ?? [], ...task.writeResources ?? [], ...task.sharedWith ?? []]) name(id)
}

function oneEdge(task: Task, edge: Dependency, source: Task, read: ReadResult): PrerequisiteState {
  if (!final(source)) return 'pending'
  const outcome = edge.outcome ?? 'SUCCESS'
  if ((outcome === 'SUCCESS' && source.status !== 'DONE')
      || (outcome === 'FAILED' && source.status !== 'FAILED')) return 'impossible'
  if (!edge.needsResult) return 'ready'
  if (!source.result) return 'impossible'
  const state = read(task, source)
  return state === 'valid' ? 'ready' : state === 'invalid' ? 'impossible' : 'pending'
}

/** Children wait for their parents' preconditions, not for parents to complete. */
class BuiltinTaskGraph {
  readonly tasks: ReadonlyMap<string, Task>
  readonly superseded = new Set<string>()
  readonly children = new Map<string, Task[]>()
  readonly ancestors = new Map<string, Task[]>()
  readonly order: Task[] = []

  constructor(tasks: ReadonlyMap<string, Task>, maxDepth: number) {
    this.tasks = tasks
    for (const task of tasks.values()) {
      if (task.supersedes !== undefined) {
        const prior = this.require(task.supersedes)
        ensure(prior.id !== task.id && prior.status === 'DONE' && prior.roundId === task.roundId
          && prior.sourceId === task.sourceId && task.workId === prior.workId
          && task.inputRevision > prior.inputRevision && task.attempt >= prior.attempt
          && !this.superseded.has(prior.id), 'Conflicting result revision')
        this.superseded.add(prior.id)
      } else ensure(task.workId === task.id, 'Invalid work lineage')
      const owners = [...(task.parentId ? [task.parentId] : []), ...task.sharedWith ?? []]
      ensure(new Set(owners).size === owners.length, 'Duplicate demand owner')
      for (const id of owners) {
        this.require(id)
        const children = this.children.get(id) ?? []
        children.push(task)
        this.children.set(id, children)
      }
      const chain: Task[] = []
      const seen = new Set([task.id])
      let parentId = task.parentId
      while (parentId) {
        ensure(!seen.has(parentId), 'Parent cycle')
        seen.add(parentId)
        ensure(seen.size <= maxDepth, 'Task depth limit')
        const parent = this.require(parentId)
        chain.push(parent)
        parentId = parent.parentId
      }
      this.ancestors.set(task.id, chain)
    }
    const remaining = new Map<string, number>()
    const successors = new Map<string, Task[]>()
    for (const task of tasks.values()) {
      const before = new Set<string>()
      for (const owner of [task, ...this.parents(task)]) {
        for (const edge of owner.dependencies ?? []) {
          const dependency = this.require(edge.taskId)
          ensure(!this.parents(dependency).includes(owner) && !this.parents(owner).includes(dependency),
            'Direct prerequisite between ancestor and descendant')
          before.add(edge.taskId)
        }
      }
      for (const child of this.required(task)) before.add(child.id)
      for (const id of task.childrenToRun) before.add(this.require(id).id)
      remaining.set(task.id, before.size)
      if (!before.size) this.order.push(task)
      for (const id of before) {
        const after = successors.get(id) ?? []
        after.push(task)
        successors.set(id, after)
      }
    }
    // Iterative Kahn ordering also handles long, shallow dependency chains.
    for (const current of this.order) {
      for (const next of successors.get(current.id) ?? []) {
        const count = remaining.get(next.id)! - 1
        remaining.set(next.id, count)
        if (!count) this.order.push(next)
      }
    }
    ensure(this.order.length === tasks.size, 'Cyclic task or implied parent wait')
  }

  require(id: string): Task {
    const task = this.tasks.get(id)
    ensure(task, 'Missing prerequisite or owner')
    return task
  }

  /** Historical success remains immutable. Only actual result references carry invalidation. */
  available(root: Task, allowed: (source: Task, subjectId: string, result: NonNullable<Task['result']>) => boolean) {
    const pending = [root]
    const visited = new Set<string>()
    for (const task of pending) {
      if (visited.has(task.id)) continue
      visited.add(task.id)
      if (task.retired || this.superseded.has(task.id)) return false
      for (const edge of task.selections) {
        if (!edge.result) continue
        const source = this.require(edge.taskId)
        if (!same(source.result, edge.result) || !allowed(source, task.id, edge.result)) return false
        pending.push(source)
      }
      for (const input of task.inputVersions ?? []) {
        const source = this.tasks.get(input.sourceId)
        if (!allowed(source ?? task, input.sourceId, input)) return false
        if (source) pending.push(source)
      }
    }
    return true
  }

  parents(task: Task): Task[] { return this.ancestors.get(task.id) ?? [] }
  required(task: Task): Task[] {
    return (this.children.get(task.id) ?? []).filter(child => !child.optional && !child.retired)
  }

  evaluate(task: Task, read: ReadResult, pinned = true): {
    state: PrerequisiteState; selections: Selection[]
  } {
    let pending = false
    const selections: Selection[] = []
    for (const owner of [task, ...this.parents(task)]) {
      const deps = owner.dependencies ?? []
      if (deps.length === 0) continue
      const any = owner.mode === 'ANY'
      const fixed = pinned && any && owner.selections[0]
      const results = deps.map(edge => {
        const source = this.require(edge.taskId)
        const state = oneEdge(task, edge, source, read)
        const choice: Selection = { taskId: source.id, outcome: source.status }
        if (edge.needsResult) choice.result = source.result
        return { choice, state }
      })
      const ready = results.filter(entry => entry.state === 'ready')
      if (fixed) {
        if (!ready.some(entry => same(entry.choice, fixed))) pending = true
        if (owner === task) selections.push(fixed)
      } else if (any) {
        if (results.every(entry => entry.state === 'impossible')) return { state: 'impossible', selections: [] }
        if (!ready.length) pending = true
        else if (owner === task) selections.push(ready[0].choice)
      } else {
        if (results.some(entry => entry.state === 'impossible')) return { state: 'impossible', selections: [] }
        if (ready.length !== results.length) pending = true
        if (owner === task) selections.push(...ready.map(r => r.choice))
      }
    }
    for (const id of task.childrenToRun) {
      const child = this.require(id)
      if (!final(child)) pending = true
      else if (child.status !== 'DONE') return { state: 'impossible', selections: [] }
    }
    return { state: pending ? 'pending' : 'ready', selections }
  }

  /** Tasks that cannot release their slots before the new batch runs. */
  blockedBy(ids: Set<string>): Set<string> {
    const blocked = new Set(ids)
    for (const task of this.order) {
      if (final(task)) continue
      const depends = [task, ...this.parents(task)].some(owner => {
        const waiting = owner.selections.length ? owner.selections : owner.dependencies ?? []
        return owner.mode === 'ANY'
          ? waiting.length > 0 && waiting.every(edge => blocked.has(edge.taskId))
          : waiting.some(edge => blocked.has(edge.taskId))
      })
      if (depends || task.childrenToRun.some(id => blocked.has(id))
          || this.required(task).some(child => blocked.has(child.id))) blocked.add(task.id)
    }
    return blocked
  }
}

export function resourcesConflict(a: Task, b: Task): boolean {
  const writes = new Set(a.writeResources ?? [])
  const reads = new Set(a.readResources ?? [])
  return (b.writeResources ?? []).some(id => writes.has(id) || reads.has(id))
    || (b.readResources ?? []).some(id => writes.has(id))
}

export type TaskGraph = BuiltinTaskGraph
export const TaskGraph = harnessClass('TaskGraph', BuiltinTaskGraph, import.meta.url)

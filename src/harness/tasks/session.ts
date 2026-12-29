import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { bucket, ensure, final } from './contracts.ts'
import type { Access, Batch, SchedulerOptions, Task, TaskAction, TaskFact } from './contracts.ts'
import { TaskGraph } from './graph.ts'

export type Settings = Readonly<Required<Pick<SchedulerOptions,
  'scopeId' | 'capacity' | 'concurrency' | 'maxDepth' | 'maxPlanSize' | 'leaseMs'
  | 'reserveAfterMs' | 'reserveForMs' | 'now'>> & SchedulerOptions>

interface RoundIndex { tasks: string[]; batches: string[] }
interface ActiveIndex { position: number; rounds: string[] }

function indexAtHead(store: Store, scopeId: string) {
  const meta = bucket(scopeId, 'meta')
  const active = store.get<ActiveIndex>(meta, 'active')
  return active && active.position === store.get<number>(meta, 'seq') ? active : undefined
}

export function roundTasks(store: Store, scopeId: string, roundId: string): Task[] {
  const rows = bucket(scopeId, 'tasks')
  if (!indexAtHead(store, scopeId)) return store.list<Task>(rows).filter(t => t.roundId === roundId)
  const index = store.get<RoundIndex>(bucket(scopeId, 'membership'), roundId)
  return (index?.tasks ?? []).map(id => {
    const record = store.get<Task>(rows, id)
    ensure(record && record.roundId === roundId, 'Task index requires recovery')
    return record
  })
}

export function authorized(options: SchedulerOptions, action: TaskAction, actorId: string,
  task?: Task, subjectId?: string, detail?: unknown): boolean {
  if (!actorId || !options.authorize) return false
  const request: Access = { scopeId: options.scopeId, action, actorId, task, subjectId, detail }
  return options.authorize(structuredClone(request)) === true
}

export function endAttempt(task: Task) {
  delete task.ticket
  delete task.leaseUntil
}

function finish(task: Task, status: 'DONE' | 'FAILED' | 'CANCELLED' | 'SKIPPED', reason?: string) {
  task.status = status
  task.reason = reason
  task.admitted = false
  endAttempt(task)
}

export function sameDelivery(a: { operationId: string; target: string; baseline: string; version: string; ref: string },
  b: { operationId: string; target: string; baseline: string; version: string; ref: string }) {
  return a.operationId === b.operationId && a.target === b.target && a.baseline === b.baseline
    && a.version === b.version && a.ref === b.ref
}

/** Mutable scope snapshot used only inside one synchronous Store transaction. */
class BuiltinTaskSession {
  readonly store: Store
  readonly settings: Settings
  readonly now: number
  readonly tasks = new Map<string, Task>()
  readonly batches = new Map<string, Batch>()
  readonly #originalTasks = new Map<string, string>()
  readonly #originalBatches = new Map<string, string>()
  readonly #loaded = new Set<string>()
  readonly #indexed: boolean
  readonly #details = new Map<string, { kind: string; detail?: unknown }>()
  #graph?: TaskGraph

  constructor(store: Store, settings: Settings) {
    this.store = store
    this.settings = settings
    this.now = settings.now()
    // Quotas span live rounds in this scope. Closed rounds are fetched only for a
    // targeted replay, receipt or append. The index is disposable, never authority.
    const active = indexAtHead(store, settings.scopeId)
    this.#indexed = !!active
    if (active) {
      for (const round of active.rounds) this.loadRound(round, true)
    } else {
      for (const row of store.list<Task>(this.key('tasks'))) this.#rememberTask(row)
      for (const row of store.list<Batch>(this.key('batches'))) this.#rememberBatch(row)
    }
  }

  #rememberTask(row: Task) {
    this.tasks.set(row.id, row)
    this.#originalTasks.set(row.id, JSON.stringify(row))
  }
  #rememberBatch(row: Batch) {
    this.batches.set(row.id, row)
    this.#originalBatches.set(row.id, JSON.stringify(row))
  }
  loadRound(roundId: string, required = false) {
    if (!this.#indexed || this.#loaded.has(roundId)) return
    const index = this.store.get<RoundIndex>(this.key('membership'), roundId)
    if (!index) {
      ensure(!required && !this.store.get(this.key('plans'), roundId), 'Missing round index')
      return
    }
    for (const id of index.tasks) {
      const task = this.store.get<Task>(this.key('tasks'), id)
      ensure(task && task.roundId === roundId, 'Missing indexed task')
      this.#rememberTask(task)
    }
    for (const id of index.batches) {
      const batch = this.store.get<Batch>(this.key('batches'), id)
      ensure(batch && batch.roundId === roundId, 'Missing indexed batch')
      this.#rememberBatch(batch)
    }
    this.#loaded.add(roundId)
    this.#graph = undefined
  }
  batch(id: string) {
    const row = this.batches.get(id) ?? this.store.get<Batch>(this.key('batches'), id)
    if (row && row.status !== 'rejected') this.loadRound(row.roundId)
    return this.batches.get(id) ?? row
  }

  key(name: string) { return bucket(this.settings.scopeId, name) }
  get graph() { return this.#graph ??= new TaskGraph(this.tasks, this.settings.maxDepth) }
  rebuild() { this.#graph = undefined; return this.graph }

  allow(action: TaskAction, actorId: string, task?: Task, subjectId?: string, detail?: unknown) {
    return authorized(this.settings, action, actorId, task, subjectId, detail)
  }
  check(action: TaskAction, actorId: string, task?: Task, subjectId?: string, detail?: unknown) {
    ensure(this.allow(action, actorId, task, subjectId, detail), 'Not authorized')
  }
  task(id: string, actorId: string, action: TaskAction, detail?: unknown): Task {
    if (!this.tasks.has(id)) {
      const previous = this.store.get<Task>(this.key('tasks'), id)
      if (previous) this.loadRound(previous.roundId)
    }
    const task = this.tasks.get(id)
    ensure(task && this.allow(action, actorId, task, id, detail), 'Unavailable task or authorization')
    return task
  }

  readResult = (consumer: Task, source: Task) => {
    const actorId = consumer.candidate && consumer.delivery?.writerId || consumer.assignee
    if (!source.result || !this.allow('readInput', actorId, source, consumer.id)
      || !this.graph.available(source, (origin, subjectId, result) =>
        this.allow('readInput', actorId, origin, subjectId, result) &&
        (!this.settings.validity || this.settings.validity(structuredClone(origin), structuredClone(result)) === 'valid'))) {
      return 'pending' as const
    }
    return this.settings.validity?.(structuredClone(source), structuredClone(source.result)) ?? 'valid'
  }

  #validInputs(task: Task) {
    const actorId = task.candidate && task.delivery?.writerId || task.assignee
    return (task.inputVersions ?? []).every(input => {
      const source = this.tasks.get(input.sourceId)
      return !source?.retired && !this.graph.superseded.has(input.sourceId)
        && (!source?.result || this.readResult(task, source) === 'valid')
        && this.allow('readInput', actorId, task, input.sourceId, input)
        && (!this.settings.validity || this.settings.validity(structuredClone(source ?? task), structuredClone(input)) === 'valid')
    })
  }

  note(task: Task, kind: string, detail?: unknown) {
    this.#details.set(task.id, { kind, detail })
  }

  get slots() {
    let occupied = 0
    let running = 0
    for (const row of this.tasks.values()) {
      if (row.admitted && !row.container && !final(row)) occupied++
      if (row.ticket) running++
    }
    return { occupied, running, free: this.settings.capacity - occupied }
  }

  /** Only an authoritative host hand-off may free the slot of an in-flight worker. */
  release(task: Task, checkpoint: string) {
    if (task.ticket) {
      ensure(this.settings.canRelease?.(structuredClone(task), checkpoint) === true, 'Checkpoint not released')
    }
    task.checkpoint = checkpoint
    task.admitted = false
    endAttempt(task)
  }

  cancel(task: Task, reason: string) {
    if (final(task)) return
    finish(task, 'CANCELLED', reason)
    this.note(task, 'cancel', reason)
    for (const child of this.graph.children.get(task.id) ?? []) {
      if (final(child)) continue
      const owners = [child.parentId, ...child.sharedWith ?? []]
        .filter((id): id is string => !!id && id !== task.id && !final(this.graph.require(id)))
      if (!owners.length) {
        this.cancel(child, reason)
        continue
      }
      // A sibling demand can survive, but only after its inputs have been revalidated.
      child.parentId = owners[0]
      child.sharedWith = owners.slice(1)
      child.revision++
      child.inputRevision++
      endAttempt(child)
      child.admitted = false
      if (!this.allow('adopt', child.assignee, child, task.id, { remaining: owners })) {
        child.waits.push({ id: 'demand:' + task.id, revision: child.revision, reason: 'revalidate shared inputs' })
      }
      this.note(child, 'detach', { cancelled: task.id, remaining: owners })
    }
  }

  #derive(task: Task) {
    if (final(task)) return
    task.reason = undefined
    const parents = this.graph.parents(task)
    if (parents.some(p => ['CANCELLED', 'SKIPPED', 'FAILED'].includes(p.status))) {
      this.cancel(task, 'owner stopped')
      return
    }
    const waits = task.waits.length || parents.some(parent => parent.waits.length)
    const blocked = this.graph.evaluate(task, this.readResult)
    const children = this.graph.required(task)
    // A new status cannot erase evidence of a potentially completed operation.
    if (waits) {
      task.status = 'PAUSED'
      task.reason = 'waiting for conditions'
      if (!task.ticket) task.admitted = false
      return
    }
    if (!this.#validInputs(task)) {
      task.status = 'BLOCKED'
      task.reason = 'input eligibility'
      if (!task.ticket) task.admitted = false
      return
    }
    if (blocked.state === 'impossible' && !task.operation && !task.ticket) {
      finish(task, 'SKIPPED', 'impossible prerequisite')
      return
    }
    if (blocked.state !== 'ready') {
      task.status = 'BLOCKED'
      task.reason = 'prerequisite'
      if (!task.ticket) task.admitted = false
      return
    }
    const complete = children.every(child => child.status === 'DONE')
    if (task.container) {
      task.admitted = false
      if (children.some(child => final(child) && child.status !== 'DONE')) finish(task, 'FAILED', 'required child failed')
      else if (children.length && complete) finish(task, 'DONE')
      else task.status = 'BLOCKED'
      return
    }
    if (task.change) {
      task.status = 'CHANGES_REQUESTED'
      task.reason = task.change
      task.admitted = false
      return
    }
    if (!task.candidate) {
      task.status = task.ticket ? 'RUNNING' : 'CONFIRMED'
      return
    }
    task.admitted = false
    if (task.acceptance && !task.accepted) {
      task.status = 'WAITING_ACCEPT'
      return
    }
    task.status = 'ACCEPTED'
    if (!complete) {
      if (children.some(child => final(child) && child.status !== 'DONE') && !task.operation) {
        task.status = 'CHANGES_REQUESTED'
        task.change = 'required child failed'
      }
      task.reason = task.change ?? 'required children'
      return
    }
    if (this.settings.validity && this.settings.validity(structuredClone(task), structuredClone(task.candidate)) !== 'valid') {
      task.reason = 'candidate validity'
      return
    }
    if (task.delivery) {
      const intent = task.operation
      if (!intent) return
      const receipt = task.receipts.findLast(item => sameDelivery(intent, item))
      if (!receipt || receipt.state === 'unknown') {
        task.status = 'CHECKING'
        task.reason = 'delivery pending'
        return
      }
      if (receipt.state !== 'confirmed' || !receipt.result) {
        task.status = 'CHANGES_REQUESTED'
        task.change = receipt.state
        return
      }
      task.result = receipt.result
    } else task.result = task.candidate
    finish(task, 'DONE')
  }

  #admissible(task: Task, group: Set<string>): boolean {
    if (task.status !== 'CONFIRMED' || task.ticket || task.candidate || task.waits.length || task.container || task.change) return false
    if (this.graph.parents(task).some(p => p.waits.length || p.retired)) return false
    if (!this.#validInputs(task) || !this.allow('admit', task.assignee, task, task.id)) return false
    if (task.childrenToRun.some(id => !final(this.graph.require(id)))) return false
    const unmet = (id: string) => {
      const upstream = this.graph.require(id)
      return !group.has(id) && !final(upstream) && !upstream.admitted
    }
    for (const owner of [task, ...this.graph.parents(task)]) {
      const deps = owner.selections.length ? owner.selections : owner.dependencies ?? []
      if (deps.length && (owner.mode === 'ANY' ? deps.every(d => unmet(d.taskId)) : deps.some(d => unmet(d.taskId)))) return false
    }
    return true
  }

  #admit() {
    let free = this.slots.free
    // Safe suspensions, rework and newly ready nodes in an admitted plan take precedence
    // over fresh batches. A blocked descendant never borrows a predecessor's slot.
    const resumed = [...this.tasks.values()]
      .filter(t => !t.admitted && t.status === 'CONFIRMED' && !t.container && this.batches.get(t.batchId)?.status === 'admitted')
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.createdAt - b.createdAt)
    for (const task of resumed) {
      if (free <= 0) break
      if (this.#admissible(task, new Set())) {
        task.admitted = true
        free--
      }
    }
    const waiting = [...this.batches.values()].filter(b => b.status === 'queued' && !b.restricted)
    // Age is a priority boost. Stable sort preserves the persisted insertion order for ties.
    const score = (b: Batch) => b.priority + Math.floor((this.now - b.createdAt) / 60000)
    waiting.sort((a, b) => score(b) - score(a) || a.createdAt - b.createdAt)
    const available = (b: Batch) => b.taskIds.map(id => this.graph.require(id))
      .filter(t => !t.container && t.status === 'CONFIRMED')
    for (const batch of waiting) {
      const group = available(batch)
      const ids = new Set(group.map(t => t.id))
      if (group.some(t => !this.#admissible(t, ids))) {
        if (batch.reserveUntil && batch.reserveUntil > this.now) batch.reserveUntil = this.now
        continue
      }
      if (group.length > free) {
        if (free > 0 && this.now - batch.createdAt >= this.settings.reserveAfterMs) {
          const dependent = this.graph.blockedBy(ids)
          const independent = [...this.tasks.values()].filter(t => t.status === 'RUNNING'
            && (t.leaseUntil ?? 0) > this.now && !dependent.has(t.id))
          if (independent.length + free >= group.length) {
            // One bounded reservation, never renewed just by rescanning the same batch.
            batch.reserveUntil ??= this.now + this.settings.reserveForMs
            if (batch.reserveUntil > this.now) return
          } else if (batch.reserveUntil && batch.reserveUntil > this.now) batch.reserveUntil = this.now
        }
        continue
      }
      batch.status = 'admitted'
      delete batch.reserveUntil
      delete batch.reason
      for (const task of group) task.admitted = true
      free -= group.length
    }
  }

  reconcile() {
    for (const task of this.graph.order) this.#derive(task)
    this.#admit()
  }

  flush() {
    let seq = this.store.get<number>(this.key('meta'), 'seq') ?? 0
    const initial = seq
    for (const [id, task] of this.tasks) {
      if (this.#originalTasks.get(id) === JSON.stringify(task)) continue
      task.updatedAt = this.now
      this.store.set(this.key('tasks'), id, task)
      const note = this.#details.get(id)
      const fact: TaskFact = {
        seq: ++seq, at: this.now, taskId: id, roundId: task.roundId, revision: task.revision,
        kind: note?.kind ?? 'reconciled', status: task.status, attempt: task.attempt,
        result: task.result, detail: note?.detail,
      }
      this.store.set(this.key('facts'), String(seq), fact)
    }
    if (seq !== initial) this.store.set(this.key('meta'), 'seq', seq)
    for (const [id, batch] of this.batches) {
      if (this.#originalBatches.get(id) !== JSON.stringify(batch)) this.store.set(this.key('batches'), id, batch)
    }
    const live = new Set<string>()
    const members = new Map<string, RoundIndex>()
    const round = (id: string) => {
      if (!members.has(id)) members.set(id, { tasks: [], batches: [] })
      return members.get(id)!
    }
    for (const t of this.tasks.values()) {
      round(t.roundId).tasks.push(t.id)
      if (!final(t)) live.add(t.roundId)
    }
    for (const b of this.batches.values()) {
      if (b.status !== 'rejected') round(b.roundId).batches.push(b.id)
      if (b.status === 'queued') live.add(b.roundId)
    }
    if (!this.#indexed || this.tasks.size !== this.#originalTasks.size || this.batches.size !== this.#originalBatches.size) {
      for (const [id, index] of members) this.store.set(this.key('membership'), id, index)
    }
    if (!this.#indexed || seq !== initial) this.store.set<ActiveIndex>(this.key('meta'), 'active', {
      position: seq, rounds: [...live],
    })
  }
}

export type Session = BuiltinTaskSession
export const Session = harnessClass('TaskSession', BuiltinTaskSession, import.meta.url)

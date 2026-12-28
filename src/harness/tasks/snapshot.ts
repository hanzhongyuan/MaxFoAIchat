import type { Store } from '../../kernel/store/index.ts'
import type { Batch, Task, TaskFact } from './contracts.ts'
import { artifact, bucket, ensure, final, fingerprint, name, positive, same } from './contracts.ts'
import { TaskGraph, validateSpec } from './graph.ts'
import { batchKey } from './plan.ts'
import { authorized, sameDelivery } from './session.ts'
import type { Settings } from './session.ts'

/** Public record kinds. No SQL table, ON DELETE policy or running claim token crosses this boundary. */
const sections = {
  work: 'tasks', fact: 'facts', dispatch: 'batches', requestDigest: 'digests', plan: 'planHistory',
  planVersion: 'plans', intent: 'actions', resolvedRestriction: 'resolved', review: 'reviews',
  goal: 'goals.current', goalRequirements: 'goals.versions', period: 'goals.periods',
  decisionRequest: 'goals.proposals', assessment: 'goals.checks', suggestion: 'goals.advice',
  transitionPlan: 'transitions',
} as const
export type TaskRecordKind = keyof typeof sections
interface Key { kind: TaskRecordKind; id: string }
export interface TaskCheckpoint {
  contract: 'tasks/1'
  scopeId: string
  position: number
  index: (Key & { hash: string })[]
  digest: string
}
export interface TaskTransfer {
  head: TaskCheckpoint
  baseDigest?: string
  records: (Key & { value: unknown })[]
}

function rowKey(key: Key) { return JSON.stringify([key.kind, key.id]) }
function validateHead(head: TaskCheckpoint, scopeId: string) {
  const { digest, ...body } = head
  ensure(body.contract === 'tasks/1' && body.scopeId === scopeId && fingerprint(body) === digest,
    'Unknown handoff contract, scope or checksum')
  ensure(Number.isSafeInteger(body.position) && body.position >= 0, 'Invalid handoff position')
  ensure(new Set(body.index.map(rowKey)).size === body.index.length &&
    body.index.every(item => Object.hasOwn(sections, item.kind)), 'Invalid or duplicate handoff records')
}

function readState(store: Store, settings: Settings, actorId: string, action: 'export' | 'recover') {
  const scopeId = settings.scopeId
  ensure(authorized(settings, action, actorId, undefined, scopeId), 'Handoff not authorized')
  const position = store.get<number>(bucket(scopeId, 'meta'), 'seq') ?? 0
  const records: TaskTransfer['records'] = []
  for (const kind of Object.keys(sections) as TaskRecordKind[]) {
    for (const [id, value] of store.entries<unknown>(bucket(scopeId, sections[kind]))) {
      const row = { kind, id, value }
      const task = kind === 'work' ? value as Task : undefined
      ensure(!task?.ticket && task?.status !== 'RUNNING', 'Quiesce all attempts before handoff')
      ensure(authorized(settings, action, actorId, task, id, row), 'Handoff record not authorized')
      records.push(row)
    }
  }
  const index = records.map(({ kind, id, value }) => ({ kind, id, hash: fingerprint(value) }))
  const data = { contract: 'tasks/1' as const, scopeId, position, index }
  return { head: { ...data, digest: fingerprint(data) }, records }
}

/** Keys are append-only. A terminal conclusion or immutable fact cannot disappear in an incremental copy. */
function checkContinuity(prior: TaskCheckpoint, next: TaskCheckpoint) {
  validateHead(prior, next.scopeId)
  ensure(prior.position <= next.position, 'Handoff position regressed')
  const index = new Map(next.index.map(entry => [rowKey(entry), entry.hash]))
  for (const entry of prior.index) {
    const target = index.get(rowKey(entry))
    ensure(target && (!['fact', 'requestDigest', 'plan', 'intent'].includes(entry.kind) || target === entry.hash),
      'Missing or replaced immutable record')
  }
}

export function exportTasks(store: Store, options: Settings, actorId: string, base?: TaskCheckpoint): TaskTransfer {
  return store.transaction(() => {
    const current = readState(store, options, actorId, 'export')
    if (!base) return current
    checkContinuity(base, current.head)
    const prior = new Map(base.index.map(entry => [rowKey(entry), entry.hash]))
    return {
      baseDigest: base.digest, head: current.head,
      records: current.records.filter((row, i) => prior.get(rowKey(row)) !== current.head.index[i].hash),
    }
  })
}

function validateState(store: Store, settings: Settings, head: TaskCheckpoint) {
  const key = (kind: TaskRecordKind) => bucket(settings.scopeId, sections[kind])
  const rows = store.entries<Task>(key('work'))
  const map = new Map(rows)
  const batches = new Map(store.entries<Batch>(key('dispatch')))
  const facts = store.list<TaskFact>(key('fact'))
  ensure(facts.length === head.position && facts.every((f, i) => f.seq === i + 1 && map.has(f.taskId)),
    'Handoff history gap')
  const latest = new Map(facts.map(f => [f.taskId, f]))
  let occupied = 0
  for (const [id, task] of rows) {
    validateSpec(task)
    positive(task.revision)
    positive(task.assignmentRev)
    positive(task.inputRevision)
    const last = latest.get(id)
    ensure(last?.status === task.status && last.revision === task.revision && last.attempt === task.attempt
      && last.roundId === task.roundId && same(last.result, task.result)
      && task.scopeId === settings.scopeId && task.id === id && !task.ticket && !Object.hasOwn(task, 'leaseUntil')
      && ['CONFIRMED', 'BLOCKED', 'PAUSED', 'CHECKING', 'WAITING_ACCEPT', 'CHANGES_REQUESTED',
        'ACCEPTED', 'DONE', 'FAILED', 'CANCELLED', 'SKIPPED'].includes(task.status)
      && batches.get(task.batchId)?.taskIds.includes(id), 'Handoff task state mismatch')
    if (task.accepted) {
      ensure(task.acceptance && task.candidate?.version === task.accepted.version, 'Invalid handoff acceptance')
      name(task.accepted.evidence)
      name(task.accepted.actorId)
    }
    if (task.status === 'DONE' && !task.container) {
      ensure(task.result && task.candidate && (!task.acceptance || task.accepted), 'Missing result or acceptance')
      artifact(task.result)
      artifact(task.candidate)
      if (!task.delivery) ensure(same(task.candidate, task.result), 'Candidate result mismatch')
      else ensure(task.operation && task.receipts.some(r => sameDelivery(task.operation!, r)
        && r.state === 'confirmed' && same(task.result, r.result)), 'Missing authoritative delivery receipt')
    }
    if (task.operation) {
      const intent = store.get<{ taskId: string; intent: unknown }>(key('intent'), task.operation.operationId)
      ensure(intent?.taskId === id && same(intent.intent, task.operation), 'Handoff operation missing')
    }
    ensure(Array.isArray(task.conditions) && Array.isArray(task.waits) && Array.isArray(task.receipts)
      && Array.isArray(task.released) && Array.isArray(task.selections) && Array.isArray(task.progress)
      && Array.isArray(task.childrenToRun) && (!(final(task) || task.container) || !task.admitted)
      && (task.status !== 'CHECKING' || task.operation), 'Unsupported pending task state')
    if (task.admitted && !task.container && !final(task)) occupied++
  }
  ensure(occupied <= settings.capacity, 'Handoff exceeds current capacity')
  for (const [id, batch] of batches) {
    ensure(id === batch.id && id === batchKey(batch.sourceId, batch.requestId)
      && store.get<string>(key('requestDigest'), id) && batch.taskIds.every(t => map.get(t)?.batchId === id),
      'Handoff dispatch mismatch')
  }
  new TaskGraph(map, settings.maxDepth)
}

/** A whole-device move is stricter than component replacement inside one writer domain. */
export function requireMovableScope(input: unknown): asserts input is TaskTransfer {
  const transfer = input as TaskTransfer
  ensure(transfer && typeof transfer === 'object' && transfer.head && typeof transfer.head.digest === 'string'
    && transfer.baseDigest === undefined && Array.isArray(transfer.records), 'Expected complete task scope')
  for (const row of transfer.records) {
    if (row.kind === 'review') {
      ensure((row.value as { status: string }).status !== 'checking', 'Check pending review before moving scope')
    }
    if (row.kind !== 'work') continue
    const task = row.value as Task
    ensure(!Object.hasOwn(task, 'ticket') && !Object.hasOwn(task, 'leaseUntil') &&
      task.status !== 'RUNNING' && task.status !== 'CHECKING', 'Outstanding worker or operation')
    if (task.operation) {
      const receipt = task.receipts.findLast(r => sameDelivery(task.operation!, r))
      ensure(receipt && ['confirmed', 'conflict', 'rejected'].includes(receipt.state), 'Outstanding operation')
    }
    for (const evidence of task.conditions) {
      const w = evidence.wait
      ensure(task.released.some(r => r.id === w.id && r.step === w.step && r.operationId === w.operationId
        && r.revision >= w.revision), 'Unconsumed approval cannot move to another device')
    }
  }
}

/** The application archives the divergent packet and imports the chosen extension
 * in the same outer transaction. Only a quiescent local attempt suffix can fork.
 * Plans, intent keys, approvals and operation receipts remain immutable. */
function selectAcknowledgedScope(store: Store, options: Settings, actor: string,
  base: TaskTransfer, expectedLocal: string) {
  ensure(store.inTransaction === true, 'Branch selection requires an outer transaction')
  const current = readState(store, options, actor, 'recover')
  requireMovableScope(current)
  requireMovableScope(base)
  ensure(current.head.digest === expectedLocal, 'Changed local work')
  checkContinuity(base.head, current.head)
  const scope = options.scopeId
  const prior = new Map(base.records.map(row => [rowKey(row), row.value]))
  const index = new Map(base.head.index.map(row => [rowKey(row), row.hash]))
  for (const row of current.records) {
    const key = rowKey(row)
    if (index.get(key) === fingerprint(row.value)) continue
    if (row.kind === 'fact') {
      ensure(!index.has(key) && (row.value as TaskFact).seq > base.head.position, 'Immutable task history')
      store.delete(bucket(scope, sections.fact), row.id)
      continue
    }
    const old = prior.get(key) as Task
    const task = row.value as Task
    ensure(row.kind === 'work' && old && !final(old) && task.workId === old.workId &&
      task.assignmentRev === old.assignmentRev && task.inputRevision === old.inputRevision &&
      task.revision === old.revision && same(task.operation, old.operation) && same(task.receipts, old.receipts) &&
      same(task.conditions, old.conditions) && same(task.released, old.released), 'Task evidence changed')
    store.set(bucket(scope, sections.work), row.id, old)
  }
  store.set(bucket(scope, 'meta'), 'seq', base.head.position)
  store.delete(bucket(scope, 'meta'), 'active')
  validateState(store, options, base.head)
  ensure(readState(store, options, actor, 'recover').head.digest === base.head.digest,
    'Unverified task branch')
}

/** expectedDigest must come from the authenticated writer/control authority, not from the payload itself. */
export function importTasks(store: Store, settings: Settings, actorId: string, transfer: TaskTransfer,
  expectedDigest: string, choice?: { base: TaskTransfer, expectedLocal: string }): 'imported' | 'unchanged' {
  if (choice) ensure(store.inTransaction === true && choice.base.head.digest === transfer.baseDigest,
    'A verified common branch and archive transaction are required')
  return store.transaction(() => {
    const { head, baseDigest, records } = transfer
    validateHead(head, settings.scopeId)
    ensure(expectedDigest === head.digest && authorized(settings, 'recover', actorId, undefined, settings.scopeId, head),
      'Unverified handoff head')
    if (choice) selectAcknowledgedScope(store, settings, actorId, choice.base, choice.expectedLocal)
    const current = readState(store, settings, actorId, 'recover')
    if (current.head.digest === expectedDigest) return 'unchanged'
    if (baseDigest !== undefined) {
      ensure(current.head.digest === baseDigest, 'Unrelated or stale handoff base')
      checkContinuity(current.head, head)
    } else ensure(!current.records.length, 'Full handoff requires an empty target')
    const required = new Map(head.index.map(entry => [rowKey(entry), entry.hash]))
    for (const prior of current.head.index) if (required.get(rowKey(prior)) === prior.hash) required.delete(rowKey(prior))
    for (const row of records) {
      const key = rowKey(row)
      ensure(required.get(key) === fingerprint(row.value), 'Missing or damaged handoff record')
      required.delete(key)
      const table = bucket(settings.scopeId, sections[row.kind])
      if (row.kind === 'work') {
        const previous = store.get<Task>(table, row.id)
        const task = row.value as Task
        if (previous) {
          ensure(previous.revision <= task.revision && previous.assignmentRev <= task.assignmentRev
            && previous.attempt <= task.attempt && (!final(previous) || (previous.status === task.status
              && same(previous.result, task.result) && same(previous.accepted, task.accepted)
              && same(previous.selections, task.selections) && previous.workId === task.workId)),
          'Stale task or attempt')
        }
      }
      store.set(table, row.id, row.value)
    }
    ensure(!required.size, 'Incomplete handoff')
    store.set(bucket(settings.scopeId, 'meta'), 'seq', head.position)
    store.delete(bucket(settings.scopeId, 'meta'), 'active')
    validateState(store, settings, head)
    ensure(readState(store, settings, actorId, 'recover').head.digest === head.digest, 'Handoff projection mismatch')
    return 'imported'
  })
}

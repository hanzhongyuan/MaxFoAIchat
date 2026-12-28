import { createHash } from 'node:crypto'

export type TaskStatus =
  | 'CONFIRMED' | 'RUNNING' | 'BLOCKED' | 'PAUSED' | 'CHECKING'
  | 'WAITING_ACCEPT' | 'CHANGES_REQUESTED' | 'ACCEPTED'
  | 'DONE' | 'FAILED' | 'CANCELLED' | 'SKIPPED'

export type TaskAction =
  | 'read' | 'dispatch' | 'admit' | 'claim' | 'progress' | 'submit' | 'reassign'
  | 'cancel' | 'pause' | 'resume' | 'deliver' | 'receipt' | 'accept' | 'inspect'
  | 'quarantine' | 'replaceInput' | 'readInput' | 'editGoal' | 'checkGoal'
  | 'plan' | 'delegatePlan' | 'review' | 'report' | 'recover' | 'adopt' | 'export'
  | 'registerTransition'

export interface Access {
  scopeId: string
  action: TaskAction
  actorId: string
  task?: Readonly<Task>
  subjectId?: string
  /** Purpose-specific request evidence, e.g. the exact delivery or batch restriction. */
  detail?: unknown
}

export interface SchedulerOptions {
  scopeId: string
  /** Rechecked synchronously in the write transaction. Absent, false or async decisions deny. */
  authorize?: (input: Access) => boolean
  now?: () => number
  capacity?: number
  concurrency?: number
  maxDepth?: number
  maxPlanSize?: number
  leaseMs?: number
  /** Temporarily reserve released slots for an aged whole batch when independent attempts can finish. */
  reserveAfterMs?: number
  reserveForMs?: number
  /** A durable cursor has been saved and host resources really have been released. */
  canRelease?: (task: Readonly<Task>, checkpoint: string) => boolean
  /** Pending and permanently invalid dependencies have different downstream semantics. */
  validity?: (task: Readonly<Task>, result: Readonly<Artifact>) => 'valid' | 'pending' | 'invalid'
}

export interface Dependency {
  taskId: string
  outcome?: 'SUCCESS' | 'FAILED' | 'FINISHED'
  needsResult?: boolean
  substitutes?: string[]
}
export interface Artifact {
  ref: string
  version: string
}
export interface InputFact extends Artifact {
  sourceId: string
}
export interface Selection {
  taskId: string
  outcome: TaskStatus
  result?: Artifact
}

export interface TaskComparison {
  object?: string
  version?: string
  period?: string
  operation?: string
  output?: string
  range?: string | { first: number; last: number }
  /** Concrete responsibility from the approved plan. A flag or a new assignee is insufficient. */
  division?: { planItem: string; role?: string; independentResult?: string }
}

export interface TaskSpec {
  id: string
  /** Explicit new node for a corrected result. The previous terminal fact is never reopened. */
  supersedes?: string
  requirement: string
  assignee: string
  /** A pure aggregate never claims a slot. */
  container?: boolean
  parentId?: string
  optional?: boolean
  /** Additional demand owners, not observers. */
  sharedWith?: string[]
  acceptance?: boolean
  delivery?: { target: string; baseline: string; writerId?: string }
  dependencies?: Dependency[]
  mode?: 'ALL' | 'ANY'
  priority?: number
  weight?: number
  readResources?: string[]
  writeResources?: string[]
  comparison?: TaskComparison
  inputVersions?: InputFact[]
}

export interface Wait {
  id: string
  revision: number
  step?: string
  operationId?: string
  reason?: string
}
export interface ConditionEvidence {
  id: string
  wait: Wait & { step: string; operationId: string }
  revision: number
  inputRevision: number
  assignmentRev: number
  proof: string
}
export interface Ticket {
  scopeId: string
  taskId: string
  workId: string
  actorId: string
  runId: string
  attempt: number
  assignmentRev: number
  revision: number
  inputRevision: number
  nonce: string
}

export interface Delivery {
  operationId: string
  target: string
  baseline: string
  version: string
  ref: string
}
export interface DeliveryReceipt extends Delivery {
  state: 'confirmed' | 'unknown' | 'conflict' | 'rejected'
  evidence: string
  result?: Artifact
}
export interface Adoption {
  id: string
  part: string
  actorId: string
  inputRevision: number
  inputs: InputFact[]
  result: Artifact
  evidence: string
}
export interface Task extends TaskSpec {
  scopeId: string
  workId: string
  roundId: string
  sourceId: string
  batchId: string
  revision: number
  assignmentRev: number
  inputRevision: number
  planVersion: number
  status: TaskStatus
  reason?: string
  admitted: boolean
  attempt: number
  ticket?: Ticket
  leaseUntil?: number
  checkpoint?: string
  /** Releasing a lease does not consume a pending external operation. */
  waits: Wait[]
  released: Wait[]
  conditions: (ConditionEvidence & { actorId: string })[]
  selections: Selection[]
  progress: Adoption[]
  candidate?: Artifact
  accepted?: { actorId: string; version: string; evidence: string }
  operation?: Delivery
  receipts: DeliveryReceipt[]
  result?: Artifact
  previous?: Artifact[]
  change?: string
  /** Existing tasks that must finish before a suspended parent resumes. */
  childrenToRun: string[]
  createdAt: number
  updatedAt: number
  retired?: boolean
}

export interface Amendment {
  taskId: string
  revision: number
  /** Explicit mapping only. Never infer correspondence from display labels. */
  replace?: Partial<Omit<TaskSpec, 'id' | 'assignee' | 'container'>>
  remove?: boolean
  waitFor?: string[]
  checkpoint?: string
  basis: string
}
export interface Dispatch {
  requestId: string
  sourceId: string
  actorId?: string
  roundId: string
  tasks: TaskSpec[]
  priority?: number
  expectedPlanVersion?: number
  amendments?: Amendment[]
  origin?: 'direct' | 'review' | 'echo' | 'observer'
}

export interface Batch {
  id: string
  sourceId: string
  requestId: string
  roundId: string
  taskIds: string[]
  required: number
  capacity: number
  priority: number
  planVersion: number
  createdAt: number
  status: 'admitted' | 'queued' | 'rejected'
  reason?: string
  restricted?: { actorId: string; evidence: string; requestId: string }
  reserveUntil?: number
}

export interface TaskFact {
  seq: number
  kind: string
  taskId: string
  roundId: string
  at: number
  status: TaskStatus
  revision: number
  attempt: number
  result?: Artifact
  detail?: unknown
}

export function final(task: Task): boolean {
  return ['DONE', 'FAILED', 'CANCELLED', 'SKIPPED'].includes(task.status)
}

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
export function name(value: string, field = 'identifier'): string {
  ensure(typeof value === 'string' && value.trim(), 'Missing ' + field)
  return value
}
export function positive(value: number, field = 'revision'): number {
  ensure(Number.isSafeInteger(value) && value > 0, 'Invalid ' + field)
  return value
}
export function artifact(value: Artifact): Artifact {
  return { ref: name(value.ref, 'artifact ref'), version: name(value.version, 'artifact version') }
}

/** Stable typed content comparison. Omitted object properties match the Store JSON boundary. */
function normalized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalized)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [
      key, normalized((value as Record<string, unknown>)[key]),
    ]))
  }
  ensure(typeof value !== 'number' || Number.isFinite(value), 'Invalid number')
  return value
}
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(normalized(value))).digest('hex')
}
export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b))
}
export function bucket(scopeId: string, name: string): string {
  return 'harness.tasks.' + name + '.' + JSON.stringify(scopeId)
}

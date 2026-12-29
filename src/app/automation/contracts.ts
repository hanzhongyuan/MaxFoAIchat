import { createHash } from 'node:crypto'
import type { TaskComparison } from '../../harness/tasks/index.ts'
import type { Collaboration, ProjectGrants } from '../../cloud/chat/types.ts'
import type { BackupPort } from '../workspace/index.ts'
import type { CloseItem, ProjectTask, SupplementCheck } from '../projects/index.ts'
import type { Input, Settings, TaskView } from '../../shared/api.ts'

export type WaitView = NonNullable<TaskView['waits']>[number]
export type Requirement = Omit<WaitView, 'satisfied'>

export interface Generation {
  conversationId: string
  taskId: string
  agentId: string
  runId: string
  /** The verified human assignment. The host rechecks access to any attachment. */
  sourceMessageId?: string
  prompt: string
  inlineTitle?: string
  /** Only an original, local draft can renew its generation permission. */
  recovery?: { authorize: () => Promise<boolean>; current: () => boolean }
  signal: AbortSignal
}

export interface TaskTurn {
  conversationId: string
  taskId: string
  agentId: string
  runId: string
  sourceMessageId: string
  replyMessageId?: string
  replyChain?: string[]
  signal?: AbortSignal
  kind: 'question' | 'answer'
  text: string
}

/** The host resolves the original human message in the selected group. */
export interface ProjectMessageSource {
  id: string
  authorId: string
  text: string
  createdAt?: number
}

/** Trusted signed result and its original assignment, verified by the host. */
export interface PartnerResult {
  grant: Collaboration
  agentName: string
  requestId: string
  replyId: string
  title: string
  text: string
}

/** Template identity only. Local numbers are hints, never evidence of equal content. */
export type TaskPromptRefs = [kind: string, revision: number, fingerprint: string][]

export interface ClarificationReview {
  conversationId: string
  managerId: string
  batchId: string
  items: { question: string, supplements: string[] }[]
  signal: AbortSignal
  current: () => boolean
}

/** These card IDs stay in the host. The model sees only numbered public
 * profiles and may select one recipient, never rewrite the work or its grants. */
export interface ManagerCandidate {
  id: string
  name: string
  role: string
  abilities: string[]
}
export interface ManagerSelection { assigneeId: string }

/** The host separately authorizes a public answer, an optional read-only
 * tool set and a possible assignment to a member of this exact group. */
export interface ManagerAnswer {
  conversationId: string
  managerId: string
  messageId: string
  text: string
  history: { role: 'user' | 'assistant', content: string }[]
  /** Receipt-backed, audience-matched facts for a mixed progress and advice question. */
  publicProgress?: string
  candidates?: ManagerCandidate[]
  signal: AbortSignal
  current: () => boolean
}

export interface ManagerReviewInput {
  conversationId: string
  managerId: string
  taskId: string
  version: string
  reviewId: string
  goal: string
  title: string
  criteria: string
  requirements: string[]
  evidence: string[]
  content: string
  current: () => boolean
  signal: AbortSignal
}
export interface ManagerReviewDecision {
  decision: 'deliver' | 'revise' | 'clarify'
  reason: string
}
export interface AutomationOptions {
  /** Local, best-effort milestones for committed work. Never a scheduling or authorization hook. */
  onFlow?: (conversationId: string, taskId: string, event: {
    kind: import('../../shared/task-flow.ts').TaskFlowKind, title: string,
    status?: import('../../shared/task-flow.ts').TaskFlowStatus, note?: string
  }) => void
  reviewCandidate?: (input: ManagerReviewInput) => Promise<ManagerReviewDecision>
  missingEvidence?: (input: {title: string, supplements: string[], content: string, receipts: string[],
    criteria?: string, explicitOnly?: boolean}) => string | undefined
  reviewEvidence?: (input: {scopeId: string, taskId: string, actorId: string, requestId: string, text: string, title: string,
    previous?: {requestId: string, text: string}[]}) => {receipts: string[], materials: string[]}
  canReview?: (conversationId: string, managerId: string) => boolean
  onReviewed?: (conversationId: string, taskId: string, version: string, runId?: string) => void
  reviewError?: (error: unknown) => string | undefined
  settings?: () => Settings | undefined
  /** Null uses local setup guidance. Undefined suppresses publication after an authority change. */
  answerManager?: (input: ManagerAnswer) => Promise<string | ManagerSelection | null | undefined>
  /** Undefined means this turn cannot schedule work. Recheck before publishing and committing. */
  managerCandidates?: (group:string,manager:string,messageId:string,text:string)=>ManagerCandidate[] | undefined
  /** Optional read-only advice for one group. Never accept generated text or an assignment. */
  reviewClarifications?: (input: ClarificationReview) => Promise<SupplementCheck['focus'][] | undefined>
  reviewDuplicates?: (scheduler: import('../../harness/tasks/index.ts').TaskScheduler, roundId: string) => Promise<void>
  accountId: string
  workspace: string
  generate: (input: Generation) => Promise<string>
  /** The host verifies matching recipients and absence of private materials before publishing. */
  postTaskTurn?: (input: TaskTurn) => Promise<{ id: string } | undefined>
  /** Local candidate only. Run synchronously with the verified submission. */
  onGenerated?: (conversationId: string, taskId: string, version: string) => void
  /** Map a recognized failure to safe local guidance. Never forward raw errors to chat. */
  generationError?: (error: unknown) => string | undefined
  /** A post must resolve only after publication. The id can be reused to query a lost receipt. */
  post: (conversationId: string, text: string, agentId?: string, messageId?: string, replyTo?: string) =>
    Promise<void | { id: string, clientId: string }>
  /** Unavailable outside the host's active, verified project admission. */
  publicScope?: (conversationId: string) => string | undefined
  /** Record the original public question and the exact reply once publication is confirmed. */
  beginProgress?: (demand: string) => (ok: boolean, response?: string) => void
  handlingRequest?: (conversationId:string,taskId:string,agentId:string)=>boolean
  /** Install a live device/project authority for networked execution. */
  authorize?: (conversationId: string, kind: 'dispatch' | 'generate' | 'deliver' | 'close') => Promise<boolean>
  /** Offer a committed decision to the current holder before notifying the group. */
  checkpoint?: (conversationId: string) => Promise<boolean>
  /** Bind the local agent's settings in the dispatch transaction, even for work waiting on dependencies. */
  onTaskAssigned?: (conversationId: string, taskId: string, agentId: string) => void
  /** Synchronous work in the dispatch transaction, e.g. clearing an old model binding. */
  onReassign?: (conversationId: string, taskId: string, previousAgentId: string, nextAgentId: string) => void
  /** A replacement step in the same assignment retains that task's chosen model and prompts. */
  onRevision?: (conversationId: string, previousTaskId: string, nextTaskId: string) => void
  /** Digest of the effective, authorized model, including the default. Never expose credentials or an endpoint. */
  taskModelRevision?: (conversationId: string, taskId: string) => string | undefined
  /** The recipient must authorize the same choice or require an explicit new choice before use. */
  restoreTaskModel?: (conversationId: string, taskId: string, revision: string | undefined, reassigned: boolean) => void
  taskPromptRefs?: (conversationId: string, taskId: string) => TaskPromptRefs
  restoreTaskPrompts?: (conversationId: string, taskId: string, refs: TaskPromptRefs) => void
  partnerGrant?: (conversationId: string, grantId: string) => Promise<Collaboration | undefined>
  finishPartner?: (conversationId: string, grantId: string) => Promise<void>
  /** Read live approval sheets. Revoke only this exact set with a verified receipt. */
  projectGrants?: (projectId: string) => Promise<ProjectGrants>
  revokeProjectGrants?: (projectId: string, snapshot: ProjectGrants) => Promise<void>
  pendingMessages?: (groupIds: string[]) => CloseItem[]
  basis?: (conversationId: string) => string
  /** Enrich the renderer projection only, using verified document versions. */
  impact?: (scopeId: string, tasks: TaskView[], bases: Map<string, string | undefined>,
    previous: Map<string, Pick<Version, 'version' | 'text' | 'basis'>>) => void
  /** A transport with read-back verification is preferred to a write-only adapter. */
  backupPort?: BackupPort
  backup?: (input: {
    conversationId: string, taskId: string, version: string, filename: string,
    bytes: Buffer, deliveryId: string
  }) => Promise<void>
  /** An explicit host limit takes precedence over the current account preference. */
  concurrency?: number
  now?: () => number
}

export interface Channel {
  /** A public summary belongs only to the exact publishing audience. */
  progressScope: string
  /** Only this card may publish for the permanent project administrator role. */
  managerId?: string
  managerRoleId?: string
  managerGeneration: number
  agents: string[]
  humans: string[]
  /** A group notice may quote a ruling only when every recipient belongs to the owner. */
  ownerOnly: boolean
}

export interface Version {
  text: string
  digest: string
  version: string
  at: number
  runId: string
  basis?: string
}

export interface TaskQuestion {
  version: string
  text: string
  messageId?: string
  previousVersion?: string
}

export interface Detail {
  managerReview?: import('./candidate-journal.ts').ReviewRecord
  /** An unanswered question has no submission or acceptance rights. */
  question?: TaskQuestion
  /** Replies in task details stay private. Only verified public replies carry a message id. */
  replies?: {
    version: string, expectedAssigneeId: string, text: string, requestId: string,
    question?: TaskQuestion, managerQuestion?: string, replyMessageId?: string,
    blocked?: { reason: string, previousVersion?: string },
  }[]
  /** A null choice resumes the device default. Preserve the revision for stale confirmations. */
  copyRetention?: { days: number | null, revision: number }
  failure?: string
  /** Only an explicit model response may open a private supplement for this pause. */
  modelBlockId?: string
  /** Acceptance was durable, but the one automatic write did not complete. */
  manualDelivery?: boolean
  /** Only a confirmed group post counts as a follow-up for this attempt. */
  followUp?: { attempt: number, nudgedAt: number }
  /** The bind between an operation and a candidate survives a crash during a file write. */
  pending?: { requestId: string, fingerprint: string, candidateId: string }
  history: { version: string, path: string, receipt: string }[]
  previousTask?: string
  previousVersion?: number
  successor?: string
  /** Original direct assignment only. Never attach a plan's command id. */
  sourceMessageId?: string
  backup?: string
  pauseId?: string
  /** Interrupted on the former device. This does not authorize a retry. */
  interrupted?: boolean
  /** Required revisions only. The scheduler owns pending waits and consumed evidence. */
  waits?: Requirement[]
  /** Scope-bound fingerprint of the project memory used for these confirmations. */
  waitBasis?: string
  /** A simple pause keeps its original id when extended at this basis. */
  initialWaitBasis?: string
  /** Only a pause created by a pending goal can auto-resume after a decision. */
  goalHold?: boolean
  /** A plan cannot run until the group has received its announcement. */
  announcement?: string
  /** An accepted result must survive a temporary failure ending group access. */
  partnerFinish?: boolean
}

export interface Reply {
  taskIds?: string[]
  taskId?: string
  pauseId?: string
  version?: string
  path?: string
  deliveryId?: string
  backup?: string
  status?: string
  proposalId?: string
  goalVersion?: number
  disputeId?: string
  messageId?: string
}

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export function text(value: unknown, label: string, limit = 192): string {
  check(typeof value === 'string' && value.trim() && !value.includes('\0') && value.length <= limit,
    '请检查' + label + '及长度')
  return value
}

export function hash(value: unknown): string {
  const canonical = JSON.stringify(value, (_, val) => val && typeof val === 'object' && !Array.isArray(val)
    ? Object.fromEntries(Object.keys(val).sort().map(key => [key, val[key]])) : val)
  return createHash('sha256').update(canonical).digest('hex')
}

// The published plan owns the work item reference. A client may only name its own
// explicitly numbered step, never an unrelated item or an invented review scope.
type PlanComparison = Omit<TaskComparison, 'division'> & {
  division?: Omit<NonNullable<TaskComparison['division']>, 'planItem'>
}

function comparisonFields(value: unknown, keys: string[]): Input {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key)), '请检查计划分工字段')
  return value as Input
}

function planComparison(value: unknown, stepId: string | undefined, assignee: string): PlanComparison | undefined {
  if (value === undefined) return
  const fields = ['object', 'version', 'period', 'operation', 'output'] as const
  const source = comparisonFields(value, [...fields, 'range', 'division'])
  const result: PlanComparison = {}
  for (const key of fields) {
    if (source[key] !== undefined) result[key] = text(source[key], '任务比较依据', 1024).trim()
  }
  if (typeof source.range === 'string') result.range = text(source.range, '分工范围', 1024).trim()
  else if (source.range !== undefined) {
    const { first, last } = comparisonFields(source.range, ['first', 'last'])
    check(typeof first === 'number' && typeof last === 'number' && Number.isSafeInteger(first) &&
      Number.isSafeInteger(last) && first > 0 && first <= last, '请检查分工范围的起止行')
    result.range = { first, last }
  }
  // A boolean is not evidence. A distinct role needs an actual expected result.
  const division = source.division === undefined || typeof source.division === 'boolean' ? {}
    : comparisonFields(source.division, ['planItem', 'role', 'independentResult'])
  check(division.planItem === undefined || division.planItem === stepId, '分工依据必须对应当前计划工作项')
  const role = division.role === undefined ? undefined : text(division.role, '分工职责').trim()
  const independent = division.independentResult === undefined ? undefined
    : text(division.independentResult, '独立成果', 1024).trim()
  const independentResult = independent === stepId || independent === assignee ? undefined : independent
  if (result.object && result.version && (result.range || (role && result.output) || independentResult)) {
    result.division = { ...(role && result.output && { role }), ...(independentResult && { independentResult }) }
  }
  return Object.keys(result).length ? result : undefined
}

export function planSteps(input: Input) {
  check(Array.isArray(input.steps) && input.steps.length && input.steps.length <= 200,
    '一次计划请安排 1 到 200 项工作')
  return input.steps.map((raw: unknown) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), '分工格式无效')
    const step = raw as Input
    const deps = step.dependsOn ?? []
    check(Array.isArray(deps) && deps.length <= 200, '请检查依赖范围')
    const dueAt = step.dueAt
    check(dueAt === undefined || typeof dueAt === 'number' && Number.isSafeInteger(dueAt)
      && dueAt > 0 && dueAt <= 8640000000000000, '交期应为有效的毫秒时间戳')
    const id = step.id === undefined ? undefined : text(step.id, '步骤编号')
    const assigneeId = text(step.assigneeId, '执行者')
    return {
      id, assigneeId, comparison: planComparison(step.comparison, id, assigneeId),
      title: text(step.title, '工作要求', 16000),
      dependsOn: deps.map(id => text(id, '依赖编号')),
      ...(dueAt !== undefined && { dueAt }),
    }
  })
}

export function requireVersion(task: ProjectTask, input: Input) {
  check(task.submission && (input.version === undefined || input.version === task.submission.version),
    '候选版本已变化，请重新预览确认')
  return task.submission.version
}

/** A grant can only accompany review of the exact version shown to the owner.
 * The host determines the destination. A review never supplies a backup choice. */
export function acceptanceGrant(input: Input) {
  check(input.filename === undefined && input.backup === undefined, '验收不接受交付文件名或备份请求')
  if (input.deliveryGrantId === undefined) return
  const fields = ['conversationId', 'requestId', 'taskId', 'version', 'deliveryGrantId']
  check(input.version !== undefined && Object.keys(input).every(key => fields.includes(key)),
    '请核对当前候选版本和本群交付预授权')
  return text(input.deliveryGrantId, '交付预授权编号')
}

export function taskKey(id: string, taskId: string) {
  return JSON.stringify([id, taskId])
}

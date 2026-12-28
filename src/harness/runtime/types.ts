import type {
  ToolApproval, ToolCall, ToolContext, ToolDefinition, ToolEvidence, ToolResult,
} from '../tools/types.ts'
import type { BudgetPlan, RunLimits, WindowRef } from './guard.ts'
import type { ApprovalWait } from './approval-wait.ts'
import type { DirectedReply, WaitCondition } from './inbox.ts'
import type { ProgressManager, ProgressFact } from './progress.ts'

/** Thin, replaceable boundary for the tool host. Only execute may release a new action. */
export interface ToolPort {
  load(context: ToolContext, ref: string): ToolDefinition
  execute(context: ToolContext, call: ToolCall): Promise<ToolResult>
  inspect(context: ToolContext, id: string): ToolResult | undefined
  approve(context: ToolContext, id: string, options?: ToolApproval): ToolResult
  reconcile(context: ToolContext, id: string, evidence: ToolEvidence): ToolResult
}

export interface RuntimeMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  calls?: ToolCall[]
  callId?: string
}

export interface ModelInput extends WindowRef {
  requestId: string
  actorId: string
  purpose: string
  taskId?: string
  modelId?: string
  messages: RuntimeMessage[]
  signal: AbortSignal
  deadline: number
  /** Call before each actual network attempt, including retries. */
  beforeAttempt: (transmissionId: string) => boolean
}

export type RuntimeResponse =
  | { kind: 'answer'; text: string }
  | { kind: 'tools'; calls: ToolCall[]; draft?: string; waits?: WaitCondition[] }
  | { kind: 'wait'; waits: WaitCondition[]; draft?: string }
  | { kind: 'unavailable'; reason: string; retryAt?: number; draft?: string; choices?: readonly string[] }
  | { kind: 'unknown'; draft?: string; reference?: string }
  | { kind: 'invalid'; reason: string; draft?: string }

export type RuntimeModel = (input: ModelInput) => RuntimeResponse | Promise<RuntimeResponse>

export interface RunRequest {
  /** A host-authenticated request id scoped to its source. */
  id: string
  actorId: string
  prompt: string
  system?: string
  history?: RuntimeMessage[]
  modelId?: string
  taskId?: string
  main?: boolean
  requestedRevision?: string
  inputVersions?: Record<string, string>
  grantRevisions?: Record<string, string>
  purpose?: string
  /** Child runs share the original registered work. */
  workId?: string
  batchId?: string
  delegationPath?: string[]
  limits?: Partial<RunLimits>
  plan?: BudgetPlan
  deadline?: number
  activeSliceMs?: number
}

export type RunStatus = 'ready' | 'running' | 'waiting' | 'answered' | 'candidate' |
  'stopped' | 'failed' | 'exhausted'

export interface RuntimeOperation {
  /** Provider call id is only for matching conversation history. */
  call: ToolCall
  /** Stable, host-generated id for the actual effect. */
  id: string
  step: number
  effect: ToolDefinition['effect']
  stage: 'planned' | 'executing' | 'settled' | 'pending' | 'approved'
  /** Bound before a write leaves the host, even if the first reply never arrives. */
  attemptedEffectId?: string
  attemptedDigest?: string
  result?: ToolResult
}

export interface RuntimeInput {
  id: string
  text: string
}

export interface RunState extends WindowRef {
  id: string
  actorId: string
  taskId?: string
  modelId?: string
  requestDigest: string
  requestedRevision: string
  inputVersions: Record<string, string>
  grantRevisions: Record<string, string>
  purpose: string
  main: boolean
  path: string[]
  status: RunStatus
  /** A final answer or candidate only. Partial output remains in draft. */
  text: string
  draft: string
  reason: string
  messages: RuntimeMessage[]
  waits: WaitCondition[]
  operations: RuntimeOperation[]
  inputs: RuntimeInput[]
  step: number
  revision: number
  activeSliceMs?: number
  deadline: number
  modelRequest?: string
  modelRequests: string[]
  modelReference?: string
  modelIssue?: { reason: string; choices?: readonly string[] }
  deferred?: { requestId: string; inputDigest: string; deadline: number }
  retryAt?: number
  phase: 'model' | 'tools' | 'validate'
  /** Last confirmed action signatures for deterministic no-progress detection. */
  fingerprints: string[]
}

export type AuthorizationStage = 'start' | 'model' | 'tool' | 'attempt' | 'answer' | 'resume' |
  'recover' | 'approve' | 'reply' | 'reconcile' | 'submit' | 'select-model' | 'pause' | 'stop' | 'associate'

export interface AuthorizationQuery {
  stage: AuthorizationStage
  state: Readonly<RunState>
  operation?: Readonly<RuntimeOperation>
  reply?: Readonly<DirectedReply>
}

export interface LoopOptions {
  model: RuntimeModel
  /** Optional per-answer host approval clock. Explicit deadlines still apply. */
  approvalWait?: ApprovalWait
  /** The adapter owns first-attempt charging only when it invokes beforeAttempt on every send. */
  meteredAdapter?: boolean
  tools?: ToolPort
  /** Default deny. This is a trusted, synchronous final policy check. */
  authorize?: (query: AuthorizationQuery) => boolean
  validate?: (text: string, state: Readonly<RunState>) => boolean | Promise<boolean>
  /** Return only permitted messages for the current model and purpose. */
  context?: (state: Readonly<RunState>) => RuntimeMessage[] | Promise<RuntimeMessage[]>
  /** Called before a write or a cross-run handoff. Must perform idempotent association by work id. */
  associate?: (state: Readonly<RunState>) => string | undefined
  progress?: ProgressManager
  onProgress?: (fact: Readonly<ProgressFact>) => void
  /** Default disallows re-entering an active actor and limits delegation depth. */
  maxDepth?: number
  maxParallelReads?: number
  now?: () => number
}

import type { SystemRoleId } from './system-roles.ts'
import type { CallRecord, ModelMessage, ModelSubmission, ModelTool, ProposedCall, Usage } from '../harness/model/types.ts'

/** Local presentation of one project task. Never part of a project snapshot. */
export type TaskFlowKind = 'request' | 'assignment' | 'run' | 'context' | 'model' | 'tool' | 'network' |
  'review' | 'delivery' | 'memory' | 'wait' | 'result' | 'local' | 'retry'
export type TaskFlowStatus = 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled' |
  'waiting' | 'revising' | 'blocked' | 'skipped'

export interface TaskFlowNode {
  id: string
  parentId?: string
  kind: TaskFlowKind
  title: string
  startedAt: number
  /** Absent for live spans and operations whose actual end was lost. */
  endedAt?: number
  /** A recorded milestone, not a zero-length timed operation. */
  instant?: true
  status: TaskFlowStatus
  actor?: string
  /** Set only when the executing identity was known at the time. */
  actorId?: string
  role?: SystemRoleId
  model?: string
  effort?: string
  note?: string
  /** Sanitized role receipt, available separately on demand. */
  detail?: true
}

export interface TaskFlowView {
  conversationId: string
  taskId: string
  revision: string
  now: number
  nodes: TaskFlowNode[]
  /** Only small descriptors. Open the message content one transmission at a time. */
  calls?: TaskFlowCall[]
  truncated?: true
}

export interface TaskFlowIndexEntry {
  conversationId: string
  taskId: string
  actorId: string
  /** Model transmissions. Zero identifies a local run or an early stop. */
  count: number
  lastAt: number
}

export interface TaskFlowCall {
  id: string
  parentId?: string
  actorId: string
  role?: SystemRoleId
  model: string
  effort?: string
  purpose?: string
  attempt: CallRecord['purpose']
  startedAt: number
  endedAt?: number
  status: Exclude<CallRecord['status'], 'sent'> | 'running' | 'interrupted'
}

export interface TaskFlowContext extends TaskFlowCall {
  submitted?: ModelSubmission
  requestId: string
  workId: string
  messages: readonly ModelMessage[]
  tools?: readonly ModelTool[]
  outputFormat?: 'text' | 'json'
  reply?: string
  proposals?: readonly ProposedCall[]
  finishReason?: string
  usage?: Usage
}

export interface TaskFlowDetail {
  id: string
  demand?: string
  response?: string
}

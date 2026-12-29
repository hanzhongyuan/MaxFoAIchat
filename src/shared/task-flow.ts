import type { SystemRoleId } from './system-roles.ts'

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
  truncated?: true
}

export interface TaskFlowDetail {
  id: string
  demand?: string
  response?: string
}

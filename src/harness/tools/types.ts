export type ToolArgs = Record<string, unknown>
export type ToolEffect = 'read' | 'write' | 'external'
export type ToolAction = 'discover' | 'load' | 'execute' | 'approve' | 'inspect' | 'reconcile' | 'cancel'
export type ToolStatus = 'succeeded' | 'approval' | 'blocked' | 'failed' | 'unknown' | 'cancelled' | 'pending'

export interface Attempt {
  id: string
  ref: string
  /** Logical intent prior to dispatch, when supported by the tool port. */
  digest?: string
  attempt: number
  requestId: string
  effectId: string
}

/** Host context, supplied independently of model-proposed arguments. */
export interface ToolContext {
  taskId: string
  actorId: string
  runId: string
  main: boolean
  purpose?: string
  inputVersions?: Record<string, string>
  grantRevisions?: Record<string, string>
  deadline?: number
  signal?: AbortSignal
  /** Synchronous, in the intent transaction. Return false to withhold this attempt. */
  beforeAttempt?: (info: Attempt) => boolean
}

export interface ToolExecutionContext extends Omit<ToolContext, 'beforeAttempt' | 'signal' | 'deadline'> {
  operationId: string
  effectId: string
  requestId: string
  attempt: number
  signal: AbortSignal
  deadline: number
}

export interface ToolCall {
  id: string
  ref: string
  args: ToolArgs
  dependsOn?: string[]
}

export interface ToolSummary {
  ref: string
  service: string
  bindingRef: string
  name: string
  version: string
  description: string
  effect: ToolEffect
  availability: 'ready' | 'verify'
}

export interface ToolDefinition extends ToolSummary {
  inputSchema: ToolArgs
}

export interface ToolResponse {
  output?: unknown
  receipt?: string
  outcome?: 'committed' | 'not_started' | 'unknown'
  code?: string
  retryable?: boolean
  retryAfterMs?: number
}

export interface Tool extends Omit<ToolDefinition, 'ref' | 'availability'> {
  execute: (args: ToolArgs, ctx: ToolExecutionContext) => ToolResponse | Promise<ToolResponse>
  /** Live binding and definition check. Offline cached tools may remain discoverable. */
  available?: () => boolean
  /** An explicit contract that this outlet deduplicates stable effect IDs and supports reconciliation. */
  recoverable?: boolean
}

export interface ToolResult {
  id: string
  ref: string
  status: ToolStatus
  attempts: number
  output?: unknown
  receipt?: string
  reason?: string
  digest?: string
  effectId?: string
  requestId?: string
  stopped?: boolean
}

export interface ToolEvidence {
  operationId: string
  effectId: string
  ref: string
  digest: string
  receipt: string
  outcome: 'committed' | 'not_started'
  /** Mandatory when asserting non-execution. The service must have closed the original key. */
  sealed?: boolean
  output?: unknown
}

export interface ToolApproval {
  digest?: string
  expiresAt?: number
}

export type ToolFilterResult =
  | { type: 'allow' }
  | { type: 'deny'; reason?: string }
  | { type: 'confirm' }
  | { type: 'replace'; args: ToolArgs }

export type ToolLookupInput = { query: string; service?: string; exact?: true } | { ref: string }

export interface ToolManagerOptions {
  /** Opt in to find_tool v2, which can load one exact {name, service} pair. */
  exactNameLookup?: boolean
  /** Override the resident find_tool timeout, still bounded by the caller's deadline. */
  lookupTimeoutMs?: number
  /** Optional host-specific budget for a loaded tool. The caller's deadline still applies. */
  timeoutFor?: (definition: Readonly<ToolDefinition>) => number | undefined
  /** Review loadable candidates before find_tool returns summaries or selects a definition.
   * Only references in the supplied candidate set can be accepted. */
  checkLookup?: (ctx: ToolExecutionContext, input: ToolLookupInput, candidates: readonly ToolDefinition[]) =>
    Promise<{ allowed: string[]; notice?: string }>
  /** One host consultation after ordinary discovery and an unscoped query both miss.
   * A service hint only narrows the next catalogue read. It grants no access. */
  onMissing?: (ctx: ToolExecutionContext, query: string) => Promise<void | { notice: string; service?: string }>
  authorize?: (ctx: ToolContext, tool: ToolDefinition, action: ToolAction, args?: ToolArgs) => boolean
  preapproved?: (ctx: ToolContext, tool: ToolDefinition, call: ToolCall) => boolean
  filters?: readonly ((ctx: ToolContext, tool: ToolDefinition, call: ToolCall) => ToolFilterResult)[]
  maxRetries?: number
  parallelism?: number
  timeoutMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  onResult?: (taskId: string, result: ToolResult) => void
  /** Redact untrusted output before any durable write or delivery to the caller. */
  sanitize?: (output: unknown, tool: ToolDefinition) => unknown
  /** Optional shared BM25 + vector retrieval adapter, returning only ranked refs. */
  rank?: (query: string, authorized: readonly ToolSummary[]) => readonly string[]
  /** Local encoder. Only authorized summaries are passed to it. */
  embed?: (text: string) => readonly number[]
  /** Trusted, reviewed pairs with unchanged read semantics, excluding changes of account or service. */
  readMigrations?: readonly { from: string; to: string; rename: Readonly<Record<string, string>> }[]
}

export interface SearchOptions {
  service?: string
  name?: string
  limit?: number
  offset?: number
}

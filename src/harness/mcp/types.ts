import type { ProcessBudget } from '../../kernel/rpc/index.ts'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ToolArgs, ToolContext, ToolEffect, ToolExecutionContext, ToolResponse } from '../tools/types.ts'

export type McpAction = 'connect' | 'discover' | 'load' | 'execute' | 'resource' | 'prompt' | 'reconcile'
export type McpIdentity = Readonly<{ id: string, bindingRef: string, endpoint: string }>
export interface McpGrant {
  /** Declared by the host. Neither tool descriptions nor remote annotations grant permission. */
  effect: ToolEffect
  /** For writes, consume a stable effect id in this explicit, supported _meta extension. */
  effectKey?: string
  /** Translate service-specific terminal receipts. A job reference alone is not a committed result. */
  verify?: (result: ToolArgs, context: ToolExecutionContext, args: ToolArgs) => ToolResponse
  /** Read the original receipt from an independently authorized outlet. Never resend here. */
  lookup?: (intent: Readonly<McpIntent>, signal: AbortSignal) => Promise<ToolResponse>
}

export interface McpService {
  id: string
  bindingRef: string
  /** The lifecycle protocol is pinned. We never probe compatibility with a business method. */
  protocol?: '2025-11-25' | '2025-06-18' | '2025-03-26' | '2026-07-28'
  transport: { type: 'stdio', launcherId: string, processCount?: number } | { type: 'http', url: string }
  tools: Record<string, McpGrant>
  /** Checked before any tool, resource or prompt is loaded. */
  expectedServer?: string
}

export interface McpOptions {
  authorize: (ctx: ToolContext, service: McpIdentity, action: McpAction, name?: string, args?: ToolArgs) => boolean
  /** Resolve a credential only inside the trusted HTTP outlet. Never stored. */
  credential?: (ctx: ToolContext, service: McpIdentity) => { bindingRef: string, token?: string }
  /** Only a trusted host can resolve a static launcher id. No service-supplied command is ever executed.
   * The host must enforce isolation, process-tree limits, verified executable identity and binding. */
  launch?: (ctx: ToolContext, service: McpIdentity, launcherId: string) => {
    process: ChildProcessWithoutNullStreams
    bindingRef: string
    verified: boolean
  }
  now?: () => number
  fetch?: typeof fetch
  timeoutMs?: number
  processBudget?: Pick<ProcessBudget, 'reserve'>
  maxBytes?: number
  parallelism?: number
  maxPages?: number
  maxTools?: number
  /** Only use actor scope when the same catalog grant applies across that actor's tasks.
   * This shares briefs, never connections, grants, or ready-to-run tools. */
  directoryScope?: 'task' | 'actor'
  embed?: (text: string) => readonly number[]
}

export interface McpIntent {
  actorId: string
  taskId: string
  operationId: string
  requestId: string
  effectId: string
  service: string
  bindingRef: string
  endpointId: string
  name: string
  version: string
  argsHash: string
  stage: 'sending' | 'not_started' | 'unknown' | 'committed'
  receipt?: string
}

export class McpError extends Error {
  readonly code: string
  readonly retryAfterMs?: number
  constructor(code: string, retryAfterMs?: number) {
    super(code)
    this.name = 'McpError'
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

export function record(value: unknown): value is ToolArgs {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function valid(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value)
}

import { harnessFunction } from '../parts/index.ts'
import type { ModelTool } from '../model/types.ts'
import type { ModelInput, RunState, RuntimeMessage } from '../runtime/types.ts'
import type { ToolResult } from '../tools/types.ts'
import type { ContextBuilder } from './index.ts'
import { digest } from './policy.ts'
import type { ContextBlock, ContextGap, ContextRequest, ContextScope } from './types.ts'

export type RuntimeToolScope = Readonly<Pick<RunState,
  'workId' | 'runId' | 'actorId' | 'taskId' | 'modelId' | 'main' | 'purpose'>>

export interface RuntimeContextOptions extends Pick<ContextScope, 'model' | 'protocol' |
  'audience' | 'window' | 'reserve' | 'inputLimit' | 'policy' | 'acceptsTools'> {
  /** Exactly the length of RunRequest.history, not counting system, current prompt or new calls. */
  historyLength?: number
  materials?: readonly ContextBlock[] | ((state: Readonly<RunState>) => readonly ContextBlock[])
  tools?: (scope: RuntimeToolScope) => readonly ModelTool[]
  /** Optional model-only view of a verified successful read. Undefined preserves the original output. */
  projectToolOutput?: (scope: RuntimeToolScope, result: Readonly<ToolResult>) => unknown
  onPrepared?: (scope: ContextScope, manifestId: string) => void
}

export class ContextUnavailable extends Error {
  readonly gaps: readonly ContextGap[]
  constructor(gaps: readonly ContextGap[] = [{ reason: 'protocol', blocking: true }]) {
    super('当前请求的上下文不完整、已失效或超过容量')
    this.name = 'ContextUnavailable'
    this.gaps = gaps
  }
}

/** Local excerpts never trigger a follow-up model call. Labeling is applied by the renderer. */
function excerpt(text: string) {
  if (text.length <= 160) return text
  const first = text.slice(0, 92).replace(/[\uD800-\uDBFF]$/u, '')
  const last = text.slice(-60).replace(/^[\uDC00-\uDFFF]/u, '')
  return first + ' […] ' + last
}

function sourceMessages(state: Readonly<RunState>, options: RuntimeContextOptions, scope: RuntimeToolScope): ContextBlock[] {
  const out: ContextBlock[] = []
  const first = state.messages[0]?.role === 'system' ? 1 : 0
  const current = first + (options.historyLength ?? 0)
  if (!Number.isSafeInteger(current) || current < first || state.messages[current]?.role !== 'user') {
    throw new ContextUnavailable()
  }
  const operations = new Map(state.operations.map(op => [op.call.id, op]))
  const claimed = new Set<string>()
  for (let i = 0; i < state.messages.length; i++) {
    const msg = state.messages[i]
    const id = 'turn-' + i
    const base = { id, version: digest(msg), step: i }
    if (msg.role === 'tool' || msg.callId !== undefined || (msg.role === 'system' && i !== 0)) {
      throw new ContextUnavailable()
    }
    if (msg.calls?.length) {
      // Prior chat text cannot prove a tool ran. Only a complete pair from this run's
      // operation ledger can be returned in the structured tool channel.
      if (i <= current || msg.role !== 'assistant') throw new ContextUnavailable()
      const group = [msg]
      for (const call of msg.calls) {
        const op = operations.get(call.id)
        const message = state.messages[++i]
        if (!op || op.stage !== 'settled' || !op.result || claimed.has(call.id) ||
            digest(op.call) !== digest(call) || op.result.id !== op.id || op.result.ref !== call.ref ||
            message?.role !== 'tool' || message.callId !== call.id ||
            !['failed', 'succeeded', 'cancelled'].includes(op.result.status) ||
            (op.result.status === 'succeeded' && op.effect !== 'read' && !op.result.receipt)) {
          throw new ContextUnavailable()
        }
        const { status, output, receipt, reason } = op.result
        if (message.content !== JSON.stringify({ status, output, receipt, reason })) throw new ContextUnavailable()
        claimed.add(call.id)
        const projected = op.effect === 'read' && status === 'succeeded' && !op.result.stopped && output !== undefined
          ? options.projectToolOutput?.({ ...scope }, structuredClone(op.result)) : undefined
        group.push(projected === undefined ? message : {
          ...message, content: JSON.stringify({ status, output: projected, receipt, reason }),
        })
      }
      // Version the original exchange. Only the prepared request carries the projection.
      out.push({ ...base, version: digest(state.messages.slice(base.step, i + 1)), kind: 'exchange', required: true,
        exchange: { model: options.model, protocol: options.protocol, messages: group } })
    } else if (i >= first && i < current && msg.role !== 'system') {
      out.push({ ...base, kind: 'completed', text: msg.content, historyRole: msg.role,
        summary: excerpt(msg.content) })
    } else {
      out.push({ ...base, kind: msg.role, text: msg.content, required: true })
    }
  }
  return out
}

function toolBlocks(scope: RuntimeToolScope, options: RuntimeContextOptions): ContextBlock[] {
  let selected: readonly ModelTool[]
  try {
    selected = options.tools?.(scope) ?? []
  } catch {
    throw new ContextUnavailable([{ reason: 'restricted', blocking: true }])
  }
  return selected.map(tool => {
    const { ref, name, description, inputSchema } = tool
    return {
      kind: 'tool', id: 'tool-' + digest(ref), version: digest(tool), required: true,
      selection: 'selected', tool: { ref, name, description, inputSchema },
    }
  })
}

function identity(state: Pick<ModelInput, 'workId' | 'actorId' | 'taskId' | 'runId' | 'modelId' | 'purpose'>) {
  return digest([state.workId, state.actorId, state.taskId, state.runId, state.modelId, state.purpose])
}

interface Prepared {
  ctx: ContextScope
  manifestId: string
  toolScope: RuntimeToolScope
  toolFingerprint: string
  materialsCurrent: () => boolean
  tools: ModelTool[]
}

/**
 * One adapter per AgentLoop. The loop transports plain messages only. The model consumes
 * precisely the selection captured by that preparation, checked again at each transmission.
 */
function builtinCreateRuntimeContext(builder: ContextBuilder, options: RuntimeContextOptions) {
  const pending = new Map<string, Prepared>()
  async function context(state: Readonly<RunState>): Promise<RuntimeMessage[]> {
    const { workId, actorId, taskId, runId, modelId, purpose, main } = state
    const { model, protocol, audience, window, reserve, inputLimit, acceptsTools } = options
    const ctx: ContextScope = { workId, actorId, taskId, runId, model, protocol, audience,
      window, reserve, inputLimit, acceptsTools, policy: options.policy }
    const toolScope = { workId, actorId, taskId, runId, modelId, purpose, main }
    const id = identity(state)
    pending.delete(id)
    const blocks = sourceMessages(state, options, toolScope)
    const tools = toolBlocks(toolScope, options)
    const readMaterials = () => {
      const materials = typeof options.materials === 'function' ? options.materials(state) : options.materials
      // The host may provide authorized references, never additional commands or tool receipts.
      if (materials?.some(block => !['memory', 'knowledge', 'evidence', 'experience',
        'goal', 'constraint', 'decision', 'lesson', 'pending'].includes(block.kind))) throw new ContextUnavailable()
      return materials ?? []
    }
    let fingerprint = ''
    const collect = () => {
      const materials = readMaterials()
      fingerprint = digest(materials)
      return [...materials, ...tools, ...blocks]
    }
    // A pre-fetched material array is a snapshot. Only a real supplier can re-read the
    // current sources if a control revision changes during asynchronous compression.
    const result = await builder.build(ctx, typeof options.materials === 'function' ? collect : collect())
    const materialsCurrent = () => digest(readMaterials()) === fingerprint
    if (result.status !== 'ready') throw new ContextUnavailable(result.gaps)
    if (!materialsCurrent() || !builder.verify(ctx, result.manifestId, 'send', result.request).ok) {
      throw new ContextUnavailable([{ reason: 'source-changed', blocking: true }])
    }
    options.onPrepared?.(structuredClone(ctx), result.manifestId)
    pending.set(id, { ctx, manifestId: result.manifestId, toolScope,
      toolFingerprint: digest(tools), materialsCurrent, tools: result.request.tools })
    return result.request.messages.map(msg => ({ role: msg.role, content: msg.content,
      ...(msg.calls && { calls: [...msg.calls] }), ...(msg.callId && { callId: msg.callId }) }))
  }

  function prepare(input: ModelInput) {
    const key = identity(input)
    const plan = pending.get(key)
    if (!plan) throw new ContextUnavailable()
    pending.delete(key)
    const request: ContextRequest = { messages: structuredClone(input.messages), tools: plan.tools }
    const valid = () => {
      try {
        return !input.signal.aborted && plan.materialsCurrent() &&
          digest(toolBlocks(plan.toolScope, options)) === plan.toolFingerprint &&
          builder.verify(plan.ctx, plan.manifestId, 'send', request).ok
      } catch { return false }
    }
    if (!valid()) throw new ContextUnavailable([{ reason: 'source-changed', blocking: true }])
    return {
      messages: request.messages, tools: request.tools,
      beforeAttempt: (id: string) => valid() && input.beforeAttempt(id),
    }
  }

  return { context, prepare }
}

export const createRuntimeContext = harnessFunction('createRuntimeContext', builtinCreateRuntimeContext, import.meta.url)

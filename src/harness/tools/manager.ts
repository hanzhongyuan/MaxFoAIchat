import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { ToolError, digestOf, isRecord, jsonCopy, validContext, validId } from './catalog.ts'
import { ToolLedger, intentDigest, rejected, validReceipt, type Operation } from './ledger.ts'
import type {
  Attempt, Tool, ToolCall, ToolContext, ToolExecutionContext, ToolManagerOptions, ToolResponse, ToolResult,
} from './types.ts'

const TRANSIENT = new Set(['BUSY', 'UNAVAILABLE', 'TIMEOUT', 'RATE_LIMITED', 'CONNECTION_RESET', 'NETWORK'])
const codeOf = (response: ToolResponse) =>
  response.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(response.code) ? response.code : 'TOOL_FAILURE'

interface Dispatch {
  attempt: Attempt
  execute: Tool['execute']
  call: ToolCall
}

function normalize(call: ToolCall): ToolCall {
  if (!validId(call.id) || !validId(call.ref) || !isRecord(call.args) || (call.dependsOn !== undefined &&
      (!Array.isArray(call.dependsOn) || !call.dependsOn.every(validId) || call.dependsOn.includes(call.id)))) {
    throw new ToolError('INVALID_CALL')
  }
  return { id: call.id, ref: call.ref, args: jsonCopy(call.args), dependsOn: call.dependsOn?.slice() }
}

function snapshot(ctx: ToolContext): ToolContext {
  const { actorId, runId, taskId, main, purpose, deadline, signal, beforeAttempt } = ctx
  return { actorId, runId, taskId, main, purpose, deadline, signal, beforeAttempt,
    inputVersions: ctx.inputVersions && jsonCopy(ctx.inputVersions),
    grantRevisions: ctx.grantRevisions && jsonCopy(ctx.grantRevisions) }
}

class BuiltinToolManager extends ToolLedger {
  readonly #controllers = new Map<string, AbortController>()
  readonly #writes = new Map<string, Promise<void>>()
  readonly #parallelism: number
  readonly #timeout: number
  readonly #lookupTimeout: number
  readonly #retries: number

  constructor(store: Store, options: ToolManagerOptions = {}) {
    super(store, options)
    this.#parallelism = options.parallelism ?? 8
    this.#timeout = options.timeoutMs ?? 30_000
    this.#lookupTimeout = options.lookupTimeoutMs ?? this.#timeout
    this.#retries = options.maxRetries ?? 3
    if (!Number.isSafeInteger(this.#parallelism) || this.#parallelism < 1 ||
        [this.#timeout, this.#lookupTimeout].some(ms => !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) ||
        !Number.isSafeInteger(this.#retries) || this.#retries < 0) throw new ToolError('INVALID_OPTIONS')
  }

  cancel(ctx: ToolContext, id: string): ToolResult {
    const result = this.stop(ctx, id)
    if (result.stopped) this.#controllers.get(JSON.stringify([ctx.taskId, id]))?.abort()
    return result
  }

  /** Resolve a pending read explicitly. Never remap a dispatched operation or a write. */
  adaptRead(ctx: ToolContext, input: ToolCall, nextRef: string): ToolCall {
    const call = normalize(input)
    return this.store.transaction(() => {
      if (this.read(ctx.taskId, call.id)) throw new ToolError('PRIOR_OPERATION')
      const args = this.migratedArgs(ctx, call.ref, nextRef, call.args)
      this.load(ctx, nextRef)
      return { ...call, ref: nextRef, args }
    })
  }

  async execute(context: ToolContext, input: ToolCall): Promise<ToolResult> {
    if (!validContext(context)) return rejected(input, 'INVALID_CONTEXT')
    if (this.store.inTransaction) return rejected(input, 'OUTER_TRANSACTION')
    try {
      const ctx = snapshot(context)
      const call = normalize(input)
      const definition = this.entry(ctx, call.ref).definition
      const timeout = this.isLookup(call.ref) ? this.#lookupTimeout :
        (this.options.timeoutFor?.(definition) ?? this.#timeout)
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new ToolError('INVALID_OPTIONS')
      const deadline = Math.min(this.now() + timeout, ctx.deadline ?? Infinity)
      if (definition.effect === 'read') return await this.#perform(ctx, call, deadline)

      // Fair per-task submission order. Store-level writer ownership also survives restart.
      const previous = this.#writes.get(ctx.taskId) ?? Promise.resolve()
      const execution = previous.then(() => this.#perform(ctx, call, deadline))
      const tail = execution.then(() => {}, () => {})
      this.#writes.set(ctx.taskId, tail)
      try {
        return await execution
      } finally {
        if (this.#writes.get(ctx.taskId) === tail) this.#writes.delete(ctx.taskId)
      }
    } catch (error) {
      if (error instanceof ToolError) return rejected(input, error.code)
      throw error
    }
  }

  async batch(ctx: ToolContext, calls: readonly ToolCall[]): Promise<ToolResult[]> {
    if (new Set(calls.map(call => call.id)).size !== calls.length) {
      return calls.map(call => rejected(call, 'AMBIGUOUS_CALL_IDS'))
    }
    const output: ToolResult[] = []
    let reads: ToolCall[] = []
    let holdWrites = false
    const flush = async () => {
      output.push(...await Promise.all(reads.map(call => this.execute(ctx, call))))
      reads = []
    }
    for (const call of calls) {
      let read = false
      try {
        read = this.entry(ctx, call.ref).definition.effect === 'read'
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
      }
      if (read) {
        if (reads.length === this.#parallelism || reads.some(r => call.dependsOn?.includes(r.id))) await flush()
        reads.push(call)
      } else {
        await flush()
        const result = holdWrites ? rejected(call, 'PREVIOUS_WRITE_PENDING') : await this.execute(ctx, call)
        output.push(result)
        if (result.status !== 'succeeded' && result.status !== 'failed') holdWrites = true
      }
    }
    await flush()
    return output
  }

  /** No I/O or awaits in this transaction. Revalidate even after a filter, retry or user approval. */
  #claim(ctx: ToolContext, call: ToolCall, deadline: number, observedRequest?: string): Dispatch | ToolResult {
    const entry = this.entry(ctx, call.ref)
    const tool = entry.definition
    const write = tool.effect !== 'read'
    if (write && !ctx.main) return rejected(call, 'MAIN_RUN_REQUIRED')
    if (tool.effect === 'external' && !entry.recoverable) return rejected(call, 'MANUAL_OUTLET_REQUIRED')
    if (!entry.validate(call.args)) return rejected(call, 'INVALID_ARGUMENTS')
    if (!this.authorize(ctx, tool, 'execute', call.args)) return rejected(call, 'DENIED')

    const digest = intentDigest(ctx, call)
    const old = this.read(ctx.taskId, call.id)
    if (old) {
      if (old.digest !== digest || old.ref !== call.ref) return rejected(call, 'INTENT_CHANGED')
      if (old.requestId !== observedRequest) return this.inspect(ctx, call.id) ?? rejected(call, 'DENIED')
      // An interrupted read can safely be recomputed by a new authorized run. An effect cannot.
      const resumeRead = !write && old.status === 'unknown' && old.reason === 'IN_FLIGHT' &&
        !old.stopped && old.runId !== ctx.runId
      if (old.status !== 'pending' && !resumeRead) return this.inspect(ctx, call.id) ?? rejected(call, 'DENIED')
    }
    if (ctx.signal?.aborted) return { ...rejected(call, 'STOPPED'), status: 'cancelled', stopped: true }
    if (deadline <= this.now()) return rejected(call, 'DEADLINE')
    if (write && this.writer(ctx.taskId) && this.writer(ctx.taskId) !== call.id) {
      return rejected(call, 'PREVIOUS_WRITE_PENDING')
    }
    for (const id of call.dependsOn ?? []) {
      if (this.inspect(ctx, id)?.status !== 'succeeded') return rejected(call, 'DEPENDENCY_UNRESOLVED')
    }
    const op: Operation = old ?? {
      taskId: ctx.taskId, actorId: ctx.actorId, runId: ctx.runId, id: call.id, ref: call.ref, tool, digest,
      status: 'pending', attempts: 0, effectId: randomUUID(), maxRetries: this.#retries,
    }
    const approved = () => op.approval?.digest === digest && op.approval.expiresAt > this.now()
    const requestApproval = () => {
      op.status = 'approval'
      op.reason = 'CONFIRM_REQUIRED'
      delete op.approval
      return this.save(op)
    }
    if (write && !approved()) {
      let preapproved = false
      try {
        preapproved = this.options.preapproved?.(ctx, structuredClone(tool), structuredClone(call)) === true
      } catch {
        throw new ToolError('AUTHORIZATION_UNAVAILABLE')
      }
      if (!preapproved) return requestApproval()
    }

    for (const filter of this.options.filters ?? []) {
      let decision
      try {
        decision = filter(ctx, structuredClone(tool), structuredClone(call))
      } catch {
        throw new ToolError('FILTER_UNAVAILABLE')
      }
      if (!decision) return rejected(call, 'INVALID_FILTER')
      if (decision.type === 'deny') return rejected(call, 'FILTER_REJECTED', op.attempts)
      if (decision.type === 'confirm' && !approved()) return requestApproval()
      if (decision.type === 'replace' && digestOf(decision.args) !== digestOf(call.args)) {
        // A different target or payload is a new action. It cannot consume the old approval.
        return rejected(call, 'FILTER_CHANGED_INTENT', op.attempts)
      }
      if (!['allow', 'replace', 'confirm'].includes(decision.type)) return rejected(call, 'INVALID_FILTER')
    }
    if (entry !== this.entry(ctx, call.ref) || digest !== intentDigest(ctx, call) ||
        !this.authorize(ctx, tool, 'execute', call.args)) return rejected(call, 'AUTHORIZATION_CHANGED')
    if (op.approval && !approved()) return requestApproval()
    if (ctx.signal?.aborted || deadline <= this.now()) return rejected(call, 'STOPPED_OR_EXPIRED')
    if (op.attempts > op.maxRetries) return rejected(call, 'RETRY_LIMIT', op.attempts)
    const attempt = {
      id: call.id, ref: call.ref, effectId: op.effectId,
      attempt: op.attempts + 1, requestId: randomUUID(),
    }
    if (ctx.beforeAttempt) {
      let allowed = false
      try { allowed = ctx.beforeAttempt({ ...attempt, digest }) === true }
      catch { /* Do not propagate messages from the metering provider. */ }
      if (!allowed) throw new ToolError('ATTEMPT_WITHHELD')
    }
    // A synchronous metering hook may itself observe a cancellation. Roll back its debit.
    if (ctx.signal?.aborted || this.now() >= deadline) throw new ToolError('STOPPED_OR_EXPIRED')
    op.status = 'unknown'
    op.reason = 'IN_FLIGHT'
    op.runId = ctx.runId
    op.attempts = attempt.attempt
    op.requestId = attempt.requestId
    delete op.retryAt
    if (op.approval) op.approval.consumedAt ??= this.now()
    this.save(op)
    return { attempt, execute: entry.execute, call }
  }

  async #perform(ctx: ToolContext, call: ToolCall, deadline: number): Promise<ToolResult> {
    const key = JSON.stringify([ctx.taskId, call.id])
    const controller = new AbortController()
    if (this.#controllers.has(key)) {
      const op = this.read(ctx.taskId, call.id)
      if (!op || op.digest !== intentDigest(ctx, call)) return rejected(call, 'INTENT_CHANGED')
      return this.inspect(ctx, call.id) ?? rejected(call, 'DENIED')
    }
    this.#controllers.set(key, controller)
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - this.now()))
    try {
      for (;;) {
        const current = this.read(ctx.taskId, call.id)
        if (current?.retryAt !== undefined && current.digest === intentDigest(ctx, call)) {
          const delay = Math.max(0, current.retryAt - this.now())
          if (current.retryAt >= deadline) return rejected(call, 'DEADLINE', current.attempts)
          if (delay && !signal.aborted) {
            try {
              if (this.options.sleep) await this.options.sleep(delay, signal)
              else await sleep(delay, undefined, { signal })
            } catch (error) {
              if (!signal.aborted) throw error
            }
          }
        }
        if (signal.aborted) {
          if (current && current.digest === intentDigest(ctx, call)) {
            return this.stop(ctx, call.id)
          }
          return { ...rejected(call, 'STOPPED'), status: 'cancelled', stopped: true }
        }
        const next = this.store.transaction(() => this.#claim(ctx, call, deadline, current?.requestId))
        if (!('execute' in next)) return next
        const result = await this.#dispatch(ctx, next, deadline, signal)
        if (result.status !== 'pending' || result.reason !== 'RETRY') return result
      }
    } finally {
      clearTimeout(timer)
      if (this.#controllers.get(key) === controller) this.#controllers.delete(key)
    }
  }

  #dispatch(ctx: ToolContext, dispatch: Dispatch, deadline: number, signal: AbortSignal): Promise<ToolResult> {
    const { attempt, call, execute } = dispatch
    const { beforeAttempt: _, ...scope } = ctx
    const actual: ToolExecutionContext = {
      ...scope, signal, deadline, operationId: call.id,
      requestId: attempt.requestId, effectId: attempt.effectId, attempt: attempt.attempt,
    }
    // Return promptly on stop. An already submitted job may still produce a valid late receipt.
    return new Promise<ToolResult>((resolve, reject) => {
      const abort = () => {
        try {
          resolve(this.stop(ctx, call.id))
        } catch (error) {
          reject(error)
        }
      }
      signal.addEventListener('abort', abort, { once: true })
      const finish = (response: ToolResponse) => {
        signal.removeEventListener('abort', abort)
        try {
          resolve(this.#settle(ctx, attempt, response, deadline))
        } catch (error) {
          reject(error)
        }
      }
      const failure = () => finish({ outcome: 'unknown', code: 'TRANSPORT_ERROR' })
      try {
        Promise.resolve(execute(call.args, actual)).then(finish, failure)
      } catch {
        failure()
      }
    })
  }

  #settle(ctx: ToolContext, attempt: Attempt, response: ToolResponse, deadline: number): ToolResult {
    let notify = false
    const result = this.store.transaction(() => {
      const op = this.read(ctx.taskId, attempt.id)
      if (!op || op.requestId !== attempt.requestId ||
          (op.status !== 'unknown' && !(op.status === 'cancelled' && op.tool.effect === 'read' && op.stopped === true))) {
        return this.inspect(ctx, attempt.id) ?? rejected(attempt, 'STALE_RESULT')
      }
      const read = op.tool.effect === 'read'
      const receipt = validReceipt(response?.receipt) ? response.receipt : undefined
      const outcome = response?.outcome ?? (read && isRecord(response) && 'output' in response &&
        !response.code ? 'committed' : 'unknown')
      if (outcome === 'committed' && (read || receipt)) {
        op.status = 'succeeded'
        op.receipt = receipt
        delete op.reason
        try {
          op.output = this.safeOutput(op.tool, response.output)
        } catch {
          // A bad payload cannot undo a verified side effect. Record the gap and keep the receipt.
          op.reason = 'OUTPUT_UNAVAILABLE'
          if (read) op.status = 'failed'
        }
        notify = true
      } else if (!read && outcome !== 'not_started') {
        op.status = 'unknown'
        op.receipt = receipt
        op.reason = 'RECONCILE'
      } else if (op.stopped) {
        op.status = 'cancelled'
        op.reason = 'STOPPED'
      } else {
        const code = codeOf(response ?? {})
        const backoff = 1000 * 2 ** Math.min(31, op.attempts - 1)
        const delay = Math.max(backoff, response?.retryAfterMs ?? 0)
        const retryAt = this.now() + delay
        if (response?.retryable === true && TRANSIENT.has(code) &&
            op.attempts <= op.maxRetries && retryAt < deadline) {
          op.status = 'pending'
          op.reason = 'RETRY'
          op.retryAt = retryAt
        } else {
          op.status = 'failed'
          op.reason = code
        }
      }
      return this.save(op)
    })
    if (notify) this.notify(ctx, result)
    return this.inspect(ctx, attempt.id) ?? rejected(attempt, 'RESULT_RESTRICTED', result.attempts)
  }
}

export type ToolManager = BuiltinToolManager
export const ToolManager = harnessClass('ToolManager', BuiltinToolManager, import.meta.url)

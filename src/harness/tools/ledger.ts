import { isDeepStrictEqual } from 'node:util'
import { harnessClass } from '../parts/index.ts'
import { ToolCatalog, ToolError, digestOf, jsonCopy, validId } from './catalog.ts'
import { sanitizeText, sanitizeValue } from '../copies/index.ts'
import type { ToolAction, ToolApproval, ToolCall, ToolContext, ToolDefinition, ToolEvidence, ToolResult } from './types.ts'

const OPERATIONS = 'harness.tools.operations.v1'
const WRITERS = 'harness.tools.writers.v1'

export interface Operation extends ToolResult {
  taskId: string
  actorId: string
  runId: string
  tool: ToolDefinition
  digest: string
  effectId: string
  approval?: { by: string; digest: string; expiresAt: number; consumedAt?: number }
  retryAt?: number
  maxRetries: number
}

/** Request identity excludes the run, connection and transport attempt by design. */
export function intentDigest(ctx: ToolContext, call: ToolCall): string {
  return digestOf({
    actor: ctx.actorId, scope: ctx.taskId, operation: call.id, ref: call.ref, args: call.args,
    purpose: ctx.purpose ?? '', versions: ctx.inputVersions ?? {}, grants: ctx.grantRevisions ?? {},
    dependencies: call.dependsOn ?? [],
  })
}

export function rejected(call: Pick<ToolCall, 'id' | 'ref'>, reason: string, attempts = 0): ToolResult {
  return { id: call.id, ref: call.ref, status: 'blocked', reason, attempts }
}

function key(taskId: string, id: string): string {
  return JSON.stringify([taskId, id])
}

function view(op: Operation): ToolResult {
  const { taskId: _, actorId: _actor, runId: _run, tool: _tool, approval: _approval, retryAt: _time, maxRetries: _max, ...result } = op
  return structuredClone(result)
}

export function validReceipt(receipt: unknown): receipt is string {
  return validId(receipt) && sanitizeText(receipt, { source: 'tool' }).status === 'complete'
}

/**
 * One durable record per logical action. This also serves as the submission barrier:
 * a crash after acquiring the writer never turns an attempted send back into a fresh call.
 */
class BuiltinToolLedger extends ToolCatalog {
  protected now(): number {
    return this.options.now?.() ?? Date.now()
  }

  protected read(taskId: string, id: string): Operation | undefined {
    const saved = this.store.get<Omit<Operation, 'tool'>>(OPERATIONS, key(taskId, id))
    return saved && { ...saved, tool: this.definition(saved.ref) }
  }

  protected writer(taskId: string): string | undefined {
    return this.store.get<string>(WRITERS, taskId)
  }

  protected save(op: Operation): ToolResult {
    if (op.tool.effect !== 'read') {
      const held = this.writer(op.taskId)
      if (op.status === 'unknown' || op.retryAt !== undefined) {
        if (held && held !== op.id) throw new ToolError('WRITER_CONFLICT')
        this.store.set(WRITERS, op.taskId, op.id)
      } else if (held === op.id) {
        this.store.delete(WRITERS, op.taskId)
      }
    }
    const { tool: _, ...record } = op
    this.store.set(OPERATIONS, key(op.taskId, op.id), record)
    return view(op)
  }

  protected require(ctx: ToolContext, id: string, action: ToolAction): Operation {
    const op = this.read(ctx.taskId, id)
    if (!op || (action === 'inspect' && op.actorId !== ctx.actorId) ||
        !this.authorize(ctx, op.tool, action, {
          operationId: op.id, effectId: op.effectId, actorId: op.actorId, digest: op.digest,
        })) throw new ToolError('UNAVAILABLE')
    return op
  }

  // An approver or receipt verifier need not be entitled to the result's contents.
  protected disclosure(ctx: ToolContext, result: ToolResult): ToolResult {
    if (result.output === undefined || this.inspect(ctx, result.id)) return result
    const { output: _, ...metadata } = result
    return metadata
  }

  protected safeOutput(tool: ToolDefinition, output: unknown): unknown {
    if (output === undefined) return undefined
    const value = this.options.sanitize ? this.options.sanitize(output, structuredClone(tool)) : output
    if (value === undefined) return undefined
    const result = sanitizeValue(jsonCopy(value), { source: 'tool' })
    if (result.status === 'complete') return result.value
    return { status: result.status, value: result.value, gaps: result.gaps }
  }

  protected notify(ctx: ToolContext, result: ToolResult): void {
    if (!this.options.onResult || result.status !== 'succeeded') return
    try {
      const permitted = this.inspect(ctx, result.id)
      if (permitted) void Promise.resolve(this.options.onResult(ctx.taskId, permitted)).catch(() => {})
    } catch {
      // Presentation failure must not cause a second execution. inspect() remains available.
    }
  }

  inspect(ctx: ToolContext, id: string): ToolResult | undefined {
    try {
      return view(this.require(ctx, id, 'inspect'))
    } catch (error) {
      if (error instanceof ToolError) return undefined
      throw error
    }
  }

  /** Confirm already supplied evidence without exposing archived schemas or unapproved output. */
  verifyReadResult(ctx: ToolContext, result: ToolResult, known: Pick<ToolDefinition, 'description' | 'inputSchema'>) {
    if (result.status !== 'succeeded' || result.stopped) return
    const row = this.read(ctx.taskId, result.id)
    if (!row || row.taskId !== ctx.taskId || row.actorId !== ctx.actorId || row.runId !== ctx.runId ||
        row.tool.effect !== 'read' || row.tool.description !== known.description ||
        !isDeepStrictEqual(row.tool.inputSchema, known.inputSchema) ||
        !isDeepStrictEqual(this.inspect(ctx, result.id), result)) return
    const { ref, service, bindingRef, name, version } = row.tool
    return { ref, service, bindingRef, name, version }
  }

  /** Approval is issued by the host, not by a field in the model's arguments. */
  approve(ctx: ToolContext, id: string, approval: ToolApproval = {}): ToolResult {
    return this.store.transaction(() => {
      const op = this.require(ctx, id, 'approve')
      if (approval.digest !== undefined && approval.digest !== op.digest) return rejected(op, 'APPROVAL_MISMATCH')
      if (op.status !== 'approval' || op.stopped) return this.disclosure(ctx, view(op))
      const expiresAt = approval.expiresAt ?? this.now() + 300_000
      if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) return rejected(op, 'APPROVAL_EXPIRED')
      op.approval = { by: ctx.actorId, expiresAt, digest: op.digest }
      op.status = 'pending'
      op.reason = 'APPROVED'
      return this.save(op)
    })
  }

  protected stop(ctx: ToolContext, id: string): ToolResult {
    return this.store.transaction(() => {
      const op = this.require(ctx, id, 'cancel')
      if (op.status === 'succeeded' || op.status === 'failed') return this.disclosure(ctx, view(op))
      op.stopped = true
      if (op.status !== 'unknown' || op.tool.effect === 'read') {
        op.status = 'cancelled'
        delete op.retryAt
      }
      op.reason = 'STOPPED'
      return this.save(op)
    })
  }

  /** An absent receipt, a different binding or mere silence cannot unlock the writer. */
  reconcile(ctx: ToolContext, id: string, evidence: ToolEvidence): ToolResult {
    let changed = false
    const result = this.store.transaction(() => {
      const op = this.require(ctx, id, 'reconcile')
      if (evidence.operationId !== op.id || evidence.digest !== op.digest ||
          evidence.ref !== op.ref || evidence.effectId !== op.effectId ||
          !validReceipt(evidence.receipt) || !['committed', 'not_started'].includes(evidence.outcome)) {
        return rejected(op, 'EVIDENCE_MISMATCH')
      }
      if (op.status !== 'unknown') {
        return op.receipt === evidence.receipt && (op.status === 'succeeded') === (evidence.outcome === 'committed')
          && (evidence.output === undefined ||
            digestOf([this.safeOutput(op.tool, evidence.output) ?? null]) === digestOf([op.output ?? null]))
          ? view(op) : rejected(op, 'EVIDENCE_CONFLICT')
      }
      if (evidence.outcome === 'not_started' && evidence.sealed !== true) return rejected(op, 'UNSEALED')
      op.receipt = evidence.receipt
      if (evidence.outcome === 'committed') {
        op.status = 'succeeded'
        op.output = this.safeOutput(op.tool, evidence.output)
        delete op.reason
      } else {
        op.status = op.stopped ? 'cancelled' : 'failed'
        op.reason = 'NOT_EXECUTED'
      }
      changed = true
      return this.save(op)
    })
    if (changed) this.notify(ctx, result)
    return this.disclosure(ctx, result)
  }
}

export type ToolLedger = BuiltinToolLedger
export const ToolLedger = harnessClass('ToolLedger', BuiltinToolLedger, import.meta.url)

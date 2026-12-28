import type { ToolCall, ToolContext, ToolResult } from '../tools/types.ts'
import type { RunState, RuntimeOperation, ToolPort } from './types.ts'
import { fingerprint, required } from './identity.ts'

export function toolContext(state: RunState, signal?: AbortSignal): ToolContext {
  const { taskId, actorId, runId, main, purpose, inputVersions, grantRevisions, deadline } = state
  return {
    taskId: taskId ?? state.id, actorId, runId, main, purpose, deadline, signal,
    inputVersions: { ...inputVersions }, grantRevisions: { ...grantRevisions },
  }
}

export function signature(state: RunState, call: ToolCall) {
  return fingerprint([state.requestedRevision, state.inputVersions, state.grantRevisions, call.ref, call.args])
}

/** Check the entire response before dispatch. Names and provider call ids never identify real effects. */
export function planCalls(state: RunState, tools: ToolPort, calls: ToolCall[]): RuntimeOperation[] {
  if (!Array.isArray(calls) || !calls.length) throw new Error('Empty tool response')
  const previous = new Set<string>()
  const historic = new Set(state.messages.flatMap(message => message.calls?.map(call => call.id) ?? []))
  const batch = new Set<string>()
  return calls.map((call, index) => {
    if (!call || typeof call.args !== 'object' || Array.isArray(call.args) || call.args === null
      || historic.has(call.id) || previous.has(required(call.id)) || (call.dependsOn && (!Array.isArray(call.dependsOn)
        || call.dependsOn.some(dep => !previous.has(dep))))) throw new Error('Inconsistent tool response')
    previous.add(call.id)
    const key = signature(state, call)
    if (batch.has(key) || state.fingerprints.includes(key)) throw new Error('Repeated action without a new premise')
    batch.add(key)
    const effect = tools.load(toolContext(state), required(call.ref)).effect
    if (!['read', 'write', 'external'].includes(effect)) throw new Error('Unknown tool effect')
    return {
      id: fingerprint([state.workId, state.id, state.step, index]),
      step: state.step, effect, call, stage: 'planned',
    }
  })
}

import { validReceipt } from '../tools/ledger.ts'

/** A new tool installation may reuse a logical operation id for a different effect. */
export function matchesEffect(op: RuntimeOperation, result: Pick<ToolResult, 'id' | 'ref' | 'effectId' | 'digest'>) {
  if (result.id !== op.id || result.ref !== op.call.ref) return false
  if (op.effect === 'read') return true
  return (op.attemptedEffectId === undefined || op.attemptedEffectId === result.effectId)
    && (op.attemptedDigest === undefined || op.attemptedDigest === result.digest)
    && (op.result?.effectId === undefined || op.result.effectId === result.effectId)
    && (op.result?.digest === undefined || op.result.digest === result.digest)
}

export function mergeResult(op: RuntimeOperation, result: ToolResult) {
  if (result.id !== op.id || result.ref !== op.call.ref) throw new Error('Unmatched result')
  const terminal = result.status === 'succeeded' || result.status === 'failed' || result.status === 'cancelled'
  if (result.status === 'succeeded' && op.effect !== 'read' && !validReceipt(result.receipt)) throw new Error('Missing effect receipt')
  if (op.stage === 'settled') {
    if (result.status !== op.result?.status || result.receipt !== op.result.receipt
      || fingerprint([result.output]) !== fingerprint([op.result.output])) throw new Error('Conflicting result')
    return false
  }
  if (op.result && fingerprint(result) === fingerprint(op.result) && op.stage === 'pending') return false
  op.stage = terminal ? 'settled' : 'pending'
  op.result = structuredClone(result)
  return terminal
}

export function batchOf(state: RunState) {
  return state.operations.filter(op => op.step === state.step)
}

/** Reads may proceed past a pending write only when no dependency blocks them. */
export function readyOperations(state: RunState, limit: number) {
  const pending: RuntimeOperation[] = []
  const batch = batchOf(state)
  const completed = new Set<string>()
  let blockedWrite = false
  for (const op of batch) {
    const write = op.effect !== 'read'
    if (op.stage === 'settled') {
      if (op.result?.status === 'succeeded') completed.add(op.call.id)
      continue
    }
    const ready = (op.stage === 'planned' || op.stage === 'approved')
      && (op.call.dependsOn ?? []).every(id => completed.has(id))
    if (write) {
      if (!blockedWrite && ready) return pending.length ? pending : [op]
      blockedWrite = true
      continue
    }
    if (ready) pending.push(op)
    if (pending.length >= limit) break
  }
  return pending
}

/** Submit one structured tool result per proposal, preserving the original provider order. */
export function finishBatch(state: RunState) {
  const batch = batchOf(state)
  if (!batch.length || batch.some(op => op.stage !== 'settled' || !op.result)) throw new Error('Incomplete batch')
  for (const op of batch) {
    const { status, output, receipt, reason } = op.result!
    state.messages.push({
      role: 'tool', callId: op.call.id,
      content: JSON.stringify({ status, output, receipt, reason }),
    })
    state.fingerprints.push(signature(state, op.call))
  }
  state.phase = 'model'
}

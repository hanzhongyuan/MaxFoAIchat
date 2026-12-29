import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import type { ToolEvidence, ToolResult } from '../tools/types.ts'
import { LoopGuard, enterDelegation, singleWindow } from './guard.ts'
import { DirectedInbox, type DirectedReply, type WaitCondition } from './inbox.ts'
import { fingerprint, required } from './identity.ts'
import { batchOf, finishBatch, matchesEffect, mergeResult, planCalls, readyOperations, toolContext } from './operations.ts'
import type { ProgressFact } from './progress.ts'
import type {
  AuthorizationStage, LoopOptions, ModelInput, RunRequest, RunState, RuntimeInput,
  RuntimeMessage, RuntimeOperation, RuntimeResponse,
} from './types.ts'

const runs = 'harness.runtime.runs'
const submitted = 'harness.runtime.inputs'
const terminal = new Set(['answered', 'candidate', 'stopped', 'failed', 'exhausted'])
const directed = new Set(['reply', 'input', 'manual', 'material'])
const keyFor = (work: string, input: string) => JSON.stringify([work, input])

function condition(s: RunState, kind: WaitCondition['kind'], subject?: string, id?: string): WaitCondition {
  return {
    kind, id: id ?? s.id, revision: s.revision + 1, subject: subject ?? s.requestedRevision,
    responder: 'host',
  }
}

function validateMessages(messages: RuntimeMessage[]) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('Messages required')
  const pending = new Set<string>()
  for (const msg of messages) {
    if (!['system', 'user', 'assistant', 'tool'].includes(msg.role) || typeof msg.content !== 'string') {
      throw new Error('Invalid message')
    }
    if (msg.role === 'tool') {
      if (!pending.delete(required(msg.callId!)) || msg.calls) throw new Error('Unmatched tool result')
      continue
    }
    if (pending.size || msg.callId) throw new Error('Incomplete history')
    if (msg.calls) {
      if (msg.role !== 'assistant') throw new Error('Invalid proposal')
      for (const call of msg.calls) {
        if (pending.has(required(call.id))) throw new Error('Duplicate proposal')
        pending.add(call.id)
      }
    }
  }
  if (pending.size) throw new Error('Missing tool results')
}

function takeInputs(s: RunState) {
  if (!s.inputs.length) return false
  for (const input of s.inputs) s.messages.push({ role: 'user', content: input.text })
  s.inputs = []
  s.phase = 'model'
  return true
}

function operation(s: RunState, id: string) {
  const op = s.operations.find(item => item.id === id)
  if (!op) throw new Error('Unknown operation')
  return op
}

/** One stable work record, one owner per execution window. All external calls happen outside transactions. */
class BuiltinAgentLoop {
  readonly #db: Store
  readonly #options: LoopOptions
  readonly #now: () => number
  readonly #active = new Map<string, AbortController>()
  readonly #inbox: DirectedInbox
  readonly guard: LoopGuard

  constructor(store: Store, options: LoopOptions) {
    this.#db = store
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#inbox = new DirectedInbox(store)
    this.guard = new LoopGuard(store, this.#now, options.approvalWait)
    if (options.maxParallelReads !== undefined
      && (!Number.isSafeInteger(options.maxParallelReads) || options.maxParallelReads < 1)) {
      throw new RangeError('Invalid read concurrency')
    }
  }

  /** Privileged host API. Check audience permissions before exposing raw snapshots. */
  static snapshot(store: Store, id: string) { return store.get<RunState>(runs, required(id)) }
  get(id: string) { return AgentLoop.snapshot(this.#db, id) }

  #read(id: string) {
    const s = this.get(id)
    if (!s) throw new Error('Unknown request')
    return s
  }

  #allowed(stage: AuthorizationStage, state: RunState, op?: RuntimeOperation, reply?: DirectedReply) {
    try {
      return this.#options.authorize?.(structuredClone({ stage, state, operation: op, reply })) === true
    } catch { return false }
  }

  #require(stage: AuthorizationStage, s: RunState, op?: RuntimeOperation, reply?: DirectedReply) {
    if (!this.#allowed(stage, s, op, reply)) throw new Error('Access denied')
  }

  #save(s: RunState, fact?: ProgressFact) {
    s.revision++
    this.#db.set(runs, s.id, s)
    if (!fact) return
    this.#options.progress?.record(fact)
  }

  #fact(s: RunState, kind: ProgressFact['kind'], status: string): ProgressFact {
    return { workId: s.workId, factId: s.id, revision: s.revision + 1, kind, status }
  }

  /** Finalize the old window in the same commit as the resumable position. */
  #end(s: RunState, status: RunState['status'], reason: string) {
    if (s.status === 'running') this.guard.close(s)
    s.status = status
    s.reason = reason
    const kind = status === 'waiting' ? 'wait' : status === 'answered' || status === 'candidate' ? 'finished' : 'exception'
    this.#save(s, this.#fact(s, kind, status))
  }

  #wait(s: RunState, reason: string, ...conditions: WaitCondition[]) {
    s.waits.push(...conditions)
    this.#end(s, 'waiting', reason)
  }

  #start(s: RunState) {
    s.runId = randomUUID()
    const duration = this.guard.open(s, s.activeSliceMs)
    if (!duration) {
      this.#end(s, 'exhausted', 'active-or-deadline')
      return false
    }
    s.status = 'running'
    s.reason = ''
    s.deadline = this.guard.deadline(s)
    this.#save(s, this.#fact(s, 'milestone', 'running'))
    return true
  }

  #claim(request: RunRequest) {
    required(request.id)
    required(request.actorId, 'actorId')
    required(request.prompt, 'prompt')
    const digest = fingerprint(request)
    return this.#db.transaction(() => {
      const old = this.get(request.id)
      if (old) {
        if (old.requestDigest !== digest) throw new Error('Conflicting request id')
        this.#require('start', old)
        return { s: old, owner: false }
      }
      const messages: RuntimeMessage[] = []
      if (request.system) messages.push({ role: 'system', content: request.system })
      if (request.history) messages.push(...structuredClone(request.history))
      messages.push({ role: 'user', content: request.prompt })
      validateMessages(messages)
      const path = enterDelegation(request.delegationPath ?? [], request.actorId, this.#options.maxDepth ?? 16)
      const s: RunState = {
        id: request.id, actorId: request.actorId, taskId: request.taskId, modelId: request.modelId,
        workId: request.workId ?? request.id, batchId: request.batchId ?? 'default', runId: '',
        requestDigest: digest, requestedRevision: request.requestedRevision ?? '1', revision: 0,
        purpose: request.purpose ?? 'answer', inputVersions: request.inputVersions ?? {},
        grantRevisions: request.grantRevisions ?? {}, path, main: path.length === 1 && request.main !== false,
        messages, phase: 'model', status: 'ready', reason: '', step: 0, activeSliceMs: request.activeSliceMs,
        text: '', draft: '', operations: [], inputs: [], waits: [], deadline: 0, fingerprints: [], modelRequests: [],
      }
      this.#require('start', s)
      if (s.workId === s.id) this.guard.register(s.workId, request.plan ?? singleWindow(request.limits, request.deadline))
      else this.guard.inspect(s.workId)
      return { s, owner: this.#start(s) }
    })
  }

  async run(request: RunRequest): Promise<RunState> {
    const claim = this.#claim(request)
    return claim.owner ? this.#drive(claim.s) : claim.s
  }

  /** New input is accepted exactly once even if the old window ends first. */
  submit(id: string, input: RuntimeInput) {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('submit', s)
      const key = keyFor(id, required(input.id))
      const prior = this.#db.get<RuntimeInput>(submitted, key)
      if (prior) {
        if (prior.text !== input.text) throw new Error('Conflicting input')
        return 'duplicate'
      }
      required(input.text)
      this.#db.set(submitted, key, input)
      s.inputs.push(input)
      this.#save(s)
      return terminal.has(s.status) ? 'queued' : 'accepted'
    })
  }

  /** Follow-up work is separate from the old window and never reuses its authority. */
  async followUp(id: string, inputId: string, request: Omit<RunRequest, 'prompt'>) {
    const claim = this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('submit', s)
      if (!terminal.has(s.status)) throw new Error('Prior work is still active')
      const key = keyFor(id, required(inputId))
      const claimed = this.#db.get<string>(submitted + '.claimed', key)
      const item = this.#db.get<RuntimeInput>(submitted, key)
      if (!item || (claimed ? claimed !== request.id : !s.inputs.some(i => i.id === inputId))) throw new Error('Input unavailable')
      if (!claimed && this.get(request.id)) throw new Error('Follow-up requires a new request id')
      const next = this.#claim({ ...request, prompt: item.text })
      if (!claimed) {
        this.#db.set(submitted + '.claimed', key, request.id)
        s.inputs = s.inputs.filter(i => i.id !== inputId)
        this.#save(s)
      }
      return next
    })
    return claim.owner ? this.#drive(claim.s) : claim.s
  }

  stop(id: string, expectedRunId?: string): RunState {
    const state = this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('stop', s)
      if (terminal.has(s.status) || (expectedRunId !== undefined && s.runId !== expectedRunId)) return s
      this.#end(s, 'stopped', 'requested')
      return s
    })
    if (state.status === 'stopped') this.#active.get(state.runId)?.abort()
    return state
  }

  pause(id: string) {
    const state = this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('pause', s)
      if (terminal.has(s.status) || s.waits.some(w => w.kind === 'manual')) return s
      if (s.modelRequest && !s.waits.some(w => w.kind === 'model-receipt')) {
        s.waits.push(condition(s, 'model-receipt', s.modelRequest))
      }
      this.#wait(s, 'paused', condition(s, 'manual'))
      return s
    })
    this.#active.get(state.runId)?.abort()
    return state
  }

  /** The host validates that the former device lost its lease before calling recover. */
  recover(id: string, expectedRunId: string) {
    const state = this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('recover', s)
      if (s.status !== 'running' || s.runId !== expectedRunId) return s
      const waits = s.modelRequest ? [condition(s, 'model-receipt', s.modelRequest)] : []
      this.#wait(s, 'interrupted', ...waits)
      return s
    })
    if (state.status === 'waiting') this.#active.get(state.runId)?.abort()
    return state
  }

  /** Must be received over an authenticated, directed channel. General replies never authorize tools. */
  supply(id: string, reply: DirectedReply) {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('reply', s, undefined, reply)
      if (!directed.has(reply.kind)) return 'ignored'
      return this.#inbox.accept(id, reply)
    })
  }

  #consumeReplies(s: RunState) {
    const remaining: WaitCondition[] = []
    for (const wait of s.waits) {
      if (!directed.has(wait.kind)) { remaining.push(wait); continue }
      const match = this.#inbox.match(s.id, wait)
      if (!('reply' in match) || !this.#allowed('reply', s, undefined, match.reply)) {
        remaining.push(wait)
        continue
      }
      if (match.status === 'denied') {
        this.#end(s, 'stopped', 'reply-denied')
        return false
      }
      const identity = fingerprint([s.id, wait.id, wait.revision, wait.kind, wait.responder, wait.subject])
      if (this.#db.get(runs + '.consumed', identity)) {
        this.#end(s, 'failed', 'replayed-wait')
        return false
      }
      this.#db.set(runs + '.consumed', identity, { step: s.step, evidence: match.reply.evidence })
      if (match.reply.values) {
        s.inputs.push({ id: fingerprint(wait), text: JSON.stringify(match.reply.values) })
      }
    }
    s.waits = remaining
    return true
  }

  #record(s: RunState, op: RuntimeOperation, result: ToolResult) {
    if (!matchesEffect(op, result)) {
      if (op.stage === 'executing') op.stage = 'pending'
      return
    }
    const late = op.stage === 'settled' && op.result?.status === 'cancelled' && result.status === 'succeeded'
    if (late && op.effect === 'read' && op.result?.stopped === true && op.result.effectId && result.effectId === op.result.effectId) op.stage = 'pending'
    if (!mergeResult(op, result)) return
    this.#options.progress?.record({
      workId: s.workId, factId: op.id, revision: late ? 2 : 1, kind: 'receipt',
      status: result.status, resultRef: result.receipt ?? op.id,
    })
    s.waits = s.waits.filter(w => w.id !== op.id || (w.kind !== 'receipt' && w.kind !== 'approval'))
  }

  /** May be called after stop. Never restarts downstream actions. */
  refresh(id: string): RunState {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('reconcile', s)
      for (const op of s.operations) {
        const cancelled = op.stage === 'settled' && op.result?.status === 'cancelled'
        if (!cancelled && op.stage !== 'executing' && op.stage !== 'pending') continue
        const result = this.#options.tools?.inspect(toolContext(s), op.id)
        if (result && matchesEffect(op, result) && (!cancelled || result.status === 'succeeded')) this.#record(s, op, result)
      }
      this.#save(s)
      return s
    })
  }

  reconcile(id: string, evidence: ToolEvidence) {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      const op = operation(s, evidence.operationId)
      this.#require('reconcile', s, op)
      if (!matchesEffect(op, { ...evidence, id: evidence.operationId })) throw new Error('Unverified evidence')
      const result = this.#options.tools?.reconcile(toolContext(s), op.id, evidence)
      if (!result || result.status === 'blocked' || !matchesEffect(op, result)) throw new Error('Unverified evidence')
      this.#record(s, op, result)
      this.#save(s)
      return s
    })
  }

  approve(id: string, operationId: string, digest: string, expiresAt?: number) {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      const op = operation(s, operationId)
      this.#require('approve', s, op)
      if (op.result?.digest !== required(digest)) throw new Error('Approval digest mismatch')
      if (s.status !== 'waiting' || op.result.status !== 'approval') return s
      const match = s.waits.find(w => w.kind === 'approval' && w.id === op.id && w.subject === digest)
      if (!match) return s
      const current = this.#options.tools?.inspect(toolContext(s), op.id)
      if (!current || current.status !== 'approval' || !matchesEffect(op, current)) throw new Error('Approval refused')
      const result = this.#options.tools?.approve(toolContext(s), op.id, { digest, expiresAt })
      if (!result || result.status !== 'pending' || !matchesEffect(op, result)) throw new Error('Approval refused')
      op.stage = 'approved'
      op.result = result
      s.waits = s.waits.filter(w => w !== match)
      this.#save(s)
      return s
    })
  }

  /** No implicit model replacement. Unknown requests require positive reconciliation first. */
  selectModel(id: string, modelId: string) {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      if (s.status !== 'waiting' || s.modelRequest || s.phase !== 'model') throw new Error('Model cannot be changed')
      s.modelId = required(modelId)
      this.#require('select-model', s)
      delete s.retryAt
      delete s.deferred
      delete s.modelIssue
      s.waits = s.waits.filter(w => w.kind !== 'model')
      this.#save(s)
      return s
    })
  }

  /** Feed verified provider evidence, never a second unverified model proposal. */
  reconcileModel(id: string, requestId: string, evidence: { receipt: string; text: string } | { notStarted: string }) {
    return this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('reconcile', s)
      if (s.modelRequest !== required(requestId)) return s
      if ('receipt' in evidence) {
        required(evidence.receipt)
        s.draft = required(evidence.text)
        s.phase = 'validate'
      } else required(evidence.notStarted)
      this.#db.set(runs + '.model-evidence', requestId, evidence)
      delete s.modelRequest
      s.waits = s.waits.filter(w => w.kind !== 'model-receipt')
      this.#save(s)
      return s
    })
  }

  /** A wakeup is a request to re-evaluate all conditions, not permission to execute. */
  async resume(id: string): Promise<RunState> {
    const claim = this.#db.transaction(() => {
      const s = this.#read(id)
      this.#require('resume', s)
      if (s.status !== 'waiting') return { s, owner: false }
      if (!this.#consumeReplies(s)) return { s, owner: false }
      if (s.phase === 'tools') {
        const manual = s.waits.some(w => w.kind === 'manual')
        for (const op of batchOf(s)) {
          const stage = op.stage
          if (stage !== 'executing' && stage !== 'pending' && stage !== 'approved') continue
          const inspected = this.#options.tools?.inspect(toolContext(s), op.id)
          const result = inspected && matchesEffect(op, inspected) ? inspected : undefined
          if (result) this.#record(s, op, result)
          if (result?.status === 'pending' && (result.reason === 'RETRY' || result.reason === 'APPROVED')) {
            op.stage = 'approved'
            s.waits = s.waits.filter(w => w.id !== op.id || (w.kind !== 'receipt' && w.kind !== 'approval'))
            continue
          }
          if (op.effect === 'read') {
            if (stage === 'executing' && !result) op.stage = 'planned'
          } else if (result?.status === 'approval' || (!result && stage === 'pending' && op.result?.status === 'approval')) {
            op.stage = 'pending'
            const digest = result?.digest ?? op.result?.digest
            s.waits = s.waits.filter(w => w.kind !== 'receipt' || w.id !== op.id)
            if (digest && !s.waits.some(w => w.kind === 'approval' && w.id === op.id && w.subject === digest)) {
              s.waits.push(condition(s, 'approval', digest, op.id))
            }
            if (!manual && !s.waits.some(w => w.kind === 'receipt')) s.reason = 'tool-approval'
            continue
          } else if ((!result && (stage !== 'pending' || op.result?.status !== 'blocked')) || result?.status === 'unknown' || result?.status === 'pending') {
            op.stage = 'pending'
            s.waits = s.waits.filter(w => w.kind !== 'approval' || w.id !== op.id)
            if (!s.waits.some(w => w.kind === 'receipt' && w.id === op.id)) {
              s.waits.push(condition(s, 'receipt', op.id, op.id))
            }
            if (!manual) s.reason = 'tool-receipt'
            continue
          }
          if (op.result?.status === 'blocked' && this.#allowed('tool', s, op)) op.stage = 'planned'
        }
      }
      if (s.waits.some(w => w.kind === 'association') && !s.taskId) this.#associate(s)
      s.waits = s.waits.filter(w => {
        if (w.kind === 'model') return s.retryAt === undefined || this.#now() < s.retryAt
        if (w.kind === 'association') return !s.taskId
        if (w.kind === 'authorization' || w.kind === 'validation' || w.kind === 'context') return false
        return true
      })
      if (s.waits.length || s.modelRequest) {
        this.#save(s)
        return { s, owner: false }
      }
      delete s.retryAt
      return { s, owner: this.#start(s) }
    })
    return claim.owner ? this.#drive(claim.s) : claim.s
  }

  #associate(s: RunState) {
    if (s.taskId) return true
    if (!this.#allowed('associate', s)) return false
    const taskId = this.#options.associate?.(structuredClone(s))
    if (!taskId) return false
    s.taskId = required(taskId)
    return true
  }

  #current(ref: RunState) {
    const s = this.#read(ref.id)
    if (s.status !== 'running' || s.runId !== ref.runId) return
    if (!this.guard.remaining(s)) {
      this.#end(s, 'exhausted', 'active-or-deadline')
      return
    }
    if (this.#options.approvalWait) s.deadline = this.guard.deadline(s)
    return s
  }

  async #drive(ref: RunState): Promise<RunState> {
    const controller = new AbortController()
    this.#active.set(ref.runId, controller)
    const stopTimer = this.guard.watch(ref, () => {
      this.#db.transaction(() => {
        const s = this.#read(ref.id)
        if (s.status === 'running' && s.runId === ref.runId) this.#end(s, 'exhausted', 'active-or-deadline')
      })
      controller.abort()
    })
    const halted = new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }))
    const onProgress = (s: RunState) => {
      try {
        this.#options.onProgress?.({
          workId: s.workId, factId: s.id, revision: s.revision, status: s.status,
          kind: s.status === 'running' ? 'milestone' : s.status === 'waiting' ? 'wait' :
            (s.status === 'answered' || s.status === 'candidate') ? 'finished' : 'exception',
        })
      } catch { /* Observer failures never own the request. */ }
    }
    try {
      while (!controller.signal.aborted) {
        const s = this.#db.transaction(() => this.#current(ref))
        if (!s) break
        onProgress(s)
        if (controller.signal.aborted) break
        const step = s.phase === 'model' ? this.#infer(s, controller.signal)
          : s.phase === 'tools' ? this.#execute(s, controller.signal) : this.#validate(s)
        await Promise.race([step, halted])
      }
    } catch {
      this.#db.transaction(() => {
        const s = this.#current(ref)
        if (!s) return
        if (s.modelRequest) this.#wait(s, 'model-unknown', condition(s, 'model-receipt', s.modelRequest))
        else this.#end(s, 'failed', 'invalid-step')
      })
    } finally {
      stopTimer()
      this.#active.delete(ref.runId)
    }
    const result = this.#read(ref.id)
    if (result.runId === ref.runId) onProgress(result)
    return result
  }

  /** Context providers may name gaps without exposing inaccessible ids or raw error text. */
  #missingContext(ref: RunState, error: unknown, requestId?: string) {
    if (!(error instanceof Error) || error.name !== 'ContextUnavailable') throw error
    const gaps = 'gaps' in error && Array.isArray(error.gaps) ? error.gaps : []
    const restricted = gaps.some(g => g?.blocking && (g.reason === 'restricted' || g.reason === 'source-changed'))
    this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s || s.modelRequest !== requestId) return
      delete s.modelRequest
      const kind = restricted || !this.#allowed('model', s) ? 'authorization' : 'context'
      this.#wait(s, kind, condition(s, kind))
    })
  }

  async #infer(ref: RunState, signal: AbortSignal) {
    const source = this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s) return
      if (!this.#allowed('model', s)) {
        this.#wait(s, 'authorization', condition(s, 'authorization'))
        return
      }
      if (!s.deferred && takeInputs(s)) this.#save(s)
      if (!this.guard.remaining(s, 'model')) {
        this.#end(s, 'exhausted', 'model-limit')
        return
      }
      return s
    })
    if (!source) return
    let messages: RuntimeMessage[]
    try {
      messages = this.#options.context ? await this.#options.context(structuredClone(source)) : source.messages
    } catch (error) {
      return this.#missingContext(ref, error)
    }
    validateMessages(messages)
    const requestId = this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s || s.revision !== source.revision) return
      if (!this.#allowed('model', { ...s, messages })) {
        this.#wait(s, 'authorization', condition(s, 'authorization'))
        return
      }
      if (s.deferred) {
        if (this.#now() >= s.deferred.deadline) {
          this.#end(s, 'exhausted', 'retry-deadline')
          return
        }
        if (fingerprint(messages) !== s.deferred.inputDigest) {
          this.#wait(s, 'changed-model-input', condition(s, 'model', s.modelId))
          return
        }
        s.modelRequest = s.deferred.requestId
      } else {
        s.step++
        s.modelRequest = fingerprint([s.id, s.step, s.requestedRevision])
        s.modelRequests.push(s.modelRequest)
      }
      delete s.modelIssue
      this.#save(s)
      return s.modelRequest
    })
    if (!requestId) return
    let released = false
    const beforeAttempt = (transmissionId: string) => this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s || signal.aborted || s.modelRequest !== requestId || !this.#allowed('attempt', { ...s, messages })) return false
      const send = this.guard.reserve(s, 'model', fingerprint([requestId, required(transmissionId)])).send
      released ||= send
      return send
    })
    const input: ModelInput = {
      workId: ref.workId, batchId: ref.batchId, runId: ref.runId, requestId, actorId: ref.actorId,
      taskId: ref.taskId, modelId: ref.modelId, purpose: ref.purpose, messages: structuredClone(messages), signal,
      deadline: Math.min(ref.deadline, ref.deferred?.deadline ?? Infinity), beforeAttempt,
    }
    if (!this.#options.meteredAdapter && !beforeAttempt(requestId)) {
      this.#db.transaction(() => {
        const s = this.#current(ref)
        if (!s) return
        delete s.modelRequest
        if (!this.guard.remaining(s, 'model')) this.#end(s, 'exhausted', 'model-limit')
        else this.#wait(s, 'authorization', condition(s, 'authorization'))
      })
      return
    }
    let response: RuntimeResponse
    try {
      response = await this.#options.model(input)
    } catch (error) {
      // After release even a context failure cannot disprove receipt by the provider.
      if (released) throw error
      return this.#missingContext(ref, error, requestId)
    }
    this.#db.transaction(() => {
      const s = this.#read(ref.id)
      if (s.modelRequest !== requestId) return
      if (s.status !== 'running' || s.runId !== ref.runId) {
        if (response.kind === 'answer' && response.text.trim()) {
          delete s.modelRequest
          s.draft = response.text
          s.phase = 'validate'
          s.waits = s.waits.filter(w => w.kind !== 'model-receipt')
          this.#save(s)
        }
        return
      }
      this.#response(s, response, fingerprint(messages), input.deadline)
    })
  }

  #response(s: RunState, response: RuntimeResponse, inputDigest: string, deadline: number) {
    delete s.deferred
    if (response.kind === 'unknown') {
      s.modelReference = response.reference
      s.draft = response.draft ?? ''
      this.#wait(s, 'model-unknown', condition(s, 'model-receipt', s.modelRequest))
      return
    }
    const requestId = s.modelRequest!
    delete s.modelRequest
    if (response.kind === 'invalid') {
      s.draft = response.draft ?? ''
      s.modelIssue = { reason: response.reason }
      this.#end(s, 'failed', 'invalid-response')
      return
    }
    if (response.kind === 'unavailable') {
      s.draft = response.draft ?? ''
      s.modelIssue = { reason: response.reason, choices: response.choices }
      if (!this.guard.remaining(s, 'model') || (response.retryAt !== undefined && response.retryAt >= deadline)) {
        this.#end(s, 'exhausted', response.retryAt !== undefined ? 'retry-deadline' : 'model-limit')
        return
      }
      if (response.retryAt !== undefined) {
        s.deferred = { requestId, inputDigest, deadline }
        s.retryAt = response.retryAt
      }
      this.#wait(s, 'model-unavailable', condition(s, 'model', s.modelId))
      return
    }
    if (response.kind === 'answer') {
      if (typeof response.text !== 'string' || !response.text.trim()) {
        const available = this.guard.remaining(s, 'model')
        this.#end(s, available ? 'failed' : 'exhausted', available ? 'empty-answer' : 'model-limit')
        return
      }
      s.draft = response.text
      s.phase = 'validate'
      this.#save(s)
      return
    }
    if (response.kind !== 'wait' && response.kind !== 'tools') {
      this.#end(s, 'failed', 'unknown-response')
      return
    }
    s.draft = response.draft ?? ''
    if (!this.guard.remaining(s, 'model')) {
      this.#end(s, 'exhausted', 'model-limit')
      return
    }
    const waits = response.waits ?? []
    if (waits.some(w => !directed.has(w.kind)) || (response.kind === 'wait' && !waits.length)
      || new Set(waits.map(w => w.id)).size !== waits.length) {
      this.#end(s, 'failed', 'invalid-wait')
      return
    }
    if (response.kind === 'tools') {
      if (!this.#options.tools) {
        this.#end(s, 'failed', 'missing-tool-service')
        return
      }
      try {
        const batch = planCalls(s, this.#options.tools, response.calls)
        s.operations.push(...batch)
        s.messages.push({ role: 'assistant', content: '', calls: response.calls })
        s.phase = 'tools'
      } catch {
        this.#end(s, 'failed', 'invalid-or-repeated-tool')
        return
      }
    }
    if (waits.length) {
      s.waits.push(...waits)
      if (!this.#consumeReplies(s)) return
      if (s.waits.length) {
        this.#end(s, 'waiting', 'directed-reply')
        return
      }
    }
    this.#save(s)
  }

  async #validate(ref: RunState) {
    if (!this.#allowed('answer', ref)) {
      this.#db.transaction(() => {
        const s = this.#current(ref)
        if (s) this.#wait(s, 'authorization', condition(s, 'authorization'))
      })
      return
    }
    const accepted = !this.#options.validate || await this.#options.validate(ref.draft, structuredClone(ref))
    this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s) return
      if (!this.#allowed('answer', s)) {
        this.#wait(s, 'authorization', condition(s, 'authorization'))
        return
      }
      if (!accepted) {
        this.#wait(s, 'needs-verification', condition(s, 'validation', fingerprint(s.draft)))
        return
      }
      s.messages.push({ role: 'assistant', content: s.draft })
      if (takeInputs(s)) {
        s.draft = ''
        this.#save(s)
        return
      }
      s.text = s.draft
      s.draft = ''
      this.#end(s, s.taskId || !s.main ? 'candidate' : 'answered', '')
    })
  }

  async #execute(ref: RunState, signal: AbortSignal) {
    const ready = this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s) return []
      const batch = batchOf(s)
      if (batch.every(op => op.stage === 'settled')) {
        finishBatch(s)
        this.#save(s)
        return []
      }
      const next = readyOperations(s, this.#options.maxParallelReads ?? 4)
      if (next.length) {
        if (!this.guard.remaining(s, 'tool')) {
          this.#end(s, 'exhausted', 'tool-limit')
          return []
        }
        if (next.some(op => op.effect !== 'read')) {
          if (!s.main) {
            this.#end(s, 'failed', 'read-only-branch')
            return []
          }
          if (!this.#associate(s)) {
            this.#wait(s, 'task-required', condition(s, 'association'))
            return []
          }
          this.#save(s)
        }
        return next
      }
      const waits: WaitCondition[] = []
      for (const op of batch) {
        if (op.stage !== 'pending' && op.stage !== 'executing') continue
        const status = op.result?.status
        const kind = status === 'approval' ? 'approval' : status === 'blocked' ? 'authorization' : 'receipt'
        waits.push(condition(s, kind, op.result?.digest ?? op.id, op.id))
      }
      if (!waits.length) this.#end(s, 'failed', 'missing-tool-dependency')
      else this.#wait(s, 'tool-' + waits[0].kind, ...waits)
      return []
    })
    await Promise.all(ready.map(op => this.#dispatch(ref, op.id, signal)))
  }

  async #dispatch(ref: RunState, id: string, signal: AbortSignal) {
    const tools = this.#options.tools!
    const intent = this.#db.transaction(() => {
      const s = this.#current(ref)
      if (!s || signal.aborted) return
      const op = operation(s, id)
      if (!this.#allowed('tool', s, op)) {
        this.#wait(s, 'authorization', condition(s, 'authorization', op.id, op.id))
        return
      }
      if (op.stage !== 'planned' && op.stage !== 'approved') return
      if (op.effect !== 'read' && (!s.taskId || !s.main)) throw new Error('No primary assignment')
      const ctx = toolContext(s, signal)
      const live = tools.load(ctx, op.call.ref)
      // Only the resident lookup may prompt after dispatch. Its live guard
      // still aborts at the active deadline if there is no pending approval.
      if (this.#options.approvalWait && live.service === 'local.tools' && live.bindingRef === 'local.tools.lookup' &&
        live.name === 'find_tool' && live.effect === 'read') ctx.deadline = this.guard.deadline(s, true)
      if (live.effect !== op.effect || live.ref !== op.call.ref) {
        this.#wait(s, 'tool-changed', condition(s, 'authorization', op.id, op.id))
        return
      }
      const mapping = new Map(batchOf(s).map(item => [item.call.id, item.id]))
      const call = { ...op.call, id, dependsOn: op.call.dependsOn?.map(dep => mapping.get(dep)!) }
      ctx.beforeAttempt = attempt => this.#db.transaction(() => {
        const latest = this.#current(ref)
        if (!latest || signal.aborted || attempt.id !== id || attempt.ref !== op.call.ref) return false
        const action = operation(latest, id)
        if (action.stage !== 'executing' || !this.#allowed('attempt', latest, action)) return false
        if (action.effect !== 'read' && (!attempt.effectId || !matchesEffect(action, attempt))) return false
        if (!this.guard.reserve(latest, 'tool', fingerprint([id, attempt.requestId])).send) return false
        if (action.effect !== 'read' && action.attemptedEffectId === undefined) {
          action.attemptedEffectId = attempt.effectId
          action.attemptedDigest = attempt.digest
          this.#save(latest)
        }
        return true
      })
      op.stage = 'executing'
      this.#save(s)
      return { ctx, call }
    })
    if (!intent) return
    let result: ToolResult | undefined
    try {
      result = await tools.execute(intent.ctx, intent.call)
    } catch {
      result = tools.inspect(intent.ctx, id)
    }
    this.#db.transaction(() => {
      const s = this.#read(ref.id)
      const op = operation(s, id)
      if (s.runId !== ref.runId && result?.status !== 'succeeded') return
      if (result) this.#record(s, op, result)
      else if (op.stage === 'executing') op.stage = 'pending'
      this.#save(s)
    })
  }
}

export type AgentLoop = BuiltinAgentLoop
export const AgentLoop = harnessClass('AgentLoop', BuiltinAgentLoop, import.meta.url)

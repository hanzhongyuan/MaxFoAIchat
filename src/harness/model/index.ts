import { harnessClass, harnessFunction } from '../parts/index.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Store } from '../../kernel/store/index.ts'
import { checkHistory, Completion, endpoint, fingerprint, nonempty } from './codec.ts'
import { mayHaveProviderEffects } from './gateway.ts'
import { observeModel } from './observer.ts'
import { withSubmission } from './submission.ts'
import { prepareFixture, prepareHTTP, type Outcome, type Transmission } from './transport.ts'
import type {
  CallRecord, EmbeddingRequest, EmbeddingResponse, ModelConfig, ModelFailure, ModelMessage,
  ModelOptions, ModelReceipt, ModelRequest, ModelResponse, ResultInfo,
} from './types.ts'

export * from './types.ts'
export * from './gateway.ts'
export { localModelAvailable } from './transport.ts'

type Request = ModelRequest | EmbeddingRequest
type Result = ModelResponse | EmbeddingResponse

interface Ledger {
  requestId: string
  digest: string
  deadline: number
  calls: CallRecord[]
  next: CallRecord['purpose']
  draft: string
  repaired?: boolean
  modelConflict?: { transmissionId: string, expected: string, received: string }
  result?: Result
  discarded?: boolean
}

const requests = 'harness.model.requests'
const cooldowns = 'harness.model.cooldowns'
const regenerations = 'harness.model.regenerations'
const generationKeys = 'harness.model.generationKeys'
const defaultTimeout = 30_000
const stopped = () => ({ kind: 'unavailable' as const, reason: '模型调用已停止或超过期限' })
const invalid = (reason: string) => ({ kind: 'invalid' as const, reason })
const unavailable = (reason: string) => ({ kind: 'unavailable' as const, reason })
const details = (log: Ledger): ResultInfo => ({
  requestId: log.requestId, callsMade: log.calls.length,
  ...(log.calls.some(c => c.purpose === 'regenerate') ? { possibleDuplicateCharge: true } : {}),
})

function unknown(log: Ledger, call: CallRecord): Result {
  return { ...details(log), kind: 'unknown', draft: log.draft, reference: call.providerId ?? call.transmissionId }
}

/** Validate the actual binding, not a default inferred from prompt or task complexity. */
function builtinCheckModelConfig(config: ModelConfig): ModelFailure | undefined {
  if (!config || !nonempty(config.model) || !['deterministic', 'openai-compatible'].includes(config.provider)) {
    return unavailable('请指定模型')
  }
  if (config.provider === 'openai-compatible') {
    try { endpoint(config, 'chat/completions') } catch { return unavailable('模型服务地址无效') }
  }
  if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) {
    return invalid('模型输出上限无效')
  }
  if (config.reasoningEffort !== undefined && !nonempty(config.reasoningEffort)) return invalid('推理强度无效')
  const choices = config.supportedEfforts
  if (choices?.length && !choices.includes(config.reasoningEffort ?? '')) {
    return { ...unavailable('请重新选择模型支持的推理强度'), choices }
  }
  if (choices?.length === 0 && config.reasoningEffort && config.allowOmitEffort !== true) {
    return unavailable('该模型不能调整推理强度，请确认是否省略')
  }
}

function validate(request: Request): ModelFailure | undefined {
  if (![request.requestId, request.workId, request.actorId].every(nonempty) ||
      (request.deadline !== undefined && !Number.isSafeInteger(request.deadline))) return invalid('无效的工作引用或期限')
  const problem = checkModelConfig(request.config)
  if (problem) return problem
  if ('input' in request) {
    if (!request.input.length || !request.input.every(nonempty) || (request.dimensions !== undefined &&
      (!Number.isSafeInteger(request.dimensions) || request.dimensions < 1 || request.dimensions > 65_536))) {
      return invalid('无效的向量输入')
    }
    return
  }
  if (request.maxContinuations !== undefined &&
    (!Number.isSafeInteger(request.maxContinuations) || request.maxContinuations < 0)) return invalid('无效的续写次数')
  if (request.tools?.length && request.config.acceptsTools === false) return unavailable('指定模型不支持工具调用')
  if (request.messages.some(m => m.images?.length) && request.config.acceptsImages !== true) {
    return unavailable('需要可查看原图的模型或获准的识别文本')
  }
  try { checkHistory(request.messages) } catch { return invalid('模型消息或工具回执配对不完整') }
  if (request.regeneration && ![request.regeneration.scope, request.regeneration.inputVersion].every(nonempty)) {
    return invalid('重做必须绑定操作范围和输入版本')
  }
}

function identity(r: Request) {
  return fingerprint({
    workId: r.workId, actorId: r.actorId, taskId: r.taskId, config: r.config, purpose: r.purpose,
    ...('input' in r ? { input: r.input, dimensions: r.dimensions } :
      { messages: r.messages, tools: r.tools, regeneration: r.regeneration, outputFormat: r.outputFormat }),
  })
}

function generationKey(r: Request): string | undefined {
  if ('messages' in r && r.regeneration) {
    return fingerprint([r.workId, r.purpose, r.regeneration.scope, r.regeneration.inputVersion])
  }
}

function completeObject(text: string): boolean {
  try {
    const json = JSON.parse(text)
    return !!json && typeof json === 'object'
  } catch { return false }
}

function continuationTail(text: string): string {
  return text.slice(-4096).replace(/^[\uDC00-\uDFFF]/, '')
}

export const continuationLimits = {
  count: '已达本次续写上限',
  capacity: '续写上下文容量不足',
  repair: '重新生成工具参数的上下文容量不足',
} as const

function continuation(log: Ledger, request: ModelRequest): readonly ModelMessage[] | undefined {
  if (!log.draft && !log.repaired) return request.messages
  const messages = [...request.messages]
  const tail = continuationTail(log.draft)
  if (log.draft) {
    messages.push({ role: 'assistant', content: tail })
    messages.push({ role: 'user', content: '请从以上断点继续原要求。只补充未完成的后文，不要重写已有内容。' })
  }
  if (log.repaired) messages.push({
    role: 'user', content: '上一轮工具参数不完整，本地校验失败且未执行。请重新提供一组完整、简短的调用。',
  })
  if (!request.fitsContinuation) return messages
  try {
    if (request.fitsContinuation(messages) === true) return messages
    // Only the repeated tail of a plain-text draft can shrink. Never change the
    // original context, the accumulated result, tool arguments or repair turns.
    if (log.repaired || !tail) return
    const chars = Array.from(tail)
    let low = 1, high = chars.length - 1, best = ''
    const excerpt = messages[request.messages.length]
    while (low <= high) {
      const size = Math.floor((low + high) / 2)
      excerpt.content = chars.slice(-size).join('')
      if (request.fitsContinuation(messages) === true) {
        best = excerpt.content
        low = size + 1
      } else high = size - 1
    }
    if (!best.trim()) return
    excerpt.content = best
    return messages
  } catch { return }
}

/** Compare trimmed copies only. Keep the original formatting of new content. */
function stopOnModelConflict(log: Ledger, call: CallRecord, ...reported: (string | undefined)[]): boolean {
  if (log.modelConflict) return true
  const names: (string | undefined)[] = []
  for (const prior of log.calls) {
    if (prior === call) break
    if (prior.status === 'ok' && prior.finishReason === 'length') names.push(prior.providerModel)
  }
  let expected: string | undefined
  for (const received of [...names, call.providerModel, ...reported]) {
    if (typeof received !== 'string' || !received.trim()) continue
    expected ??= received
    if (received === expected) continue
    log.modelConflict = { transmissionId: call.transmissionId, expected, received }
    log.draft = log.draft.slice(0, call.priorChars ?? log.draft.length)
    if (call.status === 'sent' || call.status === 'unknown' || mayHaveProviderEffectsForCall(call)) {
      call.status = 'unknown'
      log.result = unknown(log, call)
    } else {
      call.status = 'invalid'
      log.result = { ...details(log), ...invalid('模型服务返回的模型名称不一致，已停止续写'), draft: log.draft }
    }
    return true
  }
  return false
}

function mayHaveProviderEffectsForCall(call: CallRecord) {
  return call.finishReason === 'tool_calls'
}

function builtinJoinContinuation(text: string, next: string) {
  if (!text) return next
  if (text.endsWith(next)) return text
  const body = next.trimStart()
  const whole = text.trim()
  if (whole && body.trimEnd() === whole) return text
  if (next.startsWith(text)) return next
  const tail = continuationTail(text).trim()
  let skip = 0
  if (whole.length > tail.length && body.startsWith(whole)) {
    skip = next.length - body.length + whole.length
  } else {
    for (let i = Math.max(0, tail.length - body.length); i <= tail.length - 4; ++i) {
      if (i && !/[\s\p{P}]/u.test(tail.charAt(i - 1))) continue
      const overlap = tail.slice(i)
      if (!body.startsWith(overlap) || Array.from(overlap).length < 4) continue
      skip = next.length - body.length + overlap.length
      if (!next.slice(skip).trim()) return text
      break
    }
  }
  const seam = Math.min(text.length, next.length, 4096)
  for (let size = seam; size >= 2 && size > skip; --size) {
    if (text.endsWith(next.slice(0, size))) return text + next.slice(size)
  }
  return text + next.slice(skip)
}

function freezeInput(r: Request): Request {
  const config = structuredClone(r.config)
  if (config.allowOmitEffort && config.supportedEfforts?.length === 0) delete config.reasoningEffort
  return 'input' in r ? { ...r, config, input: [...r.input] } : {
    ...r, config, messages: structuredClone(r.messages), tools: structuredClone(r.tools),
    regeneration: structuredClone(r.regeneration),
  }
}

/** Registration, budget claim and the durable transmission id share a single local transaction.
 * Only the host resolves credentials. The journal contains no headers, prompts or raw service errors. */
class BuiltinModelManager {
  readonly #store: Store
  readonly #options: ModelOptions
  readonly #now: () => number

  constructor(store: Store, options: ModelOptions = {}) {
    this.#store = store
    this.#options = options
    this.#now = options.now ?? Date.now
    const timeout = options.timeoutMs ?? defaultTimeout
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
      throw new RangeError('Invalid model timeout')
    }
  }

  /** Host-only audit view. Unknown usage stays absent, including after restarts. */
  attempts(requestId: string): CallRecord[] {
    return this.#store.get<Ledger>(requests, requestId)?.calls ?? []
  }

  /** Called by a trusted retention/deletion handler. Keep the deduplication tombstone
   * and accounting evidence so an old wake-up cannot issue the operation again. */
  discard(requestId: string): boolean {
    return this.#store.transaction(() => {
      const log = this.#store.get<Ledger>(requests, requestId)
      if (!log || log.discarded) return false
      log.draft = ''
      delete log.result
      log.discarded = true
      this.#store.set(requests, requestId, log)
      return true
    })
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    if ('input' in request) return { requestId: request.requestId, callsMade: 0, ...invalid('推理和编码输入不能混用') }
    return await this.#run(request) as ModelResponse
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    return await this.#run(request) as EmbeddingResponse
  }

  #allowed(r: Request): boolean {
    try {
      if ('input' in r) return this.#options.authorizeEmbedding
        ? this.#options.authorizeEmbedding(r) === true : r.config.provider === 'deterministic'
      return this.#options.authorize ? this.#options.authorize(r) === true : r.config.provider === 'deterministic'
    } catch { return false }
  }

  #record(requestId: string) {
    const current = this.#store.get<Ledger>(requests, requestId)
    if (!current) throw new Error('Missing model ledger')
    return current
  }

  async #run(input: Request): Promise<Result> {
    const empty = { requestId: input.requestId, callsMade: 0 }
    if (this.#store.inTransaction === true) return { ...empty, ...unavailable('事务内不能调用模型服务') }
    const problem = validate(input)
    if (problem) return { ...empty, ...problem }
    const r = freezeInput(input)
    if (!this.#allowed(r)) return { ...empty, ...unavailable('本次模型或材料未获授权') }
    const digest = identity(r)
    const { config } = r
    const key = generationKey(r)
    const scope = fingerprint([config.provider, config.baseURL, config.credentialRef, config.rateScope])
    const timeout = this.#options.timeoutMs ?? defaultTimeout
    const start = this.#now()
    const deadline = r.deadline ?? start + timeout
    const first = this.#store.transaction(() => {
      const requestId = key ? this.#store.get<string>(generationKeys, key) ?? r.requestId : r.requestId
      const prior = this.#store.get<Ledger>(requests, requestId)
      if (prior) return prior
      if (requestId !== r.requestId) throw new Error('Missing original model operation')
      const row: Ledger = { requestId, digest, deadline, calls: [], next: 'initial', draft: '' }
      this.#store.set(requests, requestId, row)
      if (key) this.#store.set(generationKeys, key, requestId)
      return row
    })
    if (first.digest !== digest) return { ...empty, ...invalid('同一模型请求编号的输入或配置已改变') }
    const { requestId } = first
    r.requestId = requestId
    const until = Math.min(first.deadline, deadline)
    // Approval is live only in this invocation. A concurrent wake or a restart sees
    // the durable unknown result until the new transmission is actually admitted.
    let replacement: string | undefined

    while (true) {
      const log = this.#record(requestId)
      const info = details(log)
      if (log.discarded || !this.#allowed(r)) return { ...info, ...unavailable('模型结果或授权已失效') }
      if (r.signal?.aborted) return { ...info, ...stopped(), draft: log.draft }
      if (log.result && (!replacement || !this.#canRegenerate(r, log, replacement))) return log.result
      const last = log.calls.at(-1)
      if (last?.status === 'sent') return unknown(log, last)
      if (log.next === 'regenerate' && last) return unknown(log, last) // old pending approvals expire
      if (this.#now() >= until) return { ...info, ...stopped(), draft: log.draft }
      const retryAt = Math.max(last?.retryAt ?? 0, this.#store.get<number>(cooldowns, scope) ?? 0)
      const wait = retryAt - this.#now()
      if (wait > 0) {
        if (replacement && log.result) return log.result
        if (retryAt >= until || wait > 2_147_483_647 || this.#options.deferRetry) {
          return { ...info, ...unavailable('模型暂时拒收，等待重试'), retryAt, draft: log.draft }
        }
        const signal = r.signal ?? new AbortController().signal
        try {
          if (this.#options.sleep) await this.#options.sleep(wait, signal)
          else await delay(wait, undefined, { signal })
        } catch {
          return { ...info, ...stopped(), draft: log.draft }
        }
        if (this.#now() < retryAt) return { ...info, ...unavailable('尚未到重试时间'), retryAt }
        continue
      }
      const pendingDeltas: string[] = []
      const messages = 'messages' in r ? continuation(log, r) : []
      if (!messages) {
        const reason = log.repaired ? continuationLimits.repair : continuationLimits.capacity
        return { ...info, ...unavailable(reason), draft: log.draft }
      }
      const actual = 'messages' in r ? {
        ...r, messages,
        onDelta: r.onDelta && ((text: string) => {
          if (r.signal?.aborted || this.#record(requestId).discarded || !this.#allowed(r)) return
          if (log.draft) pendingDeltas.push(text)
          else r.onDelta?.(text)
        }),
      } : r
      if (!this.#allowed(actual)) return { ...info, ...unavailable('本次模型输入未获授权') }
      let transmission: Transmission
      try {
        transmission = config.provider === 'deterministic'
          ? prepareFixture(actual, this.#options)
          : prepareHTTP(actual, 'messages' in actual ? actual.messages : [], this.#options, this.#now)
      } catch {
        return { ...info, ...unavailable('请核对模型端点、凭据或工具定义') }
      }
      const call: CallRecord = {
        transmissionId: randomUUID(), model: config.model, effort: config.reasoningEffort,
        revision: config.revision, started: this.#now(), purpose: replacement ? 'regenerate' : log.next,
        priorChars: log.draft.length, status: 'sent',
      }
      const admission = this.#store.transaction(() => {
        const current = this.#record(requestId)
        if (current.discarded || (current.result && !replacement) || current.calls.length !== log.calls.length ||
            (this.#store.get<number>(cooldowns, scope) ?? 0) > this.#now()) return 'changed'
        if (replacement && !this.#canRegenerate(r, current, replacement)) return 'changed'
        if (r.signal?.aborted || this.#now() >= until || !this.#allowed(actual)) return 'denied'
        if (r.beforeAttempt && r.beforeAttempt(call.transmissionId, call.purpose) !== true) return 'denied'
        if (replacement) {
          this.#store.set(regenerations, key!, { requestId, original: replacement })
          delete current.result
        }
        current.calls.push(call)
        this.#store.set(requests, requestId, current)
        return 'ok'
      })
      if (admission === 'changed') continue
      if (admission === 'denied') return log.result ?? { ...info, ...unavailable('授权或运行次数不足'), draft: log.draft }
      replacement = undefined
      const response = new Completion()
      const expiry = AbortSignal.timeout(Math.max(1, Math.min(timeout, until - this.#now())))
      const signal = r.signal ? AbortSignal.any([expiry, r.signal]) : expiry
      let outcome: Outcome
      let observation: ReturnType<typeof observeModel>
      try {
        signal.throwIfAborted()
        if ('messages' in actual) observation = observeModel(actual, call)
        outcome = await withSubmission(observation?.submit, () =>
          transmission.send(response, signal, call.transmissionId))
      } catch {
        // A network exception is not a refusal. Never expose provider exception text or credentials.
        outcome = { status: 'unknown', reason: '模型响应中断，无法核实是否受理' }
      }
      let receiptModel: string | undefined
      if (outcome.status === 'unknown' && 'messages' in r && response.id && this.#options.lookup &&
          !signal.aborted && this.#allowed(r)) {
        const original = { ...call, providerId: response.id, status: 'unknown' as const }
        const receipt = await this.#lookup(r, original, signal)
        if (receipt) {
          response.usage = receipt.usage ?? response.usage
          receiptModel = receipt.providerModel
          if (nonempty(receipt.answer) && !response.pieces.size) {
            response.text = receipt.answer
            response.finish = 'stop'
            outcome = { status: 'ok' }
          }
        }
      }
      let status = outcome.status
      try {
        status = this.#store.transaction(() =>
          this.#finish(r, response, outcome, call.transmissionId, scope, receiptModel)) ?? status
      } finally {
        observation?.finish({
          status, reply: response.text || undefined, finishReason: response.finish,
          proposals: outcome.status === 'ok' ? outcome.calls : undefined, usage: response.usage,
        })
      }
      if ('messages' in r && pendingDeltas.length) {
        for (const text of pendingDeltas) {
          const saved = this.#record(requestId)
          if (saved.modelConflict || saved.discarded || r.signal?.aborted || !this.#allowed(r)) break
          r.onDelta?.(text)
        }
      }
      if (outcome.status === 'unknown' && (outcome.beforeHeaders || outcome.interruptedProposal) && !signal.aborted &&
          'messages' in r && r.regeneration && this.#options.allowRegeneration) {
        const current = this.#record(requestId)
        if (this.#canRegenerate(r, current, call.transmissionId)) {
          try {
            const consent = await this.#options.allowRegeneration(freezeInput(r) as ModelRequest,
              current.calls[0], signal)
            const proposal = typeof consent === 'object' && consent ? consent.proposalOnly : undefined
            const approved = !r.tools?.length ? consent === true
              : outcome.interruptedProposal
                ? Array.isArray(proposal) && proposal.length === r.tools.length &&
                  r.tools.every((tool, index) => proposal[index] === tool.ref)
                : r.tools.length === 1 && proposal === r.tools[0].ref
            if (approved && !signal.aborted) replacement = call.transmissionId
          } catch { /* Missing evidence leaves the original outcome unknown. */ }
        }
      }
    }
  }

  #finish(r: Request, response: Completion, outcome: Outcome, transmissionId: string, scope: string, receiptModel?: string) {
    const log = this.#record(r.requestId)
    const call = log.calls.at(-1)!
    if (call.transmissionId !== transmissionId || call.status !== 'sent' || log.result) return
    if (outcome.status === 'invalid' && (response.pieces.size > 0 || response.finish === 'tool_calls') &&
        mayHaveProviderEffects(this.#store, r.requestId)) {
      outcome = { status: 'unknown', reason: outcome.reason }
    }
    call.status = outcome.status
    call.finishReason = response.finish
    call.providerId ??= response.id
    if (!nonempty(call.providerModel)) call.providerModel = nonempty(response.model) ? response.model : receiptModel
    call.usage ??= response.usage
    if (log.discarded) {
      this.#store.set(requests, log.requestId, log)
      return call.status
    }
    const info = details(log)
    if ('messages' in r && (outcome.status === 'ok' || outcome.status === 'unknown' || outcome.status === 'invalid') &&
        stopOnModelConflict(log, call, response.model, receiptModel)) {
      this.#store.set(requests, log.requestId, log)
      return call.status
    }
    if (outcome.status === 'rejected') {
      const jitter = this.#options.jitterMs?.() ?? Math.floor(Math.random() * 200)
      const at = this.#now() + Math.max(2000, outcome.retryMs) + Math.max(0, Math.min(500, Math.floor(jitter)))
      call.retryAt = Math.min(Number.MAX_SAFE_INTEGER, Math.max(at, this.#store.get<number>(cooldowns, scope) ?? 0))
      this.#store.set(cooldowns, scope, call.retryAt)
      if (r.retryRejected === false || log.calls.some(c => c.purpose === 'retry' || c.purpose === 'regenerate')) {
        log.result = { ...info, ...unavailable('模型拒收，本次自动重试已停止'), draft: log.draft }
      } else log.next = 'retry'
    } else if (outcome.status === 'unknown') {
      // The old continuation draft alone says nothing about this response.
      if (!response.finish && response.text.trim() && !response.pieces.size) call.issue = 'incomplete-output'
      log.draft = joinContinuation(log.draft, response.text)
      if (outcome.beforeHeaders === 'disconnected') call.issue = 'disconnected'
      if (outcome.interruptedProposal) call.issue = 'proposal-interrupted'
      log.result = unknown(log, call)
    } else if (outcome.status === 'unavailable') {
      if (outcome.issue) call.issue = outcome.issue
      log.result = { ...info, ...unavailable(outcome.reason), draft: log.draft }
    } else if (outcome.status === 'invalid') {
      if ('messages' in r && r.tools?.length && response.finish === 'length' && response.pieces.size && !log.repaired) {
        log.repaired = true
        log.next = 'repair'
      } else log.result = { ...info, ...invalid(outcome.reason), draft: log.draft }
    } else if (outcome.status === 'ok') {
      const before = log.draft
      log.draft = joinContinuation(before, response.text)
      if (outcome.vectors) {
        log.result = { ...info, kind: 'vectors', vectors: outcome.vectors }
      } else if (outcome.calls) {
        log.result = { ...info, kind: 'tools', calls: outcome.calls, draft: log.draft }
      } else if ('messages' in r && r.outputFormat === 'json' &&
          (response.finish !== 'stop' || !completeObject(response.text))) {
        log.result = { ...info, ...invalid('结构化输出不完整，请缩小范围后整项重做'), draft: log.draft }
      } else if (!response.text.trim() || log.draft === before) {
        if (before && call.purpose === 'continue') call.issue = 'no-continuation'
        log.result = { ...info, ...invalid('未取得新的有效内容'), draft: log.draft }
      } else if (response.finish === 'length' && 'messages' in r) {
        if (log.calls.filter(c => c.purpose === 'continue').length >= (r.maxContinuations ?? 16)) {
          log.result = { ...info, ...unavailable(continuationLimits.count), draft: log.draft }
        } else log.next = 'continue'
      } else log.result = { ...info, kind: 'answer', text: log.draft }
    }
    if (log.result?.kind === 'answer') log.draft = ''
    this.#store.set(requests, log.requestId, log)
    return call.status
  }

  #canRegenerate(r: Request, log: Ledger, transmissionId: string) {
    const [first] = log.calls
    const isolated = first?.issue === 'proposal-interrupted' && !!this.#options.interruptedProposal
    return 'messages' in r && !!r.regeneration && (r.outputFormat !== 'json' || isolated) && !this.#options.lookup &&
      !log.discarded && !log.modelConflict && !log.draft && !r.signal?.aborted && this.#now() < log.deadline &&
      log.result?.kind === 'unknown' && log.calls.length === 1 && first.purpose === 'initial' &&
      first.transmissionId === transmissionId && first.status === 'unknown' && !first.finishReason &&
      !first.providerId && !first.providerModel && !first.usage &&
      !r.messages.some(m => m.images?.length) &&
      (isolated || !r.messages.some(m => m.calls?.length || m.role === 'tool' || m.callId)) &&
      !mayHaveProviderEffects(this.#store, r.requestId) && !this.#store.get(regenerations, generationKey(r)!) &&
      this.#allowed(r)
  }

  async #lookup(request: ModelRequest, call: CallRecord, signal: AbortSignal): Promise<ModelReceipt | undefined> {
    try {
      const receipt = await this.#options.lookup?.(request, structuredClone(call), signal)
      if (receipt && !signal.aborted && receipt.transmissionId === call.transmissionId &&
          nonempty(receipt.providerId) && (!call.providerId || receipt.providerId === call.providerId) &&
          (!receipt.usage || Object.values(receipt.usage).every(v => Number.isSafeInteger(v) && v >= 0))) {
        return receipt
      }
    } catch { /* A failed read supplies no evidence of non-execution. */ }
  }

  /** Match late results and missing usage without reissuing any generation.
   * Repeating the same read is safe. A later bill never replaces a selected answer. */
  async reconcile(request: ModelRequest, transmissionId: string): Promise<ModelResponse> {
    const empty = { requestId: request.requestId, callsMade: 0 }
    const problem = validate(request)
    if (problem) return { ...empty, ...problem }
    const r = freezeInput(request) as ModelRequest
    if (!this.#allowed(r)) return { ...empty, ...unavailable('无权查询模型回执') }
    const key = generationKey(r)
    r.requestId = key ? this.#store.get<string>(generationKeys, key) ?? r.requestId : r.requestId
    const log = this.#store.get<Ledger>(requests, r.requestId)
    const call = log?.calls.find(c => c.transmissionId === transmissionId)
    if (!log || !call || identity(r) !== log.digest) return { ...empty, ...invalid('待核对的模型请求不匹配') }
    if (log.discarded) return { ...details(log), ...unavailable('模型结果已失效') }
    const timer = AbortSignal.timeout(this.#options.timeoutMs ?? defaultTimeout)
    const signal = r.signal ? AbortSignal.any([timer, r.signal]) : timer
    if (signal.aborted) return { ...details(log), ...stopped() }
    const receipt = await this.#lookup(r, call, signal)
    if (!this.#allowed(r)) return { ...empty, ...unavailable('无权使用此模型回执') }
    return this.#store.transaction(() => {
      const current = this.#record(r.requestId)
      if (current.discarded) return { ...details(current), ...unavailable('模型结果已失效') }
      const attempt = current.calls.find(c => c.transmissionId === transmissionId)!
      if (receipt) {
        attempt.usage ??= receipt.usage
        attempt.providerId ??= receipt.providerId
        if (!nonempty(attempt.providerModel)) attempt.providerModel = receipt.providerModel
        if (attempt === current.calls.at(-1) && (!current.result || current.result.kind === 'unknown') &&
            ['sent', 'unknown'].includes(attempt.status)) {
          stopOnModelConflict(current, attempt, receipt.providerModel)
        }
        if (!current.modelConflict && nonempty(receipt.answer) && ['sent', 'unknown'].includes(attempt.status) &&
            (r.outputFormat !== 'json' || completeObject(receipt.answer))) {
          attempt.status = 'ok'
          attempt.finishReason = 'stop'
          if (attempt === current.calls.at(-1) && (!current.result || current.result.kind === 'unknown')) {
            const base = current.draft.slice(0, attempt.priorChars ?? 0)
            current.result = { ...details(current), kind: 'answer', text: joinContinuation(base, receipt.answer) }
            current.draft = ''
          }
        }
        this.#store.set(requests, current.requestId, current)
      }
      return (current.result ?? unknown(current, attempt)) as ModelResponse
    })
  }
}

export type ModelManager = BuiltinModelManager
export const ModelManager = harnessClass('ModelManager', BuiltinModelManager, import.meta.url)
export const checkModelConfig = harnessFunction('checkModelConfig', builtinCheckModelConfig, import.meta.url)
export const joinContinuation = harnessFunction('joinContinuation', builtinJoinContinuation, import.meta.url)

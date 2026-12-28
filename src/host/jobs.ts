import type { Store } from '../kernel/store/index.ts'
import { SlotPool, WorkEngine, type WorkRecord } from '../kernel/work/index.ts'
import { ApprovalWait } from '../harness/runtime/approval-wait.ts'
import { digest } from './config.ts'
import { UserError } from './http.ts'

export interface GenerationRequest {
  actorId: string
  requestId: string
  scopeId: string
  prompt: string
  taskId?: string
  privateOnly?: boolean
  isolated?: boolean
}

export interface GenerationOptions {
  authorize?: (request: Readonly<GenerationRequest>) => boolean
  now?: () => number
  /** Absolute job budget, including interruption. The individual model timeout is separate. */
  durationMs?: number
}

interface Reply { digest: string; text: string }
interface Link { workRef: string; binding: string; activeUntil?: number }
interface Pending { binding: string; promise: Promise<string> }
type Invoke = (deadline: AbortSignal) => Promise<string>
const jobs = 'app.generationJobs'
const replies = 'app.replies'
const plan = 'app.generate.v1'
const answer = 'answer'

/** This is also the AgentLoop request id and the key in app.replies. */
export function generationId(r: GenerationRequest) {
  return digest(JSON.stringify([r.actorId, r.scopeId, r.requestId]))
}

function conflict(): never {
  throw new UserError('原请求与本次内容不一致')
}

/**
 * A short admission persists a continuation and releases its slot. The long
 * runtime owns generation and app.replies. Only an immutable reply reference
 * and its digest cross back into the kernel, never prompt or response text.
 */
export class GenerationJobs {
  readonly #db: Store
  readonly #engine: WorkEngine
  readonly #pending = new Map<string, Pending>()
  readonly #allow: NonNullable<GenerationOptions['authorize']>
  readonly #duration: number
  readonly #explicitDuration: boolean

  constructor(store: Store, options: GenerationOptions = {}) {
    this.#db = store
    this.#engine = new WorkEngine(store, {
      now: options.now, slots: new SlotPool(store, { name: 'host.generation' }),
    })
    this.#allow = options.authorize ?? (() => true)
    this.#duration = options.durationMs ?? 1_800_000
    this.#explicitDuration = options.durationMs !== undefined
    if (!Number.isSafeInteger(this.#duration) || this.#duration < 1 || this.#duration > 2_147_483_647) {
      throw new RangeError('Invalid job duration')
    }
  }

  #check(request: GenerationRequest) {
    if (this.#allow(request) !== true) throw new UserError('当前设备没有这个智能体的执行权限')
  }

  async execute(request: GenerationRequest, invoke: Invoke, approvalWait?: ApprovalWait): Promise<string> {
    if (this.#db.inTransaction) throw new UserError('请在保存请求后再执行生成任务')
    const req = Object.freeze({ ...request })
    if ([req.scopeId, req.actorId, req.requestId].some(v => typeof v !== 'string' || !v.trim())
      || typeof req.prompt !== 'string') throw new UserError('生成请求缺少必要信息')
    this.#check(req)
    const key = generationId(req)
    const exact = digest(JSON.stringify([req.prompt, req.taskId]))
    const binding = digest(JSON.stringify([exact, !!req.isolated, !!req.privateOnly]))
    const pending = this.#pending.get(key)
    if (pending) {
      if (binding !== pending.binding) conflict()
      const text = await pending.promise
      this.#check(req)
      return text
    }
    const promise = this.#execute(req, key, exact, binding, invoke, this.#explicitDuration ? undefined : approvalWait)
    this.#pending.set(key, { binding, promise })
    try {
      return await promise
    } finally {
      this.#pending.delete(key)
    }
  }

  #reply(key: string, exact: string) {
    const reply = this.#db.get<Reply>(replies, key)
    if (reply && (reply.digest !== exact || typeof reply.text !== 'string')) conflict()
    return reply
  }

  #prepare(key: string, binding: string, actorId: string, wait?: ApprovalWait): WorkRecord {
    const existing = this.#db.get<Link>(jobs, key)
    if (existing) {
      if (existing.binding !== binding) conflict()
      const job = this.#engine.get(existing.workRef)
      if (job.domain !== 'host.generation' || job.requestId !== key || job.source !== actorId) conflict()
      return this.#engine.recover(job.workRef)
    }
    // The work ledger has an immutable outer deadline. Persist the earlier
    // active deadline too, earning time only for intervals actually waited.
    const activeUntil = this.#engine.now() + this.#duration
    const accepted = this.#engine.accept({
      domain: 'host.generation', source: actorId, requestId: key,
      input: { runtimeId: key, binding }, deadline: activeUntil + (wait ? ApprovalWait.limitMs : 0),
    })
    this.#db.set(jobs, key, { workRef: accepted.workRef, binding, ...(wait && { activeUntil }) })
    const call = this.#engine.claim(accepted.workRef, plan)
    return this.#engine.suspend(call, [{
      id: answer, kind: 'generation', operationId: key, responder: plan, child: { runtimeId: key, binding },
    }])
  }

  #expire(workRef: string, activeUntil?: number) {
    const job = this.#engine.recover(workRef)
    if (job.status === 'waiting' && activeUntil !== undefined && this.#engine.now() >= activeUntil) {
      return this.#engine.cancel(workRef, 'ACTIVE_BUDGET_EXPIRED')
    }
    return job
  }

  #finish(workRef: string, key: string, exact: string, expectedText: string) {
    const result = { replyRef: key, textDigest: digest(expectedText) }
    const completed = this.#db.transaction(() => {
      const reply = this.#reply(key, exact)
      if (!reply) throw new UserError('没有找到已保存的答复，请核对原请求')
      if (reply.text !== expectedText) conflict()
      let job = this.#expire(workRef, this.#db.get<Link>(jobs, key)?.activeUntil)
      if (job.waiting) {
        this.#engine.receipt(workRef, job.waitRev, answer, result, { operationId: key, responder: plan })
        job = this.#engine.get(workRef)
      }
      if (job.status === 'ready') {
        job = this.#engine.complete(this.#engine.claim(workRef, plan), result)
      }
      if (job.status !== 'completed') return false
      const prior = job.result as typeof result
      if (prior?.replyRef !== key || prior.textDigest !== result.textDigest) conflict()
      return true
    })
    // A late receipt was committed above. Do not throw inside that transaction.
    if (!completed) throw new UserError('原任务已停止或到期，请单独核对已返回的结果')
    return expectedText
  }

  async #execute(req: GenerationRequest, key: string, exact: string, binding: string, invoke: Invoke, wait?: ApprovalWait) {
    const { job, reply } = this.#db.transaction(() => {
      const reply = this.#reply(key, exact)
      const job = this.#prepare(key, binding, req.actorId, wait)
      return { job, reply }
    })
    if (reply) {
      this.#check(req)
      return this.#finish(job.workRef, key, exact, reply.text)
    }

    // The dispatch mark commits separately, before invoking any model. Neither
    // shutdown nor a missing reply is proof that a dispatched model did no work.
    this.#check(req)
    const child = this.#engine.takeChild(job.workRef, job.waitRev, answer)
    if (!child || child.operationId !== key) {
      throw new UserError('原请求已受理，尚未核实结果，请检查工作记录后再发起新请求')
    }
    const link = this.#db.get<Link>(jobs, key)!
    const deadline = child.deadline ?? 0
    const remaining = (link.activeUntil ?? deadline) - this.#engine.now()
    if (remaining <= 0) {
      this.#expire(job.workRef, link.activeUntil)
      throw new UserError('生成任务已到期')
    }
    const controller = new AbortController()
    const timeout = Promise.withResolvers<never>()
    const expire = () => {
      timeout.reject(new UserError('生成任务已到期，请核对原请求'))
      controller.abort()
    }
    let stopTimer: () => void
    if (wait && link.activeUntil !== undefined) {
      stopTimer = wait.watch(job.createdAt, link.activeUntil, deadline, expire, activeUntil => {
        if (activeUntil > link.activeUntil!) {
          this.#db.set(jobs, key, { ...link, activeUntil })
          link.activeUntil = activeUntil
        }
      })
    } else {
      const timer = setTimeout(expire, Math.min(remaining, this.#duration))
      stopTimer = () => clearTimeout(timer)
    }
    try {
      const text = await Promise.race([invoke(controller.signal), timeout.promise])
      this.#check(req)
      return this.#finish(job.workRef, key, exact, text)
    } finally {
      stopTimer()
      if (controller.signal.aborted) this.#expire(job.workRef, link.activeUntil)
    }
  }
}

import { randomUUID } from 'node:crypto'
import { hash, id, requireWork, snapshot, WorkError } from './base.ts'
import type { CallTicket, Condition, Waiting, WorkEngine, WorkRecord } from './engine.ts'

export type Medium = 'Memory' | 'Persistent'
export interface PipelineStep {
  id: string
  version?: string
  inputType?: string
  outputType?: string
  checkpoint?: Medium
  optional?: boolean
  /** Mark permission checks, redaction and validation steps explicitly. */
  security?: boolean
  effects?: boolean
  suspendable?: boolean
  /** Stable versions of material, authorization, or any other dynamic dependencies. */
  dependencies?: () => unknown
  /** A false return invalidates this step and its downstream checkpoints. */
  reusable?: (output: unknown) => boolean
  validateInput?: (input: unknown) => boolean
  validateOutput?: (output: unknown) => boolean
  run?: (input: unknown, context: StepContext) => unknown | Promise<unknown>
}

export interface EffectPosition {
  domain: string
  workRef: string
  step: string
  action: string
  operationId: string
  inputDigest: string
}
export interface EffectPort {
  /**
   * Hand off to the host effect ledger, which owns release, actual attempts and
   * receipts. Resolve only on verified success. This method is entered once per position. On uncertain
   * outcome, recovery always uses lookup, never this method.
   */
  invoke: (slot: EffectPosition, input: unknown, signal: AbortSignal) => Promise<unknown>
  lookup: (slot: EffectPosition) => Promise<{ resolved: false } | { resolved: true; result: unknown }>
}
export interface PipelineProfile {
  planRev: string
  steps: readonly PipelineStep[]
  required?: readonly string[]
  suspendable?: boolean
  effects?: EffectPort
}
export type PipelineOutcome =
  | { status: 'completed'; workRef: string; result: unknown }
  | { status: 'suspended'; workRef: string; waitRev: number }
  | { status: 'failed'; workRef: string; reason: string }

export interface StepContext {
  readonly workRef: string
  readonly callId: string
  readonly planRev: string
  readonly signal: AbortSignal
  readonly expiresAt: number
  readonly resume?: { state: unknown; answers: Waiting['answers'] }
  readonly checkpoint?: unknown
  save: (state: unknown, medium?: Medium) => void
  suspend: (conditions: Condition[], state: unknown) => unknown
  effect: (action: string, input: unknown) => Promise<unknown>
}

type Step = Readonly<PipelineStep & { version: string; inputType: string; outputType: string }>
interface Point {
  step: string
  version: string
  inputDigest: string
  planRev: string
  value: unknown
  memoryId?: string
}
interface Cursor { input: unknown; prefix: string; state: unknown }
interface Slot extends EffectPosition { prefix: string; confirmed: boolean }
const CHECKPOINTS = 'kernel.work.checkpoints'
const TRAILS = 'kernel.work.trails'
const EFFECTS = 'kernel.work.positions'
const memories = new WeakMap<WorkEngine, Map<string, Point>>()

// A plugin returning ordinary JSON cannot accidentally signal a suspension.
class Suspension {
  readonly conditions: Condition[]
  readonly state: unknown
  constructor(conditions: Condition[], state: unknown) {
    this.conditions = snapshot(conditions)
    this.state = snapshot(state)
  }
}

function compile(profile: PipelineProfile): readonly Step[] {
  requireWork(profile.steps.length > 0, 'EMPTY_PIPELINE')
  const ids = new Set<string>()
  let output: string | undefined
  const steps = profile.steps.map(raw => {
    const step = Object.freeze({
      ...raw, version: id(raw.version ?? '1'),
      inputType: id(raw.inputType ?? 'json'), outputType: id(raw.outputType ?? 'json'),
    })
    requireWork(!ids.has(id(step.id)), 'DUPLICATE_STEP')
    ids.add(step.id)
    requireWork(!output || step.inputType === output, 'INCOMPATIBLE_CONTRACT')
    requireWork(!step.checkpoint || ['Memory', 'Persistent'].includes(step.checkpoint), 'INVALID_MEDIUM')
    requireWork(!step.suspendable || profile.suspendable === true, 'SUSPENSION_UNSUPPORTED')
    requireWork(!step.effects || profile.effects, 'EFFECT_PORT_REQUIRED')
    if (!step.run) {
      requireWork(step.optional && !step.security && !step.effects && !step.validateInput
        && !step.validateOutput && step.inputType === step.outputType
        && !profile.required?.includes(step.id), 'MISSING_REQUIRED_STEP')
    }
    output = step.outputType
    return step
  })
  for (const key of profile.required ?? []) requireWork(ids.has(key), 'MISSING_REQUIRED_STEP')
  return Object.freeze(steps)
}

function code(error: unknown) {
  return error instanceof WorkError ? error.code : 'STEP_FAILED'
}

/**
 * The plan is immutable for one physical call. A new plan may reuse a prefix
 * only if all step ids, semantic versions, contracts and dependencies match.
 */
export class Pipeline {
  readonly #engine: WorkEngine
  readonly planRev: string
  readonly #steps: readonly Step[]
  readonly #effects?: EffectPort
  readonly #memory: Map<string, Point>

  constructor(engine: WorkEngine, profile: PipelineProfile) {
    this.#engine = engine
    this.planRev = id(profile.planRev)
    this.#steps = compile(profile)
    this.#effects = profile.effects && Object.freeze({
      invoke: profile.effects.invoke.bind(profile.effects),
      lookup: profile.effects.lookup.bind(profile.effects),
    })
    let memory = memories.get(engine)
    if (!memory) memories.set(engine, memory = new Map())
    this.#memory = memory
  }

  #key(ref: string, step: Step, internal: boolean) {
    return JSON.stringify([ref, step.id, internal])
  }

  #read(ref: string, step: Step, internal = false) {
    const key = this.#key(ref, step, internal)
    const record = this.#engine.store.get<Point>(CHECKPOINTS, key)
    if (!record?.memoryId) return record
    const cached = this.#memory.get(key)
    return cached?.memoryId === record.memoryId ? cached : undefined
  }

  /** Keep the request identity, adopted result, child evidence and operation slots. */
  clearCheckpoints(workRef: string): number {
    const db = this.#engine.store
    requireWork(!db.inTransaction, 'TRANSACTION_ACTIVE')
    const keys = this.#engine.cleanup(workRef, () => {
      const trail = db.get<{ key: string }[]>(TRAILS, workRef) ?? []
      for (const { key } of trail) db.delete(CHECKPOINTS, key)
      db.delete(TRAILS, workRef)
      return trail.map(row => row.key)
    })
    for (const key of keys) this.#memory.delete(key)
    return keys.length
  }

  #write(ticket: CallTicket, step: Step, inputDigest: string, value: unknown,
    medium: Medium, internal = false, waitRev?: number) {
    requireWork(medium === 'Memory' || medium === 'Persistent', 'INVALID_MEDIUM')
    const point: Point = { step: step.id, version: step.version, inputDigest, planRev: this.planRev, value: snapshot(value) }
    const key = this.#key(ticket.workRef, step, internal)
    const staging = this.#key(ticket.workRef, step, true)
    const db = this.#engine.store
    const discarded: string[] = []
    if (medium === 'Memory') point.memoryId = randomUUID()
    this.#engine.commit(ticket, () => {
      // A recomputed upstream result invalidates all previous downstream
      // checkpoints, even if their schema and dependency versions are unchanged.
      const trail = db.get<{ key: string; index: number }[]>(TRAILS, ticket.workRef) ?? []
      const index = this.#steps.indexOf(step)
      const kept = trail.filter(item => {
        if (item.index < index) return true
        if (item.key !== key) {
          db.delete(CHECKPOINTS, item.key)
          discarded.push(item.key)
        }
        return false
      })
      kept.push({ key, index })
      db.set(TRAILS, ticket.workRef, kept)
      // Only an ownership marker survives a memory-only checkpoint. This keeps
      // an old running instance from resurfacing its own stale in-memory value.
      db.set(CHECKPOINTS, key, medium === 'Persistent' ? point : { memoryId: point.memoryId })
      if (waitRev !== undefined) this.#engine.consumeWait(ticket, waitRev)
    })
    for (const stale of discarded) this.#memory.delete(stale)
    if (!internal) this.#memory.delete(staging)
    if (medium === 'Memory') this.#memory.set(key, point)
    else this.#memory.delete(key)
  }

  #prefixes(work: WorkRecord) {
    let previous = hash([work.input, work.inputVersion, work.grantRev])
    return this.#steps.map(step => {
      const dependency = step.dependencies ? step.dependencies() : null
      previous = hash([previous, step.id, step.version, step.inputType, step.outputType,
        Boolean(step.run), Boolean(step.effects), Boolean(step.security), Boolean(step.suspendable), dependency])
      return previous
    })
  }

  #checkPrefix(work: WorkRecord, index: number, expected: string) {
    requireWork(this.#prefixes(work)[index] === expected, 'DEPENDENCIES_CHANGED')
  }

  async #effect(ticket: CallTicket, work: WorkRecord, step: Step, index: number, prefix: string,
    action: string, input: unknown, signal: AbortSignal) {
    requireWork(this.#effects && step.effects, 'UNDECLARED_EFFECT')
    requireWork(this.#engine.store.inTransaction === false, 'TRANSACTION_ACTIVE')
    const data = snapshot(input)
    const inputDigest = hash(data)
    const bucket = EFFECTS + '.' + work.workRef
    const key = JSON.stringify([step.id, id(action)])
    this.#checkPrefix(work, index, prefix)
    const entry = this.#engine.commit(ticket, () => {
      const store = this.#engine.store
      const found = store.get<Slot>(bucket, key)
      if (found) {
        requireWork(found.inputDigest === inputDigest && found.prefix === prefix, 'OPERATION_CHANGED')
        return { slot: found, created: false }
      }
      requireWork(!store.list<Slot>(bucket).some(s => !s.confirmed), 'EFFECT_PENDING_REVIEW')
      const slot: Slot = {
        workRef: work.workRef, domain: work.domain, step: step.id,
        action, inputDigest, prefix, operationId: randomUUID(), confirmed: false,
      }
      store.set(bucket, key, slot)
      return { slot, created: true }
    })
    this.#engine.check(ticket)
    const position = Object.freeze(entry.slot)
    let result: unknown
    if (entry.created) {
      result = await this.#effects.invoke(position, data, signal)
    } else {
      const prior = await this.#effects.lookup(position)
      requireWork(prior.resolved, 'EFFECT_PENDING_REVIEW')
      result = prior.result
    }
    this.#engine.commit(ticket, () => {
      this.#engine.store.set(bucket, key, { ...position, confirmed: true })
    })
    return result
  }

  async #call(ticket: CallTicket, work: WorkRecord, step: Step, index: number, prefix: string,
    input: unknown, resume: StepContext['resume']) {
    const signal = this.#engine.signal(ticket)
    const partial = this.#read(work.workRef, step, true)
    const inputDigest = hash([prefix, input])
    const issued: Promise<unknown>[] = []
    let active = true
    const check = () => {
      requireWork(active, 'STEP_FINISHED')
      this.#engine.check(ticket)
      this.#checkPrefix(work, index, prefix)
    }
    const context: StepContext = {
      workRef: work.workRef, callId: ticket.callId, planRev: this.planRev, expiresAt: ticket.expiresAt, signal,
      resume: structuredClone(resume),
      checkpoint: partial?.inputDigest === inputDigest ? snapshot(partial.value) : undefined,
      save: (state, medium = step.checkpoint ?? 'Persistent') => {
        check()
        this.#write(ticket, step, inputDigest, state, medium, true)
      },
      suspend: (conditions, state) => {
        check()
        requireWork(step.suspendable, 'SUSPENSION_UNSUPPORTED')
        return new Suspension(conditions, state)
      },
      effect: (action, data) => {
        check()
        const promise = this.#effect(ticket, work, step, index, prefix, action, data, signal)
        issued.push(promise)
        // Prevent an unobserved rejection if the plugin exits before awaiting.
        void promise.catch(() => {})
        return promise
      },
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort: () => void = () => {}
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(new WorkError('CALL_STOPPED'))
      signal.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => reject(new WorkError('CALL_EXPIRED')), Math.max(0, ticket.expiresAt - this.#engine.now()))
    })
    try {
      check()
      const output = await Promise.race([step.run!(snapshot(input), Object.freeze(context)), interrupted])
      check()
      active = false
      // Even a plugin that returned early cannot mark an unconfirmed action done.
      if (issued.length) await Promise.race([Promise.all(issued), interrupted])
      this.#engine.check(ticket)
      this.#checkPrefix(work, index, prefix)
      if (step.effects) {
        const known = this.#engine.store.list<Slot>(EFFECTS + '.' + work.workRef)
        requireWork(!known.some(s => s.step === step.id && !s.confirmed), 'EFFECT_PENDING_REVIEW')
      }
      return output
    } finally {
      active = false
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }

  async #run(ticket: CallTicket, work: WorkRecord): Promise<PipelineOutcome> {
    const { workRef } = work
    const prefixes = this.#prefixes(work)
    // Replacing or renaming a step never creates permission to repeat its
    // external actions under a fresh position. Require a verified migration.
    for (const slot of this.#engine.store.list<Slot>(EFFECTS + '.' + workRef)) {
      const index = this.#steps.findIndex(s => s.id === slot.step)
      requireWork(index !== -1 && slot.prefix === prefixes[index], 'OPERATION_CHANGED')
    }
    let input = snapshot(work.input)
    let start = 0
    let resume: StepContext['resume']
    const point = work.waiting?.point
    if (point) {
      start = this.#steps.findIndex(s => s.id === point.step)
      const cursor = point.state as Cursor
      requireWork(start >= 0 && this.#steps[start].suspendable && this.#steps[start].version === point.version
        && prefixes[start] === cursor.prefix && hash([cursor.prefix, cursor.input]) === point.inputDigest,
      'STALE_CONTINUATION')
      for (const step of this.#steps.slice(0, start)) {
        if (!step.reusable) continue
        const prior = this.#read(workRef, step)
        requireWork(prior && step.reusable(snapshot(prior.value)) === true, 'STALE_CONTINUATION')
      }
      input = snapshot(cursor.input)
      resume = { state: snapshot(cursor.state), answers: work.waiting!.answers }
    } else {
      // A durable downstream checkpoint may cover an earlier memory-only stage.
      for (const [i, step] of this.#steps.entries()) {
        const prior = this.#read(workRef, step)
        if (prior && (prior.inputDigest !== prefixes[i] || (step.reusable && step.reusable(snapshot(prior.value)) !== true)
          || (step.validateOutput && step.validateOutput(snapshot(prior.value)) !== true))) break
        if (prior) {
          input = snapshot(prior.value)
          start = i + 1
        } else if (step.reusable) break
      }
    }
    for (let i = start; i < this.#steps.length; i++) {
      const step = this.#steps[i]
      const prefix = prefixes[i]
      if (!step.run) continue
      requireWork(!step.validateInput || step.validateInput(snapshot(input)) === true, 'INVALID_STEP_INPUT')
      const output = await this.#call(ticket, work, step, i, prefix, input, resume)
      if (output instanceof Suspension) {
        const state: Cursor = { input, prefix, state: output.state }
        const w = this.#engine.suspend(ticket, output.conditions, {
          planRev: this.planRev, step: step.id, version: step.version,
          inputDigest: hash([prefix, input]), state,
        })
        return { status: 'suspended', workRef, waitRev: w.waitRev }
      }
      requireWork(!step.validateOutput || step.validateOutput(snapshot(output)) === true, 'INVALID_STEP_OUTPUT')
      // Adoption of a child result and its output are one durable transition.
      this.#write(ticket, step, prefix, output, resume ? 'Persistent' : step.checkpoint ?? 'Persistent',
        false, resume ? work.waitRev : undefined)
      input = snapshot(output)
      resume = undefined
    }
    this.#checkPrefix(work, prefixes.length - 1, prefixes.at(-1)!)
    const finished = this.#engine.complete(ticket, input)
    for (const step of this.#steps) this.#memory.delete(this.#key(workRef, step, false))
    return { status: 'completed', workRef, result: finished.result }
  }

  async run(workRef: string, options: { retry?: boolean } = {}): Promise<PipelineOutcome> {
    let ticket: CallTicket | undefined
    try {
      requireWork(!this.#engine.store.inTransaction, 'TRANSACTION_ACTIVE')
      let before = this.#engine.get(workRef)
      if (before.status === 'running' || (before.deadline && before.deadline <= this.#engine.now())) {
        before = this.#engine.recover(workRef)
      }
      if (before.status === 'completed') return { status: 'completed', workRef, result: before.result }
      if (before.status === 'waiting') return { status: 'suspended', workRef, waitRev: before.waitRev }
      if (before.status === 'failed' && options.retry) this.#engine.retry(workRef, before.revision)
      else if (['failed', 'cancelled', 'expired'].includes(before.status)) {
        return { status: 'failed', workRef, reason: before.reason ?? before.status }
      }
      ticket = this.#engine.claim(workRef, this.planRev)
      return await this.#run(ticket, this.#engine.check(ticket))
    } catch (error) {
      const reason = code(error)
      if (ticket) {
        try {
          this.#engine.fail(ticket, reason)
        } catch (stale) {
          if (stale instanceof WorkError && stale.code === 'CALL_EXPIRED') this.#engine.recover(workRef)
          else if (!(stale instanceof WorkError && ['STALE_CALL', 'WORK_DENIED'].includes(stale.code))) throw stale
        }
      }
      return { status: 'failed', workRef, reason }
    }
  }
}

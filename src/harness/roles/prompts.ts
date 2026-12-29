import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { check, digest, namespace, required } from './common.ts'

export type PromptKind = 'framework' | 'persona' | 'agent' | 'scene' | 'special'
type Fields = Record<string, string | number | boolean>

export interface PromptDraft {
  id: string
  kind: PromptKind
  purpose: string
  text: string
  scopeId?: string
  constraints?: Fields
}

export interface PromptVersion extends PromptDraft {
  revision: number
  copiedFrom?: { id: string; revision: number }
}

export interface PromptInput {
  id: string
  purpose: string
  workId: string
  scopeId?: string
  variables?: Fields
  independentReview?: boolean
}

export interface PromptFragment {
  id: string
  purpose: string
  revision: number
  text: string
  kind: PromptKind
  constraints: Fields
}

export interface PromptSample {
  modelRef: string
  rendererRef: string
  criterion: string
  variables?: Fields
  mockReceipts: string[]
}

export interface PromptTrial {
  id: string
  promptId: string
  revision: number
  basis: string
  sample: PromptSample
  passed: boolean
  output: string
}

interface Requirement {
  source: string
  revision: string
  fields?: Fields
  text?: string
}

export interface Comparison {
  workId: string
  targetId: string
  scopeId?: string
  prompts: Omit<PromptInput, 'workId' | 'scopeId'>[]
  requirements: Requirement[]
}

export interface ReviewSource {
  id: string
  revision: string
  text: string
  fields: Fields
}

export interface PromptDecision {
  fingerprint: string
  status: 'ready' | 'review' | 'conflict'
  reasons: string[]
  choice?: string
}

export interface ComparisonReview {
  complete: boolean
  assessments: {
    id: string
    revision: string
    outcome: 'compatible' | 'conflict' | 'uncertain'
    reason: string
  }[]
}

export type ReadOnlyReviewer = (input: { mode: 'read-only'; tools: []; sources: ReviewSource[] }) =>
  Promise<ComparisonReview> | ComparisonReview

export interface PromptOptions {
  accountId: string
  requiresTrial?: (version: PromptVersion) => boolean
  /** Include renderer, model, validation and permission revisions used by the trial. */
  trialBasis?: (version: PromptVersion) => string
  authorize?: (action: 'edit' | 'read' | 'switch' | 'activate' | 'trial', version: PromptVersion, workId?: string) => boolean
  allowVariable?: (name: string, input: PromptInput) => boolean
  /** Host indicates that the entire request consists of validated form fields. */
  formVerified?: (request: Comparison) => boolean
  /** Revision of live authorization/constraint state. */
  decisionBasis?: (request: Comparison) => string
  allowConfirmation?: (request: Comparison, choice: string) => boolean
}

interface PromptHead {
  latest: number
  active?: number
}

function validate(fields: Fields) {
  check(fields && typeof fields === 'object' && !Array.isArray(fields), 'Invalid prompt fields')
  for (const [key, value] of Object.entries(fields)) {
    required(key, 'field name')
    check(typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value), 'Invalid prompt field')
  }
}

function interpolate(version: PromptVersion, fields: Fields, allowed: (key: string) => boolean) {
  validate(fields)
  const missing = new Set<string>()
  // Single substitution pass. Text supplied for a field cannot introduce new placeholders.
  const text = version.text.replace(/\{\{\s*([\p{L}\p{N}_.-]+)\s*\}\}/gu, (_match, name: string) => {
    if (!Object.hasOwn(fields, name) || !allowed(name)) {
      missing.add(name)
      return ''
    }
    return String(fields[name])
  })
  check(!missing.size, 'Missing prompt variables: ' + [...missing].join(', '))
  return text
}

function knownConflicts(sources: ReviewSource[]) {
  const seen = new Map<string, ReviewSource>()
  const conflicts: string[] = []
  for (const item of sources) {
    for (const [name, value] of Object.entries(item.fields)) {
      const other = seen.get(name)
      if (other && other.fields[name] !== value) {
        conflicts.push(name + ' differs between ' + other.id + '@' + other.revision +
          ' and ' + item.id + '@' + item.revision)
      } else seen.set(name, item)
    }
  }
  return conflicts
}

/** Prompt text never carries execution authority. The host passes only reviewed variables. */
class BuiltinPromptManager {
  readonly #store: Store
  readonly #options: PromptOptions

  constructor(store: Store, options: PromptOptions) {
    this.#store = store
    required(options.accountId, 'account')
    this.#options = { ...options }
  }

  #bucket(kind: string) {
    return namespace(this.#options.accountId, 'prompts', kind)
  }

  #head(id: string): PromptHead {
    return this.#store.get<PromptHead>(this.#bucket('heads'), required(id, 'prompt')) ?? { latest: 0 }
  }

  #authorize(action: Parameters<NonNullable<PromptOptions['authorize']>>[0], version: PromptVersion, workId?: string) {
    if (this.#options.authorize) {
      check(this.#options.authorize(action, structuredClone(version), workId) === true, 'Prompt unavailable')
    }
  }

  get(id: string, revision = this.#head(id).active, workId?: string) {
    const version = this.#store.get<PromptVersion>(this.#bucket('versions'), JSON.stringify([id, revision]))
    check(version, 'Prompt version unavailable')
    this.#authorize('read', version, workId)
    return version
  }

  list(): PromptVersion[] {
    const active: PromptVersion[] = []
    for (const [id, head] of this.#store.entries<PromptHead>(this.#bucket('heads'))) {
      if (!head.active) continue
      const item = this.#store.get<PromptVersion>(this.#bucket('versions'), JSON.stringify([id, head.active]))
      if (item && (!this.#options.authorize || this.#options.authorize('read', structuredClone(item)) === true)) {
        active.push(item)
      }
    }
    return active
  }

  draft(input: PromptDraft, expectedLatest?: number) {
    return this.#save(input, expectedLatest)
  }

  #save(input: PromptDraft, expectedLatest?: number, copiedFrom?: PromptVersion) {
    return this.#store.transaction(() => {
      const { id, purpose, kind, scopeId, text } = input
      const head = this.#head(id)
      check(expectedLatest === undefined || head.latest === expectedLatest, 'Draft has changed')
      check(['framework', 'persona', 'agent', 'scene', 'special'].includes(kind), 'Unknown prompt kind')
      required(purpose, 'prompt purpose')
      required(text, 'prompt text')
      if (scopeId !== undefined) required(scopeId, 'prompt scope')
      if (head.latest) {
        const prior = this.get(id, head.latest)
        check(prior.kind === kind && prior.purpose === purpose && prior.scopeId === scopeId, 'Prompt identity changed')
      }
      const constraints = structuredClone(input.constraints ?? {})
      validate(constraints)
      const version: PromptVersion = {
        id, purpose, kind, text, constraints, revision: head.latest + 1,
        ...(scopeId !== undefined ? { scopeId } : {}),
        ...(copiedFrom ? { copiedFrom: { id: copiedFrom.id, revision: copiedFrom.revision } } : {}),
      }
      this.#authorize('edit', version)
      this.#store.set(this.#bucket('versions'), JSON.stringify([id, version.revision]), version)
      this.#store.set(this.#bucket('heads'), id, { ...head, latest: version.revision })
      return version
    })
  }

  copy(id: string, targetId: string, revision?: number) {
    const original = this.get(id, revision)
    return this.#save({ ...original, id: targetId }, 0, original)
  }

  restore(id: string, revision: number) {
    const original = this.get(id, revision)
    return this.#save(original, this.#head(id).latest, original)
  }

  #trialBasis(version: PromptVersion) {
    return digest([version, this.#options.trialBasis?.(structuredClone(version))])
  }

  /** The runner is a host-provided mock adapter. Production tool handles are never supplied. */
  async trial(id: string, revision: number, sample: PromptSample,
    run: (input: { text: string; sample: PromptSample; tools: [] }) =>
      { output: string; passed: boolean } | Promise<{ output: string; passed: boolean }>) {
    const version = this.get(id, revision)
    this.#authorize('trial', version)
    required(sample.modelRef, 'sample model')
    required(sample.rendererRef, 'sample renderer')
    required(sample.criterion, 'sample criterion')
    check(Array.isArray(sample.mockReceipts) && sample.mockReceipts.every(x => typeof x === 'string'), 'Invalid mock receipts')
    const trial: PromptTrial = {
      id: randomUUID(), promptId: id, revision, basis: this.#trialBasis(version),
      sample: structuredClone(sample), passed: false, output: '',
    }
    try {
      const text = interpolate(version, trial.sample.variables ?? {}, () => true)
      const result = await run({ text, sample: structuredClone(trial.sample), tools: [] })
      trial.output = required(result.output, 'trial output')
      trial.passed = result.passed === true
    } catch {
      // Raw provider errors can contain secrets. Keep only the failure status.
      trial.output = 'Trial failed'
    }
    this.#authorize('trial', version)
    this.#store.set(this.#bucket('trials'), trial.id, trial)
    return trial
  }

  trials(id: string, revision: number) {
    this.get(id, revision)
    return this.#store.list<PromptTrial>(this.#bucket('trials')).filter(t => t.promptId === id && t.revision === revision)
  }

  activate(id: string, revision: number) {
    return this.#store.transaction(() => {
      const head = this.#head(id)
      check(head.latest === revision, 'Draft has changed')
      const version = this.get(id, revision)
      this.#authorize('activate', version)
      if (this.#options.requiresTrial?.(structuredClone(version))) {
        const basis = this.#trialBasis(version)
        check(this.trials(id, revision).some(t => t.basis === basis && t.passed), 'Matching trial required')
      }
      this.#store.set(this.#bucket('heads'), id, { ...head, active: revision })
      this.#store.set(this.#bucket('activated'), JSON.stringify([id, revision]), true)
      return version
    })
  }

  #pin(input: PromptInput) {
    return JSON.stringify([required(input.workId, 'work'), input.purpose, input.scopeId, input.id])
  }

  /** Inspect available revisions without binding a work item that has never rendered this prompt. */
  selection(input: PromptInput) {
    return this.#store.transaction(() => {
      const pin = this.#pin(input)
      const active = this.get(input.id, undefined, input.workId)
      check(input.purpose !== 'embedding' && input.purpose === active.purpose &&
        (active.scopeId === undefined || input.scopeId === active.scopeId), 'Prompt out of scope')
      const revision = this.#store.get<number>(this.#bucket('pins'), pin) ?? active.revision
      const versions: PromptVersion[] = []
      for (let i = active.revision; i > 0; i--) {
        const key = JSON.stringify([input.id, i])
        if (!this.#store.get(this.#bucket('activated'), key)) continue
        const item = this.#store.get<PromptVersion>(this.#bucket('versions'), key)
        if (item && (!this.#options.authorize ||
          this.#options.authorize('read', structuredClone(item), input.workId) === true)) versions.push(item)
      }
      check(versions.some(v => v.revision === revision), 'Prompt version unavailable')
      return { revision, active: active.revision, versions }
    })
  }

  #resolve(input: PromptInput, change: boolean, selected?: number): PromptFragment {
    check(input.purpose !== 'embedding', 'Embeddings do not take prompts')
    const pin = this.#pin(input)
    const revision = change ? selected : this.#store.get<number>(this.#bucket('pins'), pin)
    const version = this.get(input.id, revision, input.workId)
    check(input.purpose === version.purpose &&
      (version.scopeId === undefined || input.scopeId === version.scopeId), 'Prompt out of scope')
    if (change) {
      check(this.#store.get(this.#bucket('activated'), JSON.stringify([version.id, version.revision])),
        'Revision was not activated')
      this.#authorize('switch', version, input.workId)
    }
    const text = interpolate(version, input.variables ?? {}, name =>
      this.#options.allowVariable ? this.#options.allowVariable(name, structuredClone(input)) === true : !input.independentReview)
    if (change || revision === undefined) this.#store.set(this.#bucket('pins'), pin, version.revision)
    return {
      id: version.id, purpose: version.purpose, revision: version.revision,
      text, kind: version.kind, constraints: version.constraints ?? {},
    }
  }

  render(input: PromptInput) {
    return this.#store.transaction(() => this.#resolve(input, false))
  }

  switchToCurrent(input: PromptInput) {
    return this.#store.transaction(() => this.#resolve(input, true))
  }

  switchToRevision(input: PromptInput, revision: number) {
    check(Number.isSafeInteger(revision) && revision > 0, 'Invalid prompt revision')
    return this.#store.transaction(() => this.#resolve(input, true, revision))
  }

  #comparison(request: Comparison) {
    required(request.workId, 'work')
    required(request.targetId, 'deliverable')
    const sources: ReviewSource[] = request.prompts.map(input => {
      const version = this.#resolve({ ...input, workId: request.workId, scopeId: request.scopeId }, false)
      return {
        id: 'prompt:' + version.id, revision: String(version.revision),
        fields: version.constraints, text: version.text,
      }
    })
    for (const requirement of request.requirements) {
      const { source, revision, fields = {}, text = '' } = requirement
      validate(fields)
      check(text.trim() || Object.keys(fields).length, 'Empty requirement')
      sources.push({
        id: 'requirement:' + required(source, 'source'), revision: required(revision, 'revision'), fields, text,
      })
    }
    check(sources.length > 0 && new Set(sources.map(s => s.id)).size === sources.length, 'Missing or duplicate source')
    const basis = this.#options.decisionBasis?.(structuredClone(request))
    const verified = this.#options.formVerified?.(structuredClone(request)) === true
    const fingerprint = digest([this.#options.accountId, request.workId, request.targetId, request.scopeId, sources, basis, verified])
    const cached = this.#store.get<PromptDecision>(this.#bucket('decisions'), fingerprint)
    if (cached && (!cached.choice || this.#options.allowConfirmation?.(structuredClone(request), cached.choice) === true)) {
      return { sources, decision: cached }
    }
    const reasons = knownConflicts(sources)
    const freeForm = request.requirements.some(r => r.text?.trim())
    const needsReview = sources.length > 1 && (freeForm || (!verified && sources.some(s => s.text.trim())))
    const decision: PromptDecision = {
      fingerprint, status: reasons.length ? 'conflict' : needsReview ? 'review' : 'ready', reasons,
    }
    return { sources, decision }
  }

  /** Q-14. Review returns evidence only. No suggested action from it is accepted. */
  async assess(request: Comparison, reviewer?: ReadOnlyReviewer): Promise<PromptDecision> {
    request = structuredClone(request)
    const { sources, decision } = this.#store.transaction(() => this.#comparison(request))
    if (decision.status !== 'review' || !reviewer) return decision
    let review: ComparisonReview
    try {
      review = await reviewer({ mode: 'read-only', tools: [], sources: structuredClone(sources) })
    } catch {
      return { ...decision, reasons: ['Read-only comparison unavailable'] }
    }
    if (review?.complete !== true || !Array.isArray(review.assessments) ||
      review.assessments.length !== sources.length || sources.some(s =>
        !review.assessments.some(a => a?.id === s.id && a.revision === s.revision &&
          (a.outcome === 'compatible' || a.outcome === 'conflict') && typeof a.reason === 'string' && a.reason.trim()))) {
      return { ...decision, reasons: ['Incomplete or uncertain comparison'] }
    }
    return this.#store.transaction(() => {
      const current = this.#comparison(request).decision
      check(decision.fingerprint === current.fingerprint, 'Comparison changed')
      if (current.status !== 'review') return current
      current.status = review.assessments.some(a => a.outcome === 'conflict') ? 'conflict' : 'ready'
      current.reasons = review.assessments.map(a => a.id + '@' + a.revision + ' ' + a.outcome + ' ' + a.reason)
      this.#store.set(this.#bucket('decisions'), current.fingerprint, current)
      return current
    })
  }

  confirm(request: Comparison, fingerprint: string, choice: string) {
    return this.#store.transaction(() => {
      const { decision } = this.#comparison(request)
      check(decision.fingerprint === fingerprint && decision.status === 'conflict', 'Conflict decision expired')
      required(choice, 'decision')
      check(this.#options.allowConfirmation?.(structuredClone(request), choice) === true, 'Confirmation not authorized')
      const confirmed: PromptDecision = { ...decision, status: 'ready', choice }
      this.#store.set(this.#bucket('decisions'), fingerprint, confirmed)
      return confirmed
    })
  }

  /** Call within the host's final write transaction, passing live versions. */
  assertReady(request: Comparison, fingerprint: string) {
    return this.#store.transaction(() => {
      const { decision } = this.#comparison(request)
      check(decision.fingerprint === fingerprint && decision.status === 'ready', 'Comparison pending or expired')
      return decision
    })
  }
}

export type PromptManager = BuiltinPromptManager
export const PromptManager = harnessClass('PromptManager', BuiltinPromptManager, import.meta.url)

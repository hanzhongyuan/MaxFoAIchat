import { randomUUID } from 'node:crypto'
import { harnessClass, harnessFunction } from '../parts/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import {
  allowed, check, digest, key, ownerKey, positive, ranked, required,
  type AccessOptions, type Action, type Actor,
} from './common.ts'

const lessons = 'harness.experience.revisions'
const latest = 'harness.experience.latest'
const seen = 'harness.experience.observations'
const proofs = 'harness.experience.proofs'
const positions = 'harness.experience.positions'
const settings = 'harness.experience.settings'
const factKey = (ref: ExperienceRef) => key(ref.experienceId, ref.revision)
const events = (ref: ExperienceRef) => 'harness.experience.events.' + factKey(ref)
export const experienceTables = { lessons, latest, seen, proofs, positions, settings, events }

export interface ExperienceRef { experienceId: string; revision: number }
export interface Observation {
  taskSummary: string
  methodSummary: string
  sourceRefs: string[]
  /** Capabilities or version constraints checked before ranking. */
  conditions?: Record<string, string>
  /** Bundled actions are a single method. The parts are descriptive only. */
  components?: ExperienceRef[]
  observationId?: string
}

export interface Lesson extends Observation, ExperienceRef { owner: Actor }
export interface Outcome {
  taskId: string
  /** Stable independent deliverable, across handovers, splits and revisions. */
  deliveryId: string
  executionId: string
  artifactVersion: string
  requirements: string
  steps: string
  sourceRef: string
  eventId?: string
  methodConfirmed: boolean
  origin?: 'business' | 'trial' | 'review' | 'progress' | 'replay'
  execution?: 'executed' | 'skipped' | 'proposed' | 'unknown'
  outcome: 'success' | 'failure' | 'correction' | 'change' | 'unknown' | 'clue'
  feedback?: 'self' | 'accepted' | 'tool' | 'user'
  /** A tool returning without error is not by itself a successful delivery. */
  resultChecked?: boolean
  /** Mandatory stable id for a correction to the original requirements. */
  correctionId?: string
  resolves?: string[]
  /** A repaired version may arrive before a correction to an older version. */
  repairedVersions?: string[]
  /** Only confirmed execution errors, never ordinary writing edits. */
  executionWarning?: string
  causeVerified?: boolean
  /** A reference to a combined execution is a clue, not proof of its parts. */
  attributedTo?: ExperienceRef
}

export interface ExperienceEvent extends Outcome {
  actor: Actor
  eventId: string
  ordinal: number
}

export interface ExperienceFact extends Outcome {
  proofRefs: string[]
  feedbackTypes: NonNullable<Outcome['feedback']>[]
}

export interface CaseReport {
  facts: ExperienceFact[]
  eligible: ExperienceFact[]
  unresolved: ExperienceFact[]
}

export interface LessonHit extends Observation, ExperienceRef {
  successCount: number
  failureCount: number
  caseCount: number
  score: number | null
  warnings: string[]
  tags: ('success' | 'warning')[]
  feedbackRefs: string[]
}

export interface ExperienceOptions extends AccessOptions { recommendationOffset?: number }
export const defaultRecommendationOffset = 2

function offsetOf(value: number) {
  check(Number.isFinite(value) && value >= 0, 'Invalid recommendationOffset')
  return value
}

function builtinRecommendationScore(successes: number, failures: number, offset = defaultRecommendationOffset) {
  check([successes, failures].every(n => Number.isSafeInteger(n) && n >= 0), 'Invalid counts')
  offsetOf(offset)
  if (!successes && !failures) return null
  return successes / (successes + 2 * failures + offset)
}

function counts(row: ExperienceEvent) {
  return (row.origin ?? 'business') === 'business'
    && (row.execution ?? 'executed') === 'executed'
    && row.methodConfirmed === true && !row.attributedTo
    && (row.outcome !== 'success' || row.feedback !== 'tool' || row.resultChecked === true)
    && ['success', 'failure', 'correction'].includes(row.outcome)
}

// A receipt, self-assessment and subsequent approval can prove the same result.
// Keep each source separate until after authorization. A hidden proof must not
// affect the count, the warning list or the explanation given to the caller.
function factId(row: Outcome): string {
  if (row.outcome === 'correction') return key('correction', row.deliveryId, row.correctionId!)
  return key(row.outcome, row.deliveryId, row.executionId, row.artifactVersion)
}

function summarize(rows: ExperienceEvent[]): CaseReport {
  const byFact = new Map<string, ExperienceFact>()
  for (const event of rows.toSorted((a, b) => a.ordinal - b.ordinal)) {
    if (!counts(event)) continue
    const id = factId(event)
    let fact = byFact.get(id)
    if (!fact) {
      const { actor: _, ...details } = event
      fact = { ...details, proofRefs: [], feedbackTypes: [] }
      byFact.set(id, fact)
    }
    if (!fact.proofRefs.includes(event.sourceRef)) fact.proofRefs.push(event.sourceRef)
    if (event.feedback && !fact.feedbackTypes.includes(event.feedback)) fact.feedbackTypes.push(event.feedback)
    if (event.executionWarning) fact.executionWarning = event.executionWarning
    for (const field of ['resolves', 'repairedVersions'] as const) {
      if (event[field]) fact[field] = [...new Set([...(fact[field] ?? []), ...event[field]])]
    }
  }
  const facts = [...byFact.values()]
  const successes = facts.filter(f => f.outcome === 'success')
  const unresolved = facts.filter(f => f.outcome === 'correction' && !successes.some(s =>
    s.deliveryId === f.deliveryId && s.artifactVersion !== f.artifactVersion &&
    (s.resolves?.includes(f.correctionId!) || s.repairedVersions?.includes(f.artifactVersion))))

  // A changed task id cannot turn one delivery into two cases, nor can splitting
  // one task into many deliverables. Collapse transitive aliases as well.
  const parent = new Map<string, string>()
  function root(id: string) {
    let node = id
    while (parent.has(node)) node = parent.get(node)!
    if (node !== id) parent.set(id, node)
    return node
  }
  const task = (row: Outcome) => 'task/' + row.taskId
  for (const row of facts) {
    const a = root(task(row))
    const b = root('delivery/' + row.deliveryId)
    if (a !== b) parent.set(a, b)
  }
  const blocked = new Set(unresolved.map(row => root(task(row))))
  const valid = new Map<string, ExperienceFact>()
  for (const row of successes) {
    const group = root(task(row))
    if (!blocked.has(group)) valid.set(group, row)
  }
  return { facts, eligible: [...valid.values()], unresolved }
}

class BuiltinExperienceManager {
  readonly #store: Store
  readonly #options: ExperienceOptions

  constructor(store: Store, options: ExperienceOptions = {}) {
    this.#store = store
    this.#options = options
    if (options.recommendationOffset !== undefined) offsetOf(options.recommendationOffset)
  }

  /** Account-local change. Existing evidence and earned cases are immutable. */
  setRecommendationOffset(value?: number) {
    if (value === undefined) this.#store.delete(settings, 'offset')
    else this.#store.set(settings, 'offset', offsetOf(value))
  }

  get recommendationOffset() {
    return this.#store.get<number>(settings, 'offset') ?? this.#options.recommendationOffset ?? defaultRecommendationOffset
  }

  #visible(actor: Actor, row: Lesson, action: Action, refs: string[] = row.sourceRefs) {
    const base = { actor, owner: row.owner, kind: 'experience' as const, id: row.experienceId, revision: row.revision }
    return allowed(this.#options, { ...base, action })
      && refs.every(sourceRef => allowed(this.#options, { ...base, action: 'source', sourceRef }))
  }

  #lesson(actor: Actor, ref: ExperienceRef, action: Action = 'read') {
    const row = this.#store.get<Lesson>(lessons, factKey(ref))
    check(row && this.#visible(actor, row, action), 'Experience unavailable')
    return row
  }

  recordObservation(actor: Actor, data: Observation, previous?: ExperienceRef): ExperienceRef {
    required(data.taskSummary, data.methodSummary, ...data.sourceRefs)
    check(data.sourceRefs.length > 0, 'Missing lesson source')
    const observationId = data.observationId ?? digest({ data, previous })
    required(observationId)
    return this.#store.transaction(() => {
      const sourceKey = key(ownerKey(actor), observationId)
      const hash = digest({ data, previous })
      const replay = this.#store.get<{hash: string; ref: ExperienceRef}>(seen, sourceKey)
      if (replay) {
        check(replay.hash === hash, 'Observation id conflict')
        this.#lesson(actor, replay.ref)
        return replay.ref
      }
      if (previous) {
        const old = this.#lesson(actor, previous, 'observe')
        check(ownerKey(old.owner) === ownerKey(actor)
          && this.#store.get<number>(latest, previous.experienceId) === previous.revision, 'Stale method')
      }
      for (const ref of data.components ?? []) this.#lesson(actor, ref)
      const ref = { experienceId: previous?.experienceId ?? randomUUID(), revision: (previous?.revision ?? 0) + 1 }
      const row: Lesson = { ...data, ...ref, owner: actor }
      check(this.#visible(actor, row, 'observe'), 'Cannot publish experience')
      this.#store.set(lessons, factKey(ref), row)
      this.#store.set(latest, ref.experienceId, ref.revision)
      this.#store.set(seen, sourceKey, { hash, ref })
      return ref
    })
  }

  reportOutcome(actor: Actor, ref: ExperienceRef, data: Outcome) {
    required(data.taskId, data.deliveryId, data.executionId, data.artifactVersion, data.requirements,
      data.steps, data.sourceRef, ...(data.resolves ?? []), ...(data.repairedVersions ?? []))
    if (data.outcome === 'correction') required(data.correctionId!)
    if (data.executionWarning) check(data.outcome === 'failure' && data.feedback === 'tool',
      'Warnings need a confirmed execution failure')
    return this.#store.transaction(() => {
      const row = this.#lesson(actor, ref, 'assess')
      check(this.#visible(actor, row, 'assess', [data.sourceRef]), 'Outcome source unavailable')
      const subject = factKey(ref)
      const eventId = data.eventId ?? digest(data)
      required(eventId)
      const bucket = events(ref)
      const prior = this.#store.get<ExperienceEvent>(bucket, eventId)
      const ordinal = prior?.ordinal ?? (this.#store.get<number>(positions, subject) ?? 0) + 1
      const event: ExperienceEvent = { ...data, eventId, actor, ordinal }
      if (prior) {
        check(digest(prior) === digest(event), 'Outcome id conflict')
        return { eventId, replay: true }
      }
      if (counts(event)) {
        const id = key(subject, factId(event))
        const result = key(data.deliveryId, data.executionId, data.artifactVersion)
        const existing = this.#store.get<string>(proofs, id)
        check(existing === undefined || existing === result, 'Conflicting evidence for one result')
        if (existing === undefined) this.#store.set(proofs, id, result)
      }
      this.#store.set(bucket, eventId, event)
      this.#store.set(positions, subject, ordinal)
      return { eventId, replay: false }
    })
  }

  /** Also exposes unscored clues and unresolved receipts for reconciliation. */
  evidence(actor: Actor, ref: ExperienceRef): ExperienceEvent[] {
    const lesson = this.#lesson(actor, ref)
    return this.#store.list<ExperienceEvent>(events(ref))
      .filter(event => this.#visible(actor, lesson, 'read', [event.sourceRef]))
      .sort((a, b) => a.ordinal - b.ordinal)
  }

  readCases(actor: Actor, ref: ExperienceRef): CaseReport {
    const lesson = this.#lesson(actor, ref)
    const rows = this.#store.list<ExperienceEvent>(events(ref))
    const visible = rows.filter(event => this.#visible(actor, lesson, 'read', [event.sourceRef]))
    const report = summarize(visible)
    if (visible.length !== rows.length) {
      // An inaccessible correction cannot be treated as evidence of success.
      // Return neither the restricted details nor an inflated total.
      const unresolved = summarize(rows).unresolved
      report.eligible = report.eligible.filter(good => !unresolved.some(bad =>
        good.deliveryId === bad.deliveryId || good.taskId === bad.taskId))
    }
    return report
  }

  #summary(actor: Actor, row: Lesson): LessonHit {
    const report = this.readCases(actor, row)
    const successCount = report.facts.filter(f => f.outcome === 'success').length
    const failureCount = report.facts.length - successCount
    const warnings = [...new Set(report.facts.flatMap(f => f.executionWarning ? [f.executionWarning] : []))]
    const tags: LessonHit['tags'] = []
    if (successCount) tags.push('success')
    if (warnings.length) tags.push('warning')
    const { owner: _, ...view } = row
    if (view.components) view.components = view.components.filter(part => {
      const component = this.#store.get<Lesson>(lessons, factKey(part))
      return component && this.#visible(actor, component, 'read')
    })
    return {
      ...view, successCount, failureCount, score: recommendationScore(successCount, failureCount, this.recommendationOffset),
      caseCount: report.eligible.length, tags, warnings, feedbackRefs: report.facts.flatMap(f => f.proofRefs),
    }
  }

  get(actor: Actor, ref: ExperienceRef): LessonHit {
    const row = this.#lesson(actor, ref)
    return this.#summary(actor, row)
  }

  findLessons(actor: Actor, query: string, options: {limit?: number; conditions?: Record<string, string>} = {}) {
    const pool = this.#store.list<Lesson>(lessons).filter(row =>
      this.#store.get<number>(latest, row.experienceId) === row.revision
      && this.#visible(actor, row, 'read')
      && Object.entries(row.conditions ?? {}).every(([k, v]) => !Object.hasOwn(options.conditions ?? {}, k)
        || options.conditions![k] === v))
    const items = pool.map(row => {
      const id = factKey(row)
      const lesson = this.#summary(actor, row)
      return { id, lesson, text: [lesson.taskSummary, lesson.methodSummary, ...lesson.warnings].join(' ') }
    })
    const hits = ranked(items, query, this.#options).map(hit => hit.lesson)
    hits.sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
    if (options.limit === undefined) return hits
    // Matched cautions survive a shortlist of successful methods.
    const limit = positive(options.limit)
    return hits.filter((row, i) => i < limit || row.warnings.length)
  }
}

export const recommendationScore = harnessFunction('recommendationScore', builtinRecommendationScore, import.meta.url)
export type ExperienceManager = BuiltinExperienceManager
export const ExperienceManager = harnessClass('ExperienceManager', BuiltinExperienceManager, import.meta.url)

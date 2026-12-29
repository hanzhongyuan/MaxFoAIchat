import { randomUUID } from 'node:crypto'
import { harnessClass, harnessFunction } from '../parts/index.ts'
import { check, digest, key, ownerKey, positive, required, type Actor } from './common.ts'
import type { ExperienceRef } from './experience.ts'
import {
  SkillLibrary, tables, refId, toRef, bindingId, edgeId, type Binding, type Header, type FrozenGraph,
} from './library.ts'
import type {
  CasePolicy, DraftBasis, DraftDecision, DraftReview, GenerateRequest, SkillDocument, SkillRef, SkillStep,
  StepImpact, TrialEvaluator, TrialInterruption, TrialPlan, TrialResult,
} from './types.ts'

/** Narrow the test only if every downstream dependency has been declared.
 * Checkpoint ids come from the host after verifying inputs, configuration,
 * authorization and all saved outputs. */
function builtinAffectedSteps(
  steps: SkillStep[], childId: string, validCheckpoints: string[] = [], includePreparation = false,
): StepImpact {
  const firstCall = steps.findIndex(step => step.childId === childId)
  const all = steps.map(step => step.id)
  if (firstCall === -1) return { steps: all }
  const affected = new Set(steps.filter(s => s.childId === childId).map(s => s.id))
  if (includePreparation) {
    for (const step of [...steps].reverse()) {
      if (!affected.has(step.id)) continue
      if (!step.reads) return { steps: all }
      for (const id of [...step.reads, ...(step.when ?? [])]) affected.add(id)
      if (step.guard) affected.add(step.guard.stepId)
    }
  }
  const earliest = steps.findIndex(step => affected.has(step.id))
  for (const step of steps.slice(earliest)) {
    if (affected.has(step.id)) continue
    if (!step.reads) {
      const checkpoint = steps.slice(0, earliest).findLastIndex(s => validCheckpoints.includes(s.id))
      return checkpoint < 0 ? { steps: all } : { steps: all.slice(checkpoint + 1), resumeAfter: all[checkpoint] }
    }
    if ([...step.reads, ...(step.when ?? [])].some(id => affected.has(id))
      || (step.guard && affected.has(step.guard.stepId))) affected.add(step.id)
  }
  return { steps: all.filter(id => affected.has(id)) }
}

export interface TrialRecord {
  id: string
  actor: Actor
  graph: FrozenGraph
  plan: TrialPlan
  impact: StepImpact
  candidate?: SkillRef
  base?: SkillRef
  repair?: { source: SkillRef, previous?: SkillRef }
  status: 'running' | 'passed' | 'failed' | 'blocked'
  reason?: string
  interruption?: TrialInterruption
  attempts: (TrialResult | null)[]
  fingerprint: string
  shareGeneration?: string
}

export interface VerifyOptions {
  validCheckpoints?: string[]
  preparationChanged?: boolean
}

class BuiltinSkillTrials extends SkillLibrary {
  readonly #pending = new Map<string, Promise<TrialRecord>>()

  #policy(actor: Actor): CasePolicy {
    const configured = this.options.casePolicy
    const policy = (typeof configured === 'function' ? configured(actor) : configured)
      ?? { minimum: 2, version: '1' }
    positive(policy.minimum)
    required(policy.version)
    return policy
  }

  #examples(actor: Actor, lesson: ExperienceRef) {
    check(this.options.experience, 'Experience service required')
    const examples = this.options.experience.readCases(actor, lesson).eligible
    const policy = this.#policy(actor)
    check(examples.length >= policy.minimum, 'Insufficient independent successful cases')
    return { examples, policy }
  }

  /** Generation is explicit: enough examples do not by themselves justify a skill. */
  async generate(
    actor: Actor, lesson: ExperienceRef, review: DraftReview,
    decide: (request: GenerateRequest) => DraftDecision | Promise<DraftDecision>,
  ): Promise<SkillRef> {
    required(review.reusable, review.value, review.verification)
    const { examples } = this.#examples(actor, lesson)
    const description = this.options.experience!.get(actor, lesson)
    const decision = await decide(structuredClone({
      lesson: description, examples, review, candidates: this.search(actor, description.taskSummary),
    }))
    return this.store.transaction(() => {
      if ('reuse' in decision) return toRef(this.load(actor, decision.reuse))
      const current = this.#examples(actor, lesson)
      // Do not publish a draft based on evidence that disappeared during a model call.
      const refs = new Set(current.examples.flatMap(row => row.proofRefs))
      check(examples.every(row => row.proofRefs.every(id => refs.has(id))), 'Examples changed during generation')
      const basis: DraftBasis = { lesson: { experienceId: lesson.experienceId, revision: lesson.revision },
        policy: current.policy, review }
      const sourceRefs = [...new Set([...description.sourceRefs, ...refs, ...(decision.document.sourceRefs ?? [])])]
      return this.create(actor, { ...decision.document, sourceRefs }, { basis, revise: decision.revise })
    })
  }

  #evaluateRelease(actor: Actor, row: Header, plan: TrialPlan) {
    if (row.scripted) {
      const scenarios = new Set(plan.samples.map(s => s.scenario))
      check(scenarios.has('normal') && scenarios.has('error') && scenarios.has('denied'),
        'Script trials require normal, error and denied fixtures')
      check(plan.environment && plan.environment === this.options.environment?.(actor),
        'Unverified script environment')
    }
    if (!row.basis || ownerKey(row.owner) !== ownerKey(actor)) return
    const { examples } = this.#examples(actor, row.basis.lesson)
    const used = new Set(examples.flatMap(c => [c.taskId, c.deliveryId, c.artifactVersion, ...c.proofRefs]))
    check(plan.samples.every(s => !used.has(s.id)), 'A training case is not a test input')
  }

  beginTrial(actor: Actor, ref: SkillRef, plan: TrialPlan, candidate?: SkillRef, opt: VerifyOptions = {}): TrialRecord {
    const id = plan.id ?? randomUUID()
    const repeats = positive(plan.repeats ?? 1)
    required(id, ...plan.samples.map(s => s.id))
    check(plan.samples.length > 0 && plan.samples.length * repeats <= 10000, 'Invalid trial size')
    check(new Set(plan.samples.map(s => s.id)).size === plan.samples.length, 'Duplicate sample')
    check(plan.samples.every(s => s.input !== undefined && s.expected !== undefined), 'Missing test input or criterion')
    return this.store.transaction(() => {
      const existing = this.store.get<TrialRecord>(tables.trials, id)
      if (existing) {
        check(ownerKey(existing.actor) === ownerKey(actor) && refId(existing.graph.root) === refId(ref)
          && digest([existing.plan, existing.candidate]) === digest([plan, candidate]), 'Trial id conflict')
        return this.trialReport(actor, id)
      }
      const shareGeneration = !candidate ? this.shareGeneration(actor, ref) : undefined
      const row = this.getHeader(actor, ref, candidate ? 'use' : shareGeneration ? 'read' : 'draft', !candidate)
      let base: SkillRef | undefined
      let impact = { steps: this.details(row).steps.map(s => s.id) } as StepImpact
      if (candidate) {
        const child = this.getHeader(actor, candidate)
        base = this.boundChildren(actor, row).find(dep => dep.skillId === child.skillId)
        check(base && this.getHeader(actor, base).identity === child.identity
          && base.revision !== candidate.revision, 'No matching child to upgrade')
        impact = affectedSteps(this.details(row).steps, child.skillId, opt.validCheckpoints, opt.preparationChanged)
      } else {
        check(row.status === (shareGeneration ? 'ready' : 'draft'), 'A trial requires a new draft or shared revision')
        if (!shareGeneration || row.scripted) this.#evaluateRelease(actor, row, plan)
        base = this.getBinding(actor, row.skillId)?.current
        check(row.imported || !base || base.revision < row.revision, 'A newer revision is already active')
      }
      const graph = this.freeze(actor, ref, !candidate, candidate)
      const fingerprint = digest([actor, graph, row.fingerprint, { ...plan, id: undefined }, impact, base, shareGeneration])
      const history = this.store.list<TrialRecord>(tables.trials).filter(t =>
        ownerKey(t.actor) === ownerKey(actor) && refId(t.graph.root) === refId(row))
      if (candidate || shareGeneration) {
        const same = history.find(t => t.fingerprint === fingerprint && !(t.status === 'blocked' && t.interruption))
        if (candidate && same?.status === 'passed') {
          // A fresh request can reuse the verdict, but must publish under its own id.
          return this.#saveTrial(actor, { ...structuredClone(same), id, actor, plan })
        }
        if (same) return same
      } else {
        check(!history.some(t => t.status === 'failed'), 'Repair a failed draft before testing again')
        check(!history.some(t => t.status === 'running'), 'Trial already in progress')
      }
      const record: TrialRecord = {
        id, actor, plan, graph, impact, candidate: candidate && toRef(candidate), base,
        fingerprint, shareGeneration, attempts: Array(plan.samples.length * repeats).fill(null), status: 'running',
      }
      this.store.set(tables.trials, id, record)
      return structuredClone(record)
    })
  }

  trialReport(actor: Actor, id: string) {
    const record = this.store.get<TrialRecord>(tables.trials, id)
    check(record && ownerKey(record.actor) === ownerKey(actor), 'Trial unavailable')
    this.getHeader(actor, record.graph.root, 'read', true)
    return record
  }

  #publish(actor: Actor, batch: TrialRecord) {
    const parent = this.getHeader(actor, batch.graph.root,
      batch.candidate ? 'use' : batch.shareGeneration ? 'read' : 'draft', !batch.candidate)
    const graph = this.freeze(actor, parent, !batch.candidate, batch.candidate)
    check(digest(graph) === digest(batch.graph), 'Dependency changed during trial')
    if (batch.candidate) {
      const child = batch.candidate
      const actual = this.boundChildren(actor, parent).find(dep => dep.skillId === child.skillId)
      check(actual?.revision === batch.base?.revision, 'Child changed during trial')
      this.store.set<Binding>(tables.dependencies, edgeId(actor, parent, child.skillId), {
        actor, parent: toRef(parent), current: child, previous: batch.base,
      })
      return
    }
    if (!batch.shareGeneration || parent.scripted) this.#evaluateRelease(actor, parent, batch.plan)
    const now = this.getBinding(actor, parent.skillId)?.current
    check(now?.revision === batch.base?.revision, 'Selection changed during trial')
    if (parent.scripted) this.verifyEnvironment(actor, parent, batch.plan.environment)
    if (batch.shareGeneration) {
      check(parent.status === 'ready', 'Shared skill unavailable')
      this.validateShare(actor, parent, batch.shareGeneration)
      return
    }
    check(parent.status === 'draft', 'Selection changed during trial')
    this.store.set<Header>(tables.heads, refId(parent), { ...parent, status: 'ready' })
    // An imported older dependency can be validated without rolling back an independently selected newer version.
    if (!parent.imported || !now || now.revision < parent.revision) this.bind(actor, parent)
  }

  #restoreRepair(actor: Actor, repair: NonNullable<TrialRecord['repair']>) {
    const { source, previous } = repair
    const binding = this.getBinding(actor, source.skillId)
    if (!binding || refId(binding.current) !== refId(source)
      || binding.previous?.revision !== previous?.revision) return
    if (previous) {
      const candidate = this.store.get<Header>(tables.heads, refId(previous))
      if (candidate?.status === 'ready' && this.allowed(actor, candidate, 'use')) {
        let usable = false
        try { this.freeze(actor, previous); usable = true } catch { /* Keep the draft, suspend selection. */ }
        if (usable) {
          this.bind(actor, previous)
          return
        }
      }
    }
    this.store.delete(tables.bindings, bindingId(actor, source.skillId))
  }

  #saveTrial(actor: Actor, batch: TrialRecord): TrialRecord {
    if (batch.status === 'passed') {
      try { this.store.transaction(() => this.#publish(actor, batch)) }
      catch (e) {
        batch.status = 'blocked'
        batch.reason = e instanceof Error ? e.message : 'Activation blocked'
      }
    }
    if (batch.repair && (batch.status === 'failed' || batch.status === 'blocked')) {
      this.#restoreRepair(actor, batch.repair)
    }
    this.store.set(tables.trials, batch.id, batch)
    return batch
  }

  submitTrial(actor: Actor, id: string, index: number, result: TrialResult): TrialRecord {
    required(result.evidence)
    check(typeof result.passed === 'boolean', 'Invalid trial verdict')
    return this.store.transaction(() => {
      const batch = this.trialReport(actor, id)
      check(Number.isSafeInteger(index) && index >= 0 && index < batch.attempts.length, 'Invalid attempt')
      const prior = batch.attempts[index]
      if (prior) {
        check(digest(prior) === digest(result), 'Conflicting test receipt')
        return batch
      }
      check(batch.status === 'running', 'Closed trial')
      batch.attempts[index] = { passed: result.passed, evidence: result.evidence }
      if (batch.attempts.every(Boolean)) {
        batch.status = batch.attempts.every(v => v!.passed) ? 'passed' : 'failed'
      }
      return this.#saveTrial(actor, batch)
    })
  }

  #run(actor: Actor, initial: TrialRecord, evaluate: TrialEvaluator) {
    const inflight = this.#pending.get(initial.id)
    if (inflight) return inflight
    const pending = Promise.resolve().then(async () => {
      let batch = initial
      for (let index = 0; index < batch.attempts.length; ++index) {
        if (batch.status !== 'running' || batch.attempts[index]) continue
        const load = (ref: SkillRef) => this.fromGraph(actor, batch.graph, ref, true)
        const skill = load(batch.graph.root)
        const result = await evaluate({
          sample: structuredClone(batch.plan.samples[index % batch.plan.samples.length]),
          index, skill, tools: [...(batch.plan.tools ?? [])], model: batch.plan.model,
          simulation: true, affectedStepIds: [...batch.impact.steps], load,
          environment: batch.plan.environment,
          script: (ref, name) => {
            check(load(ref).scriptNames.includes(name), 'Script not in tested revision')
            return this.script(this.getHeader(actor, ref, 'read', true), name)
          },
        })
        if ('incomplete' in result) {
          required(result.evidence)
          check(['timeout', 'interrupted', 'incomplete', 'unavailable'].includes(result.incomplete), 'Invalid trial interruption')
          return this.store.transaction(() => {
            const current = this.trialReport(actor, batch.id)
            if (current.status !== 'running' || current.attempts[index]) return current
            // An unfinished sample cannot undo a mismatch already recorded in this batch.
            current.status = current.attempts.some(item => item?.passed === false) ? 'failed' : 'blocked'
            current.interruption = { incomplete: result.incomplete, evidence: result.evidence }
            return this.#saveTrial(actor, current)
          })
        }
        batch = this.submitTrial(actor, batch.id, index, result)
      }
      return batch
    }).finally(() => this.#pending.delete(initial.id))
    this.#pending.set(initial.id, pending)
    return pending
  }

  async trial(actor: Actor, ref: SkillRef, plan: TrialPlan, evaluate: TrialEvaluator) {
    return this.#run(actor, this.beginTrial(actor, ref, plan), evaluate)
  }

  /** Called only for parent/child combinations that were actually requested. */
  async verifyDependency(actor: Actor, parent: SkillRef, child: SkillRef, plan: TrialPlan,
    evaluate: TrialEvaluator, options: VerifyOptions = {}) {
    return this.#run(actor, this.beginTrial(actor, parent, plan, child, options), evaluate)
  }

  /** A verified defect is grounds to pause selection. A user scope change is not. */
  async repair(actor: Actor, ref: SkillRef, defect: string, revised: SkillDocument,
    plan: TrialPlan, evaluate: TrialEvaluator) {
    required(defect)
    check(plan.samples.length > 0, 'A repair requires a regression input')
    const { draft, previous, regression } = this.store.transaction(() => {
      const row = this.getHeader(actor, ref, 'draft')
      const selection = this.getBinding(actor, ref.skillId)
      check(selection && selection.current.revision === ref.revision, 'Skill is no longer selected')
      const last = this.store.list<TrialRecord>(tables.trials).find(t =>
        refId(t.graph.root) === refId(ref) && !t.candidate && t.status === 'passed')
      const draft = this.create(actor, revised, { revise: ref })
      this.store.set<Header>(tables.heads, refId(ref), { ...row, status: 'broken', defect })
      return { draft, previous: selection.previous, regression: last?.plan.samples ?? [] }
    })
    const samples = [...plan.samples]
    for (const old of regression) {
      if (!samples.some(s => digest(s) === digest(old))) {
        samples.push(samples.some(s => s.id === old.id) ? { ...old, id: key('regression', old.id) } : old)
      }
    }
    const initial = this.store.transaction(() => {
      const record = this.beginTrial(actor, draft, { ...plan, samples })
      record.repair = { source: toRef(ref), previous }
      this.store.set(tables.trials, record.id, record)
      return record
    })
    const batch = await this.#run(actor, initial, evaluate)
    return { draft, batch, current: this.current(actor, ref.skillId) }
  }
}

export const affectedSteps = harnessFunction('affectedSteps', builtinAffectedSteps, import.meta.url)
export type SkillTrials = BuiltinSkillTrials
export const SkillTrials = harnessClass('SkillTrials', BuiltinSkillTrials, import.meta.url)

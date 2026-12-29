import { harnessClass } from '../parts/index.ts'
import { check, digest, key, ownerKey, required, type Actor } from './common.ts'
import { SkillTrials, type TrialRecord } from './trials.ts'
import { tables, toRef, refId, edgeId, summary, type Header, type Binding, type FrozenGraph } from './library.ts'
import type { SkillDocument, SkillHandlers, SkillRef, SkillResult, SkillStep, SkillSummary } from './types.ts'

interface StepRecord {
  inputDigest: string
  result: SkillResult
}

export interface Run {
  actor: Actor
  id: string
  inputDigest: string
  ref: SkillRef
  graphs: Record<string, FrozenGraph>
  steps: Record<string, StepRecord>
  status: 'active' | 'complete' | 'cancelled'
  output?: unknown
}

export interface RunInput { id: string; input: unknown }
const runKey = (actor: Actor, id: string) => key(ownerKey(actor), id)

function resultOf(value: SkillResult) {
  if (value.status === 'waiting') required(value.reason)
  else check(value.status === 'complete' && value.value !== undefined, 'A completed step requires a JSON result')
  digest(value)
  return value
}

class BuiltinSkillManager extends SkillTrials {
  readonly #runs = new Map<string, { request: string; result: Promise<SkillResult> }>()

  /** Authoring can inspect drafts. Runtime use still requires load() and its active binding. */
  header(actor: Actor, ref: SkillRef) {
    try {
      const { name, summary, status, copiedFrom } = this.getHeader(actor, ref, 'read', true)
      return { name, summary, status, copiedFrom }
    } catch (error) {
      if (error instanceof Error && error.message === 'Skill unavailable') return
      throw error
    }
  }

  inspect(actor: Actor, ref: SkillRef) {
    const row = this.getHeader(actor, ref, 'read', true)
    return this.details(row, this.boundChildren(actor, row))
  }

  revise(actor: Actor, ref: SkillRef, text?: SkillDocument) {
    return this.store.transaction(() => {
      const row = this.getHeader(actor, ref, 'draft', true)
      // A copy keeps its proof scope. Only an exact retest can retain its experience basis.
      return this.create(actor, text ? { ...text, sourceRefs: row.sourceRefs } : this.document(row), {
        revise: ref, copiedFrom: row.copiedFrom, basis: text ? undefined : row.basis,
      })
    })
  }

  select(actor: Actor, ref: SkillRef) {
    this.store.transaction(() => {
      this.freeze(actor, ref)
      this.bind(actor, ref)
    })
  }

  #get(actor: Actor, id: string) {
    const run = this.store.get<Run>(tables.runs, runKey(actor, id))
    check(run && run.status !== 'cancelled', 'Run unavailable')
    return run
  }

  #recheck(actor: Actor, run: Run) {
    for (const graph of Object.values(run.graphs)) {
      this.getHeader(actor, graph.root)
      for (const children of Object.values(graph.pins)) {
        for (const child of children) this.getHeader(actor, child)
      }
    }
  }

  #change(actor: Actor, id: string, update: (run: Run) => void) {
    return this.store.transaction(() => {
      const run = this.#get(actor, id)
      check(run.status === 'active', 'Run already complete')
      update(run)
      this.store.set(tables.runs, runKey(actor, id), run)
      return run
    })
  }

  /** Trusted host callback. Reconcile a previously dispatched tool by operation
   * id after pause/crash. A retry of execute alone never reissues the effect. */
  settle(actor: Actor, id: string, stepId: string, value: unknown) {
    this.store.transaction(() => {
      const run = this.#get(actor, id)
      const saved = run.steps[stepId]
      check(saved, 'Unknown outstanding operation')
      if (saved.result.status === 'complete') {
        check(digest(saved.result.value) === digest(value), 'Conflicting operation receipt')
        return
      }
      this.#change(actor, id, row => {
        row.steps[stepId].result = resultOf({ status: 'complete', value })
      })
    })
  }

  pending(actor: Actor, id: string) {
    const row = this.#get(actor, id)
    this.getHeader(actor, row.ref)
    return Object.entries(row.steps).filter(([, step]) => step.result.status === 'waiting').map(([k]) => k)
  }

  cancel(actor: Actor, id: string) {
    this.#change(actor, id, run => {
      check(!Object.values(run.steps).some(s => s.result.status === 'waiting'), 'Outstanding tool receipt')
      run.status = 'cancelled'
    })
  }

  async execute(actor: Actor, ref: SkillRef, request: RunInput, handlers: SkillHandlers): Promise<SkillResult> {
    required(request.id)
    check(request.input !== undefined, 'Missing skill input')
    const { id, input } = structuredClone(request)
    const k = runKey(actor, id)
    const hash = digest([toRef(ref), input])
    const pending = this.#runs.get(k)
    if (pending) {
      check(pending.request === hash, 'Run id conflict')
      return pending.result
    }
    const run = this.store.transaction(() => {
      const existing = this.store.get<Run>(tables.runs, k)
      if (existing) {
        check(existing.inputDigest === hash && existing.status !== 'cancelled', 'Run id conflict')
        this.#recheck(actor, existing)
        return existing
      }
      this.load(actor, ref)
      const begin: Run = {
        actor, id, inputDigest: hash, ref: toRef(ref), status: 'active',
        graphs: { root: this.freeze(actor, ref) }, steps: {},
      }
      this.store.set(tables.runs, k, begin)
      return begin
    })
    if (run.status === 'complete') return { status: 'complete', value: run.output }
    const result = Promise.resolve().then(async () => {
      const outcome = await this.#perform(actor, id, run.graphs.root, run.ref, input, [], [], handlers)
      if (outcome.status === 'complete') this.#change(actor, id, current => {
        this.#recheck(actor, current)
        check(!Object.values(current.steps).some(s => s.result.status === 'waiting'), 'Outstanding tool receipt')
        current.status = 'complete'
        current.output = outcome.value
      })
      return outcome
    }).finally(() => this.#runs.delete(k))
    this.#runs.set(k, { request: hash, result })
    return result
  }

  async #perform(actor: Actor, runId: string, graph: FrozenGraph, ref: SkillRef, input: unknown,
    parents: SkillSummary[], route: string[], handlers: SkillHandlers): Promise<SkillResult> {
    const loaded = this.fromGraph(actor, graph, ref)
    const skill = summary(loaded)
    this.checkPath(parents, skill)
    const path = [...parents, skill]
    const steps: SkillStep[] = loaded.steps.length ? loaded.steps : [{ id: 'body', instructions: loaded.instructions }]
    const results: Record<string, unknown> = Object.create(null)
    let value: unknown
    for (const step of steps) {
      if (step.guard && (!Object.hasOwn(results, step.guard.stepId)
        || digest(results[step.guard.stepId]) !== digest(step.guard.equals))) continue
      const stepId = digest([ownerKey(actor), runId, route, refId(ref), step.id])
      for (const ancestor of parents) this.getHeader(actor, ancestor)
      const row = this.getHeader(actor, ref)
      const reads = step.reads && new Set([...step.reads, ...(step.when ?? [])])
      const stepInput = { input, results: reads
        ? Object.fromEntries(Object.entries(results).filter(([id]) => reads.has(id))) : results }
      const inputDigest = digest(stepInput)
      const existing = this.#get(actor, runId).steps[stepId]
      const call = structuredClone({ actor, runId, stepId, path, step, skill, ...stepInput })
      let result: SkillResult
      if (existing) {
        check(existing.inputDigest === inputDigest, 'Resume input changed')
        result = existing.result
      } else if (step.childId) {
        const child = loaded.dependencies.find(dep => dep.skillId === step.childId)
        check(child, 'Dependency missing')
        result = await this.#perform(actor, runId, graph, child, structuredClone(stepInput),
          path, [...route, step.id], handlers)
      } else if (step.tool || step.script) {
        if (!handlers.tool) return { status: 'waiting', reason: 'Tool adapter unavailable' }
        const script = step.script ? this.script(row, step.script) : undefined
        // Persist intent before invoking a tool. Re-entrant calls and restarts see
        // the same operation as pending until the trusted adapter reconciles it.
        const claim = this.#change(actor, runId, run => {
          this.#recheck(actor, run)
          check(!run.steps[stepId], 'Operation already claimed')
          run.steps[stepId] = { inputDigest, result: { status: 'waiting', reason: 'Awaiting tool receipt' } }
        })
        try {
          result = resultOf(await handlers.tool({ ...call, script }))
        } catch {
          return claim.steps[stepId].result
        }
        if (result.status === 'complete') this.settle(actor, runId, stepId, result.value)
        else {
          const reason = result.reason
          const now = this.#change(actor, runId, run => {
            const saved = run.steps[stepId]
            if (saved.result.status === 'waiting') saved.result.reason = reason
          })
          result = now.steps[stepId].result
        }
      } else {
        // Dynamic calls take a branch-local stack. Entering a different version
        // of the same identity is still recursion.
        let open = true
        try {
          result = resultOf(await handlers.instruction(call, async (target, payload, callId) => {
            check(open, 'Instruction is no longer active')
            required(callId)
            const branch = digest([stepId, callId])
            const frozen = this.#change(actor, runId, run => {
              this.#recheck(actor, run)
              const previous = run.graphs[branch]
              if (previous) check(refId(previous.root) === refId(target), 'Nested target changed on resume')
              else {
                this.load(actor, target)
                run.graphs[branch] = this.freeze(actor, target, false, undefined, path)
              }
            }).graphs[branch]
            return this.#perform(actor, runId, frozen, target, payload, path, [...route, step.id, callId], handlers)
          }))
        } finally { open = false }
      }
      if (result.status === 'waiting') return result
      const finished = result
      this.#change(actor, runId, run => {
        const saved = run.steps[stepId]
        if (saved) check(digest(saved.result) === digest(finished), 'Conflicting step result')
        else run.steps[stepId] = { inputDigest, result: finished }
      })
      this.getHeader(actor, ref)
      value = results[step.id] = finished.value
    }
    check(value !== undefined, 'No executed skill step')
    return { status: 'complete', value }
  }

  /** Resolve retention roots under the same transaction as removal. History,
   * completed calls and reception provenance alone do not pin content. */
  retainedBy(actor: Actor, ref: SkillRef) {
    this.getHeader(actor, ref, 'prune', true)
    const wanted = refId(ref)
    const reasons = new Set<string>()
    const seen = new Set<string>()
    const visit = (owner: Actor, current: SkillRef, reason: string) => {
      if (refId(current) === wanted) reasons.add(reason)
      const marker = key(ownerKey(owner), refId(current), reason)
      if (seen.has(marker)) return
      seen.add(marker)
      const row = this.store.get<Header>(tables.heads, refId(current))
      check(row && row.status !== 'removed', 'Unresolved retention root')
      for (const child of row.dependencies) {
        const pin = this.store.get<Binding>(tables.dependencies, edgeId(owner, row, child.skillId))
        visit(owner, pin?.current ?? child, reason)
        if (pin?.previous) visit(owner, pin.previous, 'fallback')
      }
    }
    for (const binding of this.store.list<Binding>(tables.bindings)) {
      visit(binding.actor, binding.current, 'active')
      if (binding.previous) visit(binding.actor, binding.previous, 'fallback')
    }
    for (const grant of this.store.list<{actor: Actor; ref: SkillRef}>(tables.grants)) visit(grant.actor, grant.ref, 'shared')
    for (const run of this.store.list<Run>(tables.runs)) {
      if (run.status === 'active' && Object.values(run.graphs).some(g => Object.hasOwn(g.pins, wanted))) reasons.add('run')
    }
    for (const trial of this.store.list<TrialRecord>(tables.trials)) {
      if (trial.status === 'running' && Object.hasOwn(trial.graph.pins, wanted)) reasons.add('trial')
    }
    return [...reasons]
  }

  prune(actor: Actor, ref: SkillRef) {
    this.store.transaction(() => {
      const row = this.getHeader(actor, ref, 'prune', true)
      const reasons = this.retainedBy(actor, ref)
      check(reasons.length === 0, 'Revision retained: ' + reasons.join(', '))
      const id = refId(ref)
      for (const name of this.details(row).scriptNames) this.store.delete(tables.scripts, key(id, name))
      this.store.delete(tables.bodies, id)
      this.store.set<Header>(tables.heads, id, { ...row, status: 'removed' })
    })
  }
}

export type SkillManager = BuiltinSkillManager
export const SkillManager = harnessClass('SkillManager', BuiltinSkillManager, import.meta.url)

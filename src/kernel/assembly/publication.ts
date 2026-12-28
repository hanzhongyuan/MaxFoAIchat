import { randomUUID } from 'node:crypto'
import type { Store } from '../store/index.ts'
import type { AssemblySpec, Awaitable, Contract, HostOptions, Loaders, Plan } from './types.ts'
import { AssemblyHost } from './host.ts'
import { affectedBy } from './plan.ts'
import { active } from './resources.ts'
import { AssemblyError, canonical, check, digest, freeze } from './validation.ts'

const ACTIVE = 'kernel.assembly.active'
const HISTORY = 'kernel.assembly.history'
const REFERENCES = 'kernel.assembly.references'

export interface Pointer {
  profileId: string
  planRev: number
  digest: string
  dataGen: string
  referencesRev: number
  controlRev: number
  publishedBy: string
  artifacts: readonly string[]
}
export interface Proposal {
  id: string
  expected: Readonly<Pointer>
  candidate: Readonly<Pointer>
  changed: readonly string[]
  affected: readonly string[]
  references: readonly string[]
}
export type Phase = 'STAGED' | 'FROZEN' | 'MIGRATED' | 'COMMITTED' | 'VERIFIED' | 'CANCELLED'
export interface Migration {
  phase: Phase
  proposal: Proposal
  rollbackReleased?: boolean
}
function artifacts(plan: Plan): string[] {
  return [...new Set(Object.values(plan.nodes).map(node => node.digest))].sort()
}

/** Called in the catalog removal transaction. An inactive plugin may still be
 * needed by another profile, a frozen migration, or the approved rollback. */
export function publicationReferences(store: Store, hash: string) {
  const refs: {kind:'profile' | 'rollback' | 'migration', id:string}[] = []
  for (const pointer of store.list<Pointer>(ACTIVE)) {
    check(Array.isArray(pointer.artifacts), 'RECOVERY_REQUIRED')
    if (pointer.artifacts.includes(hash)) refs.push({kind:'profile', id:pointer.profileId})
  }
  for (const row of store.list<Migration>(HISTORY)) {
    const {candidate, expected, id} = row.proposal
    if (['STAGED', 'FROZEN', 'MIGRATED'].includes(row.phase) && candidate.artifacts.includes(hash)) {
      refs.push({kind:'migration', id})
    }
    if (['COMMITTED','VERIFIED'].includes(row.phase) && !row.rollbackReleased && expected.artifacts.includes(hash)) {
      refs.push({kind:'rollback', id})
    }
  }
  return refs
}
export interface SwitchOptions {
  /** The caller binds this decision to the specific immutable proposal. */
  approvedId: string
  /** Prepare any private data in an isolated generation. Check pending work,
   * entries, receipts and state-format compatibility before returning true. */
  verifyData: (proposal: Proposal) => Awaitable<boolean>
  /** The trial adapter must not have live outboxes or credentials. */
  trial: Loaders
  live: Loaders
  host: HostOptions
  /** Wait for already admitted work without spending the later shutdown budget. */
  prepareMs?: number
  signal?: AbortSignal
  probe?: (trial: AssemblyHost) => Awaitable<boolean>
  onPhase?: (phase: Phase) => Awaitable<void>
}
function diff(old: Plan, next: Plan): string[] {
  const result = new Set<string>()
  for (const id of new Set([...Object.keys(old.nodes), ...Object.keys(next.nodes)])) {
    if (digest(old.nodes[id] ?? null) !== digest(next.nodes[id] ?? null)) result.add(id)
  }
  for (const slot of new Set([...Object.keys(old.bindings), ...Object.keys(next.bindings)])) {
    const snapshot = (plan: Plan) => (plan.bindings[slot] ?? []).map(key =>
      [key, plan.contracts[plan.providers[key].contract]])
    if (digest(snapshot(old)) !== digest(snapshot(next))) {
      for (const plan of [old, next]) for (const key of plan.bindings[slot] ?? []) result.add(plan.providers[key].plugin)
    }
  }
  if (digest(old.scopes) !== digest(next.scopes)) {
    for (const id of [...Object.keys(old.nodes), ...Object.keys(next.nodes)]) result.add(id)
  }
  return [...result].sort()
}

export async function verifyExamples(old: Plan, trial: AssemblyHost): Promise<void> {
  check(trial.trial, 'DENIED')
  const next = trial.plan
  for (const [slot, keys] of Object.entries(old.bindings)) {
    const replacements = next.bindings[slot]
    if (!replacements?.length) continue
    const oldContract = old.contracts[old.providers[keys[0]].contract]
    if (oldContract.kind === 'pipeline') continue // coordinated step probes belong to the migration adapter
    for (const key of keys) {
      const replacement: string = oldContract.kind === 'single' ? replacements[0] : key
      if (!replacements.includes(replacement)) continue
      const current: Contract = next.contracts[next.providers[replacement].contract]
      check(current.kind === oldContract.kind, 'INCOMPATIBLE', slot)
      const contract = old.contracts[old.providers[key].contract]
      for (const [name, method] of Object.entries(contract.methods)) {
        const other = current.methods[name]
        check(other && (other.effect ?? 'pure') === (method.effect ?? 'pure') &&
          other.permission === method.permission && canonical(other.errors ?? []) === canonical(method.errors ?? []),
          'INCOMPATIBLE', slot)
        if ((other.effect ?? 'pure') !== 'pure') continue
        for (const example of method.examples ?? []) {
          const observed = await trial.invoke(slot, name, example.input, {key: replacement})
          check(canonical(observed) === canonical(example.output), 'INCOMPATIBLE', slot)
        }
      }
    }
  }
}

/** The same transaction domain contains the active pointer, revision clocks,
 * and the commit decision. Trial/plugin code is never called from a transaction. */
export class Publication {
  readonly #store: Store
  readonly #profile: string
  #busy = false

  constructor(store: Store, profileId: string) {
    this.#store = store
    this.#profile = profileId
  }
  initial(plan: Plan, dataGen: string): Pointer {
    check(plan.profileId === this.#profile && !!dataGen, 'INVALID_ARGUMENT')
    return this.#store.transaction(() => {
      const old = this.#store.get<Pointer>(ACTIVE, this.#profile)
      if (old) {
        check(old.digest === plan.digest && old.planRev === plan.planRev && old.dataGen === dataGen, 'REV_CONFLICT')
        return this.read()
      }
      check(!this.#store.entries<Migration>(HISTORY).some(([, row]) => row.proposal.expected.profileId === this.#profile),
        'RECOVERY_REQUIRED')
      const pointer = { profileId: this.#profile, planRev: plan.planRev, digest: plan.digest, dataGen, artifacts: artifacts(plan),
        referencesRev: 0, controlRev: 0, publishedBy: 'initial' }
      this.#store.set(ACTIVE, this.#profile, pointer)
      return freeze(pointer)
    })
  }
  read(): Pointer {
    const pointer = this.#store.get<Pointer>(ACTIVE, this.#profile)
    check(pointer && pointer.profileId === this.#profile && /^[a-f0-9]{64}$/.test(pointer.digest)
      && !!pointer.dataGen && Array.isArray(pointer.artifacts) &&
      pointer.artifacts.every(item => /^[a-f0-9]{64}$/.test(item)) &&
      Number.isSafeInteger(pointer.planRev) && pointer.planRev > 0
      && Number.isSafeInteger(pointer.controlRev) && pointer.controlRev >= 0
      && Number.isSafeInteger(pointer.referencesRev) && pointer.referencesRev >= 0, 'RECOVERY_REQUIRED')
    if (pointer.publishedBy !== 'initial') {
      const row = this.history(pointer.publishedBy)
      check(row && ['COMMITTED', 'VERIFIED'].includes(row.phase) &&
        row.proposal.candidate.digest === pointer.digest && row.proposal.candidate.dataGen === pointer.dataGen &&
        row.proposal.candidate.planRev === pointer.planRev &&
        digest(row.proposal.candidate.artifacts) === digest(pointer.artifacts) &&
        row.proposal.candidate.controlRev <= pointer.controlRev &&
        row.proposal.candidate.referencesRev <= pointer.referencesRev, 'RECOVERY_REQUIRED')
    }
    return freeze(pointer)
  }
  history(id: string): Migration | undefined {
    return this.#store.get<Migration>(HISTORY, JSON.stringify([this.#profile, id]))
  }
  #record(proposal: Proposal, phase: Phase): void {
    this.#store.set(HISTORY, JSON.stringify([this.#profile, proposal.id]), {proposal, phase})
  }
  /** Host-only after the approved retention period. Other references still block removal. */
  releaseRollback(id: string): void {
    this.#store.transaction(() => {
      const row = this.history(id)
      check(row?.phase === 'VERIFIED' && this.read().planRev >= row.proposal.candidate.planRev, 'REV_CONFLICT')
      this.#store.set(HISTORY, JSON.stringify([this.#profile, id]), {...row, rollbackReleased:true})
    })
  }
  discard(id: string): void {
    check(!this.#busy, 'BUSY')
    this.#store.transaction(() => {
      const row = this.history(id)
      check(row && this.read().publishedBy !== id && ['STAGED','FROZEN','MIGRATED','CANCELLED'].includes(row.phase),
        'REV_CONFLICT')
      this.#record(row.proposal, 'CANCELLED')
    })
  }
  /** Called in the same transaction as a reference or control-plane change.
   * Removing a reference increases the revision too, preventing ABA races. */
  references(): string[] { return this.#store.get<string[]>(REFERENCES, this.#profile) ?? [] }
  reference(key: string, present: boolean): void {
    this.#store.transaction(() => {
      const old = this.read()
      const set = new Set(this.references())
      if (set.has(key) === present) return
      if (present) set.add(key)
      else set.delete(key)
      this.#store.set(REFERENCES, this.#profile, [...set].sort())
      this.#store.set(ACTIVE, this.#profile, {...old, referencesRev: old.referencesRev + 1})
    })
  }
  controlChanged(): void {
    this.#store.transaction(() => {
      const old = this.read()
      this.#store.set(ACTIVE, this.#profile, {...old, controlRev: old.controlRev + 1})
    })
  }
  preview(current: Plan, next: Plan, dataGen: string): Proposal {
    check(!!dataGen && current.profileId === this.#profile && next.profileId === this.#profile, 'INVALID_ARGUMENT')
    return this.#store.transaction(() => {
      const expected = this.read()
      check(expected.digest === current.digest && next.planRev === expected.planRev + 1, 'REV_CONFLICT')
      const id = randomUUID()
      const candidate = {...expected, planRev: next.planRev, digest: next.digest, dataGen, publishedBy: id,
        artifacts: artifacts(next)}
      const changed = diff(current, next)
      const affected = [...new Set([...affectedBy(current, changed), ...affectedBy(next, changed)])].sort()
      const proposal = freeze({id, expected, candidate, changed, affected, references: this.references()})
      this.#record(proposal, 'STAGED')
      return proposal
    })
  }
  #move(proposal: Proposal, from: Phase, to: Phase): void {
    this.#store.transaction(() => {
      const row = this.history(proposal.id)
      check(row?.phase === from && digest(row.proposal) === digest(proposal), 'REV_CONFLICT')
      const expected = from === 'COMMITTED' ? proposal.candidate : proposal.expected
      const pointer = this.read()
      if (from === 'COMMITTED') check(pointer.publishedBy === proposal.id, 'REV_CONFLICT')
      else check(digest(pointer) === digest(expected) && digest(this.references()) === digest(proposal.references), 'REV_CONFLICT')
      if (to === 'COMMITTED') this.#store.set(ACTIVE, this.#profile, proposal.candidate)
      this.#record(proposal, to)
    })
  }

  /** Recovery does not infer the active generation from directory names or a successful probe. */
  async recover(build: (pointer: Pointer) => AssemblyHost): Promise<AssemblyHost> {
    const pointer = this.read()
    const host = build(pointer)
    check(!host.trial && host.plan.digest === pointer.digest && host.plan.profileId === this.#profile &&
      host.plan.planRev === pointer.planRev && digest(artifacts(host.plan)) === digest(pointer.artifacts) &&
      host.inspect().status === 'PLANNING', 'RECOVERY_REQUIRED')
    try {
      await host.start()
      check(host.status === 'SERVING' || host.status === 'DEGRADED', 'RECOVERY_REQUIRED')
      const finalPointer = this.read()
      check(digest(finalPointer) === digest(pointer), 'REV_CONFLICT')
      const row = this.history(pointer.publishedBy)
      if (row?.phase === 'COMMITTED' && host.status === 'SERVING') this.#move(row.proposal, 'COMMITTED', 'VERIFIED')
      return host
    } catch (error) {
      await host.stop()
      throw error
    }
  }

  /** Controlled restart. Candidate health never opens a live endpoint. The pointer is
   * written exactly once before starting the live destination. A lost reply can be
   * resolved by history(id) + recover(), even after a process restart. */
  async publish(old: AssemblyHost, input: Proposal, spec: AssemblySpec, options: SwitchOptions): Promise<AssemblyHost> {
    check(!this.#busy && !old.frozen && !old.preparing, 'BUSY')
    const proposal: Proposal = freeze(JSON.parse(canonical(input)) as Proposal)
    check(proposal.id === options.approvedId && proposal.candidate.publishedBy === proposal.id &&
      proposal.expected.profileId === this.#profile && proposal.candidate.profileId === this.#profile &&
      old.plan.profileId === this.#profile, 'DENIED')
    check(proposal.expected.digest === old.plan.digest, 'REV_CONFLICT')
    check(!old.trial && (old.status === 'SERVING' || old.status === 'DEGRADED'), 'NOT_READY')
    this.#busy = true
    let trial: AssemblyHost | undefined
    let guarded = false
    try {
      this.#store.transaction(() => {
        const staged = this.history(proposal.id)
        check(staged?.phase === 'STAGED' && digest(staged.proposal) === digest(proposal) &&
          digest(this.read()) === digest(proposal.expected), 'REV_CONFLICT')
      })
      const snapshot: AssemblySpec = JSON.parse(canonical(spec))
      const host = {...options.host, locked: old.plan.bindings}
      const live = {...options.live}
      const candidate = {...options.trial}
      if (options.signal) active(options.signal)
      old.prepareRestart()
      guarded = true
      await options.onPhase?.('STAGED')
      await old.waitForJobs(options.prepareMs ?? 180_000, options.signal)
      trial = new AssemblyHost(snapshot, candidate, host, true)
      check(trial.plan.digest === proposal.candidate.digest && trial.partitionId === old.partitionId, 'REV_CONFLICT')
      await trial.start()
      for (const id of trial.plan.batches.flat()) {
        if (!trial.inspect().plugins.find(p => p.id === id)?.ready) await trial.enable(id)
      }
      check(trial.status === 'SERVING', 'PROBE_FAILED')
      await verifyExamples(old.plan, trial)
      if (options.probe) check(await options.probe(trial), 'PROBE_FAILED')
      await trial.stop()
      check(!trial.inspect().unclean.length, 'CLEANUP_FAILED')
      trial = undefined

      // At a step boundary, refuse rather than silently discard long-running work.
      if (options.signal) active(options.signal)
      check(old.preparing && !old.activeCalls && !old.activeJobs && !old.inspect().unclean.length, 'BUSY')
      // A service change within the current data generation leaves other
      // branches available. A shared data migration must pause the entire group.
      old.freeze(proposal.expected.dataGen === proposal.candidate.dataGen ? proposal.affected : undefined)
      this.#move(proposal, 'STAGED', 'FROZEN')
      await options.onPhase?.('FROZEN')
      if (options.signal) active(options.signal)
      check(await options.verifyData(proposal) === true, 'MIGRATION_BLOCKED')
      this.#move(proposal, 'FROZEN', 'MIGRATED')
      await options.onPhase?.('MIGRATED')
      // Cancellation is effective until the atomic commit. Once published,
      // only recovery or a newly approved rollback can change that decision.
      if (options.signal) active(options.signal)
      old.seal()
      this.#move(proposal, 'MIGRATED', 'COMMITTED')
      await options.onPhase?.('COMMITTED')
      await old.stop()
      check(!old.inspect().unclean.length, 'RECOVERY_REQUIRED')
      const destination = await this.recover(() => new AssemblyHost(snapshot, live, host))
      if (destination.status === 'SERVING') {
        try { await options.onPhase?.('VERIFIED') }
        catch (error) { await destination.stop(); throw error }
      }
      return destination
    } catch (error) {
      const pointer = this.read()
      if (pointer.publishedBy === proposal.id) {
        await old.stop()
        throw new AssemblyError('RECOVERY_REQUIRED', proposal.id)
      }
      this.#store.transaction(() => {
        const row = this.history(proposal.id)
        if (row?.phase === 'STAGED' && error instanceof AssemblyError && error.code === 'BUSY') return
        if (row && ['STAGED', 'FROZEN', 'MIGRATED'].includes(row.phase) && digest(row.proposal) === digest(proposal)) {
          this.#record(proposal, 'CANCELLED')
        }
      })
      if (pointer.digest !== old.plan.digest) await old.stop()
      else if (guarded && (old.status === 'SERVING' || old.status === 'DEGRADED')) old.thaw()
      throw error
    } finally {
      await trial?.stop()
      this.#busy = false
    }
  }
}

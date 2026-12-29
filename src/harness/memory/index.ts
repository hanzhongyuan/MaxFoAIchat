import { harnessClass } from '../parts/index.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { analyzeSource, claim, comparisons, validId, validVersion } from './analysis.ts'
import { rankHybrid } from '../rag/index.ts'
import { type ScopeLedger, versionKey } from './ledger.ts'
import { MemoryView } from './view.ts'
import { MemoryError, requireMemory } from './types.ts'
import type {
  Coverage, ExtractionResult, MemoryAnalysisRun, MemoryCandidate, MemoryClaim, MemoryContext,
  MemoryInput, MemoryPolicy, MemoryReview, MemoryRevision, MemorySource, MemorySuggestion, ProposalOptions
} from './types.ts'

export * from './types.ts'
export { createMemoryModel, type MemoryModelOptions, type MemoryPhase } from './model.ts'
export type { MemoryManifest, MemoryTransfer, MemoryTransferPage } from './ledger.ts'
export { compareClaims } from './analysis.ts'

/** Other harness components consume this structural contract, never private storage. */
export type MemoryService = Pick<MemoryManager, 'list' | 'read' | 'history' | 'related'
  | 'search' | 'lookup' | 'pending' | 'propose' | 'edit' | 'amend' | 'requestDelete'
  | 'confirm' | 'reject' | 'basis' | 'revalidate' | 'extract' | 'expire' | 'changes' | 'snapshot' | 'restore'>

type Writes = Parameters<ScopeLedger['commit']>[1]
type ChangeKind = MemoryCandidate['kindOfChange']
type Decision = {
  candidateId: string, version: number, status: 'rejected' | 'confirmed',
  recordId: string, revision: number, at: number, actorId: string, deleted?: boolean
}
interface Job extends Coverage { token?: string, until?: number }
const generatedId = (kind: string, scope: string, operation: string) =>
  kind + '-' + createHash('sha256').update(JSON.stringify([scope, operation])).digest('hex')

/** One authoritative manager per host binding. The transport and application own identity,
 * encryption and confirmation authority. A memory never grants authority by itself. */
class BuiltinMemoryManager extends MemoryView {
  replace(ctx: MemoryContext, policy: MemoryPolicy) {
    this.replaceGeneration(ctx, policy)
    return new MemoryManager(this.store, policy)
  }

  #latest(ledger: ScopeLedger, id: string) {
    const v = ledger.get<number>('current', id)
    return v && ledger.get<MemoryRevision>('versions', versionKey(id, v))
  }

  #sources(ctx: MemoryContext, item: MemoryClaim) {
    for (const s of item.sources) {
      this.check(ctx, 'source', ctx.scopeId, s.id)
      requireMemory((s.expiresAt ?? Infinity) > this.now()
        && (this.ledger(ctx.scopeId).get<number>('sourceVersion', s.id) ?? s.version) === s.version
        && (!this.policy.verifyEvidence || this.policy.verifyEvidence(ctx, s)), 'changed')
    }
    requireMemory(!this.policy.understands || this.policy.understands(item), 'incompatible')
    if (item.endConditionRef) requireMemory(this.policy.condition?.(ctx, item.endConditionRef) === 'open', 'changed')
  }

  #checkRelations(ctx: MemoryContext, ledger: ScopeLedger, id: string, item: MemoryClaim) {
    const ancestors = new Set<string>([id])
    const visit = (source: MemoryClaim) => {
      for (const link of source.relations) {
        requireMemory(!ancestors.has(link.id), 'conflict')
        requireMemory(this.readable(ctx, ledger, link.id), 'denied')
        const target = this.#latest(ledger, link.id)
        requireMemory(target && target.version === link.version, 'changed')
        if (link.kind === 'related') continue
        if (link.kind === 'exception' || link.kind === 'replaces') {
          requireMemory(target.strength !== 'locked', 'conflict')
        }
        ancestors.add(link.id)
        visit(target)
        ancestors.delete(link.id)
      }
    }
    visit(item)
  }

  #peers(ctx: MemoryContext, ledger: ScopeLedger, id: string) {
    const peers: (MemoryCandidate | MemoryRevision)[] = []
    for (const other of ledger.heads()) {
      if (other !== id && this.readable(ctx, ledger, other)) {
        const latest = this.#latest(ledger, other)
        if (latest) peers.push(latest)
      }
    }
    for (const p of ledger.list<MemoryCandidate>('pending')) {
      if (p.recordId !== id && p.kindOfChange !== 'delete'
        && this.allowed(ctx, 'review', ctx.scopeId, p.recordId) && this.readable(ctx, ledger, p.recordId)) {
        peers.push(p)
      }
    }
    return peers
  }

  #impact(ledger: ScopeLedger, id: string) {
    const affected = new Set<string>([id])
    const revisions = ledger.list<MemoryRevision>('versions')
    // Transitive dependency closure includes excerpts with no direct citation of the original.
    let previous = 0
    while (previous !== affected.size) {
      previous = affected.size
      for (const r of revisions) {
        if (r.relations.some(link => link.kind === 'derived' && affected.has(link.id))) affected.add(r.id)
      }
    }
    const pendingVersions = ledger.list<MemoryCandidate>('pending')
      .filter(c => c.kindOfChange !== 'delete' && (affected.has(c.recordId)
        || c.relations.some(link => affected.has(link.id))))
      .map((c): [string, number] => [c.id, c.version]).sort(([a], [b]) => a.localeCompare(b))
    return { revisions: revisions.filter(r => affected.has(r.id)).length,
      dependents: [...affected].filter(other => other !== id).sort(),
      pending: pendingVersions.map(([id]) => id), pendingVersions }
  }

  #offer(ctx: MemoryContext, kindOfChange: ChangeKind, input: MemoryInput, baseVersion: number,
    options: ProposalOptions, id?: string): MemoryCandidate {
    const ledger = this.active(ctx, 'propose', id)
    const operation = options.operationId ?? randomUUID()
    requireMemory(validId(operation))
    if (options.originId !== undefined) {
      requireMemory(validId(options.originId) && !ledger.get('blocked', options.originId), 'denied')
    }
    const reviewed = new Set<string>()
    const reviews = options.reviews?.map(({ id: peer, version, kind }): MemoryReview => {
      requireMemory(validId(peer) && validVersion(version) && !reviewed.has(peer)
        && ['equivalent', 'conflict', 'supplement', 'exception', 'unclear', 'unrelated'].includes(kind))
      requireMemory(this.readable(ctx, ledger, peer) && ledger.get('current', peer) === version, 'changed')
      reviewed.add(peer)
      return { id: peer, version, kind }
    })
    const recordId = id ?? generatedId('memory', ctx.scopeId, operation)
    const candidateId = generatedId('candidate', ctx.scopeId, operation)
    requireMemory(this.readable(ctx, ledger, recordId), 'denied')
    if (kindOfChange === 'delete') this.check(ctx, 'delete', ctx.scopeId, recordId)
    const current = this.#latest(ledger, recordId)
    const item = claim(input)
    const existing = ledger.get<MemoryCandidate>('pending', candidateId)
    if (existing) {
      requireMemory(existing.proposedBy === ctx.actorId && existing.recordId === recordId
        && existing.baseVersion === baseVersion && existing.kindOfChange === kindOfChange
        && isDeepStrictEqual(existing.reviews ?? [], reviews ?? [])
        && isDeepStrictEqual(claim(existing), item), 'changed')
      return this.redact(ctx, existing)
    }
    requireMemory(!ledger.get('decision', candidateId), 'changed')
    requireMemory((current ? current.version : 0) === baseVersion, 'changed')
    if (kindOfChange !== 'delete') {
      this.#sources(ctx, item)
      this.#checkRelations(ctx, ledger, recordId, item)
    }
    const pending = ledger.list<MemoryCandidate>('pending')
    if (!options.operationId && !options.originId) {
      const duplicate = pending.find(p => p.proposedBy === ctx.actorId && (p.recordId === recordId || !id)
        && p.kindOfChange === kindOfChange && p.baseVersion === baseVersion && isDeepStrictEqual(claim(p), item)
        && (kindOfChange !== 'delete' || isDeepStrictEqual(this.#impact(ledger, recordId), p.impact)))
      if (duplicate && this.readable(ctx, ledger, duplicate.recordId)) return this.redact(ctx, duplicate)
    }
    const candidate: MemoryCandidate = {
      ...item, id: candidateId, version: 1, recordId, baseVersion,
      scopeId: ctx.scopeId, kindOfChange, status: 'pending', confirmed: false,
      proposedAt: this.now(), proposedBy: ctx.actorId,
      comparisons: kindOfChange === 'delete' ? [] : comparisons(item, this.#peers(ctx, ledger, recordId)),
      ...(reviews?.length ? { reviews } : {}),
      ...(kindOfChange === 'delete' ? { impact: this.#impact(ledger, recordId) } : {})
    }
    const writes: Writes = [['pending', candidate.id, candidate]]
    if (kindOfChange !== 'delete') {
      const lineage = new Set(ledger.get<string[]>('lineage', recordId) ?? [])
      for (const s of item.sources) lineage.add(s.id)
      if (options.originId) {
        lineage.add(options.originId)
        writes.push(['processed', options.originId, true])
      }
      if (lineage.size) writes.push(['lineage', recordId, [...lineage]])
    }
    ledger.commit({ action: 'proposal', id: candidate.id, version: 1, time: candidate.proposedAt }, writes)
    return this.redact(ctx, candidate)
  }

  propose(ctx: MemoryContext, input: MemoryInput, options: ProposalOptions = {}) {
    return this.store.transaction(() => this.#offer(ctx, 'add', input, 0, options))
  }

  #baseline(ctx: MemoryContext, id: string, version: number): MemoryRevision {
    const ledger = this.active(ctx, 'propose', id)
    requireMemory(this.readable(ctx, ledger, id), 'denied')
    const current = this.#latest(ledger, id)
    requireMemory(current && current.version === version, 'changed')
    return current
  }

  edit(ctx: MemoryContext, id: string, version: number, patch: Partial<MemoryInput>, options: ProposalOptions = {}) {
    return this.store.transaction(() => {
      const base = this.#baseline(ctx, id, version)
      const changed = patch.text !== undefined && patch.text !== base.text
      // A user's new assertion is not proof that the earlier speaker said the new text.
      const overrides = changed ? { value: undefined, unit: undefined, operator: undefined, sources: [] } : {}
      const item = { ...claim(base), ...overrides, validFrom: undefined, ...patch }
      return this.#offer(ctx, 'edit', item, version, options, id)
    })
  }

  requestDelete(ctx: MemoryContext, id: string, version: number, options: ProposalOptions = {}) {
    return this.store.transaction(() =>
      this.#offer(ctx, 'delete', this.#baseline(ctx, id, version), version, options, id))
  }

  /** Explicitly scheduled by a host authorized for retention. Never expire long-term
   * history by inference, or destroy a dependent with a separate retention decision. */
  expire(ctx: MemoryContext) {
    return this.store.transaction(() => {
      const ledger = this.active(ctx, 'expire')
      const expired: string[] = [], held: string[] = [], rejected: string[] = []
      const time = this.now()
      const ended = (row: MemoryClaim) => row.retention === 'short'
        && ((row.validUntil ?? Infinity) <= time || !!row.endConditionRef
          && this.policy.condition?.(ctx, row.endConditionRef) === 'ended')
      for (const draft of ledger.list<MemoryCandidate>('pending')) {
        if (draft.kindOfChange === 'delete' || !this.readable(ctx, ledger, draft.recordId)
          || !this.allowed(ctx, 'expire', ctx.scopeId, draft.recordId)) continue
        if (ended(draft) || draft.sources.some(s => (s.expiresAt ?? Infinity) <= time)) {
          this.reject(ctx, draft.id, draft.version)
          rejected.push(draft.id)
        }
      }
      for (const id of ledger.heads()) {
        if (!this.readable(ctx, ledger, id) || !this.allowed(ctx, 'expire', ctx.scopeId, id)) continue
        const row = this.#latest(ledger, id)
        if (!row || !ended(row)) continue
        const impact = this.#impact(ledger, id)
        if (impact.dependents.length || impact.pending.length || !ledger.versions(id).every(ended)) {
          held.push(id)
          continue
        }
        const plan = this.requestDelete(ctx, id, row.version)
        this.confirm(ctx, plan.id, plan.version)
        expired.push(id)
      }
      return { expired, rejected, held }
    })
  }

  amend(ctx: MemoryContext, id: string, version: number, patch: Partial<MemoryInput>) {
    return this.store.transaction(() => {
      const ledger = this.active(ctx, 'review', id)
      const c = ledger.get<MemoryCandidate>('pending', id)
      requireMemory(c && c.version === version && c.kindOfChange !== 'delete', 'changed')
      this.check(ctx, 'propose', ctx.scopeId, c.recordId)
      requireMemory(this.readable(ctx, ledger, c.recordId), 'denied')
      requireMemory(patch.text === undefined || validId(patch.text))
      const changed = patch.text !== undefined && patch.text.trim() !== c.text
      const value = claim({ ...claim(c), ...(changed
        ? { value: undefined, unit: undefined, operator: undefined, sources: [] } : {}), ...patch })
      this.#sources(ctx, value)
      this.#checkRelations(ctx, ledger, c.recordId, value)
      const reviews: MemoryReview[] = []
      const addConflict = (recordId: string, recordVersion: number) => {
        if (!reviews.some(r => r.kind === 'conflict' && r.id === recordId && r.version === recordVersion)) {
          reviews.push({ id: recordId, version: recordVersion, kind: 'conflict' })
        }
      }
      for (const review of c.reviews ?? []) {
        if (review.kind === 'conflict') addConflict(review.id, review.version)
        else if (!changed) reviews.push(review)
      }
      for (const item of c.comparisons ?? []) {
        if (!item.pending && item.kind === 'conflict') addConflict(item.id, item.version)
      }
      const next: MemoryCandidate = {
        ...value, id, version: version + 1, scopeId: c.scopeId, recordId: c.recordId,
        baseVersion: c.baseVersion, confirmed: false, proposedBy: ctx.actorId, proposedAt: this.now(),
        status: 'pending', kindOfChange: c.kindOfChange,
        ...(reviews.length ? { reviews } : {}),
        comparisons: comparisons(value, this.#peers(ctx, ledger, c.recordId))
      }
      ledger.commit({ action: 'proposal', id, version: next.version, time: next.proposedAt },
        [['pending', id, next]])
      return this.redact(ctx, next)
    })
  }

  reject(ctx: MemoryContext, id: string, version: number) {
    return this.store.transaction(() => {
      const ledger = this.active(ctx, 'review', id)
      const prior = ledger.get<Decision>('decision', id)
      if (prior) {
        requireMemory(prior.status === 'rejected' && prior.version === version
          && prior.actorId === ctx.actorId, 'changed')
        return prior
      }
      const c = ledger.get<MemoryCandidate>('pending', id)
      requireMemory(c && c.version === version, 'changed')
      requireMemory(this.readable(ctx, ledger, c.recordId), 'denied')
      if (c.proposedBy !== ctx.actorId) this.check(ctx, 'confirm', ctx.scopeId, c.recordId)
      const decision: Decision = { candidateId: id, version, status: 'rejected', recordId: c.recordId,
        revision: c.baseVersion, at: this.now(), actorId: ctx.actorId }
      ledger.commit({ action: 'reject', id, version, time: decision.at },
        [['pending', id, null], ['decision', id, decision]])
      return decision
    })
  }

  #tombstone(ctx: MemoryContext, d: Decision): MemoryRevision {
    return { ...claim({ text: '已删除' }), scopeId: ctx.scopeId, id: d.recordId,
      version: d.revision, previousVersion: d.revision - 1, confirmed: true, recordedAt: d.at,
      confirmedBy: d.actorId, candidateId: d.candidateId, deleted: true }
  }

  #erase(ctx: MemoryContext, ledger: ScopeLedger, c: MemoryCandidate, d: Decision, writes: Writes) {
    this.check(ctx, 'delete', ctx.scopeId, d.recordId)
    const impact = this.#impact(ledger, d.recordId)
    requireMemory(isDeepStrictEqual(impact, c.impact), 'changed')
    const ids = new Set([d.recordId, ...impact.dependents])
    for (const id of ids) {
      this.check(ctx, 'delete', ctx.scopeId, id)
      const history = ledger.versions(id)
      for (const origin of ledger.get<string[]>('lineage', id) ?? []) writes.push(['blocked', origin, true])
      writes.push(['lineage', id, null])
      for (const row of history) {
        writes.push(['versions', versionKey(id, row.version), null])
        // Block the entire source for future automatic passes, including contextual rereads.
        // No deleted text, preference hash or sub-clause position is kept in the exclusion set.
        for (const source of row.sources) writes.push(['blocked', source.id, true])
      }
      writes.push(['current', id, null], ['deleted', id, history.length + 1])
    }
    for (const candidate of ledger.list<MemoryCandidate>('pending')) {
      if (ids.has(candidate.recordId) || impact.pending.includes(candidate.id)) {
        writes.push(['pending', candidate.id, null])
      }
    }
    ledger.commit({ action: 'delete', id: d.recordId, version: d.revision, time: d.at }, writes)
    this.clearStaged(ctx.scopeId)
    return this.#tombstone(ctx, d)
  }

  confirm(ctx: MemoryContext, id: string, version: number): MemoryRevision {
    return this.store.transaction(() => {
      const ledger = this.active(ctx, 'confirm')
      const previous = ledger.get<Decision>('decision', id)
      if (previous) {
        requireMemory(previous.version === version && previous.status === 'confirmed'
          && previous.actorId === ctx.actorId, 'changed')
        this.check(ctx, 'confirm', ctx.scopeId, previous.recordId)
        if (previous.deleted) {
          this.check(ctx, 'delete', ctx.scopeId, previous.recordId)
          return this.#tombstone(ctx, previous)
        }
        requireMemory(this.readable(ctx, ledger, previous.recordId), 'denied')
        const row = ledger.get<MemoryRevision>('versions', versionKey(previous.recordId, previous.revision))
        requireMemory(row, 'changed')
        return this.redact(ctx, row)
      }
      const c = ledger.get<MemoryCandidate>('pending', id)
      requireMemory(c && c.version === version, 'changed')
      this.check(ctx, 'confirm', ctx.scopeId, c.recordId)
      requireMemory(this.readable(ctx, ledger, c.recordId), 'denied')
      requireMemory((ledger.get<number>('current', c.recordId) ?? 0) === c.baseVersion, 'changed')
      const d: Decision = {
        candidateId: id, version, status: 'confirmed', recordId: c.recordId,
        revision: c.baseVersion + 1, at: this.now(), actorId: ctx.actorId,
        deleted: c.kindOfChange === 'delete'
      }
      const writes: Writes = [['pending', id, null], ['decision', id, d]]
      if (d.deleted) return this.#erase(ctx, ledger, c, d, writes)
      this.#sources(ctx, c)
      this.#checkRelations(ctx, ledger, c.recordId, c)
      const replacements = c.relations.filter(link => link.kind === 'replaces')
      if (replacements.length) {
        for (const other of ledger.heads()) {
          if (other === c.recordId) continue
          const latest = this.#latest(ledger, other)
          if (latest && latest.relations.some(link => link.kind === 'replaces' && replacements.some(
            target => target.id === link.id && target.version === link.version
          ))) requireMemory(false, 'changed')
        }
      }
      const current = comparisons(c, this.#peers(ctx, ledger, c.recordId))
      for (const review of c.reviews ?? []) {
        requireMemory(this.readable(ctx, ledger, review.id)
          && ledger.get('current', review.id) === review.version, 'changed')
        requireMemory(review.kind !== 'conflict' || c.relations.some(link =>
          link.id === review.id && (link.kind === 'replaces' || link.kind === 'exception')), 'conflict')
      }
      requireMemory(!current.some(x => !x.pending && x.kind === 'conflict'), 'conflict')
      const applicable = (items: typeof current) => items.filter(p => !p.pending && p.kind !== 'equivalent')
      requireMemory(isDeepStrictEqual(applicable(current), applicable(c.comparisons)), 'changed')
      const row: MemoryRevision = {
        ...claim(c), scopeId: c.scopeId, id: c.recordId, version: d.revision,
        previousVersion: c.baseVersion, confirmed: true, recordedAt: d.at,
        confirmedBy: ctx.actorId, candidateId: c.id
      }
      writes.push(['current', row.id, row.version], ['versions', versionKey(row.id, row.version), row])
      ledger.commit({ action: 'revision', id: row.id, version: row.version, time: d.at }, writes)
      return this.redact(ctx, row)
    })
  }

  /** Apply an explicit, monotone withdrawal independently of any in-flight data pages. */
  revoke(ctx: MemoryContext, id: string) {
    this.store.transaction(() => {
      this.check(ctx, 'sync', ctx.scopeId, id)
      const ledger = this.ledger(ctx.scopeId)
      if (ledger.get('revoked', id)) return
      ledger.commit({ action: 'revoke', id, version: ledger.get<number>('current', id) ?? 0, time: this.now() },
        [['revoked', id, true]])
      this.clearStaged(ctx.scopeId)
    })
  }

  sourceState(ctx: MemoryContext, originId: string): 'excluded' | 'processed' | 'new' {
    requireMemory(validId(originId))
    const ledger = this.active(ctx, 'extract', originId)
    if (!this.allowed(ctx, 'source', ctx.scopeId, originId) || ledger.get('blocked', originId)
      || ledger.held) return 'excluded'
    if (ledger.get('processed', originId)) return 'processed'
    const version = ledger.get<number>('sourceVersion', originId)
    if (!version) return 'new'
    const job = ledger.get<Job>('coverage', versionKey(originId, version))
    if (job?.reason === 'uncertain' || job?.status === 'running' && (job.until ?? 0) > this.now()) return 'excluded'
    return job?.status === 'processed' ? 'processed' : 'new'
  }

  completeSource(ctx: MemoryContext, originId: string) {
    this.store.transaction(() => {
      if (this.sourceState(ctx, originId) !== 'new') return
      this.ledger(ctx.scopeId).commit({ action: 'coverage', id: originId, version: 1, time: this.now() },
        [['processed', originId, true]])
    })
  }

  /** Only an authorized human decision can release an unknown model outcome for a new attempt. */
  permitRetry(ctx: MemoryContext, sourceId: string, version: number) {
    this.store.transaction(() => {
      const ledger = this.active(ctx, 'confirm', sourceId)
      const key = versionKey(sourceId, version)
      const previous = ledger.get<Job>('coverage', key)
      requireMemory(previous?.reason === 'uncertain' && !ledger.get('blocked', sourceId)
        && ledger.get('sourceVersion', sourceId) === version, 'changed')
      ledger.commit({ action: 'coverage', id: sourceId, version, time: this.now() }, [['coverage', key, null]])
    })
  }

  #checkEvidence(ctx: MemoryContext, ledger: ScopeLedger, id: string, version: number) {
    this.active(ctx, 'extract', id)
    this.check(ctx, 'source', ctx.scopeId, id)
    if (this.policy.analyze || this.policy.compare) this.check(ctx, 'model', ctx.scopeId, id)
    requireMemory(!ledger.get('blocked', id) && !ledger.held
      && (ledger.get<number>('sourceVersion', id) ?? version) <= version, 'denied')
  }

  async #analyze(ctx: MemoryContext, s: MemorySource, runId: string, guard: () => void) {
    const ledger = this.active(ctx, 'extract', s.id)
    const support: MemorySource[] = []
    const check = () => {
      guard()
      for (const item of [s, ...support]) {
        this.#checkEvidence(ctx, ledger, item.id, item.version)
        requireMemory((item.expiresAt ?? Infinity) > this.now(), 'denied')
        if (this.policy.verifyEvidence) requireMemory(this.policy.verifyEvidence(ctx, {
          id: item.id, version: item.version, speaker: item.speaker,
          from: 0, to: item.text.length, expiresAt: item.expiresAt
        }), 'changed')
      }
    }
    check()
    for (const ref of s.contextRefs ?? []) {
      requireMemory(validId(ref.id) && ref.id !== s.id && validVersion(ref.version))
      // Filter before resolving. A blocked earlier paragraph is never even read.
      this.#checkEvidence(ctx, ledger, ref.id, ref.version)
      const earlier = this.policy.resolveSource?.(ctx, ref.id, ref.version)
      requireMemory(earlier && earlier.id === ref.id && earlier.version === ref.version
        && validId(earlier.speaker) && validId(earlier.text) && !earlier.contextRefs?.length
        && (!earlier.kind || earlier.kind === 'original'), 'denied')
      support.push(Object.freeze({ id: earlier.id, version: earlier.version, text: earlier.text,
        speaker: earlier.speaker, expiresAt: earlier.expiresAt }))
    }
    check()
    const run: MemoryAnalysisRun = { operationId: runId, context: ctx, check, support }
    const original = { id: s.id, version: s.version, speaker: s.speaker, text: s.text, expiresAt: s.expiresAt }
    const claims = await analyzeSource(original, this.policy, run)
    check()
    const choices: { item: MemoryClaim, reviews: MemoryReview[] }[] = []
    for (const item of claims) {
      const reviews: MemoryReview[] = []
      if (this.policy.compare) {
        const visible = this.list(ctx).filter(peer => peer.scopeId === ctx.scopeId
          && this.allowed(ctx, 'model', ctx.scopeId, peer.id))
        const matches = rankHybrid(visible, item.text, { limit: 6, embed: this.policy.embed })
        const ids = new Set(matches.map(r => r.id))
        for (const peer of visible) {
          if (!ids.has(peer.id) && (peer.topic !== item.topic || item.topic === 'general')) continue
          const verify = () => {
            check()
            this.check(ctx, 'model', ctx.scopeId, peer.id)
            requireMemory(this.read(ctx, peer.id)?.version === peer.version
              && ledger.get('current', peer.id) === peer.version, 'changed')
          }
          verify()
          const kind = await this.policy.compare({ proposed: item.text, existing: peer.text }, {
            ...run, operationId: generatedId('review', runId, JSON.stringify([choices.length, peer.id, peer.version])),
            check: verify, support: []
          })
          verify()
          reviews.push({ id: peer.id, version: peer.version, kind })
        }
      }
      choices.push({ item, reviews })
    }
    check()
    return choices
  }

  /** Preview for an application that publishes signed proposals through its own ordered feed.
   * A read-only preview carries no authority and does not save drafts on its own. */
  async analyze(ctx: MemoryContext, source: MemorySource): Promise<MemorySuggestion[]> {
    ctx = structuredClone(ctx)
    const s = structuredClone(source)
    requireMemory(validId(s.id) && validVersion(s.version) && validId(s.speaker) && validId(s.text))
    if ((s.kind && s.kind !== 'original') || this.sourceState(ctx, s.id) !== 'new') return []
    const guard = () => requireMemory(this.sourceState(ctx, s.id) === 'new', 'changed')
    // Each explicit request may retry a failed analysis. Retries inside that request
    // keep the same opaque work ID and the model transport deduplicates each phase.
    const rows = await this.#analyze(ctx, s, randomUUID(), guard)
    guard()
    return rows.map(({ item, reviews }) => ({ text: item.text, topic: item.topic, kind: item.kind, reviews }))
  }

  async extract(ctx: MemoryContext, sources: readonly MemorySource[]): Promise<ExtractionResult> {
    ctx = structuredClone(ctx)
    const ledger = this.active(ctx, 'extract')
    const lease = this.policy.analysisLeaseMs ?? 600000
    requireMemory(validVersion(lease))
    const coverage: Coverage[] = []
    const candidates: MemoryCandidate[] = []
    for (const original of sources) {
      const s = structuredClone(original)
      requireMemory(validId(s.id) && validVersion(s.version) && validId(s.speaker) && typeof s.text === 'string')
      requireMemory((s.stream === undefined && s.position === undefined)
        || (validId(s.stream) && s.position && validVersion(s.position)))
      const base = { sourceId: s.id, version: s.version, candidates: [] as string[] }
      const check = () => {
        this.active(ctx, 'extract', s.id)
        this.check(ctx, 'source', ctx.scopeId, s.id)
        if (this.policy.analyze || this.policy.compare) this.check(ctx, 'model', ctx.scopeId, s.id)
        requireMemory(!ledger.get('blocked', s.id) && !ledger.held && (s.expiresAt ?? Infinity) > this.now(), 'denied')
        const job = ledger.get<Job>('coverage', key)
        requireMemory(job?.token === token && (job.until ?? 0) > this.now(), 'changed')
        if (s.stream) requireMemory((ledger.get<number>('watermark', s.stream) ?? 0) + 1 === s.position, 'changed')
      }
      const permitted = this.allowed(ctx, 'source', ctx.scopeId, s.id)
        && this.allowed(ctx, 'extract', ctx.scopeId, s.id)
      if ((s.kind && s.kind !== 'original') || !permitted || ledger.get('blocked', s.id)
        || ledger.held || ledger.get('processed', s.id) || (s.expiresAt ?? Infinity) <= this.now()) {
        // An explicitly excluded, authorized position is covered. Do not let a
        // progress or summary entry stall every subsequent message in the feed.
        if (permitted && !ledger.held && s.stream && s.position) {
          const { stream, position } = s
          this.store.transaction(() => {
            if ((ledger.get<number>('watermark', stream) ?? 0) + 1 === position) {
              ledger.commit({ action: 'coverage', id: s.id, version: s.version, time: this.now() },
                [['watermark', stream, position]])
            }
          })
        }
        coverage.push({ ...base, status: 'excluded', reason: 'restricted' })
        continue
      }
      const key = versionKey(s.id, s.version)
      const token = randomUUID()
      const commit = (job: Job) => {
        // No ordered source-to-candidate map survives. Replays use source coverage only.
        const writes: Writes = [['coverage', key, { ...job, candidates: [] }], ['sourceVersion', s.id, s.version]]
        if (s.stream && job.status === 'processed') writes.push(['watermark', s.stream, s.position])
        ledger.commit({ action: 'coverage', id: s.id, version: s.version, time: this.now() }, writes)
      }
      const prior = this.store.transaction(() => {
        if (s.stream && s.position) {
          const watermark = ledger.get<number>('watermark', s.stream) ?? 0
          if (s.position <= watermark) return { ...base, status: 'excluded', reason: 'changed' } as Coverage
          if (s.position !== watermark + 1) return { ...base, status: 'incomplete', reason: 'gap' } as Coverage
        }
        if ((ledger.get<number>('sourceVersion', s.id) ?? 0) > s.version) {
          return { ...base, status: 'excluded', reason: 'changed' } as Coverage
        }
        const job = ledger.get<Job>('coverage', key)
        if (job?.status === 'processed' || job?.status === 'excluded' || job?.reason === 'uncertain') return job
        if (job?.status === 'running' && (job.until ?? 0) > this.now()) {
          return { ...base, status: 'running', reason: 'busy' } as Coverage
        }
        commit({ ...base, status: 'running', token, until: this.now() + lease })
      })
      if (prior) {
        coverage.push(prior)
        continue
      }
      try {
        check()
        const claims = await this.#analyze(ctx, s, token, check)
        const result = this.store.transaction(() => {
          check()
          const job = ledger.get<Job>('coverage', key)
          requireMemory(job?.token === token && (job.until ?? 0) > this.now()
            && ledger.get('sourceVersion', s.id) === s.version, 'changed')
          for (const ref of s.contextRefs ?? []) this.#checkEvidence(ctx, ledger, ref.id, ref.version)
          const rows = claims.map(({ item, reviews }) => this.#offer(ctx, 'add', item, 0, { reviews }))
          const entry: Coverage = { ...base, status: 'processed', candidates: rows.map(r => r.id) }
          commit(entry)
          return { entry, rows }
        })
        candidates.push(...result.rows)
        coverage.push(result.entry)
      } catch (error) {
        if (error instanceof MemoryError && error.code === 'stale') throw error
        const entry: Coverage = { ...base, status: 'incomplete', reason: error instanceof MemoryError
          ? error.code === 'changed' || error.code === 'uncertain' ? error.code : 'unverified' : 'unavailable' }
        this.store.transaction(() => {
          if (this.allowed(ctx, 'extract') && !ledger.held && ledger.get<Job>('coverage', key)?.token === token
            && ledger.get('sourceVersion', s.id) === s.version) commit(entry)
        })
        coverage.push(entry)
      }
    }
    return { candidates, coverage }
  }
}

export type MemoryManager = BuiltinMemoryManager
export const MemoryManager = harnessClass('MemoryManager', BuiltinMemoryManager, import.meta.url)

import { harnessClass } from '../parts/index.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Store } from '../../kernel/store/index.ts'
import { rankHybrid } from '../rag/index.ts'
import { compareClaims, validId } from './analysis.ts'
import { manifestOf, ScopeLedger, type MemoryManifest, type MemoryTransfer, type MemoryTransferPage } from './ledger.ts'
import { requireMemory } from './types.ts'
import type {
  MemoryAction, MemoryBasis, MemoryCandidate, MemoryChange, MemoryContext, MemoryPolicy,
  MemoryRevision, MemoryScope, ReadOptions
} from './types.ts'

const bindings = 'harness.memory.binding'

/** Public reads are assembled from current authoritative rows. No cache can grant access. */
class BuiltinMemoryView {
  protected readonly store: Store
  protected readonly policy: MemoryPolicy
  readonly #generation: number
  // Uncommitted pages are intentionally non-durable. A restart requests the batch again.
  readonly #staging = new Map<string, {
    manifest: MemoryManifest, pages: number, rows: Map<number, MemoryTransfer['rows']>
  }>()

  constructor(store: Store, policy: MemoryPolicy = { authorize: () => false }) {
    this.store = store
    this.policy = policy
    this.#generation = store.get<number>(bindings, 'generation') ?? 0
  }

  protected now() {
    const n = this.policy.now?.() ?? Date.now()
    requireMemory(Number.isSafeInteger(n))
    return n
  }

  protected ledger(id: string) { return new ScopeLedger(this.store, id) }

  protected clearStaged(scopeId: string) { this.#staging.delete(scopeId) }

  protected allowed(ctx: MemoryContext, action: MemoryAction, scope = ctx.scopeId, id?: string) {
    requireMemory(this.#generation === (this.store.get<number>(bindings, 'generation') ?? 0), 'stale')
    return validId(ctx.actorId) && validId(ctx.purpose) && validId(ctx.scopeId) && validId(scope)
      && this.policy.authorize(ctx, action, scope, id) === true
  }

  protected check(ctx: MemoryContext, action: MemoryAction, scope = ctx.scopeId, id?: string) {
    requireMemory(this.allowed(ctx, action, scope, id), 'denied')
  }

  protected scope(id: string) { return this.ledger(id).get<MemoryScope>('scope', id) }

  protected active(ctx: MemoryContext, action: MemoryAction, id?: string) {
    this.check(ctx, action, ctx.scopeId, id)
    const s = this.scope(ctx.scopeId)
    requireMemory(s?.active, 'denied')
    return this.ledger(s.scopeId)
  }

  #checkParent(ctx: MemoryContext, s: MemoryScope) {
    const seen = new Set([s.scopeId])
    let id = s.parentScopeId
    while (id !== undefined) {
      this.check(ctx, 'inherit', id)
      const ancestor = this.scope(id)
      requireMemory(!seen.has(id) && ancestor?.active && ancestor.namespaceId === s.namespaceId)
      seen.add(id)
      id = ancestor.parentScopeId
    }
  }

  ensureScope(ctx: MemoryContext, opts: { namespaceId?: string, parentScopeId?: string } = {}): MemoryScope {
    return this.store.transaction(() => {
      this.check(ctx, 'scope')
      const current = this.scope(ctx.scopeId)
      if (current) {
        requireMemory((opts.namespaceId === undefined || opts.namespaceId === current.namespaceId)
          && (opts.parentScopeId === undefined || opts.parentScopeId === current.parentScopeId), 'changed')
        return current
      }
      const scope: MemoryScope = {
        scopeId: ctx.scopeId, namespaceId: opts.namespaceId ?? 'default',
        parentScopeId: opts.parentScopeId, version: 1, active: true
      }
      requireMemory(validId(scope.namespaceId))
      this.#checkParent(ctx, scope)
      this.#saveScope(scope)
      return scope
    })
  }

  reviseScope(ctx: MemoryContext, version: number, change: { parentScopeId?: string | null, active?: boolean }) {
    return this.store.transaction(() => {
      this.check(ctx, 'scope')
      const s = this.scope(ctx.scopeId)
      requireMemory(s && s.version === version, 'changed')
      if (change.parentScopeId !== undefined) s.parentScopeId = change.parentScopeId ?? undefined
      if (change.active !== undefined) {
        requireMemory(typeof change.active === 'boolean')
        s.active = change.active
      }
      this.#checkParent(ctx, s)
      ++s.version
      this.#saveScope(s)
      return s
    })
  }

  #saveScope(s: MemoryScope) {
    this.ledger(s.scopeId).commit({ action: 'scope', id: s.scopeId, version: s.version, time: this.now() },
      [['scope', s.scopeId, s]])
  }

  #paths(ctx: MemoryContext) {
    this.active(ctx, 'read')
    const current = this.scope(ctx.scopeId)!
    const paths = new Map<string, 'direct' | 'ancestor' | 'attached'>([[ctx.scopeId, 'direct']])
    let id = current.parentScopeId
    while (id && !paths.has(id) && this.allowed(ctx, 'inherit', id) && this.allowed(ctx, 'read', id)) {
      const parent = this.scope(id)
      if (!parent?.active || parent.namespaceId !== current.namespaceId) break
      paths.set(id, 'ancestor')
      id = parent.parentScopeId
    }
    for (const extra of ctx.extraScopes ?? []) {
      if (!paths.has(extra) && this.allowed(ctx, 'attach', extra) && this.allowed(ctx, 'read', extra)
        && this.scope(extra)?.active) paths.set(extra, 'attached')
    }
    return paths
  }

  protected readable(ctx: MemoryContext, ledger: ScopeLedger, id: string, scope = ctx.scopeId) {
    return !ledger.held?.withdrawn.includes(id)
      && !ledger.get('deleted', id) && !ledger.get('revoked', id) && this.allowed(ctx, 'read', scope, id)
  }

  protected redact<T extends MemoryRevision | MemoryCandidate>(ctx: MemoryContext, row: T): T {
    const ledger = this.ledger(row.scopeId)
    const result = { ...row,
      sources: row.sources.filter(s => this.allowed(ctx, 'source', row.scopeId, s.id)),
      relations: row.relations.filter(r => this.readable(ctx, ledger, r.id, row.scopeId)) }
    if (!result.confirmed) {
      const visible = (id: string) => this.readable(ctx, ledger, id, row.scopeId)
      result.comparisons = result.comparisons.filter(c => visible(c.id))
      if (result.reviews) result.reviews = result.reviews.filter(c => visible(c.id))
      if (result.impact) result.impact = { ...result.impact,
        dependents: result.impact.dependents.filter(visible), pending: result.impact.pending.filter(visible),
        pendingVersions: result.impact.pendingVersions.filter(([id]) => visible(id)) }
    }
    return result
  }

  #rows(ctx: MemoryContext, opts: ReadOptions = {}) {
    const at = opts.at ?? this.now()
    const knownAt = opts.knownAt ?? Infinity
    requireMemory(Number.isSafeInteger(at) && (opts.knownAt === undefined || Number.isSafeInteger(knownAt)))
    const entries = new Map<string, MemoryRevision>()
    const gaps = new Set<string>()
    for (const [scopeId, path] of this.#paths(ctx)) {
      const ledger = this.ledger(scopeId)
      if (opts.at !== undefined || opts.knownAt !== undefined) this.check(ctx, 'history', scopeId)
      for (const id of ledger.heads()) {
        if (!this.readable(ctx, ledger, id, scopeId)) continue
        // A later revision that stopped applying never revives a superseded value.
        const revision = ledger.effective(id, at, knownAt)
        if (!revision || (revision.validUntil ?? Infinity) <= at || revision.suspended
          || (path === 'ancestor' && !revision.inherit)
          || (revision.purposes && !revision.purposes.includes(ctx.purpose))) continue
        if (Object.entries(revision.conditions ?? {}).some(([k, v]) =>
          !ctx.conditions || !Object.hasOwn(ctx.conditions, k) || ctx.conditions[k] !== v)) continue
        if (revision.endConditionRef !== undefined) {
          const status = this.policy.condition?.(ctx, revision.endConditionRef)
          if (status !== 'open') {
            if (status !== 'ended') gaps.add('结束条件待核实')
            continue
          }
        }
        entries.set(id, revision)
      }
    }
    // A dependent excerpt cannot outlive its authorized source revision.
    let changed = true
    while (changed) {
      changed = false
      for (const [id, row] of entries) {
        if (row.relations.some(r => r.kind === 'derived' && entries.get(r.id)?.version !== r.version)) {
          entries.delete(id)
          gaps.add('依赖材料需复查')
          changed = true
        }
      }
    }
    const retired = new Set<string>()
    for (const row of entries.values()) {
      for (const r of row.relations) {
        if (r.kind !== 'exception' && r.kind !== 'replaces') continue
        const target = entries.get(r.id)
        if (target?.version !== r.version) gaps.add('例外或替代关系需复查')
        else if (r.kind === 'replaces') retired.add(r.id)
      }
    }
    const rows = [...entries.values()].filter(item => !retired.has(item.id))
      .map(row => this.redact(ctx, row))
    return { rows, gaps: [...gaps] }
  }

  list(ctx: MemoryContext, opts: ReadOptions = {}): MemoryRevision[] {
    return this.#rows(ctx, opts).rows
  }

  read(ctx: MemoryContext, id: string, version?: number) {
    return version === undefined ? this.list(ctx).find(r => r.id === id)
      : this.history(ctx, id).find(r => r.version === version)
  }

  history(ctx: MemoryContext, id: string): MemoryRevision[] {
    const ledger = this.active(ctx, 'history', id)
    if (!this.readable(ctx, ledger, id)) return []
    const byId = new Map<string, Map<number, MemoryRevision>>()
    const versions = (key: string) => {
      const cached = byId.get(key)
      if (cached) return cached
      const rows = new Map<number, MemoryRevision>()
      byId.set(key, rows)
      if (key !== id && (!this.allowed(ctx, 'history', ctx.scopeId, key)
        || !this.readable(ctx, ledger, key))) return rows
      for (const row of ledger.versions(key)) {
        if (row.scopeId === ctx.scopeId && row.id === key) rows.set(row.version, row)
      }
      return rows
    }

    const checked = new Map<MemoryRevision, boolean>()
    const visible = (row: MemoryRevision) => {
      const cached = checked.get(row)
      if (cached !== undefined) return cached
      const stack = [{ row, next: 0 }]
      // An unfinished path rejects cycles and stays denied if any source fails.
      checked.set(row, false)
      while (stack.length) {
        const frame = stack[stack.length - 1]!
        if (frame.next === frame.row.relations.length) {
          checked.set(frame.row, true)
          stack.pop()
          continue
        }
        const ref = frame.row.relations[frame.next++]!
        if (ref.kind !== 'derived') continue
        if (typeof ref.version !== 'number') return false
        const source = versions(ref.id).get(ref.version)
        if (!source || checked.get(source) === false) return false
        if (!checked.has(source)) {
          checked.set(source, false)
          stack.push({ row: source, next: 0 })
        }
      }
      return true
    }
    return [...versions(id).values()].filter(visible).map(r => this.redact(ctx, r))
  }

  related(ctx: MemoryContext, id: string) {
    const rows = this.list(ctx)
    const item = rows.find(r => r.id === id)
    if (!item) return []
    return rows.filter(r => item.relations.some(ref => ref.id === r.id && r.version === ref.version)
      || r.relations.some(ref => ref.id === id && ref.version === item.version))
  }

  pending(ctx: MemoryContext): MemoryCandidate[] {
    const ledger = this.active(ctx, 'review')
    return ledger.list<MemoryCandidate>('pending')
      .filter(c => this.readable(ctx, ledger, c.recordId)
        && this.allowed(ctx, 'review', ctx.scopeId, c.recordId)
        && (c.kindOfChange === 'delete' || c.sources.every(s => (s.expiresAt ?? Infinity) > this.now())))
      .map(c => this.redact(ctx, c))
  }

  basis(ctx: MemoryContext, topics?: string[]): MemoryBasis {
    const { rows, gaps } = this.#rows(ctx)
    const context = JSON.stringify([ctx.actorId, ctx.scopeId, ctx.purpose, ctx.permissionVersion,
      Object.entries(ctx.conditions ?? {}).sort(), [...(ctx.extraScopes ?? [])].sort(),
      [...this.#paths(ctx).keys()].map(id => [id, this.scope(id)?.version])])
    const included = new Set(rows.filter(r => !topics || topics.includes(r.topic)).map(r => r.id))
    if (topics) {
      // A separately named exception can still constrain a cited rule.
      let before = -1
      while (before !== included.size) {
        before = included.size
        for (const row of rows) {
          for (const link of row.relations) {
            if (link.kind === 'related') continue
            if (included.has(row.id)) included.add(link.id)
            if (link.kind === 'exception' && included.has(link.id)) included.add(row.id)
          }
        }
      }
    }
    const chosen = rows.filter(r => included.has(r.id))
    const byTopic = new Map<string, MemoryRevision[]>()
    for (const item of chosen) {
      // Only typed values can prove an incompatibility. Unrelated free-form notes
      // must not turn every context assembly and delivery check into a quadratic scan.
      if (item.value === undefined) continue
      const key = JSON.stringify([item.subject, item.topic.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()])
      const prior = byTopic.get(key) ?? []
      if (prior.some(r => compareClaims(item, r) === 'conflict'
        && ![item, r].some(source => source.relations.some(link => link.kind === 'exception'
          && link.id === (source === item ? r : item).id)))) {
        gaps.push('有效记忆存在冲突')
        break
      }
      prior.push(item)
      byTopic.set(key, prior)
    }
    return { ...(topics ? { topics: [...topics] } : {}), context, gaps,
      references: chosen.map(({ id, scopeId, version }) => ({ id, scopeId, version }))
      .sort((a, b) => a.id.localeCompare(b.id)) }
  }

  revalidate(ctx: MemoryContext, previous: MemoryBasis) {
    const current = this.basis(ctx, previous.topics)
    const old = new Map(previous.references.map(r => [r.id, r.version]))
    const next = new Map(current.references.map(r => [r.id, r.version]))
    const changed = [...new Set([...old.keys(), ...next.keys()])].filter(id => old.get(id) !== next.get(id))
    return { valid: !current.gaps.length && isDeepStrictEqual(previous, current), changed, current }
  }

  lookup(ctx: MemoryContext, query: string, limit = 10) {
    requireMemory(Number.isSafeInteger(limit) && limit > 0 && typeof query === 'string')
    const { rows, gaps } = this.#rows(ctx)
    const items = rows.map(r => ({ id: r.id, text: [r.text, r.topic, r.subject].filter(Boolean).join(' ') }))
    let ranked
    try {
      ranked = rankHybrid(items, query, {
        limit: items.length, embed: this.policy.embed, strictVector: true,
        k: this.policy.lookupFusion?.k, weightByCosine: this.policy.lookupFusion?.weightByCosine,
      })
    } catch {
      ranked = rankHybrid(items, query, { limit: items.length })
      gaps.push('向量检索暂不可用')
    }
    if (!this.policy.embed) gaps.push('未启用向量编码器，仅使用关键词检索')
    const literal = rows.filter(r => !!query.trim() && r.text.includes(query))
    const exact = rows.filter(r => r.id === query || r.text === query)
    const ids = new Set([...exact.map(r => r.id), ...rows.filter(r => r.activity === 'pinned').map(r => r.id),
      ...ranked.map(r => r.id), ...literal.map(r => r.id)])
    const byId = new Map(rows.map(r => [r.id, r]))
    const picked = new Set([...ids].slice(0, limit))
    // Include the full applicable exception set even if retrieval would truncate it.
    const topics = new Set([...picked].map(id => byId.get(id)!.topic))
    for (const row of rows) {
      for (const link of row.relations) {
        if (link.kind !== 'exception') continue
        if (picked.has(row.id) || picked.has(link.id) || topics.has(row.topic)) {
          picked.add(row.id)
          if (byId.get(link.id)?.version === link.version) picked.add(link.id)
        }
      }
    }
    return { items: [...picked].map(id => byId.get(id)!), gaps, hasMore: [...ids].some(id => !picked.has(id)) }
  }

  async search(ctx: MemoryContext, query: string, limit = 10) { return this.lookup(ctx, query, limit).items }

  changes(ctx: MemoryContext, after = 0): MemoryChange[] {
    this.check(ctx, 'sync')
    return this.ledger(ctx.scopeId).list<MemoryChange>('event').filter(e => e.cursor > after)
  }

  /** For an authorized replica, not a member's read view. */
  snapshot(ctx: MemoryContext, after = 0) {
    this.check(ctx, 'sync')
    return this.store.transaction(() => {
      const frame = this.ledger(ctx.scopeId).snapshot(after)
      return { frame, manifest: manifestOf(frame) }
    })
  }

  snapshotPages(ctx: MemoryContext, pageSize: number, after = 0) {
    requireMemory(Number.isSafeInteger(pageSize) && pageSize > 0)
    const { frame, manifest } = this.snapshot(ctx, after)
    const count = Math.max(1, Math.ceil(frame.rows.length / pageSize))
    const pages: MemoryTransferPage[] = Array.from({ length: count }, (_, i) => ({
      ...frame, page: i + 1, pages: count, rows: frame.rows.slice(i * pageSize, (i + 1) * pageSize)
    }))
    return { pages, manifest }
  }

  /** Called before delivering any delayed historical pages. The expected manifest
   * must come from the authenticated source of control records, never a data page. */
  applyControls(ctx: MemoryContext, expected: MemoryManifest) {
    this.check(ctx, 'sync')
    this.store.transaction(() => this.ledger(ctx.scopeId).restrict(expected))
    const previous = this.#staging.get(ctx.scopeId)
    if (previous && previous.manifest.through < expected.through) this.#staging.delete(ctx.scopeId)
  }

  receivePage(ctx: MemoryContext, page: MemoryTransferPage, expected: MemoryManifest) {
    this.check(ctx, 'sync')
    const { scopeId, stateId, after, through, schema, previous, pages } = page
    requireMemory(ctx.scopeId === scopeId && expected.scopeId === scopeId && expected.stateId === stateId
      && expected.after === after && expected.through === through && Number.isSafeInteger(pages)
      && Number.isSafeInteger(page.page) && page.page > 0 && page.page <= pages, 'gap')
    const position = this.ledger(scopeId).position
    if (position.cursor === through && position.stateId === stateId) return 'duplicate'
    if (position.cursor !== after || position.stateId !== previous) return 'stale'
    if ((this.ledger(scopeId).held?.through ?? 0) > through) return 'stale'
    this.applyControls(ctx, expected)
    let batch = this.#staging.get(scopeId)
    if (batch && batch.manifest.through > through) return 'stale'
    if (!batch || batch.manifest.through < through) {
      batch = { manifest: { ...expected }, pages, rows: new Map() }
      this.#staging.set(scopeId, batch)
    }
    requireMemory(isDeepStrictEqual(batch.manifest, expected) && batch.pages === pages, 'gap')
    const prior = batch.rows.get(page.page)
    if (prior) {
      requireMemory(isDeepStrictEqual(prior, page.rows), 'gap')
      return 'duplicate'
    }
    batch.rows.set(page.page, structuredClone(page.rows))
    if (batch.rows.size < pages) return 'partial'
    this.#staging.delete(scopeId)
    const rows = Array.from({ length: pages }, (_, i) => batch.rows.get(i + 1)!).flat()
    return this.restore(ctx, { schema, scopeId, after, through, previous, stateId, rows }, expected)
  }

  restore(ctx: MemoryContext, frame: MemoryTransfer, expected: MemoryManifest) {
    this.check(ctx, 'sync')
    this.#staging.delete(ctx.scopeId)
    return this.store.transaction(() => {
      const status = this.ledger(ctx.scopeId).restore(frame, expected, this.policy)
      this.#checkParent(ctx, this.scope(ctx.scopeId)!)
      return status
    })
  }

  /** Stage and probe a successor before retiring the account-wide writer generation. */
  protected replaceGeneration(ctx: MemoryContext, policy: MemoryPolicy) {
    return this.store.transaction(() => {
      this.check(ctx, 'replace')
      for (const [id] of this.store.entries('harness.memory.positions')) {
        this.check(ctx, 'replace', id)
        const ledger = this.ledger(id)
        requireMemory(!ledger.held, 'gap')
        ledger.check(policy)
        const context = { ...ctx, scopeId: id }
        const records = [...ledger.list<MemoryRevision>('versions'), ...ledger.list<MemoryCandidate>('pending')]
        const refs = new Set(records.map(row => row.endConditionRef).filter(validId))
        for (const ref of refs) {
          const previous = this.policy.condition?.(context, ref)
          requireMemory(previous === policy.condition?.(context, ref), 'incompatible')
        }
      }
      this.store.set(bindings, 'generation', this.#generation + 1)
      this.#staging.clear()
    })
  }
}

export type MemoryView = BuiltinMemoryView
export const MemoryView = harnessClass('MemoryView', BuiltinMemoryView, import.meta.url)

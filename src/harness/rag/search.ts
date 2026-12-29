import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass, harnessRevision } from '../parts/index.ts'
import { RagCatalog, refOf, type Material, type RagRef } from './catalog.ts'
import { Bm25, TopScores, cosine, fuse, rankLimit, unitVector, type RankHit } from './rank.ts'

export interface RagQuery {
  query: string
  scopeIds: readonly string[]
  subjectId: string
  purpose: string
  audience?: readonly string[]
  taskId?: string
  modelRoute?: string
  targetVersion?: string
  /** Business effective time. Access is always checked against current policy. */
  at?: number
  constraintKeys?: readonly string[]
  limit?: number
}

export interface LocalEncoder {
  /** Use a different ID after changing model, weights or preprocessing. */
  id: string
  dimensions: number
  /** ref is absent for the query. Read permission alone does not allow encoding. */
  allow(query: Readonly<RagQuery>, ref?: Readonly<RagRef>): boolean
  embed(text: string): readonly number[]
}

export interface RagOptions {
  owner: string
  authorize(query: Readonly<RagQuery>, ref: Readonly<RagRef>): boolean
  allowScope?: (query: Readonly<RagQuery>, scopeId: string) => boolean
  encoder?: LocalEncoder
  clock?: () => number
  dictionary?: readonly string[]
  keywordEnabled?: () => boolean
  minCosine?: number
  k?: number
  /** Per-path candidate window before fusion. Exact cosine scans use one vector at a time. */
  window?: number
}

export type RagGap = 'scope-unavailable' | 'listing-partial' | 'review-pending' | 'changed'
  | 'keyword-unavailable' | 'vector-unavailable' | 'source-unavailable' | 'conditions-unresolved'
export type RagPath = 'ready' | 'unavailable' | 'partial' | 'browse'

export interface RagHit extends RankHit, RagRef {
  text: string
  reason: 'match' | 'constraint' | 'related' | 'direct' | 'browse'
}

export interface RagResult {
  hits: RagHit[]
  gaps: RagGap[]
  keyword: RagPath
  vector: RagPath
  /** Opaque fingerprint of the authorized view, never a grant to read it again. */
  snapshot: string
  /** Only empty queries (catalogue browsing) are pageable. */
  next?: RagCursor
}

export interface RagCursor { snapshot: string, after: string }

interface Projection {
  rows: Map<string, Material>
  allowedVectors: Set<string>
  gaps: Set<RagGap>
  snapshot: string
  keyword: boolean
  vector: boolean
}

function permitted(fn: () => boolean | undefined) {
  try { return fn() === true } catch { return false }
}

function freezeQuery(input: RagQuery) {
  if (!input.subjectId.trim() || !input.purpose.trim() || !input.scopeIds.length
    || input.scopeIds.some(s => !s.trim()) || (input.at !== undefined && !Number.isSafeInteger(input.at))) {
    throw new TypeError('Invalid search scope')
  }
  return Object.freeze({
    ...input,
    scopeIds: Object.freeze([...new Set(input.scopeIds)].sort()),
    audience: input.audience && Object.freeze([...input.audience]),
    constraintKeys: input.constraintKeys && Object.freeze([...input.constraintKeys]),
  })
}

/** A derived record is visible only after every source has been independently admitted.
 * Cyclic derivations with no grounded source are not evidence. */
function grounded(rows: Map<string, Material>) {
  const waiting = new Map<string, number>()
  const downstream = new Map<string, string[]>()
  const ready: string[] = []
  for (const row of rows.values()) {
    if (!row.requires?.length) continue
    waiting.set(row.id, row.requires.length)
    for (const ref of row.requires) {
      const source = rows.get(ref.id)
      if (!source || source.revision !== ref.revision) continue
      const children = downstream.get(ref.id) ?? []
      if (!children.length && !source.requires?.length) ready.push(source.id)
      children.push(row.id)
      downstream.set(ref.id, children)
    }
  }
  for (const id of ready) {
    for (const child of downstream.get(id) ?? []) {
      const count = waiting.get(child)! - 1
      if (count) waiting.set(child, count)
      else {
        waiting.delete(child)
        ready.push(child)
      }
    }
  }
  for (const id of waiting.keys()) rows.delete(id)
}

function encoded(model: LocalEncoder, text: string) {
  try {
    const vector = model.embed(text)
    if (vector.length === model.dimensions) return unitVector(vector)
  } catch {
    // Provider diagnostics may include private input. Only expose path coverage.
  }
}

const clean = (value: string) => value.normalize('NFKC').toLowerCase().trim()
const modelKey = (model: LocalEncoder) => {
  const revision = harnessRevision('loadWordVectors')
  return JSON.stringify(revision ? [model.id, model.dimensions, revision] : [model.id, model.dimensions])
}
const pathStatus = (enabled: boolean, available: number, total: number): RagPath =>
  !enabled ? 'unavailable' : available === total ? 'ready' : available ? 'partial' : 'unavailable'
const changed = (): RagResult =>
  ({ hits: [], gaps: ['changed'], keyword: 'unavailable', vector: 'unavailable', snapshot: '' })

class BuiltinRagIndex extends RagCatalog {
  readonly #options: RagOptions

  constructor(store: Store, options: RagOptions) {
    super(store, options.owner, options.dictionary)
    const encoder = options.encoder
    if (encoder && (!encoder.id.trim() || !Number.isSafeInteger(encoder.dimensions) || encoder.dimensions < 1)) {
      throw new TypeError('Invalid embedding model')
    }
    if (options.minCosine !== undefined && !(options.minCosine >= 0 && options.minCosine < 1)) {
      throw new RangeError('Invalid similarity threshold')
    }
    this.#options = { ...options }
  }

  #readable(query: RagQuery, row: Material) {
    return permitted(() => this.#options.authorize(query, refOf(row)))
  }

  #project(query: RagQuery): Projection {
    const options = this.#options
    const model = options.encoder
    const now = query.at ?? (options.clock ?? Date.now)()
    if (!Number.isSafeInteger(now)) throw new RangeError('Invalid search time')
    const rows = new Map<string, Material>()
    const gaps = new Set<RagGap>()
    const allowedVectors = new Set<string>()
    const keyword = !options.keywordEnabled || permitted(options.keywordEnabled)
    const vector = !!model && permitted(() => model.allow(query))
    for (const scope of query.scopeIds) {
      if (options.allowScope && !permitted(() => options.allowScope!(query, scope))) {
        gaps.add('scope-unavailable')
        continue
      }
      let visible = false
      for (const row of this.records(scope)) {
        if (row.scopeId !== scope || (row.validFrom !== undefined && row.validFrom > now)
          || (row.validUntil !== undefined && now >= row.validUntil) || !this.#readable(query, row)) continue
        rows.set(row.id, row)
        visible = true
      }
      if ((visible || options.allowScope) && this.partial(scope)) gaps.add('listing-partial')
    }
    grounded(rows)
    const fingerprint = createHash('sha256').update(JSON.stringify([
      options.owner, this.dictionary, options.minCosine, options.window, options.k,
      query, keyword, vector && modelKey(model),
    ]))
    // A cached result produced by a different ranking algorithm needs a fresh search.
    for (const part of ['RagIndex', 'RagCatalog', 'indexText', 'Bm25', 'TopScores', 'fuse']) {
      const revision = harnessRevision(part)
      if (revision) fingerprint.update(JSON.stringify([part, revision]))
    }
    // Only permitted rows participate in scoring, coverage, and freshness checks.
    for (const id of [...rows.keys()].sort()) {
      const row = rows.get(id)!
      if (row.pendingReview) gaps.add('review-pending')
      if (vector && permitted(() => model.allow(query, refOf(row)))) allowedVectors.add(id)
      fingerprint.update(row.digest).update(allowedVectors.has(id) ? '+' : '-')
    }
    const snapshot = fingerprint.update(JSON.stringify([...gaps].sort())).digest('hex')
    return { rows, gaps, allowedVectors, snapshot, keyword, vector }
  }

  /** Caller must re-check before using a cached result or releasing a delivery. */
  isCurrent(query: RagQuery, snapshot: string) {
    return !!snapshot && this.#project(freezeQuery(query)).snapshot === snapshot
  }

  // An encoder is an extension point. It may synchronously alter grants or active
  // revisions. Check the whole source chain before exposing text and before caching.
  #stillAllowed(query: RagQuery, row: Material, view: Projection) {
    const now = query.at ?? (this.#options.clock ?? Date.now)()
    const pending = new Set([row.id])
    for (const id of pending) {
      const source = view.rows.get(id)
      if (!source || (source.validFrom !== undefined && source.validFrom > now)
        || (source.validUntil !== undefined && source.validUntil <= now)
        || (this.#options.allowScope && !permitted(() => this.#options.allowScope!(query, source.scopeId)))
        || !this.active(source) || !this.#readable(query, source)) return false
      for (const dependency of source.requires ?? []) pending.add(dependency.id)
    }
    return true
  }

  #vector(model: LocalEncoder, row: Material, query: RagQuery, target: number[], view: Projection) {
    const allowed = () => this.#stillAllowed(query, row, view)
      && permitted(() => model.allow(query)) && permitted(() => model.allow(query, refOf(row)))
    if (!allowed()) return
    const key = modelKey(model)
    let unit = this.vector(row, key)
    if (!unit || unit.length !== model.dimensions) {
      const text = this.body(row)
      if (text === undefined) return
      unit = encoded(model, text)
      if (!unit || !allowed() || modelKey(model) !== key) return
      this.cache(row, key, unit)
    }
    return cosine(target, unit)
  }

  search(input: RagQuery, cursor?: RagCursor): RagResult {
    const query = freezeQuery(input)
    if (cursor && query.query.trim()) throw new TypeError('Cursors require an empty query')
    for (let attempt = 0; attempt < 2; attempt++) {
      const view = this.#project(query)
      if (cursor && (cursor.snapshot !== view.snapshot || !view.rows.has(cursor.after))) return changed()
      const result = this.#search(query, view, cursor)
      if (this.isCurrent(query, view.snapshot)) return result
    }
    return changed()
  }

  #search(query: RagQuery, view: Projection, cursor?: RagCursor): RagResult {
    const { rows, gaps, snapshot } = view
    const { encoder, minCosine, k, window } = this.#options
    const limit = rankLimit(query.limit, 10)
    const max = Math.max(rankLimit(window, 64), limit)
    const normalized = clean(query.query)
    const browse = !normalized
    const bm25 = new Bm25(query.query, this.dictionary)
    const sparse = new TopScores(max)
    const dense = new TopScores(max)
    const queryVector = !browse && view.vector && encoder && rows.size
      ? encoded(encoder, query.query) : undefined
    let lexicalCount = 0
    let denseCount = 0
    let total = 0
    const selected = new Map<string, RagHit['reason']>()
    const sources = new Map<string, string>()
    const aliases = new Map<string, string>()
    const canonical = (id: string) => aliases.get(id) ?? id
    const ids = [...rows.keys()].sort()
    let last: string | undefined
    let next: RagCursor | undefined
    for (const id of ids) {
      const row = rows.get(id)!
      if (row.source && !row.links?.length && !row.constraintKey) {
        const key = JSON.stringify([row.scopeId, row.source, row.revision, row.position, row.bodyDigest])
        const prior = sources.get(key)
        if (prior !== undefined) {
          aliases.set(id, prior)
          continue
        }
        sources.set(key, id)
      }
      if (browse) {
        if (cursor && id <= cursor.after) continue
        if (selected.size < limit) {
          selected.set(id, 'browse')
          last = id
        } else if (last && !next) next = { snapshot, after: last }
        continue
      }
      if (clean(id) === normalized && selected.size < limit) selected.set(id, 'direct')
      total++
      if (view.keyword) {
        const terms = this.words(row)
        if (terms) {
          bm25.add(id, terms)
          lexicalCount++
        }
      }
      if (!queryVector || !encoder || !view.allowedVectors.has(id)) continue
      const score = this.#vector(encoder, row, query, queryVector, view)
      if (score === undefined) continue
      denseCount++
      if (score > (minCosine ?? 0)) dense.add(id, score)
    }
    const keyword = browse ? 'browse' : pathStatus(view.keyword, lexicalCount, total)
    const vector = browse ? 'browse' : pathStatus(view.vector, denseCount, total)
    if (!browse && keyword !== 'ready') gaps.add('keyword-unavailable')
    if (!browse && vector !== 'ready') gaps.add('vector-unavailable')
    for (const [id, score] of bm25.scores()) sparse.add(id, score)
    const ranked = fuse(sparse.sorted(), dense.sorted(), limit, k)
    const scores = new Map(ranked.map(hit => [hit.id, hit]))
    for (const { id } of ranked) if (selected.size < limit) selected.set(id, 'match')

    // Link closure and keyed constraints are evaluated on the live view. New exceptions
    // need not share wording or have any vector yet. They do not consume the top-k budget.
    const groups = new Map<string, string[]>()
    const reverse = new Map<string, string[]>()
    const requested = new Set(query.constraintKeys)
    for (const id of ids) {
      const row = rows.get(id)!
      if (row.constraintKey) {
        const group = groups.get(row.constraintKey) ?? []
        group.push(id)
        groups.set(row.constraintKey, group)
        if (requested.has(row.constraintKey) && !selected.has(id)) selected.set(id, 'constraint')
      }
      for (const link of row.links ?? []) {
        const target = rows.get(link.id)
        if (!target || (link.revision !== undefined && target.revision !== link.revision)) continue
        const key = canonical(link.id)
        const from = reverse.get(key) ?? []
        from.push(id)
        reverse.set(key, from)
      }
    }
    const include = (id: string) => {
      const key = canonical(id)
      if (!selected.has(key)) selected.set(key, 'related')
    }
    for (const id of selected.keys()) {
      const row = rows.get(id)!
      if (row.constraintKey) {
        for (const other of groups.get(row.constraintKey) ?? []) include(other)
        groups.delete(row.constraintKey)
      }
      for (const other of reverse.get(id) ?? []) include(other)
      for (const link of row.links ?? []) {
        const target = rows.get(link.id)
        if (target && (link.revision === undefined || link.revision === target.revision)) include(link.id)
        else if (link.required) gaps.add('conditions-unresolved')
      }
    }
    const hits: RagHit[] = []
    for (const [id, reason] of selected) {
      const row = rows.get(id)!
      const text = this.body(row)
      if (text === undefined) {
        gaps.add('source-unavailable')
        continue
      }
      const score = scores.get(id) ?? { id, bm25: 0, cosine: 0, score: 0 }
      hits.push({ ...refOf(row), ...score, text, reason })
    }
    return { hits, gaps: [...gaps].sort(), keyword, vector, snapshot, next }
  }
}

export type RagIndex = BuiltinRagIndex
export const RagIndex = harnessClass('RagIndex', BuiltinRagIndex, import.meta.url)

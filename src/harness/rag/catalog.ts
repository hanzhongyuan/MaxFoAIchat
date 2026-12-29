import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass, harnessRevision } from '../parts/index.ts'
import { indexText, type TermIndex } from './rank.ts'

/** A provider supplies only the approved excerpt (name and summary for skills/tools). */
export interface RagRef {
  id: string
  revision: number
  scopeId: string
  source?: string
  position?: string
  validFrom?: number
  validUntil?: number
}

export interface RagRecord extends RagRef {
  text: string
  constraintKey?: string
  pendingReview?: boolean
  /** Derived excerpts require these exact source revisions to remain visible. */
  requires?: readonly { id: string, revision: number }[]
  links?: readonly {
    id: string
    revision?: number
    kind: 'exception' | 'conflict' | 'override' | 'withdrawal' | 'restriction'
    required?: boolean
  }[]
}

export interface RagPage {
  scopeId: string
  /** Monotonically increasing per provider and scope, retained across restarts. */
  batch: number
  page: number
  pages: number
  /** Only a complete authoritative listing may retire missing entries from this view. */
  full: boolean
  records: readonly RagRecord[]
}

export type PageResult = 'applied' | 'complete' | 'duplicate' | 'stale' | 'missing-page'

interface Batch {
  batch: number
  pages: number
  full: boolean
  base: number
  received: number
}

interface Stamp { revision: number, state: 'visible' | 'retired' | 'revoked' | 'deleted', scopeId?: string, digest?: string }
export interface Material extends Omit<RagRecord, 'text'> {
  digest: string
  bodyDigest: string
  write: number
  batch?: number
}

interface Terms { digest: string, tokenizer: string, index: TermIndex }
interface Vector { digest: string, unit: number[] }

export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const linkTypes = new Set(['exception', 'conflict', 'override', 'withdrawal', 'restriction'])

function check(record: RagRecord): void {
  if (!nonEmpty(record.id) || !positive(record.revision) || !nonEmpty(record.scopeId)
    || typeof record.text !== 'string'
    || [record.source, record.position, record.constraintKey].some(v => v !== undefined && !nonEmpty(v))
    || [record.validFrom, record.validUntil].some(v => v !== undefined && !Number.isSafeInteger(v))
    || (record.validUntil !== undefined && record.validFrom !== undefined && record.validUntil <= record.validFrom)
    || record.requires?.some(dep => !nonEmpty(dep.id) || !positive(dep.revision))
    || record.links?.some(link => !nonEmpty(link.id) || !linkTypes.has(link.kind)
      || (link.revision !== undefined && !positive(link.revision)))) {
    throw new TypeError('Invalid search record')
  }
}

export function refOf(m: RagRef): RagRef {
  const { id, revision, scopeId, source, position, validFrom, validUntil } = m
  return { id, revision, scopeId, source, position, validFrom, validUntil }
}

// Normalize field order and keep arbitrary provider-private extensions out of the index.
function normalize(record: RagRecord): RagRecord {
  check(record)
  return {
    ...refOf(record), text: record.text, constraintKey: record.constraintKey,
    pendingReview: !!record.pendingReview,
    links: record.links?.map(({ id, revision, kind, required }) => ({ id, revision, kind, required })),
    requires: record.requires?.map(({ id, revision }) => ({ id, revision })),
  }
}

/** Account separation is supplied by Store. A provider owns an independent projection. */
class BuiltinRagCatalog {
  readonly #store: Store
  readonly #prefix: string
  readonly #tokenizer: string
  protected readonly dictionary: string[]

  constructor(store: Store, owner: string, dictionary: readonly string[] = []) {
    if (!nonEmpty(owner)) throw new TypeError('Missing provider identity')
    this.#store = store
    this.#prefix = 'harness.rag.v1.' + hash(owner) + '.'
    this.dictionary = [...dictionary]
    // Persisted terms must use the same tokenizer as the current query.
    this.#tokenizer = hash([harnessRevision('indexText') ?? 'zh-Hans/1', process.versions.icu, this.dictionary])
  }

  #scope(scopeId: string) { return this.#prefix + 'scope.' + hash(scopeId) }
  #stamp(id: string) { return this.#store.get<Stamp>(this.#prefix + 'versions', id) }
  #seq() { return this.#store.get<number>(this.#prefix + 'meta', 'seq') ?? 0 }

  protected *records(scope: string): IterableIterator<Material> {
    const bucket = this.#scope(scope)
    if (!this.#store.page) {
      yield* this.#store.list<Material>(bucket)
      return
    }
    let after: string | undefined
    while (true) {
      const page: [string, Material][] = this.#store.page<Material>(bucket, 256, after)
      for (const [, row] of page) yield row
      if (page.length < 256) return
      after = page[page.length - 1][0]
    }
  }

  protected active(row: Material): boolean {
    return this.#store.get<Material>(this.#scope(row.scopeId), row.id)?.write === row.write
  }

  protected partial(scopeId: string): boolean {
    const batch = this.#store.get<Batch>(this.#prefix + 'batches', scopeId)
    return !!batch && batch.received < batch.pages
  }

  protected body(row: Material): string | undefined {
    const text = this.#store.get<string>(this.#prefix + 'texts', row.id)
    return typeof text === 'string' && hash(text) === row.bodyDigest ? text : undefined
  }

  protected words(row: Material): TermIndex | undefined {
    const bucket = this.#prefix + 'terms'
    const cached = this.#store.get<Terms>(bucket, row.id)
    if (cached?.digest === row.digest && cached.tokenizer === this.#tokenizer) return cached.index
    const text = this.body(row)
    if (text === undefined) return
    const index = indexText(text, this.dictionary)
    // A caller may be reading an immutable snapshot. Never require a write transaction
    // to use a current document whose secondary index has not yet been populated.
    if (this.#store.inTransaction) return index
    this.#store.transaction(() => {
      if (this.active(row)) this.#store.set<Terms>(bucket, row.id, { digest: row.digest, tokenizer: this.#tokenizer, index })
    })
    return index
  }

  protected vector(row: Material, model: string) {
    const entry = this.#store.get<Vector>(this.#prefix + 'vectors.' + hash(model), row.id)
    return entry?.digest === row.digest ? entry.unit : undefined
  }

  protected cache(row: Material, model: string, unit: number[]) {
    if (this.#store.inTransaction) return
    this.#store.transaction(() => {
      if (!this.active(row)) return
      const bucket = this.#prefix + 'vectors.' + hash(model)
      this.#dropVector(row.id)
      this.#store.set<Vector>(bucket, row.id, { digest: row.digest, unit })
      this.#store.set(this.#prefix + 'model', row.id, bucket)
    })
  }

  #dropVector(id: string) {
    const pointer = this.#prefix + 'model'
    const bucket = this.#store.get<string>(pointer, id)
    if (bucket?.startsWith(this.#prefix + 'vectors.')) this.#store.delete(bucket, id)
    this.#store.delete(pointer, id)
  }

  #clear(id: string, previous?: Stamp) {
    if (!previous?.scopeId) return
    this.#store.delete(this.#scope(previous.scopeId), id)
    this.#store.delete(this.#prefix + 'texts', id)
    this.#store.delete(this.#prefix + 'terms', id)
    this.#dropVector(id)
  }

  /** Update the current view. A user edit may defer tokenization, never visibility. */
  upsert(record: RagRecord, options: { defer?: boolean } = {}): boolean {
    return this.#store.transaction(() => this.#write(normalize(record), !!options.defer))
  }

  /** A trusted provider may explicitly reinstate a revoked item at a newer revision. */
  reinstate(record: RagRecord): boolean {
    return this.#store.transaction(() => this.#write(normalize(record), false, undefined, true))
  }

  #write(record: RagRecord, defer: boolean, batch?: number, restore = false) {
    const { id, scopeId, revision, text, ...fields } = record
    const previous = this.#stamp(id)
    if (previous && (revision < previous.revision || previous.state === 'deleted'
      || (previous.state === 'revoked' && (!restore || revision === previous.revision)))) return false
    const digest = hash(record)
    const bucket = this.#scope(scopeId)
    if (previous?.revision === revision) {
      if (previous.state === 'visible') {
        const current = this.#store.get<Material>(bucket, id)
        if (current?.digest !== digest) throw new Error('Conflicting content at the same revision')
        if (batch !== undefined) {
          if (current.batch === batch) throw new Error('Repeated id in listing')
          this.#store.set(bucket, id, { ...current, batch })
        }
        return false
      }
      if (previous.state === 'retired') {
        if (batch === undefined) return false
        if (previous.digest !== digest) throw new Error('Conflicting content at the same revision')
      }
    }
    this.#clear(id, previous)
    const write = this.#seq() + 1
    this.#store.set(this.#prefix + 'meta', 'seq', write)
    this.#store.set<Stamp>(this.#prefix + 'versions', id, { scopeId, revision, state: 'visible' })
    this.#store.set<Material>(bucket, id, {
      id, scopeId, revision, ...fields, digest, bodyDigest: hash(text), write, batch,
    })
    this.#store.set(this.#prefix + 'texts', id, text)
    if (!defer) this.#store.set<Terms>(this.#prefix + 'terms', id, {
      digest, tokenizer: this.#tokenizer, index: indexText(text, this.dictionary),
    })
    return true
  }

  #block(id: string, revision: number, state: 'revoked' | 'deleted') {
    if (!nonEmpty(id) || !positive(revision)) throw new TypeError('Invalid record identity')
    return this.#store.transaction(() => {
      const old = this.#stamp(id)
      if (old && (old.state === 'deleted' || old.revision > revision
        || (old.state === state && old.revision === revision))) return false
      this.#clear(id, old)
      this.#store.set<Stamp>(this.#prefix + 'versions', id, { revision, state })
      return true
    })
  }

  revoke(id: string, revision: number) { return this.#block(id, revision, 'revoked') }
  remove(id: string, revision: number) { return this.#block(id, revision, 'deleted') }

  /** Per-scope pages are contiguous and idempotent. A partial list cannot imply deletion.
   * Changes committed after the snapshot began are protected from final reconciliation. */
  applyPage(page: RagPage): PageResult {
    const { scopeId, batch, pages, full } = page
    if (!nonEmpty(scopeId) || ![batch, page.page, pages].every(positive)
      || page.page > pages || typeof full !== 'boolean') throw new TypeError('Invalid listing page')
    return this.#store.transaction(() => {
      const batches = this.#prefix + 'batches'
      const proofs = this.#prefix + 'proofs.' + hash(scopeId)
      let progress = this.#store.get<Batch>(batches, scopeId)
      if (progress && progress.batch > batch) return 'stale'
      if (progress?.batch !== batch) {
        if (page.page !== 1) return 'missing-page'
        if (progress) for (let n = 1; n <= progress.received; n++) this.#store.delete(proofs, String(n))
        progress = { batch, pages, full, base: this.#seq(), received: 0 }
      }
      if (progress.pages !== pages || progress.full !== full) throw new Error('Listing header changed')
      if (page.page > progress.received + 1) return 'missing-page'
      const records = page.records.map(normalize)
      const proof = hash(records)
      if (page.page <= progress.received) {
        if (this.#store.get(proofs, String(page.page)) !== proof) throw new Error('Listing page changed')
        return 'duplicate'
      }
      for (const record of records) {
        if (record.scopeId !== scopeId) throw new Error('Listing scope mismatch')
        this.#write(record, true, batch)
      }
      progress.received = page.page
      this.#store.set(batches, scopeId, progress)
      this.#store.set(proofs, String(page.page), proof)
      if (pages !== page.page) return 'applied'
      if (full) {
        for (const row of this.records(scopeId)) {
          if (row.write > progress.base || row.batch === batch) continue
          // Retire the projection only. Explicit deletion of the source is a separate operation.
          this.#clear(row.id, this.#stamp(row.id))
          this.#store.set<Stamp>(this.#prefix + 'versions', row.id, {
            revision: row.revision, state: 'retired', digest: row.digest,
          })
        }
      }
      return 'complete'
    })
  }
}

export type RagCatalog = BuiltinRagCatalog
export const RagCatalog = harnessClass('RagCatalog', BuiltinRagCatalog, import.meta.url)

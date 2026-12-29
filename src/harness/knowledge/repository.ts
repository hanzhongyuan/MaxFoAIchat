import { harnessClass } from '../parts/index.ts'
import { randomUUID } from 'node:crypto'
import type {
  CatalogPage, Invalidation, KnowledgeOptions, Permission, SourceMeta, SourceRef,
} from './contracts.ts'
import { branch, chapterEntries, digest, excerpt, keyOf, makeBook, positive, refOf, requireText, validateCross, type Book, type Fragment } from './reading.ts'
import type { Store } from '../../kernel/store/index.ts'

const bucket = (scope: string, kind: string) => 'harness.knowledge.' + JSON.stringify([scope, kind])
const parts = (source: SourceRef) => bucket(source.scopeId, keyOf(source) + '/parts')
const docs = (scope: string) => bucket(scope, 'books')
const removals = (scope: string) => bucket(scope, 'removed')
const cleanup = (scope: string) => bucket(scope, 'cleanup')
const operations = (scope: string) => bucket(scope, 'operations')
const control = 'harness.knowledge.control'

interface Catalog {
  batchId: string
  revision: number
  total: number
  pages: Record<number, string[]>
  baseline: number
  hidden: string[]
}

interface Control {
  seq: number
  lineage?: string
  catalog?: Catalog
}

type Header = Omit<Book, 'chapters' | 'fragments'> & { changed: number; parts: number; updated: string }
type Original = Pick<Book, 'chapters' | 'fragments'>
type Cleanup = { ref: SourceRef; next: number; total: number }
type Receipt = { hash: string; entryId?: string; revision?: number }
type Removal = Invalidation & { barrier?: Pick<Header, 'source' | 'sequence' | 'changed'> }

export interface KnowledgeTransfer {
  contract: 'knowledge/1'
  scopeId: string
  from: number
  control: Control
  books: Book[]
  tombstones: Removal[]
  receipts: [string, Receipt][]
  digest: string
}

const denied = () => new Error('资料不可用或权限不足')

function validateReading(book: Book): void {
  const ends = new Map<string, number>()
  const chapters = new Map(book.chapters.map(ch => [ch.id, ch]))
  for (const part of book.fragments) {
    const text = chapters.get(part.chapterId)?.text
    if (text === undefined || !Number.isSafeInteger(part.end) || part.end > text.length
      || part.start !== (ends.get(part.chapterId) ?? 0) || (text.length && part.end <= part.start)
      || (!text.length && (part.end !== 0 || ends.has(part.chapterId)))
      || (part.checked && (!part.findings || part.pending))
      || (part.pending && part.pending.stage !== (part.findings ? 'reread' : 'extract'))) {
      throw new Error('阅读清单区间或续点不兼容')
    }
    ends.set(part.chapterId, part.end)
  }
  if (book.chapters.some(ch => ch.text?.length !== ends.get(ch.id))
    || (book.pending && book.pending.stage !== 'crossCheck')
    || (book.cross && (book.pending || book.fragments.some(part => !part.checked)))) {
    throw new Error('交接章节缺失或核对记录不完整')
  }
  const ids = new Set<string>()
  for (const entry of chapterEntries(book)) {
    if (ids.has(entry.entryId) || keyOf(entry) !== keyOf(book.source) || !entry.evidence.length
      || (entry.level !== 1 && entry.level !== 3)) throw new Error('无法解读引文或知识等级')
    ids.add(entry.entryId)
    const quotes = entry.evidence.map(c => excerpt(book, c))
    if (entry.level === 1 && !quotes.includes(entry.text)) throw new Error('一级知识缺少原文支持')
  }
  const versions = new Map<string, number>()
  for (const entry of book.revisions) {
    if (ids.has(entry.entryId) || keyOf(entry) !== keyOf(book.source)
      || entry.revision !== (versions.get(entry.entryId) ?? 0) + 1
      || !entry.evidence.some(c => keyOf(c) === keyOf(book.source))
      || entry.level !== (entry.verification?.outcome === 'verified' ? 2 : 3)) {
      throw new Error('无法核对推论依据或修订顺序')
    }
    versions.set(entry.entryId, entry.revision)
  }
  if (book.cross) validateCross(book, book.cross)
}

/** The host supplies a fenced Store for a shared writer domain. The higher-level
 * transfer is for trusted adapters. It deliberately excludes derived indexes. */
class BuiltinBooks {
  readonly db: Store
  readonly options: KnowledgeOptions

  constructor(db: Store, options: KnowledgeOptions) {
    this.db = db
    this.options = options
  }

  now(): number { return this.options.now?.() ?? Date.now() }

  allowed(source: SourceRef, actions: Permission[], purpose?: string): boolean {
    return actions.every(a => this.options.authorize?.(a, refOf(source), purpose) === true)
  }

  require(source: SourceRef, actions: Permission[], purpose?: string): void {
    if (!this.allowed(source, actions, purpose)) throw denied()
  }

  write<T>(fn: () => T): T {
    return this.db.transaction(() => {
      if (this.options.canCommit && !this.options.canCommit()) throw new Error('写入资格已失效')
      const result = fn()
      if (this.options.canCommit && !this.options.canCommit()) throw new Error('写入资格已失效')
      return result
    })
  }

  state(scope: string): Control {
    return this.db.get<Control>(control, requireText(scope)) ?? { seq: 0 }
  }

  advance(scope: string, state = this.state(scope)): number {
    state.lineage ??= randomUUID()
    state.seq = positive(state.seq + 1)
    this.db.set(control, scope, state)
    return state.seq
  }

  receipt(scope: string, operationId: string, hash: string): Receipt | undefined {
    const previous = this.db.get<Receipt>(operations(scope), requireText(operationId))
    if (previous && hash !== previous.hash) throw new Error('操作号已用于其他内容')
    return previous
  }

  acknowledge(scope: string, operationId: string, receipt: Receipt): void {
    this.db.set(operations(scope), operationId, receipt)
  }

  removed(source: SourceRef): boolean {
    return !!this.db.get(removals(source.scopeId), keyOf(source))
  }

  #hidden(source: SourceRef): boolean {
    return !!this.state(source.scopeId).catalog?.hidden.includes(keyOf(source))
  }

  header(source: SourceRef): Header | undefined {
    return this.db.get<Header>(docs(source.scopeId), keyOf(source))
  }

  #load(header: Header, index = -1): Book {
    const { changed, parts: size, updated, ...book } = header
    const original = this.db.get<Original>(bucket(book.source.scopeId, 'originals'), keyOf(book.source))
    if (!original) throw new Error('缺少原文')
    // A single claim/ack needs only its own slot. Preserve the physical slot
    // number so unrelated, possibly much larger results never get rewritten.
    const fragments = new Array<Fragment>(size)
    for (let i = index < 0 ? 0 : index; i < (index < 0 ? size : index + 1); i++) {
      const part = updated[i] === '1' ? this.db.get<Fragment>(parts(book.source), String(i)) : original.fragments[i]
      if (!part) throw new Error('阅读清单缺项')
      fragments[i] = part
    }
    return { ...book, chapters: original.chapters, fragments }
  }

  read(source: SourceRef, actions: Permission[] = ['read'], purpose?: string, index = -1): Book {
    this.require(source, actions, purpose)
    const header = this.header(source)
    if (!header || this.#hidden(source) || this.removed(source)) throw denied()
    return this.#load(header, index)
  }

  head(source: SourceMeta): Header | undefined {
    return this.db.list<Header>(docs(source.scopeId))
      .filter(x => branch(x.source) === branch(source))
      .sort((a, b) => b.sequence - a.sequence)[0]
  }

  /** Never fall back to a superseded rule after withdrawing its replacement. */
  #visibleHeaders(scope: string, at?: number, historical = false, purpose?: string): Header[] {
    const all = this.db.list<Header>(docs(scope))
    const eligible = all.filter(h => at === undefined || (h.source.effectiveAt ?? -Infinity) <= at)
    const heads = new Map<string, number>()
    for (const h of eligible) heads.set(branch(h.source), Math.max(heads.get(branch(h.source)) ?? 0, h.sequence))
    const catalog = this.state(scope).catalog
    return eligible.filter(h =>
      (historical || heads.get(branch(h.source)) === h.sequence)
      && (at === undefined || (h.source.expiresAt ?? Infinity) > at)
      && !catalog?.hidden.includes(keyOf(h.source)) && !this.removed(h.source)
      && this.allowed(h.source, ['read'], purpose),
    )
  }

  visible(scope: string, at?: number, historical = false, purpose?: string): Book[] {
    return this.#visibleHeaders(scope, at, historical, purpose).map(h => this.#load(h))
  }

  /** Recheck just authorized revision ids and grants, without constructing a
   * second in-memory copy of the entire library or trusting out-of-date indexes. */
  viewToken(scope: string, at: number, history: boolean, purpose?: string): string {
    const visible = this.#visibleHeaders(scope, at, false, purpose)
    const active = new Set(visible.map(h => keyOf(h.source)))
    const headers = history ? this.#visibleHeaders(scope, undefined, true, purpose) : visible
    return digest(headers.map(h => [
      keyOf(h.source), h.changed, active.has(keyOf(h.source)), this.allowed(h.source, ['evidence'], purpose),
      this.allowed(h.source, ['model'], purpose),
    ]))
  }

  /** Keep the original separate. A stage writes only its fragment and the small head. */
  save(book: Book, change: 'all' | 'header' | number, changed = this.advance(book.source.scopeId)): void {
    const { chapters, fragments, ...rest } = book
    const { source } = rest
    const id = keyOf(source)
    // Pack the initial reading plan in one immutable row. Even a 300-chapter
    // book can be registered without exceeding the domain's row limit.
    let updated = change === 'all' ? '0'.repeat(fragments.length) : this.header(source)!.updated
    if (typeof change === 'number' && updated[change] !== '1') {
      updated = updated.slice(0, change) + '1' + updated.slice(change + 1)
    }
    const header: Header = { ...rest, changed, parts: fragments.length, updated }
    this.db.set(docs(source.scopeId), id, header)
    if (change === 'all') {
      this.db.set(bucket(source.scopeId, 'originals'), id, { chapters, fragments })
    } else if (typeof change === 'number') this.db.set(parts(source), String(change), fragments[change])
  }

  #suppress(event: Removal): void {
    const id = keyOf(event)
    const header = this.header(event)
    let barrier = event.barrier
    if (header) {
      // A metadata-only barrier preserves ordering without keeping revoked content.
      this.db.delete(bucket(event.scopeId, 'originals'), id)
      if (header.parts) this.db.set<Cleanup>(cleanup(event.scopeId), id, {
        ref: refOf(event), next: 0, total: header.parts,
      })
      const { source, sequence, changed } = header
      const marker = { ...refOf(source), title: '', digest: source.digest, target: source.target, version: source.version, effectiveAt: source.effectiveAt }
      barrier = { source: marker, sequence, changed }
    }
    if (barrier) {
      if (keyOf(barrier.source) !== id) throw new Error('失效标记对象不匹配')
      this.db.set(docs(event.scopeId), id, { ...barrier, parts: 0, updated: '', revisions: [], attempts: 0 })
    }
    this.db.set(removals(event.scopeId), id, { ...event, barrier })
    // Keep a superseded proposal from reappearing after its replacement loses a source.
    for (const h of this.db.list<Header>(docs(event.scopeId))) {
      const affected = new Set(h.revisions.filter(e => e.evidence.some(c => keyOf(c) === id)).map(e => e.entryId))
      if (affected.size) this.db.set(docs(event.scopeId), keyOf(h.source), {
        ...h, revisions: h.revisions.filter(e => !affected.has(e.entryId)),
      })
    }
  }

  /** Commit the access barrier before batch cleanup. A repeated invalidation
   * or an interrupted handoff can safely finish the remaining tombstoned work. */
  sweep(scopeId: string): void {
    const queue = cleanup(scopeId)
    for (const [id] of this.db.entries<Cleanup>(queue)) {
      while (this.write(() => {
        const work = this.db.get<Cleanup>(queue, id)
        if (!work || !this.removed(work.ref)) return false
        const end = Math.min(work.next + 128, work.total)
        for (let i = work.next; i < end; i++) this.db.delete(parts(work.ref), String(i))
        if (end === work.total) this.db.delete(queue, id)
        else this.db.set(queue, id, { ...work, next: end })
        return end < work.total
      })) { /* next bounded transaction */ }
    }
  }

  invalidate(event: Invalidation): void {
    this.write(() => {
      this.require(event, ['invalidate'])
      if (!['deleted', 'revoked', 'superseded', 'expired', 'invalid'].includes(event.reason)) throw new Error('未知失效原因')
      const clean = { ...refOf(event), operationId: requireText(event.operationId), reason: event.reason }
      const hash = digest(['invalidate', clean])
      if (this.receipt(event.scopeId, event.operationId, hash)) return
      this.#suppress(clean)
      this.acknowledge(event.scopeId, event.operationId, { hash })
      this.advance(event.scopeId)
    })
    this.sweep(event.scopeId)
  }

  /** Only a complete authoritative view changes membership. A partial or
   * delayed page has no deletion semantics and never restores a tombstone. */
  syncPage(input: CatalogPage): 'partial' | 'complete' | 'stale' {
    return this.write(() => {
      const { scopeId, batchId, revision, total, index, entries } = input
      this.require({ scopeId, sourceId: '*', sourceRev: '*' }, ['sync'])
      if (positive(index) > positive(total) || !requireText(batchId) || !positive(revision)) throw new Error('清单页不正确')
      const state = this.state(scopeId)
      let view = state.catalog
      if (view && revision < view.revision) return 'stale'
      if (!view || revision > view.revision) {
        state.catalog = view = { batchId, revision, total, pages: {}, baseline: state.seq, hidden: view?.hidden ?? [] }
      }
      if (view.batchId !== batchId || view.total !== total) throw new Error('批次不匹配')
      const page = entries.map(ref => {
        if (scopeId !== ref.scopeId) throw denied()
        return keyOf(ref)
      })
      if (view.pages[index] && digest(view.pages[index]) !== digest(page)) throw new Error('分页面内容冲突')
      if (!view.pages[index]) {
        view.pages[index] = page
        if (Object.keys(view.pages).length === total) {
          const present = new Set(Object.values(view.pages).flat())
          view.hidden = this.db.list<Header>(docs(scopeId))
            .filter(h => h.sequence <= view!.baseline && !present.has(keyOf(h.source))).map(h => keyOf(h.source))
        }
        this.advance(scopeId, state)
      }
      return Object.keys(view.pages).length === total ? 'complete' : 'partial'
    })
  }

  exportState(scopeId: string, from = 0): KnowledgeTransfer {
    return this.db.transaction(() => {
      this.require({ scopeId, sourceId: '*', sourceRev: '*' }, ['handoff'])
      const state = this.state(scopeId)
      if (!Number.isSafeInteger(from) || from < 0 || from > state.seq) throw new RangeError('交接位置不正确')
      const books = this.db.list<Header>(docs(scopeId)).filter(h => h.changed > from && !this.removed(h.source)).map(h => {
        this.require(h.source, ['handoff', 'read', 'evidence', 'retain'])
        for (const entry of h.revisions) {
          for (const ref of entry.evidence) this.require(ref, ['handoff', 'read', 'evidence', 'retain'])
        }
        return this.#load(h)
      })
      const data = {
        contract: 'knowledge/1' as const, scopeId, from, control: state, books,
        tombstones: this.db.list<Removal>(removals(scopeId)), receipts: this.db.entries<Receipt>(operations(scopeId)),
      }
      return { ...data, digest: digest(data) }
    })
  }

  /** Call only after the host has authenticated the supplying writer domain.
   * The checksum catches transport damage. It does not authenticate a writer. */
  importState(transfer: KnowledgeTransfer): void {
    this.write(() => {
      const { digest: checksum, ...data } = structuredClone(transfer)
      const { scopeId, from, control: incoming, books, tombstones, receipts } = data
      this.require({ scopeId, sourceId: '*', sourceRev: '*' }, ['handoff'])
      const current = this.state(scopeId)
      if (data.contract !== 'knowledge/1' || checksum !== digest(data)) throw new Error('交接格式或校验不符')
      const imported = bucket(scopeId, 'imported')
      if (current.seq === incoming.seq && this.db.get(imported, 'digest') === checksum) return
      if (from !== current.seq || !Number.isSafeInteger(incoming.seq) || incoming.seq < from
        || (incoming.seq > 0 && !incoming.lineage)
        || (from > 0 && incoming.lineage !== current.lineage)) throw new Error('交接来源或连续位置不符')
      for (const event of tombstones) {
        if (event.scopeId !== scopeId) throw denied()
        this.#suppress(event)
      }
      for (const book of books) {
        const { source, chapters } = book
        this.require(source, ['read', 'retain', 'handoff', 'evidence'])
        if (source.scopeId !== scopeId || this.removed(source) || book.sequence > incoming.seq || book.sequence < 1
          || makeBook({ ...source, chapters, operationId: 'validate' }, 32000).source.digest !== source.digest) {
          throw new Error('交接资料缺损或已失效')
        }
        validateReading(book)
        this.save(book, 'all', incoming.seq)
      }
      // Sources can arrive in any order. Check derived references only after
      // staging every book and before making the transaction visible.
      const staged = new Map(books.map(b => [keyOf(b.source), b]))
      for (const book of books) for (const entry of book.revisions) for (const ref of entry.evidence) {
        this.require(ref, ['handoff', 'read', 'retain', 'evidence'])
        if (ref.scopeId !== scopeId || this.removed(ref)) throw denied()
        const origin = staged.get(keyOf(ref)) ?? this.read(ref)
        excerpt(origin, ref)
      }
      for (const [op, receipt] of receipts) this.acknowledge(scopeId, op, receipt)
      this.db.set(control, scopeId, incoming)
      this.db.set(imported, 'digest', checksum)
    })
    this.sweep(transfer.scopeId)
  }
}

export type Books = BuiltinBooks
export const Books = harnessClass('Books', BuiltinBooks, import.meta.url)

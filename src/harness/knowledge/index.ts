import { harnessClass, harnessFunction } from '../parts/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import type {
  CatalogPage, Chapter, Citation, Coverage, Entry, Invalidation, KnowledgeItem, KnowledgeOptions, LookupResult,
  Proposal, Query, SourceInput, SourceRef, Verification,
} from './contracts.ts'
import { Ingestion, type Resolution } from './ingestion.ts'
import { coverage, lookup } from './lookup.ts'
import { chapterEntries, digest, excerpt, keyOf, positive, refOf, requireText } from './reading.ts'
import { Books, type KnowledgeTransfer } from './repository.ts'

export * from './contracts.ts'
export { createKnowledgeReader, type KnowledgeReaderOptions } from './reader.ts'
export type { KnowledgeTransfer, Resolution }

export type EvidenceQuery = SourceRef & { chapterId: string; purpose?: string } & Partial<Pick<Citation, 'start' | 'end' | 'digest'>>

export interface BatchQuestion extends SourceRef {
  operationId: string
  entryId: string
  count: number
}

/** Preserve the evidence grade and applicability when rendering model context. */
function builtinFormatKnowledgeItem(item: KnowledgeItem): string {
  const confidence = { high: '高', medium: '中', low: '低' }[item.confidence]
  const scope = [item.target, item.version, ...item.conditions].filter(Boolean).join('，')
  const context = [scope, item.reason, ...item.gaps].filter(Boolean).join('。')
  const locations = item.evidence.map(e => e.chapterId + ' ' + e.start + '–' + e.end).join('、')
  return '《' + item.title + '》' + item.sourceRev + ' 版 ' + item.chapterTitles.join('、')
    + '（' + locations + '）[' + item.level + '级，置信度' + confidence + '] ' + item.text + '（' + context + '）'
}

/** One instance per authenticated consumer and storage partition. No network
 * access, retention decisions or implicit sharing are assumed by this service. */
class BuiltinKnowledgeManager {
  readonly #books: Books
  readonly #ingestion: Ingestion

  constructor(store: Store, options: KnowledgeOptions = { authorize: () => false }) {
    this.#books = new Books(store, options)
    this.#ingestion = new Ingestion(this.#books)
  }

  async submitSource(input: SourceInput): Promise<Coverage> {
    const ref = refOf(input)
    if (this.#ingestion.register(input)) await this.#ingestion.resume(ref)
    return this.progress(ref)
  }

  async resume(ref: SourceRef): Promise<Coverage> {
    const source = refOf(ref)
    await this.#ingestion.resume(source)
    return this.progress(source)
  }

  reconcileReading(ref: SourceRef, workId: string, result: Resolution): boolean {
    this.#books.require(ref, ['verify'])
    return this.#ingestion.resolve(ref, requireText(workId), result)
  }

  progress(ref: SourceRef): Coverage {
    return coverage(this.#books.read(ref))
  }

  sources(scopeId: string): Coverage[] {
    return this.#books.visible(scopeId, undefined, true).map(coverage)
  }

  /** A missing page or an incomplete restore is not a removal. */
  isRemoved(ref: SourceRef): boolean {
    this.#books.require(ref, ['read'])
    return this.#books.removed(ref)
  }

  basis(scopeId: string): string {
    return this.#books.viewToken(scopeId, this.#books.now(), false)
  }

  lookup(request: Query): Promise<LookupResult> {
    return lookup(this.#books, structuredClone(request))
  }

  readEvidence(ref: EvidenceQuery): Chapter & { text: string } {
    const book = this.#books.read(ref, ['read', 'evidence'], ref.purpose)
    const chapter = book.chapters.find(c => c.id === ref.chapterId)
    if (chapter?.text === undefined) throw new Error('缺少可核对的原文')
    if (ref.start === undefined && ref.end === undefined && ref.digest === undefined) {
      return { ...chapter, text: chapter.text }
    }
    if (ref.start === undefined || ref.end === undefined || ref.digest === undefined) throw new Error('缺少完整引文位置')
    return { ...chapter, text: excerpt(book, { ...ref, start: ref.start, end: ref.end, digest: ref.digest }) }
  }

  /** A personal text copy carries no derived claims, reading jobs or file
   * metadata. Read and authorize just the selected source at release time. */
  exportText(ref: SourceRef): { title: string, text: string, digest: string } {
    const book = this.#books.read(ref, ['read', 'evidence', 'retain', 'handoff'])
    const { source, chapters } = book
    const now = this.#books.now()
    if ((source.effectiveAt ?? -Infinity) > now || (source.expiresAt ?? Infinity) <= now ||
        this.#books.head(source)?.sequence !== book.sequence ||
        chapters.some(ch => ch.text === undefined || ch.missing?.length ||
          (ch.kind !== 'text' && ch.kind !== 'appendix'))) throw new Error('资料已变化或缺少完整正文')
    return { title: source.title, text: chapters.map(ch => ch.text).join(''), digest: source.digest }
  }

  invalidate(input: Invalidation): void { this.#books.invalidate(input) }
  syncPage(input: CatalogPage): 'partial' | 'complete' | 'stale' { return this.#books.syncPage(input) }
  exportState(scopeId: string, from = 0): KnowledgeTransfer { return this.#books.exportState(scopeId, from) }
  importState(transfer: KnowledgeTransfer): void { this.#books.importState(transfer) }

  /** A proposal without a separate evidence check remains level 3. Model text,
   * an approval or a precomputed confidence supplied by the caller is ignored. */
  proposeEntry(proposal: Proposal): Entry {
    return this.#record(structuredClone(proposal))
  }

  /** Independently reproduce the common ceiling-division inference from a
   * single, direct row-limit clause. The input quantity stays an assumption. */
  deriveBatches(question: BatchQuestion): Entry {
    const { count, operationId, entryId } = question
    positive(count)
    const book = this.#books.read(question, ['read', 'propose', 'verify', 'evidence'])
    const base = chapterEntries(book).find(e => e.entryId === entryId)
    const limit = /^每批(?:最多|不超过)\s*([1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)\s*行[。.!！]?$/u.exec(base?.text ?? '')
    if (!base || base.level !== 1 || !limit || !Number.isSafeInteger(Number(limit[1].replaceAll(',', '')))) {
      throw new Error('缺少经核对的每批行数上限')
    }
    if (!coverage(book).complete) {
      throw new Error('资料尚未完成全文核对，暂不能登记批数')
    }
    const perBatch = Number(limit[1].replaceAll(',', ''))
    const batches = (BigInt(count) + BigInt(perBatch) - 1n) / BigInt(perBatch)
    const conditions = [...base.conditions, '按该条款的上限 ' + perBatch + ' 行计算，目标为 ' + count + ' 行']
    const proposal = {
      ...refOf(question), operationId, conditions, text: '导出 ' + count + ' 行至少需要 ' + batches + ' 批。', evidence: base.evidence,
    }
    return this.#record(proposal, {
      method: '整数向上取整 ' + count + ' / ' + perBatch, conditions,
      traceId: digest([base.entryId, count, perBatch]), outcome: 'verified',
    })
  }

  #record(proposal: Proposal, calculation?: Verification): Entry {
    const repo = this.#books
    return repo.write(() => {
      const book = repo.read(proposal, ['read', 'retain', 'propose'])
      const { scopeId, operationId, proofId } = proposal
      const startSeq = repo.state(scopeId).seq
      const sourceId = keyOf(proposal)
      const text = requireText(proposal.text)
      const active = new Map(repo.visible(scopeId, repo.now()).map(b => [keyOf(b.source), b]))
      if (!active.has(sourceId)) throw new Error('知识来源已不适用')
      const seen = new Set<string>()
      const evidence = proposal.evidence.filter(c => {
        const k = JSON.stringify([keyOf(c), c.chapterId, c.start, c.end, c.digest])
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      if (!evidence.length || !evidence.some(c => keyOf(c) === sourceId)) throw new Error('缺少原始来源')
      const excerpts = evidence.map(c => {
        const b = active.get(keyOf(c))
        repo.require(c, ['read', 'evidence'])
        if (!b || b.source.target !== book.source.target || b.source.version !== book.source.version) {
          throw new Error('证据范围或版本不匹配')
        }
        return excerpt(b, c)
      })
      const hash = digest(['proposal', proposal, calculation])
      const receipt = repo.receipt(scopeId, operationId, hash)
      if (receipt) {
        const previous = book.revisions.find(e => e.entryId === receipt.entryId && e.revision === receipt.revision)
        if (!previous) throw new Error('缺少原操作记录')
        return previous
      }
      const id = proposal.entryId ?? digest([sourceId, operationId])
      const previous = book.revisions.findLast(e => e.entryId === id)
      if ((proposal.entryId && !previous) || (previous?.revision ?? 0) !== (proposal.expectedRevision ?? 0)) {
        throw new Error('候选版本已变化')
      }
      let verification = calculation
      if (!verification && proofId && repo.options.verify) {
        repo.require(proposal, ['verify'])
        // The host verifier resolves its own trace and conditions, independently
        // of the model. It must check that the trace proves this exact claim.
        verification = repo.options.verify(structuredClone({ ...proposal, evidence }), excerpts)
        if (!['verified', 'inconclusive', 'refuted'].includes(verification.outcome)
          || requireText(verification.traceId) !== proofId || !requireText(verification.method)
          || !Array.isArray(verification.conditions)) throw new Error('缺少可复查的独立核实记录')
      }
      const entry: Entry = {
        ...refOf(proposal), entryId: id, revision: (previous?.revision ?? 0) + 1, text, evidence,
        conditions: [...new Set([...book.source.conditions ?? [], ...proposal.conditions ?? [], ...verification?.conditions ?? []].map(requireText))],
        level: verification?.outcome === 'verified' ? 2 : 3, ...(verification && { verification }),
        refuted: verification?.outcome === 'refuted',
      }
      repo.require(proposal, ['read', 'retain', 'propose'])
      for (const ref of evidence) repo.require(ref, ['read', 'evidence'])
      if (startSeq !== repo.state(scopeId).seq) throw new Error('核实期间来源变化，请重新核对')
      book.revisions.push(entry)
      repo.save(book, 'header')
      repo.acknowledge(scopeId, operationId, { hash, entryId: id, revision: entry.revision })
      return entry
    })
  }

  history(ref: SourceRef, entryId: string): Entry[] {
    const book = this.#books.read(ref)
    return book.revisions.filter(e => e.entryId === entryId && e.evidence.every(c => {
      try {
        this.readEvidence(c)
        return true
      } catch {
        return false
      }
    }))
  }
}

export type KnowledgeManager = BuiltinKnowledgeManager
export const KnowledgeManager = harnessClass('KnowledgeManager', BuiltinKnowledgeManager, import.meta.url)
export const formatKnowledgeItem = harnessFunction('formatKnowledgeItem', builtinFormatKnowledgeItem, import.meta.url)

import { harnessClass } from '../parts/index.ts'
import { scheduler } from 'node:timers/promises'
import type {
  CrossReview, Finding, Permission, SourceInput, SourceRef, Stage,
} from './contracts.ts'
import { NotExecutedError } from './contracts.ts'
import { InvalidReading } from './reader.ts'
import {
  chapterEntries, checkFindings, digest, extractiveReader, makeBook, positive, reconcile, refOf,
  requestFor, validateCross, type Book, type Fragment, type Pending,
} from './reading.ts'
import type { Books } from './repository.ts'

export type Resolution = { outcome: 'not-executed' | 'invalid' } | { outcome: 'received'; result: Finding[] | CrossReview }

type Unit = Book | Fragment
type Claim = Pending & { book: Book; index: number }
const base: Permission[] = ['read', 'retain', 'extract']
const partAt = (book: Book, index: number): Unit => index < 0 ? book : book.fragments[index]
const changeAt = (index: number) => index < 0 ? 'header' as const : index

/** Every irreversible model invocation has a durable intent. The request id is
 * also the id for an external receipt lookup after a crash. */
class BuiltinIngestion {
  readonly books: Books
  constructor(books: Books) { this.books = books }

  register(input: SourceInput): boolean {
    this.books.require(input, ['import', ...base])
    const book = makeBook(input, positive(this.books.options.maxFragmentChars ?? 12000))
    const { source } = book
    const hash = digest(['submit', source.digest, input.expectedSourceRev])
    return this.books.write(() => {
      this.books.require(source, ['import', ...base])
      if (this.books.removed(source)) throw new Error('该版本已失效')
      if (this.books.receipt(source.scopeId, input.operationId, hash)) return false
      const known = this.books.header(source)
      if (known) {
        if (known.source.digest !== source.digest) throw new Error('同一版本不能覆盖为不同内容，请使用新修订号')
      } else {
        const previous = this.books.head(source)
        if ((previous?.source.sourceRev ?? null) !== (input.expectedSourceRev ?? null)) {
          throw new Error('资料修订已变化，请复核前一版本')
        }
        book.sequence = this.books.advance(source.scopeId)
        this.books.save(book, 'all', book.sequence)
      }
      this.books.acknowledge(source.scopeId, input.operationId, { hash })
      if (known) this.books.advance(source.scopeId)
      return !known
    })
  }

  #claim(ref: SourceRef, index: number): Claim | undefined {
    return this.books.write(() => {
      const book = this.books.read(ref, base, undefined, index)
      const unit = partAt(book, index)
      if (unit.pending || book.cross || this.books.head(book.source)?.sequence !== book.sequence) return
      const part = book.fragments[index]
      if (part?.checked || (index < 0 && book.fragments.some(p => !p.checked))) return
      const stage: Stage = index < 0 ? 'crossCheck' : part.findings ? 'reread' : 'extract'
      const { reader, maxStagesPerSource } = this.books.options
      const gap = book.attempts >= positive(maxStagesPerSource ?? 100000) ? '整份资料的运行次数已达上限'
        : reader?.[stage] && !this.books.allowed(book.source, ['model']) ? '未获准将本资料交给阅读模型' : undefined
      if (gap) {
        if (unit.gap !== gap) {
          unit.gap = gap
          this.books.save(book, changeAt(index))
        }
        return
      }
      const workId = digest([refOf(ref), book.source.digest, stage, index, ++book.attempts])
      unit.pending = { workId, stage }
      delete unit.gap
      this.books.save(book, changeAt(index))
      return { book, index, stage, workId }
    })
  }

  async #perform(claim: Claim): Promise<Finding[] | CrossReview> {
    const { book, index, stage, workId } = claim
    const reader = this.books.options.reader ?? extractiveReader
    if (stage === 'crossCheck') {
      return reader.crossCheck?.(structuredClone({
        workId, source: book.source, entries: chapterEntries(book), chapters: book.chapters,
      })) ?? {}
    }
    return reader[stage](requestFor(book, book.fragments[index], workId))
  }

  /** Also used to reconcile a previously inconclusive remote invocation. */
  resolve(ref: SourceRef, workId: string, resolution: Resolution, slot?: number): boolean {
    return this.books.write(() => {
      const book = this.books.read(ref, base, undefined, slot)
      const index = slot ?? book.fragments.findIndex(p => p.pending?.workId === workId)
      const unit = partAt(book, index)
      if (unit.pending?.workId !== workId) return false
      const { stage } = unit.pending
      if (this.books.options.reader?.[stage]) this.books.require(ref, ['model'])
      // Older jobs may finish only against their immutable, still-authorized version.
      // They cannot change the current head or the newer version's reading list.
      delete unit.pending
      let accepted = false
      if (resolution.outcome !== 'received') {
        unit.gap = resolution.outcome === 'not-executed' ? '请求未执行，可续读' : '已返回的内容未通过校验'
      } else {
        try {
          if (stage === 'crossCheck') {
            if (Array.isArray(resolution.result)) throw new Error('核对格式错误')
            book.cross = validateCross(book, resolution.result)
          } else {
            if (!Array.isArray(resolution.result)) throw new Error('提炼格式错误')
            const part = book.fragments[index]
            const checked = checkFindings(requestFor(book, part, workId), resolution.result)
            if (stage === 'extract') part.findings = checked
            else part.checked = reconcile(book, part, checked)
          }
          accepted = true
        } catch {
          // The model has returned, but failed provenance/format checking. Never store
          // rejected text in an error string used in logs or a context provider.
          unit.gap = '返回内容或原文定位校验失败'
        }
      }
      this.books.save(book, changeAt(index))
      return accepted
    })
  }

  async resume(ref: SourceRef): Promise<void> {
    const { parallelism, maxStagesPerBatch } = this.books.options
    const budget = positive(maxStagesPerBatch ?? 4096)
    const book = this.books.read(ref, base)
    let stages = 0
    const run = async (index: number) => {
      if (stages >= budget) return false
      // Even an entirely synchronous local reader must let the host observe
      // cancellation and permission changes while processing a long source.
      if (stages && stages % 32 === 0) {
        await scheduler.yield()
        if (stages >= budget) return false
      }
      const claim = this.#claim(ref, index)
      if (!claim) return false
      stages++
      let result: Finding[] | CrossReview
      try {
        result = await this.#perform(claim)
      } catch (error) {
        if (error instanceof NotExecutedError) this.resolve(ref, claim.workId, { outcome: 'not-executed' }, index)
        if (error instanceof InvalidReading) this.resolve(ref, claim.workId, { outcome: 'invalid' }, index)
        // A transport error without a receipt is not permission to replay.
        return false
      }
      return this.resolve(ref, claim.workId, { outcome: 'received', result }, index)
    }
    let next = 0
    const read = async () => {
      while (next < book.fragments.length && stages < budget) {
        const i = next++
        const part = book.fragments[i]
        if (part.checked || part.pending) continue
        if (!part.findings && !(await run(i))) continue
        await run(i)
      }
    }
    await Promise.all(Array.from({ length: Math.min(positive(parallelism ?? 3), book.fragments.length) }, read))
    await run(-1)
  }
}

export type Ingestion = BuiltinIngestion
export const Ingestion = harnessClass('Ingestion', BuiltinIngestion, import.meta.url)

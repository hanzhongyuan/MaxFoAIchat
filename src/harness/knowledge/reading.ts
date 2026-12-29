import { harnessFunction } from '../parts/index.ts'
import { createHash } from 'node:crypto'
import type {
  Chapter, Citation, CrossReview, Entry, Finding, Reader, ReadingRequest, SourceInput, SourceMeta, SourceRef, Stage,
} from './contracts.ts'

export interface Fragment {
  chapterId: string
  start: number
  end: number
  findings?: Finding[]
  checked?: Entry[]
  pending?: Pending
  gap?: string
}

export interface Pending { stage: Stage; workId: string }
export interface Book {
  source: SourceMeta
  chapters: Chapter[]
  fragments: Fragment[]
  attempts: number
  cross?: CrossReview
  pending?: Pending
  gap?: string
  /** Manual hypotheses and verification history. */
  revisions: Entry[]
  sequence: number
}

export function requireText(text: string): string {
  if (typeof text !== 'string' || !text.trim()) throw new Error('需要提供非空文字')
  return text
}

export function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('需要正整数')
  return value
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function refOf(source: SourceRef): SourceRef {
  const { scopeId, sourceId, sourceRev } = source
  return { scopeId: requireText(scopeId), sourceId: requireText(sourceId), sourceRev: requireText(sourceRev) }
}

export function keyOf(source: SourceRef): string {
  return JSON.stringify(Object.values(refOf(source)))
}

export function branch(source: Pick<SourceMeta, 'sourceId' | 'scopeId' | 'target' | 'version'>): string {
  return JSON.stringify([source.scopeId, source.sourceId, source.target, source.version])
}

function parseChapters(text: string): Chapter[] {
  const heading = /^(?:#{1,6}[ \t]+|第[〇零一二三四五六七八九十百千两0-9]+[章节篇部]|chapter\s+\d+\b|附录\s*[\dA-Z]+)[^\r\n]*/gim
  const headings = [...text.matchAll(heading)]
  const parts: Chapter[] = []
  const preamble = text.slice(0, headings[0]?.index ?? text.length)
  if (!headings.length || preamble.trim()) parts.push({ id: 'ch1', title: headings.length ? '前言' : '正文', text: preamble })
  for (const [i, match] of headings.entries()) {
    const title = match[0].trim()
    parts.push({
      id: 'ch' + (parts.length + 1), title,
      kind: title.startsWith('附录') ? 'appendix' : 'text',
      text: text.slice(i === 0 && !parts.length ? 0 : match.index, headings[i + 1]?.index ?? text.length),
    })
  }
  return parts
}

function normalizeChapter(raw: Chapter): Chapter {
  const { id, title, text, kind = 'text', header, unit, notes, references } = raw
  requireText(id)
  requireText(title)
  if (!['text', 'table', 'image', 'appendix', 'footnote'].includes(kind)) throw new Error('无法解读章节类型')
  const missing = new Set((raw.missing ?? []).map(requireText))
  if (text === undefined || (kind === 'image' && !text.trim())) missing.add('缺原文或识别结果')
  if (kind === 'table') {
    if (!header && !/^\s*\|.+\|\s*$/m.test(text ?? '')) missing.add('缺表头')
    if (!unit && /\d/.test(text ?? '') && !/\d\s*(?:[%％]|[a-z\u4e00-\u9fff]+)/i.test(text ?? '')) missing.add('数值单位待核对')
  }
  return { id, title, kind, text, header, unit, notes, references: references?.map(requireText), missing: [...missing] }
}

// End a fragment at a source boundary when possible, retaining every source character.
function fragmentsOf(chapter: Chapter, size: number): Fragment[] {
  const text = chapter.text
  if (text === undefined) return []
  const fragments: Fragment[] = []
  let start = 0
  do {
    let end = Math.min(start + size, text.length)
    if (end < text.length) {
      const lastBreak = Math.max(...['\n', '。', '！', '？', '.', ';', '；'].map(ch => text.lastIndexOf(ch, end - 1)))
      if (lastBreak >= start + Math.floor(size / 2)) end = lastBreak + 1
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end++
    }
    fragments.push({ chapterId: chapter.id, start, end })
    start = end
  } while (start < text.length)
  return fragments
}

function builtinMakeBook(input: SourceInput, size: number): Book {
  const { text, title, publisher, publishedAt, location, target, version, effectiveAt, expiresAt } = input
  if ((text === undefined) === (input.chapters === undefined)) throw new Error('请提供正文或章节清单其中之一')
  if ([publishedAt, effectiveAt, expiresAt].some(t => t !== undefined && !Number.isSafeInteger(t))
    || (effectiveAt !== undefined && expiresAt !== undefined && effectiveAt >= expiresAt)) throw new RangeError('资料有效期不正确')
  const chapters = (input.chapters ?? parseChapters(requireText(text!))).map(normalizeChapter)
  if (!chapters.length || new Set(chapters.map(c => c.id)).size !== chapters.length) throw new Error('缺少章节或重复编号')
  const metadata = {
    ...refOf(input), title: requireText(title), publisher, publishedAt, location, target, version,
    effectiveAt, expiresAt, conditions: input.conditions?.map(requireText),
  }
  return {
    source: { ...metadata, digest: digest([metadata, chapters]) }, chapters,
    fragments: chapters.flatMap(ch => fragmentsOf(ch, size)),
    attempts: 0, revisions: [], sequence: 0,
  }
}

export function requestFor(book: Book, part: Fragment, workId: string): ReadingRequest {
  const chapter = book.chapters.find(c => c.id === part.chapterId)!
  const text = chapter.text!
  return structuredClone({
    workId, source: book.source, chapter: { ...chapter, text: text.slice(part.start, part.end) },
    start: part.start, end: part.end,
    before: text.slice(Math.max(0, part.start - 160), part.start),
    after: text.slice(part.end, part.end + 160),
  })
}

// The built-in reader is extractive. It never attributes a model-generated
// paraphrase to the source or turns a supposition into a calculation.
function quoteSentences({ chapter, start }: ReadingRequest): Finding[] {
  const findings: Finding[] = []
  for (const m of chapter.text.matchAll(/[^\r\n。！？]+[。！？]?/gu)) {
    const quote = m[0].trim()
    if (!quote || (quote === chapter.title && !/[。！？]/u.test(quote))) continue
    findings.push({ quote, start: start + m.index + m[0].indexOf(quote) })
  }
  return findings
}

// Independently scan the original offsets on the second pass. Do not reuse
// the extraction list or a generated summary as evidence for itself.
function rereadSentences({ chapter, start }: ReadingRequest): Finding[] {
  const findings: Finding[] = []
  let from = 0
  for (let i = 0; i <= chapter.text.length; i++) {
    if (i < chapter.text.length && !'。！？\r\n'.includes(chapter.text[i])) continue
    const raw = chapter.text.slice(from, i + 1)
    const quote = raw.trim()
    if (quote && !/^[。！？]$/u.test(quote) && (quote !== chapter.title || /[。！？]/u.test(quote))) {
      findings.push({ quote, start: start + from + raw.indexOf(quote) })
    }
    from = i + 1
  }
  return findings
}

export const extractiveReader: Reader = { extract: quoteSentences, reread: rereadSentences }

export function checkFindings(request: ReadingRequest, findings: Finding[]): Finding[] {
  const checked: Finding[] = []
  for (const f of findings) {
    const quote = requireText(f.quote)
    const first = f.start === undefined ? request.chapter.text.indexOf(quote) : f.start - request.start
    if (first < 0 || (f.start === undefined && first !== request.chapter.text.lastIndexOf(quote))) {
      throw new Error('引文不存在或位置不唯一')
    }
    const start = f.start ?? request.start + first
    const pos = start - request.start
    if (!Number.isSafeInteger(start) || pos < 0 || !request.chapter.text.startsWith(quote, pos)) throw new Error('引文位置不符')
    const text = requireText(f.text ?? quote)
    const conditions = f.conditions?.map(requireText) ?? []
    const topic = f.topic === undefined ? undefined : requireText(f.topic)
    const value = f.value === undefined ? undefined : requireText(f.value)
    checked.push({ start, quote, text, conditions, topic, value })
  }
  return checked
}

/** Normalize the measured value only, keeping version, subject, negation and units. */
function numericClaim(text: string): [string, string] | undefined {
  const s = text.normalize('NFKC').trim().replace(/(?<=\d),(?=\d{3}(\D|$))/g, '').replace(/[。.!！]+$/u, '')
  const match = /(?<![a-zA-Z\d])([+-]?\d+(?:\.\d+)?)([^\d]*)$/u.exec(s)
  if (!match || !match.index) return undefined
  const left = s.slice(0, match.index).toLowerCase().replace(/\s+/g, '')
  // Page labels, dates and numbered list items do not assert mutually
  // exclusive values. Only infer a topic for an explicit quantity or bound.
  if (!/(?:最多|最大|至少|最小|不超过|不得超过|不低于|不小于|小于|大于|等于|有效期|期限|每批|上限|下限|时长|数量|为|是|[:=<>≤≥]|limit|atmost|atleast|maximum|minimum)$/u.test(left)) return undefined
  const value = match[1].replace(/^\+/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  return [left.replace(/(?:为|是|[:=])$/u, '') + '#' + match[2].replace(/\s+/g, ''), value]
}

function evidence(source: SourceRef, chapterId: string, start: number, quote: string): Citation {
  return { ...refOf(source), chapterId, start, end: start + quote.length, digest: digest(quote) }
}

export function excerpt(book: Book, ref: Citation): string {
  const chapter = book.chapters.find(c => c.id === ref.chapterId)
  if (chapter?.text === undefined || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end)
    || ref.start < 0 || ref.end <= ref.start || ref.end > chapter.text.length) throw new Error('引文超出原文范围')
  const quote = chapter.text.slice(ref.start, ref.end)
  if (digest(quote) !== ref.digest || keyOf(ref) !== keyOf(book.source)) throw new Error('原文版本或定位不符')
  return quote
}

export function reconcile(book: Book, part: Fragment, reread: Finding[]): Entry[] {
  const chapter = book.chapters.find(c => c.id === part.chapterId)!
  const entries = new Map<string, Entry>()
  const marker = (f: Finding) => JSON.stringify([f.start, f.quote, f.text, f.conditions])
  const first = new Set(part.findings!.map(marker))
  const second = new Set(reread.map(marker))
  for (const f of [...part.findings!, ...reread]) {
    const text = f.text!
    const id = digest([keyOf(book.source), part.chapterId, marker(f)])
    if (entries.has(id)) continue
    const numeric = numericClaim(text)
    const conditions = [...new Set([
      ...book.source.conditions ?? [], ...f.conditions ?? [], ...[chapter.header, chapter.unit, chapter.notes].filter((v): v is string => !!v),
    ])]
    // Do not upgrade a clipped sentence or a selectively quoted fragment with a missing negation.
    const raw = chapter.text!
    const end = f.start! + f.quote.length
    let before = f.start! - 1
    while (before >= 0 && /[ \t]/u.test(raw[before])) before--
    const startsSentence = before < 0 || /[。！？\n\r]/u.test(raw[before])
    const endsSentence = end === raw.length || /[。！？]$/u.test(f.quote) || /^\s*[\n\r]/.test(raw.slice(end))
    const direct = text === f.quote && first.has(marker(f)) && second.has(marker(f))
      && startsSentence && endsSentence && !chapter.missing?.length
      && (f.conditions ?? []).every(condition => raw.includes(condition) || book.source.conditions?.includes(condition))
    entries.set(id, {
      ...refOf(book.source), entryId: id, revision: 1, text, conditions, level: direct ? 1 : 3,
      evidence: [evidence(book.source, chapter.id, f.start!, f.quote)],
      topic: f.topic ?? numeric?.[0], value: f.value ?? numeric?.[1],
    })
  }
  return [...entries.values()]
}

export function chapterEntries(book: Book): Entry[] {
  return book.fragments.flatMap(part => part.checked ?? [])
}

export function validateCross(book: Book, review: CrossReview): CrossReview {
  const ids = new Set(chapterEntries(book).map(e => e.entryId))
  const gaps = new Set((review.gaps ?? []).map(requireText))
  for (const chapter of book.chapters) {
    for (const id of chapter.references ?? []) {
      if (!book.chapters.some(c => c.id === id)) gaps.add(chapter.id + ' 缺少交叉引用 ' + id)
    }
  }
  const links = (review.links ?? []).map(({ left, right, kind }) => {
    if (!ids.has(left) || !ids.has(right) || left === right || !['conflict', 'exception', 'related'].includes(kind)) {
      throw new Error('跨章关系与已核条目不匹配')
    }
    return { left, right, kind }
  })
  return { links, gaps: [...gaps] }
}

/** Parsed but not yet checked text is strictly a lead. */
export function provisional(book: Book, part: Fragment): Entry | undefined {
  const chapter = book.chapters.find(c => c.id === part.chapterId)!
  const text = chapter.text!.slice(part.start, part.end)
  if (!text.trim()) return
  return {
    ...refOf(book.source), entryId: digest([keyOf(book.source), chapter.id, part.start, 'raw']),
    revision: 1, text, level: 3, conditions: book.source.conditions ?? [],
    evidence: [evidence(book.source, chapter.id, part.start, text)],
  }
}

export const makeBook = harnessFunction('makeBook', builtinMakeBook, import.meta.url)

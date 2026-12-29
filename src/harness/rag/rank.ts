import { harnessClass, harnessFunction } from '../parts/index.ts'

/** Ranking accepts a single already-authorized view. No corpus-wide statistics are shared. */
export interface RankItem {
  id: string
  text: string
  vector?: readonly number[]
}

export interface RankOptions {
  limit?: number
  queryVector?: readonly number[]
  /** Trusted local encoder only. Network encoders need separate grants. */
  embed?: (text: string) => readonly number[]
  /** If a requested vector path fails, notify a caller that reports its own coverage. */
  strictVector?: boolean
  dictionary?: readonly string[]
  k?: number
  /** Reduce a dense list's vote for weak matches, without dropping dense-only hits. */
  weightByCosine?: boolean
  minCosine?: number
}

export interface RankHit {
  id: string
  score: number
  bm25: number
  cosine: number
}

export interface TermIndex {
  length: number
  counts: Record<string, number>
}

const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' })
const concepts = ['验证码', '周报', '月报', '年报', '有效期', '验收', '税', '章', '不予', '禁止']
const han = /\p{Script=Han}/gu
const ids = /[a-z0-9]+(?:[._:/-][a-z0-9]+)*/g
const normalized = (text: string) => text.normalize('NFKC').toLowerCase().trim()
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/** Keep separate fields for words, whole identifiers and low-weight Han unigrams.
 * No synthetic adjacent pairs, e.g. the boundary in "今天不需要". */
function builtinIndexText(text: string, dictionary: readonly string[] = []): TermIndex {
  const source = normalized(text)
  const counts: Record<string, number> = Object.create(null)
  const add = (key: string) => { counts[key] = (counts[key] ?? 0) + 1 }
  let length = 0
  for (const part of segmenter.segment(source)) {
    if (!part.isWordLike) continue
    length++
    add('w:' + part.segment)
  }
  for (const term of [...concepts, ...dictionary]) {
    const word = normalized(term)
    if (!word || counts['w:' + word]) continue
    for (let start = source.indexOf(word); start !== -1; start = source.indexOf(word, start + word.length)) {
      add('w:' + word)
    }
  }
  for (const key of source.match(ids) ?? []) add('i:' + key)
  for (const char of source.match(han) ?? []) add('c:' + char)
  return { counts, length: Math.max(length, 1) }
}

/** Only retain counts of terms in this query while scanning a large allowed set. */
class BuiltinBm25 {
  readonly #query: string[]
  readonly #frequencies = new Map<string, number>()
  readonly #matches = new Map<string, { length: number, terms: [string, number][] }>()
  #size = 0
  #length = 0

  constructor(query: string, dictionary: readonly string[] = []) {
    this.#query = Object.keys(indexText(query, dictionary).counts)
  }

  add(id: string, doc: TermIndex): void {
    this.#size++
    this.#length += doc.length
    const terms: [string, number][] = []
    for (const key of this.#query) {
      const tf = doc.counts[key]
      if (!tf) continue
      terms.push([key, tf])
      this.#frequencies.set(key, (this.#frequencies.get(key) ?? 0) + 1)
    }
    if (terms.length) this.#matches.set(id, { length: doc.length, terms })
  }

  *scores(): IterableIterator<[string, number]> {
    const average = this.#length / this.#size
    const k1 = 1.2
    const b = 0.75
    for (const [id, {length, terms}] of this.#matches) {
      let score = 0
      const adjusted = k1 * (1 - b + b * length / average)
      for (const [term, tf] of terms) {
        const df = this.#frequencies.get(term)!
        const idf = Math.log1p((this.#size - df + 0.5) / (df + 0.5))
        const weight = term.startsWith('i:') ? 3 : term.startsWith('c:') ? 0.08 : 1
        score += weight * idf * (tf * (k1 + 1)) / (tf + adjusted)
      }
      yield [id, score]
    }
  }
}

/** Scale before summing squares so finite components cannot overflow the norm. */
export function unitVector(vector?: readonly number[]): number[] | undefined {
  if (!vector?.length) return
  let scale = 0
  for (const n of vector) {
    if (!Number.isFinite(n)) return
    scale = Math.max(scale, Math.abs(n))
  }
  if (!scale) return
  const scaled = Array.from(vector, n => n / scale)
  const norm = Math.sqrt(scaled.reduce((sum, x) => sum + x * x, 0))
  return scaled.map(x => x / norm)
}

export function cosine(a: readonly number[], b: readonly number[]): number | undefined {
  if (!a.length || a.length !== b.length) return
  let value = 0
  for (let i = 0; i < a.length; i++) value += a[i] * b[i]
  if (Number.isFinite(value)) return Math.min(1, Math.max(-1, value))
}

export function rankLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid result limit')
  return limit
}

type Pair = [id: string, value: number]
const descending = (a: Pair, b: Pair) => b[1] - a[1] || compareId(a[0], b[0])

/** Bounded heap, worst candidate at the root. Input contains unique IDs. */
class BuiltinTopScores {
  readonly #heap: Pair[] = []
  readonly #limit: number

  constructor(limit: number) { this.#limit = limit }

  add(id: string, value: number) {
    if (!this.#limit || !Number.isFinite(value)) return
    const pair: Pair = [id, value]
    const heap = this.#heap
    let index = heap.length
    if (index < this.#limit) {
      while (index > 0) {
        const parent = (index - 1) >> 1
        if (descending(pair, heap[parent]) <= 0) break
        heap[index] = heap[parent]
        index = parent
      }
    } else {
      if (descending(pair, heap[0]) >= 0) return
      index = 0
      while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1
        if (child + 1 < heap.length && descending(heap[child + 1], heap[child]) > 0) child++
        if (descending(pair, heap[child]) >= 0) break
        heap[index] = heap[child]
        index = child
      }
    }
    heap[index] = pair
  }

  sorted(): Pair[] { return [...this.#heap].sort(descending) }
}

function builtinFuse(terms: Pair[], vectors: Pair[], limit: number, k = 60, weightByCosine = false): RankHit[] {
  if (!Number.isFinite(k) || k < 0) throw new RangeError('Invalid RRF constant')
  const results = new Map<string, RankHit>()
  const add = (items: Pair[], field: 'bm25' | 'cosine') => {
    items.forEach(([id, value], i) => {
      const hit = results.get(id) ?? { id, score: 0, bm25: 0, cosine: 0 }
      hit[field] = value
      const weight = field === 'cosine' && weightByCosine ? Math.min(1, Math.max(0, value)) : 1
      hit.score += weight / (k + i + 1)
      results.set(id, hit)
    })
  }
  add(terms, 'bm25')
  add(vectors, 'cosine')
  return [...results.values()].sort((a, b) => b.score - a.score || compareId(a.id, b.id)).slice(0, limit)
}

function encode(encoder: RankOptions['embed'], text: string) {
  try { return encoder?.(text) } catch { return undefined }
}

/** One-shot search for authorized, current catalogues. Caller-supplied vectors must
 * come from one model revision. Use RagIndex for managed coverage and revision checks. */
function builtinRankHybrid<T extends RankItem>(
  items: readonly T[], query: string, options: RankOptions = {},
): RankHit[] {
  const limit = rankLimit(options.limit, items.length)
  if (!limit || !items.length) return []
  const browse = !query.trim()
  const dictionary = options.dictionary
  const bm25 = new Bm25(query, dictionary)
  const vector = !browse && unitVector(options.queryVector ?? encode(options.embed, query))
  if (!browse && !vector && options.strictVector && (options.queryVector || options.embed)) {
    throw new Error('Query vector unavailable')
  }
  const dense: Pair[] = []
  const seen = new Map<string, string>()
  for (const item of items) {
    if (seen.has(item.id)) {
      if (seen.get(item.id) !== item.text) throw new Error('Conflicting catalogue entry')
      continue
    }
    seen.set(item.id, item.text)
    if (browse) continue
    bm25.add(item.id, indexText(item.text, dictionary))
    if (!vector) continue
    const raw = item.vector ?? encode(options.embed, item.text)
    // An out-of-vocabulary document remains in BM25. Its lack of a representation
    // must not suppress valid semantic matches for other documents in this catalogue.
    if (raw?.length === 0) continue
    const candidate = unitVector(raw)
    const score = candidate && cosine(vector, candidate)
    if (score === undefined && options.strictVector) throw new Error('Document vector unavailable')
    if (score !== undefined && score > (options.minCosine ?? 0)) dense.push([item.id, score])
  }
  if (browse) return [...seen.keys()].sort(compareId).slice(0, limit)
    .map(id => ({ id, score: 0, bm25: 0, cosine: 0 }))
  return fuse([...bm25.scores()].sort(descending), dense.sort(descending), limit, options.k, options.weightByCosine)
}

export const indexText = harnessFunction('indexText', builtinIndexText, import.meta.url)
export type Bm25 = BuiltinBm25
export const Bm25 = harnessClass('Bm25', BuiltinBm25, import.meta.url)
export type TopScores = BuiltinTopScores
export const TopScores = harnessClass('TopScores', BuiltinTopScores, import.meta.url)
export const fuse = harnessFunction('fuse', builtinFuse, import.meta.url)
export const rankHybrid = harnessFunction('rankHybrid', builtinRankHybrid, import.meta.url)

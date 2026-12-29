import { harnessFunction } from '../parts/index.ts'
import type { Coverage, Entry, KnowledgeItem, LookupResult, Query, SourceRef } from './contracts.ts'
import { chapterEntries, digest, excerpt, keyOf, positive, provisional, type Book } from './reading.ts'
import type { Books } from './repository.ts'
import { rankHybrid } from '../rag/index.ts'

// A chapter or table containing thousands of copies of one rule must not
// materialize a quadratic graph. Never silently treat an omitted link as proof.
const maxPeers = 32

function groupLinks(books: Book[], entries: Entry[], active?: Set<string>) {
  const related = new Map<string, Set<string>>()
  const conflicts = new Map<string, Set<string>>()
  const bySource = new Map(books.map(b => [keyOf(b.source), b]))
  const ids = new Set(entries.map(e => e.entryId))
  const overflow = new Set<string>()
  function connect(graph: Map<string, Set<string>>, left: string, right: string) {
    if (!ids.has(left) || !ids.has(right) || left === right) return
    for (const [a, b] of [[left, right], [right, left]]) {
      if (!graph.has(a)) graph.set(a, new Set())
      const peers = graph.get(a)!
      if (peers.size < maxPeers) peers.add(b)
      else if (!peers.has(b)) overflow.add(a)
    }
  }
  const byTopic = new Map<string, Map<string, string[]>>()
  const byChapter = new Map<string, string[]>()
  const direct = new Map<string, string>()
  const chapterKey = (id: string, chapter: string) => JSON.stringify([id, chapter])
  for (const e of entries) {
    const source = bySource.get(keyOf(e))!.source
    for (const c of e.evidence) {
      const k = chapterKey(keyOf(c), c.chapterId)
      if (e.level === 1) direct.set(digest(c), e.entryId)
      if (!byChapter.has(k)) byChapter.set(k, [])
      byChapter.get(k)!.push(e.entryId)
    }
    if (!e.topic || e.value === undefined) continue
    const archive = active && !active.has(keyOf(source)) ? keyOf(source) : undefined
    const k = JSON.stringify([archive, source.target, source.version, e.topic, [...e.conditions].sort()])
    const values = byTopic.get(k) ?? new Map<string, string[]>()
    if (!values.has(e.value)) values.set(e.value, [])
    values.get(e.value)!.push(e.entryId)
    byTopic.set(k, values)
  }
  for (const values of byTopic.values()) {
    if (values.size < 2) continue
    for (const [value, group] of values) {
      const alternatives: string[] = []
      for (const [other, sources] of values) {
        if (other !== value) alternatives.push(sources[0])
        if (alternatives.length > maxPeers) break
      }
      for (const id of group) for (const other of alternatives) connect(conflicts, id, other)
    }
  }
  for (const book of books) {
    for (const { left, right, kind } of book.cross?.links ?? []) {
      connect(kind === 'conflict' ? conflicts : related, left, right)
    }
    const id = keyOf(book.source)
    for (const c of book.chapters) {
      for (const ref of c.references ?? []) {
        const left = byChapter.get(chapterKey(id, c.id)) ?? []
        const right = byChapter.get(chapterKey(id, ref)) ?? []
        for (const l of left) for (const r of right.slice(0, maxPeers + 1)) connect(related, l, r)
        for (const r of right.slice(maxPeers + 1)) for (const l of left.slice(0, maxPeers + 1)) connect(related, l, r)
      }
    }
  }
  // A verified deduction is conditional on its premises. Keep new counterevidence
  // attached even when the deduction, rather than its source, is the best match.
  for (const e of entries) if (e.level !== 1) {
    for (const c of e.evidence) {
      const premise = direct.get(digest(c))
      if (!premise) continue
      connect(related, e.entryId, premise)
      for (const contrary of conflicts.get(premise) ?? []) connect(conflicts, e.entryId, contrary)
    }
  }
  return { related, conflicts, overflow }
}

export function coverage(book: Book): Coverage {
  const unsettled: Coverage['unsettled'] = []
  if (book.pending) unsettled.push(book.pending)
  const grouped = new Map<string, Book['fragments']>()
  for (const p of book.fragments) {
    if (!grouped.has(p.chapterId)) grouped.set(p.chapterId, [])
    grouped.get(p.chapterId)!.push(p)
  }
  const chapters = book.chapters.map(ch => {
    const parts = grouped.get(ch.id) ?? []
    const gaps = new Set(ch.missing ?? [])
    for (const part of parts) {
      if (part.pending) unsettled.push({ ...part.pending, chapterId: ch.id })
      if (part.gap) gaps.add(part.gap)
      else if (part.pending) gaps.add('请求已登记，等待结果或回执核对')
      else if (!part.checked) gaps.add(part.findings ? '待独立核对' : '待精读')
    }
    return {
      id: ch.id, title: ch.title, fragments: parts.length,
      extracted: parts.filter(p => p.findings).length, checked: parts.filter(p => p.checked).length,
      complete: !!parts.length && !gaps.size, gaps: [...gaps],
    }
  })
  const gaps = chapters.flatMap(ch => ch.gaps.map(g => ch.id + ' ' + g))
  if (book.cross) gaps.push(...book.cross.gaps ?? [])
  else gaps.push(book.gap ?? (book.pending ? '全文核对等待回执' : '待全文核对'))
  const { conflicts, overflow } = groupLinks([book], chapterEntries(book))
  const pairs: string[][] = []
  let conflictsTruncated = false
  for (const [a, others] of conflicts) {
    if (overflow.has(a)) conflictsTruncated = true
    for (const b of others) if (a < b) {
      if (pairs.length < maxPeers) pairs.push([a, b])
      else conflictsTruncated = true
    }
  }
  const checked = chapters.filter(ch => ch.complete).length
  const complete = checked === chapters.length && !!book.cross && !gaps.length
  return {
    ...book.source, chapters, unsettled, checked, total: chapters.length, attempts: book.attempts,
    complete, gaps, conflicts: pairs, conflictsTruncated, state: complete ? conflicts.size ? 'conflict' : 'complete' : 'partial',
  }
}

export function latestProposals(book: Book): Entry[] {
  const latest = new Map<string, Entry>()
  for (const e of book.revisions) latest.set(e.entryId, e)
  return [...latest.values()].filter(e => !e.refuted)
}

function project(repo: Books, query: Query) {
  const { scopeId, sourceId, sourceRev, target, version, purpose } = query
  const when = query.at ?? repo.now()
  if (!Number.isSafeInteger(when)) throw new RangeError('不支持的查询时点')
  const current = repo.visible(scopeId, when, false, purpose)
  const currentRefs = new Set(current.map(b => keyOf(b.source)))
  const available = query.history || (sourceRev && sourceId)
    ? repo.visible(scopeId, undefined, true, purpose) : current
  const books = available.filter(({ source: s }) => repo.allowed(s, ['evidence'], purpose) &&
    (target === undefined || target === s.target) && (version === undefined || version === s.version || query.history)
    && (sourceId === undefined || sourceId === s.sourceId) && (sourceRev === undefined || sourceRev === s.sourceRev))
  const bySource = new Map(available.map(b => [keyOf(b.source), b]))
  const progress = new Map(books.map(b => [keyOf(b.source), coverage(b)]))
  const entries: Entry[] = []
  for (const book of books) {
    entries.push(...chapterEntries(book))
    for (const part of book.fragments) {
      if (!part.checked) {
        const e = provisional(book, part)
        if (e) entries.push(e)
      }
    }
    for (const e of latestProposals(book)) {
      if (e.evidence.every(ref => {
        const origin = bySource.get(keyOf(ref))
        return !!origin && currentRefs.has(keyOf(ref)) && repo.allowed(ref, ['evidence'], purpose) && !!excerpt(origin, ref).length
      })) entries.push(e)
    }
  }
  const { related, conflicts, overflow } = groupLinks(books, entries, currentRefs)
  const result = new Map<string, KnowledgeItem>()
  for (const entry of entries) {
    const source = bySource.get(keyOf(entry))!.source
    const { title, publishedAt, publisher, target, version, location, effectiveAt, expiresAt } = source
    const chapterTitles = [...new Set(entry.evidence.map(c => bySource.get(keyOf(c))!.chapters.find(ch => ch.id === c.chapterId)!.title))]
    const missing = progress.get(keyOf(entry))!.gaps
    const gaps = overflow.has(entry.entryId) ? [...missing, '关联依据较多，需要补读后再判断'] : missing
    const historical = !currentRefs.has(keyOf(entry)) || (query.version !== undefined && query.version !== version)
    const disputes = [...conflicts.get(entry.entryId) ?? []]
    const item: KnowledgeItem = {
      ...entry, title, chapterTitles, target, version, publishedAt, publisher, historical, gaps,
      location, effectiveAt, expiresAt,
      related: [...related.get(entry.entryId) ?? []], conflicts: disputes,
      confidence: 'high',
      reason: entry.level === 1 ? '本版原句及位置经回读核对，仅说明资料所述' : '核实方法为' + entry.verification?.method,
    }
    if (disputes.length || historical || gaps.length || entry.level === 3) {
      item.confidence = 'low'
      item.reason = disputes.length ? '相关条款相互矛盾，请核对双方依据'
        : historical ? '仅供历史追溯，不能推定当前版本适用'
          : gaps.length ? '覆盖不完整，需核实缺项与例外' : '缺少独立核实，仅作线索'
    } else if ((!query.version && version) || (!query.target && target) || entry.conditions.length) {
      item.confidence = 'medium'
      item.reason = '需确认对象、版本及适用条件'
    }
    result.set(entry.entryId, item)
  }
  return { result, progress }
}

async function builtinLookup(repo: Books, query: Query): Promise<LookupResult> {
  const limit = positive(query.limit ?? 8)
  const view = () => repo.viewToken(query.scopeId, query.at ?? repo.now(), !!(query.history || query.sourceRev), query.purpose)
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = view()
    const { result, progress } = project(repo, query)
    const gaps = new Set<string>()
    const docs = [...result.values()].map(e => ({
      id: e.entryId, text: [e.title, ...e.chapterTitles, e.version, e.target, e.text, ...e.conditions].filter(Boolean).join(' '),
    }))
    const encoder = repo.options.embed
    const grants = new Map<string, Map<string, SourceRef>>()
    const permitted = (ref: SourceRef) => repo.allowed(ref, ['read', 'evidence', 'model'], query.purpose)
    if (encoder) for (const doc of docs) {
      const sources = grants.get(doc.text) ?? new Map<string, SourceRef>()
      for (const ref of result.get(doc.id)!.evidence) sources.set(keyOf(ref), ref)
      grants.set(doc.text, sources)
    }
    const embed = encoder && [...grants.values()].every(sources => [...sources.values()].every(permitted))
      ? (text: string) => {
          for (const ref of grants.get(text)?.values() ?? []) {
            if (!permitted(ref) || repo.removed(ref)) throw new Error('编码授权变化')
          }
          return encoder(text)
        } : undefined
    if (!embed && query.query && docs.length) gaps.add('语义检索未启用，仅检索关键词')
    let ranked: { id: string }[]
    try {
      ranked = rankHybrid(docs, query.query, { limit, embed, strictVector: !!embed })
    } catch {
      if (embed) gaps.add('语义检索不可用，仅检索关键词')
      ranked = rankHybrid(docs, query.query, { limit })
    }
    const selected = new Set(ranked.map(r => r.id))
    // Iterate newly added links as well. A top-k truncation must not suppress counterevidence.
    for (const id of selected) {
      const entry = result.get(id)!
      for (const other of [...entry.conflicts, ...entry.related]) selected.add(other)
      for (const gap of entry.gaps) gaps.add(entry.title + ' ' + gap)
    }
    if (!selected.size) for (const p of progress.values()) for (const gap of p.gaps) gaps.add(p.title + ' ' + gap)
    if (view() !== before) continue
    return { items: [...selected].map(id => result.get(id)!), gaps: [...gaps] }
  }
  return { items: [], gaps: ['授权或资料范围变化，请重新查询'] }
}

export const lookup = harnessFunction('lookupKnowledge', builtinLookup, import.meta.url)

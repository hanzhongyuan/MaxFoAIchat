import type { ImpactView, TaskView } from '../shared/api.ts'
import type { MemoryLibrary } from './library.ts'

type Source = Pick<MemoryLibrary, 'basis' | 'changesSince'>
type Delta = ReturnType<Source['changesSince']>
type Change = ImpactView['changes'][number]
type Location = ImpactView['locations'][number]
type Previous = { version: string, text: string, basis?: string }
interface Line {
  number: number
  text: string
  label: string
  chapter?: string
}
interface Part { label: string, text: string }

const chapter = /第[零〇一二三四五六七八九十百千万两0-9]{1,12}[章节篇部]/gu
const citation = /[【[]\s*(?:memory|记忆|来源)\s*[:：]\s*([a-z0-9_-]+)(?:@v?\d+)?\s*[\]】]/giu
const heading = /^第[零〇一二三四五六七八九十百千万两0-9]{1,12}[章节篇部](?:\s|[：:、.．]|$)/u
const summary = /^(摘要|汇总|总结|结论|译文)(?:[：:]|$)/u
const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')

/** Only use the immutable candidate supplied by automation. Preserve the original
 * line endings and all whitespace when comparing sections, even in an unchanged draft. */
function document(text: string) {
  // A large or opaque artifact can still be reviewed, but an incomplete scan
  // should never be reported as a precise list of affected sections.
  if (text.length > 500_000 || text.includes('\0')) return
  const lines: Line[] = []
  const parts: Part[] = []
  let label = '', key: string | undefined
  let paragraph = 0
  for (const match of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) {
    if (!match[0]) continue
    if (lines.length >= 12_000) return
    const raw = match[1].trim()
    const markdown = /^#{1,6}\s+(.+)$/u.exec(raw)
    const title = markdown?.[1] ?? summary.exec(raw)?.[1] ?? (heading.test(raw) && raw.length <= 120 ? raw : '')
    if (title) {
      label = title.slice(0, 120)
      key = heading.test(label) ? label.match(chapter)?.[0] : undefined
      parts.push({ label, text: '' })
    } else if (!parts.length || (!label && raw && !lines.at(-1)?.text)) {
      parts.push({ label: '第' + (++paragraph) + '段', text: '' })
    }
    const part = parts.at(-1)!
    part.text += match[0]
    lines.push({ number: lines.length + 1, text: raw, label: part.label, chapter: key })
  }
  return { lines, parts }
}

/** Added/deleted headings, reordered paragraphs, and whitespace-only edits are
 * changes as well. Compare equal text first so inserting a section does not
 * mark every subsequent paragraph as rewritten. */
function compare(before: Part[], after: Part[]) {
  const positions = new Map<string, number[]>()
  for (let i = before.length - 1; i >= 0; i--) {
    const text = before[i].text
    if (!positions.has(text)) positions.set(text, [])
    positions.get(text)!.push(i)
  }
  const matched = new Set<number>()
  const changed: string[] = []
  const edits: Part[] = []
  let last = -1
  for (const part of after) {
    const index = positions.get(part.text)?.pop()
    if (index === undefined) { edits.push(part); continue }
    matched.add(index)
    if (index < last) changed.push('移动「' + part.label + '」')
    last = Math.max(index, last)
  }
  const remaining = new Map<string, number>()
  before.forEach(({ label }, i) => {
    if (!matched.has(i)) remaining.set(label, (remaining.get(label) ?? 0) + 1)
  })
  for (const { label } of edits) {
    const count = remaining.get(label) ?? 0
    changed.push((count ? '修改' : '新增') + '「' + label + '」')
    if (count) remaining.set(label, count - 1)
  }
  for (const [label, count] of remaining) {
    if (count) changed.push('删除「' + label + '」' + (count > 1 ? ' × ' + count : ''))
  }
  if (changed.length > 48) changed.splice(48, changed.length, '另有 ' + (changed.length - 48) + ' 项改动')
  return { unchanged: matched.size, changed }
}

function excerpt(text: string, focus = 0) {
  const start = Math.max(0, Math.min(focus - 40, text.length - 140))
  return (start ? '…' : '') + text.slice(start, start + 140) + (start + 140 < text.length ? '…' : '')
}

function preview(change: Change): Change {
  const { before, after } = change
  let offset = 0
  if (before && after) {
    while (offset < before.length && before[offset] === after[offset]) offset++
  }
  return { ...change, ...(before && { before: excerpt(before, offset) }),
    ...(after && { after: excerpt(after, offset) }) }
}

/** A textual match is a lead for the reviewer, never a model input receipt.
 * Avoid flagging an unchanged sentence merely because an adjacent rule changed. */
function phrases({ before, after }: Change) {
  const split = (text = '') => text.split(/[。！？；;!?\r\n]+/u).map(normalized).filter(Boolean)
  const old = split(before), next = split(after)
  const left = new Set(old), right = new Set(next)
  return [...old.filter(s => !right.has(s)), ...next.filter(s => !left.has(s))]
    .filter(s => (s.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4)
}

function locate(doc: ReturnType<typeof document>, changes: Change[]) {
  const locations: Location[] = []
  // A removed source might still be quoted alongside a different hit. Do not
  // re-publish such passages, even if the draft embeds a matching source id.
  if (!doc || !changes.length || changes.some(change => change.kind === 'removed')) {
    return { locations, complete: false }
  }
  const mentions = new Map<string, Line[]>()
  const hits = new Set<string>()
  const seen = new Set<string>()
  const queue: { chapter: string, id: string }[] = []
  let complete = true
  function add(line: Line, sourceId: string, evidence: Location['evidence'], offset: number) {
    const key = line.number + '/' + sourceId
    if (seen.has(key)) return
    if (locations.length >= 48) { complete = false; return }
    seen.add(key)
    hits.add(sourceId)
    locations.push({ label: line.label, line: line.number, excerpt: excerpt(line.text, offset), sourceId, evidence })
    if (line.chapter) queue.push({ chapter: line.chapter, id: sourceId })
  }
  const terms = changes.map(change => {
    const words = phrases(change)
    if (words.length > 8) complete = false
    return { id: change.id, words: words.slice(0, 8) }
  })
  for (const line of doc.lines) {
    if (!line.text) continue
    const refs = new Map([...line.text.matchAll(citation)].map(m => [m[1], m.index]))
    const text = normalized(line.text)
    for (const { id, words } of terms) {
      if (refs.has(id)) add(line, id, 'reference', refs.get(id)!)
      else {
        const word = words.find(word => text.includes(word))
        if (word) add(line, id, 'text', text.indexOf(word))
      }
    }
    for (const ref of new Set(line.text.match(chapter))) {
      if (ref === line.chapter) continue
      if (!mentions.has(ref)) mentions.set(ref, [])
      mentions.get(ref)!.push(line)
    }
  }
  // Also follow in-document references, including a summary that refers to a
  // section indirectly. Cycles do not duplicate a line or a source.
  const expanded = new Set<string>()
  for (const entry of queue) {
    const key = entry.chapter + '/' + entry.id
    if (expanded.has(key)) continue
    expanded.add(key)
    for (const line of mentions.get(entry.chapter) ?? []) add(line, entry.id, 'section', line.text.indexOf(entry.chapter))
  }
  locations.sort((a, b) => a.line - b.line)
  return { locations, complete: complete && hits.size === changes.length }
}

/** This projection has no authority to restore approvals, update drafts or
 * release files. Automation still checks the full basis at every release gate. */
export function annotateImpacts(library: Source, scopeId: string, tasks: TaskView[],
  bases: ReadonlyMap<string, string | undefined>, previous: ReadonlyMap<string, Previous> = new Map()) {
  const current = library.basis(scopeId)
  const changesByBasis = new Map<string, Delta>()
  const children = new Map<string, string[]>()
  const affected = new Set<string>()
  for (const task of tasks) {
    if (task.version && bases.get(task.id) !== current) affected.add(task.id)
    for (const input of task.dependsOn) {
      if (!children.has(input)) children.set(input, [])
      children.get(input)!.push(task.id)
    }
  }
  for (const id of affected) for (const child of children.get(id) ?? []) affected.add(child)
  for (const task of tasks) {
    delete task.impact
    delete task.revisionDiff
    const prior = previous.get(task.id)
    if (!task.version || (!prior && !affected.has(task.id))) continue
    const doc = task.text === undefined ? undefined : document(task.text)
    if (prior && task.text !== undefined) {
      const old = document(prior.text)
      const difference = old && doc ? compare(old.parts, doc.parts)
        : { unchanged: 0, changed: prior.text === task.text ? [] : ['正文有改动，需核对整份文件'] }
      task.revisionDiff = { beforeVersion: prior.version, afterVersion: task.version, ...difference }
    }
    if (!affected.has(task.id)) continue
    const basis = bases.get(task.id)
    if (basis && basis !== current && !changesByBasis.has(basis)) {
      changesByBasis.set(basis, library.changesSince(scopeId, basis))
    }
    const delta = basis ? changesByBasis.get(basis) : undefined
    const changes = delta?.changes ?? []
    const { locations, complete } = locate(doc, changes)
    const upstream = task.dependsOn.filter(id => affected.has(id))
    const whole = !complete || !delta?.complete || upstream.length > 0
    const reason = upstream.length ? '前置成果受影响，请先核对新版前置成果，再复核本文的引用和汇总。'
      : !delta?.complete ? '原依据记录缺失或差异清单不完整，需复核整份稿件。'
      : whole ? '无法定位全部变更的引用位置，需复核整份稿件。'
      : '请优先复核标出的段落及其引用。其余内容仍须随新稿一并验收。'
    task.impact = { coverage: whole ? 'whole' : 'locations', reaccept: true, reason,
      changes: changes.map(preview), locations, upstream }
  }
}

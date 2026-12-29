import { harnessClass } from '../parts/index.ts'
import { sanitizeText } from '../copies/index.ts'
import { boundary, checkedScope, ContextPolicy, digest, reference, valid } from './policy.ts'
import type { ContextBlock, ContextRef, ContextRequest, ContextScope } from './types.ts'
import { inputCapacity, measure, type Part } from './render.ts'

function summaries(ctx: ContextScope) {
  return 'harness.context.summaries.' + boundary(ctx)
}

interface SummaryIndex {
  id: string
  boundary: string
  source: ContextRef
  dependencies: ContextRef[]
  originalCopy: string
  summaryCopy?: string
  step: number
  kind: ContextBlock['kind']
  createdAt: number
  controlRevision?: string
}

export interface SummaryQuery {
  limit?: number
  after?: string
  query?: string
  fromStep?: number
  toStep?: number
}

export interface SummaryItem {
  id: string
  step: number
  source: ContextRef
  summary: string
}

type Outcome =
  | { state: 'ready'; text: string; id: string; reused: boolean }
  | { state: 'retention' | 'compression' | 'unchanged' | 'source-changed' | 'deferred' | 'capacity' }

function copyScope(ctx: ContextScope) {
  const { workId, runId, taskId, actorId } = ctx
  return { workId, runId, taskId, actorId, purpose: ctx.purpose ?? 'reason', audience: boundary(ctx) }
}

function eligibleText(block: ContextBlock, text: string) {
  if (!valid(text) || sanitizeText(text, { source: 'model' }).status !== 'complete') return false
  if (block.preserve?.some(fragment => !text.includes(fragment))) return false
  if (block.knowledge?.level === 3 || block.knowledge?.confidence === 'low') {
    // Evidence flags are always separate from the generated text. Reject obvious upgrades
    // to certainty or a missing uncertainty qualifier rather than relabelling the claim.
    if (/(?:已确认|肯定|一定|确定无疑|definitely|certainly)/iu.test(text)) return false
    if (/(?:可能|疑似|待核|推测|不确定|假设|maybe|might|possibly)/iu.test(block.text ?? '') &&
        !/(?:可能|疑似|待核|推测|不确定|假设|maybe|might|possibly)/iu.test(text)) return false
  }
  return true
}

/** Only copy ids and provenance live here. Both the summary and its original remain subject
 * to the temporary-copy provider's retention, deletion and transfer checks. */
class BuiltinSummaryArchive {
  readonly #access: ContextPolicy
  readonly #pending = new Map<string, Promise<Outcome>>()

  constructor(access: ContextPolicy) {
    this.#access = access
  }

  #read(ctx: ContextScope, entry: SummaryIndex, original: boolean, forModel: boolean) {
    const copies = this.#access.options.copies
    if (!copies || boundary(ctx) !== entry.boundary || !entry.summaryCopy ||
        (entry.controlRevision !== undefined && entry.controlRevision !== this.#access.options.revision?.(ctx)) ||
        !this.#access.allowed(ctx, [entry.source, ...entry.dependencies], forModel ? 'send' : 'read')) {
      return undefined
    }
    try {
      const scope = copyScope(ctx)
      const options = { version: entry.source.version, use: forModel ? 'model' as const : undefined }
      const source = copies.read(scope, entry.originalCopy, options)
      if (source.coverage !== 'complete' || !valid(source.text)) return undefined
      const copy = original ? source : copies.read(scope, entry.summaryCopy, options)
      if (copy.coverage !== 'complete' || !valid(copy.text)) return undefined
      return copy.text
    } catch {
      return undefined
    }
  }

  read(ctx: ContextScope, id: string, original = true) {
    const entry = this.#access.store.get<SummaryIndex>(summaries(ctx), id)
    if (!entry || entry.boundary !== boundary(ctx)) return { status: 'unavailable' as const }
    const problems = [entry.source, ...entry.dependencies].map(r => this.#access.problem(ctx, r, 'read'))
    if (problems.includes('restricted')) return { status: 'unavailable' as const }
    if (problems.includes('source-changed') || (entry.controlRevision !== undefined &&
        entry.controlRevision !== this.#access.options.revision?.(ctx))) return { status: 'changed' as const }
    const text = this.#read(ctx, entry, original, false)
    return text ? { status: 'ok' as const, text, source: entry.source } : { status: 'unavailable' as const }
  }

  readable(ctx: ContextScope, id: string) {
    const entry = this.#access.store.get<SummaryIndex>(summaries(ctx), id)
    return !!entry && this.#read(ctx, entry, false, true) !== undefined
  }

  page(ctx: ContextScope, query: SummaryQuery = {}) {
    const limit = query.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid context page size')
    const key = boundary(ctx)
    const needle = query.query?.toLocaleLowerCase()
    const records = this.#access.store.list<SummaryIndex>(summaries(ctx))
      .filter(item => item.boundary === key && !!item.summaryCopy &&
        item.step >= (query.fromStep ?? 0) && item.step <= (query.toStep ?? Infinity))
      .sort((a, b) => b.step - a.step || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    const groups = new Map<string, SummaryIndex[]>()
    for (const entry of records) {
      const { scope, id, version } = entry.source
      const sourceKey = JSON.stringify([scope, id, version])
      const group = groups.get(sourceKey)
      if (group) group.push(entry)
      else groups.set(sourceKey, [entry])
    }
    const items: SummaryItem[] = []
    let seeking = query.after !== undefined
    const orderedGroups = Array.from(groups, ([sourceKey, group]) => ({
      sourceKey,
      group,
      step: group[0]!.step,
    })).sort((a, b) => b.step - a.step ||
      (a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0))
    for (const { group } of orderedGroups) {
      if (seeking) {
        if (group.some(entry => entry.id === query.after)) seeking = false
        continue
      }
      for (const entry of group) {
        const summary = this.#read(ctx, entry, false, false)
        if (!summary || (needle && !summary.toLocaleLowerCase().includes(needle))) continue
        if (items.length === limit) return { items, next: items.at(-1)!.id }
        items.push({ id: entry.id, step: entry.step, source: entry.source, summary })
        break
      }
    }
    return { items, next: undefined }
  }

  /** Never reuse an in-flight model call across actors or runs, even in a shared task. */
  async compress(ctx: ContextScope, part: Part, cacheOnly = false): Promise<Outcome> {
    const options = this.#access.options
    const controlRevision = part.conservative ? options.revision?.(ctx) : undefined
    const id = digest([boundary(ctx), ctx.window, ctx.reserve, ctx.inputLimit,
      options.strategy, options.compressionModel, part.block, part.dependencies, controlRevision])
    const inFlight = digest([ctx.actorId, ctx.runId, ctx.workId, id, cacheOnly])
    const existing = this.#pending.get(inFlight)
    if (existing) return existing
    const pending = this.#compress(ctx, part, id, cacheOnly, controlRevision).finally(() => this.#pending.delete(inFlight))
    this.#pending.set(inFlight, pending)
    return pending
  }

  async #compress(ctx: ContextScope, part: Part, id: string, cacheOnly: boolean,
    controlRevision?: string): Promise<Outcome> {
    const { store, options, now } = this.#access
    const { copies, summarize } = options
    const { block, dependencies } = part
    const source = reference(block)
    const refs = [source, ...dependencies]
    if (!copies || !block.text || !this.#access.allowed(ctx, refs, 'retain')) return { state: 'retention' }
    const bucket = summaries(ctx)
    const cached = store.get<SummaryIndex>(bucket, id)
    if (cached) {
      if (!cached.summaryCopy) return { state: 'unchanged' }
      const text = this.#read(ctx, cached, false, true)
      return text ? { state: 'ready', id, text, reused: true } : { state: 'retention' }
    }
    if (!block.summary && !summarize) return { state: 'unchanged' }
    if (cacheOnly && !block.summary) return { state: 'deferred' }
    const step = block.step ?? 0
    const scope = copyScope(ctx)
    let originalCopy: string
    try {
      const saved = copies.save(scope, { sourceId: block.id, version: block.version, source: 'text',
        text: block.text, step, operationId: 'context.original.' + id, expiresAt: block.expiresAt })
      originalCopy = saved.id
      const verified = copies.read(scope, saved.id, { version: block.version, use: 'model' })
      if (verified.coverage !== 'complete' || verified.text !== block.text) return { state: 'retention' }
    } catch {
      return { state: 'retention' }
    }
    const entry: SummaryIndex = { id, boundary: boundary(ctx), source, dependencies, step,
      originalCopy, kind: block.kind, createdAt: now(), controlRevision }
    let text: string
    try {
      if (block.summary) {
        text = block.summary
      } else {
        const profile = options.compressionModel
        const { instruction, ...selection } = profile ?? {}
        const helper = checkedScope({ ...ctx, ...selection, purpose: 'compress',
          inputLimit: profile ? profile.inputLimit : ctx.inputLimit, policy: profile ? profile.policy : ctx.policy,
          acceptsTools: false, acceptsImages: false, acceptsOpaque: false })
        if (!this.#access.allowed(helper, refs, 'compress') ||
            !this.#access.allowed(helper, refs, 'send')) return { state: 'retention' }
        // Expose only the selected source and preservation requirements to this call.
        const material: ContextBlock = { ...source, kind: block.kind, text: block.text,
          knowledge: block.knowledge, preserve: block.preserve, step }
        const content = JSON.stringify(material)
        if (sanitizeText(content).status !== 'complete') return { state: 'retention' }
        if (instruction !== undefined && (!valid(instruction) ||
            sanitizeText(instruction).status !== 'complete')) return { state: 'compression' }
        const base = '仅摘要指定段落，保留必要原句、条件、不确定性和失败信息。'
        const request: ContextRequest = { messages: [
          { role: 'system', content: instruction ? base + '\n' + instruction : base },
          { role: 'user', content },
        ], tools: [] }
        if (measure(request, helper, options) >= inputCapacity(helper)) return { state: 'capacity' }
        text = await summarize!(structuredClone(material), helper, id, request)
      }
      if ((controlRevision !== undefined && controlRevision !== options.revision?.(ctx)) ||
          !this.#access.allowed(ctx, refs, 'retain') || !this.#access.allowed(ctx, refs, 'send')) {
        return { state: 'source-changed' }
      }
      if (!eligibleText(block, text) || (options.validateSummary &&
          !options.validateSummary(structuredClone(block), text))) return { state: 'compression' }
    } catch {
      return { state: 'compression' }
    }
    // A very short, already complete history line is its own extract. It may still
    // be paged with the original reference when thousands of such lines accumulate.
    const shortHistory = block.kind === 'completed' && block.historyRole && block.summary === block.text
    if (!shortHistory && text.length >= block.text.length) {
      store.set(bucket, id, entry)
      return { state: 'unchanged' }
    }
    try {
      const expiresAt = Math.min(...refs.map(ref => ref.expiresAt ?? Infinity))
      const result = copies.save(scope, { sourceId: block.id, version: block.version,
        source: 'model', text, step, operationId: 'context.summary.' + id, dependencies: [originalCopy],
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined })
      entry.summaryCopy = result.id
      if (this.#read(ctx, entry, false, true) !== text) return { state: 'retention' }
      store.set(bucket, id, entry)
      return { state: 'ready', text, id, reused: false }
    } catch {
      return { state: 'retention' }
    }
  }
}

export type SummaryArchive = BuiltinSummaryArchive
export const SummaryArchive = harnessClass('SummaryArchive', BuiltinSummaryArchive, import.meta.url)

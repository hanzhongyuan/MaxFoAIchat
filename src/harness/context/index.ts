import { harnessClass } from '../parts/index.ts'
import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { SummaryArchive, type SummaryQuery } from './archive.ts'
import { InputLedger } from './impact.ts'
import { optimize } from './optimizer.ts'
import { ContextPolicy, boundary, checkedScope, dependenciesOf, digest,
  protectedBlock, purposeAllows, reference, requestFrame, sourceKey } from './policy.ts'
import { inputCapacity, measure, render, renderPart, type Part } from './render.ts'
import type { ContextBlock, ContextGap, ContextOptions, ContextRef, ContextRequest,
  ContextResult, ContextScope, ContextSource, ContextWrite } from './types.ts'

export * from './types.ts'
export type { AffectedWrite, ReviewResult, Verification } from './impact.ts'
export type { SummaryItem, SummaryQuery } from './archive.ts'
export { inputCapacity } from './render.ts'
export { createRuntimeContext, ContextUnavailable } from './runtime.ts'
export type { RuntimeContextOptions, RuntimeToolScope } from './runtime.ts'

function select(ctx: ContextScope, blocks: readonly ContextBlock[], access: ContextPolicy, gaps: ContextGap[]) {
  const eligible = new Map<string, ContextBlock>()
  const stale = new Map<string, ContextBlock>()
  const denied = new Set<string>()
  const parts: Part[] = []
  const calls = new Set<string>()
  const tools = new Map<string, Part>()
  for (const block of blocks) {
    const key = sourceKey(block)
    if (!purposeAllows(ctx, block)) {
      denied.add(key)
      continue
    }
    const problem = access.problem(ctx, block, 'send')
    if (problem) {
      denied.add(key)
      if (problem === 'source-changed') stale.set(key, block)
      else if (protectedBlock(block)) gaps.push({ reason: 'restricted', blocking: true })
      continue
    }
    const previous = eligible.get(key)
    if (previous && digest(previous) !== digest(block)) {
      gaps.push({ reason: 'inconsistent', id: block.id, blocking: true })
      continue
    }
    // Exact identity deduplication only. Two separate user requests can have identical text.
    eligible.set(key, block)
  }
  for (const [key, block] of stale) {
    if (!eligible.has(key)) gaps.push({ reason: 'source-changed', id: block.id, blocking: protectedBlock(block) })
  }
  const decisions = [...eligible.values()].filter(b =>
    ['goal', 'decision', 'constraint', 'memory'].includes(b.kind)).map(reference)
  for (const [key, raw] of eligible) {
    denied.delete(key)
    // If the writer cannot narrow a prior plan's sources, changes to the active
    // decisions must invalidate that plan's summary even on a non-visible page.
    const block = raw.kind === 'completed' && raw.dependsOn === undefined
      ? { ...raw, dependsOn: decisions } : raw
    const dependencies = dependenciesOf(block, eligible)
    if (!dependencies) {
      gaps.push({ reason: 'inconsistent', id: block.id, blocking: protectedBlock(block) })
      continue
    }
    if (dependencies.some(ref => !eligible.has(sourceKey(ref)) && denied.has(sourceKey(ref))) ||
        !access.allowed(ctx, dependencies, 'send')) {
      if (protectedBlock(block)) gaps.push({ reason: 'restricted', blocking: true })
      continue
    }
    const part = renderPart(ctx, block, dependencies)
    if ('error' in part) {
      const blocking = protectedBlock(block) || (block.kind === 'image' && !!block.image?.requireOriginal)
      gaps.push({ reason: part.error, id: part.error === 'restricted' ? undefined : block.id, blocking })
      continue
    }
    if (block !== raw) part.conservative = true
    if (part.partial) {
      const blocking = !!block.requireComplete || ['system', 'constraint', 'goal', 'decision', 'criterion',
        'segment', 'pending', 'lesson'].includes(block.kind)
      gaps.push({ reason: 'incomplete', blocking, id: block.id })
      if (blocking) continue
    }
    if (part.tool) {
      const other = tools.get(part.tool.ref)
      if (other) {
        if (digest(other.tool) !== digest(part.tool) || other.block.version !== block.version) {
          gaps.push({ reason: 'inconsistent', blocking: true, id: block.id })
        }
        continue
      }
      tools.set(part.tool.ref, part)
    }
    const ids = part.messages?.[0]?.calls?.map(call => call.id) ?? []
    if (ids.some(id => calls.has(id))) {
      gaps.push({ reason: 'protocol', id: block.id, blocking: true })
      continue
    }
    for (const id of ids) calls.add(id)
    parts.push(part)
  }
  if (ctx.purpose === 'review' && (!parts.some(p => p.block.kind === 'question') ||
      !parts.some(p => p.block.kind === 'evidence' || p.block.kind === 'image'))) {
    gaps.push({ reason: 'missing', blocking: true })
  }
  if (ctx.purpose === 'compress' && !parts.some(p => p.block.kind === 'segment')) {
    gaps.push({ reason: 'missing', blocking: true })
  }
  // Rebuild a single current memory set. A newer revision is not an appended historical turn.
  const rank = (part: Part) => part.block.kind === 'system' ? 0 : part.block.kind === 'memory' ? 1 : 2
  return parts.sort((a, b) => rank(a) - rank(b))
}

function prefixOf(parts: Part[]) {
  return digest(parts.filter(p => ['system', 'goal', 'constraint', 'decision', 'memory', 'tool'].includes(p.block.kind))
    .map(p => [reference(p.block), p.block.kind, p.messages, p.tool, p.dependencies]))
}

function chained(block: ContextBlock) {
  return block.historyManifestId !== undefined || block.exchange?.opaque !== undefined
}

/** Drop all round-trip frames together. Neither the private payload nor a result paired to
 * the old call may be repackaged as plain user text to get around a failed chain check. */
function withoutHistory(parts: Part[], chain: ContextBlock[], gaps: ContextGap[], reason: ContextGap['reason']) {
  const removed = new Set(chain.map(sourceKey))
  const stale = (p: Part) => removed.has(sourceKey(p.block)) ||
    p.dependencies.some(dep => removed.has(sourceKey(dep)))
  const blocking = chain.some(protectedBlock) || parts.some(p => stale(p) && protectedBlock(p.block))
  gaps.push({ reason, blocking })
  return parts.filter(p => !stale(p))
}

function checkHistory(ctx: ContextScope, parts: Part[], chain: ContextBlock[], prefix: string,
  ledger: InputLedger, gaps: ContextGap[]) {
  if (!chain.length) return parts
  const frames = parts.filter(p => chained(p.block))
  if (frames.length !== new Set(chain.map(sourceKey)).size) return withoutHistory(parts, chain, gaps, 'protocol')
  for (const frame of frames) {
    const id = frame.block.historyManifestId
    const refs = id && ledger.history(ctx, id, prefix)
    if (!refs) return withoutHistory(parts, chain, gaps, 'source-changed')
    const all = new Map([...frame.dependencies, ...refs].map(ref => [digest(ref), ref]))
    frame.dependencies = [...all.values()]
  }
  return parts
}

/**
 * A builder is account-local and has no mutable "current task". For a long-running task
 * supply both a live source function and revision() so a late summary cannot lose new work.
 */
class BuiltinContextBuilder {
  readonly #policy: ContextPolicy
  readonly #archive: SummaryArchive
  readonly #ledger: InputLedger

  constructor(store: Store, options: ContextOptions = {}) {
    this.#policy = new ContextPolicy(store, options)
    this.#archive = new SummaryArchive(this.#policy)
    this.#ledger = new InputLedger(this.#policy, this.#archive)
  }

  setVersion(ctx: ContextScope, ref: Pick<ContextRef, 'scope' | 'id'>, version: string | null,
    expected?: string | null) {
    return this.#policy.update(checkedScope(ctx), ref, version, expected)
  }

  async build(scope: ContextScope, source: ContextSource): Promise<ContextResult> {
    const ctx = checkedScope(scope)
    const { options, now } = this.#policy
    const capacity = inputCapacity(ctx)
    const supplier = typeof source === 'function' ? source : undefined
    // A moving tail may require a fresh snapshot. Bound the retries and return the
    // unresolved change to the runtime instead of spinning inside collection.
    for (let attempt = 0; ; attempt++) {
      const revision = options.revision?.(ctx)
      const gaps: ContextGap[] = []
      const blocks = structuredClone(typeof source === 'function' ? source() : source)
      let selected = select(ctx, blocks, this.#policy, gaps)
      const prefix = prefixOf(selected)
      const chain = blocks.filter(b => purposeAllows(ctx, b) && chained(b))
      selected = checkHistory(ctx, selected, chain, prefix, this.#ledger, gaps)
      const result = await optimize(selected, ctx, this.#policy, this.#archive, capacity, gaps, prefix, revision)
      let { request, inputs } = render(result.parts, true)
      let used = measure(request, ctx, options)
      if (used >= capacity * 0.95 && result.parts.some(p => chained(p.block))) {
        const fresh = withoutHistory(result.parts, chain, gaps, 'capacity')
        const rebuilt = render(fresh, true)
        request = rebuilt.request
        inputs = rebuilt.inputs
        used = measure(request, ctx, options)
      }
      if (!request.messages.length && !request.input?.length) gaps.push({ reason: 'missing', blocking: true })
      const ordinary = (ctx.purpose ?? 'reason') === 'reason'
      if (!capacity || !Number.isFinite(result.initial) || !Number.isFinite(used) ||
          used >= capacity || (ordinary && used >= capacity * 0.95)) {
        gaps.push({ reason: 'capacity', blocking: true })
      }
      const obsolete = options.revision?.(ctx) !== revision ||
        (supplier && digest(supplier()) !== digest(blocks)) ||
        inputs.some(input => !this.#policy.allowed(ctx, [input, ...input.dependencies], 'send') ||
          (!!input.summaryId && !this.#archive.readable(ctx, input.summaryId)))
      if (obsolete && supplier && attempt < 2) continue
      if (obsolete) gaps.push({ reason: 'source-changed', blocking: true })
      const ready = !gaps.some(g => g.blocking)
      const manifestId = randomUUID()
      this.#policy.store.transaction(() => {
        this.#ledger.publish({ id: manifestId, scope: boundary(ctx), frame: requestFrame(ctx), prefix, revision,
          createdAt: now(), ready, digest: digest(request), inputs })
        if (ready) result.recordUsage(used)
      })
      return {
        status: ready ? 'ready' : 'paused',
        manifestId, request: ready ? request : { messages: [], tools: [] }, gaps,
        capacity, initial: result.initial, used, compressed: result.compressed,
        reused: result.reused, paged: result.paged, compressionDeferred: result.compressionDeferred,
      }
    }
  }

  verify(ctx: ContextScope, manifestId: string, action: 'send' | 'deliver' = 'send', request?: ContextRequest) {
    return this.#ledger.verify(checkedScope(ctx), manifestId, action, request)
  }

  inputs(ctx: ContextScope, manifestId: string) {
    return this.#ledger.inputs(checkedScope(ctx), manifestId)
  }

  page(ctx: ContextScope, query?: SummaryQuery) {
    return this.#archive.page(checkedScope(ctx), query)
  }

  read(ctx: ContextScope, id: string) {
    return this.#archive.read(checkedScope(ctx), id)
  }

  recordWrite(ctx: ContextScope, write: ContextWrite) {
    return this.#ledger.record(checkedScope(ctx), write)
  }

  /** Supply all candidate root operations immediately before release. */
  review(ctx: ContextScope, operationIds: readonly string[]) {
    return this.#ledger.review(checkedScope(ctx), operationIds)
  }
}

export type ContextBuilder = BuiltinContextBuilder
export const ContextBuilder = harnessClass('ContextBuilder', BuiltinContextBuilder, import.meta.url)

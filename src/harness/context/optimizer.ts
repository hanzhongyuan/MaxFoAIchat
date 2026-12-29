import { harnessFunction } from '../parts/index.ts'
import { boundary, type ContextPolicy, digest, protectedBlock } from './policy.ts'
import { measure, partCost, render, renderPart } from './render.ts'
import type { Part } from './render.ts'
import type { SummaryArchive } from './archive.ts'
import type { ContextOptions, ContextScope, ContextGap } from './types.ts'

function canShorten(part: Part) {
  return !protectedBlock(part.block) && !part.partial && !part.block.historyManifestId &&
    ['knowledge', 'completed', 'experience'].includes(part.block.kind)
}

function confidence(part: Part) {
  const evidence = part.block.knowledge
  return evidence ? { low: 0, medium: 1, high: 2 }[evidence.confidence] : 1
}

function priority(part: Part) {
  return part.block.priority ?? 0
}

function firstToShorten(a: Part, b: Part) {
  return Number(!!a.block.relevant) - Number(!!b.block.relevant) ||
    priority(a) - priority(b) || confidence(a) - confidence(b) ||
    (a.block.step ?? 0) - (b.block.step ?? 0)
}

function size(parts: Part[], ctx: ContextScope, options: ContextOptions) {
  return measure(render(parts).request, ctx, options)
}

/** Pagination removes only completed, recoverable sections. Mandatory facts and the
 * latest relevant history stay inline. Binary search keeps long histories inexpensive. */
function pack(parts: Part[], ctx: ContextScope, options: ContextOptions, target: number) {
  const removable = parts.filter(p => p.summaryId && p.block.kind === 'completed' && !p.block.relevant)
    .sort((a, b) => (a.block.step ?? 0) - (b.block.step ?? 0))
  if (!removable.length || size(parts, ctx, options) <= target) return parts
  function remaining(count: number) {
    const remove = new Set(removable.slice(0, count))
    return parts.filter(p => !remove.has(p))
  }
  let left = 1
  let right = removable.length
  while (left < right) {
    const mid = Math.floor((left + right) / 2)
    if (size(remaining(mid), ctx, options) > target) left = mid + 1
    else right = mid
  }
  return remaining(left)
}

const baselines = 'harness.context.compression-baselines'

/** A high residual floor is scoped to the same purpose, principal, control prefix,
 * capacity and compression policy. Never ratchet it upward on skipped rounds. */
function compressionGate(policy: ContextPolicy, ctx: ContextScope, prefix: string, capacity: number) {
  const key = digest([boundary(ctx), ctx.workId, ctx.actorId, ctx.window, ctx.reserve,
    ctx.inputLimit, prefix, policy.options.strategy, policy.options.compressionModel])
  const prior = policy.store.get<number>(baselines, key)
  const trigger = prior === undefined ? 0 : Math.min(Math.ceil(capacity * 0.95), prior + Math.ceil(capacity * 0.05))
  let crossed = false
  return {
    trigger,
    open() { crossed = true },
    recordUsage(used: number) {
      if ((ctx.purpose ?? 'reason') !== 'reason' || policy.store.get<number>(baselines, key) !== prior) return
      if (used <= capacity * 0.8) {
        if (prior !== undefined) policy.store.delete(baselines, key)
      } else if (prior === undefined || crossed || used < prior || used >= trigger) {
        policy.store.set(baselines, key, used)
      }
    },
  }
}

async function builtinOptimize(parts: Part[], ctx: ContextScope, policy: ContextPolicy,
  archive: SummaryArchive, capacity: number, gaps: ContextGap[], prefix: string, revision?: string) {
  const { options } = policy
  const gate = compressionGate(policy, ctx, prefix, capacity)
  const compressed: string[] = []
  const reused: string[] = []
  const initial = size(parts, ctx, options)
  const report = { initial, compressed, reused, paged: 0, parts,
    compressionDeferred: false, recordUsage: gate.recordUsage }
  if (!capacity || !Number.isFinite(initial) || initial <= capacity * 0.8 ||
      (ctx.purpose ?? 'reason') !== 'reason' || gaps.some(item => item.blocking)) return report

  const target = Math.floor(capacity * 0.6)
  const order = parts.map((part, index) => ({ part, index })).filter(item => canShorten(item.part))
    .sort((a, b) => firstToShorten(a.part, b.part))
  let used = initial
  const delayed: typeof order = []
  async function process(items: typeof order, cacheOnly: boolean) {
    for (const item of items) {
      const { part, index } = item
      if (revision !== options.revision?.(ctx)) break
      if (used <= target) {
        used = size(parts, ctx, options)
        if (used <= target) break
      }
      const result = await archive.compress(ctx, part, cacheOnly)
      if (result.state === 'unchanged') continue
      if (result.state === 'deferred') {
        delayed.push(item)
        continue
      }
      if (result.state !== 'ready') {
        gaps.push({ id: part.block.id, reason: result.state, blocking: result.state !== 'retention' })
        continue
      }
      const shorter = renderPart(ctx, part.block, part.dependencies, result)
      if ('error' in shorter) {
        gaps.push({ reason: shorter.error, id: part.block.id, blocking: true })
        continue
      }
      const saving = partCost(part, ctx, options) - partCost(shorter, ctx, options)
      // A short raw section can still need paging if its reference outweighs the savings.
      if (saving <= 0 && part.block.kind !== 'completed') continue
      parts[index] = shorter
      used -= saving
      if (result.reused) reused.push(part.block.id)
      else compressed.push(part.block.id)
    }
  }
  await process(order, gate.trigger > 0)
  if (delayed.length) {
    // Reapply old summaries and page completed sections before testing the next
    // paid threshold. Comparing against the expanded raw history defeats hysteresis.
    const inline = pack(parts, ctx, options, target)
    const effective = size(inline, ctx, options)
    if (effective < gate.trigger) report.compressionDeferred = true
    else {
      gate.open()
      await process(delayed, false)
    }
  }
  const kept = pack(parts, ctx, options, target)
  return { ...report, parts: kept, paged: parts.length - kept.length }
}

export const optimize = harnessFunction('optimize', builtinOptimize, import.meta.url)

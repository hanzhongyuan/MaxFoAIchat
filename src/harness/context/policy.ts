import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import type { ContextAction, ContextBlock, ContextOptions, ContextRef, ContextScope } from './types.ts'

export function digest(value: unknown): string {
  // A transport or store may change JSON property order without changing the request.
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'number' && !Number.isFinite(item)) throw new TypeError('Invalid context number')
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    }
    return item
  })
  return createHash('sha256').update(json).digest('hex')
}

export function valid(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function sourceKey(ref: ContextRef) {
  return JSON.stringify([ref.scope, ref.id])
}

/** Never persist the original text or a tool payload in the manifest, even as an extra field. */
export function reference(ref: ContextRef): ContextRef {
  return { id: ref.id, version: ref.version, scope: ref.scope, expiresAt: ref.expiresAt }
}

export function workspace(ctx: ContextScope) {
  return ctx.taskId ? ['task', ctx.taskId] : ['work', ctx.workId]
}

/** Private and shared requests must never share summaries or a remote history identifier. */
export function boundary(ctx: ContextScope) {
  return digest([workspace(ctx), ctx.model, ctx.protocol, ctx.purpose ?? 'reason', ctx.policy,
    [...new Set(ctx.audience)].sort(), ctx.acceptsTools, ctx.acceptsImages, ctx.acceptsOpaque])
}

/** Sending is narrower than authorized re-use by another run in the same task. */
export function requestFrame(ctx: ContextScope) {
  return digest([boundary(ctx), ctx.actorId, ctx.workId, ctx.runId, ctx.window, ctx.reserve, ctx.inputLimit])
}

export function checkedScope(input: ContextScope): ContextScope {
  const ctx = structuredClone(input)
  if (![ctx.workId, ctx.runId, ctx.actorId, ctx.model, ctx.protocol].every(valid) ||
      (ctx.taskId !== undefined && !valid(ctx.taskId)) ||
      !Array.isArray(ctx.audience) || !ctx.audience.length || !ctx.audience.every(valid) ||
      !['reason', 'compress', 'review', 'encode'].includes(ctx.purpose ?? 'reason')) {
    throw new TypeError('Invalid context scope')
  }
  Object.freeze(ctx.audience)
  return Object.freeze(ctx)
}

export function protectedBlock(block: ContextBlock): boolean {
  return block.required === true || block.critical === true || [
    'goal', 'constraint', 'decision', 'lesson', 'pending', 'user', 'system',
    'question', 'criterion', 'segment', 'encoding',
  ].includes(block.kind)
}

export function purposeAllows(ctx: ContextScope, block: ContextBlock): boolean {
  // Dedicated input lanes are positive lists. No cached answer, hidden prompt or tool list
  // is implicitly appended to an independent review or a helper model request.
  switch (ctx.purpose) {
    case 'encode': return block.kind === 'encoding'
    case 'compress': return block.kind === 'segment' || block.kind === 'criterion'
    case 'review': return ['evidence', 'question', 'criterion', 'image'].includes(block.kind)
    default: return !['segment', 'encoding'].includes(block.kind)
  }
}

const versions = 'harness.context.versions'

class BuiltinContextPolicy {
  readonly options: ContextOptions
  readonly store: Store
  readonly now: () => number

  constructor(store: Store, options: ContextOptions) {
    this.options = { ...options }
    this.store = store
    this.now = options.now ?? Date.now
  }

  #key(ctx: ContextScope, ref: Pick<ContextRef, 'scope' | 'id'>) {
    return digest([ref.scope ? ['source', ref.scope] : workspace(ctx), ref.id])
  }

  /** Host control plane only. A deleted version is a tombstone, not an empty fallback. */
  update(ctx: ContextScope, ref: Pick<ContextRef, 'scope' | 'id'>, version: string | null,
    expected?: string | null) {
    if (!valid(ref.id) || (ref.scope !== undefined && !valid(ref.scope)) ||
        (version !== null && !valid(version))) throw new TypeError('Invalid context revision')
    const key = this.#key(ctx, ref)
    return this.store.transaction(() => {
      const previous = this.store.get<string | null>(versions, key)
      if (expected !== undefined && previous !== expected) return false
      if (previous === null && version !== null) return false
      this.store.set(versions, key, version)
      return true
    })
  }

  problem(ctx: ContextScope, input: ContextRef, action: ContextAction) {
    const ref = Object.freeze(reference(input))
    if (!valid(ref.id) || !valid(ref.version) || (ref.scope !== undefined && !valid(ref.scope)) ||
        (ref.expiresAt !== undefined && (!Number.isFinite(ref.expiresAt) || ref.expiresAt <= this.now()))) {
      return 'restricted'
    }
    try {
      if (this.options.authorize?.(ctx, ref, 'read') !== true ||
          (action !== 'read' && this.options.authorize?.(ctx, ref, action) !== true)) return 'restricted'
      const version = this.store.get<string | null>(versions, this.#key(ctx, ref))
      if (version === null) return 'restricted'
      if (version !== undefined && version !== ref.version) return 'source-changed'
      if (this.options.currentVersion) {
        const current = this.options.currentVersion(ctx, ref)
        if (!valid(current)) return 'restricted'
        if (current !== ref.version) return 'source-changed'
      }
    } catch {
      return 'restricted'
    }
  }

  allowed(ctx: ContextScope, refs: readonly ContextRef[], action: ContextAction) {
    return refs.every(ref => !this.problem(ctx, ref, action))
  }
}

/** Flatten the full source closure, including dependencies that are not rendered themselves. */
export function dependenciesOf(block: ContextBlock, all: Map<string, ContextBlock>) {
  const result = new Map<string, ContextRef>()
  const stack = [...block.dependsOn ?? []]
  while (stack.length) {
    const next = stack.pop()!
    const key = sourceKey(next)
    const matched = all.get(key)
    const existing = result.get(key)
    if (key === sourceKey(block) || (matched && matched.version !== next.version) ||
        (existing && existing.version !== next.version) ||
        (next.expiresAt !== undefined && !Number.isFinite(next.expiresAt))) return undefined
    // A dependency supplied with a shorter expiry can only narrow the access period.
    const end = Math.min(existing?.expiresAt ?? Infinity, matched?.expiresAt ?? Infinity, next.expiresAt ?? Infinity)
    result.set(key, { ...reference(next), expiresAt: Number.isFinite(end) ? end : undefined })
    if (!existing && matched?.dependsOn) stack.push(...matched.dependsOn)
  }
  return [...result.values()]
}

export type ContextPolicy = BuiltinContextPolicy
export const ContextPolicy = harnessClass('ContextPolicy', BuiltinContextPolicy, import.meta.url)

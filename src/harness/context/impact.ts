import { harnessClass } from '../parts/index.ts'
import { boundary, ContextPolicy, digest, reference, requestFrame, valid } from './policy.ts'
import type { SummaryArchive } from './archive.ts'
import type { ContextManifest, ContextRequest, ContextScope, ContextWrite } from './types.ts'

const manifests = 'harness.context.manifests'
const writes = 'harness.context.writes'

export interface Verification {
  ok: boolean
  changed: string[]
  restricted: boolean
  controlChanged: boolean
}

export interface AffectedWrite extends ContextWrite {
  coverage: 'locations' | 'whole'
  changed: string[]
  restricted: boolean
  controlChanged: boolean
  affectedUpstream: string[]
}

export interface ReviewResult {
  ok: boolean
  affected: AffectedWrite[]
  missing: string[]
}

/**
 * Input manifests attest to material actually presented to the model. A downstream
 * writer may add dependencies and precise ranges, but cannot narrow these inputs.
 */
class BuiltinInputLedger {
  readonly #policy: ContextPolicy
  readonly #archive: SummaryArchive

  constructor(policy: ContextPolicy, archive: SummaryArchive) {
    this.#policy = policy
    this.#archive = archive
  }

  publish(manifest: ContextManifest) {
    this.#policy.store.set(manifests, manifest.id, manifest)
  }

  #get(ctx: ContextScope, id: string) {
    const manifest = this.#policy.store.get<ContextManifest>(manifests, id)
    if (manifest?.scope === boundary(ctx) && manifest.ready) return manifest
  }

  inputs(ctx: ContextScope, id: string) {
    const manifest = this.#get(ctx, id)
    if (manifest && this.verify(ctx, id, 'send').ok) return manifest.inputs
    return []
  }

  /** The provider may have hidden the original prompt and memories in an opaque field.
   * Check the original chain against the current active prefix before allowing any replay. */
  history(ctx: ContextScope, id: string, prefix: string) {
    const prior = this.#get(ctx, id)
    if (!prior || prior.prefix !== prefix || !this.verify(ctx, id, 'send').ok) return undefined
    return prior.inputs.flatMap(input => [reference(input), ...input.dependencies])
  }

  verify(ctx: ContextScope, id: string, action: 'send' | 'deliver', request?: ContextRequest): Verification {
    const manifest = this.#get(ctx, id)
    if (!manifest || (request && digest(request) !== manifest.digest) ||
        (action === 'send' && manifest.frame !== requestFrame(ctx))) {
      return { ok: false, changed: [], restricted: true, controlChanged: false }
    }
    const changed = new Set<string>()
    let restricted = false
    for (const input of manifest.inputs) {
      for (const ref of [input, ...input.dependencies]) {
        const problem = this.#policy.problem(ctx, ref, action)
        if (problem === 'restricted') restricted = true
        if (problem === 'source-changed') changed.add(ref.id)
      }
      if (input.summaryId && !this.#archive.readable(ctx, input.summaryId)) restricted = true
    }
    // A newly applicable exception may not appear in the old manifest. Require a
    // positive scope-specific determination before releasing that earlier result.
    let controlChanged = manifest.revision !== this.#policy.options.revision?.(ctx)
    if (controlChanged && action === 'deliver' && !restricted && !changed.size) {
      const refs = manifest.inputs.flatMap(input => [reference(input), ...input.dependencies])
      controlChanged = this.#policy.options.unaffected?.(ctx, manifest.revision, refs) !== true
    }
    return { ok: !controlChanged && !restricted && !changed.size, changed: [...changed], restricted, controlChanged }
  }

  record(ctx: ContextScope, write: ContextWrite) {
    if (![write.operationId, write.artifact, write.baseline, write.candidate, write.manifestId,
      write.beforeDigest, write.afterDigest, ...write.locations ?? [], ...write.upstream ?? []].every(valid) ||
      write.upstream?.includes(write.operationId)) throw new Error('Invalid output evidence')
    const scope = boundary(ctx)
    const key = digest([scope, write.operationId])
    // Do not silently replace a stale operation with the new revision. Late results are
    // intentionally recorded, even if a control change has already invalidated their inputs.
    return this.#policy.store.transaction(() => {
      if (!this.#get(ctx, write.manifestId)) throw new Error('Unavailable input manifest')
      const old = this.#policy.store.get<ContextWrite>(writes, key)
      if (old && digest(old) !== digest(write)) throw new Error('Conflicting output evidence')
      if (!old) this.#policy.store.set(writes, key, write)
      return !old
    })
  }

  review(ctx: ContextScope, operationIds: readonly string[]): ReviewResult {
    const scope = boundary(ctx)
    const affected = new Map<string, AffectedWrite>()
    const missing = new Set<string>()
    const examined = new Set<string>()
    const active = new Set<string>()
    const checks = new Map<string, Verification>()
    const pending = operationIds.map(id => ({ id, finish: false }))
    while (pending.length) {
      const { id, finish } = pending.pop()!
      if (examined.has(id)) continue
      const item = this.#policy.store.get<ContextWrite>(writes, digest([scope, id]))
      if (!item || (!finish && active.has(id))) {
        missing.add(id)
        continue
      }
      if (!finish) {
        active.add(id)
        pending.push({ id, finish: true })
        for (const parent of item.upstream ?? []) pending.push({ id: parent, finish: false })
        continue
      }
      active.delete(id)
      examined.add(id)
      const check = checks.get(item.manifestId) ?? this.verify(ctx, item.manifestId, 'deliver')
      checks.set(item.manifestId, check)
      const affectedUpstream = (item.upstream ?? []).filter(p => affected.has(p) || missing.has(p))
      if (!check.ok || affectedUpstream.length) {
        affected.set(id, {
          ...item, changed: check.changed, restricted: check.restricted, controlChanged: check.controlChanged,
          affectedUpstream,
          coverage: item.locations?.length ? 'locations' : 'whole',
        })
      }
    }
    return {
      ok: operationIds.length > 0 && !affected.size && !missing.size,
      affected: [...affected.values()], missing: [...missing],
    }
  }
}

export type InputLedger = BuiltinInputLedger
export const InputLedger = harnessClass('InputLedger', BuiltinInputLedger, import.meta.url)

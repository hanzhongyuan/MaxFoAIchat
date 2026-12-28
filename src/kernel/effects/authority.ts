import type { Store } from '../store/index.ts'
import { audit, auditEntries, audited, count, digest, EffectError, ids, requireEffect } from './base.ts'

export interface Fence {
  domain: string
  deviceId: string
  fence: number
}

export interface Lease extends Fence {
  expiresAt: number
}

export interface GrantRef {
  grantId: string
  rev: number
}

export interface GrantSpec {
  id: string
  subject: string
  resource: string
  actions: readonly string[]
  purpose: string
  expiresAt: number
  delegable?: boolean
  /** Optional binding to a particular writer generation, never transferred on takeover. */
  lease?: Fence
}

export interface Grant extends GrantSpec {
  rev: number
  parent: GrantRef | null
  revoked: boolean
  requiresPolicy: boolean
}

export interface Access {
  grantId: string
  subject: string
  resource: string
  action: string
  purpose: string
}

export interface AuthorityOptions {
  now?: () => number
  /** Additional host policy can veto. The caller cannot override a missing grant. */
  policy?: (access: Readonly<Access>) => boolean
}

interface Block {
  rev: number
  reasons: string[]
}

const grants = 'kernel.effects.grants'
const leases = 'kernel.effects.leases'
const blocks = 'kernel.effects.blocks'
const closedHolds = 'kernel.effects.closedHolds'
const maxHops = 32

function narrower(parent: Grant, spec: GrantSpec) {
  requireEffect(parent.delegable && parent.resource === spec.resource && parent.purpose === spec.purpose &&
    spec.actions.every(action => parent.actions.includes(action)) &&
    spec.expiresAt <= parent.expiresAt, 'ACCESS_DENIED')
}

/**
 * Trusted authority for one account or decision domain. Keep this object and the
 * control store in the host. Only expose subject-bound checks to callers.
 */
export class EffectAuthority {
  readonly #store: Store
  readonly #now: () => number
  readonly #policy: AuthorityOptions['policy']

  constructor(store: Store, options: AuthorityOptions = {}) {
    this.#store = store
    const clock = options.now ?? Date.now
    this.#now = () => count(clock())
    this.#policy = options.policy
  }

  history() { return auditEntries(this.#store) }

  grant(spec: GrantSpec): Grant {
    return this.#issue(spec, null)
  }

  delegate(parentId: string, spec: GrantSpec): Grant {
    ids(parentId)
    return this.#issue(spec, parentId)
  }

  #issue(spec: GrantSpec, parentId: string | null): Grant {
    return audited(this.#store, this.#now, 'grant', spec.id, () => {
      ids(spec.id, spec.subject, spec.resource, spec.purpose)
      requireEffect(Array.isArray(spec.actions) && spec.actions.length && spec.actions.length <= 128)
      ids(...spec.actions)
      requireEffect(count(spec.expiresAt) > this.#now())
      let parent: GrantRef | null = null
      if (parentId !== null) {
        const chain = this.#chain(parentId)
        requireEffect(chain.length < maxHops, 'ACCESS_DENIED')
        const source = chain[0]
        narrower(source, spec)
        parent = { grantId: parentId, rev: source.rev }
      }
      const record: Grant = {
        id: spec.id, subject: spec.subject, resource: spec.resource, purpose: spec.purpose,
        actions: [...new Set(spec.actions)].sort(), expiresAt: spec.expiresAt,
        delegable: spec.delegable === true, parent, rev: 1, revoked: false, requiresPolicy: !!this.#policy,
      }
      if (spec.lease) {
        this.assertLease(spec.lease)
        const { domain, deviceId, fence } = spec.lease
        record.lease = { domain, deviceId, fence }
      }
      const prior = this.#store.get<Grant>(grants, spec.id)
      if (prior) {
        requireEffect(digest(prior) === digest(record), 'IDEMPOTENCY_CONFLICT')
        return prior
      }
      this.#store.set(grants, spec.id, record)
      audit(this.#store, this.#now(), parent ? 'delegated' : 'granted', spec.id)
      return record
    })
  }

  /** Retain a tombstone even on revoke-before-grant. Never recycle an old source id. */
  revoke(grantId: string): void {
    ids(grantId)
    this.#store.transaction(() => {
      const active = this.#store.get<Grant>(grants, grantId)
      if (active?.revoked) return
      this.#store.set(grants, grantId, { ...active, id: grantId, revoked: true, rev: (active?.rev ?? 0) + 1 })
      audit(this.#store, this.#now(), 'revoked', grantId)
    })
  }

  // Every use walks the authority chain. Revoking a root invalidates all derived
  // paths immediately without rewriting descendants or touching independent grants.
  #chain(grantId: string): Grant[] {
    const chain: Grant[] = []
    let next: GrantRef | null = { grantId, rev: 1 }
    const now = this.#now()
    while (next) {
      const grant: Grant | undefined = this.#store.get<Grant>(grants, next.grantId)
      requireEffect(grant && !grant.revoked && grant.rev === next.rev &&
        grant.expiresAt > now && chain.length < maxHops, 'ACCESS_DENIED')
      requireEffect(!grant.requiresPolicy || this.#policy, 'ACCESS_DENIED')
      if (grant.lease) this.assertLease(grant.lease)
      if (chain.length) narrower(grant, chain[chain.length - 1])
      chain.push(grant)
      next = grant.parent
    }
    return chain
  }

  authorize(access: Access): GrantRef[] {
    const { grantId, subject, resource, action, purpose } = access
    return audited(this.#store, this.#now, 'access', grantId, () => {
      ids(grantId, subject, resource, action, purpose)
      const chain = this.#chain(grantId)
      const leaf = chain[0]
      requireEffect(leaf.subject === subject && leaf.resource === resource && leaf.purpose === purpose &&
        leaf.actions.includes(action), 'ACCESS_DENIED')
      if (this.#policy) {
        for (const g of chain) {
          const hop = Object.freeze({ grantId: g.id, subject: g.subject, resource, action, purpose })
          requireEffect(this.#policy(hop) === true, 'ACCESS_DENIED')
        }
      }
      return chain.map(g => ({ grantId: g.id, rev: g.rev }))
    })
  }

  /** Final check on dependencies captured by authorize, in the writer transaction. */
  validUntil(refs: GrantRef[]): number {
    let until = Number.MAX_SAFE_INTEGER
    for (const { grantId, rev } of refs) {
      const g = this.#store.get<Grant>(grants, grantId)
      requireEffect(g && !g.revoked && g.rev === rev, 'ACCESS_DENIED')
      until = Math.min(until, g.expiresAt)
      if (g.lease) until = Math.min(until, this.assertLease(g.lease).expiresAt)
    }
    return until
  }

  allows(access: Access): boolean {
    try {
      this.authorize(access)
      return true
    } catch (error) {
      if (error instanceof EffectError) return false
      throw error
    }
  }

  /** A plugin cannot select the caller principal, issue grants or approve effects. */
  forSubject(subject: string) {
    ids(subject)
    return Object.freeze({
      authorize: (access: Omit<Access, 'subject'>) => this.authorize({ ...access, subject }),
      allows: (access: Omit<Access, 'subject'>) => this.allows({ ...access, subject }),
    })
  }

  current(domain: string): Lease | undefined {
    ids(domain)
    return this.#store.get<Lease>(leases, domain)
  }

  acquire(request: { domain: string, deviceId: string, expectedFence: number, ttlMs: number }): Lease {
    const { domain, deviceId, expectedFence, ttlMs } = request
    ids(domain, deviceId)
    return audited(this.#store, this.#now, 'acquire', domain, () => {
      const now = this.#now()
      const old = this.current(domain)
      requireEffect(count(expectedFence) === (old?.fence ?? 0) &&
        (!old || old.expiresAt <= now), 'FENCE_CONFLICT')
      requireEffect(count(ttlMs) > 0)
      const lease: Lease = { domain, deviceId, fence: count(expectedFence + 1), expiresAt: count(now + ttlMs) }
      this.#store.set(leases, domain, lease)
      audit(this.#store, now, 'acquired', [domain, deviceId, lease.fence])
      return lease
    })
  }

  assertLease(ticket: Fence): Lease {
    ids(ticket.domain, ticket.deviceId)
    const live = this.current(ticket.domain)
    requireEffect(live && live.deviceId === ticket.deviceId && live.fence === ticket.fence, 'FENCE_CONFLICT')
    requireEffect(live.expiresAt > this.#now(), 'LEASE_EXPIRED')
    return live
  }

  renew(ticket: Fence, ttlMs: number): Lease {
    return this.#store.transaction(() => {
      requireEffect(count(ttlMs) > 0)
      const lease = this.assertLease(ticket)
      lease.expiresAt = Math.max(lease.expiresAt, count(this.#now() + ttlMs))
      this.#store.set(leases, ticket.domain, lease)
      return lease
    })
  }

  relinquish(ticket: Fence): void {
    this.#store.transaction(() => {
      const old = this.current(ticket.domain)
      requireEffect(old && old.deviceId === ticket.deviceId && old.fence === ticket.fence, 'FENCE_CONFLICT')
      if (!old.expiresAt) return
      this.#store.set(leases, ticket.domain, { ...old, expiresAt: 0 })
      audit(this.#store, this.#now(), 'relinquished', [ticket.domain, ticket.fence])
    })
  }

  /** Multiple independent holds may overlap. Clearing one never clears another. */
  hold(domain: string, controlId: string): number { return this.#block(domain, controlId, true) }
  unhold(domain: string, controlId: string): number { return this.#block(domain, controlId, false) }

  #block(domain: string, controlId: string, add: boolean): number {
    ids(domain, controlId)
    return this.#store.transaction(() => {
      const state = this.#store.get<Block>(blocks, domain) ?? { rev: 0, reasons: [] }
      const reasons = new Set(state.reasons)
      const key = digest([domain, controlId])
      if (this.#store.get(closedHolds, key)) return state.rev
      if (!add) this.#store.set(closedHolds, key, true)
      if (reasons.has(controlId) === add) return state.rev
      if (add) reasons.add(controlId)
      else reasons.delete(controlId)
      const rev = count(state.rev + 1)
      this.#store.set(blocks, domain, { rev, reasons: [...reasons] })
      audit(this.#store, this.#now(), add ? 'hold' : 'unhold', [domain, controlId])
      return rev
    })
  }

  assertOpen(domain: string): number {
    ids(domain)
    const block = this.#store.get<Block>(blocks, domain)
    requireEffect(!block?.reasons.length, 'DOMAIN_BLOCKED')
    return block?.rev ?? 0
  }
}

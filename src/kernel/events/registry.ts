import type { DomainHead, Store } from '../store/index.ts'
import type { Action, Binding, BusOptions, Gate, Subscription } from './types.ts'
import { check, configDigest, count, digest, name, normalize, targetGate, type Queue } from './internal.ts'

export type ScopeState = 'active' | 'paused' | 'closing' | 'closed'
export interface Scope {
  id: string
  parent?: string
  templateRev?: number
  state: ScopeState
  epoch: number
}

export type EventPartition = Pick<BusOptions, 'spaceId' | 'writerDomainId' | 'dataGen'>

export function eventNamespace(options: EventPartition) {
  const domain = name(options.writerDomainId ?? options.spaceId)
  return 'kernel.events.' + digest([name(options.spaceId), domain, count(options.dataGen ?? 1)]) + '.'
}

export abstract class Registry {
  protected readonly store: Store
  protected readonly opts: BusOptions
  protected readonly now: () => number
  protected readonly maxPayload: number
  protected readonly maxHops: number
  protected hostEpoch = 0
  readonly #namespace: string
  readonly #head?: () => DomainHead
  readonly #dataGen?: string
  #transaction?: { seq?: number }

  constructor(store: Store, options: BusOptions) {
    check(store, 'STORE_UNAVAILABLE')
    check(typeof options.authorize === 'function', 'POLICY_REQUIRED')
    this.store = store
    this.opts = { ...options }
    this.now = options.now ?? Date.now
    this.maxPayload = count(options.maxPayloadBytes ?? 1_048_576)
    this.maxHops = count(options.maxHops ?? 32, 1, 32)
    // A DomainStore advances the physical generation atomically. Its logical
    // bucket names stay stable in a snapshot. Old host objects must still stop.
    const domain = store as Store & { head?: () => DomainHead }
    if (typeof domain.head === 'function') {
      this.#head = domain.head.bind(domain)
      const head = this.#head()
      this.opts.writerDomainId ??= head.writerDomainId
      check(head.spaceId === options.spaceId && head.writerDomainId === this.opts.writerDomainId, 'DOMAIN_MISMATCH')
      this.#dataGen = head.dataGen
    }
    this.#namespace = eventNamespace(this.opts)
    count(options.maxPending ?? 10_000)
    count(options.maxBytes ?? 128 * 1024 * 1024)
    count(options.maxPerMinute ?? 100_000)
  }

  protected get<T>(bucket: string, id: string): T | undefined {
    return this.store.get<T>(this.#namespace + bucket, id)
  }

  protected put<T>(bucket: string, id: string, value: T): void {
    this.store.set(this.#namespace + bucket, id, value)
  }

  protected remove(bucket: string, id: string): void {
    this.store.delete(this.#namespace + bucket, id)
  }

  protected all<T>(bucket: string): T[] {
    return this.store.list<T>(this.#namespace + bucket)
  }

  protected first<T>(bucket: string, range: [string, string]): T | undefined {
    const path = this.#namespace + bucket
    if (this.store.page) return this.store.page<T>(path, 1, undefined, range)[0]?.[1]
    const [start, end] = range
    let best: [string, T] | undefined
    for (const entry of this.store.entries<T>(path)) {
      if (entry[0] >= start && entry[0] < end && (!best || entry[0] < best[0])) best = entry
    }
    return best?.[1]
  }

  /** Stable keyset scan. A batch can settle or delete its own rows. */
  protected *batches<T>(bucket: string) {
    const path = this.#namespace + bucket
    const batchSize = 24
    if (!this.store.page) {
      const rows = this.store.list<T>(path)
      for (let index = 0; index < rows.length; index += batchSize) yield rows.slice(index, index + batchSize)
      return
    }
    let after: string | undefined
    for (;;) {
      const rows = this.store.page<T>(path, batchSize, after)
      if (!rows.length) break
      after = rows[rows.length - 1][0]
      yield rows.map(([, row]) => row)
      if (rows.length < batchSize) break
    }
  }

  protected must<T>(bucket: string, id: string, error = 'MISSING_RECORD'): T {
    const obj = this.get<T>(bucket, id)
    check(obj !== undefined, error)
    return obj
  }

  protected allowed(action: Action, gate: Omit<Gate, 'spaceId' | 'action'>): boolean {
    return this.opts.authorize({ ...gate, spaceId: this.opts.spaceId, action }) === true
  }

  protected permit(action: Action, gate: Omit<Gate, 'spaceId' | 'action'>) {
    check(this.allowed(action, gate), 'FORBIDDEN')
  }

  protected assertLive() {
    check(this.hostEpoch, 'NOT_READY')
    if (this.#head) check(this.#head().dataGen === this.#dataGen, 'STALE_GENERATION')
    check(this.get('meta', 'epoch') === this.hostEpoch, 'STALE_HOST')
    if (this.opts.canWrite) check(this.opts.canWrite() === true, 'STALE_WRITER')
  }

  protected tx<T>(fn: () => T): T {
    const parent = this.#transaction
    const current = this.#transaction = { ...parent }
    try {
      const result = this.store.transaction(() => {
        this.assertLive()
        const value = fn()
        this.assertLive()
        return value
      })
      if (parent) parent.seq = current.seq
      return result
    } finally {
      this.#transaction = parent
    }
  }

  protected abstract restore(): void

  /** Called by the host after obtaining sole write authority and activating its endpoints. */
  start(): void {
    if (this.hostEpoch) return this.assertLive()
    try {
      this.store.transaction(() => {
        this.hostEpoch = count((this.get<number>('meta', 'epoch') ?? 0) + 1)
        this.put('meta', 'epoch', this.hostEpoch)
        this.assertLive()
      })
      // Fence the old writer before scanning. Recovery may need multiple short
      // transactions. If interrupted, the next host rechecks the same receipts.
      this.restore()
    } catch (error) {
      this.hostEpoch = 0
      throw error
    }
  }

  stop(): void {
    this.hostEpoch = 0
  }

  protected nextSeq(): number {
    if (this.#head) return count(this.#head().commitSeq + 1)
    if (this.#transaction?.seq !== undefined) return this.#transaction.seq
    const seq = count((this.get<number>('meta', 'seq') ?? 0) + 1)
    this.put('meta', 'seq', seq)
    if (this.#transaction) this.#transaction.seq = seq
    return seq
  }

  protected scope(id: string): Scope {
    return this.must<Scope>('scope', name(id), 'SCOPE_NOT_FOUND')
  }

  protected activeScope(id: string): Scope {
    const scope = this.scope(id)
    check(scope.state === 'active', 'SCOPE_NOT_ACTIVE')
    return scope
  }

  protected binding(id: string): Subscription {
    return this.must<Subscription>('subscription', name(id), 'SUBSCRIPTION_NOT_FOUND')
  }

  protected queue(id: string): Queue {
    return this.must<Queue>('queue', id, 'QUEUE_NOT_FOUND')
  }

  openScope(scopeId: string, parent?: string, templateRev?: number): Scope {
    return this.tx(() => {
      this.permit('open', { scopeId: name(scopeId), ...(parent ? { objectId: parent, templateRev } : {}) })
      if (parent !== undefined) {
        this.activeScope(parent)
        this.permit('manage', { scopeId: parent, objectId: scopeId })
        count(templateRev ?? 0)
      }
      const found = this.get<Scope>('scope', scopeId)
      if (found) {
        check(found.state !== 'closed' && found.state !== 'closing', 'SCOPE_RETIRED')
        check(found.parent === parent && found.templateRev === templateRev, 'SCOPE_CONFLICT')
        return found
      }
      const result: Scope = { id: scopeId, state: 'active', epoch: 1, ...(parent ? { parent, templateRev } : {}) }
      this.put('scope', scopeId, result)
      return result
    })
  }

  subscribe(input: Binding): Subscription {
    return this.tx(() => {
      const b = normalize(input)
      const scope = this.activeScope(b.scopeId)
      this.permit('subscribe', {
        scopeId: b.scopeId, endpoint: b.endpoint, subscriptionId: b.id, type: b.type, grantRev: b.grantRev,
        templateRev: scope.templateRev, role: b.role, schemaMajor: b.schemaMajor,
      })
      const stored = this.get<Subscription>('subscription', b.id)
      if (stored) {
        check(stored.active && digest(normalize(stored)) === digest(b), 'SUBSCRIPTION_CONFLICT')
        return stored
      }
      const queueId = digest([b.scopeId, b.type, b.schemaMajor, b.group])
      const config = configDigest(b)
      const q = this.get<Queue>('queue', queueId) ?? {
        id: queueId, scopeId: b.scopeId, config, seq: 0, pending: 0, bytes: 0, paused: false, burst: 0,
        strictHead: b.mode === 'sequential' && b.failurePolicy !== 'skip',
      }
      check(q.config === config, 'GROUP_CONFIG_CONFLICT')
      const subscription: Subscription = { ...b, queueId, active: true, generation: 1, startSeq: q.seq + 1 }
      this.put('queue', queueId, q)
      this.put('subscription', b.id, subscription)
      return subscription
    })
  }

  setQueuePaused(queueId: string, paused: boolean): void {
    this.tx(() => {
      const q = this.queue(queueId)
      this.permit('manage', { scopeId: q.scopeId, objectId: q.id })
      q.paused = paused
      this.put('queue', q.id, q)
    })
  }

  protected audit(scopeId: string, objectId: string, reason: string) {
    const seq = this.nextSeq()
    this.put('audit', digest([seq, scopeId, objectId, reason]), {
      seq, at: this.now(), scopeId, objectId, reason: name(reason),
    })
  }

  auditLog(scopeId: string) {
    this.assertLive()
    this.permit('inspect', { scopeId })
    return this.all<{ scopeId: string; seq: number; at: number; objectId: string; reason: string }>('audit')
      .filter(item => item.scopeId === scopeId)
  }

  /** Compatibility is established by the assembly service. The logical entry must not change. */
  transfer(id: string, expectedGeneration: number, compatibilityReceipt: string): Subscription {
    const updated = this.tx(() => {
      const b = this.binding(id)
      this.permit('manage', targetGate(b))
      check(b.active && b.generation === expectedGeneration, 'STALE_BINDING')
      check(this.queue(b.queueId).paused, 'PAUSE_REQUIRED')
      b.generation++
      this.put('subscription', id, b)
      this.audit(b.scopeId, id, name(compatibilityReceipt))
      return b
    })
    this.restore()
    return updated
  }
}

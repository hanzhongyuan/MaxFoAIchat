import { randomUUID } from 'node:crypto'
import type { Claim, Delivery, Envelope, InboxReceipt, Subscription } from './types.ts'
import { byPosition, check, compare, digest, EventBusError, name, targetGate, type EventRow, type Queue } from './internal.ts'
import { Router } from './router.ts'
import type { ScopeState } from './registry.ts'

interface ClaimOptions {
  /** Only claim these ready endpoints. An explicit list is always required for manual bindings. */
  ready?: readonly string[]
  queueId?: string
}

export abstract class Dispatcher extends Router {
  #valid(lease: NonNullable<Delivery['lease']>, b: Subscription) {
    return lease.hostEpoch === this.hostEpoch && lease.scopeEpoch === this.scope(b.scopeId).epoch &&
      lease.generation === b.generation && lease.grantRev === b.grantRev
  }

  #current(ticket: Claim, d: Delivery) {
    const { token, ...claim } = ticket
    return d.state === 'LEASED' && !!d.lease && typeof token === 'string' &&
      digest({ ...claim, tokenDigest: digest(token) }) === digest(d.lease) &&
      this.#valid(d.lease, this.binding(d.subscriptionId)) &&
      this.now() < d.lease.ackBy && this.now() < d.lease.leaseUntil
  }

  protected saveInbox(receipt: InboxReceipt): void {
    this.put('inbox', receipt.deliveryId, receipt)
    if (receipt.status === 'READY') this.put('ready', receipt.deliveryId, receipt)
    else this.remove('ready', receipt.deliveryId)
  }

  inboxReceipt(deliveryId: string): InboxReceipt | undefined {
    this.assertLive()
    const d = this.delivery(deliveryId)
    this.permit('inspect', targetGate(this.binding(d.subscriptionId)))
    return this.get('inbox', deliveryId)
  }

  #settle(d: Delivery, receipt: InboxReceipt): void {
    d.state = 'ACKED'
    d.receiptId = receipt.id
    delete d.lease
    delete d.reason
    this.saveDelivery(d)
  }

  #revoke(d: Delivery, reason: string) {
    const inbox = this.get<InboxReceipt>('inbox', d.id)
    if (inbox) {
      d.state = 'ACKED'
      d.receiptId = inbox.id
      if (inbox.status !== 'CONSUMED') {
        inbox.status = 'REVOKED'
        inbox.reason = reason
        this.saveInbox(inbox)
      }
    } else if (d.receiptId || d.state === 'ACKED' || d.state === 'CHECKING') {
      d.state = 'CHECKING' // Never hide an incomplete recovery point under a revocation.
    } else if (d.state !== 'WAIVED') {
      d.state = 'REVOKED'
    }
    d.reason = reason
    d.revokedAt ??= this.now()
    delete d.lease
    if (d.state !== 'CHECKING') this.release(d)
    this.saveDelivery(d)
  }

  unsubscribe(subscriptionId: string, reason = 'UNSUBSCRIBED'): void {
    this.tx(() => {
      const b = this.binding(subscriptionId)
      this.permit('manage', targetGate(b))
      if (!b.active) return
      b.active = false
      b.grantRev++
      this.put('subscription', b.id, b)
      this.put('retiring', b.id, { id: b.id, reason: name(reason) })
      this.audit(b.scopeId, b.id, reason)
    })
    this.#finishRevocations()
  }

  #finishRevocations() {
    const retiring = this.all<{ id: string; reason: string }>('retiring')
    if (!retiring.length) return
    const reasons = new Map(retiring.map(item => [item.id, item.reason]))
    for (const batch of this.batches<Delivery>('delivery')) {
      const due = batch.filter(item => !item.released && reasons.has(item.subscriptionId))
      if (!due.length) continue
      this.tx(() => {
        for (const item of due) {
          const current = this.delivery(item.id)
          if (!current.released) this.#revoke(current, reasons.get(current.subscriptionId)!)
        }
      })
    }
    for (const { id } of retiring) this.tx(() => this.remove('retiring', id))
  }

  setScopeState(scopeId: string, state: ScopeState): void {
    this.tx(() => {
      const scope = this.scope(scopeId)
      this.permit('manage', { scopeId })
      check(['active', 'paused', 'closing', 'closed'].includes(state))
      if (scope.state === state) return
      check(scope.state !== 'closed' && (scope.state !== 'closing' || state === 'closed'), 'SCOPE_RETIRED')
      if (state === 'closed') {
        check(scope.state === 'closing', 'DRAIN_REQUIRED')
        check(!this.all<Queue>('queue').some(q => q.scopeId === scopeId && q.pending), 'UNRESOLVED_DELIVERIES')
      }
      scope.state = state
      scope.epoch++
      this.put('scope', scopeId, scope)
    })
    this.restore()
  }

  #retry(d: Delivery, b: Subscription, reason: string, permanent: boolean): void {
    delete d.lease
    d.reason = name(reason)
    d.failures++
    if (permanent) d.state = 'PARKED'
    else if (b.failurePolicy === 'block') d.state = 'BLOCKED'
    else if (d.failures > b.maxRetries) d.state = 'PARKED'
    else {
      d.state = b.failurePolicy === 'skip' ? 'DEFERRED' : 'RETRY_WAIT'
      const jitter = Math.max(0, Math.min(1, (this.opts.random ?? Math.random)()))
      d.nextAt = this.now() + Math.round(1000 * 2 ** (d.failures - 1) * (0.9 + 0.2 * jitter))
    }
    this.saveDelivery(d)
  }

  // The host owns the only durable inbox. An old lease cannot write after a host epoch change.
  #reconcile(d: Delivery, b: Subscription): void {
    if (!b.active) return this.#revoke(d, 'REVOKED')
    if (!d.lease && !d.receiptId && d.state !== 'CHECKING') return
    const receipt = this.get<InboxReceipt>('inbox', d.id)
    if (receipt) {
      if (receipt.deliveryId === d.id && receipt.subscriptionId === d.subscriptionId &&
          receipt.eventKey === d.eventKey && receipt.digest === this.get<EventRow>('event', d.eventKey)?.digest &&
          (!d.receiptId || d.receiptId === receipt.id)) {
        return this.#settle(d, receipt)
      }
      d.state = 'CHECKING'
      d.reason = 'MISMATCHED_RECEIPT'
      delete d.lease
      this.saveDelivery(d)
    } else if (d.receiptId || d.state === 'CHECKING') {
      d.state = 'CHECKING'
      d.reason = 'MISSING_RECEIPT'
      delete d.lease
      this.saveDelivery(d)
    } else if (d.lease && !this.#valid(d.lease, b)) {
      delete d.lease
      d.state = b.failurePolicy === 'skip' && d.failures ? 'DEFERRED' : 'PENDING'
      this.saveDelivery(d)
    } else if (d.lease && Math.min(d.lease.ackBy, d.lease.leaseUntil) <= this.now()) {
      this.#retry(d, b, 'ACK_TIMEOUT', false)
    }
  }

  #payload(d: Delivery, b: Subscription): EventRow | undefined {
    const row = this.get<EventRow>('event', d.eventKey)
    if (!row?.body || row.body.scopeId !== b.scopeId || row.body.type !== b.type ||
        row.body.schemaMajor !== b.schemaMajor) return
    try {
      if (row.digest === digest(row.body) && d.eventKey === this.eventKey(row.body.source, row.body.id)) return row
    } catch (error) {
      if (!(error instanceof EventBusError)) throw error
    }
    return undefined
  }

  protected restore(): void {
    this.#finishRevocations()
    for (const batch of this.batches<Delivery>('active')) {
      const due = batch.filter(d => d.lease || d.receiptId || d.state === 'CHECKING')
      if (!due.length) continue
      this.tx(() => {
        for (const saved of due) {
          const d = this.delivery(saved.id)
          this.#reconcile(d, this.binding(d.subscriptionId))
        }
      })
    }
  }

  /** Recovery and discovery do not deliver or spend attempt budget on an offline endpoint. */
  reconcile(): void {
    this.assertLive()
    this.restore()
  }

  #choose(queue: Queue, list: Delivery[], ready?: Set<string>): Delivery | undefined {
    if (queue.paused) return
    const scope = this.scope(queue.scopeId)
    if (scope.state === 'paused' || scope.state === 'closed') return
    // Do not decode a large payload or ask for a grant for every item behind
    // the head. Only leases and unresolved receipts can change during recovery.
    for (const d of list) {
      if (d.lease || d.receiptId || d.state === 'CHECKING') this.#reconcile(d, this.binding(d.subscriptionId))
    }
    const current = list.filter(d => !['ACKED', 'REVOKED', 'WAIVED'].includes(d.state))
    if (!current.length || current.some(d => d.state === 'BLOCKED')) return
    current.sort(byPosition)
    const config = this.binding(current[0].subscriptionId)
    if (current.filter(d => d.state === 'LEASED').length >= config.parallelism) return
    const now = this.now()
    const eligible = (d: Delivery) => d.nextAt <= now && (ready ? ready.has(d.subscriptionId) : !config.manual)
    const deferred = current.filter(d => d.state === 'DEFERRED' && eligible(d))
      .sort((a, b) => a.nextAt - b.nextAt || byPosition(a, b))[0]
    const main = current.filter(d =>
      d.state !== 'DEFERRED' && !(d.state === 'PARKED' && config.failurePolicy === 'skip'))
    const available = (d: Delivery) => (d.state === 'PENDING' || d.state === 'RETRY_WAIT') && eligible(d)
    const next = config.mode === 'parallel' ? main.find(available)
      : main.length && available(main[0]) ? main[0] : undefined
    if (deferred && (!next || queue.burst >= 4)) {
      queue.burst = 0
      return deferred
    }
    if (next) queue.burst = deferred ? queue.burst + 1 : 0
    return next
  }

  claim(options: ClaimOptions = {}): Claim | undefined {
    return this.tx(() => {
      const ready = options.ready && new Set(options.ready)
      const queues = (options.queueId ? [this.queue(options.queueId)] : this.all<Queue>('queue'))
        .filter(q => q.pending && !q.paused).sort((a, b) => compare(a.id, b.id))
      let active: Delivery[] | undefined
      const last = this.get<string>('meta', 'lastGroup') ?? ''
      const start = queues.findIndex(q => q.id > last)
      for (let i = 0; i < queues.length; i++) {
        const q = queues[(Math.max(start, 0) + i) % queues.length]
        const id = q.id
        let d: Delivery | undefined
        // Sequential queues need only one ordered index read, even with a long
        // backlog. Bound receipt repair and revocation work in a single claim.
        for (let steps = 0; steps < 32; steps++) {
          if (q.strictHead) {
            const head = this.first<Delivery>('active', [id + ':', id + ';'])
            if (!head) break
            d = this.#choose(q, [head], ready)
            if (!d && ['ACKED', 'REVOKED', 'WAIVED'].includes(head.state)) continue
          } else {
            active ??= this.all<Delivery>('active')
            d = this.#choose(q, active.filter(item => item.queueId === id), ready)
          }
          if (!d) break
          const b = this.binding(d.subscriptionId)
          const row = this.#payload(d, b)
          if (!row) this.#retry(d, b, 'CORRUPT_PAYLOAD', true)
          else {
            if (b.active && this.allowed('receive', { ...targetGate(b), source: row.body.source })) break
            this.#revoke(d, 'REVOKED')
          }
          d = undefined
        }
        if (!d) continue
        const b = this.binding(d.subscriptionId)
        const now = this.now()
        const lease: Claim = {
          deliveryId: d.id, subscriptionId: b.id, token: randomUUID(), hostEpoch: this.hostEpoch,
          grantRev: b.grantRev, generation: b.generation, scopeEpoch: this.scope(b.scopeId).epoch,
          attempt: ++d.attempt, ackBy: now + b.ackMs, leaseUntil: now + b.leaseMs,
        }
        d.state = 'LEASED'
        // A persisted delivery row is inspectable and may be synchronized.
        // Only the current receiver gets the bearer token.
        const { token, ...claim } = lease
        d.lease = { ...claim, tokenDigest: digest(token) }
        this.saveDelivery(d)
        // Capacity may have changed during reconciliation. Preserve the refreshed counters.
        const updated = this.queue(id)
        updated.burst = q.burst
        this.put('queue', id, updated)
        this.put('meta', 'lastGroup', id)
        return lease
      }
      return undefined
    })
  }

  fail(ticket: Claim, reason: string, permanent = false): boolean {
    return this.tx(() => {
      const d = this.delivery(ticket.deliveryId)
      if (!this.#current(ticket, d)) return false
      const binding = this.binding(d.subscriptionId)
      if (this.get('inbox', d.id)) this.#reconcile(d, binding)
      else this.#retry(d, binding, reason, permanent)
      return true
    })
  }

  /** Returns a durable acceptance proof. A client cannot synthesize a successful ACK. */
  accept(ticket: Claim): InboxReceipt {
    return this.tx(() => {
      const d = this.delivery(ticket.deliveryId)
      check(this.#current(ticket, d), 'STALE_CLAIM')
      const b = this.binding(d.subscriptionId)
      const row = this.#payload(d, b)
      check(row, 'CORRUPT_PAYLOAD')
      this.permit('receive', { ...targetGate(b), source: row.body.source })
      check(b.active, 'REVOKED')
      const found = this.get<InboxReceipt>('inbox', d.id)
      if (found) {
        check(found.digest === row.digest && found.eventKey === d.eventKey && found.subscriptionId === b.id,
          'MISMATCHED_RECEIPT')
        return found
      }
      const receipt: InboxReceipt = {
        id: randomUUID(), deliveryId: d.id, subscriptionId: b.id, eventKey: d.eventKey,
        digest: row.digest, acceptedAt: this.now(), status: 'READY',
      }
      this.saveInbox(receipt)
      return receipt
    })
  }

  ack(ticket: Claim, receiptId: string): boolean {
    return this.tx(() => {
      const d = this.delivery(ticket.deliveryId)
      if (!this.#current(ticket, d)) return false
      const receipt = this.get<InboxReceipt>('inbox', d.id)
      if (!receipt || receipt.id !== receiptId || receipt.eventKey !== d.eventKey ||
          receipt.subscriptionId !== d.subscriptionId || receipt.digest !== this.row(d.eventKey).digest) return false
      this.#settle(d, receipt)
      return true
    })
  }

  redrive(deliveryId: string, reason: string): void {
    this.tx(() => {
      const d = this.delivery(deliveryId)
      const b = this.binding(d.subscriptionId)
      this.permit('manage', targetGate(b))
      check(b.active && !d.released, 'RETIRED_DELIVERY')
      this.permit('receive', { ...targetGate(b), source: this.row(d.eventKey).body.source })
      if (d.state === 'ACKED') {
        const receipt = this.must<InboxReceipt>('inbox', d.id)
        check(receipt.status === 'ISOLATED', 'NOT_ISOLATED')
        receipt.status = 'READY'
        delete receipt.reason
        this.saveInbox(receipt)
      } else {
        check(d.state === 'PARKED' || d.state === 'BLOCKED', 'NOT_ISOLATED')
        check(!this.get('inbox', d.id), 'CHECK_RECEIPT')
        d.state = b.failurePolicy === 'skip' ? 'DEFERRED' : 'PENDING'
        d.failures = 0
        d.nextAt = this.now()
        delete d.reason
        this.saveDelivery(d)
      }
      this.audit(b.scopeId, d.id, reason)
    })
  }

  waive(deliveryId: string, reason: string): void {
    this.tx(() => {
      const d = this.delivery(deliveryId)
      const b = this.binding(d.subscriptionId)
      this.permit('manage', targetGate(b))
      check(['PARKED', 'BLOCKED', 'DEFERRED', 'RETRY_WAIT', 'PENDING'].includes(d.state) &&
        !this.get('inbox', d.id), 'CHECK_RECEIPT')
      d.state = 'WAIVED'
      d.reason = name(reason)
      this.release(d)
      this.saveDelivery(d)
      this.audit(b.scopeId, d.id, reason)
    })
  }

  nextWakeAt(): number | undefined {
    this.assertLive()
    let next = Infinity
    for (const d of this.all<Delivery>('active')) {
      const q = this.queue(d.queueId)
      if (q.paused || ['paused', 'closed'].includes(this.scope(q.scopeId).state)) continue
      if (d.lease) next = Math.min(next, d.lease.ackBy, d.lease.leaseUntil)
      if (d.state === 'DEFERRED' || d.state === 'RETRY_WAIT') next = Math.min(next, d.nextAt)
    }
    return next === Infinity ? undefined : next
  }

  protected envelope(deliveryId: string): Envelope {
    const receipt = this.must<InboxReceipt>('inbox', deliveryId, 'NOT_ACCEPTED')
    const b = this.binding(receipt.subscriptionId)
    const scope = this.scope(b.scopeId)
    check(b.active && receipt.status !== 'REVOKED', 'REVOKED')
    check(scope.state === 'active' || scope.state === 'closing', 'SCOPE_NOT_ACTIVE')
    check(!this.queue(b.queueId).paused, 'QUEUE_PAUSED')
    const d = this.delivery(deliveryId)
    const row = this.#payload(d, b)
    check(row, 'CORRUPT_PAYLOAD')
    this.permit('receive', { ...targetGate(b), source: row.body.source })
    this.permit('consume', { ...targetGate(b), source: row.body.source })
    check(receipt.deliveryId === deliveryId && d.eventKey === receipt.eventKey &&
      d.subscriptionId === b.id && receipt.digest === row.digest,
      'CORRUPT_PAYLOAD')
    check(receipt.status !== 'ISOLATED', 'ISOLATED')
    return {
      receipt, event: row.body, cause: row.publication.cause, hostEpoch: this.hostEpoch,
      scopeEpoch: scope.epoch, generation: b.generation, grantRev: b.grantRev,
    }
  }

  read(deliveryId: string): Envelope {
    try {
      return this.tx(() => this.envelope(deliveryId))
    } catch (error) {
      if (error instanceof EventBusError && error.code === 'CORRUPT_PAYLOAD') {
        this.tx(() => {
          const inbox = this.must<InboxReceipt>('inbox', deliveryId)
          if (inbox.status === 'READY') {
            inbox.status = 'ISOLATED'
            inbox.reason = error.code
            this.saveInbox(inbox)
            this.audit(this.binding(inbox.subscriptionId).scopeId, inbox.id, error.code)
          }
        })
      }
      throw error
    }
  }

  protected isolate(item: Envelope, code: string): void {
    this.tx(() => {
      const d = this.delivery(item.receipt.deliveryId)
      const b = this.binding(d.subscriptionId)
      const inbox = this.must<InboxReceipt>('inbox', d.id)
      if (inbox.status !== 'READY' || b.generation !== item.generation ||
          item.hostEpoch !== this.hostEpoch || inbox.id !== item.receipt.id ||
          item.scopeEpoch !== this.scope(b.scopeId).epoch) return
      inbox.status = 'ISOLATED'
      inbox.reason = code
      this.saveInbox(inbox)
      this.audit(b.scopeId, inbox.id, code)
    })
  }
}

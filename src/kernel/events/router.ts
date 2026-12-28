import type {
  BlockedPublication, BusinessWrite, Cause, Delivery, EventBody, EventInput, OpenBound, Publication, PublishOptions,
  Reservation, Subscription,
} from './types.ts'
import { activeKey, canonical, check, count, digest, EventBusError, eventBody, name, targetGate, type EventRow } from './internal.ts'
import { Registry } from './registry.ts'

export interface ReservationRecord {
  request: Reservation
  targets: string[]
  bytes: number
  usedBy?: string
  cancelled?: boolean
}
interface Usage { pending: number; bytes: number }
interface Versioned<T> { version: number; value: T }

// Charge independently for each recipient, including the local envelope and receipt metadata.
const envelopeAllowance = 1024
function cost(body: EventBody, payloadBytes: number): number {
  const { data: _payload, ...metadata } = body
  return payloadBytes + envelopeAllowance + Buffer.byteLength(canonical(metadata))
}

export abstract class Router extends Registry {
  eventKey(source: string, id: string): string {
    return digest([this.opts.spaceId, name(source), name(id)])
  }

  openBound(input: OpenBound): Publication {
    return this.tx(() => {
      const { scopeId, parent, templateRev, bindings, creationEvent } = input
      this.openScope(scopeId, parent, templateRev)
      for (const binding of bindings) this.subscribe({ ...binding, scopeId })
      return this.route({ ...creationEvent, scopeId }, { requireTarget: true })
    })
  }

  protected row(key: string): EventRow {
    return this.must<EventRow>('event', key, 'EVENT_NOT_FOUND')
  }

  publication(key: string): Publication {
    this.assertLive()
    const row = this.row(key)
    this.permit('inspect', { scopeId: row.body.scopeId, source: row.body.source, type: row.body.type })
    return row.publication
  }

  state<T>(scopeId: string, id: string): Versioned<T> | undefined {
    this.assertLive()
    this.permit('inspect', { scopeId, objectId: id })
    return this.get('state', digest([scopeId, id]))
  }

  protected write(scopeId: string, writes: BusinessWrite[], b?: Subscription): void {
    check(writes.length <= 256 && Buffer.byteLength(canonical(writes)) <= this.maxPayload, 'CHANGE_LIMIT')
    const seen = new Set<string>()
    for (const change of writes) {
      this.permit('write', { ...(b ? targetGate(b) : { scopeId }), objectId: name(change.id) })
      const key = digest([scopeId, change.id])
      check(!seen.has(key), 'DUPLICATE_WRITE')
      seen.add(key)
      const current = this.get<Versioned<unknown>>('state', key)?.version ?? 0
      check(count(change.expectedVersion, 0) === current, 'VERSION_CONFLICT')
      this.put('state', key, { version: count(current + 1), value: change.value })
    }
  }

  #matching(event: Pick<EventBody, 'scopeId' | 'type' | 'target' | 'source' | 'schemaMajor'>): Subscription[] {
    return this.all<Subscription>('subscription').filter(b => b.active && b.scopeId === event.scopeId
      && b.type === event.type && b.schemaMajor === event.schemaMajor
      && (b.role === 'observer' || (b.endpoint !== event.source && (!event.target || b.id === event.target)))
      && this.allowed('receive', { ...targetGate(b), source: event.source }))
  }

  #allocate(b: Subscription, bytes: number, direction: 1 | -1): boolean {
    const q = this.queue(b.queueId)
    const total = this.get<Usage>('meta', 'usage') ?? { pending: 0, bytes: 0 }
    if (direction > 0 && (
      q.pending >= b.maxPending || q.bytes + bytes > b.maxBytes ||
      total.pending >= (this.opts.maxPending ?? 10_000) ||
      total.bytes + bytes > (this.opts.maxBytes ?? 128 * 1024 * 1024)
    )) return false
    for (const entry of [q, total]) {
      entry.pending += direction
      entry.bytes += bytes * direction
      check(entry.pending >= 0 && entry.bytes >= 0, 'INVALID_ACCOUNTING')
    }
    this.put('queue', q.id, q)
    this.put('meta', 'usage', total)
    return true
  }

  protected release(delivery: Delivery) {
    if (!delivery.released) {
      this.#allocate(this.binding(delivery.subscriptionId), delivery.bytes, -1)
      delivery.released = true
    }
  }

  /** Must be included in the same Store transaction that accepts the corresponding work. */
  reserve(request: Reservation): string[] {
    return this.tx(() => {
      const { scopeId, source, id, type, target, schemaMajor = 1 } = request
      this.activeScope(scopeId)
      this.permit('publish', { scopeId, source: name(source), type: name(type), schemaMajor, target })
      name(id)
      count(request.maxPayloadBytes, 1, this.maxPayload)
      const prior = this.get<ReservationRecord>('reservation', id)
      if (prior) {
        check(!prior.cancelled && digest(request) === digest(prior.request), 'IDEMPOTENCY_CONFLICT')
        return prior.targets
      }
      const targets = this.#matching({ scopeId, source, type, target, schemaMajor: count(schemaMajor) })
        .filter(b => b.role === 'recipient')
      check(targets.length, 'NO_TARGETS')
      // IDs and a possible reply contract are not necessarily known yet.
      // JSON escaping can occupy six UTF-8 bytes per UTF-16 unit.
      const bytes = cost(eventBody({ ...request, id: 'x', data: null }), request.maxPayloadBytes) +
        512 * 6 + (target ? 512 * 6 + 16 : 0)
      const ids = targets.map(b => {
        check(this.#allocate(b, bytes, 1), 'QUEUE_FULL')
        return b.id
      })
      this.put<ReservationRecord>('reservation', id, { request, targets: ids, bytes })
      return ids
    })
  }

  #returnReservation(reserved: ReservationRecord) {
    for (const id of reserved.targets) this.#allocate(this.binding(id), reserved.bytes, -1)
    this.put('reservation', reserved.request.id, reserved)
  }

  cancelReservation(id: string, reason: string): void {
    this.tx(() => {
      const r = this.must<ReservationRecord>('reservation', id)
      this.permit('manage', { scopeId: r.request.scopeId, objectId: id })
      check(!r.usedBy && !r.cancelled, 'RESERVATION_SPENT')
      r.cancelled = true
      this.#returnReservation(r)
      this.audit(r.request.scopeId, id, reason)
    })
  }

  #redeem(id: string, body: EventBody, key: string, size: number): Subscription[] {
    const r = this.must<ReservationRecord>('reservation', id, 'RESERVATION_NOT_FOUND')
    const req = r.request
    check(!r.cancelled && !r.usedBy, 'RESERVATION_SPENT')
    check(req.scopeId === body.scopeId && req.source === body.source && req.type === body.type &&
      (req.schemaMajor ?? 1) === body.schemaMajor && req.target === body.target &&
      size <= req.maxPayloadBytes && cost(body, size) <= r.bytes, 'RESERVATION_MISMATCH')
    const members = this.#matching(body).filter(b => b.role === 'observer' || r.targets.includes(b.id))
    check(members.filter(b => b.role === 'recipient').length === r.targets.length, 'RESERVATION_REVOKED')
    r.usedBy = key
    this.#returnReservation(r)
    return members
  }

  #throttle(scopeId: string) {
    const minute = Math.floor(this.now() / 60_000)
    const last = this.get<{ minute: number; count: number }>('rate', scopeId)
    const used = last?.minute === minute ? last.count : 0
    check(used < (this.opts.maxPerMinute ?? 100_000), 'RATE_LIMIT')
    this.put('rate', scopeId, { minute, count: used + 1 })
  }

  publish(input: EventInput, options: PublishOptions = {}): Publication {
    try {
      return this.tx(() => this.route(input, options))
    } catch (error) {
      // A mandatory terminal publication must remain distinguishable from business success.
      if (options.reservationId && error instanceof EventBusError &&
          ['RESERVATION_REVOKED', 'RESERVATION_MISMATCH', 'QUEUE_FULL'].includes(error.code)) {
        this.hold(input, options.reservationId, error.code)
      }
      throw error
    }
  }

  protected hold(input: EventInput, reservationId: string, reason: string) {
    this.tx(() => {
      const key = this.eventKey(input.source, input.id)
      const req = this.must<ReservationRecord>('reservation', reservationId).request
      // Preserve only a candidate from the authorized producer. Unrelated
      // payloads must not become readable through a guessed reservation id.
      if (req.scopeId !== input.scopeId || req.source !== input.source || req.type !== input.type) return
      if (reason === 'RESERVATION_MISMATCH') {
        this.audit(input.scopeId, key, reason)
        return
      }
      if (!this.get('blocked', key)) {
        this.put<BlockedPublication>('blocked', key, {
          key, reservationId, event: eventBody(input), reason, at: this.now(),
        })
        this.audit(input.scopeId, key, reason)
      }
    })
  }

  blockedPublication(key: string): BlockedPublication | undefined {
    this.assertLive()
    const held = this.get<BlockedPublication>('blocked', key)
    if (held) {
      const { scopeId, source, type } = held.event
      this.permit('manage', { scopeId, source, type, objectId: held.reservationId })
      this.permit('inspect', { scopeId, source, type, objectId: key })
    }
    return held
  }

  protected route(input: EventInput, options: PublishOptions, ancestry?: Cause): Publication {
    const body = eventBody(input)
    const { source, scopeId, id, type, target } = body
    this.permit('publish', { scopeId, source, type, target, schemaMajor: body.schemaMajor })
    const size = Buffer.byteLength(canonical(body.data))
    check(size <= this.maxPayload, 'PAYLOAD_TOO_LARGE')
    const key = this.eventKey(source, id)
    const cause: Cause = ancestry ?? { root: key, hops: 0, segment: 0, totalHops: 0 }
    const requireTarget = Boolean(target || options.requireTarget || options.reservationId)
    const writes = options.writes ?? []
    const requestDigest = digest([body, cause, requireTarget, options.reservationId ?? null, writes])
    const previous = this.get<EventRow>('event', key)
    if (previous) {
      check(requestDigest === previous.requestDigest, 'IDEMPOTENCY_CONFLICT')
      return previous.publication
    }
    const scope = this.scope(scopeId)
    check(scope.state === 'active' || scope.state === 'paused', 'SCOPE_NOT_ACTIVE')
    if (this.opts.validateEvent) {
      check(this.opts.validateEvent(structuredClone(body)) === true, 'EVENT_CONTRACT_MISMATCH')
    }
    const held = this.get<BlockedPublication>('blocked', key)
    check(!held || (held.reservationId === options.reservationId && digest(held.event) === digest(body)),
      'IDEMPOTENCY_CONFLICT')
    check(cause.hops <= this.maxHops, 'HOP_LIMIT')
    if (!options.reservationId) this.#throttle(scopeId)
    const targets = options.reservationId
      ? this.#redeem(options.reservationId, body, key, size)
      : this.#matching(body)
    const recipients = targets.filter(b => b.role === 'recipient')
    check(!requireTarget || recipients.length, 'NO_TARGETS')
    this.write(scopeId, writes)
    const pub: Publication = { key, status: 'ACCEPTED', commitSeq: this.nextSeq(), cause, targets: [], omitted: [] }
    const bytes = cost(body, size)
    const groups = new Map<string, number>()
    // Allocate required groups before giving any remaining capacity to observers.
    for (const b of [...recipients, ...targets.filter(item => item.role === 'observer')]) {
      if (!this.#allocate(b, bytes, 1)) {
        check(b.role === 'observer', 'QUEUE_FULL')
        pub.omitted.push({ subscriptionId: b.id, reason: 'QUEUE_FULL' })
        this.audit(scopeId, b.id, 'OPTIONAL_QUEUE_FULL')
        continue
      }
      let queueSeq = groups.get(b.queueId)
      if (!queueSeq) {
        const q = this.queue(b.queueId)
        queueSeq = count(++q.seq)
        groups.set(q.id, q.seq)
        this.put('queue', q.id, q)
      }
      const deliveryId = digest([key, b.id])
      const d: Delivery = {
        id: deliveryId, subscriptionId: b.id, eventKey: key, queueId: b.queueId, queueSeq, bytes,
        attempt: 0, failures: 0, nextAt: this.now(), state: 'PENDING', sort: b.sort, released: false,
      }
      this.saveDelivery(d)
      pub.targets.push(b.id)
    }
    if (!pub.targets.length) pub.status = pub.omitted.length ? 'NOT_ACCEPTED' : 'NO_TARGETS'
    this.put<EventRow>('event', key, { body, digest: digest(body), requestDigest, publication: pub })
    if (held) this.remove('blocked', key)
    return pub
  }

  protected saveDelivery(d: Delivery): void {
    this.put('delivery', d.id, d)
    if (['ACKED', 'REVOKED', 'WAIVED'].includes(d.state)) this.remove('active', activeKey(d))
    else this.put('active', activeKey(d), d)
  }

  protected delivery(id: string): Delivery {
    return this.must<Delivery>('delivery', id, 'DELIVERY_NOT_FOUND')
  }

  deliveries(eventKey: string): Delivery[] {
    const pub = this.publication(eventKey)
    return pub.targets.map(id => this.delivery(digest([eventKey, id])))
  }
}

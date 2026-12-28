import type {
  Advance, Answer, ChangeSet, Consumption, DrainResult, Envelope, Handler, InboxReceipt,
  Publication, Reply, SegmentPlan, Subscription,
} from './types.ts'
import { Dispatcher } from './dispatch.ts'
import { canonical, check, count, digest, EventBusError, name, targetGate } from './internal.ts'

export type * from './types.ts'
export type { Scope, ScopeState, EventPartition } from './registry.ts'
export { validateEventSnapshot } from './snapshot.ts'
export { EventBusError }

interface Plan extends SegmentPlan { segment: number; maxSegments: number }
interface ProgressProof {
  root: string
  eventKey: string
  segment: number
  planRev: number
  from: string
  subscriptionId: string
  used: boolean
}
interface SavedCommit { digest: string; result: Consumption }

/**
 * One instance per authoritative writer. The host owns this object.
 * A handler receives only its own event snapshot and proposes a bounded change set.
 */
export class EventBus extends Dispatcher {
  readonly #inFlight = new Set<string>()

  registerPlan(input: SegmentPlan): void {
    this.tx(() => {
      const { scopeId, root, steps, planRev } = input
      this.activeScope(scopeId)
      this.permit('plan', { scopeId, objectId: name(root) })
      count(planRev)
      count(steps.length, 1, 1024)
      for (const step of steps) {
        const b = this.binding(step.confirmer)
        check(b.active && b.scopeId === scopeId && b.role === 'recipient' && b.type === name(step.from),
          'INVALID_CONFIRMER')
        name(step.to)
      }
      const old = this.get<Plan>('plan', root)
      if (old) {
        check(old.scopeId === scopeId && planRev > old.planRev && steps.length <= old.maxSegments &&
          steps.length >= old.segment && digest(steps.slice(0, old.segment)) === digest(old.steps.slice(0, old.segment)),
          'PLAN_CONFLICT')
      } else {
        check(!this.get('event', root), 'PLAN_ALREADY_STARTED')
      }
      this.put<Plan>('plan', root, {
        root, scopeId, planRev, steps, segment: old?.segment ?? 0, maxSegments: old?.maxSegments ?? steps.length,
      })
    })
  }

  #confirm(item: Envelope, b: Subscription) {
    const { root, segment } = item.cause
    const plan = this.must<Plan>('plan', root, 'PLAN_NOT_FOUND')
    const current = plan.steps[segment]
    this.permit('confirm', targetGate(b))
    check(plan.scopeId === b.scopeId && plan.segment === segment && current?.from === b.type &&
      current.confirmer === b.id, 'INVALID_CONFIRMER')
    this.put<ProgressProof>('progress', item.receipt.id, {
      root, eventKey: item.receipt.eventKey, segment, planRev: plan.planRev,
      from: b.type, subscriptionId: b.id, used: false,
    })
  }

  #advance(item: Envelope, b: Subscription, advance: Advance) {
    const { root, segment, planRev, from, to, receiptId } = advance
    this.permit('advance', targetGate(b))
    const plan = this.must<Plan>('plan', root, 'PLAN_NOT_FOUND')
    const proof = this.must<ProgressProof>('progress', name(receiptId), 'PROGRESS_NOT_FOUND')
    const current = plan.steps[segment]
    check(item.receipt.id !== receiptId && b.role === 'recipient' && item.cause.root === root &&
      item.cause.segment === segment && plan.segment === segment && segment < plan.maxSegments &&
      plan.planRev === planRev && plan.scopeId === b.scopeId && current?.from === from &&
      current.to === to && b.type === from && !proof.used && proof.from === from && proof.root === root &&
      proof.eventKey === item.receipt.eventKey && proof.segment === segment &&
      proof.planRev === planRev && proof.subscriptionId === current.confirmer &&
      this.get<SavedCommit>('consumed', receiptId)?.result.receiptId === receiptId, 'INVALID_ADVANCE')
    proof.used = true
    plan.segment++
    this.put('progress', receiptId, proof)
    this.put('plan', root, plan)
  }

  #outbox(item: Envelope, b: Subscription, changes: ChangeSet, blocked: { persist?: () => void }): Publication[] {
    const { outbox = [], advance } = changes
    check(outbox.length <= 256, 'CHANGE_LIMIT')
    if (advance) {
      const selected = outbox.filter(e => e.id === advance.eventId)
      check(selected.length === 1 && selected[0].type === advance.to, 'INVALID_SUCCESSOR')
      this.#advance(item, b, advance)
    }
    return outbox.map(child => {
      const next = advance?.eventId === child.id
      const { root, segment, hops, totalHops } = item.cause
      const event = { ...child, scopeId: b.scopeId, source: b.endpoint }
      const reservationId = child.reservationId
      try {
        return this.route(event, { requireTarget: next || child.requireTarget, reservationId }, {
          root, parent: item.receipt.eventKey, segment: next ? segment + 1 : segment,
          hops: next ? 0 : hops + 1, totalHops: totalHops + 1,
        })
      } catch (error) {
        if (reservationId && error instanceof EventBusError && error.code === 'RESERVATION_REVOKED') {
          blocked.persist = () => this.hold(event, reservationId, error.code)
        }
        throw error
      }
    })
  }

  #verify(item: Envelope): Envelope {
    const active = this.envelope(item.receipt.deliveryId)
    check(item.hostEpoch === this.hostEpoch && item.generation === active.generation &&
      item.scopeEpoch === active.scopeEpoch && item.grantRev === active.grantRev, 'STALE_CONSUMER')
    check(item.receipt.id === active.receipt.id && item.receipt.subscriptionId === active.receipt.subscriptionId &&
      item.receipt.eventKey === active.receipt.eventKey && item.receipt.digest === active.receipt.digest &&
      digest(item.event) === active.receipt.digest && digest(item.cause) === digest(active.cause), 'IDEMPOTENCY_CONFLICT')
    return active
  }

  #respond(item: Envelope, answer: Answer, seq: number): Reply {
    const { receipt, event } = item
    const b = this.binding(receipt.subscriptionId)
    this.permit('reply', { ...targetGate(b), source: event.source })
    check(b.role === 'recipient' && b.id === event.target && b.endpoint !== event.source &&
      event.scopeId === b.scopeId && !!event.replyType && event.replyType === answer.type, 'REPLY_MISMATCH')
    check(Buffer.byteLength(canonical(answer)) <= this.maxPayload, 'PAYLOAD_TOO_LARGE')
    const key = receipt.eventKey
    const earlier = this.get<Reply>('reply', key)
    if (earlier) {
      check(earlier.receiptId === receipt.id && digest(earlier.data) === digest(answer.data), 'IDEMPOTENCY_CONFLICT')
      return earlier
    }
    const result = {
      key, type: answer.type, data: answer.data, scopeId: b.scopeId, subscriptionId: b.id,
      receiptId: receipt.id, commitSeq: seq,
    }
    this.put('reply', key, result)
    return result
  }

  /** A reply may arrive before the caller registers a waiter, or after the business commit. */
  respond(item: Envelope, answer: Answer): Reply {
    return this.tx(() => {
      const verified = this.#verify(item)
      const prior = this.get<Reply>('reply', verified.receipt.eventKey)
      return this.#respond(verified, answer, prior?.commitSeq ?? this.nextSeq())
    })
  }

  reply(key: string): Reply | undefined {
    this.assertLive()
    const row = this.row(key)
    this.permit('inspect', { scopeId: row.body.scopeId, type: row.body.type, source: row.body.source })
    return this.get('reply', key)
  }

  /** Consume inside the same Store transaction as the caller's resume marker. */
  takeReply(key: string): Reply | undefined {
    return this.tx(() => {
      const answer = this.reply(key)
      if (!answer || this.get('resumed', key)) return
      this.permit('resume', {
        scopeId: answer.scopeId, source: this.row(key).body.source, type: answer.type,
        subscriptionId: answer.subscriptionId, objectId: key,
      })
      this.put('resumed', key, { receiptId: answer.receiptId, commitSeq: this.nextSeq() })
      return answer
    })
  }

  // A host policy may throw an ordinary Error. Attribute it to the proposal
  // being checked, without treating an unclassified storage error as a denial.
  #admitting = false
  protected override allowed(...args: Parameters<Dispatcher['allowed']>): boolean {
    try {
      return super.allowed(...args)
    } catch (error) {
      if (!this.#admitting || error instanceof EventBusError) throw error
      throw new EventBusError('COMMIT_FAILURE')
    }
  }

  #stage(item: Envelope, changes: ChangeSet, blocked: { persist?: () => void }): () => Consumption {
    const verified = this.#verify(item)
    const { receipt } = verified
    const b = this.binding(receipt.subscriptionId)
    check(Buffer.byteLength(canonical(changes)) <= this.maxPayload, 'CHANGE_LIMIT')
    const changeDigest = digest(changes)
    const saved = this.get<SavedCommit>('consumed', receipt.id)
    if (saved) {
      check(saved.digest === changeDigest, 'IDEMPOTENCY_CONFLICT')
      return () => saved.result
    }
    check(receipt.status === 'READY', 'NOT_READY')
    this.write(b.scopeId, changes.writes ?? [], b)
    if (changes.confirmProgress) this.#confirm(verified, b)
    return () => {
      const d = this.delivery(receipt.deliveryId)
      this.release(d)
      this.saveDelivery(d)
      const publications = this.#outbox(verified, b, changes, blocked)
      const commitSeq = this.nextSeq()
      const result: Consumption = { commitSeq, receiptId: receipt.id, publications }
      if (changes.checkpoint !== undefined) result.checkpoint = changes.checkpoint
      if (changes.reply) result.reply = this.#respond(verified, changes.reply, commitSeq)
      receipt.status = 'CONSUMED'
      this.saveInbox(receipt)
      this.put<SavedCommit>('consumed', receipt.id, { digest: changeDigest, result })
      return result
    }
  }

  /** Commit the business records, checkpoint, successors, reply and consume marker atomically. */
  commit(item: Envelope, changes: ChangeSet = {}): Consumption {
    const blocked: { persist?: () => void } = {}
    try {
      return this.tx(() => this.#stage(item, changes, blocked)())
    } catch (error) {
      blocked.persist?.()
      if (error instanceof EventBusError && ['HOP_LIMIT', 'RESERVATION_REVOKED'].includes(error.code)) {
        this.isolate(item, error.code)
      }
      throw error
    }
  }

  consumption(deliveryId: string): Consumption | undefined {
    const receipt = this.inboxReceipt(deliveryId)
    if (receipt?.status === 'CONSUMED') return this.get<SavedCommit>('consumed', receipt.id)?.result
    return undefined
  }

  // For a local host no RPC separates the claim and handover. No caller can
  // observe the inbox receipt until all writes in this bounded batch commit.
  #handover(ready: string[], count: number): string[] {
    return this.tx(() => {
      const ids: string[] = []
      while (ids.length < count) {
        const lease = this.claim({ ready })
        if (!lease) break
        const receipt = this.accept(lease)
        check(this.ack(lease, receipt.id), 'STALE_CLAIM')
        ids.push(lease.deliveryId)
      }
      return ids
    })
  }

  /**
   * Bounded pump for local host-owned inboxes. The handler computes outside the
   * transaction. Its return value never becomes a reply unless explicitly addressed.
   */
  async drain(handlers: Record<string, Handler>, options: {
    limit?: number
    concurrency?: number
    handlerTimeoutMs?: number
  } = {}): Promise<DrainResult> {
    this.assertLive()
    check(!this.store.inTransaction, 'OPEN_TRANSACTION')
    const limit = count(options.limit ?? 256)
    const concurrency = count(options.concurrency ?? 16, 1, 256)
    const timeout = count(options.handlerTimeoutMs ?? 15_000, 1, 2_147_483_647)
    const ready = Object.keys(handlers).filter(id => typeof handlers[id] === 'function')
    const result: DrainResult = { accepted: 0, consumed: 0, failed: [] }
    const visited = new Set<string>()
    const isolate = (item: Envelope, code: string) => {
      if (!['STALE_HOST', 'STALE_WRITER', 'STALE_GENERATION', 'STALE_CONSUMER', 'NOT_READY',
        'QUEUE_PAUSED', 'SCOPE_NOT_ACTIVE', 'REVOKED'].includes(code)) this.isolate(item, code)
    }
    type Pending = {
      item: Envelope
      changes: ChangeSet
      keys: string[]
      settle: (code: string | undefined) => void
    }
    const pending: Pending[] = []
    const flush = () => {
      while (pending.length) {
        const outcomes: (string | undefined)[] = []
        try {
          this.tx(() => {
            const locked = performance.now()
            const written = new Set<string>()
            for (const job of pending) {
              if (outcomes.length && (outcomes.length >= 8 || performance.now() - locked >= 8 ||
                  job.keys.some(key => written.has(key)))) break
              // Only validation failures are local. The savepoint rolls back even
              // partial business writes before recording the unsuccessful admission.
              let finish: () => Consumption
              try {
                this.#admitting = true
                finish = this.tx(() => this.#stage(job.item, job.changes, {}))
              } catch (error) {
                if (!(error instanceof EventBusError) ||
                    ['STALE_HOST', 'STALE_WRITER', 'STALE_GENERATION'].includes(error.code)) throw error
                isolate(job.item, error.code)
                outcomes.push(error.code)
                continue
              } finally {
                this.#admitting = false
              }
              // A failure writing the admitted group aborts the outer transaction.
              finish()
              for (const key of job.keys) written.add(key)
              outcomes.push(undefined)
            }
          })
          for (const [i, job] of pending.splice(0, outcomes.length).entries()) job.settle(outcomes[i])
        } catch (error) {
          // COMMIT may have succeeded before the response was lost. Do not
          // replay policy here. Recover by checking each original durable receipt.
          const code = error instanceof EventBusError ? error.code : 'COMMIT_FAILURE'
          for (const job of pending.splice(0)) job.settle(code)
        }
      }
    }
    const submit = (item: Envelope, proposed: ChangeSet) => {
      // Only plain writes and checkpoints qualify. Preserve the original validation
      // and writer-fence precedence for invalid, large or more complex proposals.
      let text: string | undefined
      try { text = canonical(proposed) } catch { /* checked by commit below */ }
      if (text && Buffer.byteLength(text) <= Math.min(this.maxPayload, 64 * 1024)) {
        const changes: ChangeSet = JSON.parse(text)
        const writes = changes.writes ?? []
        if (Object.getPrototypeOf(changes) === Object.prototype &&
            Object.keys(changes).every(k => k === 'writes' || k === 'checkpoint') &&
            changes.writes !== null && Array.isArray(writes) && writes.length <= 8 &&
            writes.every(w => w && typeof w.id === 'string')) {
          const keys = writes.map(w => JSON.stringify([item.event.scopeId, w.id]))
          return new Promise<string | undefined>(settle => {
            pending.push({ item, changes, keys, settle })
            if (pending.length === 1) queueMicrotask(flush)
          })
        }
      }
      flush()
      this.commit(item, proposed)
    }
    const run = async (id: string) => {
      let item: Envelope | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const controller = new AbortController()
      let evaluating = false
      try {
        item = this.read(id)
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new EventBusError('HANDLER_TIMEOUT'))
            controller.abort()
          }, timeout)
        })
        evaluating = true
        const changes = await Promise.race([
          handlers[item.receipt.subscriptionId](structuredClone(item), controller.signal), deadline,
        ])
        evaluating = false
        clearTimeout(timer)
        const submitted = submit(item, changes ?? {})
        if (submitted) {
          const code = await submitted
          if (code !== undefined) {
            result.failed.push({ deliveryId: id, code })
            return
          }
        }
        result.consumed++
      } catch (error) {
        const code = evaluating ? (controller.signal.aborted ? 'HANDLER_TIMEOUT' : 'HANDLER_FAILURE')
          : error instanceof EventBusError ? error.code : 'COMMIT_FAILURE'
        if (item) isolate(item, code)
        result.failed.push({ deliveryId: id, code })
      } finally {
        clearTimeout(timer)
        this.#inFlight.delete(id)
      }
    }
    while (visited.size < limit && ready.length) {
      const batch = Math.min(concurrency, limit - visited.size)
      const ids: string[] = []
      for (const receipt of this.all<InboxReceipt>('ready')) {
        const id = receipt.deliveryId
        if (!ready.includes(receipt.subscriptionId) || this.#inFlight.has(id) || visited.has(id)) continue
        const b = this.binding(receipt.subscriptionId)
        if (this.queue(b.queueId).paused || ['paused', 'closed'].includes(this.scope(b.scopeId).state)) continue
        ids.push(id)
        if (ids.length === batch) break
      }
      while (ids.length < batch) {
        const remaining = Math.min(8, batch - ids.length)
        const accepted = this.#handover(ready, remaining)
        result.accepted += accepted.length
        ids.push(...accepted)
        if (accepted.length < remaining) break
      }
      if (!ids.length) break
      // Reserve siblings before invoking a handler that could re-enter this pump.
      for (const id of ids) {
        this.#inFlight.add(id)
        visited.add(id)
      }
      await Promise.all(ids.map(run))
    }
    return result
  }
}

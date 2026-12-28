import type { Store } from '../store/index.ts'
import type { Consumption, Delivery, InboxReceipt, Reply, Subscription } from './types.ts'
import { activeKey, check, digest, type EventRow, type Queue } from './internal.ts'
import { eventNamespace, type EventPartition } from './registry.ts'
import type { ReservationRecord } from './router.ts'

type SnapshotReader = Pick<Store, 'get' | 'entries' | 'list'>

/** Check the staged view before DomainStore.publish moves the visible generation.
 * The caller separately verifies the snapshot manifest, digest and control position.
 */
export function validateEventSnapshot(reader: SnapshotReader, partition: EventPartition): true {
  const ns = eventNamespace(partition)
  const table = <T>(name: string) => new Map(reader.entries<T>(ns + name))
  check(reader.get<number>(ns + 'meta', 'epoch'), 'MISSING_EVENT_PARTITION')
  const events = table<EventRow>('event')
  const queues = table<Queue>('queue')
  const subs = table<Subscription>('subscription')
  const deliveries = table<Delivery>('delivery')
  const active = table<Delivery>('active')
  const inboxes = table<InboxReceipt>('inbox')
  const ready = table<InboxReceipt>('ready')
  const consumed = table<{ result: Consumption }>('consumed')
  const replies = table<Reply>('reply')
  const usage = new Map<string, { pending: number; bytes: number }>()
  function charge(queueId: string, bytes: number) {
    const value = usage.get(queueId) ?? { pending: 0, bytes: 0 }
    check(queues.has(queueId) && Number.isSafeInteger(bytes) && bytes > 0, 'INVALID_ACCOUNTING')
    value.pending++
    value.bytes += bytes
    usage.set(queueId, value)
  }

  for (const [id, sub] of subs) {
    const q = queues.get(sub.queueId)
    check(sub.id === id && q && q.scopeId === sub.scopeId && reader.get(ns + 'scope', sub.scopeId),
      'INVALID_SUBSCRIPTION')
  }
  for (const [key, row] of events) {
    const { publication, body } = row
    check(publication.key === key && key === digest([partition.spaceId, body.source, body.id]) &&
      row.digest === digest(body), 'CORRUPT_PAYLOAD')
    const targets = new Set(publication.targets)
    check(publication.targets.length === targets.size, 'DUPLICATE_TARGET')
    for (const target of targets) {
      const delivery = deliveries.get(digest([key, target]))
      check(delivery?.eventKey === key && delivery.subscriptionId === target, 'MISSING_DELIVERY')
    }
  }
  for (const [id, row] of deliveries) {
    const event = events.get(row.eventKey)
    const sub = subs.get(row.subscriptionId)
    check(event && event.publication.targets.includes(row.subscriptionId) && row.id === id &&
      id === digest([row.eventKey, row.subscriptionId]) && sub && sub.queueId === row.queueId &&
      sub.scopeId === event.body.scopeId && sub.type === event.body.type &&
      sub.schemaMajor === event.body.schemaMajor, 'INVALID_DELIVERY')
    if (!row.released) charge(row.queueId, row.bytes)
    const terminal = ['ACKED', 'WAIVED', 'REVOKED'].includes(row.state)
    const position = activeKey(row)
    check(terminal ? !active.has(position) : active.has(position) && digest(active.get(position)) === digest(row),
      'INVALID_DELIVERY_INDEX')
    active.delete(position)
    const receipt = inboxes.get(id)
    if (row.state === 'ACKED') check(receipt && row.receiptId === receipt.id, 'MISSING_RECEIPT')
    if (!receipt) {
      check(!row.receiptId && row.released === terminal, 'INCONSISTENT_RECEIPT')
      continue
    }
    check((row.state === 'ACKED' || row.state === 'LEASED') && receipt.deliveryId === id &&
      receipt.subscriptionId === row.subscriptionId && receipt.eventKey === row.eventKey &&
      receipt.digest === event.digest, 'MISMATCHED_RECEIPT')
    if (receipt.status === 'READY') {
      check(ready.has(id) && digest(ready.get(id)) === digest(receipt), 'MISSING_READY_ITEM')
      ready.delete(id)
    }
    check(row.released === ['CONSUMED', 'REVOKED'].includes(receipt.status), 'INCONSISTENT_RECEIPT')
    if (receipt.status === 'CONSUMED') {
      const marker = consumed.get(receipt.id)
      check(marker?.result.receiptId === receipt.id, 'MISSING_CONSUMPTION')
      for (const next of marker.result.publications) {
        const successor = events.get(next.key)
        check(successor && digest(successor.publication) === digest(next) &&
          successor.publication.cause.parent === row.eventKey, 'MISSING_SUCCESSOR')
      }
      if (marker.result.reply) {
        const reply = replies.get(row.eventKey)
        check(reply, 'MISSING_REPLY')
        check(reply.receiptId === receipt.id && reply.key === row.eventKey &&
          reply.subscriptionId === row.subscriptionId && event.body.target === reply.subscriptionId &&
          event.body.replyType === reply.type && event.body.scopeId === reply.scopeId &&
          digest(reply) === digest(marker.result.reply), 'MISMATCHED_REPLY')
        replies.delete(row.eventKey)
      }
      consumed.delete(receipt.id)
    }
    inboxes.delete(id)
  }
  check(!active.size && !inboxes.size && !ready.size && !consumed.size, 'UNLINKED_EVIDENCE')
  check(!replies.size, 'MISMATCHED_REPLY')
  for (const reservation of reader.list<ReservationRecord>(ns + 'reservation')) {
    if (reservation.usedBy || reservation.cancelled) continue
    for (const id of reservation.targets) {
      const sub = subs.get(id)
      check(sub, 'INVALID_RESERVATION')
      charge(sub.queueId, reservation.bytes)
    }
  }
  let pending = 0
  let bytes = 0
  for (const [id, q] of queues) {
    const group = usage.get(id)
    check(q.id === id && q.pending === (group?.pending ?? 0) && q.bytes === (group?.bytes ?? 0),
      'INVALID_ACCOUNTING')
    pending += q.pending
    bytes += q.bytes
  }
  const total = reader.get<{ pending: number; bytes: number }>(ns + 'meta', 'usage')
  check((total?.pending ?? 0) === pending && (total?.bytes ?? 0) === bytes, 'INVALID_ACCOUNTING')
  return true
}

/** Host-only protocol. An endpoint is a stable logical identity, not a process id. */
export interface EventInput {
  scopeId: string
  type: string
  schemaMajor?: number
  source: string
  id: string
  data: unknown
  /** Address one subscription and, separately, any matching observers. */
  target?: string
  replyType?: string
}
export type EventBody = EventInput & { schemaMajor: number; specversion: '1.0' }
export type Action =
  | 'open' | 'manage' | 'subscribe' | 'publish' | 'receive' | 'consume' | 'reply'
  | 'inspect' | 'resume' | 'write' | 'confirm' | 'plan' | 'advance'
export interface Gate {
  action: Action
  scopeId: string
  spaceId: string
  type?: string
  source?: string
  subscriptionId?: string
  endpoint?: string
  objectId?: string
  grantRev?: number
  templateRev?: number
  schemaMajor?: number
  role?: Binding['role']
  target?: string
}
export interface BusOptions {
  spaceId: string
  writerDomainId?: string
  dataGen?: number
  /** Validate the host's current writer fence within each short commit. */
  canWrite?: () => boolean
  /** Trusted synchronous policy. Missing permission is a denial. */
  authorize: (request: Gate) => boolean
  /** Host-side event contract validation, for example a precompiled schema. */
  validateEvent?: (event: EventBody) => boolean
  now?: () => number
  random?: () => number
  maxPending?: number
  maxBytes?: number
  maxPayloadBytes?: number
  maxHops?: number
  maxPerMinute?: number
}
export interface Binding {
  id: string
  endpoint: string
  scopeId: string
  type: string
  schemaMajor?: number
  role?: 'recipient' | 'observer'
  group?: string
  manual?: boolean
  sort?: number
  grantRev?: number
  mode?: 'sequential' | 'parallel'
  failurePolicy?: 'block' | 'retry' | 'skip'
  parallelism?: number
  maxPending?: number
  maxBytes?: number
  maxRetries?: number
  ackMs?: number
  leaseMs?: number
}
export type Subscription = Required<Binding> & {
  queueId: string
  active: boolean
  startSeq: number
  generation: number
}
export interface BusinessWrite {
  id: string
  /** Creation expects zero. Every change increments the current version. */
  expectedVersion: number
  value: unknown
}
export interface PublishOptions {
  requireTarget?: boolean
  reservationId?: string
  writes?: BusinessWrite[]
}
export interface Reservation {
  id: string
  scopeId: string
  source: string
  type: string
  schemaMajor?: number
  target?: string
  maxPayloadBytes: number
}
export interface Cause {
  root: string
  parent?: string
  hops: number
  segment: number
  totalHops: number
}
export interface Publication {
  key: string
  status: 'ACCEPTED' | 'NO_TARGETS' | 'NOT_ACCEPTED'
  targets: string[]
  omitted: { subscriptionId: string; reason: string }[]
  cause: Cause
  commitSeq: number
}
export interface BlockedPublication {
  key: string
  reservationId: string
  event: EventBody
  reason: string
  at: number
}
export type DeliveryState =
  | 'PENDING' | 'LEASED' | 'ACKED' | 'REVOKED' | 'BLOCKED' | 'DEFERRED'
  | 'RETRY_WAIT' | 'PARKED' | 'WAIVED' | 'CHECKING'
export interface Delivery {
  id: string
  eventKey: string
  queueId: string
  queueSeq: number
  subscriptionId: string
  sort: number
  state: DeliveryState
  attempt: number
  failures: number
  nextAt: number
  bytes: number
  released: boolean
  lease?: Omit<Claim, 'token'> & { tokenDigest: string }
  reason?: string
  receiptId?: string
  revokedAt?: number
}
export interface Claim {
  deliveryId: string
  subscriptionId: string
  token: string
  hostEpoch: number
  scopeEpoch: number
  generation: number
  grantRev: number
  attempt: number
  ackBy: number
  leaseUntil: number
}
export interface InboxReceipt {
  id: string
  deliveryId: string
  subscriptionId: string
  eventKey: string
  digest: string
  acceptedAt: number
  status: 'READY' | 'ISOLATED' | 'CONSUMED' | 'REVOKED'
  reason?: string
}
export interface Envelope {
  receipt: InboxReceipt
  event: EventBody
  cause: Cause
  hostEpoch: number
  scopeEpoch: number
  generation: number
  grantRev: number
}
export interface Answer {
  type: string
  data: unknown
}
export interface Reply extends Answer {
  key: string
  subscriptionId: string
  scopeId: string
  receiptId: string
  commitSeq: number
}
export interface SegmentPlan {
  root: string
  scopeId: string
  planRev: number
  steps: { from: string; to: string; confirmer: string }[]
}
export interface Advance {
  root: string
  segment: number
  planRev: number
  from: string
  to: string
  receiptId: string
  /** Exactly one successor inherits the new segment. */
  eventId: string
}
export interface ChangeSet {
  writes?: BusinessWrite[]
  outbox?: (Omit<EventInput, 'source' | 'scopeId'> & { requireTarget?: boolean; reservationId?: string })[]
  checkpoint?: unknown
  reply?: Answer
  confirmProgress?: boolean
  advance?: Advance
}
export interface Consumption {
  commitSeq: number
  receiptId: string
  publications: Publication[]
  checkpoint?: unknown
  reply?: Reply
}
export type Handler = (item: Envelope, signal: AbortSignal) => void | ChangeSet | Promise<void | ChangeSet>
export interface DrainResult {
  accepted: number
  consumed: number
  failed: { deliveryId: string; code: string }[]
}
export interface OpenBound {
  scopeId: string
  parent: string
  templateRev: number
  bindings: Omit<Binding, 'scopeId'>[]
  creationEvent: Omit<EventInput, 'scopeId'>
}

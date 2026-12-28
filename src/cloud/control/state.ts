import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { findAccount, isDeviceActive, isVerifiedIdentity, type Session } from '../auth/index.ts'
import { chatMembership, getConversation } from '../chat/rooms.ts'
import { getAgent } from '../chat/contacts.ts'

export type Input = Record<string, unknown>
export interface Subject {
  accountId: string
  deviceId: string
  identityVersion: number
  membershipId: string
}

export interface RecoveryHead {
  batchId: string
  hash: string
  position: number
  commitSeq: number
  fence: number
  kind: 'delta' | 'snapshot'
  committedAt: number
  controlRevision: number
}
export interface Pause {
  id: string
  by: Subject
  requestedAt: number
  acceptedAt?: number
  waitingFor: Subject[]
}

export interface Domain {
  ownerId: string
  kind: 'agent' | 'project'
  id: string
  parentId?: string
  revision: number
  fence: number
  holder?: Subject
  lastHolder?: Subject
  expiresAt: number
  backup?: Subject
  transfer?: { id: string, to: Subject, fromFence: number, requestedAt: number }
  recoveryPending: boolean
  pauseRequests: Pause[]
  head: RecoveryHead | null
  deletionSeq: number
  /** Advanced only by an atomic temporary-copy removal and snapshot. */
  reconciledDeletionSeq?: number
}
export interface Context {
  store: Store
  domain: Domain
  key: string
  self: Subject
  input: Input
  now: number
  notice: Set<string>
  subjects: Map<string, Subject | undefined>
}

export function reject(code = 'INVALID_INPUT'): never {
  throw new Error('CONTROL_' + code)
}
export function id(value: unknown): string {
  if (typeof value !== 'string' || value.length > 160 || !value || value.trim() !== value ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) reject()
  return value
}
export function seq(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) reject()
  return value
}
export function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) reject()
  return value
}
export function record(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject()
  return value as Input
}
export function key(...ids: (string | number)[]): string {
  return JSON.stringify(ids)
}
export function sum(input: unknown) {
  // Sorting ordinary JSON keys makes re-encoded requests replayable.
  const json = JSON.stringify(input, (_k, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
  })
  return createHash('sha256').update(json).digest('hex')
}
export function bucket(ctx: Pick<Context, 'key'>, table: string) {
  return key('cloud.control', table, ctx.key)
}
export const domains = 'cloud.control.domains'

function subjectFor(store: Store, domain: Domain, accountId: string, deviceId: string, now: number): Subject | undefined {
  if (accountId !== domain.ownerId && domain.kind !== 'project') return
  const membershipId = domain.kind === 'project'
    ? chatMembership(store, domain.id, accountId, now)?.membershipId : domain.id
  if (!membershipId || !isDeviceActive(store, accountId, deviceId)) return
  const who = findAccount(store, { accountId })
  if (!who || (domain.ownerId !== accountId && (!isVerifiedIdentity(store, domain.ownerId, accountId) ||
    !isVerifiedIdentity(store, accountId, domain.ownerId)))) return
  return { accountId, deviceId, membershipId, identityVersion: who.identityVersion }
}

/** This memo lives only for the current serializable transaction. Never
 * reuse it across a call boundary or after a delegation or device change. */
function resolve(ctx: Context, accountId: string, deviceId: string) {
  const k = key(accountId, deviceId)
  if (!ctx.subjects.has(k)) {
    ctx.subjects.set(k, subjectFor(ctx.store, ctx.domain, accountId, deviceId, ctx.now))
  }
  return ctx.subjects.get(k)
}

export function subject(ctx: Context, accountId: string, deviceId: string): Subject {
  return resolve(ctx, accountId, deviceId) ?? reject('FORBIDDEN')
}
export function same(a: Subject | undefined, b: Subject | undefined) {
  return !!a && !!b && a.accountId === b.accountId && a.deviceId === b.deviceId &&
    a.identityVersion === b.identityVersion && a.membershipId === b.membershipId
}
export function active(ctx: Context, who?: Subject) {
  return !!who && same(who, resolve(ctx, who.accountId, who.deviceId))
}
export function context(store: Store, input: Input, session: Session, now: number): Context {
  if (!session.trusted || (input.agentId === undefined) === (input.projectId === undefined)) reject('FORBIDDEN')
  const kind = input.projectId === undefined ? 'agent' : 'project'
  const resource = id(kind === 'agent' ? input.agentId : input.projectId)
  const group = kind === 'project' ? getConversation(store, resource, now) : undefined
  const ownerId = kind === 'agent' ? getAgent(store, resource)?.ownerId
    : group && (group.kind === 'project' || group.kind === 'task') ? group.ownerId : undefined
  if (!ownerId) reject('FORBIDDEN')
  const domainKey = key(kind, resource)
  const domain: Domain = store.get<Domain>(domains, domainKey) ?? {
    ownerId, kind, id: resource, parentId: group?.parentId,
    revision: 0, fence: 0, expiresAt: 0, pauseRequests: [],
    recoveryPending: false, head: null, deletionSeq: 0,
  }
  if (domain.ownerId !== ownerId || domain.parentId !== group?.parentId) reject('FORBIDDEN')
  const self = subjectFor(store, domain, session.accountId, session.deviceId, now)
  if (!self || self.identityVersion !== session.identityVersion) reject('FORBIDDEN')
  return { store, domain, key: domainKey, self, input, now, notice: new Set(),
    subjects: new Map([[key(self.accountId, self.deviceId), self]]) }
}

export function isOwner(ctx: Context) {
  return ctx.self.accountId === ctx.domain.ownerId
}
export function owner(ctx: Context) {
  if (!isOwner(ctx)) reject('FORBIDDEN')
}
export function revision(ctx: Context) {
  if (seq(ctx.input.expectedRevision) !== ctx.domain.revision) reject('REVISION_STALE')
}
export function changed(ctx: Context) {
  ctx.store.set(domains, ctx.key, ctx.domain)
  ctx.notice.add(ctx.domain.ownerId)
}
export function leaseValid(ctx: Context) {
  return ctx.domain.expiresAt > ctx.now && active(ctx, ctx.domain.holder)
}
export function writer(ctx: Context, draining = false) {
  if (!same(ctx.domain.holder, ctx.self) || !leaseValid(ctx) ||
    ctx.domain.fence !== seq(ctx.input.fence)) reject('LEASE_STALE')
  if (!draining && (ctx.domain.transfer || ctx.domain.recoveryPending)) reject('RECOVERY_REQUIRED')
}
export function parentState(ctx: Context) {
  const { parentId } = ctx.domain
  if (!parentId) return
  const parent = getConversation(ctx.store, parentId, ctx.now)
  if (!parent || parent.ownerId !== ctx.domain.ownerId || parent.kind !== 'project') reject('FORBIDDEN')
  return ctx.store.get<Domain>(domains, key('project', parentId))
}
export function deletionPending(d: Domain) {
  return !Number.isSafeInteger(d.deletionSeq) || d.deletionSeq < 0 ||
    (d.reconciledDeletionSeq ?? 0) !== d.deletionSeq ||
    !!d.deletionSeq && (d.kind !== 'project' || !!d.parentId || !d.head)
}
export function frozen(d: Domain) {
  return !!d.pauseRequests.length || d.recoveryPending || !!d.transfer || deletionPending(d)
}
// A writer checks its own handoff and recovery state separately. Restrictions
// on the parent also apply when the caller holds only a task-group lease.
export function blocked(ctx: Context) {
  const parent = parentState(ctx)
  return deletionPending(ctx.domain) || !!ctx.domain.pauseRequests.length || !!parent && frozen(parent)
}
export function status(ctx: Context) {
  const d = ctx.domain
  // A project membership gives access to the work state, never to another
  // person's device list, recovery stream or handover records.
  const summary = {
    revision: d.revision, fence: d.fence, paused: d.pauseRequests.some(p => p.acceptedAt !== undefined),
    restricted: blocked(ctx), recoveryPending: d.recoveryPending,
    active: leaseValid(ctx), pendingPauseCount: d.pauseRequests.filter(p => p.acceptedAt === undefined).length,
  }
  if (!isOwner(ctx)) return {
    ...summary, pauseRequests: d.pauseRequests.filter(p => same(p.by, ctx.self) ||
      p.waitingFor.some(peer => same(peer, ctx.self)))
      .map(({ id, requestedAt, acceptedAt, waitingFor }) => ({
        id, requestedAt, acceptedAt, needsAck: waitingFor.some(peer => same(peer, ctx.self)),
      })),
  }
  return {
    ...summary, deviceId: d.holder?.deviceId ?? null, expiresAt: d.expiresAt, head: d.head,
    backupDeviceId: d.backup?.deviceId ?? null, transfer: d.transfer ?? null,
    pauseRequests: d.pauseRequests, deletionSeq: d.deletionSeq,
    ...(d.reconciledDeletionSeq !== undefined && { reconciledDeletionSeq: d.reconciledDeletionSeq }),
    parentRevision: parentState(ctx)?.revision ?? 0,
  }
}

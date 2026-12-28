import { getConversation } from '../chat/rooms.ts'
import { active, blocked, bucket, id, isOwner, owner, reject, revision, same, seq, subject, type Context, type Subject } from './state.ts'

const rights = ['read', 'write', 'dispatch', 'send', 'submit', 'spend', 'pause'] as const
export type Right = typeof rights[number]
export interface Grant {
  grantId: string
  parentId?: string
  rev: number
  by: Subject
  to: Subject
  objectId: string
  purpose: string
  rights: Right[]
  delegate: boolean
  expiresAt: number
  revokedAt?: number
}
export function right(value: unknown): Right {
  return rights.find(r => r === value) ?? reject()
}
export function future(ctx: Context, value: unknown) {
  const timestamp = seq(value)
  if (timestamp <= ctx.now) reject('EXPIRED')
  return timestamp
}
function get(ctx: Context, grantId: string) {
  return ctx.store.get<Grant>(bucket(ctx, 'grants'), grantId) ?? reject('FORBIDDEN')
}

/** Validate the whole chain against the live account, device and membership.
 * Grants are immutable except for revocation. Removed IDs are never recycled. */
export function verifyGrant(ctx: Context, grantId: string, who: Subject, action: Right,
  objectId: string, purpose: string) {
  const chain: { grantId: string, rev: number }[] = []
  let current = get(ctx, grantId)
  for (;;) {
    if (!same(current.to, who) || !active(ctx, current.to) || !active(ctx, current.by) ||
      current.revokedAt !== undefined || current.expiresAt <= ctx.now ||
      current.objectId !== objectId || current.purpose !== purpose || !current.rights.includes(action) ||
      (chain.length && !current.delegate) || chain.length >= 16) reject('GRANT_REVOKED')
    chain.push({ grantId: current.grantId, rev: current.rev })
    if (!current.parentId) {
      if (current.by.accountId !== ctx.domain.ownerId) reject('FORBIDDEN')
      return chain
    }
    who = current.by
    current = get(ctx, current.parentId)
  }
}

export function issue(ctx: Context) {
  const { input, self } = ctx
  if (ctx.domain.transfer || ctx.domain.recoveryPending) reject('RECOVERY_REQUIRED')
  revision(ctx)
  const grantId = id(input.grantId ?? input.requestId)
  const objectId = id(input.objectId)
  const purpose = id(input.purpose)
  const to = subject(ctx, id(input.accountId ?? self.accountId), id(input.deviceId))
  // A signed request might arrive for the first time after someone left
  // and rejoined the room. Do not bind that request to the new membership.
  if (to.accountId !== self.accountId || !isOwner(ctx)) {
    const group = getConversation(ctx.store, ctx.domain.id, ctx.now)
    if (!group || group.revision !== input.audienceRevision ||
      input.targetIdentityVersion !== to.identityVersion) reject('AUDIENCE_STALE')
  }
  const expiresAt = future(ctx, input.expiresAt)
  if (!Array.isArray(input.rights) || !input.rights.length || input.rights.length > rights.length) reject()
  const allowed = Array.from(new Set(input.rights.map(right)))
  const parentId = input.parentId === undefined ? undefined : id(input.parentId)
  if (!parentId) owner(ctx)
  else {
    const parent = get(ctx, parentId)
    if (!parent.delegate || parent.expiresAt < expiresAt) reject('FORBIDDEN')
    for (const action of allowed) {
      if (verifyGrant(ctx, parentId, self, action, objectId, purpose).length >= 16) reject('DELEGATION_LIMIT')
    }
  }
  if (ctx.store.get(bucket(ctx, 'grants'), grantId)) reject('GRANT_CONFLICT')
  const grant: Grant = {
    grantId, parentId, rev: 1, by: self, to, objectId, purpose, rights: allowed,
    delegate: input.delegate === true, expiresAt,
  }
  ctx.store.set(bucket(ctx, 'grants'), grantId, grant)
  ctx.notice.add(to.accountId)
  return grant
}

export function revoke(ctx: Context) {
  const grant = get(ctx, id(ctx.input.grantId))
  if (!isOwner(ctx) && !same(ctx.self, grant.by)) reject('FORBIDDEN')
  if (grant.revokedAt === undefined) {
    grant.rev++
    grant.revokedAt = ctx.now
    ctx.store.set(bucket(ctx, 'grants'), grant.grantId, grant)
    ctx.notice.add(grant.to.accountId)
  }
  return grant
}

export function checkGrant(ctx: Context) {
  const { input } = ctx
  const action = right(input.action)
  const dependencies = verifyGrant(ctx, id(input.grantId), ctx.self, action, id(input.objectId), id(input.purpose))
  if (action !== 'read' && action !== 'pause' && blocked(ctx)) reject('BLOCKED')
  if (action !== 'read' && action !== 'pause' && (ctx.domain.transfer || ctx.domain.recoveryPending)) {
    reject('RECOVERY_REQUIRED')
  }
  // A check permits no side effect. The sender still needs a separate release.
  return { allowed: true, dependencies }
}

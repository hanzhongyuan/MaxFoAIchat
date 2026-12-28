import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { findAccount, isDeviceActive } from '../auth/index.ts'
import { verifyEnvelope } from './envelope.ts'
import { verifyPeers } from './identity.ts'
import { currentPartner, type PartnerClaim } from './partners.ts'
import { relayAudience, relayMessage, relayRoute, type RelayKind, type RelayRoute, type RelayWire } from './relay-contract.ts'
import type { Room } from './rooms.ts'
import { grants, validGrant } from './scope.ts'
import { flag, id, key, reject, text, type Context } from './shared.ts'
import type { ChatMessage, Collaboration } from './types.ts'

// Offers and results are never part of a chat page, membership or account
// history. One grant authorizes a single task, even for standing cooperation.
const offers = 'chat.relayOffers'
const jobs = 'chat.relayJobs'
const pending = (grantId: string) => key('chat.relayPending', grantId)
const digest = (ciphertext: string) => createHash('sha256').update(ciphertext).digest('hex')
const permissions = (payer: string, device: string) => key('chat.relayDevices', payer, device)
interface Offer { route: RelayRoute; digest: string }
interface Permission { grantId: string; modelRevision: string; approvalId: string }
interface Job {
  messageId: string
  status: 'waiting' | 'running' | 'unknown' | 'ready' | 'delivered' | 'closed'
  holder?: { deviceId: string; approvalId: string; modelRevision: string }
  answer?: RelayWire
}

function active(ctx: Context, g: Collaboration) {
  return g.payerId !== g.ownerId && g.status === 'active' && validGrant(ctx.store, g, ctx.now) &&
    g.approvals.payment && g.approvals.cooperate && g.approvals.materials && g.approvals.invite && g.approvals.memoryHistory
}

function wire(ctx: Context, value: unknown, route: RelayRoute, kind: RelayKind): RelayWire {
  const data = value as Partial<RelayWire> | undefined
  const ciphertext = data?.ciphertext
  if (typeof ciphertext !== 'string' || ciphertext.length > 512 * 1024 ||
      !/^[a-zA-Z0-9_-]+$/.test(ciphertext) || !isDeepStrictEqual(data, { route, ciphertext })) {
    reject('CHAT_RELAY_INVALID')
  }
  const audience = relayAudience(route, kind)
  verifyPeers(ctx.store, ctx.self.accountId, audience)
  const members = audience.map(accountId => {
    const user = findAccount(ctx.store, { accountId })
    if (!user?.identityPublicKey) reject('CHAT_IDENTITY_REQUIRED')
    return user
  })
  verifyEnvelope(relayMessage(route, kind, ciphertext), members)
  return { route, ciphertext }
}

/** Commit the requester's separate, signed excerpt in the same transaction
 * as the assignment. This alone neither queues work nor discloses the body. */
export function bindRelayOffer(ctx: Context, room: Room, msg: ChatMessage, replay = false) {
  const value = ctx.input.relay
  if (replay) {
    // A missing or changed side envelope cannot reuse the original client ID,
    // including after the one-time body has been collected and discarded.
    const prior = ctx.store.get<Offer>(offers, msg.id)
    if (!prior && value === undefined) return
    const ciphertext = (value as Partial<RelayWire> | null)?.ciphertext
    if (!prior || typeof ciphertext !== 'string' || ciphertext.length > 512 * 1024 ||
        !isDeepStrictEqual(value, { route: prior.route, ciphertext }) || digest(ciphertext) !== prior.digest) {
      reject('CHAT_MESSAGE_CONFLICT')
    }
    return
  }
  if (value === undefined) return
  const ref = text((value as Partial<RelayWire> | null)?.route?.grantId)
  const grant = ctx.store.get<Collaboration>(grants, ref)
  if (!grant || !active(ctx, grant) || grant.requesterId !== msg.senderId || grant.conversationId !== room.id ||
      room.kind !== 'task' || room.ownerId !== msg.senderId || msg.agentId || msg.replyTo || msg.mode !== 'message' ||
      msg.attachmentIds?.length || !room.members.some(m => m.accountId === grant.ownerId &&
        m.collaborationId === grant.id && m.asAgentId === grant.agentId)) reject('CHAT_RELAY_FORBIDDEN')
  const request = wire(ctx, value, relayRoute(grant, msg.clientId, msg.revision), 'request')
  ctx.store.set<Offer>(offers, msg.id, { route: request.route, digest: digest(request.ciphertext) })
  ctx.store.set(pending(ref), msg.id, request.ciphertext)
}

function stillApproved(ctx: Context, grant: Collaboration, job: Job) {
  const h = job.holder
  if (!h || !isDeviceActive(ctx.store, grant.payerId, h.deviceId)) return false
  const permission = ctx.store.get<Permission>(permissions(grant.payerId, h.deviceId), grant.id)
  return permission?.approvalId === h.approvalId && permission.modelRevision === h.modelRevision
}

/** Called after the original partner checks, in the reply transaction. */
export function bindRelayReply(ctx: Context, claim: PartnerClaim) {
  if (!claim.grantId) return
  const request = ctx.store.get<Offer>(offers, claim.messageId)
  if (!request) return
  const grant = ctx.store.get<Collaboration>(grants, claim.grantId)
  const job = ctx.store.get<Job>(jobs, claim.grantId)
  if (!grant || !active(ctx, grant) || request.route.grantId !== grant.id || job?.messageId !== claim.messageId ||
      job.status !== 'ready' || !job.answer || !stillApproved(ctx, grant, job)) reject('CHAT_RELAY_STALE')
  // The signed chat reply and partner receipt now carry recovery. This update
  // rolls back together with them if any later part of the send fails.
  const { answer: _, ...receipt } = job
  ctx.store.set<Job>(jobs, grant.id, { ...receipt, status: 'delivered' })
}

/** Explicit closure is a write transaction. Passive expiry/identity checks
 * deny access but do not perform cleanup writes during a state read. */
export function closeRelay(ctx: Context, grant: Collaboration) {
  if (grant.payerId === grant.ownerId) return
  const bucket = pending(grant.id)
  for (const [ref] of ctx.store.entries(bucket)) ctx.store.delete(bucket, ref)
  const job = ctx.store.get<Job>(jobs, grant.id)
  if (!job || job.status === 'delivered' || job.status === 'closed') return
  const { answer: _, ...receipt } = job
  ctx.store.set<Job>(jobs, grant.id, { ...receipt, status: 'closed' })
}

function current(ctx: Context, grant: Collaboration, messageId: string) {
  try { return currentPartner(ctx, grant, messageId) }
  catch (error) {
    if (error instanceof Error && /^(CHAT|CONTROL|AUTH)_/.test(error.message)) return false
    throw error
  }
}

/** The caller learns only this device's permissions and readiness. No relay
 * material, other device identifiers or leases enter the account snapshot. */
export function relayDevices(ctx: Context, collaborations: Collaboration[]) {
  const { store, session } = ctx
  if (!session.trusted || !session.publicKey || !collaborations.some(g =>
    g.status === 'active' && g.payerId === session.accountId && g.ownerId !== session.accountId)) return []
  const allowed = store.list<Permission>(permissions(session.accountId, session.deviceId))
  if (!allowed.length) return []
  const byId = new Map(collaborations.map(g => [g.id, g]))
  return allowed.flatMap(({ grantId, modelRevision }) => {
    const g = byId.get(grantId)
    if (!g || g.payerId !== session.accountId || !active(ctx, g)) return []
    const job = store.get<Job>(jobs, grantId)
    return [{ grantId, modelRevision, ready: job?.status === 'waiting' && current(ctx, g, job.messageId) }]
  })
}

function allow(ctx: Context, grant: Collaboration) {
  const { store, session, input } = ctx
  if (grant.payerId !== session.accountId || !active(ctx, grant)) reject('CHAT_RELAY_FORBIDDEN')
  const table = permissions(grant.payerId, session.deviceId)
  const previous = store.get<Permission>(table, grant.id)
  const enabled = flag(input.allow)
  if (enabled) {
    const modelRevision = text(input.modelRevision, 64)
    if (!/^[a-f0-9]{64}$/.test(modelRevision)) reject()
    if (previous?.modelRevision === modelRevision) return { enabled }
    store.set<Permission>(table, grant.id, { grantId: grant.id, modelRevision, approvalId: id() })
  } else store.delete(table, grant.id)
  ctx.notify.add(grant.payerId).add(grant.ownerId)
  return { enabled }
}

function partner(ctx: Context, grant: Collaboration, queue: boolean) {
  const invalid = queue ? { queued: false } : { status: 'invalid' }
  const messageId = text(ctx.input.messageId)
  if (ctx.self.accountId !== grant.ownerId || !active(ctx, grant) || !current(ctx, grant, messageId)) return invalid
  const request = ctx.store.get<Offer>(offers, messageId)
  if (request?.route.grantId !== grant.id) return invalid
  const job = ctx.store.get<Job>(jobs, grant.id)
  if (job && (job.messageId !== messageId || job.status === 'closed' || job.status === 'delivered')) return invalid
  if (queue) {
    // Only this separate acknowledgment from the holder makes work visible.
    // A lost claimPartner response must never imply permission to start.
    if (!job) {
      ctx.store.set<Job>(jobs, grant.id, { messageId, status: 'waiting' })
      ctx.notify.add(grant.payerId)
    }
    return { queued: true }
  }
  if (!job) return { status: 'waiting' }
  if (job.holder && !stillApproved(ctx, grant, job)) return invalid
  return { status: job.status, ...(job.status === 'ready' && { answer: job.answer }) }
}

function payer(ctx: Context, grant: Collaboration, action: string) {
  const { input, session, store } = ctx
  const negative = action === 'chat.claimRelay' ? { claimed: false } : action === 'chat.checkRelay'
    ? { valid: false } : action === 'chat.completeRelay' ? { completed: false } : { failed: false }
  if (grant.payerId !== session.accountId || !active(ctx, grant)) return negative
  const approval = store.get<Permission>(permissions(grant.payerId, session.deviceId), grant.id)
  const job = store.get<Job>(jobs, grant.id)
  if (!job || !approval || input.modelRevision !== approval.modelRevision ||
      !current(ctx, grant, job.messageId)) return negative
  const holder = { deviceId: session.deviceId, approvalId: approval.approvalId, modelRevision: approval.modelRevision }
  if (action === 'chat.claimRelay') {
    // Persist the terminal right to invoke before releasing any ciphertext.
    // There is no timeout-based takeover, even by the original device.
    if (job.status !== 'waiting' || job.holder) return negative
    const request = store.get<Offer>(offers, job.messageId)
    const ciphertext = store.get<string>(pending(grant.id), job.messageId)
    if (request?.route.grantId !== grant.id || !ciphertext || digest(ciphertext) !== request.digest) return negative
    store.set<Job>(jobs, grant.id, { ...job, holder, status: 'running' })
    store.delete(pending(grant.id), job.messageId)
    ctx.notify.add(grant.payerId).add(grant.ownerId)
    return { claimed: true, request: { route: request.route, ciphertext } }
  }
  if (job.status !== 'running' || !isDeepStrictEqual(holder, job.holder)) return negative
  if (action === 'chat.checkRelay') return { valid: true }
  if (action === 'chat.failRelay') {
    store.set<Job>(jobs, grant.id, { ...job, status: 'unknown' })
    ctx.notify.add(grant.ownerId)
    return { failed: true }
  }
  const request = store.get<Offer>(offers, job.messageId)
  if (request?.route.grantId !== grant.id) return negative
  const answer = wire(ctx, input.answer, request.route, 'answer')
  store.set<Job>(jobs, grant.id, { ...job, status: 'ready', answer })
  ctx.notify.add(grant.ownerId)
  return { completed: true }
}

export function relay(ctx: Context, action: string) {
  const { input, session, store } = ctx
  if (!session.publicKey || !session.trusted || !isDeviceActive(store, session.accountId, session.deviceId)) {
    reject('CHAT_DEVICE_FORBIDDEN')
  }
  const grant = store.get<Collaboration>(grants, text(input.grantId))
  if (!grant) reject('CHAT_RELAY_FORBIDDEN')
  if (action === 'chat.queueRelay' || action === 'chat.relayResult') return partner(ctx, grant, action === 'chat.queueRelay')
  const allowed = ['grantId', 'modelRevision']
  if (action === 'chat.allowRelay') allowed.push('allow')
  if (action === 'chat.completeRelay') allowed.push('answer')
  if (Object.keys(input).some(k => !allowed.includes(k))) reject()
  if (action === 'chat.allowRelay') return allow(ctx, grant)
  return payer(ctx, grant, action)
}

import { isDeepStrictEqual } from 'node:util'
import { isDeviceActive } from '../auth/index.ts'
import { handleControl, type ControlStatus } from '../control/index.ts'
import { context, domains, frozen, parentState, type Domain } from '../control/state.ts'
import { ownAgent } from './contacts.ts'
import { access, currentAudience, currentMember, getConversation, load, owner } from './rooms.ts'
import { closedProjects, grants } from './scope.ts'
import { indexed, key, number, reject, text, type Context } from './shared.ts'
import type { ChatMessage, Collaboration } from './types.ts'

const claims = 'chat.partners'

export interface PartnerClaim {
  accountId: string
  deviceId: string
  membershipId: string
  conversationId: string
  agentId: string
  messageId: string
  revision: number
  fence: number
  agentRevision: number
  projectRevision?: number
  parentRevision?: number
  grantId?: string
  taskId?: string
  materialVersion?: string
  modelId?: string
  payerId?: string
  replyId?: string
}

/** Removing an excerpt advances the parent revision for every task. The
 * original claim stays spent until delivery or the end of its grant, even
 * when a relay has an unknown outcome or a device is temporarily offline. */
export function hasPendingPartner(store: Context['store'], project: Domain, now: number) {
  for (const id of indexed(store, 'collaborations', project.ownerId)) {
    const grant = store.get<Collaboration>(grants, id)
    if (grant?.status !== 'active' || grant.requesterId !== project.ownerId) continue
    const ref = store.get<string>('chat.partnerTasks', key(id, grant.taskId))
    if (!ref || store.get<PartnerClaim>(claims, ref)?.replyId) continue
    // load excludes expired, revoked and identity-invalid seats.
    const room = load(store, grant.conversationId, now)
    if (room?.kind === 'task' && room.parentId === project.id &&
        room.members.some(m => m.collaborationId === id)) return true
  }
  return false
}

function evaluate(ctx: Context, operation: 'claim' | 'check' | 'reply', replyId?: string) {
  try { return validate(ctx, operation, replyId) }
  catch (error) {
    // The sync client distinguishes an explicit rejection from a lost ACK.
    if (error instanceof Error && /^CONTROL_[A-Z_]+$/.test(error.message)) {
      reject(error.message.replace('CONTROL_', 'CHAT_PARTNER_'))
    }
    throw error
  }
}

function validate(ctx: Context, operation: 'claim' | 'check' | 'reply', replyId?: string) {
  const { store, input, session, now } = ctx
  const { room, viewer } = access(ctx)
  if (input.membershipId !== viewer.membershipId || room.revision !== input.revision) reject('CHAT_REVISION_STALE')
  const agent = ownAgent(store, text(input.agentId), viewer.accountId)
  if (!room.agentIds.includes(agent.id)) reject('CHAT_FORBIDDEN')
  const messageId = text(input.messageId)
  const seq = store.get<number>('chat.messageSeq', key(room.id, messageId))
  if (!seq || seq <= viewer.start) reject('CHAT_FORBIDDEN')
  const msg = store.get<ChatMessage>(key('chat.messages', room.id), String(seq))
  if (!msg || msg.id !== messageId || msg.mode !== 'message' || msg.revision !== room.revision ||
    msg.attachmentIds?.length) reject('CHAT_PARTNER_FORBIDDEN')
  const ref = key(room.id, agent.id, messageId)
  const previous = store.get<PartnerClaim>(claims, ref)
  if (operation === 'claim' && previous) return false
  if (operation !== 'claim' && (!previous || previous.replyId)) return false

  currentAudience(store, room)
  const fence = number(input.fence)
  const status = (action: string, data: Record<string, unknown>) =>
    handleControl(store, action, data, session, undefined, () => now) as ControlStatus
  const agentStatus = status('control.status', { agentId: agent.id })
  status('control.check', { agentId: agent.id, fence, expectedRevision: agentStatus.revision })
  const claim: PartnerClaim = {
    accountId: viewer.accountId, deviceId: session.deviceId, membershipId: viewer.membershipId,
    conversationId: room.id, agentId: agent.id, messageId, revision: room.revision,
    fence, agentRevision: agentStatus.revision,
  }
  let work: string | undefined
  if (room.kind === 'ai') {
    if (room.members.length !== 2 || viewer.asAgentId !== agent.id ||
      msg.senderId !== room.ownerId || msg.agentId) reject('CHAT_PARTNER_FORBIDDEN')
  } else if (room.kind === 'agent') {
    // Do not respond to a response and start another autonomous loop.
    if (!msg.agentId || msg.agentId === agent.id || !room.agentIds.includes(msg.agentId) || msg.replyTo) {
      reject('CHAT_PARTNER_FORBIDDEN')
    }
  } else if (room.kind === 'task') {
    if (msg.senderId !== room.ownerId || msg.agentId || !viewer.collaborationId ||
        viewer.asAgentId !== agent.id || viewer.collaborationId !== input.grantId) reject('CHAT_PARTNER_FORBIDDEN')
    const grant = store.get<Collaboration>(grants, viewer.collaborationId)
    if (!grant || grant.status !== 'active' || grant.expiresAt <= now ||
        grant.ownerId !== session.accountId || grant.requesterId !== room.ownerId ||
        grant.agentId !== agent.id || grant.conversationId !== room.id || !Object.values(grant.approvals).every(Boolean) ||
        grant.modelId !== input.modelId || grant.taskId !== input.taskId || grant.payerId !== input.payerId ||
        grant.materialVersion !== input.materialVersion) reject('CHAT_GRANT_STALE')
    const project = context(store, { projectId: room.id }, session, now)
    const parent = parentState(project)
    if ([project.domain, parent].some(d => d && frozen(d))) {
      reject('CHAT_PROJECT_BLOCKED')
    }
    claim.projectRevision = project.domain.revision
    claim.parentRevision = parent?.revision ?? 0
    claim.grantId = grant.id
    claim.taskId = grant.taskId
    claim.materialVersion = grant.materialVersion
    claim.payerId = grant.payerId
    claim.modelId = grant.modelId
    work = key(grant.id, grant.taskId)
  } else reject('CHAT_PARTNER_FORBIDDEN')

  if (operation === 'claim') {
    if (work && store.get('chat.partnerTasks', work)) return false
    if (work) store.set('chat.partnerTasks', work, ref)
    store.set(claims, ref, claim)
    return true
  }
  if (!isDeepStrictEqual(previous, claim)) return false
  if (operation === 'reply') store.set(claims, ref, { ...claim, replyId })
  return true
}

/** Recheck the same holder, project controls and declared terms at delivery,
 * inside the message transaction. Duplicate same-id sends resolve earlier. */
export function bindPartnerReply(ctx: Context, msg: ChatMessage) {
  if (!msg.replyTo || !msg.agentId || msg.mode !== 'message') return
  const ref = key(msg.conversationId, msg.agentId, msg.replyTo)
  const claim = ctx.store.get<PartnerClaim>(claims, ref)
  if (!claim) return
  if (!evaluate({ ...ctx, input: { ...claim } }, 'reply', msg.id)) reject('CHAT_PARTNER_STALE')
  return claim
}

/** The payer has no participant session for the room. Check the original
 * holder and the recorded control epochs without giving the payer a seat
 * or acting as that holder. Only the holder can queue and collect a relay. */
export function currentPartner(ctx: Context, grant: Collaboration, messageId: string) {
  const { store, now } = ctx
  const ref = key(grant.conversationId, grant.agentId, messageId)
  const claim = store.get<PartnerClaim>(claims, ref)
  if (!claim || claim.replyId || claim.grantId !== grant.id || claim.accountId !== grant.ownerId ||
      claim.taskId !== grant.taskId || claim.payerId !== grant.payerId || claim.modelId !== grant.modelId ||
      claim.materialVersion !== grant.materialVersion ||
      store.get<string>('chat.partnerTasks', key(grant.id, grant.taskId)) !== ref) return false
  if (ctx.self.accountId === grant.ownerId) {
    return ctx.input.messageId === messageId && ctx.input.grantId === grant.id &&
      ctx.input.agentId === grant.agentId && ctx.input.conversationId === grant.conversationId &&
      evaluate(ctx, 'check')
  }
  if (ctx.self.accountId !== grant.payerId || !isDeviceActive(store, grant.ownerId, claim.deviceId)) return false
  const room = load(store, grant.conversationId, now)
  const seat = room?.members.find(m => m.membershipId === claim.membershipId)
  if (!room || room.kind !== 'task' || !room.parentId || room.ownerId !== grant.requesterId ||
      room.revision !== claim.revision || !room.agentIds.includes(grant.agentId) || !seat ||
      seat.accountId !== claim.accountId || seat.asAgentId !== grant.agentId || seat.collaborationId !== grant.id ||
      store.get(closedProjects, room.parentId)) return false
  currentAudience(store, room)
  ownAgent(store, grant.agentId, grant.ownerId)
  const parent = getConversation(store, room.parentId, now)
  if (parent?.kind !== 'project' || parent.ownerId !== room.ownerId) return false
  const agent = store.get<Domain>(domains, key('agent', grant.agentId))
  const task = store.get<Domain>(domains, key('project', room.id))
  const root = store.get<Domain>(domains, key('project', parent.id))
  return !!agent && agent.holder?.deviceId === claim.deviceId && agent.holder.accountId === grant.ownerId &&
    agent.holder.identityVersion === seat.identityVersion && agent.expiresAt > now && agent.fence === claim.fence &&
    agent.revision === claim.agentRevision && (task?.revision ?? 0) === claim.projectRevision &&
    (root?.revision ?? 0) === claim.parentRevision &&
    ![agent, task, root].some(d => d && frozen(d))
}

/** A lease guards making the reply. It need not survive until the owner
 * reviews it. The original grant and both memberships must still be active.
 * Another partner leaving after delivery can advance the room revision. */
function receipt(ctx: Context): boolean {
  const { store, input } = ctx
  const { room, viewer } = owner(ctx)
  if (room.kind !== 'task' || input.membershipId !== viewer.membershipId || input.revision !== room.revision) return false
  const agentId = text(input.agentId)
  const messageId = text(input.messageId)
  const replyId = text(input.replyId)
  const grantId = text(input.grantId)
  const ref = key(room.id, agentId, messageId)
  const claim = store.get<PartnerClaim>(claims, ref)
  if (!claim || claim.conversationId !== room.id || claim.messageId !== messageId || claim.agentId !== agentId ||
      claim.replyId !== replyId || claim.grantId !== grantId || claim.revision > room.revision) return false
  // owner() already filtered expired, revoked and identity-invalid delegations.
  const partner = room.members.find(m => m.membershipId === claim.membershipId)
  if (!partner || partner.accountId !== claim.accountId || partner.asAgentId !== agentId ||
      partner.collaborationId !== grantId || !currentMember(store, room, partner)) return false
  const grant = store.get<Collaboration>(grants, grantId)
  if (!grant || grant.status !== 'active' || grant.conversationId !== room.id || grant.agentId !== agentId ||
      grant.ownerId !== partner.accountId || grant.requesterId !== viewer.accountId ||
      grant.taskId !== claim.taskId || grant.modelId !== claim.modelId || grant.payerId !== claim.payerId ||
      grant.materialVersion !== claim.materialVersion || !Object.values(grant.approvals).every(Boolean) ||
      store.get<string>('chat.partnerTasks', key(grantId, grant.taskId)) !== ref) return false
  const original = (id: string) => {
    const seq = store.get<number>('chat.messageSeq', key(room.id, id))
    if (!seq || seq <= viewer.start || seq <= partner.start) return
    const msg = store.get<ChatMessage>(key('chat.messages', room.id), String(seq))
    if (msg?.id === id && msg.conversationId === room.id && msg.revision === claim.revision &&
        msg.mode === 'message' && msg.seq === seq) return msg
  }
  const request = original(messageId)
  const reply = original(replyId)
  return !!request && !request.agentId && request.senderId === viewer.accountId && !request.attachmentIds?.length &&
    !!reply && reply.senderId === partner.accountId && reply.agentId === agentId &&
    reply.replyTo === request.id && reply.seq > request.seq
}

export function partner(ctx: Context, action: string) {
  if (action === 'chat.claimPartner') return { claimed: evaluate(ctx, 'claim') }
  try {
    return { valid: action === 'chat.partnerReceipt' ? receipt(ctx) : evaluate(ctx, 'check') }
  } catch (error) {
    if (error instanceof Error && /^(CHAT|CONTROL|AUTH)_/.test(error.message)) return { valid: false }
    throw error
  }
}

import type { Store } from '../../kernel/store/index.ts'
import { blocked, context as controlContext, revision, writer } from '../control/state.ts'
import { contact, friendship, sharedAgent } from './contacts.ts'
import { bindIdentities, verifyPeers } from './identity.ts'
import { timeline } from './messages.ts'
import { closeRelay } from './relay.ts'
import { checkRevision, currentAudience, currentMember, load, member, owner, persist, remove, type Room } from './rooms.ts'
import { closedProjects, covers, grants as bucket, validGrant } from './scope.ts'
import { flag, id, index, indexed, number, once, reject, text, type Context } from './shared.ts'
import type { Collaboration } from './types.ts'

const parties = (grant: Collaboration) => new Set([grant.requesterId, grant.ownerId, grant.payerId])

function save(ctx: Context, row: Collaboration) {
  ctx.store.set(bucket, row.id, row)
  for (const uid of parties(row)) ctx.notify.add(uid)
}

function get(ctx: Context, grantId: string) {
  const grant = ctx.store.get<Collaboration>(bucket, grantId)
  if (!grant || !parties(grant).has(ctx.self.accountId)) reject('CHAT_FORBIDDEN')
  if (grant.status !== 'finished' && !validGrant(ctx.store, grant, ctx.now)) {
    grant.status = 'revoked'
  }
  return grant
}

export function listCollaborations(ctx: Context) {
  return indexed(ctx.store, 'collaborations', ctx.self.accountId).map(cid => get(ctx, cid))
}

function request(ctx: Context) {
  const { input, store, self, now } = ctx
  const { room } = owner(ctx)
  currentAudience(store, room)
  // External execution does not grant visibility of the parent project.
  if (room.kind !== 'task') reject('CHAT_TASK_REQUIRED')
  if (!room.parentId || store.get(closedProjects, room.parentId)) reject('CHAT_PROJECT_BLOCKED')
  const card = sharedAgent(store, text(input.agentId), self.accountId)
  if (room.memberIds.includes(card.ownerId)) reject('CHAT_DUPLICATE_MEMBER')
  const payerId = text(input.payerId)
  if (payerId !== self.accountId && !friendship(store, self.accountId, payerId)) reject('CHAT_FORBIDDEN')
  verifyPeers(store, self.accountId, [card.ownerId, payerId])
  const taskId = text(input.taskId)
  const modelId = text(input.modelId)
  const materialVersion = text(input.materialVersion)
  const expiresAt = number(input.expiresAt)
  if (expiresAt <= now) reject('CHAT_GRANT_EXPIRED')
  const duration = input.duration ?? 'once'
  if (duration !== 'once' && duration !== 'longTerm') reject()
  const fields = [room.id, room.revision, card.id, payerId, taskId, modelId, materialVersion, expiresAt, duration]
  const grantId = once(ctx, 'requestCollaboration', fields, () => {
    const grant: Collaboration = {
      id: id(), conversationId: room.id, agentId: card.id, taskId, materialVersion, modelId,
      requesterId: self.accountId, ownerId: card.ownerId, payerId, duration,
      createdAt: now, expiresAt, revision: room.revision,
      approvals: { invite: false, cooperate: false, memoryHistory: false, materials: false, payment: false },
      status: 'pending',
    }
    if (duration === 'once') {
      for (const cid of indexed(store, 'collaborations', self.accountId)) {
        const earlier = store.get<Collaboration>(bucket, cid)
        if (earlier && covers(store, earlier, grant, now)) {
          grant.standingId = earlier.id
          grant.approvals.cooperate = true
          break
        }
      }
    }
    save(ctx, grant)
    bindIdentities(store, grant.id, [...parties(grant)])
    index(store, 'collaborations', [...parties(grant)], grant.id)
    return grant.id
  })
  return get(ctx, grantId)
}

function authorize(ctx: Context) {
  const grant = get(ctx, text(ctx.input.id))
  if (grant.status !== 'pending') reject('CHAT_GRANT_STALE')
  const room = load(ctx.store, grant.conversationId, ctx.now)
  if (!room || room.revision !== grant.revision) reject('CHAT_REVISION_STALE')
  const approvals = ctx.input.approvals
  if (!approvals || typeof approvals !== 'object' || Array.isArray(approvals) || !Object.keys(approvals).length) reject()
  for (const [name, allowed] of Object.entries(approvals)) {
    if (!Object.hasOwn(grant.approvals, name)) reject()
    const approver = name === 'cooperate' ? grant.ownerId : name === 'payment' ? grant.payerId : grant.requesterId
    if (ctx.self.accountId !== approver) reject('CHAT_FORBIDDEN')
    // Denial closes this immutable terms sheet. A stale acceptance cannot reopen it.
    const accepted = flag(allowed)
    if (accepted) verifyPeers(ctx.store, ctx.self.accountId, [...parties(grant)])
    if (!accepted) grant.status = 'revoked'
    grant.approvals[name as keyof Collaboration['approvals']] = accepted
  }
  save(ctx, grant)
  return grant
}

/** An automatic invitation is conditional on the precise history reviewed by
 * the scheduler. Check the receipt, both streams and lease in the join transaction. */
function checkRecommendation(ctx: Context, room: Room, grant: Collaboration) {
  const { input, store, session, now } = ctx
  if (!room.parentId || !room.managerId || store.get(closedProjects, room.parentId)) reject('CHAT_PROJECT_BLOCKED')
  const parent = load(store, room.parentId, now)
  if (!parent || parent.kind !== 'project' || parent.ownerId !== grant.requesterId) reject('CHAT_FORBIDDEN')
  const last = (r: Room) => r.lastSeq - (r.members.find(m => m.accountId === grant.requesterId)?.start ?? reject('CHAT_FORBIDDEN'))
  if (last(room) !== input.expectedLastSeq || last(parent) !== input.expectedParentLastSeq ||
      parent.revision !== input.expectedParentRevision) reject('CHAT_REVISION_STALE')
  const receipt = timeline({ ...ctx, input: { conversationId: room.id, clientId: 'invite.' + grant.id } }, 'chat.receipt')
  if (!receipt || !('mode' in receipt) || receipt.id !== input.recommendationId ||
      receipt.mode !== 'message' || receipt.senderId !== grant.requesterId || receipt.agentId !== room.managerId ||
      receipt.revision !== room.revision || receipt.createdAt < grant.createdAt ||
      now - receipt.createdAt < 600_000) reject('CHAT_APPROVAL_REQUIRED')
  const control = controlContext(store, { projectId: parent.id, fence: input.fence,
    expectedRevision: input.expectedControlRevision }, session, now)
  writer(control)
  revision(control)
  if (blocked(control)) reject('CHAT_PROJECT_BLOCKED')
}

function activate(ctx: Context) {
  const { store, self, now } = ctx
  const grant = get(ctx, text(ctx.input.id))
  if (grant.requesterId !== self.accountId) reject('CHAT_FORBIDDEN')
  const room = load(store, grant.conversationId, now) ?? reject('CHAT_FORBIDDEN')
  if (room.ownerId !== self.accountId || room.kind !== 'task') reject('CHAT_FORBIDDEN')
  if (grant.status === 'active' && room.members.some(m => m.collaborationId === grant.id)) return grant
  if (grant.status !== 'pending') reject('CHAT_GRANT_STALE')
  const approvals = grant.approvals
  if (approvals.invite !== true || approvals.cooperate !== true || approvals.memoryHistory !== true ||
      approvals.materials !== true || approvals.payment !== true) reject('CHAT_APPROVAL_REQUIRED')
  checkRevision(room, grant.revision)
  if (ctx.input.recommendationId !== undefined || ctx.input.expectedLastSeq !== undefined) {
    checkRecommendation(ctx, room, grant)
  }
  currentAudience(store, room)
  const card = sharedAgent(store, grant.agentId, self.accountId)
  if (card.ownerId !== grant.ownerId || room.memberIds.includes(grant.ownerId)) reject('CHAT_DUPLICATE_MEMBER')
  // The remote owner operates as the approved agent only. Source messages and
  // attachments predating this join never become readable with a memory grant.
  room.members.push({
    ...member(store, contact(store, grant.ownerId), room.lastSeq),
    asAgentId: grant.agentId, collaborationId: grant.id,
  })
  room.memberIds.push(grant.ownerId)
  room.agentIds.push(grant.agentId)
  room.revision++
  index(store, 'rooms', [grant.ownerId], room.id)
  persist(ctx, room)
  grant.status = 'active'
  save(ctx, grant)
  return grant
}

function end(ctx: Context, finished: boolean) {
  const { store, self, now } = ctx
  const grant = get(ctx, text(ctx.input.id))
  if (finished && grant.requesterId !== self.accountId) reject('CHAT_FORBIDDEN')
  closeRelay(ctx, grant)
  if (grant.status === 'revoked' || (grant.status === 'finished' && (finished || grant.duration !== 'longTerm'))) return grant
  if (finished && grant.status !== 'active') reject('CHAT_GRANT_STALE')
  const room = load(store, grant.conversationId, now)
  const viewer = room?.members.find(m => m.collaborationId === grant.id)
  if (room && viewer) {
    remove(room, viewer)
    index(store, 'rooms', [grant.ownerId], room.id, true)
    persist(ctx, room)
  }
  grant.status = finished ? 'finished' : 'revoked'
  save(ctx, grant)
  return grant
}

/** Caller must recheck immediately before handing over any history key. */
export function canReadGroupMemory(store: Store, conversationId: string, accountId: string, revision: number, now = Date.now()) {
  const room = load(store, conversationId, now)
  if (!room || !['task', 'project'].includes(room.kind) || revision !== room.revision) return false
  const participant = room.members.find(m => m.accountId === accountId)
  if (!participant || !currentMember(store, room, participant)) return false
  if (!participant.collaborationId) return true
  const grant = store.get<Collaboration>(bucket, participant.collaborationId)
  return grant?.status === 'active' && grant.approvals.memoryHistory && grant.expiresAt > now
}

export function collaboration(ctx: Context, action: string) {
  switch (action) {
    case 'chat.requestCollaboration': return request(ctx)
    case 'chat.authorize': return authorize(ctx)
    case 'chat.activate': return activate(ctx)
    case 'chat.revoke': return end(ctx, false)
    case 'chat.finish': return end(ctx, true)
    default: return reject('CHAT_UNKNOWN_ACTION')
  }
}

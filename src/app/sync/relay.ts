import { isDeepStrictEqual } from 'node:util'
import { relayDigest, relayRoute } from '../../cloud/chat/relay-contract.ts'
import type { ChatState, ConversationView } from '../../cloud/chat/types.ts'
import { sanitizeText } from '../../harness/copies/guard.ts'
import type { PlainMessage } from './types.ts'

export function checkRelayText(text: string) {
  if (typeof text !== 'string' || !text.trim() || text.length > 100_000 ||
      sanitizeText(text, { source: 'text' }).status !== 'complete') throw new Error('SYNC_RELAY_TEXT_INVALID')
}

export function hasRelay(m: PlainMessage) {
  return m.mode === 'message' && !!m.data && typeof m.data === 'object' && Object.hasOwn(m.data, 'relay')
}

/** The encrypted draft records the original decision. Never recreate consent
 * from a newer grant or an edited text when the outbox is released. */
export function disclosureRoute(m: PlainMessage, room: ConversationView, state: ChatState, now: number) {
  const id = (m.data as { delegation?: { grantId?: unknown } }).delegation?.grantId
  const grant = state.collaborations.find(g => g.id === id)
  // An approved creator joins as the new room is created, at revision one.
  // All other invitations require a subsequent membership revision.
  const atCreation = grant?.taskCreation && grant.agentId === room.creatorAgentId &&
    grant.revision === 1 && room.revision === 1
  if (!grant || grant.status !== 'active' || grant.expiresAt <= now || (!atCreation && grant.revision >= room.revision) ||
      !grant.approvals.invite || !grant.approvals.cooperate || !grant.approvals.memoryHistory ||
      !grant.approvals.materials || !grant.approvals.payment || grant.ownerId === grant.payerId ||
      grant.conversationId !== room.id || grant.requesterId !== room.ownerId ||
      room.kind !== 'task' || room.asAgentId || !room.agentIds.includes(grant.agentId) ||
      !room.members.some(person => person.accountId === grant.ownerId && person.asAgentId === grant.agentId) ||
      m.senderId !== room.ownerId || m.agentId || m.replyTo || m.attachmentIds?.length ||
      !state.conversations.some(r => r.id === room.id && r.membershipId === room.membershipId &&
        r.revision === room.revision && !r.staleMemberIds?.length)) throw new Error('SYNC_RELAY_GRANT_STALE')
  const { taskId, materialVersion, modelId, payerId } = grant
  const delegation = { grantId: grant.id, taskId, materialVersion, modelId, payerId }
  const relay = { version: 1, digest: relayDigest(delegation, m.text) }
  if (!isDeepStrictEqual(m.data, { assignment: grant.agentId, delegation, relay })) {
    throw new Error('SYNC_DISCLOSURE_REQUIRED')
  }
  return relayRoute(grant, m.clientId, room.revision)
}

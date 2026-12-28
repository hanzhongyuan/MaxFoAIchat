import type { Store } from '../../kernel/store/index.ts'
import { identitiesCurrent } from './identity.ts'
import type { Collaboration } from './types.ts'

export const grants = 'chat.collaborations'
export const closedProjects = 'chat.projectGrantClosures'
export const closedTaskGroups = 'chat.closedTaskGroups'

/** A standing consent is narrow. It cannot silently switch subgroups, model,
 * agent owner or payer, extend expiry, approve a file, or approve payment. */
export function covers(store: Store, earlier: Collaboration, next: Collaboration, now: number) {
  return earlier.duration === 'longTerm' && earlier.status === 'finished' &&
    earlier.approvals.cooperate && earlier.expiresAt > now && identitiesCurrent(store, earlier.id) &&
    next.duration === 'once' && next.expiresAt <= earlier.expiresAt &&
    next.requesterId === earlier.requesterId && next.agentId === earlier.agentId &&
    next.ownerId === earlier.ownerId && next.conversationId === earlier.conversationId &&
    next.payerId === earlier.payerId && next.modelId === earlier.modelId
}

export function validGrant(store: Store, row: Collaboration, now: number) {
  // A grant already expired at closure must stay unusable even after a clock correction.
  if (row.expiresAt <= now || row.status === 'revoked' || store.get(closedTaskGroups, row.conversationId) ||
      !identitiesCurrent(store, row.id)) return false
  if (!row.standingId) return true
  const earlier = store.get<Collaboration>(grants, row.standingId)
  return !!earlier && covers(store, earlier, row, now)
}

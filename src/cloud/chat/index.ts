import type { Store } from '../../kernel/store/index.ts'
import { defaultAgents, templateRevision } from '../../shared/agent-templates.ts'
import { identityChanges, type Session } from '../auth/index.ts'
import { collaboration, listCollaborations } from './collaboration.ts'
import { contacts, directory } from './contacts.ts'
import { isRetiredManager } from './manager.ts'
import { timeline } from './messages.ts'
import { partner } from './partners.ts'
import { relay, relayDevices } from './relay.ts'
import { listRooms, rooms, type Room } from './rooms.ts'
import { indexed, reject, type Context, type Input } from './shared.ts'
import type { ChatState } from './types.ts'

export type * from './types.ts'
export { getAgent } from './contacts.ts'
export { chatMembership, getConversation, isMember } from './rooms.ts'
export { canReadMessage } from './messages.ts'
export { canReadGroupMemory } from './collaboration.ts'

const directoryRevision = templateRevision(defaultAgents)

/** Route a wake-up, never a body. Read persisted memberships so the identity
 * change itself cannot erase the list of people who must see the notice. */
export function identityAudience(store: Store, accountId: string): string[] {
  const affected = new Set([accountId, ...indexed(store, 'friends', accountId)])
  for (const rid of indexed(store, 'rooms', accountId)) {
    const room = store.get<Room>('chat.rooms', rid)
    if (room && ['group', 'project', 'task'].includes(room.kind) && room.memberIds.includes(accountId)) {
      for (const uid of room.memberIds) affected.add(uid)
    }
  }
  return [...affected]
}

function state(ctx: Context): ChatState {
  const conversations = listRooms(ctx)
  const people = directory(ctx, conversations.flatMap(r => r.agentIds))
  const collaborations = listCollaborations(ctx)
  const devices = relayDevices(ctx, collaborations)
  const observed = new Set([
    ctx.self.accountId,
    ...people.friends.map(p => p.accountId),
    ...conversations.flatMap(r => r.memberIds),
  ])
  return {
    conversations, ...people, collaborations, templateRevision: directoryRevision,
    ...(devices.length && { relayDevices: devices }),
    // Read from the authentication authority. Ordinary message bodies cannot
    // manufacture a server identity change or suppress an earlier one.
    identityChanges: [...observed].flatMap(uid => identityChanges(ctx.store, uid)),
  }
}

function dispatch(ctx: Context, action: string) {
  switch (action) {
    case 'chat.state': return state(ctx)
    case 'chat.templates':
      if (Object.keys(ctx.input).some(key => key !== 'revision') ||
          (ctx.input.revision !== undefined && typeof ctx.input.revision !== 'string')) reject()
      return ctx.input.revision === directoryRevision
        ? { revision: directoryRevision }
        : { revision: directoryRevision, templates: defaultAgents }
    case 'chat.isRetiredManager': return isRetiredManager(ctx)
    case 'chat.claimPartner': case 'chat.checkPartner': case 'chat.partnerReceipt': return partner(ctx, action)
    case 'chat.allowRelay': case 'chat.queueRelay': case 'chat.claimRelay': case 'chat.checkRelay':
    case 'chat.completeRelay': case 'chat.failRelay': case 'chat.relayResult': return relay(ctx, action)
    case 'chat.requestCreator': case 'chat.startTask':
    case 'chat.renewMember': case 'chat.private': case 'chat.room': case 'chat.create':
    case 'chat.invite': case 'chat.remove': case 'chat.archive': case 'chat.announce':
      return rooms(ctx, action)
    case 'chat.messages': case 'chat.receipt': case 'chat.send': case 'chat.read':
    case 'chat.received': case 'chat.forward': case 'chat.archiveHistory':
      return timeline(ctx, action)
    case 'chat.requestCollaboration': case 'chat.authorize': case 'chat.activate':
    case 'chat.revoke': case 'chat.finish':
      return collaboration(ctx, action)
    default: return contacts(ctx, action)
  }
}

/** Only call with a session authenticated by the server. The input cannot set
 * sender, timestamp, account, device, recipient set or conversation sequence. */
export function handleChat(
  store: Store, action: string, input: Input, session: Session,
  notify?: (accountIds: string[]) => void, clock: () => number = Date.now,
): unknown {
  if (session.trusted === false) reject('CHAT_DEVICE_FORBIDDEN')
  const changes = new Set<string>()
  const self = { accountId: session.accountId, username: session.username }
  const result = store.transaction(() => dispatch({
    store, input, self, session, now: clock(), notify: changes,
  }, action))
  if (changes.size) {
    try { notify?.([...changes]) } catch { /* Clients can always resume from a cursor. */ }
  }
  return result
}

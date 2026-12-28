import type { Store } from '../../kernel/store/index.ts'
import { findAccount } from '../auth/index.ts'
import { bindIdentities, identitiesCurrent, verifyPeers } from './identity.ts'
import { flag, id, index, indexed, key, once, pair, reject, text, type Context } from './shared.ts'
import type { AgentLink, ChatAgent, ChatContact, ChatRequest } from './types.ts'

export function contact(store: Store, accountId: string): ChatContact {
  const account = findAccount(store, { accountId }) ?? reject('CHAT_ACCOUNT_NOT_FOUND')
  return { accountId: account.accountId, username: account.username }
}

export function friendship(store: Store, a: string, b: string) {
  return store.get<string>('chat.friends', pair(a, b))
}

function friends(store: Store, accountId: string) {
  return indexed(store, 'friends', accountId).map(uid => contact(store, uid))
}

function requestTarget(
  { store, self }: Context, query: { username: string } | { accountId: string },
): ChatContact | undefined {
  const account = findAccount(store, query)
  if (!account) return
  const { accountId, username } = account
  if (store.get('chat.blocked', key(accountId, self.accountId)) ||
      store.get('chat.blocked', key(self.accountId, accountId))) return
  return { accountId, username }
}

function searchFriend(ctx: Context) {
  const { store, input, self } = ctx
  if (Object.keys(input).some(field => field !== 'username')) reject()
  const target = requestTarget(ctx, { username: text(input.username) })
  if (!target) return { status: 'notFound' }
  const a = self.accountId
  const b = target.accountId
  if (a === b) return { status: 'self', ...target }
  // Accepted requests keep the pair index for idempotent retries.
  if (friendship(store, a, b)) return { status: 'friend', ...target }
  const requestId = store.get<string>('chat.requestPair', pair(a, b))
  if (!requestId) return { status: 'available', ...target }
  const row = store.get<ChatRequest>('chat.requests', requestId)
  if (!row || row.id !== requestId || row.status !== 'pending') reject('CHAT_REQUEST_STALE')
  if (row.from.accountId === a && row.to.accountId === b) return { status: 'outgoing', ...target }
  if (row.from.accountId === b && row.to.accountId === a) return { status: 'incoming', ...target, requestId }
  reject('CHAT_REQUEST_STALE')
}

function request(ctx: Context) {
  const { store, input, self, notify, now } = ctx
  const to = requestTarget(ctx, input.username !== undefined
    ? { username: text(input.username) }
    : { accountId: text(input.accountId) }) ?? reject('CHAT_ACCOUNT_NOT_FOUND')
  if (to.accountId === self.accountId) reject()
  const edge = pair(to.accountId, self.accountId)
  const requestId = once(ctx, 'request', to.accountId, () => {
    const previous = store.get<string>('chat.requestPair', edge)
    if (previous) return previous
    const row: ChatRequest = {
      id: id(), from: self, to,
      createdAt: now, status: 'pending',
    }
    store.set('chat.requests', row.id, row)
    store.set('chat.requestPair', edge, row.id)
    index(store, 'requests', [to.accountId, self.accountId], row.id)
    notify.add(to.accountId).add(self.accountId)
    return row.id
  })
  return store.get<ChatRequest>('chat.requests', requestId) ?? reject('CHAT_REQUEST_STALE')
}

function respond(ctx: Context) {
  const { store, input, self, notify } = ctx
  const row = store.get<ChatRequest>('chat.requests', text(input.requestId))
  if (!row || row.to.accountId !== self.accountId) reject('CHAT_FORBIDDEN')
  const status = flag(input.accept) ? 'accepted' : 'declined'
  if (row.status === status) return row
  if (row.status !== 'pending') reject('CHAT_REQUEST_STALE')
  row.status = status
  const a = row.from.accountId
  const b = self.accountId
  const edge = pair(a, b)
  if (store.get('chat.requestPair', edge) !== row.id) reject('CHAT_REQUEST_STALE')
  if (status === 'accepted') {
    store.set('chat.friends', edge, row.id)
    index(store, 'friends', [b], a)
    index(store, 'friends', [a], b)
  } else {
    store.delete('chat.requestPair', edge)
    if (input.block === true) store.set('chat.blocked', key(b, a), true)
  }
  index(store, 'requests', [a, b], row.id, true)
  store.set('chat.requests', row.id, row)
  notify.add(a).add(b)
  return row
}

export function getAgent(store: Store, agentId: string) {
  return store.get<ChatAgent>('chat.agents', agentId)
}

export function agent(store: Store, agentId: string) {
  return getAgent(store, agentId) ?? reject('CHAT_AGENT_NOT_FOUND')
}

export function ownAgent(store: Store, agentId: string, accountId: string) {
  const card = agent(store, agentId)
  if (card.ownerId !== accountId || card.manager) reject('CHAT_FORBIDDEN')
  return card
}

export function sharedAgent(store: Store, agentId: string, accountId: string) {
  const card = agent(store, agentId)
  if (card.manager || (card.ownerId !== accountId &&
    (!card.shared || !friendship(store, card.ownerId, accountId)))) reject('CHAT_FORBIDDEN')
  return card
}

function createAgent(ctx: Context, copy: boolean) {
  const { store, self, input, now, notify } = ctx
  const source = copy ? sharedAgent(store, text(input.agentId), self.accountId) : undefined
  if (source && source.ownerId !== self.accountId && !agentGrant(store, source.id, self.accountId, 'copy')) reject('CHAT_FORBIDDEN')
  const name = text(input.name ?? source?.name, 64).trim()
  const role = text(source?.role ?? input.role ?? '助手', 128).trim()
  const templateId = source ? source.templateId : input.templateId
  if (templateId !== undefined && (typeof templateId !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(templateId))) reject()
  if (source && input.templateId !== undefined && input.templateId !== source.templateId) reject()
  const shared = input.shared === undefined ? false : flag(input.shared)
  const fingerprint = [name, role, shared, source?.id, ...(templateId ? [templateId] : [])]
  const agentId = once(ctx, 'createAgent', fingerprint, () => {
    // Copy public profile fields only. The new identity has no grants or memory.
    const card: ChatAgent = {
      id: id(), ownerId: self.accountId, ownerName: self.username, name, role, shared, createdAt: now,
      ...(templateId !== undefined && { templateId }),
    }
    store.set('chat.agents', card.id, card)
    index(store, 'agents', [self.accountId], card.id)
    notify.add(self.accountId)
    if (shared) for (const friend of indexed(store, 'friends', self.accountId)) notify.add(friend)
    return card.id
  })
  return agent(store, agentId)
}

/** A public card, permission to chat, permission to copy and actual work are independent. */
export function agentGrant(store: Store, agentId: string, accountId: string, mode: 'chat' | 'copy') {
  const grantId = store.get<string>('chat.agentGrants', key(agentId, accountId, mode))
  return grantId && identitiesCurrent(store, grantId) ? grantId : undefined
}

function grant(ctx: Context) {
  const { store, input, self, notify } = ctx
  const card = ownAgent(store, text(input.agentId), self.accountId)
  const to = text(input.accountId)
  const mode = input.mode
  if (mode !== 'chat' && mode !== 'copy') reject()
  const allow = flag(input.allow)
  if (allow && (!card.shared || !friendship(store, self.accountId, to))) reject('CHAT_FORBIDDEN')
  const ref = key(card.id, to, mode)
  once(ctx, 'grantAgent', [ref, allow], () => {
    if (allow) {
      verifyPeers(store, self.accountId, [to])
      const grantId = agentGrant(store, card.id, to, mode) ?? id()
      bindIdentities(store, grantId, [card.ownerId, to])
      store.set('chat.agentGrants', ref, grantId)
    } else store.delete('chat.agentGrants', ref)
    notify.add(self.accountId).add(to)
    return ref
  })
  return { agentId: card.id, accountId: to, mode, allow: !!agentGrant(store, card.id, to, mode) }
}

export function peerLink(store: Store, a: string, b: string) {
  const link = store.get<string>('chat.linkPair', pair(a, b))
  return link && identitiesCurrent(store, link) ? store.get<AgentLink>('chat.links', link) : undefined
}

function requestPeer(ctx: Context) {
  const { input, self, store, notify, now } = ctx
  const from = ownAgent(store, text(input.fromAgentId), self.accountId)
  const to = sharedAgent(store, text(input.toAgentId), self.accountId)
  if (from.id === to.id || (!from.shared && to.ownerId !== self.accountId)) reject('CHAT_FORBIDDEN')
  verifyPeers(store, self.accountId, [to.ownerId])
  const linkId = once(ctx, 'requestAgent', [from.id, to.id], () => {
    const previous = peerLink(store, from.id, to.id)
    if (previous) return previous.id
    const link: AgentLink = {
      id: id(), fromAgentId: from.id, toAgentId: to.id, createdAt: now,
      status: from.ownerId === to.ownerId ? 'accepted' : 'pending',
    }
    store.set('chat.links', link.id, link)
    bindIdentities(store, link.id, [from.ownerId, to.ownerId])
    store.set('chat.linkPair', pair(from.id, to.id), link.id)
    index(store, 'links', [from.ownerId, to.ownerId], link.id)
    notify.add(from.ownerId).add(to.ownerId)
    return link.id
  })
  if (!identitiesCurrent(store, linkId)) reject('CHAT_REQUEST_STALE')
  return store.get<AgentLink>('chat.links', linkId) ?? reject('CHAT_REQUEST_STALE')
}

function respondPeer(ctx: Context, revoke: boolean) {
  const { store, input, self, notify } = ctx
  const link = store.get<AgentLink>('chat.links', text(input.linkId)) ?? reject('CHAT_FORBIDDEN')
  const from = agent(store, link.fromAgentId)
  const to = agent(store, link.toAgentId)
  if (to.ownerId !== self.accountId && !(revoke && from.ownerId === self.accountId)) reject('CHAT_FORBIDDEN')
  const desired = revoke ? 'revoked' : flag(input.accept) ? 'accepted' : 'declined'
  if (desired === 'accepted') verifyPeers(store, self.accountId, [from.ownerId])
  if (!identitiesCurrent(store, link.id)) reject('CHAT_REQUEST_STALE')
  if (link.status === desired) return link
  if (peerLink(store, from.id, to.id)?.id !== link.id || (!revoke && link.status !== 'pending')) reject('CHAT_REQUEST_STALE')
  link.status = desired
  store.set('chat.links', link.id, link)
  if (desired !== 'accepted') {
    store.delete('chat.linkPair', pair(from.id, to.id))
    index(store, 'links', [from.ownerId, to.ownerId], link.id, true)
  }
  notify.add(from.ownerId).add(to.ownerId)
  return link
}

export function directory(ctx: Context, roomAgents: string[]) {
  const { store, self } = ctx
  const uid = self.accountId
  const people = friends(store, uid)
  const cards = new Set([...indexed(store, 'agents', uid), ...roomAgents])
  for (const friend of people) {
    for (const aid of indexed(store, 'agents', friend.accountId)) {
      if (getAgent(store, aid)?.shared) cards.add(aid)
    }
  }
  return {
    friends: people,
    agents: [...cards].map(aid => {
      const card = agent(store, aid)
      if (card.manager || !card.shared || card.ownerId === uid) return card
      // Viewer-specific display only. Never store this on the shared card or expose a grant ID.
      const canChat = !!friendship(store, uid, card.ownerId) && !!agentGrant(store, aid, uid, 'chat')
      return { ...card, canChat }
    }),
    requests: indexed(store, 'requests', uid).map(r => store.get<ChatRequest>('chat.requests', r)!),
    links: indexed(store, 'links', uid).filter(link => identitiesCurrent(store, link))
      .map(link => store.get<AgentLink>('chat.links', link)!),
  }
}

export function contacts(ctx: Context, action: string) {
  switch (action) {
    case 'chat.searchFriend': return searchFriend(ctx)
    case 'chat.request': return request(ctx)
    case 'chat.respond': return respond(ctx)
    case 'chat.createAgent': return createAgent(ctx, false)
    case 'chat.copyAgent': return createAgent(ctx, true)
    case 'chat.grantAgent': return grant(ctx)
    case 'chat.requestAgent': return requestPeer(ctx)
    case 'chat.respondAgent': return respondPeer(ctx, false)
    case 'chat.revokeAgent': return respondPeer(ctx, true)
    default: return reject('CHAT_UNKNOWN_ACTION')
  }
}

import type { Store } from '../../kernel/store/index.ts'
import { findAccount } from '../auth/index.ts'
import { context as controlContext, domains, frozen, sum, type Domain } from '../control/state.ts'
import { agent, agentGrant, contact, friendship, ownAgent, peerLink, sharedAgent } from './contacts.ts'
import { bindIdentities, verifyPeers, version } from './identity.ts'
import { closedProjects, grants, validGrant } from './scope.ts'
import { flag, id, ids, index, indexed, key, number, once, pair, reject, text, type Context } from './shared.ts'
import type {
  ChatAgent, ChatContact, ChatConversation, ChatKind, Collaboration, ConversationView,
} from './types.ts'

export interface Member extends ChatContact {
  membershipId: string
  identityVersion: number
  start: number
  read: number
  unread: number
  noticeCount: number
  archived: boolean
  asAgentId?: string
  collaborationId?: string
}

export interface Room extends ChatConversation {
  members: Member[]
  managerHistory?: { id: string, through: number }[]
  /** Present only when every task was indexed from project creation. */
  taskIndex?: 1
  route?: string
  privateArchive?: boolean
  pinned?: { messageId: string, seq: number }
  noticeTail?: (string | null | false)[]
}

export function member(store: Store, person: ChatContact, start: number): Member {
  return {
    accountId: person.accountId, username: person.username, membershipId: id(),
    identityVersion: version(store, person.accountId), start, read: 0, unread: 0, noticeCount: 0, archived: false,
  }
}

export function currentMember(store: Store, room: Room, person: Member) {
  return room.memberIds.includes(person.accountId) && version(store, person.accountId) === person.identityVersion
}

export function currentAudience(store: Store, room: Room) {
  return room.members.map(person => {
    const account = findAccount(store, { accountId: person.accountId }) ?? reject('CHAT_ACCOUNT_NOT_FOUND')
    if (account.identityVersion !== person.identityVersion) reject('CHAT_IDENTITY_STALE')
    return account
  })
}

/** An old thread cannot be re-enabled by a different approval of the same pair. */
function stillAllowed(store: Store, room: Room): boolean {
  const [a, b] = room.memberIds
  const [first, second] = room.agentIds
  if (room.kind === 'direct') return friendship(store, a, b) === room.route
  if (room.kind === 'agent') {
    const relation = peerLink(store, first, second)
    return relation?.status === 'accepted' && relation.id === room.route
  }
  if (room.kind === 'ai' && b) return agentGrant(store, first, a, 'chat') === room.route
  return true
}

export function load(store: Store, roomId: string, now = Date.now()): Room | undefined {
  const room = store.get<Room>('chat.rooms', roomId)
  if (!room || !stillAllowed(store, room)) return undefined
  if (room.kind === 'ai' && room.members.length === 1) {
    // A rebuilt private identity cannot decrypt its predecessor's messages.
    // A deterministic new membership is stable across read-only refreshes;
    // the next write persists the new boundary without deleting old ciphertext.
    const self = room.members[0]
    const current = version(store, self.accountId)
    if (current < self.identityVersion) reject('CHAT_IDENTITY_STALE')
    if (current !== self.identityVersion) {
      room.revision += current - self.identityVersion
      self.membershipId = room.id + '-identity-' + current
      self.identityVersion = current
      self.start = room.lastSeq
      self.read = self.unread = self.noticeCount = 0
    }
  }
  // Expiry is checked even if a disconnected owner hasn't run a cleanup pass.
  // Revocation takes effect in every read path including receipt and file ACL.
  for (const m of [...room.members]) {
    if (!m.collaborationId) continue
    const grant = store.get<Collaboration>(grants, m.collaborationId)
    if (!grant || grant.status !== 'active' || !validGrant(store, grant, now)) remove(room, m)
  }
  return room
}

export function access(ctx: Context) {
  const { store, input, self, now } = ctx
  const room = load(store, text(input.conversationId), now) ?? reject('CHAT_FORBIDDEN')
  const viewer = room.members.find(m => m.accountId === self.accountId) ?? reject('CHAT_FORBIDDEN')
  if (!currentMember(store, room, viewer)) reject('CHAT_IDENTITY_STALE')
  if (input.membershipId !== undefined && input.membershipId !== viewer.membershipId) reject('CHAT_MEMBERSHIP_STALE')
  return { room, viewer }
}

export function checkRevision(room: Room, revision: unknown) {
  if (revision === undefined && room.revision === 1) return
  if (revision !== room.revision) reject('CHAT_REVISION_STALE')
}

export function owner(ctx: Context) {
  const result = access(ctx)
  const { room, viewer } = result
  if (room.ownerId !== viewer.accountId || !['project', 'task', 'group'].includes(room.kind)) reject('CHAT_FORBIDDEN')
  checkRevision(room, ctx.input.revision)
  return result
}

export function persist(ctx: Context, room: Room, broadcast = true) {
  ctx.store.set('chat.rooms', room.id, room)
  if (broadcast) for (const uid of room.memberIds) ctx.notify.add(uid)
}

function metadata(room: Room): ChatConversation {
  return {
    id: room.id, kind: room.kind, title: room.title, ownerId: room.ownerId,
    memberIds: room.memberIds, agentIds: room.agentIds,
    revision: room.revision, createdAt: room.createdAt, updatedAt: room.updatedAt, lastSeq: room.lastSeq,
    ...(room.parentId && { parentId: room.parentId }),
    ...(room.managerId && { managerId: room.managerId, managerRoleId: room.managerRoleId ?? room.managerId,
      managerGeneration: room.managerGeneration ?? 1 }),
    ...(room.creatorAgentId && { creatorAgentId: room.creatorAgentId }),
  }
}

/** Server-only ACL helpers. No private member cursors are exported. */
export function getConversation(store: Store, conversationId: string, now = Date.now()) {
  const room = load(store, conversationId, now)
  if (!room || !room.members.every(m => currentMember(store, room, m))) return undefined
  return metadata(room)
}

export function chatMembership(store: Store, conversationId: string, accountId: string, now = Date.now()) {
  const room = load(store, conversationId, now)
  const viewer = room?.members.find(m => m.accountId === accountId)
  if (!room || !viewer || !currentMember(store, room, viewer)) return undefined
  return { since: viewer.start + 1, revision: room.revision, membershipId: viewer.membershipId, asAgentId: viewer.asAgentId }
}

export function isMember(store: Store, conversationId: string, accountId: string, now = Date.now()): boolean {
  return !!chatMembership(store, conversationId, accountId, now)
}

export function view(room: Room, viewer: Member): ConversationView {
  const previousManagerIds = room.managerHistory?.filter(item => item.through > viewer.start).map(item => item.id)
  return {
    ...metadata(room),
    ...(previousManagerIds?.length && { previousManagerIds }),
    title: room.kind === 'direct' ? room.members.find(m => m !== viewer)!.username : room.title,
    members: room.members.map(({ accountId, username, asAgentId }) => ({
      accountId, username, ...(asAgentId && { asAgentId }),
    })),
    membershipId: viewer.membershipId,
    lastSeq: room.lastSeq - viewer.start, readSeq: viewer.read, unread: viewer.unread,
    archived: viewer.archived, unreadSubgroups: 0,
    ...(room.pinned && room.pinned.seq > viewer.start && { announcementId: room.pinned.messageId }),
    ...(viewer.asAgentId && { asAgentId: viewer.asAgentId }),
  }
}

export function listRooms(ctx: Context): ConversationView[] {
  const { store, self, now } = ctx
  const result = new Map<string, ConversationView>()
  for (const rid of indexed(store, 'rooms', self.accountId)) {
    const room = load(store, rid, now)
    const viewer = room?.members.find(m => m.accountId === self.accountId)
    if (!room || !viewer) continue
    const entry = view(room, viewer)
    if (['direct', 'group', 'project', 'task'].includes(room.kind)) {
      const stale = room.members.filter(m => !m.asAgentId && !currentMember(store, room, m))
      if (stale.length) entry.staleMemberIds = stale.map(m => m.accountId)
    }
    result.set(room.id, entry)
  }
  for (const conv of result.values()) {
    if (!conv.parentId || !conv.unread) continue
    const parent = result.get(conv.parentId)
    if (parent) parent.unreadSubgroups++
  }
  return [...result.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
}

function routeDetails(ctx: Context, kind: ChatKind, people: string[], bots: string[]) {
  const { store, self, input, now } = ctx
  const me = self.accountId
  const uids = new Set([me, ...people])
  let route: string | undefined
  let parent: Room | undefined
  let title = ''
  if (kind !== 'task' && input.parentId !== undefined) reject()
  if (kind === 'direct') {
    if (people.length !== 1 || bots.length) reject()
    route = friendship(store, me, people[0]) ?? reject('CHAT_FORBIDDEN')
  } else if (kind === 'ai') {
    if (bots.length !== 1 || people.length) reject()
    const profile = sharedAgent(store, bots[0], me)
    title = profile.name
    if (profile.ownerId !== me) {
      route = agentGrant(store, profile.id, me, 'chat') ?? reject('CHAT_FORBIDDEN')
      uids.add(profile.ownerId)
    }
  } else if (kind === 'agent') {
    if (bots.length !== 2 || people.length) reject()
    const profiles = bots.map(aid => agent(store, aid))
    const relation = peerLink(store, bots[0], bots[1])
    if (!profiles.some(a => a.ownerId === me) || relation?.status !== 'accepted') reject('CHAT_FORBIDDEN')
    for (const profile of profiles) uids.add(profile.ownerId)
    route = relation.id
    title = profiles.map(a => a.name).join(' · ')
  } else {
    title = text(input.title).trim()
    if (kind === 'task') {
      parent = load(store, text(input.parentId), now)
      if (!parent || parent.kind !== 'project' || parent.ownerId !== me) reject('CHAT_FORBIDDEN')
      const creator = parent.members.find(m => m.accountId === me)
      if (!creator || !currentMember(store, parent, creator)) reject('CHAT_IDENTITY_STALE')
    }
    for (const uid of people) if (!friendship(store, me, uid)) reject('CHAT_FORBIDDEN')
    if (kind === 'group' && bots.length) reject('CHAT_FORBIDDEN')
    for (const aid of bots) ownAgent(store, aid, me)
  }
  return { route, parent, title, uids: [...uids] }
}

/** The authenticated owner authorizes one creation with this exact audience.
 * routeDetails already requires friendship and ownership of every ordinary AI. */
function delegatedCreator(ctx: Context, parent: Room | undefined, uids: string[], bots: string[]) {
  const { input, store, session, now } = ctx
  if (input.creatorAgentId === undefined) {
    if (input.creatorConfirmed !== undefined || input.parentRevision !== undefined) reject()
    return
  }
  const creatorAgentId = text(input.creatorAgentId)
  text(input.requestId)
  if (!parent || input.creatorConfirmed !== true) reject('CHAT_FORBIDDEN')
  if (input.memoryHistory !== true) reject('CHAT_HISTORY_REQUIRED')
  if (input.parentRevision !== parent.revision) reject('CHAT_REVISION_STALE')
  const eligible = new Set(parent.agentIds)
  if (parent.managerId) eligible.delete(parent.managerId)
  for (const seat of parent.members) if (seat.asAgentId) eligible.delete(seat.asAgentId)
  if (!bots.includes(creatorAgentId) || bots.some(aid => !eligible.has(aid))) reject('CHAT_FORBIDDEN')
  for (const uid of uids) {
    const seat = parent.members.find(m => m.accountId === uid)
    if (!seat || seat.asAgentId || seat.collaborationId) reject('CHAT_FORBIDDEN')
    if (!currentMember(store, parent, seat)) reject('CHAT_IDENTITY_STALE')
  }
  // Respect a freeze without acquiring a lease or assigning any work.
  for (const target of [{ projectId: parent.id }, { agentId: creatorAgentId }]) {
    const { domain } = controlContext(store, target, session, now)
    if (frozen(domain)) reject('CHAT_PROJECT_BLOCKED')
  }
  return creatorAgentId
}

/** A built-in manager has no separate login, ownership transfer or public profile. */
export function createManagerCard(ctx: Context, owner: ChatContact) {
  const manager: ChatAgent = {
    id: id(), name: 'AI 管理员', role: '管理员', manager: true, shared: false,
    ownerId: owner.accountId, ownerName: owner.username, createdAt: ctx.now,
  }
  if (ctx.store.get('chat.agents', manager.id)) reject('CHAT_MANAGER_UNAVAILABLE')
  const expected = sum(manager)
  ctx.store.set('chat.agents', manager.id, manager)
  const ready = ctx.store.get<ChatAgent>('chat.agents', manager.id)
  if (!ready || sum(ready) !== expected) reject('CHAT_MANAGER_UNAVAILABLE')
  return ready
}

/** Manager and room always commit together, including delegated creation. */
function registerRoom(ctx: Context, room: Room, owner: ChatContact) {
  if (room.kind === 'project' || room.kind === 'task') {
    const manager = createManagerCard(ctx, owner)
    room.managerId = manager.id
    room.managerRoleId = manager.id
    room.managerGeneration = 1
    room.agentIds = [...room.agentIds, manager.id]
  }
  if (room.kind === 'project') room.taskIndex = 1
  if (room.kind === 'task') index(ctx.store, 'tasks', [room.parentId ?? reject('CHAT_FORBIDDEN')], room.id)
  persist(ctx, room)
  index(ctx.store, 'rooms', room.memberIds, room.id)
}

function create(ctx: Context) {
  const { input, self, store, now } = ctx
  const kind = text(input.kind) as ChatKind
  if (!['direct', 'ai', 'agent', 'group', 'project', 'task'].includes(kind)) reject()
  const people = ids(input.memberIds).filter(uid => uid !== self.accountId).sort()
  const bots = ids(input.agentIds).sort()
  const { route, parent, title, uids } = routeDetails(ctx, kind, people, bots)
  const parentId = parent?.id
  const creatorAgentId = delegatedCreator(ctx, parent, uids, bots)
  verifyPeers(store, self.accountId, uids)
  const fingerprint = [kind, title, parentId, people, bots,
    ...(creatorAgentId ? [creatorAgentId, input.parentRevision] : [])]
  const ref = once(ctx, 'create', fingerprint, () => {
    if (parentId && store.get(closedProjects, parentId)) reject('CHAT_PROJECT_BLOCKED')
    const routeKey = kind === 'direct' ? key(kind, route!)
      : kind === 'ai' ? key(kind, self.accountId, bots[0], route ?? '-')
        : kind === 'agent' ? key(kind, pair(bots[0], bots[1]), route!) : undefined
    if (routeKey) {
      const previous = store.get<string>('chat.routes', routeKey)
      if (previous) return previous
    }
    const room: Room = {
      id: id(), kind, title, ownerId: self.accountId, memberIds: uids, agentIds: bots,
      members: uids.map(uid => member(store, uid === self.accountId ? self : contact(store, uid), 0)),
      revision: 1, createdAt: now, updatedAt: now, lastSeq: 0,
      ...(route && { route }), ...(parentId && { parentId }),
      ...(creatorAgentId && { creatorAgentId }),
    }
    if (kind === 'ai' && room.members.length === 2) {
      room.members[1].asAgentId = bots[0]
    }
    registerRoom(ctx, room, self)
    if (routeKey) store.set('chat.routes', routeKey, room.id)
    return room.id
  })
  const room = load(store, ref, now) ?? reject('CHAT_FORBIDDEN')
  return view(room, room.members.find(m => m.accountId === self.accountId) ?? reject('CHAT_FORBIDDEN'))
}

const creatorRequests = 'chat.creatorRequests'
interface CreatorRequest {
  parentId: string
  snapshot: string
  terms: string
}

/** Read the parent's freeze state without giving an external caller a parent
 * membership or impersonating its owner. Never return this snapshot to a peer. */
function creatorSnapshot(store: Store, parent: Room, requesterId: string) {
  const seat = parent.members.find(m => m.accountId === requesterId)
  if (parent.ownerId !== requesterId || parent.kind !== 'project' || !seat || seat.asAgentId ||
      seat.collaborationId || !currentMember(store, parent, seat)) reject('CHAT_FORBIDDEN')
  currentAudience(store, parent)
  const domain = store.get<Domain>(domains, key('project', parent.id))
  if (store.get(closedProjects, parent.id) || (domain && (domain.id !== parent.id || domain.kind !== 'project' ||
      domain.ownerId !== requesterId || domain.parentId || frozen(domain)))) reject('CHAT_PROJECT_BLOCKED')
  return sum([parent.id, parent.revision, seat.membershipId, parent.lastSeq, domain?.revision ?? 0])
}

function exactFields(ctx: Context, allowed: string[]) {
  if (Object.keys(ctx.input).some(k => !allowed.includes(k))) reject()
}

/** Reserve a fresh target ID, never a room, membership or standing consent.
 * Only the authenticated human owner may offer the task and pay for it. */
function requestCreator(ctx: Context) {
  const { input, store, self, now } = ctx
  exactFields(ctx, ['conversationId', 'membershipId', 'revision', 'expectedLastSeq', 'title', 'agentId',
    'requestId', 'creatorConfirmed', 'invite', 'memoryHistory', 'materials', 'payment', 'payerId',
    'taskId', 'modelId', 'materialVersion', 'expiresAt'])
  text(input.requestId)
  const { room: parent, viewer } = owner(ctx)
  if (input.revision !== parent.revision || input.membershipId !== viewer.membershipId ||
      input.expectedLastSeq !== parent.lastSeq - viewer.start) reject('CHAT_REVISION_STALE')
  const snapshot = creatorSnapshot(store, parent, self.accountId)
  if (input.creatorConfirmed !== true || input.invite !== true || input.memoryHistory !== true ||
      input.materials !== true || input.payment !== true) reject('CHAT_APPROVAL_REQUIRED')
  const card = sharedAgent(store, text(input.agentId), self.accountId)
  if (card.ownerId === self.accountId || input.payerId !== self.accountId) reject('CHAT_FORBIDDEN')
  verifyPeers(store, self.accountId, [card.ownerId])
  const expiresAt = number(input.expiresAt)
  if (expiresAt <= now) reject('CHAT_GRANT_EXPIRED')
  const terms = {
    taskCreation: { title: text(input.title).trim() }, agentId: card.id, ownerId: card.ownerId,
    requesterId: self.accountId, payerId: self.accountId, taskId: text(input.taskId),
    modelId: text(input.modelId), materialVersion: text(input.materialVersion), expiresAt,
  }
  const ref = once(ctx, 'requestCreator', [snapshot, terms], () => {
    const grant: Collaboration = {
      ...terms, id: id(), conversationId: id(), createdAt: now, revision: 1, duration: 'once', status: 'pending',
      approvals: { invite: true, cooperate: false, memoryHistory: true, materials: true, payment: true },
    }
    const parties = [grant.requesterId, grant.ownerId]
    store.set(grants, grant.id, grant)
    store.set(creatorRequests, grant.id, { parentId: parent.id, snapshot, terms: sum(grant) })
    bindIdentities(store, grant.id, parties)
    index(store, 'collaborations', parties, grant.id)
    ctx.notify.add(grant.requesterId).add(grant.ownerId)
    return grant.id
  })
  const grant = store.get<Collaboration>(grants, ref)
  if (!grant || !validGrant(store, grant, now)) reject('CHAT_GRANT_STALE')
  return grant
}

/** The agent's owner accepts this immutable offer. A separate request ID
 * cannot consume it again, and an old receipt cannot restore a removed seat. */
function startTask(ctx: Context) {
  const { input, store, self, session, now } = ctx
  exactFields(ctx, ['id', 'requestId', 'creatorAgentId', 'cooperate', 'creatorConfirmed'])
  text(input.requestId)
  if (input.cooperate !== true || input.creatorConfirmed !== true) reject('CHAT_APPROVAL_REQUIRED')
  const ref = text(input.id)
  const offer = store.get<CreatorRequest>(creatorRequests, ref)
  const grant = store.get<Collaboration>(grants, ref)
  if (!offer || !grant?.taskCreation || grant.id !== ref || grant.ownerId !== self.accountId ||
      grant.agentId !== input.creatorAgentId || grant.requesterId === self.accountId) reject('CHAT_FORBIDDEN')
  if (!validGrant(store, grant, now) || (grant.status !== 'pending' && grant.status !== 'active')) reject('CHAT_GRANT_STALE')
  const { title } = grant.taskCreation
  const target = once(ctx, 'startTask', [ref, grant.agentId], () => {
    if (grant.status !== 'pending' || sum(grant) !== offer.terms ||
        store.get('chat.rooms', grant.conversationId)) reject('CHAT_GRANT_STALE')
    const parent = load(store, offer.parentId, now) ?? reject('CHAT_FORBIDDEN')
    if (creatorSnapshot(store, parent, grant.requesterId) !== offer.snapshot) reject('CHAT_REVISION_STALE')
    const card = sharedAgent(store, grant.agentId, grant.requesterId)
    if (card.ownerId !== self.accountId) reject('CHAT_FORBIDDEN')
    verifyPeers(store, self.accountId, [grant.requesterId])
    verifyPeers(store, grant.requesterId, [self.accountId])
    if (frozen(controlContext(store, { agentId: card.id }, session, now).domain)) reject('CHAT_PROJECT_BLOCKED')
    const human = contact(store, grant.requesterId)
    const room: Room = {
      id: grant.conversationId, kind: 'task', parentId: parent.id, title, ownerId: human.accountId,
      creatorAgentId: card.id, agentIds: [card.id], memberIds: [human.accountId, self.accountId],
      members: [member(store, human, 0), { ...member(store, self, 0), asAgentId: card.id, collaborationId: ref }],
      revision: 1, createdAt: now, updatedAt: now, lastSeq: 0,
    }
    grant.approvals.cooperate = true
    grant.status = 'active'
    store.set(grants, ref, grant)
    registerRoom(ctx, room, human)
    return room.id
  })
  const room = load(store, target, now) ?? reject('CHAT_FORBIDDEN')
  const viewer = room.members.find(m => m.accountId === self.accountId && m.collaborationId === ref)
  if (!viewer || viewer.asAgentId !== grant.agentId || !currentMember(store, room, viewer)) reject('CHAT_FORBIDDEN')
  return view(room, viewer)
}

export function remove(room: Room, target: Member) {
  room.members = room.members.filter(m => m.accountId !== target.accountId)
  room.memberIds = room.memberIds.filter(uid => uid !== target.accountId)
  room.agentIds = room.agentIds.filter(aid => aid !== target.asAgentId)
  room.revision++
}

function invite(ctx: Context, kick: boolean) {
  const { store, input, self, notify } = ctx
  const { room, viewer } = owner(ctx)
  if (input.agentId !== undefined) {
    if (room.kind === 'group') reject('CHAT_FORBIDDEN')
    const card = ownAgent(store, text(input.agentId), self.accountId)
    if (kick === room.agentIds.includes(card.id)) {
      room.agentIds = kick ? room.agentIds.filter(aid => aid !== card.id) : [...room.agentIds, card.id]
      room.revision++
    }
  } else {
    const uid = text(input.accountId)
    if (uid === self.accountId) reject('CHAT_FORBIDDEN')
    const m = room.members.find(item => item.accountId === uid)
    if (m?.asAgentId) reject('CHAT_COLLABORATION_REQUIRED')
    if (kick && m) {
      remove(room, m)
      index(store, 'rooms', [uid], room.id, true)
      notify.add(uid)
    } else if (!kick && !m) {
      if (!friendship(store, self.accountId, uid)) reject('CHAT_FORBIDDEN')
      if (room.kind !== 'group' && input.memoryHistory !== true) reject('CHAT_HISTORY_REQUIRED')
      verifyPeers(store, self.accountId, [uid])
      room.members.push(member(store, contact(store, uid), room.lastSeq))
      room.memberIds.push(uid)
      room.revision++
      index(store, 'rooms', [uid], room.id)
    }
  }
  persist(ctx, room)
  return view(room, viewer)
}

/** Rebuilding an identity is not a password change. The trusted counterparty
 * confirms the new key and re-grants future access without exposing old data. */
function renew(ctx: Context) {
  const { store, self, input, now } = ctx
  const room = load(store, text(input.conversationId), now) ?? reject('CHAT_FORBIDDEN')
  const target = room.members.find(m => m.accountId === text(input.accountId))
  const actor = room.members.find(m => m.accountId === self.accountId)
  if (!target || !actor || target.asAgentId || actor.asAgentId || currentMember(store, room, target)) reject('CHAT_FORBIDDEN')
  if (room.kind === 'direct') {
    if (actor === target) reject('CHAT_FORBIDDEN')
  } else if (!['group', 'project', 'task'].includes(room.kind) || actor.accountId !== room.ownerId) reject('CHAT_FORBIDDEN')
  checkRevision(room, input.revision)
  if (input.identityVersion !== version(store, target.accountId) || input.confirmed !== true) reject('CHAT_IDENTITY_STALE')
  if (['project', 'task'].includes(room.kind) && input.memoryHistory !== true) reject('CHAT_HISTORY_REQUIRED')
  if (target.accountId === room.ownerId && room.kind !== 'direct') {
    for (const person of room.members) verifyPeers(store, person.accountId, [target.accountId])
  } else {
    if (!currentMember(store, room, actor)) reject('CHAT_IDENTITY_STALE')
    verifyPeers(store, actor.accountId, [target.accountId])
  }
  Object.assign(target, member(store, target, room.lastSeq))
  room.revision++
  persist(ctx, room)
  return view(room, actor)
}

function archive(ctx: Context) {
  const { room, viewer } = access(ctx)
  viewer.archived = flag(ctx.input.archived)
  persist(ctx, room, false)
  ctx.notify.add(viewer.accountId)
  return view(room, viewer)
}

/** Pin an authorized encrypted message. Never duplicate the cleartext into
 * room metadata or disclose a hidden source to a later member. */
function announce(ctx: Context) {
  const { room, viewer } = owner(ctx)
  const messageId = ctx.input.messageId === null ? null : text(ctx.input.messageId)
  once(ctx, 'announce', [room.id, room.revision, messageId], () => {
    if (messageId === null) delete room.pinned
    else {
      const seq = ctx.store.get<number>('chat.messageSeq', key(room.id, messageId))
      if (!seq || seq <= viewer.start) reject('CHAT_FORBIDDEN')
      room.pinned = { messageId, seq }
    }
    persist(ctx, room)
    return room.id
  })
  return view(room, viewer)
}

/** Per-account encrypted synchronization channel, never shown in chat lists. */
function privateArchive(ctx: Context) {
  const { store, self, now } = ctx
  const previous = store.get<string>('chat.private', self.accountId)
  if (previous) {
    const room = load(store, previous, now)
    if (!room?.privateArchive || room.ownerId !== self.accountId) reject('CHAT_HISTORY_GAP')
    return view(room, room.members[0])
  }
  const room: Room = {
    id: id(), kind: 'ai', privateArchive: true, title: '个人归档', ownerId: self.accountId,
    members: [member(store, self, 0)], memberIds: [self.accountId], agentIds: [],
    revision: 1, lastSeq: 0, createdAt: now, updatedAt: now,
  }
  persist(ctx, room, false)
  store.set('chat.private', self.accountId, room.id)
  return view(room, room.members[0])
}

export function rooms(ctx: Context, action: string) {
  switch (action) {
    case 'chat.private': return privateArchive(ctx)
    case 'chat.announce': return announce(ctx)
    case 'chat.renewMember': return renew(ctx)
    case 'chat.create': return create(ctx)
    case 'chat.requestCreator': return requestCreator(ctx)
    case 'chat.startTask': return startTask(ctx)
    case 'chat.invite': return invite(ctx, false)
    case 'chat.remove': return invite(ctx, true)
    case 'chat.archive': return archive(ctx)
    case 'chat.room': {
      const { room, viewer } = access(ctx)
      return view(room, viewer)
    }
    default: return reject('CHAT_UNKNOWN_ACTION')
  }
}

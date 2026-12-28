import type { Store } from '../../kernel/store/index.ts'
import { bindAttachments } from '../files/bindings.ts'
import { agent } from './contacts.ts'
import { verifyEnvelope } from './envelope.ts'
import { checkManagerSender } from './manager.ts'
import { bindPartnerReply } from './partners.ts'
import { bindRelayOffer, bindRelayReply } from './relay.ts'
import { access, chatMembership, checkRevision, currentAudience, load, persist, view, type Member, type Room } from './rooms.ts'
import { verifyPeers } from './identity.ts'
import { id, ids, key, number, reject, text, type Context } from './shared.ts'
import type { ChatMessage, ChatPage } from './types.ts'

const bucket = (room: string) => key('chat.messages', room)
// The sender's outbox is account scoped. Reusing a pending id in a different
// conversation must never silently publish a second copy to a new audience.
const receiptKey = (uid: string, cid: string) => key(uid, cid)
interface Receipt { roomId: string, seq: number }

export function canReadMessage(store: Store, conversationId: string, accountId: string, messageId: string, now = Date.now()) {
  const viewer = chatMembership(store, conversationId, accountId, now)
  const seq = store.get<number>('chat.messageSeq', key(conversationId, messageId))
  return !!viewer && seq !== undefined && seq >= viewer.since
}

function message(store: Store, roomId: string, seq: number) {
  return store.get<ChatMessage>(bucket(roomId), String(seq)) ?? reject('CHAT_HISTORY_GAP')
}

/** Metadata only. Each desk independently verifies the signed plaintext. */
export function projectReply(store: Store, roomId: string, revision: number, now: number,
  ownerId: string, authorId: string, taskId: string, replyId: string) {
  const matches = (id: string, sender: string, viewer: string, replyTo?: string) => {
    const seq = store.get<number>('chat.messageSeq', key(roomId, id))
    if (!seq || !canReadMessage(store, roomId, viewer, id, now)) return false
    const row = message(store, roomId, seq)
    return row.id === id && row.conversationId === roomId && row.revision === revision &&
      row.senderId === sender && row.mode === 'message' && !row.agentId && !row.attachmentIds?.length &&
      (!replyTo || row.replyTo === replyTo)
  }
  return matches(taskId, ownerId, authorId) && matches(replyId, authorId, ownerId, taskId)
}

function visible(store: Store, msg: ChatMessage, viewer: Member): ChatMessage {
  if (msg.seq <= viewer.start) reject('CHAT_FORBIDDEN')
  const result = { ...msg, seq: msg.seq - viewer.start }
  if (msg.replyTo) {
    const seq = store.get<number>('chat.messageSeq', key(msg.conversationId, msg.replyTo))
    if (!seq || seq <= viewer.start) delete result.replyTo
  }
  return result
}

function page(ctx: Context): ChatPage {
  const { store, input } = ctx
  const { room, viewer } = access(ctx)
  const end = room.lastSeq - viewer.start
  const limit = number(input.limit ?? 50, 200)
  if (!limit) reject()
  let next = number(input.after ?? 0, end)
  const messages: ChatMessage[] = []
  let bytes = 0
  while (next < end && messages.length < limit) {
    const msg = message(store, room.id, viewer.start + next + 1)
    bytes += Buffer.byteLength(msg.ciphertext)
    if (bytes > 2 * 1024 * 1024 && messages.length) break
    messages.push(visible(store, msg, viewer))
    next++
  }
  return { messages, next, hasMore: next < end, membershipId: viewer.membershipId, revision: room.revision }
}

function receipt(ctx: Context): ChatMessage | null {
  const { store, input } = ctx
  const { room, viewer } = access(ctx)
  const ref = store.get<Receipt>('chat.receipts', receiptKey(viewer.accountId, text(input.clientId)))
  if (!ref || ref.roomId !== room.id || ref.seq <= viewer.start) return null
  return visible(store, message(store, room.id, ref.seq), viewer)
}

function author(ctx: Context, room: Room, viewer: Member, agentId?: string): string {
  if (!agentId) {
    if (viewer.asAgentId || room.kind === 'agent' ||
        (room.kind === 'ai' && room.ownerId !== viewer.accountId)) reject('CHAT_FORBIDDEN')
    return ctx.self.username
  }
  if (!room.agentIds.includes(agentId) || (viewer.asAgentId && viewer.asAgentId !== agentId)) reject('CHAT_FORBIDDEN')
  const card = agent(ctx.store, agentId)
  if (card.ownerId !== viewer.accountId || (card.manager &&
    (room.managerId !== agentId || viewer.accountId !== room.ownerId || viewer.asAgentId || card.shared))) {
    reject('CHAT_FORBIDDEN')
  }
  if (card.manager) checkManagerSender(ctx, room)
  return card.name
}

/** Only opaque client envelopes are stored. Never copy arbitrary renderer data
 * (including embedded commands, tokens and the original source) into a row. */
function encrypted(input: Record<string, unknown>): string {
  const bytes = input.ciphertext
  if (input.text !== undefined || input.body !== undefined || input.plaintext !== undefined ||
      typeof bytes !== 'string' || bytes.length > 512 * 1024 ||
      !/^[a-zA-Z0-9_-]+$/.test(bytes)) reject('CHAT_CIPHERTEXT_REQUIRED')
  return bytes
}

function unarchiveParent(ctx: Context, room: Room) {
  if (!room.parentId) return
  const parent = load(ctx.store, room.parentId, ctx.now)
  if (!parent) return
  let changed = false
  for (const person of parent.members) {
    if (person.archived && room.memberIds.includes(person.accountId)) {
      person.archived = false
      changed = true
    }
  }
  if (changed) persist(ctx, parent, false)
}

// A delayed read can be millions of messages behind the current end. Store
// just the notification rule and periodic ranks, so partial reads never scan
// the ciphertext history. false = nobody, null = everybody, ID = except self.
type Rule = string | null | false
interface NoticeBlock { events: Rule[], ranks: Record<string, number> }
const blockSize = 128
const noticeBucket = (room: Room) => key('chat.notices', room.id)
const counts = (rule: Rule, uid: string) => rule !== false && rule !== uid

function updateNotices(store: Store, room: Room, msg: ChatMessage) {
  const rule = msg.mode === 'history' ? false : msg.agentId ? null : msg.senderId
  const tail = room.noticeTail ??= []
  tail.push(rule)
  for (const participant of room.members) {
    if (msg.mode !== 'history') participant.archived = false
    if (counts(rule, participant.accountId)) {
      participant.unread++
      participant.noticeCount++
    }
  }
  if (tail.length === blockSize) {
    const ranks = Object.fromEntries(room.members.map(m => [m.membershipId, m.noticeCount]))
    store.set<NoticeBlock>(noticeBucket(room), String(room.lastSeq), { events: tail, ranks })
    room.noticeTail = []
  }
}

function unreadAfter(store: Store, room: Room, viewer: Member, seq: number) {
  const at = viewer.start + seq
  if (at === room.lastSeq) return 0
  const end = Math.ceil(at / blockSize) * blockSize
  const complete = end <= room.lastSeq
  const block = complete ? store.get<NoticeBlock>(noticeBucket(room), String(end)) : undefined
  const events = complete ? block?.events : room.noticeTail
  const rank = complete ? block?.ranks[viewer.membershipId] : viewer.noticeCount
  if (rank === undefined || !events) reject('CHAT_HISTORY_GAP')
  const newer = events.slice(at - (end - blockSize)).filter(rule => counts(rule, viewer.accountId))
  return viewer.noticeCount - rank + newer.length
}

function send(ctx: Context, mode: ChatMessage['mode']) {
  const { store, input, now } = ctx
  const { room, viewer } = access(ctx)
  if (room.privateArchive && mode !== 'history') reject('CHAT_FORBIDDEN')
  if (mode === 'history' && (room.kind !== 'ai' || room.memberIds.length !== 1)) reject('CHAT_FORBIDDEN')
  const clientId = text(input.clientId)
  const ciphertext = encrypted(input)
  const agentId = input.agentId === undefined ? undefined : text(input.agentId)
  const replyTo = input.replyTo === undefined ? undefined : text(input.replyTo)
  const attachmentIds = ids(input.attachmentIds)
  if ((attachmentIds.length && mode !== 'message') || attachmentIds.length > 32 ||
      (Array.isArray(input.attachmentIds) && attachmentIds.length !== input.attachmentIds.length)) reject()
  const revision = input.expectedRevision ?? input.revision
  if (input.revision !== undefined && input.revision !== revision) reject('CHAT_REVISION_STALE')
  const rid = receiptKey(viewer.accountId, clientId)
  const previous = store.get<Receipt>('chat.receipts', rid)
  if (previous !== undefined) {
    if (previous.roomId !== room.id || previous.seq <= viewer.start) reject('CHAT_MESSAGE_CONFLICT')
    const old = message(store, room.id, previous.seq)
    if (old.ciphertext !== ciphertext || old.agentId !== agentId ||
        old.replyTo !== replyTo || old.mode !== mode ||
        JSON.stringify(attachmentIds) !== JSON.stringify(old.attachmentIds ?? []) ||
        (revision !== undefined && old.revision !== revision)) reject('CHAT_MESSAGE_CONFLICT')
    bindRelayOffer(ctx, room, old, true)
    return visible(store, old, viewer)
  }
  checkRevision(room, revision)
  const audience = currentAudience(store, room)
  verifyPeers(store, viewer.accountId, room.members.filter(m => m.identityVersion > 1).map(m => m.accountId))
  if (input.recipientIds !== undefined) {
    const recipients = ids(input.recipientIds, room.memberIds.length)
    if (recipients.length !== room.memberIds.length || !room.memberIds.every(uid => recipients.includes(uid))) {
      reject('CHAT_RECIPIENTS_STALE')
    }
  }
  const senderName = author(ctx, room, viewer, agentId)
  if (replyTo && !canReadMessage(store, room.id, viewer.accountId, replyTo, now)) reject('CHAT_REPLY_FORBIDDEN')
  if (mode === 'forward') {
    // Forwarding a summary never grants access to the original conversation.
    const from = text(input.sourceConversationId)
    const sourceId = text(input.sourceMessageId)
    const seq = store.get<number>('chat.messageSeq', key(from, sourceId))
    if (!seq || !canReadMessage(store, from, viewer.accountId, sourceId, now) ||
        message(store, from, seq).senderId !== viewer.accountId || input.confirmDisclosure !== true) reject('CHAT_FORBIDDEN')
  }
  const msg: ChatMessage = {
    id: id(), conversationId: room.id, senderId: viewer.accountId, senderName, clientId, ciphertext,
    seq: ++room.lastSeq, revision: room.revision, mode, createdAt: now,
    ...(agentId && { agentId }), ...(replyTo && { replyTo }),
    ...(attachmentIds.length && { attachmentIds }),
  }
  verifyEnvelope(msg, audience)
  // Attribute only the first accepted upload. Ordinary AI history also uses
  // this action, and neither the request nor its encrypted data proves a device.
  if (room.privateArchive && mode === 'history') msg.senderDeviceId = ctx.session.deviceId
  bindRelayOffer(ctx, room, msg)
  const partner = bindPartnerReply(ctx, msg)
  if (partner) bindRelayReply(ctx, partner)
  if (attachmentIds.length) bindAttachments(store, {
    accountId: viewer.accountId, conversationId: room.id, messageId: msg.id, revision: room.revision,
  }, attachmentIds)
  room.updatedAt = now
  updateNotices(store, room, msg)
  store.set(bucket(room.id), String(msg.seq), msg)
  store.set('chat.messageSeq', key(room.id, msg.id), msg.seq)
  store.set('chat.receipts', rid, { roomId: room.id, seq: msg.seq })
  persist(ctx, room)
  if (mode !== 'history') unarchiveParent(ctx, room)
  return visible(store, msg, viewer)
}

/** Account read state and per-device delivery state are separate high water marks. */
function mark(ctx: Context, read: boolean) {
  const { input, store, session } = ctx
  const { room, viewer } = access(ctx)
  const end = room.lastSeq - viewer.start
  const seq = number(input.seq, end)
  if (!read) {
    const ref = key(viewer.membershipId, session.deviceId)
    const current = store.get<number>('chat.received', ref) ?? 0
    if (seq > current) store.set('chat.received', ref, seq)
    return { received: Math.max(current, seq), membershipId: viewer.membershipId }
  }
  if (seq > viewer.read) {
    viewer.unread = unreadAfter(store, room, viewer, seq)
    viewer.read = seq
    persist(ctx, room, false)
    ctx.notify.add(viewer.accountId)
  }
  return view(room, viewer)
}

export function timeline(ctx: Context, action: string) {
  switch (action) {
    case 'chat.messages': return page(ctx)
    case 'chat.receipt': return receipt(ctx)
    case 'chat.send': return send(ctx, 'message')
    case 'chat.forward': return send(ctx, 'forward')
    case 'chat.archiveHistory': return send(ctx, 'history')
    case 'chat.read': return mark(ctx, true)
    case 'chat.received': return mark(ctx, false)
    default: return reject('CHAT_UNKNOWN_ACTION')
  }
}

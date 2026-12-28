import { createHash, randomUUID } from 'node:crypto'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type {
  ChatMessage, ChatPage, ChatState, ConversationView,
} from '../../cloud/chat/types.ts'
import { verifyEnvelope } from '../../cloud/chat/envelope.ts'
import { fileCopyMessage, type FileCopyRoute, type FileCopyWire } from '../../cloud/control/file-copy.ts'
import { relayAudience, relayMessage, type RelayKind, type RelayRoute, type RelayWire } from '../../cloud/chat/relay-contract.ts'
import { AccountClient, codeOf, type Ready } from './account.ts'
import { checkAttachmentIds, decryptMessage, encryptMessage, senderVersion, type ContactKey } from './envelope.ts'
import { checkRelayText, disclosureRoute, hasRelay } from './relay.ts'
import type { PlainMessage, SendOptions } from './types.ts'
export type * from './types.ts'

interface Grant {
  membershipId: string
  revision: number
  cursor: number
  highest: number
  read: number
  acknowledged: number
  privateAgentId?: string
}
interface Pending {
  message: PlainMessage
  /** The caller must recheck its private revision before retrying this upload. */
  manualReplay?: true
  /** Local attempt only. Retries still use exactly the same clientId and signed bytes. */
  attempt?: number
  membershipId?: string
  expectedRevision?: number
  wire?: Record<string, unknown>
  forwarding?: { sourceConversationId: string; sourceMessageId: string; confirmDisclosure: true }
}
interface PrivateRecord { id: string; text: string; data?: unknown; authoredAt: number }
interface OfflineAnswer {
  id: string
  conversationId: string
  agentId: string
  question: string
  answer: string
  authoredAt: number
  membershipId: string
  revision: number
}
interface Cached { hash: string; message: PlainMessage }
const pageSize = 100
const namespace = (a: Ready, name: string, room = '') =>
  JSON.stringify(['app.sync', a.session.deviceId, a.session.identityVersion, name, room])
const knownRejection = (e: unknown) => /^(?:CHAT_|FILES_|AUTH_|SYNC_|CLOUD_INVALID)/.test(codeOf(e))
const pendingStatus = (msg: PlainMessage) => msg.status !== 'sent'
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const operationId = (senderId: string, clientId: string) => JSON.stringify([senderId, clientId])
const own = (a: Ready, msg: PlainMessage) => a.session.accountId === msg.senderId
const sameDraft = (a: PlainMessage, b: PlainMessage) =>
  a.conversationId === b.conversationId && a.mode === b.mode && a.agentId === b.agentId &&
  a.text === b.text && a.replyTo === b.replyTo && isDeepStrictEqual(a.data, b.data) &&
  isDeepStrictEqual(a.attachmentIds ?? [], b.attachmentIds ?? [])

/**
 * End-to-end chat transport for a single signed-in desktop. Only this layer
 * releases chat envelopes. A history upload never enters a live task route.
 */
export class SyncClient extends AccountClient {
  readonly #visible = new Map<string, string>()
  readonly #announcements = new Map<string, { id: string; membershipId: string; seq?: number }>()
  readonly #operations = new Map<string, Promise<PlainMessage>>()
  #privateId?: string
  #readEpoch = 0
  #directoryVersion = 0
  readonly #directoryReads = new WeakMap<ChatState, number>()
  protected override onClose() {
    this.#visible.clear()
    this.#announcements.clear()
    this.#operations.clear()
    this.#privateId = undefined
    this.#readEpoch++
    this.#directoryVersion++
  }
  protected override onDenied(action: string, input: Record<string, unknown>, code: string) {
    const rid = input.conversationId
    if (typeof rid !== 'string' ||
      !['chat.room', 'chat.messages', 'chat.read', 'chat.received', 'chat.receipt'].includes(action)) return
    if (['CHAT_FORBIDDEN', 'CHAT_IDENTITY_STALE', 'CHAT_MEMBERSHIP_STALE'].includes(code)) {
      // A delayed receipt can reject the old admission after a fresh directory
      // has already authorized a different one in this same room.
      const current = this.#visible.get(rid)
      if (code === 'CHAT_MEMBERSHIP_STALE' && current && typeof input.membershipId === 'string' &&
          input.membershipId !== current) return
      // A receipt may be the first indication that membership changed during
      // a page download. Immediately remove local access before any UI refresh.
      this.#visible.delete(rid)
      this.#announcements.delete(rid)
      this.#readEpoch++
    }
  }

  #grant(a: Ready, rid: string) {
    return this.getLocal<Grant>(a, namespace(a, 'grants'), rid)
  }
  #drop(a: Ready, rid: string) {
    const cache = namespace(a, 'messages', rid)
    a.store.transaction(() => {
      for (const key of this.keys(a, cache)) {
        const { message } = this.getLocal<Cached>(a, cache, key)!
        if (own(a, message)) a.store.delete(namespace(a, 'sent'), message.clientId)
        a.store.delete(namespace(a, 'seen', rid), operationId(message.senderId, message.clientId))
        a.store.delete(cache, key)
      }
      a.store.delete(namespace(a, 'grants'), rid)
    })
    this.#visible.delete(rid)
    this.#announcements.delete(rid)
  }
  #authorize(a: Ready, room: ConversationView) {
    this.check(a)
    if (!room.id || !room.memberIds.includes(a.session.accountId) || !room.membershipId) {
      throw new Error('SYNC_ROOM_FORBIDDEN')
    }
    let grant = this.#grant(a, room.id)
    if (grant && grant.revision > room.revision) throw new Error('SYNC_STALE_ROOM')
    if (grant && room.membershipId !== grant.membershipId) {
      this.#drop(a, room.id)
      grant = undefined
    }
    const next: Grant = { revision: room.revision, membershipId: room.membershipId,
      cursor: grant?.cursor ?? 0, read: Math.max(grant?.read ?? 0, room.readSeq),
      highest: grant?.highest ?? grant?.cursor ?? 0,
      ...(room.kind === 'ai' && room.memberIds.length === 1 && room.ownerId === a.session.accountId &&
       room.agentIds.length === 1 && { privateAgentId: room.agentIds[0] }),
      acknowledged: grant?.acknowledged ?? 0 }
    if (!isDeepStrictEqual(grant, next)) this.setLocal(a, namespace(a, 'grants'), room.id, next)
    this.#visible.set(room.id, room.membershipId)
    const pin = this.#announcements.get(room.id)
    if (!room.announcementId || room.staleMemberIds?.includes(a.session.accountId)) {
      this.#announcements.delete(room.id)
    } else if (pin?.id !== room.announcementId || pin.membershipId !== room.membershipId) {
      this.#announcements.set(room.id, { id: room.announcementId, membershipId: room.membershipId })
    }
    return room
  }
  /** A host can discard a directory projection overtaken by a confirmed write. */
  get directoryVersion() { return this.#directoryVersion }
  currentDirectory(state: ChatState) {
    return this.#directoryReads.get(state) === this.#directoryVersion
  }

  /** Only use the fresh server response to a room mutation. A receipt says
   * nothing about other rooms, so it must never replace the whole directory. */
  adoptRoomReceipt(room: ConversationView) {
    const confirmed = this.#authorize(this.ready(), room)
    this.#directoryVersion++
    return confirmed
  }

  /** Only call with a fresh authoritative state, never a renderer snapshot. */
  adoptState(state: ChatState) {
    const a = this.ready()
    this.#privateId ??= this.getLocal<string>(a, namespace(a, 'account'), 'private')
    const ids = new Set(state.conversations.map(r => r.id))
    this.#readEpoch++
    for (const rid of this.keys(a, namespace(a, 'grants'))) {
      if (!ids.has(rid) && rid !== this.#privateId) this.#drop(a, rid)
    }
    for (const room of state.conversations) this.#authorize(a, room)
  }
  async #room(a: Ready, rid: string) {
    const epoch = this.#readEpoch
    try {
      const room = await this.remote<ConversationView>(a, 'chat.room', { conversationId: rid })
      this.check(a)
      if (room.id !== rid || (epoch !== this.#readEpoch && !this.#visible.has(rid))) {
        throw new Error('SYNC_STALE_ROOM')
      }
      return this.#authorize(a, room)
    } catch (error) {
      if (codeOf(error) === 'CHAT_FORBIDDEN') {
        this.check(a)
        this.#drop(a, rid)
      }
      throw error
    }
  }
  #assertRoom(a: Ready, room: ConversationView) {
    this.check(a)
    const now = this.#grant(a, room.id)
    if (!this.#visible.has(room.id) || !now || now.revision !== room.revision ||
        now.membershipId !== room.membershipId) throw new Error('SYNC_STALE_ROOM')
    return now
  }
  #cache(a: Ready, room: ConversationView, records: Cached[]) {
    const rid = room.id
    const messages = namespace(a, 'messages', rid)
    const sent = namespace(a, 'sent')
    const queue = namespace(a, 'pending')
    const seen = namespace(a, 'seen', rid)
    a.store.transaction(() => {
      const g = this.#assertRoom(a, room)
      for (const row of records) {
        const item = row.message
        if (item.conversationId !== rid || !item.id || !Number.isSafeInteger(item.seq) || item.seq < 1 ||
          item.revision > g.revision) throw new Error('SYNC_INVALID_RECEIPT')
        const id = String(item.seq)
        const operation = operationId(item.senderId, item.clientId)
        const accepted = this.getLocal<number>(a, seen, operation)
        if (accepted !== undefined && accepted !== item.seq) throw new Error('SYNC_SEQUENCE_CONFLICT')
        if (accepted === undefined) this.setLocal(a, seen, operation, item.seq)
        const previous = this.getLocal<Cached>(a, messages, id)
        if (previous && (previous.hash !== row.hash || previous.message.id !== item.id)) {
          throw new Error('SYNC_SEQUENCE_CONFLICT')
        }
        if (!previous) this.setLocal(a, messages, id, row)
        g.highest = Math.max(g.highest, item.seq)
        if (!own(a, item)) continue
        const pending = this.getLocal<Pending>(a, queue, item.clientId)
        if (pending?.wire && hash(String(pending.wire.ciphertext)) !== row.hash) {
          throw new Error('SYNC_RECEIPT_CONFLICT')
        }
        if (pending && !sameDraft(item, pending.message)) throw new Error('SYNC_CLIENT_ID_CONFLICT')
        const existing = this.getLocal<{ rid: string; seq: number }>(a, sent, item.clientId)
        if (existing && (existing.rid !== rid || existing.seq !== item.seq)) throw new Error('SYNC_CLIENT_ID_CONFLICT')
        this.setLocal(a, sent, item.clientId, { rid, seq: item.seq })
        a.store.delete(queue, item.clientId)
        if (item.mode === 'history') a.store.delete(namespace(a, 'archive'), item.clientId)
      }
      // Never adopt a page's watermark when a sequence is absent. Store arrivals
      // beyond a gap, then fold them into the cursor after the missing row arrives.
      while (a.store.get(messages, String(g.cursor + 1)) !== undefined) g.cursor++
      this.setLocal(a, namespace(a, 'grants'), rid, g)
    })
    const pin = this.#announcements.get(rid)
    if (pin && !pin.seq) {
      const match = records.find(row => row.message.id === pin.id)
      if (match) pin.seq = match.message.seq
    }
  }
  #sent(a: Ready, cid: string, expected?: Pending) {
    const pos = this.getLocal<{ rid: string; seq: number }>(a, namespace(a, 'sent'), cid)
    if (!pos || !this.#visible.has(pos.rid)) return
    const row = this.getLocal<Cached>(a, namespace(a, 'messages', pos.rid), String(pos.seq))
    if (expected && row) {
      if (!sameDraft(row.message, expected.message)) throw new Error('SYNC_CLIENT_ID_CONFLICT')
      if (expected.wire && row.hash !== hash(String(expected.wire.ciphertext))) throw new Error('SYNC_RECEIPT_CONFLICT')
    }
    return row?.message
  }
  #pending(a: Ready, cid: string) {
    return this.getLocal<Pending>(a, namespace(a, 'pending'), cid)
  }
  #pendingList(a: Ready) {
    return this.listLocal<Pending>(a, namespace(a, 'pending'))
  }
  /** Read-only snapshot. No queue item is selected by default. */
  outbox(): PlainMessage[] {
    const a = this.ready()
    return this.#pendingList(a).filter(p => p.message.mode !== 'history').map(p => p.message)
  }
  /** Look up this account's original draft or receipt without selecting it for transmission. */
  localPost(clientId: string): PlainMessage | undefined {
    const a = this.ready()
    return this.#pending(a, clientId)?.message ?? this.#sent(a, clientId)
  }
  /** A restored device can be missing the accepted post in a history gap.
   * Authenticate that single receipt without loading the whole transcript. */
  async ownPost(room: ConversationView, clientId: string): Promise<PlainMessage | undefined> {
    const a = this.ready()
    const grant = this.#assertRoom(a, room)
    const local = () => this.#pending(a, clientId)?.message ?? this.#sent(a, clientId)
    const previous = local()
    if (this.#operations.has(clientId) || grant.cursor >= room.lastSeq || previous && (previous.status !== 'queued' ||
        previous.conversationId !== room.id || !previous.agentId || previous.mode !== 'message')) return previous
    const msg = await this.remote<ChatMessage | null>(a, 'chat.receipt', {
      conversationId: room.id, membershipId: room.membershipId, clientId,
    })
    this.#assertRoom(a, room)
    if (msg === null) return local()
    if (!msg || msg.clientId !== clientId || msg.senderId !== a.session.accountId ||
        msg.conversationId !== room.id) throw new Error('SYNC_INVALID_RECEIPT')
    const key = this.ownKey(a)
    const message = decryptMessage(msg, a.secret, key, key)
    this.#cache(a, room, [{ hash: hash(msg.ciphertext), message }])
    return message
  }
  /** Only after the host verifies the former card. Replace a queued draft
   * in place, preserving its admission, audience, original id and author time. */
  retryManagerPost(room: ConversationView, previous: PlainMessage, replyTo?: string) {
    const a = this.ready()
    const { clientId } = previous
    a.store.transaction(() => {
      this.#assertRoom(a, room)
      const p = this.#pending(a, clientId)
      if (!p || this.#operations.has(clientId) || previous.status !== 'queued' ||
          !isDeepStrictEqual(previous, p.message)) throw new Error('SYNC_RECEIPT_PENDING')
      if (p.membershipId !== room.membershipId || p.expectedRevision !== room.revision ||
          room.ownerId !== a.session.accountId || room.asAgentId || !room.managerId ||
          !room.agentIds.includes(room.managerId) || !previous.agentId || !own(a, previous) ||
          !sameDraft(previous, this.#draft(a, room.id, previous.text, { clientId, agentId: previous.agentId, replyTo }, 'message'))) {
        throw new Error('SYNC_CLIENT_ID_CONFLICT')
      }
      if (previous.agentId !== room.managerId) {
        p.message.agentId = room.managerId
        delete p.wire
        this.setLocal(a, namespace(a, 'pending'), clientId, p)
      }
    })
    return this.sendQueued(clientId)
  }
  messages(conversationId: string): PlainMessage[] {
    const a = this.ready()
    if (!this.#visible.has(conversationId)) return []
    const bucket = namespace(a, 'messages', conversationId)
    return this.listLocal<Cached>(a, bucket).map(row => row.message)
      .sort((x, y) => x.seq - y.seq)
  }
  /** Reading one conversation row must not decrypt a multi-year transcript. */
  latest(conversationId: string): PlainMessage | undefined {
    const a = this.ready()
    if (!this.#visible.has(conversationId)) return
    const highest = this.#grant(a, conversationId)?.highest
    if (highest) return this.getLocal<Cached>(a, namespace(a, 'messages', conversationId), String(highest))?.message
  }
  /** Cache only the position of the current pin for this admission. The
   * authoritative room supplies a message id, but no local sequence. */
  cachedAnnouncement(conversationId: string, messageId: string, seq?: number): PlainMessage | undefined {
    const a = this.ready()
    const pin = this.#announcements.get(conversationId)
    if (!this.#visible.has(conversationId) || !pin || pin.id !== messageId) return
    const grant = this.#grant(a, conversationId)
    if (!grant || grant.membershipId !== pin.membershipId) return
    const bucket = namespace(a, 'messages', conversationId)
    const read = (index: number) => {
      if (!Number.isSafeInteger(index) || index < 1 || index > grant.highest) return
      const row = this.getLocal<Cached>(a, bucket, String(index))?.message
      if (row?.id !== messageId || row.conversationId !== conversationId || row.seq !== index || row.status !== 'sent') return
      pin.seq = index
      return row
    }
    const index = seq ?? pin.seq
    if (index !== undefined) return read(index)
    // An existing row may predate the pin or this session. Locate it once.
    // A sparse first screen can be millions of positions past the cursor.
    if (grant.highest > grant.cursor) {
      for (const key of this.keys(a, bucket)) {
        const match = read(Number(key))
        if (match) return match
      }
    } else {
      for (let i = grant.highest; i > 0; i--) {
        const match = read(i)
        if (match) return match
      }
    }
    pin.seq = 0 // A later backfill will set the sequence in #cache.
  }
  tail(conversationId: string, limit = 100): PlainMessage[] {
    return this.#tail(conversationId, limit, false)
  }
  /** A first screen must neither join two sides of a hole nor scan the
   * entire cache while an older prefix is being downloaded. */
  recent(conversationId: string, limit = pageSize): PlainMessage[] {
    return this.#tail(conversationId, limit, true)
  }
  #tail(conversationId: string, limit: number, contiguous: boolean): PlainMessage[] {
    const a = this.ready()
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error('SYNC_INVALID_LIMIT')
    if (!this.#visible.has(conversationId)) return []
    const grant = this.#grant(a, conversationId)
    if (!grant?.highest) return []
    const gap = grant.cursor < grant.highest
    if (gap && !contiguous) return this.messages(conversationId).slice(-limit)
    return this.#range(a, conversationId, grant.highest, limit, gap)
  }
  /** A host-supplied snapshot binds a page to a specific admission. A seq
   * cursor is exclusive so incoming messages cannot shift older pages. */
  page(room: ConversationView, beforeSeq: number, limit = 100) {
    const a = this.ready()
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) throw new Error('SYNC_INVALID_CURSOR')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('SYNC_INVALID_LIMIT')
    if (!room.memberIds.includes(a.session.accountId) || room.id === this.#privateId) {
      throw new Error('SYNC_ROOM_FORBIDDEN')
    }
    const grant = this.#assertRoom(a, room)
    const end = Math.min(beforeSeq - 1, grant.highest)
    if (end > grant.cursor) throw new Error('SYNC_HISTORY_GAP')
    const messages = this.#range(a, room.id, end, limit)
    return { messages, hasMore: end > messages.length }
  }
  #range(a: Ready, conversationId: string, end: number, limit: number, stopAtGap = false): PlainMessage[] {
    const bucket = namespace(a, 'messages', conversationId)
    const rows: PlainMessage[] = []
    for (let i = end; i > 0 && rows.length < limit; i--) {
      const row = this.getLocal<Cached>(a, bucket, String(i))
      if (!row && stopAtGap && rows.length) break
      if (!row || row.message.seq !== i || row.message.conversationId !== conversationId) {
        throw new Error('SYNC_HISTORY_GAP')
      }
      rows.push(row.message)
    }
    return rows.reverse()
  }
  /** A directory entry alone is not a visible message. Count only verified
   * rows for this admission, even when a receipt is newer than the directory. */
  visibleSeq(room: ConversationView) {
    const grant = this.#grant(this.ready(), room.id)
    if (grant?.membershipId !== room.membershipId || this.#visible.get(room.id) !== room.membershipId) return 0
    return grant.highest
  }
  cursor(conversationId: string) {
    return this.#visible.has(conversationId) ? this.#grant(this.ready(), conversationId)?.cursor ?? 0 : 0
  }
  async markRead(conversationId: string, seq: number) {
    const a = this.ready()
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.cursor(conversationId)) throw new Error('SYNC_READ_GAP')
    const grant = this.#grant(a, conversationId)
    if (!grant) throw new Error('SYNC_ROOM_FORBIDDEN')
    const room = await this.remote<ConversationView>(a, 'chat.read', { conversationId, seq,
      membershipId: grant.membershipId })
    return this.#authorize(a, room)
  }

  async sync(conversationId: string): Promise<PlainMessage[]> {
    return this.#sync(conversationId, false, () => this.messages(conversationId))
  }
  /** Fetch at most the newest page of this admission. Full sync fills
   * earlier gaps starting from the real cursor. */
  async syncRecent(conversationId: string): Promise<PlainMessage[]> {
    return this.#sync(conversationId, true, () => this.recent(conversationId))
  }
  /** Background callers need the verified cache and receipts only. */
  syncWithoutResult(conversationId: string): Promise<void> {
    return this.#sync(conversationId, false, () => undefined)
  }
  syncRecentWithoutResult(conversationId: string): Promise<void> {
    return this.#sync(conversationId, true, () => undefined)
  }
  async #sync<T>(conversationId: string, recent: boolean, result: () => T): Promise<T> {
    const a = this.ready()
    const before = { ...this.#grant(a, conversationId) }
    let room = await this.#room(a, conversationId)
    let grant = this.#assertRoom(a, room)
    if (Number.isSafeInteger(room.lastSeq) && room.lastSeq >= 0 &&
        before.membershipId === grant.membershipId && before.revision === grant.revision &&
        before.cursor !== undefined && before.cursor <= room.lastSeq && grant.cursor > room.lastSeq) {
      const latest = await this.#room(a, conversationId)
      this.#assertRoom(a, room)
      grant = this.#assertRoom(a, latest)
      room = latest
    }
    const { cursor, highest } = grant
    if (!Number.isSafeInteger(room.lastSeq) || room.lastSeq < 0 || cursor > room.lastSeq) throw new Error('SYNC_STALE_ROOM')
    let after = recent ? Math.max(cursor, room.lastSeq - pageSize) : cursor
    const pending: Cached[] = []
    const bucket = namespace(a, 'messages', conversationId)
    if (recent && highest > after) {
      while (after < room.lastSeq && a.store.get(bucket, String(after + 1)) !== undefined) after++
    }
    while (after < room.lastSeq) {
      let limit = recent ? room.lastSeq - after : pageSize
      const end = Math.min(room.lastSeq, after + limit)
      if (!recent && end <= highest && a.store.get(bucket, String(end)) !== undefined) {
        // The last backfill page can overlap the first screen. Authenticate
        // the cached suffix locally and ask only for the preceding hole.
        const cached = this.#range(a, conversationId, end, end - after, true)
        limit = Math.max(1, end - after - cached.length)
      }
      const page = await this.remote<ChatPage>(a, 'chat.messages', { conversationId, after,
        membershipId: room.membershipId, limit })
      this.#assertRoom(a, room)
      if (page.membershipId !== room.membershipId || page.revision !== room.revision) throw new Error('SYNC_STALE_ROOM')
      if (recent && (page.messages.length > limit ||
        page.messages.some(m => m.seq <= after || m.seq > room.lastSeq))) throw new Error('SYNC_SEQUENCE_CONFLICT')
      const rows = await this.#verifyPage(a, room, page.messages)
      this.#assertRoom(a, room)
      let next = after
      if (recent) {
        // The server can cut a page short at its byte limit. Continue within
        // this snapshot using only verified rows, never the advertised next.
        pending.push(...rows)
        const received = new Set(rows.map(row => row.message.seq))
        while (received.has(next + 1)) next++
        // Do not request overlapping ranges on a duplicate or a gap. The
        // ordinary catch-up will retry from the durable contiguous cursor.
        if (next - after !== rows.length) break
      } else {
        this.#cache(a, room, rows)
        next = this.cursor(conversationId)
      }
      if (next === after || !page.hasMore) break
      after = next
      if (after < room.lastSeq) {
        await yieldToHost()
        this.#assertRoom(a, room)
      }
    }
    if (pending.length) {
      // A suffix beyond a gap won't send a delivery receipt. Recheck access
      // after key lookup before making that suffix visible.
      if (!pending.some(row => row.message.seq === cursor + 1)) await this.#room(a, conversationId)
      this.#assertRoom(a, room)
      this.#cache(a, room, pending)
    }
    const seq = this.cursor(conversationId)
    if (seq > this.#assertRoom(a, room).acknowledged) {
      const receipt = await this.remote<{ membershipId: string }>(a, 'chat.received', {
        conversationId, membershipId: room.membershipId, seq,
      })
      if (receipt.membershipId !== room.membershipId) throw new Error('SYNC_STALE_ROOM')
      const grant = this.#assertRoom(a, room)
      grant.acknowledged = Math.max(seq, grant.acknowledged)
      this.setLocal(a, namespace(a, 'grants'), conversationId, grant)
    }
    this.#assertRoom(a, room)
    return result()
  }
  async #verifyPage(a: Ready, room: ConversationView, messages: ChatMessage[]) {
    const batches = new Map<number, Set<string>>()
    const versions = messages.map(m => {
      const version = senderVersion(m)
      if (!batches.has(version)) batches.set(version, new Set())
      batches.get(version)!.add(m.senderId)
      return version
    })
    const signers = new Map<number, Map<string, ContactKey>>()
    for (const [version, authors] of batches) {
      const keys = await this.contacts(a, [...authors], version)
      this.#assertRoom(a, room)
      signers.set(version, new Map(keys.map(k => [k.accountId, k])))
    }
    // Yield between crypto batches, but publish only after the entire page
    // has passed verification under the same account and membership.
    const rows: Cached[] = []
    const ownKey = this.ownKey(a)
    for (const [i, m] of messages.entries()) {
      if (i && i % 16 === 0) {
        await yieldToHost()
        this.#assertRoom(a, room)
      }
      rows.push({
        hash: hash(m.ciphertext),
        message: decryptMessage(m, a.secret, ownKey, signers.get(versions[i])!.get(m.senderId)!),
      })
    }
    return rows
  }
  #draft(a: Ready, rid: string, text: string, options: SendOptions, mode: ChatMessage['mode'],
    authoredAt = this.now()): PlainMessage {
    const clientId = options.clientId ?? randomUUID()
    if (!rid || !clientId.trim() || clientId.length > 128 || typeof text !== 'string') throw new Error('SYNC_BAD_DRAFT')
    checkAttachmentIds(options.data, options.attachmentIds ?? [])
    return { id: clientId, clientId, conversationId: rid,
      senderId: a.session.accountId, senderName: a.session.username, seq: 0, revision: 0,
      status: 'queued', text, authoredAt, createdAt: authoredAt, mode,
      ...(options.agentId && { agentId: options.agentId }),
      ...(options.replyTo && { replyTo: options.replyTo }),
      ...(options.attachmentIds?.length && { attachmentIds: [...options.attachmentIds] }),
      ...(options.data !== undefined && { data: JSON.parse(JSON.stringify(options.data)) }),
    }
  }
  async send(conversationId: string, text: string, options: SendOptions = {}): Promise<PlainMessage> {
    const a = this.ready()
    const message = this.#draft(a, conversationId, text, options, 'message')
    return this.#stage(a, { message, expectedRevision: options.expectedRevision }, !!options.offline)
  }
  /** Synchronous local acceptance. A compose intent and its encrypted message
   * can share one transaction. This never selects a queued draft for upload. */
  enqueue(room: ConversationView, text: string, options: SendOptions) {
    const a = this.ready()
    this.#assertRoom(a, room)
    const message = this.#draft(a, room.id, text, options, 'message')
    return this.#queue(a, { message, expectedRevision: options.expectedRevision }, true)
  }
  /** Host-only relay envelopes never pass through chat history or the outbox
   * as messages of their own. Only the approved excerpt or response is sealed. */
  async sealRelay(route: RelayRoute, kind: RelayKind, text: string): Promise<RelayWire> {
    const a = this.ready()
    checkRelayText(text)
    const bound = structuredClone(route)
    const { ciphertext: _, ...message } = relayMessage(bound, kind)
    if (message.senderId !== a.session.accountId) throw new Error('SYNC_RELAY_FORBIDDEN')
    const keys = await this.contacts(a, relayAudience(bound, kind))
    this.check(a)
    const ciphertext = encryptMessage({ ...message, text, status: 'queued', authoredAt: this.now() }, a.secret, keys)
    if (ciphertext.length > 512 * 1024) throw new Error('SYNC_MESSAGE_TOO_LARGE')
    return { route: bound, ciphertext }
  }
  async openRelay(wire: RelayWire, kind: RelayKind): Promise<string> {
    const a = this.ready()
    const { route, ciphertext } = structuredClone(wire)
    const recipient = kind === 'request' ? route.payerId : route.ownerId
    if (recipient !== a.session.accountId) throw new Error('SYNC_RELAY_FORBIDDEN')
    const message = relayMessage(route, kind, ciphertext)
    const keys = await this.contacts(a, relayAudience(route, kind))
    this.check(a)
    verifyEnvelope(message, keys.map(k => ({
      accountId: k.accountId, identityVersion: k.identityVersion, identityPublicKey: k.publicKey, username: '',
    })))
    const sender = keys.find(k => k.accountId === message.senderId)!
    const decoded = decryptMessage(message, a.secret, this.ownKey(a), sender)
    if (decoded.data !== undefined) throw new Error('SYNC_RELAY_TEXT_INVALID')
    checkRelayText(decoded.text)
    return decoded.text
  }
  async sealFileCopy(target: FileCopyRoute, text: string): Promise<FileCopyWire> {
    const a = this.ready()
    const route = structuredClone(target)
    if (route.ownerId !== a.session.accountId || route.accountId === route.ownerId ||
        hash(text) !== route.version) throw new Error('SYNC_FILE_COPY_INVALID')
    const keys = await this.contacts(a, [route.ownerId, route.accountId])
    this.check(a)
    const { ciphertext: _, ...message } = fileCopyMessage(route)
    const ciphertext = encryptMessage({ ...message, text, status: 'queued', authoredAt: this.now() }, a.secret, keys)
    if (ciphertext.length > 512 * 1024) throw new Error('SYNC_MESSAGE_TOO_LARGE')
    return { route, ciphertext }
  }
  async openFileCopy(wire: FileCopyWire): Promise<string> {
    const a = this.ready()
    const { route, ciphertext } = structuredClone(wire)
    if (route.accountId !== a.session.accountId || route.deviceId !== a.session.deviceId ||
        route.ownerId === route.accountId) throw new Error('SYNC_FILE_COPY_INVALID')
    const keys = await this.contacts(a, [route.ownerId, route.accountId])
    this.check(a)
    const message = fileCopyMessage(route, ciphertext)
    verifyEnvelope(message, keys.map(k => ({ ...k, identityPublicKey: k.publicKey, username: '' })))
    const copy = decryptMessage(message, a.secret, this.ownKey(a), keys.find(k => k.accountId === route.ownerId)!)
    if (copy.data !== undefined || hash(copy.text) !== route.version) throw new Error('SYNC_FILE_COPY_INVALID')
    return copy.text
  }
  async forward(conversationId: string, summary: string, source: {
    sourceConversationId: string; sourceMessageId: string; confirmDisclosure: true
  }, options: Pick<SendOptions, 'clientId' | 'offline' | 'expectedRevision'> = {}) {
    const a = this.ready()
    if (!source.confirmDisclosure) throw new Error('SYNC_DISCLOSURE_REQUIRED')
    const message = this.#draft(a, conversationId, summary, { clientId: options.clientId }, 'forward')
    return this.#stage(a, { message, expectedRevision: options.expectedRevision, forwarding: {
      sourceConversationId: source.sourceConversationId, sourceMessageId: source.sourceMessageId,
      confirmDisclosure: true,
    } }, !!options.offline)
  }
  // Another window sharing this local account can edit while a room or
  // contact lookup is outstanding. Recheck before each pre-dispatch write.
  #storePending(a: Ready, p: Pending, expected?: Pending) {
    const { clientId } = p.message
    a.store.transaction(() => {
      if (this.wasEdited(clientId)) throw new Error('SYNC_DRAFT_REPLACED')
      // History can confirm a delayed send, or a second window can discard
      // or start this draft, while a network lookup is in progress.
      const current = this.#pending(a, clientId)
      if (expected && !current) throw new Error('SYNC_NOT_QUEUED')
      if (!isDeepStrictEqual(current, expected)) throw new Error('SYNC_RECEIPT_PENDING')
      this.setLocal(a, namespace(a, 'pending'), clientId, p)
    })
  }
  async #stage(a: Ready, p: Pending, offline: boolean): Promise<PlainMessage> {
    const {message, created} = this.#queue(a, p, offline)
    return !created || offline ? message : this.sendQueued(message.clientId)
  }
  #queue(a: Ready, p: Pending, offline: boolean) {
    const { clientId: cid, conversationId: rid } = p.message
    const pending = this.#pending(a, cid)
    const previous = pending?.message ?? this.#sent(a, cid)
    if (previous) {
      if (!sameDraft(previous, p.message) ||
        (pending && !isDeepStrictEqual(pending.forwarding, p.forwarding))) throw new Error('SYNC_CLIENT_ID_CONFLICT')
      return {message:previous, created:false}
    }
    const grant = this.#grant(a, rid)
    p.membershipId = grant?.membershipId
    if (offline) p.expectedRevision ??= grant?.revision
    this.#storePending(a, p)
    return {message:p.message, created:true}
  }
  discard(clientId: string) {
    const a = this.ready()
    const p = this.#pending(a, clientId)
    if (p && (p.message.status !== 'queued' || this.#operations.has(clientId))) throw new Error('SYNC_RECEIPT_PENDING')
    return a.store.delete(namespace(a, 'pending'), clientId)
  }
  /** A delayed retry of the original compose request must not recreate an edited draft. */
  wasEdited(clientId: string) {
    const a = this.ready()
    return this.getLocal<boolean>(a, namespace(a, 'replaced'), clientId) === true
  }
  #editable(a: Ready, clientId: string) {
    const p = this.#pending(a, clientId)
    // A negative receipt can leave a signed envelope pending for identical retry.
    // A delayed first delivery could still arrive under that original id.
    if (p && !p.wire && p.message.status === 'queued' && !this.#operations.has(clientId) &&
        p.message.mode === 'message' && own(a, p.message) && !hasRelay(p.message)) return p
  }
  canEditQueued(clientId: string) {
    return !!this.#editable(this.ready(), clientId)
  }
  editQueued(clientId: string, text: string) {
    const a = this.ready()
    return a.store.transaction(() => {
      const p = this.#editable(a, clientId)
      if (!p) throw new Error('SYNC_NOT_EDITABLE')
      const message = this.#draft(a, p.message.conversationId, text, { ...p.message, clientId: randomUUID() },
        'message', p.message.authoredAt)
      this.discard(clientId)
      this.setLocal(a, namespace(a, 'replaced'), clientId, true)
      this.setLocal(a, namespace(a, 'pending'), message.clientId, {
        message, membershipId: p.membershipId, expectedRevision: p.expectedRevision,
      })
      return message
    })
  }
  async sendQueued(clientId: string, signal?: AbortSignal): Promise<PlainMessage> {
    return this.#sendQueued(clientId, signal, false)
  }
  async #sendQueued(clientId: string, signal: AbortSignal | undefined, manualReplay: boolean): Promise<PlainMessage> {
    const a = this.ready()
    const p = this.#pending(a, clientId)
    if (p?.manualReplay && !manualReplay) throw new Error('SYNC_PRIVATE_RECHECK_REQUIRED')
    const inFlight = this.#operations.get(clientId)
    if (inFlight) return inFlight
    if (!p) {
      const previous = this.#sent(a, clientId)
      if (previous) return previous
      throw new Error('SYNC_NOT_QUEUED')
    }
    if (p.message.status === 'unknown') return this.reconcile(clientId)
    const sending = this.#release(a, p, signal)
    this.#operations.set(clientId, sending)
    try {
      return await sending
    } finally {
      if (this.#operations.get(clientId) === sending) this.#operations.delete(clientId)
    }
  }
  async #release(a: Ready, p: Pending, signal?: AbortSignal): Promise<PlainMessage> {
    const m = p.message
    const { conversationId, clientId } = m
    const queue = namespace(a, 'pending')
    const retry = !!p.wire
    let dispatched = false
    try {
      signal?.throwIfAborted()
      const room = await this.#room(a, conversationId)
      signal?.throwIfAborted()
      if (p.membershipId && p.membershipId !== room.membershipId) throw new Error('SYNC_MEMBERSHIP_CHANGED')
      if (p.expectedRevision !== undefined && p.expectedRevision !== room.revision) throw new Error('SYNC_AUDIENCE_CHANGED')
      const approved = { ...p, expectedRevision: room.revision, membershipId: room.membershipId }
      this.#storePending(a, approved, p)
      p = approved
      if (m.mode === 'history' && (room.memberIds.length !== 1 || room.kind !== 'ai')) {
        throw new Error('SYNC_PRIVATE_ONLY')
      }
      // A delayed first send may have committed since the last negative
      // receipt. A restored archive may have no local envelope at all.
      if (p.wire || m.mode === 'history') {
        const old = await this.remote<ChatMessage | null>(a, 'chat.receipt', {
          conversationId, clientId, membershipId: room.membershipId,
        })
        this.#assertRoom(a, room)
        if (old !== null && !old) throw new Error('SYNC_INVALID_RECEIPT')
        if (old) {
          if (p.wire) return this.#receipt(a, room, p, old)
          const message = decryptMessage(old, a.secret, this.ownKey(a), this.ownKey(a))
          if (old.clientId !== clientId || !sameDraft(m, message)) {
            a.store.delete(queue, clientId)
            throw new Error('SYNC_CLIENT_ID_CONFLICT')
          }
          this.#cache(a, room, [{ hash: hash(old.ciphertext), message }])
          return message
        }
      }
      let relay: RelayWire | undefined
      if (hasRelay(m)) {
        const state = await this.remote<ChatState>(a, 'chat.state', {})
        const route = disclosureRoute(m, room, state, this.now())
        if (p.wire) {
          // An explicit retry after an inconclusive receipt must reuse both
          // original signed envelopes, even if the first send arrives late.
          relay = p.wire.relay as RelayWire
          if (!isDeepStrictEqual(relay?.route, route)) throw new Error('SYNC_DISCLOSURE_REQUIRED')
        } else relay = await this.sealRelay(route, 'request', m.text)
      }
      const keys = await this.contacts(a, room.memberIds)
      signal?.throwIfAborted()
      this.#assertRoom(a, room)
      const accepted = this.#sent(a, clientId, p)
      if (accepted) return accepted
      const queued = { ...p, message: { ...m } }
      m.revision = room.revision
      const ciphertext = p.wire?.ciphertext as string | undefined ?? encryptMessage(m, a.secret, keys)
      if (ciphertext.length > 512 * 1024) throw new Error('SYNC_MESSAGE_TOO_LARGE')
      const input = {
        conversationId, clientId, ciphertext, revision: room.revision, membershipId: room.membershipId,
        recipientIds: room.memberIds, ...(relay && { relay }),
        ...(m.replyTo && { replyTo: m.replyTo }), ...(m.agentId && { agentId: m.agentId }),
        ...(m.attachmentIds && { attachmentIds: m.attachmentIds }), ...p.forwarding,
      }
      // The unknown state is durable before the request can leave the host.
      p.wire = input
      p.attempt = (p.attempt ?? 0) + 1
      m.status = 'unknown'
      this.#storePending(a, p, queued)
      dispatched = true
      const action = m.mode === 'history' ? 'chat.archiveHistory' : m.mode === 'forward' ? 'chat.forward' : 'chat.send'
      const msg = await this.remote<ChatMessage>(a, action, input)
      return this.#receipt(a, room, p, msg)
    } catch (error) {
      this.check(a)
      const accepted = this.#sent(a, clientId, p)
      if (accepted) return accepted
      if (knownRejection(error)) {
        if (dispatched && /^(CHAT_|FILES_)/.test(codeOf(error)) && codeOf(error) !== 'CHAT_MESSAGE_CONFLICT') {
          a.store.transaction(() => {
            const current = this.#pending(a, clientId)
            if (!current || current.attempt !== p.attempt || current.wire?.ciphertext !== p.wire?.ciphertext) return
            current.message.status = 'queued'
            // Rejecting a retry says nothing about an earlier delayed packet.
            if (!retry) delete current.wire
            this.setLocal(a, queue, clientId, current)
          })
        }
        throw error
      }
      return m
    }
  }
  #receipt(a: Ready, room: ConversationView, p: Pending, msg: ChatMessage): PlainMessage {
    if (msg.clientId !== p.message.clientId || msg.senderId !== a.session.accountId ||
       msg.ciphertext !== p.wire?.ciphertext) throw new Error('SYNC_RECEIPT_CONFLICT')
    const message = decryptMessage(msg, a.secret, this.ownKey(a), this.ownKey(a))
    this.#cache(a, room, [{ hash: hash(msg.ciphertext), message }])
    return message
  }
  /** Explicitly query the original operation. A timeout is never evidence of rejection. */
  async reconcile(clientId: string): Promise<PlainMessage> {
    const a = this.ready()
    const p = this.#pending(a, clientId)
    if (!p) {
      const sent = this.#sent(a, clientId)
      if (sent) return sent
      throw new Error('SYNC_NOT_QUEUED')
    }
    if (p.message.status !== 'unknown' || this.#operations.has(clientId)) return p.message
    return this.#checkReceipt(a, p)
  }
  async #checkReceipt(a: Ready, p: Pending, current?: ConversationView): Promise<PlainMessage> {
    const { conversationId, clientId } = p.message
    try {
      const room = current ?? await this.#room(a, conversationId)
      const response = await this.remote<ChatMessage | null>(a, 'chat.receipt', { conversationId,
        clientId, membershipId: room.membershipId })
      this.#assertRoom(a, room)
      if (response) return this.#receipt(a, room, p, response)
      if (response !== null) throw new Error('SYNC_INVALID_RECEIPT')
      // Another check may already have resolved and retried this id.
      // A late negative answer must never restore the earlier envelope.
      return a.store.transaction(() => {
        const concurrent = this.#sent(a, clientId, p)
        if (concurrent) return concurrent
        const latest = this.#pending(a, clientId)
        if (!latest) throw new Error('SYNC_NOT_QUEUED')
        if (latest.message.status === 'queued' || !isDeepStrictEqual(latest, p)) return latest.message
        p.message.status = 'queued'
        // Keep the original envelope for an explicit retry.
        this.setLocal(a, namespace(a, 'pending'), clientId, p)
        return p.message
      })
    } catch (error) {
      this.check(a)
      if (knownRejection(error)) throw error
      return this.#sent(a, clientId, p) ?? p.message
    }
  }

  async #private(a: Ready) {
    const room = await this.remote<ConversationView>(a, 'chat.private', {})
    this.check(a)
    if (room.memberIds.length !== 1 || room.ownerId !== a.session.accountId || room.kind !== 'ai') {
      throw new Error('SYNC_PRIVATE_ONLY')
    }
    this.#privateId = room.id
    this.setLocal(a, namespace(a, 'account'), 'private', room.id)
    return this.#authorize(a, room)
  }
  async savePrivate(id: string, text: string, data?: unknown, options: { manualReplay?: boolean } = {}) {
    const a = this.ready()
    return this.#uploadPrivate(a, { id, text, data, authoredAt: this.now() }, options.manualReplay)
  }
  async #uploadPrivate(a: Ready, item: PrivateRecord, manualReplay = false) {
    const room = await this.#private(a)
    this.#assertRoom(a, room)
    const message = this.#draft(a, room.id, item.text, { clientId: item.id, data: item.data }, 'history', item.authoredAt)
    const result = manualReplay
      ? await this.#retryPrivate(a, message)
      : await this.#stage(a, { message }, false)
    if (!pendingStatus(result)) a.store.delete(namespace(a, 'archive'), item.id)
    return result
  }
  async #retryPrivate(a: Ready, message: PlainMessage) {
    // Validate an existing draft before reusing its original signed envelope.
    const current = this.#queue(a, { message, manualReplay:true }, false).message
    return pendingStatus(current) ? this.#sendQueued(current.clientId, undefined, true) : current
  }
  async syncPrivate() {
    const a = this.ready()
    const room = await this.#private(a)
    this.#assertRoom(a, room)
    const rows = await this.sync(room.id)
    this.#assertRoom(a, room)
    const contiguous = this.cursor(room.id)
    if (contiguous < room.lastSeq || rows.length !== contiguous ||
      rows.some((m, i) => m.seq !== i + 1 || m.mode !== 'history' || !own(a, m))) {
      throw new Error('SYNC_HISTORY_GAP')
    }
    return rows
  }
  canAskOffline() {
    try {
      const s = this.session
      return !s.locked && s.trusted && this.now() < s.offlineUntil
    } catch { return false }
  }
  /** Archive an already completed, independent private answer. No model or
   * tools are reachable through replay. Do not use for unsent chat drafts. */
  recordPrivateAnswer(id: string, question: string, answer: string,
    target?: { conversationId: string; agentId: string }) {
    const a = this.ready()
    if (!this.canAskOffline()) throw new Error('SYNC_OFFLINE_GRANT_EXPIRED')
    if (!id.trim() || id.length > 128) throw new Error('SYNC_BAD_DRAFT')
    if (target) {
      const grant = this.#grant(a, target.conversationId)
      if (!grant?.privateAgentId || grant.privateAgentId !== target.agentId ||
          !this.#visible.has(target.conversationId)) throw new Error('SYNC_PRIVATE_ONLY')
      const bucket = namespace(a, 'personal')
      const row: OfflineAnswer = {
        id, question, answer, conversationId: target.conversationId, agentId: target.agentId,
        authoredAt: this.now(), revision: grant.revision, membershipId: grant.membershipId,
      }
      const existing = this.getLocal<OfflineAnswer>(a, bucket, id)
      if (existing && !isDeepStrictEqual(existing, { ...row, authoredAt: existing.authoredAt })) {
        throw new Error('SYNC_CLIENT_ID_CONFLICT')
      }
      const drafts = this.#personalDrafts(a, row)!
      const priorQuestion = this.#sent(a, id)
      const priorAnswer = this.#sent(a, drafts.response.clientId)
      if ((priorQuestion && !sameDraft(priorQuestion, drafts.ask)) ||
          (priorAnswer && !sameDraft(priorAnswer, drafts.response))) throw new Error('SYNC_CLIENT_ID_CONFLICT')
      if (priorQuestion && priorAnswer) return
      if (!existing) this.setLocal(a, bucket, id, row)
      return
    }
    const bucket = namespace(a, 'archive')
    const item: PrivateRecord = { id, text: answer, data: { type: 'answer', question }, authoredAt: this.now() }
    const prior = this.getLocal<PrivateRecord>(a, bucket, id)
    if (prior) {
      if (prior.text !== answer || !isDeepStrictEqual(prior.data, item.data)) throw new Error('SYNC_CLIENT_ID_CONFLICT')
      return
    }
    this.setLocal(a, bucket, id, item)
  }
  #personalDrafts(a: Ready, row: OfflineAnswer) {
    const grant = this.#grant(a, row.conversationId)
    if (!this.#visible.has(row.conversationId) || grant?.privateAgentId !== row.agentId ||
        grant.membershipId !== row.membershipId || grant.revision !== row.revision) return
    const ask = this.#draft(a, row.conversationId, row.question, { clientId: row.id }, 'history', row.authoredAt)
    const response = this.#draft(a, row.conversationId, row.answer, {
      clientId: hash('offline-answer:' + row.id), agentId: row.agentId, replyTo: this.#sent(a, row.id)?.id ?? row.id,
    }, 'history', row.authoredAt)
    return { ask, response }
  }
  /** Local projection while offline or between the two archive receipts. */
  personalMessages(conversationId: string): PlainMessage[] {
    const a = this.ready()
    const out: PlainMessage[] = []
    for (const row of this.listLocal<OfflineAnswer>(a, namespace(a, 'personal'))) {
      if (row.conversationId !== conversationId) continue
      const drafts = this.#personalDrafts(a, row)
      if (!drafts) continue
      for (const m of [drafts.ask, drafts.response]) {
        if (!this.#sent(a, m.clientId)) out.push(this.#pending(a, m.clientId)?.message ?? m)
      }
    }
    return out
  }
  async #replayPersonal(a: Ready) {
    const bucket = namespace(a, 'personal')
    for (const row of this.listLocal<OfflineAnswer>(a, bucket)) {
      const drafts = this.#personalDrafts(a, row)
      if (!drafts) continue
      const expectedRevision = row.revision
      const question = await this.#stage(a, { message: drafts.ask, expectedRevision }, false)
      this.check(a)
      if (pendingStatus(question)) continue
      drafts.response.replyTo = question.id
      const answer = await this.#stage(a, { message: drafts.response, expectedRevision }, false)
      this.check(a)
      if (!pendingStatus(answer)) a.store.delete(bucket, row.id)
    }
  }
  /** Startup can fetch the trusted directory first, without reconciling or uploading any drafts. */
  async refresh(options: { directoryOnly?: boolean } = {}): Promise<ChatState> {
    const a = this.ready()
    await this.verifyAccount(a)
    let reconcile = !options.directoryOnly
    for (;;) {
      const version = this.#directoryVersion
      const state = await this.remote<ChatState>(a, 'chat.state', {})
      this.check(a)
      // A late directory could otherwise revoke a newly created room or
      // replace its current membership. Discard it before touching grants.
      if (version !== this.#directoryVersion) continue
      this.adoptState(state)
      if (reconcile) {
        try { await this.#reconcileDirectory(a, state) }
        catch (error) {
          // An outstanding message receipt still belongs to the previous
          // audience. Leave it pending for the next ordinary reconciliation.
          if (version === this.#directoryVersion || codeOf(error) !== 'SYNC_STALE_ROOM') throw error
        }
        this.check(a)
        reconcile = false
      }
      // A write during reconciliation also supersedes the returned view.
      // Retry the read only, never the draft or history uploads.
      if (version === this.#directoryVersion) {
        this.#directoryReads.set(state, version)
        return state
      }
    }
  }

  async #reconcileDirectory(a: Ready, state: ChatState) {
    const rooms = new Map(state.conversations.map(room => [room.id, room]))
    for (const p of this.#pendingList(a)) {
      const m = p.message
      if (!this.#visible.has(m.conversationId) && m.conversationId !== this.#privateId) continue
      if (m.status === 'unknown') await this.reconcile(m.clientId)
      else if (p.wire && m.mode !== 'history' && !this.#operations.has(m.clientId)) {
        // Only a previously submitted envelope can have arrived late. Query
        // its receipt when the server has rows we have not yet seen.
        const room = rooms.get(m.conversationId)
        if (room && room.membershipId === p.membershipId && !room.staleMemberIds?.length &&
            this.cursor(room.id) < room.lastSeq) await this.#checkReceipt(a, p, room)
      }
      this.check(a)
      if (m.mode === 'history' && !p.manualReplay && this.#pending(a, m.clientId)?.message.status === 'queued') {
        await this.sendQueued(m.clientId)
      }
    }
    await this.#replayPersonal(a)
    const bucket = namespace(a, 'archive')
    for (const id of this.keys(a, bucket)) {
      const item = this.getLocal<PrivateRecord>(a, bucket, id)
      if (item) await this.#uploadPrivate(a, item)
    }
  }
}

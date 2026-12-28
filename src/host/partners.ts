import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { EventBus } from '../kernel/events/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import type { Input, Settings } from '../shared/api.ts'
import { relayDigest, relayRoute, type RelayWire } from '../cloud/chat/relay-contract.ts'
import type { PartnerResult } from '../app/automation/index.ts'
import type { PlainMessage, SyncClient } from '../app/sync/index.ts'
import type { ChatState, Collaboration, ConversationView, ProjectGrants } from '../cloud/chat/types.ts'
import type { ControlStatus } from '../cloud/control/index.ts'
import type { Rooms } from './rooms.ts'
import { agentName, digest, logEvent, type Installation } from './config.ts'
import { UserError } from './http.ts'
import { modelFor } from './prompts.ts'
import { PayerRelays } from './relay.ts'
export { attachRelayDisclosure, checkRelayDisclosure } from './relay.ts'
export type { PartnerResult } from '../app/automation/index.ts'

export interface Delegation {
  grantId: string
  taskId: string
  materialVersion: string
  modelId: string
  payerId: string
}

interface GeneratorInput {
  requestId: string
  actorId: string
  scopeId: string
  prompt: string
  taskId?: string
  isolated: true
}
interface Options {
  generate: (args: GeneratorInput) => Promise<string>
  settings: () => Settings
  modelPort?: Installation['modelPort']
  receivePartnerResult?: (candidate: PartnerResult) => Promise<{ taskId: string; version: string }>
}
interface ResultRef {
  conversationId: string
  membershipId: string
  grantId: string
  requestId: string
  replyId: string
  replySeq: number
  requestSeq: number
  attempts: number
  retryAt: number
}
interface Work {
  conversationId: string
  membershipId: string
  revision: number
  messageId: string
  seq: number
  agentId: string
}
type Phase = 'claiming' | 'generating' | 'relay' | 'sending' | 'sent' | 'waiting' | 'elsewhere'
interface Decision { phase: Phase; reason: string; work: Work }
interface PendingRelay { work: Work; fence: number; terms: Delegation; leaseCheckAt: number }
interface RelayResult {
  status: 'waiting' | 'running' | 'ready' | 'invalid' | 'unknown'
  answer?: RelayWire
}
const source = 'partners.incoming'
const receiver = 'partners.answer'
const eventType = 'partner.request'
const received = 'app.partners.received'
const hash = (...items: unknown[]) => digest(JSON.stringify(items))
const plain = (m: PlainMessage) => m.status === 'sent' && m.mode === 'message' &&
  !m.attachmentIds?.length && !!m.text.trim() && m.seq > 0

/** A visible profile, ordinary chat approval and a task grant are separate facts. */
export function delegationFor(state: ChatState, room: ConversationView, agentId: string): Delegation | undefined {
  const card = state.agents.find(a => a.id === agentId)
  if (!card || card.manager || !card.shared || card.ownerId === room.ownerId || room.kind !== 'task' ||
      !room.agentIds.includes(agentId) || !room.memberIds.includes(card.ownerId)) return
  const available = state.collaborations.filter(g => g.conversationId === room.id && g.agentId === agentId &&
    g.status === 'active' && g.requesterId === room.ownerId && g.ownerId === card.ownerId &&
    !!g.payerId && !!g.modelId && !!g.taskId && !!g.materialVersion && g.expiresAt > Date.now() &&
    g.approvals.invite && g.approvals.cooperate && g.approvals.memoryHistory && g.approvals.materials && g.approvals.payment)
  if (available.length !== 1) return
  const { id: grantId, taskId, materialVersion, modelId, payerId } = available[0]
  return { grantId, taskId, materialVersion, modelId, payerId }
}

function matchesAssignment(m: PlainMessage, agentId: string, terms: Delegation, ownerId: string) {
  const original = { assignment: agentId, delegation: terms }
  if (isDeepStrictEqual(m.data, original)) return true
  return terms.payerId !== ownerId && !m.replyTo && isDeepStrictEqual(m.data,
    { ...original, relay: { version: 1, digest: relayDigest(terms, m.text) } })
}

function assigned(state: ChatState, room: ConversationView, m: PlainMessage, agentId: string) {
  if (!plain(m) || m.senderId !== room.ownerId || m.agentId || m.conversationId !== room.id ||
      m.revision !== room.revision) return
  const terms = delegationFor(state, room, agentId)
  const actor = state.agents.find(a => a.id === agentId)
  if (terms && actor && matchesAssignment(m, agentId, terms, actor.ownerId)) return terms
}

export class Partners {
  readonly #client: SyncClient
  readonly #rooms: Rooms
  readonly #options: Options
  readonly #self: string
  readonly #device: string
  readonly #scope: string
  readonly #bus: EventBus
  readonly #relays: PayerRelays
  #closed = false
  #running?: Promise<void>
  readonly #finishing = new Map<string, Promise<void>>()
  #again = false

  constructor(client: SyncClient, rooms: Rooms, options: Options) {
    this.#client = client
    this.#rooms = rooms
    this.#options = options
    this.#relays = new PayerRelays(client, rooms, options)
    const session = client.session
    this.#self = session.accountId
    this.#device = session.deviceId
    this.#scope = 'partners.' + hash(this.#self, session.deviceId, session.identityVersion)
    this.#bus = new EventBus(client.store, {
      spaceId: this.#self, writerDomainId: this.#scope,
      authorize: g => !this.#closed && g.scopeId === this.#scope &&
        (!g.subscriptionId || g.subscriptionId === receiver) && (!g.source || g.source === source),
    })
    this.#bus.start()
    this.#bus.openScope(this.#scope)
    this.#bus.subscribe({ id: receiver, type: eventType, endpoint: 'partners.worker',
      scopeId: this.#scope, mode: 'parallel', parallelism: 4 })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#relays.close()
    this.#bus.stop()
  }

  allowRelay(input: Input) { return this.#relays.allow(input) }
  relayEnabled() { return this.#relays.enabled() }

  // Use the latest cached sequence, not the room's advertised lastSeq. A background
  // sync may still be catching up, or a local send may already have a newer receipt.
  #since(roomId: string, first: number) {
    const last = this.#client.latest(roomId)?.seq
    if (!last || first > last) return []
    const count = last - first + 1
    return count <= 10_000 ? this.#client.tail(roomId, count) : this.#client.messages(roomId)
  }

  /** The signed original is the only request. Never send a second copy or run the guest here. */
  async delegate(msg: PlainMessage, agentId: string): Promise<void> {
    const room = this.#rooms.room(msg.conversationId)
    const terms = assigned(this.#rooms.state, room, msg, agentId)
    if (this.#closed || !terms || room.ownerId !== this.#self || room.asAgentId ||
      !this.#since(room.id, msg.seq).some(m => m.id === msg.id && isDeepStrictEqual(m, msg))) {
      throw new UserError('委托依据不完整，请核实原消息、资料版本和协作授权')
    }
    const key = hash(room.id, terms.grantId, terms.taskId)
    const receipt = await this.#client.call<ConversationView>('chat.room', {
      conversationId: room.id, membershipId: room.membershipId,
    })
    if (receipt.revision !== room.revision || receipt.membershipId !== room.membershipId || this.#closed) {
      throw new UserError('小群授权已变化，请先核对原委托')
    }
    this.#client.store.transaction(() => {
      if (this.#client.store.get('app.partners.sent', key)) return
      const agent = this.#rooms.state.agents.find(a => a.id === agentId)
      if (terms.payerId !== agent?.ownerId && !Object.hasOwn(msg.data as object, 'relay')) {
        // An unapproved excerpt may be read by the invited agent. It cannot
        // consume the assignment slot intended for the later approved draft.
        logEvent(this.#client.store, '外部协作', '等待披露确认，请核对摘录后重新派工', room.id, terms.taskId)
        return
      }
      this.#client.store.set('app.partners.sent', key, { messageId: msg.id, seq: msg.seq, agentId })
      logEvent(this.#client.store, '外部协作', '已发出，等待对方核对', room.id, terms.taskId)
    })
  }

  #owned(state: ChatState, conversationId: string, grantId: string) {
    if (this.#closed || this.#client.session.accountId !== this.#self || !this.#client.session.trusted) return
    const room = state.conversations.find(r => r.id === conversationId)
    const grant = state.collaborations.find(g => g.id === grantId)
    if (!room || room.kind !== 'task' || room.asAgentId || room.ownerId !== this.#self ||
        !grant || grant.conversationId !== room.id || grant.requesterId !== this.#self ||
        grant.ownerId === this.#self) return
    return { room, grant }
  }

  #active(state: ChatState, conversationId: string, grantId: string) {
    const pair = this.#owned(state, conversationId, grantId)
    if (!pair) return
    const { room, grant } = pair
    const actor = state.agents.find(a => a.id === grant.agentId)
    const terms = delegationFor(state, room, grant.agentId)
    if (actor && terms?.grantId === grant.id) return { room, grant, actor, terms }
  }

  /** Read live state again at acceptance. A cached invitation is insufficient. */
  async partnerGrant(conversationId: string, grantId: string): Promise<Collaboration | undefined> {
    if (this.#closed) return
    const state = await this.#client.call<ChatState>('chat.state', {})
    return this.#active(state, conversationId, grantId)?.grant
  }

  #checkProject(projectId: string) {
    const room = this.#rooms.room(projectId)
    if (this.#closed || !this.#client.session.trusted || this.#client.session.accountId !== this.#self ||
        this.#client.session.deviceId !== this.#device || room.ownerId !== this.#self ||
        room.kind !== 'project' || room.asAgentId || room.parentId) throw new UserError('请核对项目群主与调度设备')
  }

  async projectGrants(projectId: string) {
    this.#checkProject(projectId)
    const result = await this.#client.call<ProjectGrants>('control.projectGrants', { projectId })
    this.#checkProject(projectId)
    if (result?.projectId !== projectId || result.ownerId !== this.#self || !Number.isSafeInteger(result.fence) ||
        !Number.isSafeInteger(result.controlRevision) || typeof result.closed !== 'boolean' ||
        !Array.isArray(result.grants) || !Array.isArray(result.groupIds) || !Array.isArray(result.released)) {
      throw new UserError('请重新核对项目协作清单')
    }
    return result
  }

  async revokeProjectGrants(projectId: string, snapshot: ProjectGrants) {
    this.#checkProject(projectId)
    if (snapshot.projectId !== projectId || snapshot.ownerId !== this.#self) throw new UserError('项目清单归属不符')
    const { groupIds, grants, released, fence, controlRevision } = snapshot
    let receipt: ProjectGrants
    try {
      receipt = await this.#client.call<ProjectGrants>('control.revokeProjectGrants', {
        projectId, fence, expectedRevision: controlRevision, expected: { groupIds, grants, released },
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'CHAT_GRANT_STALE') {
        throw new UserError('协作清单有变化，请重新核对后再结项')
      }
      if (!(error instanceof Error && /^CLOUD_(RESULT_UNKNOWN|TIMEOUT|UNAVAILABLE)$/.test(error.message))) throw error
      // A timeout may follow the commit. Read the durable receipt, never
      // issue a fresh revocation against a different list of guests.
      receipt = await this.projectGrants(projectId)
    }
    this.#checkProject(projectId)
    if (!isDeepStrictEqual(receipt, { ...snapshot, closed: true })) {
      throw new UserError('协作撤销回执未确认，请重新核对结项清单')
    }
  }

  /** Called by the host's durable acceptance queue only. Closing this task also
   * removes a temporary guest with standing consent, without revoking that consent. */
  async finishPartner(conversationId: string, grantId: string): Promise<void> {
    const key = hash(conversationId, grantId)
    const existing = this.#finishing.get(key)
    if (existing) return existing
    const finish = async () => {
      if (this.#closed) throw new UserError('请重新登录后核对外部协作')
      const state = await this.#client.call<ChatState>('chat.state', {})
      const pair = this.#owned(state, conversationId, grantId)
      if (!pair) throw new UserError('请核对本次委托的小群与派工方')
      if (pair.grant.status === 'finished' || pair.grant.status === 'revoked') return
      if (!this.#active(state, conversationId, grantId)) throw new UserError('本次外部协作尚未生效')
      const ended = await this.#client.call<Collaboration>('chat.finish', { id: grantId })
      if (ended.id !== grantId || ended.conversationId !== conversationId || ended.requesterId !== this.#self ||
          (ended.status !== 'finished' && ended.status !== 'revoked')) throw new UserError('请核对协作结束回执')
    }
    const job = finish()
    this.#finishing.set(key, job)
    try { await job } finally { this.#finishing.delete(key) }
  }

  // Keep just message references across retries. A transferred project may
  // have the signed assignment but no local app.partners.sent row.
  #scanResults(room: ConversationView) {
    if (!this.#options.receivePartnerResult || room.kind !== 'task' || room.ownerId !== this.#self || room.asAgentId) return
    const db = this.#client.store
    const table = this.#scope + '.resultCursor'
    const after = db.get<number>(table, room.membershipId) ?? 0
    // Sync may have read newly sent messages beyond the roster snapshot.
    // Leave those for the next verified room refresh.
    const cursor = Math.min(room.lastSeq, this.#client.cursor(room.id))
    if (cursor <= after) return
    if (!this.#rooms.state.collaborations.some(g => g.conversationId === room.id && g.status === 'active')) {
      db.set(table, room.membershipId, cursor)
      return
    }
    const messages = this.#since(room.id, after + 1)
    let earlier: Map<string, number> | undefined
    const pending: ResultRef[] = []
    for (const m of messages) {
      if (m.seq <= after || m.seq > cursor || !plain(m) || !m.replyTo || !m.agentId) continue
      const data = m.data as {type?: unknown; grantId?: unknown} | undefined
      if (data?.type !== 'partner.result' || typeof data.grantId !== 'string') continue
      const current = this.#active(this.#rooms.state, room.id, data.grantId)
      if (!current || current.grant.ownerId !== m.senderId || current.actor.id !== m.agentId ||
          !isDeepStrictEqual(m.data, { type: 'partner.result', ...current.terms })) continue
      const key = hash(room.id, current.grant.id, current.grant.taskId)
      if (db.get(received, key)) continue
      const sent = db.get<{ messageId: string; seq?: number; agentId: string }>('app.partners.sent', key)
      if (sent && (sent.messageId !== m.replyTo || sent.agentId !== m.agentId)) continue
      let requestSeq = sent?.seq ?? messages.find(q => q.id === m.replyTo)?.seq
      if (!requestSeq) {
        earlier ??= new Map(this.#client.messages(room.id).map(q => [q.id, q.seq]))
        requestSeq = earlier.get(m.replyTo)
      }
      if (!requestSeq || requestSeq >= m.seq) continue
      pending.push({ conversationId: room.id, membershipId: room.membershipId, grantId: data.grantId,
        requestId: m.replyTo, replyId: m.id, replySeq: m.seq, requestSeq, attempts: 0, retryAt: 0 })
    }
    db.transaction(() => {
      for (const ref of pending) db.set(this.#scope + '.results', hash(room.id, ref.replyId), ref)
      db.set(table, room.membershipId, cursor)
    })
  }

  async #acceptRef(ref: ResultRef) {
    const receive = this.#options.receivePartnerResult
    if (!receive || this.#closed) return
    const { conversationId, grantId, membershipId, requestId, replyId } = ref
    const active = this.#active(this.#rooms.state, conversationId, grantId)
    if (!active || active.room.membershipId !== membershipId) return
    const { room, grant, actor, terms } = active
    const key = hash(room.id, grant.id, grant.taskId)
    const db = this.#client.store
    if (db.get(received, key)) return
    const request = this.#client.page(room, ref.requestSeq + 1, 1).messages[0]
    const reply = this.#client.page(room, ref.replySeq + 1, 1).messages[0]
    const atCreation = grant.taskCreation && room.creatorAgentId === grant.agentId &&
      grant.revision === 1 && request?.revision === 1
    if (!request || !reply || !plain(request) || !plain(reply) || request.id !== requestId || reply.id !== replyId ||
        request.senderId !== this.#self || request.agentId || request.seq >= reply.seq ||
        request.revision !== reply.revision || reply.revision > room.revision ||
        (!atCreation && request.revision <= grant.revision) ||
        request.createdAt < grant.createdAt || reply.createdAt >= grant.expiresAt ||
        reply.senderId !== grant.ownerId || reply.agentId !== grant.agentId || reply.replyTo !== request.id ||
        !matchesAssignment(request, actor.id, terms, grant.ownerId) ||
        !isDeepStrictEqual(reply.data, { type: 'partner.result', ...terms }) ||
        [request, reply].some(m => sanitizeText(m.text, { source: 'text' }).status !== 'complete')) return
    // A signed guest message can still be a manual response. Only the cloud
    // transaction that bound the original claim to this reply qualifies.
    const receipt = await this.#client.call<{valid: boolean}>('chat.partnerReceipt', {
      conversationId, membershipId, revision: room.revision, agentId: actor.id, messageId: requestId, replyId, grantId,
    })
    if (this.#closed || grant.expiresAt <= Date.now()) return
    if (receipt.valid !== true) {
      // A different guest can finish and leave between sync and this read.
      // Retry under the refreshed audience only if this delegation still exists.
      const fresh = await this.#client.call<ChatState>('chat.state', {})
      const current = this.#active(fresh, conversationId, grantId)
      if (current?.room.membershipId === membershipId && current.room.revision !== room.revision) {
        throw new UserError('小群成员已变化，请按新版本核对回执')
      }
      return
    }
    if (!isDeepStrictEqual(this.#active(this.#rooms.state, conversationId, grantId)?.grant, grant)) return
    const ack = await receive({ grant: structuredClone(grant), agentName: agentName(actor, this.#self),
      requestId, replyId, title: request.text, text: reply.text })
    if (this.#closed) return
    if (ack.taskId !== grant.taskId || !ack.version?.trim()) throw new UserError('委托候选回执待核实')
    db.transaction(() => {
      db.set(received, key, { requestId, replyId, taskId: ack.taskId, version: ack.version })
      logEvent(db, '外部协作', '已收到候选，等待项目审核', room.id, grant.taskId)
    })
  }

  async #results() {
    if (!this.#options.receivePartnerResult || this.#closed) return
    const db = this.#client.store
    const table = this.#scope + '.results'
    for (const [id, ref] of db.entries<ResultRef>(table)) {
      if (this.#closed) return
      if (ref.retryAt > Date.now()) continue
      try {
        await this.#acceptRef(ref)
        if (!this.#closed) db.delete(table, id)
      } catch {
        if (this.#closed) return
        // The project callback uses grant + task as an idempotency key. A lost
        // receipt may be reconciled after local recovery or device transfer.
        if (ref.attempts === 0) logEvent(db, '外部协作', '待核对受托候选与项目执行权', ref.conversationId)
        ref.attempts++
        if (ref.attempts > 1) ref.retryAt = Date.now() + 1000 * Math.min(300, 2 ** ref.attempts)
        db.set(table, id, ref)
      }
    }
  }

  #candidate(room: ConversationView, msg: PlainMessage) {
    if (!plain(msg) || msg.revision !== room.revision || msg.conversationId !== room.id) return
    const { agents, links } = this.#rooms.state
    let agentId = room.asAgentId
    if (room.kind === 'task') {
      if (!agentId || !assigned(this.#rooms.state, room, msg, agentId)) return
    } else if (room.kind === 'ai') {
      if (!agentId || room.memberIds.length !== 2 || msg.agentId || msg.senderId !== room.ownerId ||
        msg.senderId === this.#self || msg.data !== undefined) return
    } else if (room.kind === 'agent') {
      if (!msg.agentId || msg.replyTo || msg.data !== undefined || room.agentIds.length !== 2 ||
        !room.agentIds.includes(msg.agentId) || !agents.some(a => a.id === msg.agentId && a.ownerId === msg.senderId)) return
      agentId = room.agentIds.find(id => id !== msg.agentId)
      if (!links.some(l => l.status === 'accepted' &&
        ((l.fromAgentId === msg.agentId && l.toAgentId === agentId) ||
         (l.toAgentId === msg.agentId && l.fromAgentId === agentId)))) return
    } else return
    if (!agentId || !room.agentIds.includes(agentId) ||
      !agents.some(a => a.id === agentId && !a.manager && a.ownerId === this.#self)) return
    return { conversationId: room.id, membershipId: room.membershipId,
      messageId: msg.id, seq: msg.seq, agentId, revision: room.revision }
  }

  #scan(room: ConversationView) {
    if (!((room.asAgentId && (room.kind === 'ai' || room.kind === 'task')) || room.kind === 'agent')) return
    const db = this.#client.store
    const table = this.#scope + '.cursor'
    const after = db.get<number>(table, room.membershipId) ?? 0
    const cursor = Math.min(room.lastSeq, this.#client.cursor(room.id))
    if (cursor <= after) return
    const messages = this.#since(room.id, after + 1)
    const answered = new Set(messages.filter(m => m.senderId === this.#self && m.agentId && m.replyTo)
      .map(m => hash(m.agentId, m.replyTo)))
    for (const msg of messages) {
      if (msg.seq <= after || msg.seq > cursor) continue
      const work = this.#candidate(room, msg)
      if (!work || answered.has(hash(work.agentId, msg.id))) continue
      // The durable queue contains references only, never chat content or a model secret.
      db.transaction(() => {
        this.#bus.publish({ scopeId: this.#scope, id: hash(work), type: eventType, source, target: receiver, data: work })
        db.set(table, room.membershipId, msg.seq)
      })
    }
    db.set(table, room.membershipId, cursor)
  }

  #current(work: Work) {
    if (this.#closed) return
    const room = this.#rooms.state.conversations.find(r => r.id === work.conversationId)
    if (!room || room.membershipId !== work.membershipId || room.revision !== work.revision) return
    const msg = this.#since(room.id, work.seq).find(m => m.id === work.messageId)
    if (!msg || !isDeepStrictEqual(this.#candidate(room, msg), work)) return
    const terms = room.kind === 'task' ? assigned(this.#rooms.state, room, msg, work.agentId) : undefined
    if (room.kind === 'task' && !terms) return
    if (terms && terms.payerId !== this.#self) {
      const grant = this.#rooms.state.collaborations.find(g => g.id === terms.grantId)
      if (!grant) return
      return {
        terms, prompt: msg.text, revision: relayDigest(terms, msg.text),
        disclosed: Object.hasOwn(msg.data as object, 'relay'),
        route: relayRoute(grant, msg.clientId, work.revision),
      }
    }
    const config = modelFor(this.#options.settings(), 'chat')
    if (terms && config.model !== terms.modelId) return
    return { terms, revision: config.revision, prompt: msg.text }
  }

  async #lease(agentId: string, expectedFence?: number) {
    const call = this.#client.call
    let state = await call<ControlStatus>('control.status', { agentId })
    if (state.restricted || state.recoveryPending || this.#closed || !this.#client.session.trusted ||
        !('deviceId' in state) || state.transfer || state.deletionSeq) return
    // Waiting for a payer can exceed one lease. Only extend a still-live
    // original lease. A new generation cannot inherit an outstanding claim.
    if (expectedFence !== undefined && (!state.active || state.fence !== expectedFence)) return
    // Reacquire an expired idle lease only on the same trusted device. A revoked
    // lease has no holder and a different device requires explicit handover.
    if (state.fence === 0 || (!state.active && state.deviceId === this.#device)) {
      state = await call<ControlStatus>('control.acquire', { agentId, expectedFence: state.fence,
        requestId: hash(this.#scope, agentId, 'activate', state.fence), confirmed: true })
    }
    if (!('deviceId' in state) || state.deviceId !== this.#device || !state.active ||
      state.transfer || state.deletionSeq || state.restricted || state.recoveryPending || this.#closed) return
    if (state.expiresAt < Date.now() + 240_000) {
      state = await call<ControlStatus>('control.renew', { agentId, fence: state.fence, requestId: randomUUID() })
    }
    if (state.active && !state.restricted && !state.recoveryPending && 'deviceId' in state &&
        state.deviceId === this.#device && !state.transfer && !state.deletionSeq) return state.fence
  }

  #save(work: Work, phase: Phase, reason: string) {
    if (!this.#closed) {
      const db = this.#client.store
      db.transaction(() => {
        const table = this.#scope + '.decisions'
        const id = hash(work)
        db.set<Decision>(table, id, { phase, reason, work })
        if (phase === 'sent' || phase === 'waiting' || phase === 'relay') {
          const { conversationId, membershipId, agentId } = work
          const room = this.#rooms.state.conversations.find(r => r.id === conversationId && r.membershipId === membershipId)
          const actor = this.#rooms.state.agents.find(a => a.id === agentId)
          logEvent(db, '受托智能体', reason, room?.title, undefined, actor?.name, conversationId, membershipId)
        }
      })
    }
    return { checkpoint: { phase, reason } }
  }

  async #deliver(work: Work, text: string, terms?: Delegation) {
    // Reserve the only send before crossing the transport boundary. The sync
    // client's own outbox reconciles a lost receipt under this same client ID.
    this.#client.store.transaction(() => {
      this.#save(work, 'sending', '核实发送结果')
      this.#client.store.delete(this.#scope + '.relays', hash(work))
    })
    const reply = await this.#client.send(work.conversationId, text, {
      clientId: hash('partner.reply', work.conversationId, work.messageId, work.agentId),
      agentId: work.agentId, replyTo: work.messageId, expectedRevision: work.revision,
      data: terms ? { type: 'partner.result', ...terms } : { type: 'partner.reply' },
    })
    if (reply.status !== 'sent') return this.#save(work, 'waiting', '回复等待原回执或本人确认，未重复发送')
    return this.#save(work, 'sent', terms ? '已提交协作候选，等待项目审核' : '已回复获准的对话')
  }

  async #relayResults() {
    const db = this.#client.store
    const table = this.#scope + '.relays'
    for (const [key, pending] of db.entries<PendingRelay>(table)) {
      if (this.#closed) return
      const { work, fence, terms } = pending
      const { agentId, conversationId, messageId, membershipId, revision } = work
      const command = { agentId, conversationId, messageId, membershipId, revision, fence, ...terms }
      const end = (reason: string) => db.transaction(() => {
        db.delete(table, key)
        this.#save(work, 'waiting', reason)
      })
      try {
        const result = await this.#client.call<RelayResult>('chat.relayResult', command)
        if (this.#closed) return
        if (result.status === 'waiting' || result.status === 'running') {
          if (Date.now() >= pending.leaseCheckAt) {
            const active = await this.#lease(agentId, fence)
            if (this.#closed) return
            if (active !== fence) end('原执行设备资格已变化，付款设备回执待核对')
            else db.set(table, key, { ...pending, leaseCheckAt: Date.now() + 120_000 })
          }
          continue
        }
        const source = this.#current(work)
        const answer = result.answer
        const text = result.status === 'ready' && answer && source?.disclosed &&
          isDeepStrictEqual(source.terms, terms) && isDeepStrictEqual(source.route, answer.route)
          ? await this.#client.openRelay(answer, 'answer') : undefined
        if (this.#closed) return
        // Recheck even when a withdrawal raced with a late model response.
        const checked = await this.#client.call<{ valid: boolean }>('chat.checkPartner', command)
        if (this.#closed) return
        if (checked.valid !== true || !text || this.#current(work)?.revision !== source?.revision) {
          end('付款设备的授权或回执待核对，未重复调用或交付')
          continue
        }
        await this.#deliver(work, text, terms)
      } catch {
        // Subsequent refreshes only look up the existing operation. Once
        // delivery began, never construct another reply on a transport error.
        if (!this.#closed && !db.get(table, key)) this.#save(work, 'waiting', '回复回执待核对，未重复发送')
      }
    }
  }

  async #execute(work: Work, signal: AbortSignal) {
    const wait = (reason: string) => this.#save(work, 'waiting', reason)
    try {
      const prior = this.#client.store.get<Decision>(this.#scope + '.decisions', hash(work))
      if (prior) {
        if (prior.phase === 'sent' || prior.phase === 'elsewhere' || prior.phase === 'relay') {
          return { checkpoint: { phase: prior.phase } }
        }
        return wait('请求已处理或结果待核对，未重复执行')
      }
      const source = this.#current(work)
      if (!source) return wait('请核对协作授权、会话范围和本机模型')
      const { prompt, terms, revision } = source
      if (sanitizeText(prompt, { source: 'text' }).status !== 'complete') return wait('输入含敏感内容，等待重新提供')
      if (source.route && !source.disclosed) return wait('等待原派工方明确批准向付款设备及指定模型披露摘录和回信')
      const fence = await this.#lease(work.agentId)
      if (!fence || signal.aborted || this.#closed) return wait('等待有效的执行设备与许可')
      const { agentId, conversationId, messageId, membershipId } = work
      const command = { agentId, conversationId, messageId, membershipId, revision: work.revision, fence, ...terms }
      const call = this.#client.call
      this.#save(work, 'claiming', '核实执行权')
      const claim = await call<{claimed: boolean}>('chat.claimPartner', command)
      if (claim.claimed !== true) return this.#save(work, 'elsewhere', '已有认领，未重复执行')
      const valid = async () => {
        if (signal.aborted || this.#closed) return false
        const checked = await call<{valid: boolean}>('chat.checkPartner', command)
        return checked.valid === true && !signal.aborted && !this.#closed && this.#current(work)?.revision === revision
      }
      if (!await valid()) return wait('授权或模型已经变化，未调用模型')
      if (source.route && terms) {
        // The reviewer must first receive the original claim ACK. Recovery
        // polls for the result only, never requeues a chargeable task.
        const db = this.#client.store
        const checkpoint = db.transaction(() => {
          db.set<PendingRelay>(this.#scope + '.relays', hash(work), { work, fence, terms, leaseCheckAt: Date.now() + 120_000 })
          return this.#save(work, 'relay', '等待获准的付款设备代发，本次回执待核对')
        })
        const ack = await call<{ queued: boolean }>('chat.queueRelay', command)
        if (ack.queued !== true && !this.#closed) {
          db.delete(this.#scope + '.relays', hash(work))
          return wait('本次披露或代发授权已变化，未调用模型')
        }
        return checkpoint
      }
      this.#save(work, 'generating', '已认领')
      const text = await this.#options.generate({
        requestId: hash('partner', work.agentId, work.conversationId, work.messageId),
        actorId: work.agentId, scopeId: work.conversationId, prompt, isolated: true,
        ...(terms && { taskId: 'partner.' + hash(work.conversationId, terms.grantId, terms.taskId) }),
      })
      if (!text.trim() || sanitizeText(text, { source: 'text' }).status !== 'complete') {
        return wait('答复内容需要复核，未发出')
      }
      if (!await valid()) return wait('授权或模型已经变化，结果未发送')
      return await this.#deliver(work, text, terms)
    } catch {
      return wait('协作处理待核对，请检查执行权、模型和回执')
    }
  }

  async refresh(): Promise<void> {
    if (this.#closed) return
    this.#again = true
    if (this.#running) return this.#running
    const pump = async () => {
      do {
        this.#again = false
        for (const room of this.#rooms.state.conversations) {
          this.#scan(room)
          this.#scanResults(room)
        }
        await Promise.all([this.#results(), this.#relayResults(), this.#relays.refresh()])
        if (this.#closed) return
        await this.#bus.drain({
          [receiver]: (item, signal) => this.#execute(item.event.data as Work, signal),
        }, { concurrency: 4, handlerTimeoutMs: 220_000 })
      } while (this.#again && !this.#closed)
    }
    this.#running = pump()
    try { await this.#running }
    catch (error) { if (!this.#closed) throw error }
    finally { this.#running = undefined }
  }
}

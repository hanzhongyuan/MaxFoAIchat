import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Store } from '../kernel/store/index.ts'
import type { PlainMessage, SyncClient } from '../app/sync/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { ExtractionView, ImpactView, Input, MemoryOutboxView, MemoryView } from '../shared/api.ts'
import { MemoryError, type MemoryManager, type MemoryPolicy, type MemoryCandidate, type MemoryRevision,
  type MemoryBasis, type MemoryKind, type MemorySuggestion } from '../harness/memory/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { digest, id, integer, logEvent, string } from './config.ts'
import { UserError } from './http.ts'
import { isProject, type Rooms } from './rooms.ts'
import { embed, embeddingInfo } from './embeddings.ts'
import { memoryOverlay } from './memory-overlay.ts'
import { analyzeSelected, original, readSource, sourceId, type LibraryOptions } from './extraction.ts'
import { componentView, memoryImplementation, memorySelection, sameComponents,
  type ComponentReplacement, type ComponentSelection, type ProjectComponents } from './library-components.ts'

const protocol = 'maxfo.memory.v1'
const hash = (...parts: unknown[]) => digest(JSON.stringify(parts))
const basisId = (scope: string, basis: MemoryBasis) => hash(scope, basis.references, basis.gaps)
const changed = () => new UserError('记忆版本或权限已变化，请重新核对')
const denied = () => new UserError('无权处理此范围的记忆')
function check(ok: unknown): asserts ok {
  if (!ok) throw changed()
}
function textOf(value: unknown) {
  const text = string(value, 16_000).trim()
  if (sanitizeText(text, { source: 'text' }).status !== 'complete') {
    throw new UserError('请先移除记忆中的凭据、私钥或附件原文')
  }
  return text
}

type Memory = MemoryRevision | MemoryCandidate
// Locally predicted revisions can share their number but not their authoring
// operation with a competing edit. Never use a version number alone to rebase.
const revisionKey = (row: Memory) => hash(row.scopeId, row.id, row.version, row.text,
  row.confirmed ? row.candidateId : [row.recordId, row.baseVersion])
function project(row: Memory): MemoryView {
  const { id, scopeId, version, text, confirmed } = row
  const view: MemoryView = { id, scopeId, version, text, confirmed }
  if (!row.confirmed) {
    const conflicts = row.comparisons.some(x => x.kind === 'conflict' && !x.pending) ||
      row.reviews?.some(x => x.kind === 'conflict')
    if (conflicts) view.warning = '与已确认记忆冲突。仅编辑候选仍不能确认，请先拒绝本条。如需更新规则，请修改原记忆并确认。'
  }
  return view
}
interface Space {
  partition: string
  selection: ComponentSelection
  policy: MemoryPolicy
  scopeId: string
  ownerId: string
  room?: ConversationView
  store: Store
  manager: MemoryManager
}
const context = (space: Space, actorId: string) => ({ actorId, scopeId: space.scopeId, purpose: 'chat' })
function workingCopy(space: Space): Space {
  const store = memoryOverlay(space.store)
  const Manager = memoryImplementation(space.selection)
  return { ...space, store, manager: new Manager(store, space.policy) }
}

/** The same harness is used for every account. Bind encrypted local rows to this
 * exact membership so leaving and rejoining never reopens an old projection. */
function sealedStore(client: SyncClient, partition: string): Store {
  const root = client.store
  const account = client.session.accountId
  const bucket = (name: string) => {
    // A late model receipt can arrive after logout. Never write it through the
    // client's new active account, even when using a fresh encrypted bucket.
    if (client.store !== root || client.session.accountId !== account) throw denied()
    return 'memory.' + hash(partition, name)
  }
  const get = <T>(name: string, key: string) => client.getSecret<{ key: string, value: T }>(bucket(name), digest(key))?.value
  const entries = <T>(name: string): [string, T][] => {
    const table = bucket(name)
    return client.secretKeys(table).map(ref => {
      const row = client.getSecret<{ key: string, value: T }>(table, ref)
      check(row && digest(row.key) === ref)
      return [row.key, row.value]
    })
  }
  return {
    get inTransaction() { return root.inTransaction },
    get,
    set: (name, key, value) => client.setSecret(bucket(name), digest(key), { key, value }),
    delete: (name, key) => client.deleteSecret(bucket(name), digest(key)),
    entries, list: <T>(name: string) => entries<T>(name).map(([, value]) => value),
    transaction: fn => root.transaction(fn),
    close() { /* The account client owns the database. */ },
  }
}

interface Event {
  action: 'save' | 'propose' | 'delete' | 'reject'
  key: string
  target?: string
  base: number
  text?: string
  candidate?: string
  topic?: string
  kind?: MemoryKind
}
interface Batch {
  action: 'extract'
  origin: string
  suggestions: MemorySuggestion[]
}
interface Historical {
  key: string
  id: string
  version: number
  text: string
  topic: string
  kind: MemoryKind
}
interface Page {
  action: 'history'
  manifest: string
  part: number
  count: number
  bytes: string
}
type Payload = { type: typeof protocol, scopeId: string, revision: number } & (Event | Page | Batch)
interface Receipt { id: string; version: number; removed?: true; candidates?: string[] }
interface ExtractionAttempt { eventId?: string }
interface PrivateDraft {
  order: number
  clientId: string
  event: Event & { action: MemoryOutboxView['action'] }
  expected?: string
  receipt: Receipt
  conflict?: string
  started?: true
}
const privateDrafts = (space: Space) => space.store.entries<PrivateDraft>('offline')
  .sort(([, left], [, right]) => left.order - right.order)
const privatePacket = (space: Space, draft: PrivateDraft): Payload =>
  ({ type: protocol, scopeId: space.scopeId, revision: 0, ...draft.event })

/** Signed routing metadata and a typed payload are both required. Message text
 * is deliberately ignored, including anything pasted from a previous approval. */
function payload(space: Space, msg: PlainMessage): Payload | undefined {
  const data = msg.data as Payload | undefined
  if (msg.status !== 'sent' || msg.agentId || msg.replyTo || msg.attachmentIds?.length ||
      data?.type !== protocol || data.scopeId !== space.scopeId) return
  if (space.room) {
    if (msg.mode !== 'message' || msg.conversationId !== space.scopeId ||
        msg.revision !== data.revision || msg.revision > space.room.revision) return
  } else if (msg.mode !== 'history' || data.revision !== 0) return
  if (msg.senderId !== space.ownerId && (!['propose', 'extract'].includes(data.action) ||
      !space.room?.memberIds.includes(msg.senderId))) return
  if (data.action === 'propose' && (data.key !== hash(msg.senderId, msg.clientId) || data.candidate)) return
  return data
}

/** All suggestions for a source enter together. A duplicate batch from another
 * device cannot reopen a suppressed origin or create duplicate candidates. */
function proposeBatch(space: Space, sender: string, event: Batch, ref: string, source?: string): Receipt {
  const { manager, store } = space
  const actor = context(space, sender)
  const originId = id(event.origin)
  check(/^[a-f0-9]{64}$/.test(originId) && Array.isArray(event.suggestions) && event.suggestions.length)
  check(manager.sourceState(actor, originId) === 'new')
  const seen = new Set<string>()
  const candidates = event.suggestions.map((suggestion, index) => {
    const text = textOf(suggestion?.text)
    const topic = string(suggestion.topic, 16_000)
    check(!space.room || source?.includes(text))
    check(topic === 'general' || text.includes(topic))
    check(!seen.has(text) && Array.isArray(suggestion.reviews) &&
      suggestion.reviews.every(r => r && typeof r.id === 'string' && Number.isSafeInteger(r.version)))
    seen.add(text)
    const operationId = hash(ref, index)
    const row = manager.propose(actor, { text, topic, kind: suggestion.kind },
      { operationId, originId, reviews: suggestion.reviews })
    check(!store.get('tombstones', row.recordId))
    store.set('keys', row.id, operationId)
    return row.id
  })
  return { id: originId, version: 1, candidates }
}

/** Apply exactly one approved operation or proposal. No chat source, attachment,
 * or application authority is reconstructed from the body of a memory. */
function apply(space: Space, sender: string, event: Event): Receipt {
  const { manager, store, ownerId } = space
  const reviewer = context(space, ownerId)
  const actor = context(space, sender)
  const base = integer(event.base)
  const key = id(event.key)
  const target = event.target === undefined ? undefined : id(event.target)
  if (event.action !== 'propose' && sender !== ownerId) throw denied()
  if (event.action === 'reject') {
    check(target && base > 0)
    manager.reject(reviewer, target, base)
    return { id: target, version: base, removed: true }
  }
  if (event.action === 'delete') {
    check(target && base > 0 && base < Number.MAX_SAFE_INTEGER)
    // A new member may receive an approved deletion while a paged history is
    // still in flight. Remember it even if there is no local record to erase.
    if (!manager.read(reviewer, target)) {
      const version = Math.max(store.get<number>('tombstones', target) ?? 0, base + 1)
      store.set('tombstones', target, version)
      return { id: target, version, removed: true }
    }
    const pending = manager.requestDelete(reviewer, target, base, { operationId: key })
    const deleted = manager.confirm(reviewer, pending.id, pending.version)
    store.set('tombstones', target, deleted.version)
    return { id: target, version: deleted.version, removed: true }
  }
  check(event.action === 'save' || event.action === 'propose')
  check(target ? base > 0 && !store.get('tombstones', target) : base === 0)
  const text = textOf(event.text)
  let candidate = event.candidate && event.action === 'save'
    ? manager.pending(reviewer).find(item => item.id === event.candidate) : undefined
  if (candidate) {
    check(store.get('keys', candidate.id) === key && candidate.baseVersion === base &&
      (!target || candidate.recordId === target))
    if (candidate.text !== text) {
      const topic = text.includes(candidate.topic) ? candidate.topic : 'general'
      candidate = manager.amend(reviewer, candidate.id, candidate.version, { text, topic })
    }
  } else {
    const input = { text, ...(event.topic && { topic: event.topic }), ...(event.kind && { kind: event.kind }) }
    candidate = target
      ? manager.edit(actor, target, base, input, { operationId: key })
      : manager.propose(actor, input, { operationId: key })
    if (event.candidate) check(candidate.id === event.candidate)
  }
  check(!store.get('tombstones', candidate.recordId))
  store.set('keys', candidate.id, key)
  if (event.action === 'propose') return { id: candidate.id, version: candidate.version }
  const row = manager.confirm(reviewer, candidate.id, candidate.version)
  return { id: row.id, version: row.version }
}

/** Publish only live records' approved revisions. New members must not gain any
 * earlier chat, evidence, private context, pending suggestion or erased value. */
function revisions(space: Space): Historical[] {
  const owner = context(space, space.ownerId)
  const rows = space.manager.list(owner).sort((a, b) => a.id.localeCompare(b.id))
  return rows.flatMap(item => space.manager.history(owner, item.id).map(r => ({
    id: r.id, version: r.version, text: r.text, topic: r.topic, kind: r.kind,
    key: id(space.store.get('keys', r.candidateId)),
  })))
}

function receiveHistory(space: Space, page: Payload & Page) {
  const count = integer(page.count, 1, 4096)
  const index = integer(page.part, 0, count - 1)
  const marker = hash(page.manifest, count)
  if (space.store.get('received', marker)) return
  const bucket = 'parts.' + marker
  space.store.set(bucket, String(index), string(page.bytes, 100_000))
  if (index !== count - 1) return
  const parts: Buffer[] = []
  for (let i = 0; i < count; i++) {
    const bytes = space.store.get<string>(bucket, String(i))
    check(bytes)
    parts.push(Buffer.from(bytes, 'base64'))
  }
  const decoded = Buffer.concat(parts).toString('utf8')
  check(page.manifest === hash(space.scopeId, page.revision, decoded))
  const entries = JSON.parse(decoded) as Historical[]
  check(Array.isArray(entries))
  const owner = context(space, space.ownerId)
  for (const row of entries) {
    const record = id(row.id)
    const version = integer(row.version, 1)
    if (space.store.get('tombstones', record)) continue
    const existing = space.manager.read(owner, record, version)
    if (existing) {
      check(existing.text === row.text && space.store.get('keys', existing.candidateId) === row.key)
      continue
    }
    const actual = apply(space, space.ownerId, {
      key: id(row.key), action: 'save', target: version === 1 ? undefined : record,
      base: version - 1, text: row.text, topic: row.topic, kind: row.kind,
    })
    check(actual.id === record && actual.version === version)
  }
  for (let i = 0; i < count; i++) space.store.delete(bucket, String(i))
  space.store.set('received', marker, true)
}

export class MemoryLibrary {
  readonly #client: SyncClient
  readonly #rooms: Rooms
  readonly #account: string
  readonly #database: Store
  readonly #spaces = new Map<string, Space>()
  #preview?: { key: string, space: Space, approved: string[] }
  readonly #stop = new AbortController()
  readonly #options: LibraryOptions
  readonly #analyzing = new Map<string, { scopeId: string, request: Promise<MemoryView[]>, attempt: ExtractionAttempt }>()
  readonly #extractions = new Map<string, { audience: string, view: ExtractionView, attempt: ExtractionAttempt }>()
  #queue: Promise<void> = Promise.resolve()

  constructor(client: SyncClient, rooms: Rooms, options: LibraryOptions = {}) {
    this.#client = client
    this.#rooms = rooms
    this.#account = client.session.accountId
    this.#database = client.store
    this.#options = options
    check(rooms.client === client && rooms.accountId === this.#account)
  }

  close() {
    this.#stop.abort()
    this.#preview = undefined
    this.#spaces.clear()
    this.#extractions.clear()
  }

  async drainExtractions() {
    await Promise.allSettled([...this.#analyzing.values()].map(row => row.request))
  }

  #session() {
    if (this.#stop.signal.aborted || this.#client.store !== this.#database ||
      this.#account !== this.#client.session.accountId) throw denied()
  }

  #current(scopeId: string) {
    this.#session()
    const room = this.#rooms.state.conversations.find(r => r.id === scopeId)
    if (!room || !isProject(room) || !room.membershipId || !room.memberIds.includes(this.#account)) return
    if (room.asAgentId && !this.#rooms.state.collaborations.some(c =>
      c.status === 'active' && c.conversationId === room.id && c.agentId === room.asAgentId &&
      c.ownerId === this.#account && c.approvals.memoryHistory && c.expiresAt > Date.now())) return
    return room
  }

  #space(scopeId: string): Space {
    this.#session()
    const room = scopeId === this.#account ? undefined : this.#current(scopeId)
    if (scopeId !== this.#account && !room) throw denied()
    const ownerId = room?.ownerId ?? this.#account
    const partition = hash(protocol, this.#account, scopeId, ownerId, room?.membershipId)
    let space = this.#spaces.get(partition)
    const store = space?.store ?? sealedStore(this.#client, partition)
    const selection = memorySelection(store)
    if (!space || !sameComponents(space.selection, selection)) {
      const policy: MemoryPolicy = {
        embed,
        // Weak overlaps on a common word or number should not defeat strong text hits.
        ...(embeddingInfo().kind === 'builtin' && { lookupFusion: { k: 5, weightByCosine: true } }),
        authorize: (ctx, action, sid) => {
          this.#session()
          if (sid !== scopeId || ctx.scopeId !== scopeId ||
              (room && this.#current(sid)?.membershipId !== room.membershipId)) return false
          if (action === 'replace') {
            const active = this.#current(sid)
            return !!active && !active.asAgentId && !active.staleMemberIds?.length &&
              active.ownerId === this.#account && ownerId === this.#account && ctx.actorId === this.#account
          }
          if (action === 'confirm' || action === 'delete' || action === 'scope') return ctx.actorId === ownerId
          // Replica import can bind validated opaque source IDs but cannot call models.
          return ['read', 'review', 'history', 'propose', 'source', 'extract'].includes(action)
        },
      }
      const Manager = memoryImplementation(selection)
      const manager = new Manager(store, policy)
      space = { partition, selection, policy, scopeId, ownerId, store, manager, room }
      manager.ensureScope(context(space, ownerId), { namespaceId: scopeId })
      this.#spaces.set(partition, space)
    }
    return { ...space, room }
  }

  #scopes() {
    return [this.#account, ...this.#rooms.state.conversations
      .filter(r => isProject(r) && this.#current(r.id)).map(r => r.id)]
  }

  #assertCurrent(space: Space) {
    this.#session()
    if (space.room) {
      const current = this.#current(space.scopeId)
      check(current?.membershipId === space.room.membershipId && current.revision === space.room.revision &&
        current.ownerId === space.ownerId && sameComponents(space.selection, memorySelection(space.store)))
    }
  }

  #ownedProject(scopeId: string) {
    const room = this.#current(scopeId)
    if (!room || room.asAgentId || room.ownerId !== this.#account || room.staleMemberIds?.length) throw denied()
    return this.#space(scopeId)
  }

  components(scopeId: string, scheduler: Pick<ProjectComponents, 'schedulerComponent'>) {
    const { selection } = this.#ownedProject(scopeId)
    if (!sameComponents(selection, scheduler.schedulerComponent(scopeId))) {
      throw new UserError('本群记忆和调度组件版本不一致，请先核实本机状态')
    }
    return componentView(selection)
  }

  /** A local, owner-only switch. Both stores have the same transaction owner.
   * No memory writer, signing key or authorization callback leaves the host. */
  async replaceComponents(scopeId: string, implementation: unknown, generation: unknown, port: ComponentReplacement) {
    if ((implementation !== 'scan' && implementation !== 'priority') || typeof generation !== 'number' ||
      !Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER) {
      throw new UserError('请核对本次组件选择和版本')
    }
    return this.#serial(async () => {
      const space = this.#ownedProject(scopeId)
      const expected = space.selection
      if (generation !== expected.generation || !sameComponents(expected, port.scheduler.schedulerComponent(scopeId))) {
        throw new UserError('组件版本已变化，请刷新后重新确认')
      }
      const current = () => {
        this.#assertCurrent(space)
        if (port.current() !== true || this.#ownedProject(scopeId).partition !== space.partition) throw denied()
        if ([...this.#analyzing.values()].some(row => row.scopeId === scopeId)) {
          throw new UserError('请等待本群的记忆提炼结束后再更换组件')
        }
      }
      current()
      await this.#sync(space, true, false)
      if (await port.authorize() !== true) throw new UserError('本机没有当前项目的调度资格')
      const room = await this.#client.call<ConversationView>('chat.room', { conversationId: scopeId })
      check(room.id === scopeId && isProject(room) && !room.asAgentId && room.ownerId === this.#account &&
        room.memberIds.includes(this.#account) && room.membershipId === space.room?.membershipId &&
        room.revision === space.room.revision && !room.staleMemberIds?.length)
      const next: ComponentSelection = { implementation, generation: generation + 1 }
      const installed = this.#database.transaction(() => {
        current()
        check((space.store.get<number>('import', 'through') ?? 0) >= room.lastSeq &&
          sameComponents(expected, port.scheduler.schedulerComponent(scopeId)))
        if (implementation === expected.implementation) return space
        const actor = context(space, this.#account)
        const evidence = (item: Space) => ({
          basis: item.manager.basis(actor), pending: item.manager.pending(actor), revisions: revisions(item),
        })
        const before = evidence(space)
        // Replace verifies the entire sealed ledger, including erased rows and
        // excluded origins. Only the read ordering changes for the new instance.
        const baseline = space.manager.replace(actor, space.policy)
        const Manager = memoryImplementation(next)
        const manager = next.implementation === 'scan' ? baseline : new Manager(space.store, space.policy)
        const candidate = { ...space, selection: next, manager }
        check(isDeepStrictEqual(before, evidence(candidate)))
        const probe = before.basis.references[0]
        const hits = manager.lookup(actor, probe?.id ?? '', 1).items
        check(probe ? hits.some(row => row.id === probe.id && row.version === probe.version) : !hits.length)
        port.scheduler.replaceSchedulerComponent(this.#database, scopeId, expected, next)
        current()
        check(sameComponents(next, port.scheduler.schedulerComponent(scopeId)))
        space.store.set('components', 'current', next)
        return candidate
      })
      // Publish the in-memory reference only after the root transaction succeeds.
      this.#spaces.set(space.partition, installed)
      return componentView(installed.selection)
    })
  }

  #rows(space: Space): Memory[] {
    const viewer = context(space, this.#account)
    const pending = space.manager.pending(viewer)
      .filter(row => space.ownerId === this.#account || row.proposedBy === this.#account)
    return [...pending, ...space.manager.list(viewer)]
  }

  #project(row: Memory): MemoryView {
    const view = project(row)
    if (row.scopeId === this.#account) view.revisionKey = revisionKey(row)
    return view
  }

  /** The signed ledger stays authoritative. Pending edits exist only in an
   * ephemeral working copy, rebuilt in local order after verified imports. */
  #working(space: Space, reconcile = false): Space {
    if (space.room) return space
    const drafts = privateDrafts(space).filter(([, draft]) => !draft.conflict)
    if (!drafts.length) {
      this.#preview = undefined
      return space
    }
    // Repeated state polls must not replay the whole local edit chain. The
    // authenticated cursor and immutable request ids also cover other windows.
    const key = hash(space.partition, space.store.get('import', 'through'), drafts.map(([ref]) => ref))
    if (!reconcile && this.#preview?.key === key) return this.#preview.space
    const local = workingCopy(space)
    const approved: string[] = []
    for (const [ref, draft] of drafts) {
      const prior = space.store.get<Receipt & { conflict?: true }>('receipts', ref)
      const target = draft.event.candidate ?? draft.event.target
      try {
        if (prior) {
          if (!reconcile) continue
          const accepted = this.#client.localPost(draft.clientId)
          check(!prior.conflict && isDeepStrictEqual(prior, draft.receipt) &&
            accepted?.status === 'sent' && isDeepStrictEqual(accepted.data, privatePacket(space, draft)))
          space.store.delete('offline', ref)
          continue
        }
        if (target) {
          const row = this.#rows(local).find(item => item.id === target)
          check(row && revisionKey(row) === draft.expected)
        }
        local.store.transaction(() => {
          const result = apply(local, this.#account, draft.event)
          check(isDeepStrictEqual(result, draft.receipt))
        })
        if (draft.event.action === 'save') approved.push(ref)
      } catch (error) {
        if (!(error instanceof UserError || error instanceof MemoryError &&
          ['invalid', 'changed', 'denied', 'conflict'].includes(error.code))) throw error
        if (!reconcile) continue
        // A conflicting draft is quarantined, never retried or used as context.
        draft.conflict = target && !this.#rows(space).some(item => item.id === target)
          ? '原记忆已删除或候选已处理，这份本机变更没有生效。'
          : '其他设备已修改记忆或相关依据，已保留同步版本。'
        space.store.set('offline', ref, draft)
      }
    }
    if (!reconcile) this.#preview = { key, space: local, approved }
    return local
  }

  outbox(): MemoryOutboxView[] {
    return privateDrafts(this.#space(this.#account)).map(([id, draft]) => ({
      id, recordId: draft.receipt.id, version: draft.receipt.version, action: draft.event.action,
      status: draft.conflict ? 'conflict' : 'pending',
      ...(draft.conflict && { reason: draft.conflict, ...(draft.event.text && { text: draft.event.text }) }),
    }))
  }

  view(): MemoryView[] {
    return this.#scopes().flatMap(scopeId => this.#rows(this.#working(this.#space(scopeId))).map(row => this.#project(row)))
  }

  /** Bind an undelivered candidate to the approved revisions, never to proposals. */
  basis(scopeId: string): string {
    const base = this.#space(scopeId)
    const space = this.#working(base)
    const basis = basisId(scopeId, space.manager.basis(context(space, this.#account)))
    // A speculative version 2 must never validate a different device's version
    // 2 when the context was assembled before reconciliation.
    const approved = this.#preview?.space === space && this.#preview.approved
    return approved && approved.length ? hash(basis, approved) : basis
  }

  /** Compare a host-bound candidate to this membership's confirmed revisions.
   * Never copy memory text into the index or read an erased value from a draft. */
  changesSince(scopeId: string, basis: string) {
    const space = this.#space(scopeId)
    if (!space.room || space.room.asAgentId || space.ownerId !== this.#account) throw denied()
    const actor = context(space, this.#account)
    const previous = space.store.get<MemoryBasis>('priorBases', basis)
    if (!previous || basisId(scopeId, previous) !== basis ||
        previous.references.some(ref => ref.scopeId !== scopeId)) return
    const { current, changed } = space.manager.revalidate(actor, previous)
    const old = new Map(previous.references.map(r => [r.id, r.version]))
    const next = new Map(current.references.map(r => [r.id, r.version]))
    const changes: ImpactView['changes'] = []
    let complete = previous.context === current.context && !previous.gaps.length && !current.gaps.length
    for (const id of changed) {
      if (changes.length >= 32) { complete = false; break }
      const from = old.get(id), to = next.get(id)
      if (!to) {
        changes.push({ id, kind: 'removed', from })
        continue
      }
      const history = space.manager.history(actor, id)
      const before = from && history.find(row => row.version === from)?.text
      const after = history.find(row => row.version === to)?.text
      if (!after || (from && !before)) complete = false
      changes.push({ id, kind: from ? 'updated' : 'added', from, to,
        ...(before && { before }), ...(after && { after }) })
    }
    return { changes, complete }
  }

  async search(scopeId: string, query: string, limit = 10): Promise<string[]> {
    await this.#queue
    const space = this.#working(this.#space(scopeId))
    const results = await space.manager.search(context(space, this.#account), query, limit)
    this.#assertCurrent(space)
    return results.map(row => row.text)
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(fn)
    this.#queue = result.then(() => {}, () => {})
    return result
  }

  async refresh(): Promise<readonly PlainMessage[] | undefined> {
    return this.#serial(async () => {
      for (const [partition, space] of this.#spaces) {
        if (space.room && this.#current(space.scopeId)?.membershipId !== space.room.membershipId) {
          this.#spaces.delete(partition)
        }
      }
      // Share only this refresh's verified private history with the host.
      // Group conversations, memory contents and cursors remain separate.
      let personal: readonly PlainMessage[] | undefined
      for (const scopeId of this.#scopes()) {
        const rows = await this.#sync(this.#space(scopeId), false)
        if (scopeId === this.#account) personal = rows
      }
      return personal
    })
  }

  async #sync(space: Space, force = true, share = true, drain = true): Promise<readonly PlainMessage[] | undefined> {
    const { room, store, scopeId } = space
    const previous = store.get<number>('import', 'through') ?? 0
    const publish = room && room.ownerId === this.#account && room.revision > 1 &&
      (store.get<number>('import', 'published') ?? 0) < room.revision
    if (!force && room && previous >= room.lastSeq && previous >= this.#client.cursor(scopeId) && !publish) return
    const incoming = room ? await this.#client.sync(scopeId) : await this.#client.syncPrivate()
    this.#assertCurrent(space)
    if (room && this.#client.cursor(scopeId) < room.lastSeq) throw changed()
    check(previous <= incoming.length)
    let sources: Map<string, PlainMessage> | undefined
    store.transaction(() => {
      let cursor = store.get<number>('import', 'through') ?? 0
      let prior: MemoryBasis | undefined
      const replica = room && room.ownerId !== this.#account
      const accept = (message: PlainMessage, packet: Payload & (Event | Batch), retry = false) => {
        const ref = hash(message.senderId, message.clientId)
        if (store.get('receipts', ref)) return
        // Only the owner can have project candidates. Keep one encrypted reference
        // list for the outgoing basis, in the same transaction as the accepted edits.
        if (room && space.ownerId === this.#account && (packet.action === 'save' || packet.action === 'delete')) {
          prior ??= space.manager.basis(context(space, this.#account))
        }
        try {
          const result = store.transaction(() => {
            if (packet.action !== 'extract') return apply(space, message.senderId, packet)
            let source: PlainMessage | undefined
            if (room) {
              sources ??= new Map(incoming.filter(original).map(row => [sourceId(scopeId, row), row]))
              source = sources.get(packet.origin)
              check(source && source.seq < message.seq && source.revision === message.revision)
            }
            return proposeBatch(space, message.senderId, packet, ref, source?.text)
          })
          store.set('receipts', ref, result)
        } catch (error) {
          // An owner edit can precede the first complete history on this membership.
          // Keep only the verified message position, never another copy of its text.
          if (replica && !retry && packet.action === 'save' && packet.target &&
              error instanceof MemoryError && error.code === 'changed' &&
              !space.manager.read(context(space, space.ownerId), packet.target)) {
            store.set('missingBases', ref, message.seq)
            return
          }
          // A conflicting edit is not a new version. Record the skipped operation
          // so one malformed or stale proposal cannot block unrelated revisions.
          if (!(error instanceof UserError) && !(error instanceof MemoryError &&
              ['invalid', 'changed', 'denied', 'conflict'].includes(error.code))) throw error
          store.set('receipts', ref, { conflict: true })
        }
      }
      for (const message of incoming) {
        if (message.seq <= cursor) continue
        check(message.seq === cursor + 1 && (!room || message.revision <= room.revision))
        cursor = message.seq
        const packet = payload(space, message)
        if (!packet) continue
        if (packet.action !== 'history') {
          accept(message, packet)
          continue
        }
        if (!replica) continue
        // A live add after a premature edit must not serve as that edit's base.
        // Only a record first restored by this history may release waiting edits.
        const waiting = packet.part === packet.count - 1 ? store.entries<number>('missingBases') : []
        const present = waiting.length
          ? new Set(space.manager.list(context(space, this.#account)).map(row => row.id)) : undefined
        receiveHistory(space, packet)
        // Recheck the original authorization and base in server order, before
        // later events. Deletions already took effect and still veto the edit.
        for (const [ref, seq] of waiting.sort((a, b) => a[1] - b[1])) {
          const source = incoming[seq - 1]
          check(seq < cursor && source?.seq === seq && hash(source.senderId, source.clientId) === ref)
          const edit = payload(space, source)
          if (edit?.action === 'save' && edit.target && !present?.has(edit.target) &&
              !store.get('tombstones', edit.target)) {
            if (!space.manager.read(context(space, space.ownerId), edit.target)) continue
            accept(source, edit, true)
          } else store.set('receipts', ref, { conflict: true })
          store.delete('missingBases', ref)
        }
      }
      if (prior && basisId(scopeId, prior) !== this.basis(scopeId)) {
        store.set('priorBases', basisId(scopeId, prior), prior)
      }
      if (cursor !== previous) store.set('import', 'through', cursor)
      if (!room) this.#working(space, true)
    })
    if (share && room && publish) await this.#share(space, room)
    if (!room) return drain ? this.#flushPrivate(space, incoming) : incoming
  }

  async #flushPrivate(space: Space, incoming: readonly PlainMessage[]) {
    // Every iteration starts from a contiguous authenticated history. A second
    // device can still win the race: only the resulting ordered receipt counts.
    for (const [ref, snapshot] of privateDrafts(space)) {
      if (snapshot.conflict) continue
      const draft = space.store.transaction(() => {
        const current = space.store.get<PrivateDraft>('offline', ref)
        if (current && !current.conflict && !current.started) {
          current.started = true
          space.store.set('offline', ref, current)
        }
        return current
      })
      if (!draft || draft.conflict) continue
      this.#assertCurrent(space)
      const label = draft.event.action === 'delete' ? '已删除一条记忆' : '记忆修订已提交'
      const result = await this.#client.savePrivate(draft.clientId, label, privatePacket(space, draft), { manualReplay:true })
      this.#assertCurrent(space)
      if (result.status !== 'sent') break
      const history = await this.#sync(space, true, false, false)
      check(history)
      incoming = history
      if (!space.store.get('receipts', ref)) break
    }
    return incoming
  }

  async #share(space: Space, room: ConversationView) {
    const rows = room.memberIds.length > 1 ? revisions(space) : []
    if (rows.length) {
      const encoded = JSON.stringify(rows)
      const manifest = hash(room.id, room.revision, encoded)
      const chunk = 64 * 1024
      const bytes = Buffer.from(encoded)
      const count = Math.ceil(bytes.length / chunk)
      check(count <= 4096)
      for (let part = 0; part < count; part++) {
        this.#assertCurrent(space)
        const data: Payload = {
          type: protocol, scopeId: room.id, revision: room.revision, action: 'history', manifest, part, count,
          bytes: bytes.subarray(part * chunk, (part + 1) * chunk).toString('base64'),
        }
        const message = await this.#client.send(room.id, '群记忆修订已同步', {
          clientId: hash(protocol, manifest, part), expectedRevision: room.revision, data,
        })
        if (message.status !== 'sent') throw new UserError('群记忆历史仍在核对，尚未完成同步')
      }
    }
    this.#assertCurrent(space)
    space.store.set('import', 'published', room.revision)
  }

  async #extract(scopeId: string, roomId: string, messageId: string, attempt: ExtractionAttempt): Promise<MemoryView[]> {
    const selection = await this.#serial(async () => {
      const space = this.#space(scopeId)
      const room = this.#rooms.room(roomId)
      if (!this.#options.settings || room.asAgentId || (isProject(room) ? room.id !== scopeId : scopeId !== this.#account)) {
        throw new UserError('请先选择获准的记忆模型，并核对消息和记忆的范围')
      }
      await this.#sync(space)
      const messages = space.room ? this.#client.messages(roomId) : await this.#client.sync(roomId)
      this.#assertCurrent(space)
      const source = readSource(this.#account, scopeId, room, messages.find(row => row.id === messageId))
      const actor = context(space, this.#account)
      if (space.manager.sourceState(actor, source.id) !== 'new') return
      return { space, room, source, actor, basis: this.basis(scopeId) }
    })
    if (!selection) return []
    const { space, room, source, actor, basis } = selection
    const same = (r: ConversationView) => r.id === room.id && r.membershipId === room.membershipId &&
      !r.asAgentId && r.ownerId === room.ownerId && r.revision === room.revision &&
      r.memberIds.includes(this.#account)
    const active = () => {
      this.#assertCurrent(space)
      return same(this.#rooms.room(roomId))
    }
    const verifyAudience = async () => {
      check(active())
      const current = await this.#client.call<ConversationView>('chat.room', { conversationId: roomId })
      check(active() && same(current))
    }
    // No library lock is held during inference. Navigation, sync and other edits
    // can proceed, and the final check rejects stale model output.
    const { proposals, live } = await analyzeSelected(this.#options, {
      actorId: this.#account, scopeId, store: space.store, source, active, verifyAudience,
      signal: this.#stop.signal,
    })
    return this.#serial(async () => {
      check(live())
      await this.#sync(space)
      await verifyAudience()
      if (space.manager.sourceState(actor, source.id) !== 'new') return []
      check(live() && this.basis(scopeId) === basis)
      if (!proposals.length) {
        space.manager.completeSource(actor, source.id)
        return []
      }
      const event: Batch = { action: 'extract', origin: source.id, suggestions: proposals }
      const receipt = await this.#commit(space, event, hash(protocol, this.#account, randomUUID()),
        hash('extract', source.id), source.text, attempt)
      const wanted = new Set(receipt.candidates)
      return this.#rows(space).filter(row => !row.confirmed && wanted.has(row.id)).map(row => this.#project(row))
    })
  }

  #audience(room: ConversationView) {
    return hash(room.id, room.membershipId, room.revision, room.ownerId, room.asAgentId)
  }

  extractions(roomId?: string): ExtractionView[] {
    this.#session()
    const room = this.#rooms.state.conversations.find(row => row.id === roomId)
    if (!room || room.asAgentId || !room.memberIds.includes(this.#account)) return []
    const audience = this.#audience(room)
    return [...this.#extractions.values()].filter(row => row.audience === audience).map(({ view, attempt }) => {
      // A send may have succeeded before the host lost its reply. Only the signed
      // event receipt for that attempt can resolve it, never a text or count match.
      if (view.status === 'unknown' && attempt.eventId) {
        const receipt = this.#space(view.scopeId).store.get<Receipt & { conflict?: true }>('receipts', attempt.eventId)
        if (receipt?.candidates) {
          view.status = 'done'
          view.candidates = receipt.candidates
          delete view.error
        } else if (receipt?.conflict) {
          view.status = 'failed'
          view.error = changed().message
        }
      }
      return structuredClone(view)
    })
  }

  async command(action: string, input: Input, offline = false): Promise<unknown> {
    if (offline && !['memory.history', 'memory.save', 'memory.confirm', 'memory.delete', 'memory.discard'].includes(action)) {
      throw denied()
    }
    if (action === 'memory.extract') {
      const scopeId = id(input.scopeId), roomId = id(input.conversationId), messageId = id(input.messageId)
      const audience = this.#audience(this.#rooms.room(roomId))
      const key = hash(scopeId, audience, messageId)
      const requestId = input.background === true ? id(input.requestId) : undefined
      const prior = this.#extractions.get(key)?.view
      if (requestId && prior && (prior.requestId === requestId || prior.status === 'running' || prior.status === 'unknown')) {
        return { requestId: prior.requestId }
      }
      const running = this.#analyzing.get(key)
      const attempt = running?.attempt ?? {}
      const request = running?.request ?? this.#extract(scopeId, roomId, messageId, attempt)
      if (!running) {
        this.#analyzing.set(key, { scopeId, request, attempt })
        const clear = () => this.#analyzing.delete(key)
        void request.then(clear, clear)
      }
      if (!requestId) return request
      // Do not hold the window's command queue through multiple model timeouts.
      // The normal state poll follows this exact attempt, including a lost acknowledgement.
      const view: ExtractionView = { scopeId, conversationId: roomId, messageId, requestId, status: 'running' }
      this.#extractions.delete(key)
      this.#extractions.set(key, { audience, view, attempt })
      void request.then(items => {
        view.status = 'done'
        view.candidates = items.map(item => item.id)
      }, error => {
        view.status = attempt.eventId ? 'unknown' : 'failed'
        view.error = error instanceof UserError ? error.message : '提炼未完成，请核对原消息和当前设置'
      }).then(() => {
        for (const [key, row] of this.#extractions) {
          if (this.#extractions.size <= 32) break
          if (row.view.status === 'done' || row.view.status === 'failed') this.#extractions.delete(key)
        }
      })
      return { requestId }
    }
    return this.#serial(async () => {
      if (offline && action !== 'memory.history' && !this.#client.canAskOffline()) {
        throw new UserError('本机离线授权已过期，请连接协作服务后再修改记忆')
      }
      if (action === 'memory.discard') return this.#discardPrivate(id(input.id))
      const selectedId = input.id === undefined ? undefined : id(input.id)
      const requestId = id(input.requestId ?? randomUUID())
      const clientId = hash(protocol, this.#account, requestId)
      const eventId = hash(this.#account, clientId)
      const scopeId = input.scopeId !== undefined ? id(input.scopeId) : offline ? this.#account :
        this.view().find(row => row.id === selectedId)?.scopeId ??
        (input.requestId && this.#space(this.#account).store.get('requests', eventId) ? this.#account : undefined)
      if (!scopeId) throw changed()
      if (offline && scopeId !== this.#account) throw denied()
      const baseSpace = this.#space(scopeId)
      const { store, room, ownerId } = baseSpace
      const owner = this.#account === ownerId
      if (!owner && !['memory.history', 'memory.propose'].includes(action)) throw denied()
      if (room?.asAgentId && action !== 'memory.history') throw denied()
      if (!offline) await this.#sync(baseSpace)
      const space = this.#working(baseSpace)
      const local = offline || space !== baseSpace
      const row = selectedId === undefined ? undefined : this.#rows(space).find(item => item.id === selectedId)
      if (action === 'memory.history') {
        check(row?.confirmed)
        return space.manager.history(context(space, this.#account), row.id).map(item => this.#project(item))
      }
      if (!room) check(!store.get('discarded', eventId))
      const draft = !room ? store.get<PrivateDraft>('offline', eventId) : undefined
      const prior = store.get<Receipt & { conflict?: true }>('receipts', eventId)
      const removal = !room ? store.get<Receipt>('removedLocal', eventId) : undefined
      const fingerprint = hash(action, selectedId, input.version, input.text)
      if (draft || prior || removal) {
        check(!prior?.conflict && !draft?.conflict && store.get('requests', eventId) === fingerprint)
        return this.#response(space, removal ?? draft?.receipt ?? prior!)
      }
      if (selectedId) check(row && integer(input.version, 1) === row.version &&
        (input.revisionKey === undefined || revisionKey(row) === input.revisionKey))
      let event: Event
      if (action === 'memory.delete') {
        check(row)
        event = { action: row.confirmed ? 'delete' : 'reject', key: eventId, target: row.id, base: row.version }
      } else {
        check(['memory.save', 'memory.confirm', 'memory.propose'].includes(action))
        if (action === 'memory.confirm') check(row && !row.confirmed)
        if (action === 'memory.propose') check(!row || row.confirmed)
        const text = textOf(action === 'memory.confirm' ? row?.text : input.text)
        const pending = row && !row.confirmed ? row : undefined
        const base = pending ? pending.baseVersion : row?.version ?? 0
        event = {
          action: action === 'memory.propose' ? 'propose' : 'save',
          text, base,
          key: pending ? id(store.get('keys', pending.id)) : eventId,
          ...(base && row ? { target: pending?.recordId ?? row.id } : {}),
          ...(pending ? { candidate: pending.id, kind: pending.kind,
            topic: text.includes(pending.topic) ? pending.topic : 'general' } : {}),
        }
      }

      if (local) {
        if (room || event.action === 'propose' || !this.#client.canAskOffline()) throw denied()
        const privateEvent = { ...event, action: event.action }
        return store.transaction(() => {
          const next = workingCopy(space)
          let receipt: Receipt
          try { receipt = apply(next, this.#account, event) }
          catch (error) {
            if (error instanceof MemoryError) throw new UserError(error.message)
            throw error
          }
          const order = (store.get<number>('import', 'offlineOrder') ?? 0) + 1
          const pending: PrivateDraft = {
            order, clientId, event: privateEvent,
            ...(row && { expected: revisionKey(row) }), receipt,
          }
          store.set('requests', eventId, fingerprint)
          const localOnly = this.#foldDeletion(baseSpace, pending)
          if (localOnly || pending.receipt !== receipt) store.set('removedLocal', eventId, receipt)
          if (!localOnly) {
            store.set('import', 'offlineOrder', order)
            store.set('offline', eventId, pending)
          }
          return this.#response(next, receipt)
        })
      }
      const receipt = await this.#commit(baseSpace, event, clientId, fingerprint)
      return this.#response(space, receipt)
    })
  }

  /** A never-sent local draft should not be uploaded just to delete it. If a
   * revision may already have left this device, preserve its original receipt
   * check and fold only the subsequent, definitely unsent changes. */
  #foldDeletion(space: Space, pending: PrivateDraft): boolean {
    if (pending.event.action !== 'delete') return false
    const edits = privateDrafts(space).filter(([, draft]) => !draft.conflict &&
      draft.event.action === 'save' && draft.receipt.id === pending.receipt.id)
    const unsent = edits.slice(edits.findLastIndex(([, draft]) => !!draft.started) + 1)
    const first = unsent[0]?.[1]
    if (!first) return false
    for (const [id] of unsent) {
      space.store.set('discarded', id, true)
      space.store.delete('offline', id)
    }
    // A privately confirmed suggestion was still a candidate on other devices.
    // Reject the original candidate rather than disclosing the offline edit.
    if (!first.event.base && first.event.candidate) {
      const candidate = this.#rows(space).find(row => row.id === first.event.candidate)
      check(candidate && !candidate.confirmed && revisionKey(candidate) === first.expected)
      pending.event = { action: 'reject', key: pending.event.key, target: candidate.id, base: candidate.version }
      pending.expected = first.expected
      pending.receipt = { id: candidate.id, version: candidate.version, removed: true }
      return false
    }
    if (!first.event.base) return true
    pending.expected = first.expected
    if (first.event.candidate) {
      const original = this.#rows(space).find(row => row.id === first.event.target)
      check(original?.confirmed && original.version === first.event.base)
      pending.expected = revisionKey(original)
    }
    pending.event.base = first.event.base
    pending.receipt = { ...pending.receipt, version: first.event.base + 1 }
    return false
  }

  #discardPrivate(ref: string) {
    const space = this.#space(this.#account)
    space.store.transaction(() => {
      const draft = space.store.get<PrivateDraft>('offline', ref)
      check(draft?.conflict)
      const post = this.#client.localPost(draft.clientId)
      if (post && post.status !== 'sent' && isDeepStrictEqual(post.data, privatePacket(space, draft))) {
        if (post.status === 'unknown') throw new UserError('请在联网核对发送回执后再放弃本机稿')
        this.#client.discard(draft.clientId)
      }
      space.store.set('discarded', ref, true)
      space.store.delete('offline', ref)
    })
    return { discarded:true }
  }

  async #commit(space: Space, event: Event | Batch, clientId: string, fingerprint: string, source?: string, attempt?: ExtractionAttempt) {
    const { store, scopeId, room } = space
    const eventId = hash(this.#account, clientId)
    // A dry transaction catches conflicts and stale evidence before disclosure.
    // The accepted message order decides concurrent saves from different devices.
    const dry = Symbol()
    try {
      store.transaction(() => {
        if (event.action === 'extract') proposeBatch(space, this.#account, event, eventId, source)
        else apply(space, this.#account, event)
        throw dry
      })
    } catch (error) {
      if (error instanceof MemoryError) throw new UserError(error.message)
      if (error !== dry) throw error
    }
    this.#assertCurrent(space)
    const data: Payload = { type: protocol, scopeId, revision: room?.revision ?? 0, ...event }
    const pending = event.action === 'extract' || event.action === 'propose'
    const label = pending ? '提交了记忆建议' : event.action === 'delete' ? '已删除一条记忆' : '记忆修订已提交'
    store.set('requests', eventId, fingerprint)
    if (attempt) attempt.eventId = eventId
    const result = room
      ? await this.#client.send(scopeId, label, { clientId, data, expectedRevision: room.revision })
      : await this.#client.savePrivate(clientId, label, data)
    this.#assertCurrent(space)
    if (result.status === 'queued') throw new UserError('记忆变更尚未发出，请恢复连接后核对')
    await this.#sync(space)
    const receipt = store.get<Receipt & { conflict?: true }>('receipts', eventId)
    if (!receipt) throw new UserError('记忆变更尚未取得回执，请先核对')
    check(!receipt.conflict)
    logEvent(this.#database, '长期记忆', pending ? '待确认' : receipt.removed ? '已移除' : '已确认', room?.id)
    return receipt
  }

  #response(space: Space, receipt: Receipt) {
    if (receipt.removed) return { id: receipt.id, version: receipt.version, deleted: true }
    const current = this.#rows(space).find(row => row.id === receipt.id && row.version === receipt.version)
    check(current)
    return this.#project(current)
  }
}

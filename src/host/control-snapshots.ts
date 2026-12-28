import { createHash, randomUUID } from 'node:crypto'
import type { SyncClient } from '../app/sync/index.ts'
import { schedulePeriod, scheduleStatus, verifySchedules, type ProjectGroup } from '../app/projects/index.ts'
import { reassignedFinishes, reviewProgress, type ReassignedFinish } from '../app/automation/transfer.ts'
import type { SavedProgress, TakeoverPreview } from '../shared/api.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { ControlStatus, Manifest } from '../cloud/control/index.ts'
import type { Input } from '../shared/api.ts'
import { UserError } from './http.ts'
import { normalizeRemovals, removeExcerpt, verifyRemovals, type RemovalRecord, type RemovalTarget } from './temporary-removals.ts'
import type { ExpiryGroup, ExpiryLimits } from './backup-expiry.ts'

export type OwnerStatus = Extract<ControlStatus, { expiresAt: number }>
export function unresolvedRemoval(s: OwnerStatus) {
  return !Number.isSafeInteger(s.deletionSeq) || s.deletionSeq < 0 ||
    (s.reconciledDeletionSeq ?? 0) !== s.deletionSeq || !!s.deletionSeq && !s.head
}
export interface ProjectHooks {
  snapshot: (conversationId: string) => unknown
  checkpoint?: (conversationId: string) => unknown
  restore: (conversationId: string, snapshot: unknown, expectedDigest?: string, acknowledged?: unknown) => void
  temporarySnapshot?: (conversationId: string) => unknown
  temporaryLimits?: (workspaceDeviceId: string, groups: ExpiryGroup[]) => Promise<ExpiryLimits | undefined>
  temporaryRestore?: (conversationId: string, snapshot: unknown, limits?: ReadonlyMap<string, number>) => void
  hasTemporary?: (conversationId: string) => boolean
  temporaryRestrict?: (conversationId: string, snapshot: unknown) => void
  temporaryFinish?: (conversationId: string, limits: ReassignedFinish[], purpose: Purpose) => void
  suspendForTransfer: (conversationId: string) => Promise<void>
  recover: (conversationId: string) => void
}

interface ProjectSnapshot {
  contract: string
  ownerId: string
  projectId: string
  workspaceDeviceId: string | null
  groups: Array<{ id: string, membershipId: string, data?: unknown, temporary?: unknown }>
}

type GroupRef = Pick<ConversationView, 'id' | 'membershipId'>

interface LocalHead {
  position: number
  hash: string | null
  deletionSeq?: number
  removalDigest?: string
  workspaceDeviceId: string | null
  content?: string
  progress?: string
  groups?: GroupRef[]
}

const contract = 'maxfo.project.snapshot.1'
const marker = 'host.control.snapshots'
const pending = marker + '.publishing'
const saved = marker + '.saved'
const archive = marker + '.branches'
export interface ProgressChoice { localDigest: string, record: () => void }
const restrictions = 'host.temporary.checked'
interface Publication { key: string; content: string; position: number }
const pieceLimit = 256 * 1024
const maxParts = 512
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const scope = (projectId: string, manifest: Pick<Manifest, 'batchId' | 'fence' | 'commitSeq' | 'previous' | 'controlRevision'>) =>
  JSON.stringify([contract, projectId, manifest.batchId, manifest.fence, manifest.commitSeq,
    manifest.previous, manifest.controlRevision])
const incomplete = () => new UserError('项目同步记录不完整或版本不兼容，不能接管')

// Only a holder can import. A separate, transaction-scoped proof lets a former
// holder apply restrictions without making the snapshot eligible for restore.
type Purpose = 'restore' | 'restrict'
const imports = new WeakMap<object, { client: SyncClient, conversationId: string, purpose: Purpose, deletions: boolean }>()
export function verifiedTemporary(snapshot: unknown, store: SyncClient['store'],
  conversationId: string, accountId: string, deviceId: string, purpose: Purpose = 'restore', deletions = false) {
  const scope = snapshot && typeof snapshot === 'object' ? imports.get(snapshot) : undefined
  return scope?.purpose === purpose && (!deletions || scope.deletions) &&
    scope.conversationId === conversationId && scope.client.store === store &&
    scope.client.session.accountId === accountId && scope.client.session.deviceId === deviceId
}

// Expiry can remove a temporary body while the original device is offline.
// Compare durable progress independently, retaining the full hash for publication.
function progressHash(body: ProjectSnapshot) {
  return sha(JSON.stringify({ ...body, groups: body.groups.map(({ temporary, ...group }) => group) }))
}

function removalDigest(records: readonly RemovalRecord[]) {
  return sha(JSON.stringify(records.map(({ kind, seq, position, reference }) => [kind, seq, position, reference])))
}

function localHead(body: ProjectSnapshot, content: string, { hash, position }: Pick<Manifest, 'hash' | 'position'>,
  records: readonly RemovalRecord[]): LocalHead {
  return { hash, position, deletionSeq: records.length, ...(records.length && { removalDigest: removalDigest(records) }),
    workspaceDeviceId: body.workspaceDeviceId, content, progress: progressHash(body),
    groups: body.groups.map(({ id, membershipId }) => ({ id, membershipId })) }
}

function verifyManifest(projectId: string, value: Manifest) {
  const { hash, batchId, fence, commitSeq, previous, hashes, controlRevision, position, committedAt, deletionSeq, bytes } = value
  if (value.kind !== 'snapshot' || value.contract !== contract || !Array.isArray(hashes) ||
      !hashes.length || hashes.length > maxParts || bytes < 1 || bytes > pieceLimit * maxParts) throw incomplete()
  const meta = { batchId, fence, commitSeq, kind: 'snapshot', contract, previous, hashes,
    controlRevision, position, committedAt, deletionSeq, bytes }
  const body = JSON.stringify([JSON.stringify(['project', projectId]), meta], (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  if (sha(body) !== hash) throw incomplete()
}

/** Each handoff is a complete encrypted cut across the primary group and its task groups.
 * A cloud receipt is not evidence that the recipient has applied it. */
export class ProjectSnapshots {
  readonly #client: SyncClient
  readonly #hooks?: ProjectHooks
  readonly #check: () => void
  readonly #prefix: string

  constructor(client: SyncClient, hooks: ProjectHooks | undefined, check: () => void) {
    this.#client = client
    this.#hooks = hooks
    this.#check = check
    const { accountId, identityVersion, deviceId } = client.session
    this.#prefix = JSON.stringify([accountId, identityVersion, deviceId])
  }

  read(projectId: string) {
    this.#check()
    return this.#client.store.get<LocalHead>(marker, this.#prefix + projectId)
  }

  #save(projectId: string, record: LocalHead) {
    this.#check()
    this.#client.store.set(marker, this.#prefix + projectId, record)
  }

  initialize(projectId: string, remote: OwnerStatus) {
    if (!this.read(projectId) && remote.active && !remote.head && !remote.recoveryPending && remote.fence === 1 &&
      remote.deviceId === this.#client.session.deviceId) {
      this.#save(projectId, { position: 0, hash: null, workspaceDeviceId: remote.deviceId })
    }
  }

  matches(projectId: string, state: OwnerStatus) {
    const local = this.read(projectId)
    return !!local && !unresolvedRemoval(state) && (local.deletionSeq ?? 0) === state.deletionSeq &&
      local.hash === (state.head?.hash ?? null) && local.position === (state.head?.position ?? 0)
  }

  async #call<T>(action: string, body: Input) {
    this.#check()
    const result = await this.#client.call<T>(action, body)
    this.#check()
    return result
  }

  #body(projectId: string, groups: GroupRef[], workspaceDeviceId: string | null, publish = false): ProjectSnapshot {
    return {
      contract, projectId, ownerId: this.#client.session.accountId, workspaceDeviceId,
      groups: groups.map(({ id, membershipId }) => ({ id, membershipId,
        data: publish && this.#hooks?.checkpoint ? this.#hooks.checkpoint(id) : this.#hooks?.snapshot(id) })),
    }
  }

  #localBody(projectId: string, groups: ConversationView[], prior: LocalHead, publish = false) {
    return this.#client.store.transaction(() => {
      const snapshot = this.#body(projectId, groups, prior.workspaceDeviceId, publish)
      for (const group of snapshot.groups) group.temporary = this.#hooks?.temporarySnapshot?.(group.id)
      return snapshot
    })
  }

  async #removals(projectId: string, status: OwnerStatus) {
    if (unresolvedRemoval(status)) throw incomplete()
    const records: RemovalRecord[] = []
    const references = new Set<string>()
    while (records.length < status.deletionSeq) {
      const page = await this.#call<{ items: RemovalRecord[], next: number, deletionSeq: number }>(
        'control.deletions', { projectId, after: records.length })
      if (page?.deletionSeq !== status.deletionSeq || !Array.isArray(page.items) ||
        !page.items.length || page.items.length > 100 || page.next !== records.length + page.items.length ||
        page.next > status.deletionSeq) throw incomplete()
      for (const row of page.items) {
        if (row?.kind !== 'temporary-v1' || row.seq !== records.length + 1 ||
          typeof row.reference !== 'string' || !/^temporary-v1:[0-9a-f]{64}$/.test(row.reference) ||
          references.has(row.reference) || !Number.isSafeInteger(row.position) ||
          row.position <= (records.at(-1)?.position ?? 0) || row.position >= status.head!.position) throw incomplete()
        records.push(row)
        references.add(row.reference)
      }
    }
    const local = this.read(projectId)
    if (local?.deletionSeq && (local.deletionSeq > records.length ||
        local.removalDigest !== removalDigest(records.slice(0, local.deletionSeq)))) throw incomplete()
    return records
  }

  async checkRemovals(projectId: string, status: OwnerStatus) {
    if (status.deletionSeq && this.matches(projectId, status)) await this.#removals(projectId, status)
  }

  async publish(projectId: string, groups: ConversationView[], status: OwnerStatus,
    committed?: (next: OwnerStatus) => void): Promise<OwnerStatus> {
    const prior = this.read(projectId)
    if (!prior || !this.matches(projectId, status) || status.recoveryPending) throw incomplete()
    const client = this.#client
    const body = this.#localBody(projectId, groups, prior, !status.transfer && !status.paused && !status.restricted)
    const records = status.deletionSeq ? await this.#removals(projectId, status) : []
    if (records.length) normalizeRemovals(body, records)
    const content = sha(JSON.stringify(body))
    if (status.head && content === prior.content) {
      if (!prior.groups) this.#save(projectId, localHead(body, content, status.head, records))
      return status
    }
    const { deletionSeq } = status
    const { reference, bytes, chunks, hashes } = this.#encode(projectId, status, body)
    // The remote commit might succeed just before a disconnect. Retain a small
    // local receipt so that a later refresh can confirm it without rewinding work.
    const publication: Publication = {
      key: scope(projectId, reference), content, position: prior.position + 1,
    }
    client.store.set(pending, this.#prefix + projectId, publication)
    let receipt: Manifest
    if (chunks.length <= 4) {
      receipt = await this.#call<Manifest>('control.append', { ...reference, deletionSeq, chunks })
    } else {
      await this.#stage(reference, chunks, hashes)
      receipt = await this.#call<Manifest>('control.commit', { ...reference, deletionSeq, hashes })
    }
    verifyManifest(projectId, receipt)
    if (scope(projectId, receipt) !== scope(projectId, reference) || receipt.position !== prior.position + 1 ||
      receipt.deletionSeq !== deletionSeq || receipt.bytes !== bytes.length || JSON.stringify(receipt.hashes) !== JSON.stringify(hashes)) {
      throw incomplete()
    }
    client.store.transaction(() => {
      this.#save(projectId, localHead(body, content, receipt, records))
      client.store.delete(pending, this.#prefix + projectId)
    })
    // No await between the durable marker and the live permission projection.
    // A concurrent worker can check its authority at any microtask boundary.
    const next = { ...status, head: receipt }
    committed?.(next)
    return next
  }

  async #stage({ projectId, fence, batchId }: { projectId: string, fence: number, batchId: string },
    chunks: string[], hashes: string[], check?: () => void) {
    for (const [index, chunk] of chunks.entries()) {
      check?.()
      const part = await this.#call<{ index: number, hash: string }>('control.stage', {
        projectId, fence, batchId, index, chunk,
      })
      if (part?.index !== index || part.hash !== hashes[index]) {
        throw new UserError('项目快照分片回执不一致，本次更改未提交')
      }
    }
  }

  #encode(projectId: string, status: OwnerStatus, body: ProjectSnapshot) {
    const { fence, head, revision: controlRevision } = status
    const reference = {
      projectId, fence, controlRevision, contract, batchId: randomUUID(), kind: 'snapshot',
      previous: head?.hash ?? null, commitSeq: head?.fence === fence ? head.commitSeq + 1 : 1,
    }
    const bytes = Buffer.from(this.#client.sealShared(scope(projectId, reference), body), 'base64url')
    if (bytes.length > pieceLimit * maxParts) throw new UserError('项目快照超过单次同步上限，移交已暂停')
    const chunks: string[] = []
    const hashes: string[] = []
    for (let n = 0; n < bytes.length; n += pieceLimit) {
      const part = bytes.subarray(n, n + pieceLimit)
      chunks.push(part.toString('base64'))
      hashes.push(sha(part))
    }
    return { reference, bytes, chunks, hashes }
  }

  async #download(projectId: string, groups: ConversationView[], status: OwnerStatus, prior?: LocalHead, restoring = false) {
    const { head, deletionSeq, revision: controlRevision } = status
    if (!head || unresolvedRemoval(status)) throw incomplete()
    const selected = prior ?? head
    if (prior && (!prior.hash || prior.position < 1 || prior.position >= head.position ||
        (prior.deletionSeq ?? 0) !== deletionSeq)) throw incomplete()
    const records = deletionSeq ? await this.#removals(projectId, status) : []
    const base = { projectId, controlRevision, deletionSeq }
    const page = await this.#call<{
      items: Array<Manifest & { chunks?: string[] }>, head: Manifest, next: number, hasMore: boolean,
    }>('control.sync', { ...base, after: selected.position - 1, limit: 1 })
    const item = page.items[0]
    if (!item || item.position !== selected.position || page.hasMore !== !!prior || page.next !== selected.position ||
      page.head.hash !== head.hash || item.hash !== selected.hash || item.deletionSeq !== deletionSeq) throw incomplete()
    verifyManifest(projectId, item)
    const parts: Buffer[] = []
    for (const [index, hash] of item.hashes.entries()) {
      const data = item.chunks ? item.chunks[index] : (await this.#call<{chunk: string}>('control.chunk', {
        ...base, position: selected.position, index,
      })).chunk
      if (typeof data !== 'string' || data.length > Math.ceil(pieceLimit / 3) * 4) throw incomplete()
      const part = Buffer.from(data, 'base64')
      if (sha(part) !== hash || part.toString('base64') !== data) throw incomplete()
      parts.push(part)
    }
    const bytes = Buffer.concat(parts)
    if (bytes.length !== item.bytes) throw incomplete()
    const body = this.#client.openShared<ProjectSnapshot>(scope(projectId, item), bytes.toString('base64url'))
    if (body?.contract !== contract || body.projectId !== projectId ||
      body.ownerId !== this.#client.session.accountId || !Array.isArray(body.groups) ||
      !body.groups.length || body.groups[0].id !== projectId ||
      new Set(body.groups.map(g => g.id)).size !== body.groups.length) throw incomplete()
    for (const g of body.groups) {
      if (!groups.some(r => r.id === g.id && r.membershipId === g.membershipId) ||
        !!this.#hooks !== (g.data !== undefined)) throw incomplete()
    }
    if (deletionSeq) verifyRemovals(body, records)
    if (prior && (sha(JSON.stringify(body)) !== prior.content || progressHash(body) !== prior.progress ||
      prior.workspaceDeviceId !== body.workspaceDeviceId)) throw incomplete()
    const limits = restoring && body.workspaceDeviceId && body.workspaceDeviceId !== this.#client.session.deviceId
      ? await this.#hooks?.temporaryLimits?.(body.workspaceDeviceId, body.groups) : undefined
    const latest = await this.#call<OwnerStatus>('control.status', { projectId })
    if (unresolvedRemoval(latest) || latest.revision !== controlRevision || latest.fence !== status.fence ||
        latest.deletionSeq !== deletionSeq || latest.head?.hash !== head.hash ||
        latest.head.position !== head.position) throw incomplete()
    return { latest, item, body, records, limits }
  }

  /** Only remove a selected workspace excerpt from the exact acknowledged cut.
   * The prepared body is detached. A lost response takes the normal download and
   * restore path, never the marker-only shortcut used for a local publication. */
  async prepareRemoval(projectId: string, groups: ConversationView[], status: OwnerStatus, target: RemovalTarget) {
    const prior = this.read(projectId)
    const room = groups.find(group => group.id === target.conversationId)
    if (!prior?.content || !status.head || !room || !this.matches(projectId, status) ||
        !this.#hooks?.temporaryRestore || !this.#hooks.temporarySnapshot) {
      throw new UserError('尚未核实本机与项目的完整同步进度，请同步后重试')
    }
    const { body, records, latest } = await this.#download(projectId, groups, status)
    if (!latest.active || latest.deviceId !== this.#client.session.deviceId || latest.paused ||
        latest.restricted || latest.transfer || latest.recoveryPending ||
        sha(JSON.stringify(body)) !== prior.content) throw incomplete()
    const checkLocal = (currentGroups: ConversationView[]) => {
      this.#check()
      if (!this.matches(projectId, status)) throw incomplete()
      const local = this.#localBody(projectId, currentGroups, prior)
      if (records.length) normalizeRemovals(local, records)
      if (sha(JSON.stringify(local)) !== prior.content) {
        throw new UserError('本机进度或摘录已变化，请完成同步后重新核对')
      }
    }
    checkLocal(groups)
    const { reference, sourceId, from, to } = removeExcerpt(body, target)
    const deletionSeq = status.deletionSeq + 1
    const position = status.head.position
    verifyRemovals(body, [...records, { kind: 'temporary-v1', reference, seq: deletionSeq, position }])
    const encoded = this.#encode(projectId, { ...status, revision: status.revision + 1 }, body)
    return {
      sourceId, from, to,
      submit: async (requestId: string, expiresAt: number, currentGroups: () => ConversationView[]) => {
        const checkTime = () => {
          if (expiresAt <= Date.now()) throw new UserError('移除预览已失效，请重新核对')
        }
        const staged = encoded.chunks.length > 4
        checkLocal(currentGroups())
        if (staged) {
          await this.#stage(encoded.reference, encoded.chunks, encoded.hashes, checkTime)
          checkLocal(currentGroups())
        }
        checkTime()
        const receipt = await this.#call<Manifest>('control.removeTemporary', {
          ...encoded.reference, requestId, confirmed: true, reference,
          ...(staged ? { hashes: encoded.hashes, expiresAt } : { chunks: encoded.chunks }),
          conversationId: room.id, membershipId: room.membershipId, roomRevision: room.revision,
          deletionSeq, expectedDeletionSeq: status.deletionSeq, expectedRevision: status.revision,
        })
        verifyManifest(projectId, receipt)
        if (scope(projectId, receipt) !== scope(projectId, encoded.reference) || receipt.position !== position + 1 ||
            receipt.deletionSeq !== deletionSeq || receipt.bytes !== encoded.bytes.length ||
            JSON.stringify(receipt.hashes) !== JSON.stringify(encoded.hashes)) throw incomplete()
        return receipt
      },
    }
  }

  #temporary(projectId: string, group: ProjectSnapshot['groups'][number], purpose: Purpose, deletions: boolean,
    expiries?: ReadonlyMap<string, number>) {
    const { id, temporary } = group
    const scope = { client: this.#client, conversationId: id, purpose, deletions }
    if (temporary !== undefined) {
      const apply = purpose === 'restore' ? this.#hooks?.temporaryRestore : this.#hooks?.temporaryRestrict
      if (!temporary || typeof temporary !== 'object' || !apply) throw incomplete()
      imports.set(temporary, scope)
      try { apply.call(this.#hooks, id, temporary, expiries) }
      finally { imports.delete(temporary) }
    }
    // Reassignment may leave no temporary packet at all. Bind completion to
    // this authenticated group and the same transaction as copy restrictions.
    if (!this.#hooks?.temporaryFinish) return
    const limits = reassignedFinishes(group.data, this.#client.session.accountId, projectId, id)
    if (!limits.length) return
    imports.set(limits, scope)
    try { this.#hooks.temporaryFinish(id, limits, purpose) }
    finally { imports.delete(limits) }
  }

  /** A former holder must learn shorter lifetimes, even if it never takes over again. */
  async restrictTemporary(projectId: string, currentGroups: () => ConversationView[], status: OwnerStatus) {
    const { head } = status
    const client = this.#client
    const hooks = this.#hooks
    if (!head || unresolvedRemoval(status) || client.session.locked || !hooks?.hasTemporary ||
      !hooks.temporaryRestrict || status.active && status.deviceId === client.session.deviceId) return
    const local = this.read(projectId)
    const key = this.#prefix + projectId
    const checked = client.store.get<Pick<LocalHead, 'position' | 'hash'> & { finishes?: boolean }>(restrictions, key)
    for (const prior of [local, checked]) {
      if (!prior || prior.position < head.position) continue
      if (prior.position !== head.position || prior.hash !== head.hash) throw incomplete()
    }
    // Preserve the rollback check even for old receipts. Older releases only
    // checked visible packets, so recheck them once for earlier assignments.
    if (checked?.position === head.position && (checked.finishes || !hooks.temporaryFinish) ||
      local?.position === head.position && !hooks.temporaryFinish) return
    const groups = currentGroups()
    if (groups.some(g => g.staleMemberIds?.length) ||
        !(status.deletionSeq && local) && !groups.some(g => hooks.hasTemporary?.(g.id))) return
    const { latest, item, body, records } = await this.#download(projectId, groups, status)
    const current = currentGroups()
    if (client.session.locked || latest.active && latest.deviceId === client.session.deviceId ||
      body.groups.some(g => !current.some(r => r.id === g.id && r.membershipId === g.membershipId &&
        !r.staleMemberIds?.length))) throw incomplete()
    client.store.transaction(() => {
      for (const g of body.groups) this.#temporary(projectId, g, 'restrict', !!records.length)
      // Never advance the recovery marker. Retry the same head on any failure.
      client.store.set(restrictions, key, { position: item.position, hash: item.hash, finishes: !!hooks.temporaryFinish })
    })
  }

  /** A read-only projection: no lease, local task import, activation or workspace access. */
  async preview(projectId: string, groups: ConversationView[], status: OwnerStatus) {
    if (unresolvedRemoval(status)) throw incomplete()
    const tasks: TakeoverPreview['tasks'] = []
    const schedules: TakeoverPreview['schedules'] = []
    if (!status.head) return { tasks, schedules }
    const { body } = await this.#download(projectId, groups, status)
    for (const entry of body.groups) {
      if (entry.data === undefined) continue
      const data = entry.data as { contract: string, id: string, owner: string, project: ProjectGroup }
      if (data?.contract !== 'automation/1' || data.id !== entry.id || data.owner !== body.ownerId ||
        data.project?.groupId !== entry.id || data.project.ownerId !== body.ownerId || data.project.projectId !== projectId ||
        !Array.isArray(data.project.tasks) || !Array.isArray(data.project.obligations)) throw incomplete()
      try { verifySchedules(data.project) } catch { throw incomplete() }
      const group = groups.find(r => r.id === entry.id)!.title
      for (const task of data.project.tasks) {
        if (task.deliveryReceipt || task.status === 'cancelled' ||
            !task.formal && task.status === 'accepted' && task.accepted?.reviewerId === data.project.adminId) continue
        if (typeof task.id !== 'string' || typeof task.title !== 'string' ||
          !['waiting', 'assigned', 'running', 'paused', 'submitted', 'accepted'].includes(task.status)) throw incomplete()
        tasks.push({ conversationId: entry.id, group, id: task.id, title: task.title, status: task.status })
      }
      for (const item of data.project.obligations) {
        if (item.kind !== 'periodic') continue
        if (!item.schedule) throw incomplete()
        const status = scheduleStatus(item)
        if (status === 'stopped') continue
        const { spec, issued } = item.schedule
        const { title, assigneeId, cadence, timeZone } = spec
        schedules.push({ conversationId: entry.id, group, id: item.id, title, assigneeId, cadence, timeZone, status,
          issued, nextAt: schedulePeriod(item.id, spec, issued).at })
      }
    }
    let review
    if (status.active && status.deviceId === this.#client.session.deviceId && status.recoveryPending && !status.transfer) {
      review = await this.#reviewConflict(projectId, groups, status, body)
    }
    return { tasks, schedules, review }
  }

  #taskList(body: ProjectSnapshot, groups: ConversationView[], showText = false): SavedProgress['tasks'] {
    return body.groups.flatMap(g => {
      const room = groups.find(r => r.id === g.id && r.membershipId === g.membershipId && !r.staleMemberIds?.length)
      if (!room) throw incomplete()
      const data = g.data as { project: ProjectGroup, links: [string, { failure?: string }][],
        documents: [string, { version: string, text: string }][] }
      if (data?.project?.ownerId !== body.ownerId || data.project.groupId !== g.id ||
        data.project.projectId !== body.projectId) throw incomplete()
      const meta = new Map(data.links)
      const docs = new Map(data.documents)
      return data.project.tasks.map(task => {
        const doc = task.submission && docs.get(task.submission.result)
        return { conversationId: g.id, group: room.title, id: task.id, title: task.title,
          status: task.deliveryReceipt || !task.formal && task.status === 'accepted' && task.accepted?.reviewerId === data.project.adminId
            ? 'delivered' as const : task.status === 'paused' && meta.get(task.id)?.failure
            ? 'failed' as const : task.status, ...(showText && doc && { version: doc.version, text: doc.text }) }
      })
    })
  }

  hasSaved(projectId: string) {
    return !!this.#client.store.get<string[]>(saved, this.#prefix + projectId)?.length
  }

  savedProgress(projectId: string, groups: ConversationView[]): SavedProgress[] {
    this.#check()
    const store = this.#client.store
    return (store.get<string[]>(saved, this.#prefix + projectId) ?? []).map(key => {
      const row = store.get<{ savedAt: number, body: ProjectSnapshot, digest: string }>(archive, key)
      if (!row || row.body.projectId !== projectId || row.body.ownerId !== this.#client.session.accountId ||
          progressHash(row.body) !== row.digest) throw incomplete()
      return { savedAt: row.savedAt, tasks: this.#taskList(row.body, groups, true) }
    })
  }

  async #reviewConflict(projectId: string, groups: ConversationView[], status: OwnerStatus, body: ProjectSnapshot) {
    const prior = this.read(projectId)
    const localTasks: TakeoverPreview['tasks'] = []
    let localDigest = ''
    try {
      if (!prior?.content || !prior.groups || prior.workspaceDeviceId !== body.workspaceDeviceId) throw incomplete()
      // Snapshot export can cache the current default model. Leave preview read-only.
      let original!: ProjectSnapshot
      const rollback = Symbol()
      try {
        this.#client.store.transaction(() => {
          original = this.#body(projectId, groups, prior.workspaceDeviceId)
          throw rollback
        })
      } catch (error) { if (error !== rollback) throw error }
      localTasks.push(...this.#taskList(original, groups))
      localDigest = progressHash(original)
      if (localDigest === prior.progress || prior.groups.length !== groups.length ||
          body.groups.length !== groups.length) throw incomplete()
      const previous = (await this.#download(projectId, groups, status, prior)).body
      for (const g of original.groups) {
        const base = previous.groups.find(p => p.id === g.id)?.data
        const incoming = body.groups.find(p => p.id === g.id)?.data
        reviewProgress(g.id, body.ownerId, base, g.data, incoming)
      }
      return { localTasks, localDigest, canAdopt: true }
    } catch {
      return { localTasks, localDigest, canAdopt: false,
        reason: '共同进度、候选、验收或未决操作未能核实。本机记录已保留，可放弃本次接管，在最近完成同步的设备重新接管。' }
    }
  }

  async restore(projectId: string, groups: ConversationView[], status: OwnerStatus, allowMissing: boolean,
    choice?: ProgressChoice) {
    const { head, deletionSeq } = status
    if (unresolvedRemoval(status)) throw incomplete()
    if (this.matches(projectId, status)) {
      if (choice) throw incomplete()
      return
    }
    const local = this.read(projectId)
    if (local && (local.position >= (head?.position ?? 0) || (local.deletionSeq ?? 0) > deletionSeq)) throw incomplete()
    if (!head) {
      if (!allowMissing) throw new UserError('旧设备尚无完整同步进度，需手动确认接管')
      this.#save(projectId, { hash: null, position: 0, workspaceDeviceId: null })
      return
    }
    if (choice && (!local?.content || !local.groups || !status.recoveryPending || status.transfer ||
        !status.active || status.deviceId !== this.#client.session.deviceId || !choice.localDigest ||
        local.groups.length !== groups.length)) throw incomplete()
    const previousBody = choice ? (await this.#download(projectId, groups, status, local)).body : undefined
    const { latest, item, body, records, limits } = await this.#download(projectId, groups, status, undefined, true)
    if (latest.deviceId !== this.#client.session.deviceId || !latest.active) throw incomplete()
    const store = this.#client.store
    store.transaction(() => {
      const publication = store.get<Publication>(pending, this.#prefix + projectId)
      const content = sha(JSON.stringify(body))
      const ours = publication?.key === scope(projectId, item) && publication.content === content &&
        publication.position === item.position
      if (choice && (ours || !latest.recoveryPending || latest.transfer ||
        body.workspaceDeviceId !== local?.workspaceDeviceId || body.groups.length !== groups.length)) throw incomplete()
      if (!ours) {
        // Compare the exact prior roster. New groups must pass first-import checks.
        // Older markers without a roster still require a full local match.
        const previous = local?.groups ?? groups
        if (local?.content && previous.some(old => !body.groups.some(g =>
          g.id === old.id && g.membershipId === old.membershipId))) throw incomplete()
        const original = local?.content && this.#body(projectId, previous, local.workspaceDeviceId)
        if (choice) {
          if (!original || !previousBody || progressHash(original) !== choice.localDigest ||
              choice.localDigest === local?.progress || this.read(projectId)?.hash !== local?.hash) throw incomplete()
          const key = this.#prefix + projectId
          const branch = randomUUID()
          store.set(archive, branch, { savedAt: Date.now(), body: original, digest: choice.localDigest })
          store.set(saved, key, [branch, ...store.get<string[]>(saved, key) ?? []])
          choice.record()
        } else if (original && sha(JSON.stringify(original)) !== (local?.progress ?? local?.content)) {
          throw new UserError('本机项目进度与上次移交记录不一致，请先核对冲突')
        }
        for (const g of body.groups) {
          const prior = original ? original.groups.find(entry => entry.id === g.id)?.data : undefined
          const expected = prior && typeof prior === 'object' && 'digest' in prior && typeof prior.digest === 'string'
            ? prior.digest : undefined
          const acknowledged = previousBody?.groups.find(p => p.id === g.id)?.data
          if (choice && (!acknowledged || !expected || !this.#hooks)) throw incomplete()
          this.#hooks?.restore(g.id, g.data, expected, acknowledged)
          this.#temporary(projectId, g, 'restore', !!records.length, limits?.get(g.id))
        }
      }
      // A skipped assignment or missing restriction cannot count as a cleanup.
      if (records.length) {
        const local = this.#localBody(projectId, groups, { hash: item.hash, position: item.position,
          workspaceDeviceId: body.workspaceDeviceId })
        normalizeRemovals(local, records)
      }
      this.#save(projectId, localHead(body, content, item, records))
      store.delete(pending, this.#prefix + projectId)
    })
  }
}

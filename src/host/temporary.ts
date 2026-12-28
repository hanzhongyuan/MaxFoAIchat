import { basename } from 'node:path'
import type { ReassignedFinish } from '../app/automation/transfer.ts'
import { capture, locate, locateRoot, safePath } from '../app/workspace/paths.ts'
import {
  TemporaryCopies, sanitizeText, type CopyContext, type CopyPacket, type CopyRange, type GuardedText,
} from '../harness/copies/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input, ProjectView, Settings, TaskView } from '../shared/api.ts'
import { bool, digest, id, integer, string } from './config.ts'
import { verifiedTemporary } from './control-snapshots.ts'
import { UserError } from './http.ts'
import { TaskModels } from './task-model.ts'

interface Options {
  accountId: string
  deviceId: string
  settings: () => Pick<Settings, 'workspace' | 'retentionDays'>
  project: (conversationId: string) => ProjectView | undefined
  canRun: (actorId: string, conversationId: string) => boolean
  /** Membership only. During a verified handoff both schedulers are frozen. */
  canShare: (actorId: string, conversationId: string) => boolean
  authorize: (conversationId: string, kind: 'generate' | 'deliver') => Promise<boolean>
}

interface Snapshot {
  contract: 'temporary/1'
  conversationId: string
  accountId: string
  from: string
  packets: CopyPacket[]
}

interface SourceReference {
  taskId: string
  sourceId: string
  version: string
  range?: { from: number, to: number }
  expiresAt?: number
}

const fields: Record<string, string[]> = {
  'temporary.capture': ['path', 'from', 'to', 'confirmed'],
  'temporary.read': ['id', 'version', 'needOriginal'],
  'temporary.page': ['limit', 'after', 'query'],
  'temporary.coverage': ['sourceId', 'version', 'from', 'to'],
}
const active = 'app.taskCopies'
// Keep opaque IDs for propagating revocations and expiry after page() stops listing them.
const sent = 'host.temporary.sent'
const removed = 'host.temporary.removed'
interface DeletedCopy { id: string, actorId: string }
const maxBytes = 512 * 1024
const denied = () => new UserError('请核对本机调度权、任务归属和智能体的当前访问权限')
const invalid = () => new UserError('任务临时副本的来源、版本或权限不匹配，已暂停恢复')
const key = (...parts: unknown[]) => digest(JSON.stringify(parts))
const completed = (project: ProjectView, task: TaskView) =>
  project.status === 'closed' || task.status === 'delivered' || task.status === 'cancelled'

function lines(input: Input): CopyRange {
  const from = integer(input.from, 1)
  return { unit: 'line', from, to: integer(input.to, from) }
}

function privateName(name: string) {
  const part = name.normalize('NFKC').trim().toLowerCase()
  return part.startsWith('.') || /(?:\p{Cf}|密码|密钥|秘钥|凭证|凭据|私钥|令牌|恢复码|助记词)/u.test(part) ||
    /(?:^|[-_.\s])(?:env|passw(?:or)?ds?|secrets?|tokens?|keys?|credentials?|cookies?|session|recovery|id_rsa|id_ed25519|vault|pem|pfx|p12)(?:$|[-_.\s])/u.test(part) ||
    sanitizeText('x', { field: part.replace(/\.[^.]+$/, '') }).status !== 'complete'
}

function excerpt(text: string, path: string, range: CopyRange): GuardedText {
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text) ||
    /^\s*(?:%PDF-|GIF8[79]a|<svg\b|<\?xml[^>]*>\s*<svg\b|iVBORw0KGgo|JVBERi0|UEsDB|\/9j\/)/iu.test(text)) {
    throw new UserError('仅支持 UTF-8 编码的纯文本，不能读取原件载荷')
  }
  const separator = /\r\n|[\r\n\u2028\u2029]/u
  const raw = text.split(separator)
  if (range.to > raw.length - Number(raw.at(-1) === '')) throw new UserError('所选行号超出文件范围')
  // Check the complete logical source first. A selected range may start inside
  // a private key or a continuation of a credential on the previous line.
  if ((/\.csv$/i.test(path) || /[,;\t|]/u.test(raw[0])) && raw[0].split(/[,;\t|]/u).some(field =>
    sanitizeText('x', { field: field.trim().replace(/^"|"$/g, '') }).status !== 'complete')) {
    return { status: 'restricted', gaps: [{ reason: 'credential' }], text: '' }
  }
  const guarded = sanitizeText(text, { source: 'tool', maxBytes })
  if (guarded.status === 'restricted') return guarded
  const safe = guarded.text.split(separator)
  if (safe.length !== raw.length) return { status: 'restricted', gaps: [{ reason: 'ambiguous' }], text: '' }
  const gaps = guarded.gaps.filter(g => g.line === undefined || g.line >= range.from && g.line <= range.to)
    .map(g => g.line === undefined ? g : { reason: g.reason, line: g.line - range.from + 1 })
  return { text: safe.slice(range.from - 1, range.to).join('\n'), gaps, status: gaps.length ? 'partial' : 'complete' }
}

/** A local, explicitly selected workspace source. No path, bytes or filesystem capability becomes a packet. */
function selected(directory: string, input: Input, scope: string) {
  const range = lines(input)
  try {
    const path = safePath(string(input.path, 4096))
    if (!/\.(?:txt|md|markdown|csv)$/i.test(path) || path.split('/').some(privateName) ||
      privateName(basename(directory))) throw new UserError('请选择工作区内可共享的 TXT、Markdown 或 CSV 文件')
    const root = locateRoot(directory)
    const file = capture(locate(root, path).full, maxBytes)
    if (file) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(file.content)
      return { range, version: file.version, sourceId: key('workspace', scope, root.identity, path),
        guarded: excerpt(text, path, range) }
    }
  } catch (error) {
    if (error instanceof UserError) throw error
  }
  throw new UserError('无法读取所选文件，请核对工作区、相对路径和 UTF-8 编码。文件限 512 KiB，禁止链接。')
}

export class HostTemporary {
  readonly #store: Store
  readonly #options: Options
  readonly #keys: TaskModels
  readonly #timer: ReturnType<typeof setInterval>
  #closed = false

  constructor(store: Store, options: Options) {
    this.#store = store
    this.#options = options
    this.#keys = new TaskModels(store, options.accountId)
    const cleanup = new TemporaryCopies(store, { accountId: options.accountId, deviceId: options.deviceId })
    cleanup.cleanup()
    this.#timer = setInterval(() => {
      // Logical expiry is enforced independently at read time. A busy store
      // can retry physical cleanup on the next pass or after a restart.
      try { if (!this.#closed) cleanup.cleanup() } catch { /* retry on the next pass */ }
    }, 60_000)
    this.#timer.unref()
  }

  close() {
    this.#closed = true
    clearInterval(this.#timer)
  }

  #project(conversationId: string) {
    const project = !this.#closed && this.#options.project(conversationId)
    if (!project || project.conversationId !== conversationId) throw denied()
    return project
  }

  #scope(project: ProjectView, task: TaskView, verified?: Snapshot, purpose: 'restore' | 'restrict' = 'restore') {
    const { accountId, deviceId, canShare } = this.#options
    const { conversationId } = project
    const taskId = this.#keys.key(conversationId, task.id)
    const actorId = task.assigneeId
    const ctx = { taskId, actorId, workId: taskId, runId: taskId }
    // The transport addresses the authorized holder of this task, not a
    // guessed device. Rebind only after the current head and lease are verified.
    const target = key('temporary/1', accountId, taskId)
    const copies = new TemporaryCopies(this.#store, {
      accountId, deviceId,
      authorize: (context, ref, action, peer) => !this.#closed && context.taskId === taskId &&
        context.actorId === actorId && ref.taskId === taskId && ref.actorId === actorId &&
        (purpose === 'restrict' ? action === 'restrict' : action !== 'restrict') &&
        canShare(actorId, conversationId) && (action !== 'sync' || peer === target),
      verifyTransfer: (_, packet) => !!verified && packet.from === verified.from &&
        verifiedTemporary(verified, this.#store, conversationId, accountId, deviceId, purpose),
    })
    return { ctx, copies, target }
  }

  #finish(ctx: CopyContext & { taskId: string }) {
    if (!this.#store.get(active, ctx.taskId)) return
    // Cleanup spans earlier assignees even after they leave the group. Its
    // narrowly scoped archive never serves a command or creates a packet.
    const { accountId, deviceId, settings } = this.#options
    const archive = new TemporaryCopies(this.#store, {
      accountId, deviceId, authorize: (context, ref, action) => !this.#closed && action === 'finish' &&
        context.taskId === ctx.taskId && ref.taskId === ctx.taskId,
    })
    this.#store.transaction(() => {
      archive.finishIfPresent(ctx, settings().retentionDays * 86_400_000)
      this.#store.delete(active, ctx.taskId)
    })
  }

  /** Current task permissions only. Listing must never start retention, read paths or return excerpts. */
  async recoverySources(conversationId: string): Promise<SourceReference[]> {
    const { authorize, canRun, canShare } = this.#options
    if (this.#closed || !await authorize(conversationId, 'generate')) throw denied()
    const project = this.#project(conversationId)
    const references: SourceReference[] = []
    for (const task of project.tasks) {
      if (task.status === 'cancelled' || !canRun(task.assigneeId, conversationId) ||
        !canShare(task.assigneeId, conversationId)) continue
      const { ctx, copies } = this.#scope(project, task)
      let after: string | undefined
      do {
        const page = copies.page(ctx, { after, limit: 100 })
        for (const item of page.items) {
          if (item.source !== 'tool' || item.sync !== 'text' || item.range?.unit !== 'line' ||
            !/^[a-f0-9]{64}$/.test(item.sourceId) || !/^[a-f0-9]{64}$/.test(item.version)) continue
          const { sourceId, version, expiresAt, range: { from, to } } = item
          references.push({ taskId: task.id, sourceId, version, expiresAt,
            ...(item.coverage === 'complete' && { range: { from, to } }) })
        }
        after = page.next
      } while (after)
    }
    return references
  }

  async command(action: string, input: Input) {
    input = { ...input }
    if (!Object.hasOwn(fields, action) || Object.keys(input).some(k =>
      !['requestId', 'conversationId', 'taskId', 'actorId', ...fields[action]].includes(k))) throw denied()
    const conversationId = id(input.conversationId)
    const taskId = id(input.taskId)
    const actorId = id(input.actorId)
    const directory = this.#options.settings().workspace
    const reading = action === 'temporary.capture'
    if (reading && input.confirmed !== true) throw new UserError('请明确确认本次工作区文件、行号和任务')
    if (this.#closed || !await this.#options.authorize(conversationId, reading ? 'deliver' : 'generate') ||
      !this.#options.canRun(actorId, conversationId) || !this.#options.canShare(actorId, conversationId)) throw denied()
    const project = this.#project(conversationId)
    const task = project.tasks.find(t => t.id === taskId && t.assigneeId === actorId)
    if (!task || task.status === 'cancelled') throw denied()
    const { ctx, copies } = this.#scope(project, task)
    if (reading) {
      if (completed(project, task) || project.status !== 'active' || !directory ||
        this.#options.settings().workspace !== directory) throw denied()
      const source = selected(directory, input, ctx.taskId)
      const operation = input.requestId === undefined ? key(source.sourceId, source.version, source.range) : id(input.requestId)
      const workId = key('workspace-read', ctx.taskId, actorId, operation)
      const run = { ...ctx, workId, runId: workId }
      return this.#store.transaction(() => {
        const ref = copies.save(run, { ...source, operationId: workId, source: 'tool', sync: 'text' })
        this.#store.set(active, ctx.taskId, run)
        return ref
      })
    }
    if (completed(project, task)) this.#finish(ctx)
    if (action === 'temporary.read') return copies.read(ctx, id(input.id), {
      version: input.version === undefined ? undefined : id(input.version),
      needOriginal: input.needOriginal === undefined ? false : bool(input.needOriginal),
    })
    if (action === 'temporary.coverage') return copies.coverage(ctx, id(input.sourceId), id(input.version), lines(input))
    return copies.page(ctx, {
      after: input.after === undefined ? undefined : id(input.after),
      limit: input.limit === undefined ? undefined : integer(input.limit, 1, 100),
      query: input.query === undefined ? undefined : string(input.query, 1024, true),
    })
  }

  /** Keep the original actor on a verified removal across reassignment. This
   * restricted view cannot read a body, capture a file or transfer active data. */
  #deletion(taskId: string, entry: DeletedCopy, snapshot?: Snapshot, purpose: 'restore' | 'restrict' = 'restrict') {
    const { accountId, deviceId } = this.#options
    const { actorId, id } = entry
    const ctx = { taskId, actorId, workId: taskId, runId: taskId }
    const target = key('temporary/1', accountId, taskId)
    const copies = new TemporaryCopies(this.#store, {
      accountId, deviceId,
      authorize: (context, ref, action, peer) => !this.#closed && context.taskId === taskId &&
        context.actorId === actorId && ref.taskId === taskId && ref.actorId === actorId && ref.id === id &&
        (action === 'sync' && peer === target || !!snapshot &&
          (action === 'restrict' || action === 'restore' && purpose === 'restore')),
      verifyTransfer: (_, packet) => !!snapshot && packet.from === snapshot.from &&
        packet.kind === 'deleted' && !packet.body && !packet.digest && packet.ref.id === id &&
        verifiedTemporary(snapshot, this.#store, snapshot.conversationId, accountId, deviceId, purpose, true),
    })
    return { ctx, copies, target }
  }

  #applyDeletion(snapshot: Snapshot, packet: CopyPacket, purpose: 'restore' | 'restrict') {
    const { accountId, deviceId } = this.#options
    if (packet.kind !== 'deleted' || !verifiedTemporary(snapshot, this.#store,
      snapshot.conversationId, accountId, deviceId, purpose, true)) return false
    const { id, actorId, taskId } = packet.ref
    if (!taskId) throw invalid()
    const { ctx, copies, target } = this.#deletion(taskId, { id, actorId }, snapshot, purpose)
    if (packet.to !== target) throw invalid()
    const limit = { ...packet, to: deviceId }
    copies.restrict(ctx, [limit])
    if (purpose === 'restore') {
      // An earlier local expiry or revocation remains final. A new holder
      // without the original excerpt stores only its deletion marker.
      if (!copies.forSync(ctx, id, target)) {
        const result = copies.restore(ctx, limit)
        if (result === 'conflict' || result === 'rejected') throw invalid()
      }
      const previous = this.#store.get<DeletedCopy[]>(removed, taskId) ?? []
      if (!previous.some(row => row.id === id && row.actorId === actorId)) {
        this.#store.set(removed, taskId, [...previous, { id, actorId }])
      }
    }
    return true
  }

  /** Called inside the same transaction as the automation snapshot. */
  snapshot(conversationId: string): Snapshot | undefined {
    const { accountId, deviceId, canShare } = this.#options
    const project = this.#project(conversationId)
    const packets: CopyPacket[] = []
    for (const task of project.tasks) {
      const { ctx, copies, target } = this.#scope(project, task)
      if (completed(project, task)) this.#finish(ctx)
      const markers = this.#store.get<DeletedCopy[]>(removed, ctx.taskId) ?? []
      const removals = new Map(markers.map(entry => [entry.id, entry]))
      const share = canShare(task.assigneeId, conversationId)
      if (!share && !markers.length) continue
      const previous = this.#store.get<string[]>(sent, ctx.taskId) ?? []
      const ids = new Set(previous)
      for (const id of removals.keys()) ids.add(id)
      if (share) {
        let after: string | undefined
        do {
          const page = copies.page(ctx, { after, limit: 100 })
          for (const item of page.items) if (item.sync !== 'local') ids.add(item.id)
          after = page.next
        } while (after)
      }
      for (const copyId of ids) {
        const entry = removals.get(copyId)
        if (entry) {
          const archive = this.#deletion(ctx.taskId, entry)
          const packet = archive.copies.forSync(archive.ctx, entry.id, archive.target)
          if (!packet || !['deleted', 'expired', 'revoked'].includes(packet.kind) || packet.body || packet.digest) throw invalid()
          packets.push(packet)
        } else if (share) {
          const packet = copies.forSync(ctx, copyId, target)
          if (packet) packets.push(packet)
        }
      }
      if (ids.size !== previous.length) this.#store.set(sent, ctx.taskId, [...ids])
    }
    if (packets.length) return { contract: 'temporary/1', accountId, conversationId, from: deviceId, packets }
  }

  #verified(conversationId: string, input: unknown, purpose: 'restore' | 'restrict') {
    const { accountId, deviceId } = this.#options
    const snapshot = input as Snapshot
    if (!verifiedTemporary(snapshot, this.#store, conversationId, accountId, deviceId, purpose) ||
      snapshot.contract !== 'temporary/1' || snapshot.accountId !== accountId || snapshot.conversationId !== conversationId ||
      typeof snapshot.from !== 'string' || !snapshot.from || !Array.isArray(snapshot.packets)) throw invalid()
    return snapshot
  }

  // This view can probe existing task rows or shorten earlier assignments.
  // It never grants authority to read, restore, copy or dispatch.
  #priorCopies(taskId: string, prior?: Set<string>) {
    const { accountId, deviceId } = this.#options
    return new TemporaryCopies(this.#store, {
      accountId, deviceId,
      authorize: (ctx, ref, action) => !this.#closed && ctx.taskId === taskId && ref.taskId === taskId &&
        (prior ? action === 'finish' && prior.has(ref.actorId) : action === 'restrict'),
    })
  }

  finishReassigned(conversationId: string, limits: ReassignedFinish[], purpose: 'restore' | 'restrict') {
    const { accountId, deviceId, settings } = this.#options
    if (!verifiedTemporary(limits, this.#store, conversationId, accountId, deviceId, purpose)) throw invalid()
    const tasks = new Map(this.#project(conversationId).tasks.map(task => [task.id, task]))
    const retention = settings().retentionDays * 86_400_000
    for (const { taskId: id, assignees, at } of limits) {
      const task = tasks.get(id)
      if (!task || !assignees.includes(task.assigneeId)) continue
      const prior = new Set(assignees)
      prior.delete(assignees.at(-1)!)
      const taskId = this.#keys.key(conversationId, id)
      const ctx = { actorId: task.assigneeId, taskId, workId: taskId, runId: taskId }
      this.#priorCopies(taskId, prior).limitFinishedCopies(ctx, at + retention)
    }
  }

  hasShared(conversationId: string) {
    const project = this.#project(conversationId)
    return project.tasks.some(task => {
      const taskId = this.#keys.key(conversationId, task.id)
      return this.#priorCopies(taskId).hasShared({ taskId, actorId: task.assigneeId, workId: taskId, runId: taskId })
    })
  }

  /** Use only local task assignments and existing copies. No task or copy import. */
  restrict(conversationId: string, input: unknown) {
    const { accountId, deviceId } = this.#options
    const snapshot = this.#verified(conversationId, input, 'restrict')
    const project = this.#project(conversationId)
    const scopes = new Map(project.tasks.map(task => {
      const scope = this.#scope(project, task, snapshot, 'restrict')
      return [scope.ctx.taskId, { ...scope, limits: [] as CopyPacket[] }]
    }))
    const seen = new Set<string>()
    for (const packet of snapshot.packets) {
      if (!packet?.ref?.taskId || packet.from !== snapshot.from || packet.ref.accountId !== accountId ||
        seen.has(packet.ref.id)) throw invalid()
      seen.add(packet.ref.id)
      const scope = scopes.get(packet.ref.taskId)
      if (scope && this.#applyDeletion(snapshot, packet, 'restrict')) continue
      if (!scope || packet.ref.actorId !== scope.ctx.actorId) continue
      if (packet.to !== scope.target) throw invalid()
      const { schema, from, ref, kind, digest } = packet
      if (ref.expiresAt !== undefined || kind === 'expired' || kind === 'revoked' || kind === 'deleted') {
        scope.limits.push({ schema, from, to: deviceId, ref, kind, digest, gaps: [] })
      }
    }
    for (const { ctx, copies, limits } of scopes.values()) if (limits.length) copies.restrict(ctx, limits)
  }

  /** No renderer import command. This hook runs after project import, before confirmation of recovery. */
  restore(conversationId: string, input: unknown) {
    const { accountId, deviceId, canShare } = this.#options
    const snapshot = this.#verified(conversationId, input, 'restore')
    const project = this.#project(conversationId)
    const scopes = new Map(project.tasks.map(task => {
      const scope = this.#scope(project, task, snapshot)
      return [scope.ctx.taskId, { ...scope, task, ids: [] as string[] }]
    }))
    const seen = new Set<string>()
    const inactive = new Set<string>()
    for (const packet of snapshot.packets) {
      const scope = packet?.ref?.taskId && scopes.get(packet.ref.taskId)
      if (!scope || packet.from !== snapshot.from || packet.to !== scope.target ||
        packet.ref.accountId !== accountId ||
        !Array.isArray(packet.ref.dependencies) || seen.has(packet.ref.id)) throw invalid()
      seen.add(packet.ref.id)
      if (this.#applyDeletion(snapshot, packet, 'restore')) {
        inactive.add(packet.ref.id)
        scope.ids.push(packet.ref.id)
        continue
      }
      if (packet.ref.actorId !== scope.ctx.actorId) throw invalid()
      if (!canShare(scope.ctx.actorId, conversationId)) continue
      // A lease may outlast a source's remaining retention period. Keep the
      // local tombstone and apply expiry to dependent excerpts in source order.
      const previous = scope.copies.read(scope.ctx, packet.ref.id).status
      const terminal = previous === 'expired' || previous === 'revoked' || previous === 'deleted' ? previous
        : packet.kind === 'expired' || packet.kind === 'revoked' || packet.kind === 'deleted' ? packet.kind
        : packet.ref.expiresAt !== undefined && packet.ref.expiresAt <= Date.now() ? 'expired'
        : packet.ref.dependencies.some(id => inactive.has(id)) ? 'revoked' : undefined
      const result = scope.copies.restore(scope.ctx, terminal ? {
        schema: packet.schema, from: packet.from, to: deviceId, ref: packet.ref, kind: terminal, gaps: [],
      } : { ...packet, to: deviceId })
      if (result === 'conflict' || result === 'rejected') throw invalid()
      if (terminal) inactive.add(packet.ref.id)
      scope.ids.push(packet.ref.id)
    }
    for (const { ctx, copies, task, ids } of scopes.values()) {
      if (!ids.length) continue
      this.#store.set(sent, ctx.taskId, ids)
      if (completed(project, task)) this.#finish(ctx)
      else if (copies.page(ctx, { limit: 1 }).items.length) this.#store.set(active, ctx.taskId, ctx)
    }
  }
}

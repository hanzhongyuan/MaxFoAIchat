import { harnessClass } from '../parts/index.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { sanitizeText } from './guard.ts'
import type { CopySource, Gap, GuardedText, GuardStatus } from './guard.ts'

export interface CopyContext {
  actorId: string
  workId: string
  runId: string
  taskId?: string
  purpose?: string
  audience?: string
}

/** Inclusive source coordinates. A returned text is never evidence of the original file. */
export interface CopyRange {
  unit: 'page' | 'line' | 'row' | 'character' | 'chunk'
  from: number
  to: number
}

export interface CopyInput {
  sourceId: string
  version: string
  source?: CopySource
  field?: string
  text?: string | Uint8Array
  /** Prefer this to text when a stream has already been through RecordGuard. */
  guarded?: GuardedText
  summary?: string
  step?: number
  operationId?: string
  permissionRef?: string
  range?: CopyRange
  dependencies?: string[]
  sync?: 'text' | 'reference' | 'local'
  expiresAt?: number
}

export interface CopyRef {
  id: string
  accountId: string
  deviceId: string
  workId: string
  runId: string
  taskId?: string
  actorId: string
  purpose?: string
  sourceId: string
  source: CopySource
  version: string
  permissionRef?: string
  createdAt: number
  step: number
  range?: CopyRange
  dependencies: string[]
  sync: 'text' | 'reference' | 'local'
  expiresAt?: number
}
type Inactive = 'revoked' | 'expired' | 'deleted'
type State = 'local' | 'synced' | 'restricted' | 'reference' | Inactive
interface Row {
  ref: CopyRef
  state: State
  sequence: number
  digest?: string
  gaps: Gap[]
}
interface Body {
  text: string
  summary: string
}
export interface CopyResult {
  status: State | 'needs-original' | 'original' | 'missing' | 'unavailable' | 'wrong-version'
  ref?: CopyRef
  coverage?: GuardStatus
  text?: string
  summary?: string
  gaps?: Gap[]
}
export interface CopyPageItem extends CopyRef {
  status: CopyResult['status']
  summary?: string
  coverage?: GuardStatus
}
export type CopyAction = 'save' | 'read' | 'attach' | 'finish' | 'delete' | 'revoke'
  | 'sync' | 'restore' | 'restrict' | 'original' | 'model' | 'extract'

/** Application transport authenticates and encrypts this envelope. This is not a wire protocol. */
export interface CopyPacket {
  schema: 1
  from: string
  to: string
  ref: CopyRef
  kind: 'text' | 'reference' | 'restricted' | Inactive
  digest?: string
  body?: Body
  gaps: Gap[]
}
export interface CopyOptions {
  accountId: string
  deviceId: string
  now?: () => number
  retentionMs?: number
  maxBytes?: number
  authorize?: (context: Readonly<CopyContext>, ref: Readonly<CopyRef>, action: CopyAction, target?: string) => boolean
  /** Verify sender, authentic envelope, current revocations, deletion and expiry before import. */
  verifyTransfer?: (context: Readonly<CopyContext>, packet: Readonly<CopyPacket>) => boolean
  originalAvailable?: (context: Readonly<CopyContext>, ref: Readonly<CopyRef>) => boolean
}

function digest(data: unknown): string {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}
function identity(value: string): string {
  // IDs are assigned by the host. Never use raw commands, paths or URLs as IDs.
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\u0000-\u001f?=]/u.test(value)
    || /^(?:[A-Za-z]:[\\/]|[\\/])|:\/\//u.test(value)
    || sanitizeText(value).status !== 'complete') throw new Error('Invalid copy identifier')
  return value
}
function integer(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid copy coordinate')
  return value
}
function coordinates(range: CopyRange): CopyRange {
  if (!['page', 'line', 'character', 'row', 'chunk'].includes(range.unit) || range.from > range.to) {
    throw new RangeError('Invalid copy range')
  }
  return { unit: range.unit, from: integer(range.from), to: integer(range.to) }
}
function scopeId(scope: Pick<CopyContext, 'workId' | 'taskId'>): string {
  return scope.taskId === undefined ? 'work:' + identity(scope.workId) : 'task:' + identity(scope.taskId)
}
function inactive(state: State): state is Inactive {
  return state === 'expired' || state === 'revoked' || state === 'deleted'
}
function sharedKind(row: Row) {
  if (row.state === 'restricted') return 'restricted'
  return row.ref.sync === 'reference' || row.state === 'reference' ? 'reference' : 'text'
}
function earlier(a?: number, b?: number): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b)
}
function checkedRef(ref: CopyRef): CopyRef {
  if (!['text', 'tool', 'error', 'ocr', 'message', 'model', 'file'].includes(ref.source)
    || !['local', 'reference', 'text'].includes(ref.sync)
    || ref.dependencies.length > 64) throw new Error('Unsupported copy source or policy')
  return {
    id: identity(ref.id), accountId: identity(ref.accountId), deviceId: identity(ref.deviceId),
    workId: identity(ref.workId), runId: identity(ref.runId), actorId: identity(ref.actorId),
    taskId: ref.taskId === undefined ? undefined : identity(ref.taskId),
    purpose: ref.purpose === undefined ? undefined : identity(ref.purpose),
    sourceId: identity(ref.sourceId), source: ref.source, version: identity(ref.version),
    permissionRef: ref.permissionRef === undefined ? undefined : identity(ref.permissionRef),
    createdAt: integer(ref.createdAt), step: integer(ref.step),
    range: ref.range === undefined ? undefined : coordinates(ref.range),
    dependencies: [...new Set(ref.dependencies.map(identity))], sync: ref.sync,
    expiresAt: ref.expiresAt === undefined ? undefined : integer(ref.expiresAt),
  }
}
function sameVersion(left: CopyRef, right: CopyRef): boolean {
  const ignored = { createdAt: 0, expiresAt: undefined }
  return digest({ ...checkedRef(left), ...ignored }) === digest({ ...checkedRef(right), ...ignored })
}
function checkedGaps(gaps: Gap[]): Gap[] {
  if (!Array.isArray(gaps) || gaps.length > 2048) throw new Error('Invalid copy coverage')
  return gaps.map(({ reason, line }) => {
    if (!['credential', 'file', 'ambiguous', 'limit', 'encoding', 'invalid', 'dependency'].includes(reason)) {
      throw new Error('Invalid copy coverage')
    }
    return line === undefined ? { reason } : { reason, line: integer(line) }
  })
}

class BuiltinTemporaryCopies {
  readonly #store: Store
  readonly #options: CopyOptions
  readonly #refs: string
  readonly #bodies: string
  readonly #control: string
  readonly #now: () => number

  constructor(store: Store, options: CopyOptions) {
    this.#store = store
    this.#options = { ...options }
    const namespace = 'harness.copies.' + digest(identity(options.accountId))
    identity(options.deviceId)
    this.#refs = namespace + '.refs'
    this.#bodies = namespace + '.bodies'
    this.#control = namespace + '.control'
    this.#now = options.now ?? Date.now
  }

  #sequence(): number {
    const n = integer((this.#store.get<number>(this.#control, 'sequence') ?? 0) + 1)
    this.#store.set(this.#control, 'sequence', n)
    return n
  }

  #row(id: string) {
    return this.#store.get<Row>(this.#refs, id)
  }

  #orderBucket(scope: Pick<CopyContext, 'taskId' | 'workId'>) {
    return this.#refs + '.order.' + digest(scopeId(scope))
  }

  #index(row: Row) {
    this.#store.set(this.#refs, row.ref.id, row)
    this.#store.set(this.#orderBucket(row.ref), String(row.sequence).padStart(16, '0'), row.ref.id)
  }

  #unindex(row: Row) {
    this.#store.delete(this.#orderBucket(row.ref), String(row.sequence).padStart(16, '0'))
  }

  // The narrow index contains only local order and immutable IDs. Authorization
  // is checked against the current row, never inferred from an old page.
  *#scopeRows(ctx: CopyContext, start = 0): Generator<Row> {
    const bucket = this.#orderBucket(ctx)
    let after = String(start).padStart(16, '0')
    const scope = scopeId(ctx)
    for (;;) {
      const rows = this.#store.page ? this.#store.page<string>(bucket, 64, after)
        : this.#store.entries<string>(bucket).filter(([key]) => key > after)
          .sort(([a], [b]) => a.localeCompare(b))
      for (const [key, id] of rows) {
        const row = this.#row(id)
        if (row && row.sequence === Number(key) && scopeId(row.ref) === scope) yield row
      }
      if (!this.#store.page || rows.length < 64) break
      after = rows.at(-1)![0]
    }
  }

  #body(row: Row): Body | undefined {
    const body = this.#store.get<Body>(this.#bodies, row.ref.id)
    if (body && row.digest === digest(body)) return body
  }

  #state(row: Row): State {
    if (!inactive(row.state) && row.ref.expiresAt !== undefined && row.ref.expiresAt <= this.#now()) return 'expired'
    return row.state
  }

  #authorized(ctx: CopyContext, ref: CopyRef, action: CopyAction, target?: string) {
    return ref.accountId === this.#options.accountId && scopeId(ctx) === scopeId(ref)
      && Boolean(ctx.actorId?.trim() && ctx.runId?.trim() && ctx.workId?.trim())
      && this.#options.authorize?.(ctx, ref, action, target) === true
  }

  // A derived summary cannot silently outlive or broaden any of its inputs.
  #dependencies(ctx: CopyContext, ref: CopyRef, action: CopyAction, target?: string): boolean {
    const pending = ref.dependencies.slice()
    const visited = new Set<string>()
    while (pending.length) {
      const id = pending.pop()!
      if (visited.has(id)) continue
      if (id === ref.id || visited.size >= 4096) return false
      visited.add(id)
      const row = this.#row(id)
      if (!row || inactive(this.#state(row)) || !this.#authorized(ctx, row.ref, 'read') || !this.#body(row)) return false
      if ((action === 'sync' || action === 'restore') && row.ref.sync !== 'text') return false
      if (action !== 'read' && !this.#authorized(ctx, row.ref, action, target)) return false
      pending.push(...row.ref.dependencies)
    }
    return true
  }

  save(ctx: CopyContext, input: CopyInput): CopyRef {
    const source = input.source ?? 'text'
    const id = input.operationId === undefined ? randomUUID()
      : digest([ctx.workId, ctx.runId, identity(input.operationId)])
    const ref = checkedRef({
      id, accountId: this.#options.accountId, deviceId: this.#options.deviceId,
      workId: ctx.workId, runId: ctx.runId, taskId: ctx.taskId, actorId: ctx.actorId,
      purpose: ctx.purpose, source, sourceId: input.sourceId, version: input.version,
      permissionRef: input.permissionRef, createdAt: this.#now(), step: input.step ?? 0,
      range: input.range, dependencies: input.dependencies ?? [], sync: input.sync ?? 'text',
      expiresAt: input.expiresAt,
    })
    if (!this.#authorized(ctx, ref, 'save')) throw new Error('Copy unavailable')
    const options = { source, field: input.field, maxBytes: this.#options.maxBytes }
    if (input.guarded && input.text !== undefined) throw new Error('Supply one copy body')
    const original = input.guarded?.text ?? input.text
    const text: GuardedText = sanitizeText(original ?? '', options)
    if (input.guarded && input.guarded.status !== 'complete') {
      const known = checkedGaps(input.guarded.gaps)
      if (!known.length) throw new Error('Missing copy gaps')
      if (input.guarded.status === 'restricted' || text.status === 'restricted') text.status = 'restricted'
      else text.status = 'partial'
      if (!text.gaps.length || digest(text.gaps) === digest(known)) text.gaps = known
      else text.gaps = [...text.gaps, ...known].slice(0, 1024)
    }
    const summary = text.status === 'complete' && original !== undefined
      ? sanitizeText(input.summary ?? '', { source, maxBytes: 16384 }) : undefined
    // A separately supplied summary could repeat a value that was just masked.
    const body = text.status === 'restricted' || original === undefined ? undefined
      : { text: text.text, summary: summary?.text ?? '' }
    const gaps = [...text.gaps, ...(summary?.gaps ?? [])]
    const state = body ? 'local' : source !== 'file' && text.status === 'restricted' ? 'restricted' : 'reference'
    return this.#store.transaction(() => {
      ref.expiresAt = earlier(ref.expiresAt, this.#store.get<number>(this.#control, scopeId(ref)))
      if (!this.#authorized(ctx, ref, 'save') || !this.#dependencies(ctx, ref, 'save')
        || ref.expiresAt !== undefined && ref.expiresAt <= this.#now()) throw new Error('Copy unavailable')
      if (body && !gaps.length && ref.dependencies.some(dep => this.#row(dep)!.gaps.length)) {
        gaps.push({ reason: 'dependency' })
      }
      const previous = this.#row(id)
      const checksum = body && digest(body)
      if (previous) {
        if (!inactive(this.#state(previous)) && sameVersion(previous.ref, ref) && previous.digest === checksum
          && digest(previous.gaps) === digest(gaps)) {
          const expiry = earlier(previous.ref.expiresAt, ref.expiresAt)
          if (previous.ref.expiresAt !== expiry) {
            previous.ref.expiresAt = expiry
            if (previous.state === 'synced') previous.state = 'local'
            this.#store.set(this.#refs, id, previous)
          }
          if (body && !this.#body(previous)) this.#store.set(this.#bodies, id, body)
          return previous.ref
        }
        throw new Error('Copy operation conflict')
      }
      if (body) this.#store.set(this.#bodies, id, body)
      const row: Row = { ref, state, sequence: this.#sequence(), digest: checksum, gaps }
      this.#index(row)
      return ref
    })
  }

  read(ctx: CopyContext, id: string, options: {
    version?: string
    needOriginal?: boolean
    use?: 'model' | 'extract'
  } = {}): CopyResult {
    const row = this.#row(id)
    const unavailable: CopyResult = { status: 'unavailable' }
    if (!row || !this.#authorized(ctx, row.ref, 'read')) return unavailable
    const { ref, gaps } = row
    const state = this.#state(row)
    if (inactive(state)) return { status: state }
    const action = options.needOriginal ? 'original' : options.use ?? 'read'
    if ((action !== 'read' && !this.#authorized(ctx, ref, action)) || !this.#dependencies(ctx, ref, action)) return unavailable
    if (options.version !== undefined && ref.version !== options.version) return { status: 'wrong-version' }
    if (options.needOriginal) {
      return { ref, status: this.#options.originalAvailable?.(ctx, ref) === true ? 'original' : 'needs-original' }
    }
    if (state === 'restricted' || state === 'reference') return { ref, status: state, coverage: 'restricted', gaps }
    const body = this.#body(row)
    if (!body) return { ref, status: 'missing' }
    return { ref, status: state, gaps, coverage: gaps.length ? 'partial' : 'complete', ...body }
  }

  page(ctx: CopyContext, options: { limit?: number, after?: string, query?: string } = {}) {
    const max = Math.max(1, Math.min(integer(options.limit ?? 20), 100))
    const after = options.after ? this.#row(options.after) : undefined
    const start = after && this.#authorized(ctx, after.ref, 'read') ? after.sequence : 0
    const items: CopyPageItem[] = []
    const query = options.query?.trim().toLowerCase()
    for (const row of this.#scopeRows(ctx, start)) {
      if (inactive(this.#state(row))) continue
      const { status, ref, text, summary, coverage } = this.read(ctx, row.ref.id)
      if (!ref || query && ![text, summary].some(value => value?.toLowerCase().includes(query))) continue
      if (items.length === max) return { items, next: items.at(-1)!.id, hasMore: true }
      items.push({ ...ref, status, coverage, summary })
    }
    return { items, next: undefined, hasMore: false }
  }

  /** Never credit a masked or missing fragment as coverage of the requested range. */
  coverage(ctx: CopyContext, sourceId: string, version: string, requested: CopyRange) {
    const { unit, from, to } = coordinates(requested)
    const intervals: CopyRange[] = []
    for (const { ref } of this.#scopeRows(ctx)) {
      if (ref.sourceId !== sourceId || ref.version !== version || ref.range?.unit !== unit) continue
      if (ref.range.from > to || ref.range.to < from) continue
      if (this.read(ctx, ref.id, { version }).coverage === 'complete') intervals.push(ref.range)
    }
    const missing: CopyRange[] = []
    let cursor = from
    for (const range of intervals.sort((a, b) => a.from - b.from)) {
      if (range.from > cursor) missing.push({ unit, from: cursor, to: range.from - 1 })
      cursor = Math.max(cursor, range.to + 1)
    }
    if (cursor <= to) missing.push({ unit, from: cursor, to })
    return { sourceId, version, requested, missing, complete: missing.length === 0 }
  }

  attach(ctx: CopyContext, id: string, taskId: string): CopyRef {
    return this.#store.transaction(() => {
      const row = this.#row(id)
      if (!row || inactive(this.#state(row)) || ctx.taskId !== undefined || row.ref.taskId !== undefined
        || !this.#authorized(ctx, row.ref, 'attach', identity(taskId))) throw new Error('Copy unavailable')
      const ref = { ...row.ref, taskId }
      const linked = { ...ctx, taskId }
      if (!this.#authorized(linked, ref, 'read') || !this.#dependencies(linked, ref, 'read')) {
        throw new Error('Copy unavailable')
      }
      ref.expiresAt = earlier(ref.expiresAt, this.#store.get<number>(this.#control, scopeId(ref)))
      if (ref.expiresAt !== undefined && ref.expiresAt <= this.#now()) throw new Error('Copy unavailable')
      this.#unindex(row)
      row.ref = ref
      if (row.state === 'synced') row.state = 'local'
      this.#index(row)
      return ref
    })
  }

  /** Retention duration is supplied by the application. A repeated completion cannot extend it. */
  finish(ctx: CopyContext, retentionMs = this.#options.retentionMs): number {
    const expires = this.finishIfPresent(ctx, retentionMs)
    if (expires === undefined) throw new Error('Copy unavailable')
    return expires
  }

  /** Cleanup can span earlier assignees without granting read access to their bodies. */
  finishIfPresent(ctx: CopyContext, retentionMs = this.#options.retentionMs): number | undefined {
    if (retentionMs === undefined) throw new Error('Retention policy required')
    const scope = scopeId(ctx)
    return this.#store.transaction(() => {
      const rows = [...this.#scopeRows(ctx)].filter(row => !inactive(this.#state(row)))
      if (!rows.length) return
      if (rows.some(row => !this.#authorized(ctx, row.ref, 'finish'))) throw new Error('Copy unavailable')
      const expires = earlier(this.#store.get<number>(this.#control, scope), integer(this.#now() + integer(retentionMs)))!
      this.#store.set(this.#control, scope, expires)
      for (const row of rows) {
        const updated = earlier(row.ref.expiresAt, expires)
        if (row.ref.expiresAt === updated) continue
        row.ref.expiresAt = updated
        if (row.state === 'synced') row.state = 'local'
        this.#store.set(this.#refs, row.ref.id, row)
      }
      return expires
    })
  }

  /** A verified task completion can outlive its original assignment. Restrict
   * existing authorized rows only. Never start a clock for a successor. */
  limitFinishedCopies(ctx: CopyContext, expiresAt: number) {
    integer(expiresAt)
    this.#store.transaction(() => {
      let discarded = false
      for (const row of this.#scopeRows(ctx)) {
        if (inactive(row.state) || !this.#authorized(ctx, row.ref, 'finish')) continue
        const deadline = earlier(row.ref.expiresAt, expiresAt)!
        if (deadline <= this.#now()) {
          row.ref.expiresAt = deadline
          this.#discard(row, 'expired')
          discarded = true
        } else if (deadline !== row.ref.expiresAt) {
          row.ref.expiresAt = deadline
          this.#store.set(this.#refs, row.ref.id, row)
        }
      }
      if (discarded) this.cleanup()
    })
  }

  #discard(row: Row, state: Inactive) {
    const id = row.ref.id
    this.#store.delete(this.#bodies, id)
    this.#unindex(row)
    this.#store.set(this.#refs, id, { ref: row.ref, state, gaps: [], sequence: row.sequence })
  }

  invalidate(ctx: CopyContext, id: string, state: 'revoked' | 'deleted' = 'revoked') {
    return this.#store.transaction(() => {
      const row = this.#row(id)
      if (!row || !this.#authorized(ctx, row.ref, state === 'deleted' ? 'delete' : 'revoke')) return false
      if (!inactive(row.state)) this.#discard(row, state)
      this.cleanup()
      return true
    })
  }

  cleanup(): number {
    return this.#store.transaction(() => {
      const rows = this.#store.list<Row>(this.#refs)
      const byId = new Map(rows.map(row => [row.ref.id, row]))
      const dependents = new Map<string, string[]>()
      const queue: Row[] = []
      for (const row of rows) {
        if (inactive(this.#state(row))) queue.push(row)
        for (const parent of row.ref.dependencies) {
          const ids = dependents.get(parent) ?? []
          ids.push(row.ref.id)
          dependents.set(parent, ids)
        }
      }
      const scheduled = new Set(queue.map(row => row.ref.id))
      let removed = 0
      for (const row of queue) {
        if (!inactive(row.state)) {
          this.#discard(row, this.#state(row) === 'expired' ? 'expired' : 'revoked')
          removed++
        }
        for (const id of dependents.get(row.ref.id) ?? []) {
          const child = byId.get(id)!
          if (!scheduled.has(id)) {
            queue.push(child)
            scheduled.add(id)
          }
        }
      }
      return removed
    })
  }

  forSync(ctx: CopyContext, id: string, targetDevice: string): CopyPacket | undefined {
    const row = this.#row(id)
    if (!row || row.ref.sync === 'local' || !this.#authorized(ctx, row.ref, 'sync', identity(targetDevice))) return
    const ref = row.ref
    const state = this.#state(row)
    const base = { schema: 1 as const, from: this.#options.deviceId, to: targetDevice, ref }
    if (inactive(state)) return { ...base, kind: state, gaps: [] }
    if (!this.#authorized(ctx, ref, 'read') || !this.#dependencies(ctx, ref, 'sync', targetDevice)) return
    const kind = sharedKind(row)
    if (kind !== 'text') return { ...base, kind, gaps: row.gaps }
    const body = this.#body(row)
    if (body) return { ...base, kind: 'text', digest: row.digest, body, gaps: row.gaps }
  }

  /** ACK is an authenticated receipt delivered by the host, not a successful export. */
  acknowledge(ctx: CopyContext, packet: CopyPacket): boolean {
    return this.#store.transaction(() => {
      const row = this.#row(packet.ref.id)
      if (!row || packet.kind !== 'text' || packet.from !== this.#options.deviceId
        || !sameVersion(row.ref, packet.ref) || !row.digest || packet.digest !== row.digest
        || row.ref.expiresAt !== packet.ref.expiresAt || this.#state(row) !== 'local'
        || !this.#authorized(ctx, row.ref, 'sync', packet.to)
        || !this.#dependencies(ctx, row.ref, 'sync', packet.to)) return false
      this.#store.set(this.#refs, row.ref.id, { ...row, state: 'synced' })
      return true
    })
  }

  /** Probe the scoped index without opening bodies or starting retention. */
  hasShared(ctx: CopyContext): boolean {
    for (const row of this.#scopeRows(ctx)) {
      if (row.ref.sync !== 'local' && !inactive(this.#state(row)) && this.#authorized(ctx, row.ref, 'restrict')) return true
    }
    return false
  }

  /** Apply authenticated limits to existing versions only. Never attach, create or replace a copy. */
  restrict(ctx: CopyContext, limits: readonly CopyPacket[]) {
    this.#store.transaction(() => {
      let discarded = false
      for (const packet of limits) {
        if (packet.schema !== 1 || packet.to !== this.#options.deviceId || packet.ref.accountId !== this.#options.accountId ||
          this.#options.verifyTransfer?.(ctx, packet) !== true) throw new Error('Invalid copy restriction')
        const row = this.#row(packet.ref.id)
        if (!row || inactive(row.state)) continue
        const ref = checkedRef(packet.ref)
        const terminal = packet.kind === 'expired' || packet.kind === 'revoked' || packet.kind === 'deleted'
          ? packet.kind : undefined
        if (ref.sync === 'local' || !sameVersion(row.ref, ref) || !this.#authorized(ctx, row.ref, 'restrict', packet.from) ||
          !terminal && packet.kind !== sharedKind(row) ||
          packet.kind === 'text' && (!row.digest || packet.digest !== row.digest)) throw new Error('Copy restriction conflict')
        const expires = earlier(row.ref.expiresAt, ref.expiresAt)
        const changed = expires !== row.ref.expiresAt
        row.ref.expiresAt = expires
        if (terminal || this.#state(row) === 'expired') {
          this.#discard(row, terminal ?? 'expired')
          discarded = true
        } else if (changed) this.#store.set(this.#refs, row.ref.id, row)
      }
      if (discarded) this.cleanup()
    })
  }

  restore(ctx: CopyContext, packet: CopyPacket): 'restored' | 'unchanged' | 'conflict' | 'rejected' {
    return this.#store.transaction(() => {
      if (packet.schema !== 1 || packet.to !== this.#options.deviceId || packet.ref.accountId !== this.#options.accountId
        || this.#options.verifyTransfer?.(ctx, packet) !== true) return 'rejected'
      const ref = checkedRef(packet.ref)
      if (ref.sync === 'local' || !this.#authorized(ctx, ref, 'restore', packet.from)) return 'rejected'
      const previous = this.#row(ref.id)
      const attaching = previous && previous.ref.taskId === undefined && ref.taskId !== undefined
      if (previous && attaching) {
        // A direct work may be explicitly attached once. Reverse and cross-task
        // transitions are never accepted from a replayed copy.
        const original = { ...ctx, workId: previous.ref.workId, taskId: undefined }
        if (!sameVersion({ ...previous.ref, taskId: ref.taskId }, ref)) return 'conflict'
        if (!this.#authorized(original, previous.ref, 'attach', ref.taskId)) return 'rejected'
      } else if (previous && !sameVersion(previous.ref, ref)) return 'conflict'
      if (previous && inactive(this.#state(previous))) {
        return this.#state(previous) === packet.kind ? 'unchanged' : 'rejected'
      }
      if (previous) ref.createdAt = previous.ref.createdAt
      ref.expiresAt = earlier(earlier(previous?.ref.expiresAt, ref.expiresAt), this.#store.get<number>(this.#control, scopeId(ref)))
      const expired = ref.expiresAt !== undefined && ref.expiresAt <= this.#now()
      const { kind } = packet
      if (kind === 'expired' || kind === 'revoked' || kind === 'deleted' || expired) {
        this.#discard(previous ?? { ref, state: 'reference', gaps: [], sequence: this.#sequence() },
          expired ? 'expired' : kind as Inactive)
        this.cleanup()
        return 'restored'
      }
      if (!this.#authorized(ctx, ref, 'read') || !this.#dependencies(ctx, ref, 'restore', packet.from)) return 'rejected'
      const gaps = checkedGaps(packet.gaps)
      if (kind === 'text') {
        if (ref.sync !== 'text' || !packet.body || ref.source === 'file') return 'rejected'
        const { text, summary } = packet.body
        if (typeof text !== 'string' || typeof summary !== 'string' || digest({ text, summary }) !== packet.digest) return 'rejected'
        const checked = sanitizeText(text, { source: ref.source, maxBytes: this.#options.maxBytes })
        const brief = sanitizeText(summary, { maxBytes: 16384 })
        if (checked.status === 'restricted' || checked.text !== text || brief.status === 'restricted' || brief.text !== summary
          || !gaps.length && (checked.gaps.length || brief.gaps.length
            || ref.dependencies.some(id => this.#row(id)!.gaps.length))) return 'rejected'
        if (previous && previous.state !== 'reference' && (previous.digest !== packet.digest
          || digest(previous.gaps) !== digest(gaps))) return 'conflict'
        if (previous && !attaching && this.#body(previous) && previous.ref.expiresAt === ref.expiresAt) return 'unchanged'
        this.#store.set(this.#bodies, ref.id, { text, summary })
      } else if (kind !== 'reference' && kind !== 'restricted') return 'rejected'
      else if (previous && previous.state !== kind) return 'conflict'
      else if (previous && !attaching && previous.ref.expiresAt === ref.expiresAt
        && digest(previous.gaps) === digest(gaps)) return 'unchanged'
      const row: Row = {
        ref, state: kind === 'text' ? 'synced' : kind, sequence: previous?.sequence ?? this.#sequence(), gaps,
        digest: kind === 'text' ? packet.digest : undefined,
      }
      if (attaching) this.#unindex(previous)
      this.#index(row)
      return 'restored'
    })
  }
}

export type TemporaryCopies = BuiltinTemporaryCopies
export const TemporaryCopies = harnessClass('TemporaryCopies', BuiltinTemporaryCopies, import.meta.url)

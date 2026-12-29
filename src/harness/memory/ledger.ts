import { harnessClass } from '../parts/index.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { claim, validId, validVersion } from './analysis.ts'
import { requireMemory } from './types.ts'
import type {
  MemoryCandidate, MemoryChange, MemoryPolicy, MemoryRevision, MemoryScope
} from './types.ts'

const prefix = 'harness.memory.'
const tables = ['scope', 'versions', 'current', 'pending', 'decision', 'sourceVersion', 'watermark', 'lineage', 'processed',
  'blocked', 'deleted', 'revoked', 'coverage', 'event'] as const
type Table = (typeof tables)[number]
type Stored<T> = { cursor: number, value: T | null }
interface Row extends Stored<unknown> { table: Table, id: string }

interface Position { cursor: number, stateId: string }
interface JournalEvent extends MemoryChange { stateId: string }
export interface MemoryTransfer {
  schema: 1
  scopeId: string
  after: number
  through: number
  previous: string
  stateId: string
  rows: Row[]
}

/** The trusted sync transport supplies the expected current manifest separately. */
export interface MemoryManifest {
  scopeId: string
  after: number
  through: number
  stateId: string
  digest: string
  /** Carry authoritative withdrawals on the control channel before any data pages. */
  withdrawn: string[]
  excludedSources: string[]
}

export interface MemoryTransferPage extends MemoryTransfer {
  page: number
  pages: number
}

export const versionKey = (id: string, version: number) => JSON.stringify([id, version])
export function manifestOf(frame: MemoryTransfer): MemoryManifest {
  const { scopeId, after, through, stateId } = frame
  return { scopeId, after, through, stateId,
    withdrawn: frame.rows.filter(row => row.table === 'deleted' || row.table === 'revoked').map(r => r.id),
    excludedSources: frame.rows.filter(row => row.table === 'blocked').map(r => r.id),
    digest: createHash('sha256').update(JSON.stringify(frame)).digest('hex') }
}

/** Single-writer, per-scope journal. Deletion overwrites the value in the public rows.
 * Earlier journal entries contain identifiers only and cannot reconstruct erased text. */
class BuiltinScopeLedger {
  readonly #store: Store
  readonly #scopeId: string
  readonly #bucket: string
  constructor(store: Store, scopeId: string) {
    requireMemory(validId(scopeId))
    this.#store = store
    this.#scopeId = scopeId
    this.#bucket = prefix + 'scope.' + JSON.stringify(scopeId) + '.'
  }

  get position(): Position {
    return this.#store.get<Position>(prefix + 'positions', this.#scopeId) ?? { cursor: 0, stateId: '' }
  }

  get held() {
    return this.#store.get<MemoryManifest>(this.#bucket + 'control', 'hold')
  }

  /** A control notice may restrict reads, never grant access. It survives restart,
   * does not advance the data cursor, and is released only by a matching committed delta. */
  restrict(expected: MemoryManifest) {
    requireMemory(this.#scopeId === expected.scopeId && validVersion(expected.through)
      && validId(expected.stateId) && expected.withdrawn.every(validId)
      && expected.excludedSources.every(validId), 'gap')
    const here = this.position
    const previous = this.held
    if (expected.through <= here.cursor || (previous && expected.through < previous.through)) return
    requireMemory(expected.after === here.cursor, 'gap')
    if (previous) {
      requireMemory(previous.withdrawn.every(id => expected.withdrawn.includes(id))
        && previous.excludedSources.every(id => expected.excludedSources.includes(id)), 'gap')
    }
    if (expected.withdrawn.length || expected.excludedSources.length) {
      this.#store.set(this.#bucket + 'control', 'hold', expected)
    }
  }

  get<T>(table: Table, id: string): T | undefined {
    return this.#store.get<Stored<T>>(this.#bucket + table, id)?.value ?? undefined
  }

  list<T>(table: Table): T[] {
    return this.#store.list<Stored<T>>(this.#bucket + table)
      .flatMap(row => row.value === null ? [] : [row.value])
  }

  versions(id: string): MemoryRevision[] {
    const latest = this.get<number>('current', id) ?? 0
    const result: MemoryRevision[] = []
    for (let i = 1; i <= latest; i++) {
      const row = this.get<MemoryRevision>('versions', versionKey(id, i))
      requireMemory(row, 'gap')
      result.push(row)
    }
    return result
  }

  heads(): string[] {
    return this.#store.entries<Stored<number>>(this.#bucket + 'current')
      .filter(([, item]) => item.value !== null).map(([id]) => id)
  }

  /** A current read normally needs one body, even after thousands of edits. */
  effective(id: string, at: number, knownAt: number) {
    for (let i = this.get<number>('current', id) ?? 0; i > 0; i--) {
      const row = this.get<MemoryRevision>('versions', versionKey(id, i))
      requireMemory(row && row.id === id && row.version === i, 'gap')
      if (row.recordedAt <= knownAt && (row.validFrom ?? row.recordedAt) <= at) return row
    }
  }

  commit(change: Omit<MemoryChange, 'scopeId' | 'cursor'>, updates: [Table, string, unknown][]) {
    requireMemory(!this.held, 'gap')
    const cursor = this.position.cursor + 1
    const stateId = randomUUID()
    const event: JournalEvent = { ...change, scopeId: this.#scopeId, cursor, stateId }
    for (const [table, id, value] of [...updates, ['event', String(cursor), event] as const]) {
      this.#store.set(this.#bucket + table, id, { cursor, value })
    }
    this.#store.set(prefix + 'positions', this.#scopeId, { cursor, stateId })
  }

  snapshot(after: number): MemoryTransfer {
    requireMemory(!this.held, 'gap')
    const { cursor, stateId } = this.position
    requireMemory(Number.isSafeInteger(after) && after >= 0 && after <= cursor && cursor > 0, 'gap')
    const previous = after === 0 ? '' : this.get<JournalEvent>('event', String(after))?.stateId
    requireMemory(previous !== undefined, 'gap')
    const rows: Row[] = []
    for (const table of tables) {
      for (const [id, row] of this.#store.entries<Stored<unknown>>(this.#bucket + table)) {
        if (row.cursor > after) rows.push({ ...row, table, id })
      }
    }
    return { schema: 1, scopeId: this.#scopeId, after, through: cursor, previous, stateId, rows }
  }

  /** Called in one transaction. No implicit deletion from a truncated page or stale backup. */
  restore(frame: MemoryTransfer, expected: MemoryManifest, policy: MemoryPolicy): 'applied' | 'duplicate' {
    const here = this.position
    const { through, stateId, after, previous, scopeId } = frame
    requireMemory(frame.schema === 1 && this.#scopeId === scopeId, 'incompatible')
    requireMemory(expected.scopeId === scopeId && expected.through === through
      && expected.after === after && expected.stateId === stateId
      && expected.digest === manifestOf(frame).digest, 'gap')
    if (here.cursor === through && here.stateId === stateId) return 'duplicate'
    requireMemory(here.cursor === after && here.stateId === previous
      && validVersion(through) && through > after && validId(stateId), 'gap')
    const hold = this.held
    requireMemory(!hold || through >= hold.through, 'gap')
    for (const row of frame.rows) {
      requireMemory(tables.includes(row.table) && validId(row.id)
        && validVersion(row.cursor) && row.cursor > after && row.cursor <= through, 'gap')
      if (row.table === 'deleted' || row.table === 'revoked' || row.table === 'blocked') {
        requireMemory(row.value !== null, 'incompatible')
      }
      this.#store.set(this.#bucket + row.table, row.id, { cursor: row.cursor, value: row.value })
    }
    for (let i = after + 1; i <= through; ++i) {
      const event = this.get<JournalEvent>('event', String(i))
      requireMemory(event && event.scopeId === scopeId && event.cursor === i, 'gap')
      if (i === through) requireMemory(event.stateId === stateId, 'gap')
    }
    this.check(policy)
    if (hold) {
      requireMemory(hold.withdrawn.every(id => this.get('deleted', id) || this.get('revoked', id))
        && hold.excludedSources.every(id => this.get('blocked', id)), 'gap')
      this.#store.delete(this.#bucket + 'control', 'hold')
    }
    this.#store.set(prefix + 'positions', scopeId, { cursor: through, stateId })
    return 'applied'
  }

  check(policy: MemoryPolicy) {
    const scope = this.get<MemoryScope>('scope', this.#scopeId)
    requireMemory(scope?.scopeId === this.#scopeId && validVersion(scope.version), 'incompatible')
    const inspect = (item: MemoryRevision | MemoryCandidate) => {
      requireMemory(item.scopeId === this.#scopeId && validId(item.id)
        && validVersion(item.version) && validId(item.topic), 'incompatible')
      claim(item)
      requireMemory(!item.endConditionRef || policy.condition, 'incompatible')
      requireMemory(!policy.understands || policy.understands(item), 'incompatible')
    }
    for (const id of this.heads()) {
      const current = this.get<number>('current', id)
      requireMemory(current && validVersion(current) && !this.get('deleted', id), 'incompatible')
      for (const [i, r] of this.versions(id).entries()) {
        requireMemory(r.id === id && r.version === i + 1 && r.confirmed, 'incompatible')
        inspect(r)
      }
    }
    for (const pending of this.list<MemoryCandidate>('pending')) {
      requireMemory(pending.status === 'pending' && !this.get('deleted', pending.recordId), 'incompatible')
      inspect(pending)
    }
    for (const event of this.list<JournalEvent>('event')) {
      if (event.action === 'delete') requireMemory(this.get('deleted', event.id), 'incompatible')
      if (event.action === 'revoke') requireMemory(this.get('revoked', event.id), 'incompatible')
    }
  }
}

export type ScopeLedger = BuiltinScopeLedger
export const ScopeLedger = harnessClass('ScopeLedger', BuiltinScopeLedger, import.meta.url)

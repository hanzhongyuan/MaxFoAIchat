import { createHash, randomUUID } from 'node:crypto'
import { types } from 'node:util'
import type { SqliteStore, Store } from './index.ts'

export type ImportReader = Pick<Store, 'get' | 'list' | 'entries'>

/** Fences come from the authority. A local data generation is never a lease. */
export interface DomainHead {
  spaceId: string
  writerDomainId: string
  dataGen: string
  fence: number
  commitSeq: number
  manifestHash: string
  controlSeq: number
  controlHash: string
}

interface Row {
  bucket: string
  id: string
  revision: number
  deleted: boolean
  value?: unknown
}

export type DomainChange = Pick<Row, 'bucket' | 'id'> & { expectedRevision: number } &
  ({ kind: 'set'; value: unknown } | { kind: 'delete' })

export interface DomainManifest {
  version: 1
  source: DomainHead
  baseSeq: number
  baseHash: string
  rows: number
  chunks: string[]
}

export interface DomainSnapshot {
  manifest: DomainManifest
  chunks: Row[][]
  digest: string
}

interface ImportJob {
  expected: DomainHead
  manifest: Omit<DomainManifest, 'chunks'>
  chunkCount: number
  seal: string
  generation: string
  chunks: number
  rows: number
}

const heads = 'kernel.domain.active'
const maxRows = 256
const maxBytes = 4 * 1024 * 1024
const maxChunks = 32768

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function rowKey(bucket: string, id: string): string {
  if (typeof bucket !== 'string' || typeof id !== 'string') throw new TypeError('Invalid row key')
  return hash(bucket) + ':' + id
}

function natural(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid sequence number')
  return value
}

function assertSame(expected: DomainHead, actual: DomainHead) {
  if (expected.spaceId !== actual.spaceId || expected.writerDomainId !== actual.writerDomainId ||
    expected.dataGen !== actual.dataGen || expected.fence !== actual.fence ||
    expected.commitSeq !== actual.commitSeq || expected.manifestHash !== actual.manifestHash ||
    expected.controlSeq !== actual.controlSeq || expected.controlHash !== actual.controlHash) {
    throw new Error('Domain version conflict')
  }
}

function validHash(value: string) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function checkBase(manifest: ImportJob['manifest'], current: DomainHead) {
  const { source, baseSeq, baseHash } = manifest
  if (manifest.version !== 1 || !validHash(source.manifestHash) ||
    source.spaceId !== current.spaceId || source.writerDomainId !== current.writerDomainId ||
    !natural(source.fence) || source.fence > current.fence ||
    source.controlSeq !== current.controlSeq || source.controlHash !== current.controlHash ||
    baseSeq !== current.commitSeq || baseHash !== current.manifestHash ||
    natural(source.commitSeq) < baseSeq ||
    (source.commitSeq === baseSeq && source.manifestHash !== baseHash)) {
    throw new Error('Snapshot is incompatible with the current domain')
  }
}

/** Trusted host adapter. Applications get a Store restricted to one writer domain. */
export class DomainStore implements Store {
  readonly #db: SqliteStore
  readonly #key: string
  readonly #fence: number
  readonly #readers = new Map<string, string>()
  #closed = false
  #pending?: { head: DomainHead, writes: string[], bytes: number }

  constructor(db: SqliteStore, spaceId: string, writerDomainId: string, fence: number) {
    if (!spaceId || !writerDomainId || !natural(fence)) throw new Error('Invalid domain')
    this.#db = db
    this.#key = JSON.stringify([spaceId, writerDomainId])
    this.#fence = fence
    db.transaction(() => {
      if (db.get(heads, this.#key) === undefined) {
        if (db.get(this.#namespace('history'), '0') !== undefined) throw new Error('Missing active pointer')
        const head: DomainHead = {
          spaceId, writerDomainId, dataGen: randomUUID(), fence, commitSeq: 0,
          manifestHash: hash(['root', this.#key]), controlSeq: 0, controlHash: hash(['control', this.#key]),
        }
        this.#saveHead(head)
        db.set(this.#namespace('history'), '0', head.manifestHash)
      }
      this.head()
    })
  }

  #namespace(part: string, gen = ''): string {
    return JSON.stringify(['kernel.domain', this.#key, part, gen])
  }

  get inTransaction(): boolean {
    return this.#db.inTransaction
  }

  #saveHead(head: DomainHead): void {
    this.#db.set(heads, this.#key, { head, seal: hash(head) })
  }

  head(): DomainHead {
    if (this.#closed) throw new Error('Domain closed')
    const result = this.#db.get<{ head: DomainHead, seal: string }>(heads, this.#key)
    if (!result?.head || hash(result.head) !== result.seal ||
        JSON.stringify([result.head.spaceId, result.head.writerDomainId]) !== this.#key) {
      throw new Error('Corrupt domain pointer')
    }
    if (result.head.fence !== this.#fence) throw new Error('Stale writer fence')
    return result.head
  }

  #read<T>(fn: (head: DomainHead) => T): T {
    if (this.#pending) return fn(this.#pending.head)
    return this.#db.readTransaction(() => fn(this.head()))
  }

  get<T>(bucket: string, id: string): T | undefined {
    return this.#read(h => this.#db.get<Row>(this.#namespace('data', h.dataGen), rowKey(bucket, id))?.value as T | undefined)
  }

  revision(bucket: string, id: string): number {
    return this.#read(h => this.#db.get<Row>(this.#namespace('data', h.dataGen), rowKey(bucket, id))?.revision ?? 0)
  }

  #write(bucket: string, id: string, deleted: boolean, value?: unknown): boolean {
    if (!this.#pending) return this.transaction(() => this.#write(bucket, id, deleted, value))
    const pending = this.#pending
    const key = rowKey(bucket, id)
    const namespace = this.#namespace('data', pending.head.dataGen)
    const old = this.#db.get<Row>(namespace, key)
    if (deleted && (!old || old.deleted)) return false
    const row: Row = { bucket, id, revision: natural((old?.revision ?? 0) + 1), deleted }
    if (!deleted) {
      const text = JSON.stringify(value)
      if (text === undefined) throw new TypeError('Expected JSON value')
      row.value = JSON.parse(text)
    }
    const size = Buffer.byteLength(JSON.stringify(row))
    if (pending.writes.length >= maxRows || pending.bytes + size > maxBytes) {
      throw new Error('Domain transaction too large')
    }
    this.#db.set(namespace, key, row)
    pending.bytes += size
    pending.writes.push(hash(row))
    return true
  }

  set<T>(bucket: string, id: string, value: T): void {
    this.#write(bucket, id, false, value)
  }

  delete(bucket: string, id: string): boolean {
    return this.#write(bucket, id, true)
  }

  #entries<T>(namespace: string, bucket: string): [string, T][] {
    const entries: [string, T][] = []
    const prefix = hash(bucket)
    let cursor: string | undefined
    for (;;) {
      const rows = this.#db.page<Row>(namespace, maxRows, cursor, [prefix + ':', prefix + ';'])
      for (const [, row] of rows) if (!row.deleted) entries.push([row.id, row.value as T])
      if (rows.length < maxRows) return entries
      cursor = rows[rows.length - 1][0]
    }
  }

  entries<T>(bucket: string): [string, T][] {
    return this.#read(head => this.#entries<T>(this.#namespace('data', head.dataGen), bucket))
  }

  /** Match SqliteStore's [start, end) key range while skipping tombstones. */
  page<T>(bucket: string, count: number, after?: string, range?: [string, string]): [string, T][] {
    if (!Number.isSafeInteger(count) || count < 1 || count > 1024) throw new RangeError('Invalid page size')
    return this.#read(head => {
      const entries: [string, T][] = []
      const prefix = hash(bucket)
      const namespace = this.#namespace('data', head.dataGen)
      const bounds: [string, string] = range ? [rowKey(bucket, range[0]), rowKey(bucket, range[1])] :
        [prefix + ':', prefix + ';']
      let cursor = after === undefined ? undefined : rowKey(bucket, after)
      while (entries.length < count) {
        const needed = count - entries.length
        const rows = this.#db.page<Row>(namespace, needed, cursor, bounds)
        for (const [, row] of rows) if (!row.deleted) entries.push([row.id, row.value as T])
        if (rows.length < needed) break
        cursor = rows[rows.length - 1][0]
      }
      return entries
    })
  }

  list<T>(bucket: string): T[] {
    return this.entries<T>(bucket).map(([, value]) => value)
  }

  transaction<T>(fn: () => T): T {
    if (types.isAsyncFunction(fn)) throw new TypeError('Transaction must be synchronous')
    const parent = this.#pending
    const offset = parent?.writes.length ?? 0
    const before = parent?.bytes ?? 0
    try {
      return this.#db.transaction(() => {
        const pending = this.#pending = parent ?? { head: this.head(), writes: [], bytes: 0 }
        const result = fn()
        if (!parent && pending.writes.length) {
          const head = pending.head
          assertSame(head, this.head())
          const commitSeq = natural(head.commitSeq + 1)
          const manifestHash = hash([head.manifestHash, head.fence, commitSeq, pending.writes])
          this.#saveHead({ ...head, commitSeq, manifestHash })
          this.#db.set(this.#namespace('history'), String(commitSeq), manifestHash)
        }
        return result
      })
    } catch (error) {
      if (parent) {
        parent.writes.length = offset
        parent.bytes = before
      }
      throw error
    } finally {
      this.#pending = parent
    }
  }

  /** Commit only the host-validated bounded change set. Tombstones keep their revision. */
  commit(expected: DomainHead, changes: DomainChange[]): DomainHead {
    this.#maintenance()
    if (!changes.length || changes.length > maxRows) throw new RangeError('Invalid change count')
    return this.#db.transaction(() => {
      assertSame(expected, this.head())
      this.transaction(() => {
        for (const change of changes) {
          const { bucket, id, expectedRevision } = change
          if (this.revision(bucket, id) !== expectedRevision) throw new Error('Object version conflict')
          if (change.kind === 'set') this.set(bucket, id, change.value)
          else if (change.kind !== 'delete' || !this.delete(bucket, id)) throw new Error('Invalid deletion')
        }
      })
      return this.head()
    })
  }

  #maintenance(): void {
    if (this.#pending) throw new Error('Cannot change generations inside a transaction')
  }

  /** Called after the host verifies a new authoritative lease. Invalidates old instances. */
  advanceFence(expected: DomainHead, fence: number): void {
    this.#maintenance()
    this.#db.transaction(() => {
      const actual = this.head()
      assertSame(expected, actual)
      if (natural(fence) <= expected.fence) throw new Error('Fence must increase')
      this.#saveHead({ ...actual, fence })
    })
  }

  /** Authority records stay outside restorable business generations. */
  recordControl(expectedSeq: number, id: string, value: unknown): DomainHead {
    this.#maintenance()
    return this.#db.transaction(() => {
      const head = this.head()
      if (!id || head.controlSeq !== expectedSeq || value === undefined ||
        this.#db.get(this.#namespace('control'), id)) throw new Error('Control conflict')
      const controlSeq = natural(expectedSeq + 1)
      const entry = JSON.parse(JSON.stringify({ controlSeq, id, value }))
      if (entry.value === undefined) throw new Error('Invalid control record')
      const next = { ...head, controlSeq, controlHash: hash([head.controlHash, entry]) }
      this.#db.set(this.#namespace('control'), id, entry)
      this.#saveHead(next)
      return next
    })
  }

  control<T>(id: string): T | undefined {
    return this.#read(() => this.#db.get<{ value: T }>(this.#namespace('control'), id)?.value)
  }

  /** Pins a generation across page boundaries. Live edits invalidate the cursor. */
  pin() {
    this.#maintenance()
    const id = randomUUID()
    const head = this.#db.transaction(() => {
      const head = this.head()
      this.#db.set(this.#namespace('pins', head.dataGen), id, head.commitSeq)
      return Object.freeze(head)
    })
    this.#readers.set(id, head.dataGen)
    const read = <T>(fn: (namespace: string) => T) => this.#db.readTransaction(() => {
      const current = this.head()
      if (!this.#readers.has(id) || current.controlHash !== head.controlHash) throw new Error('Reader expired')
      const at = current.dataGen === head.dataGen ? current :
        this.#db.get<DomainHead>(this.#namespace('retired'), head.dataGen)
      if (!at) throw new Error('Missing generation')
      assertSame(head, at)
      return fn(this.#namespace('data', head.dataGen))
    })
    return {
      head,
      get: <T>(bucket: string, key: string) => read(ns =>
        this.#db.get<Row>(ns, rowKey(bucket, key))?.value as T | undefined),
      page: (count: number, cursor?: string) => read(ns => this.#db.page<Row>(ns, count, cursor, undefined, maxBytes)),
      release: () => this.#release(id),
    }
  }

  #release(id: string): void {
    const generation = this.#readers.get(id)
    if (!generation) return
    this.#db.delete(this.#namespace('pins', generation), id)
    this.#readers.delete(id)
  }

  /**
   * A verified base is a prefix in this domain, not an arbitrary older backup.
   * Snapshots deliberately omit live process handles, control facts and leases.
   */
  *snapshotStream(base?: DomainHead, chunkRows = 128): Generator<Row[], Omit<DomainSnapshot, 'chunks'>> {
    if (!natural(chunkRows) || chunkRows > maxRows) throw new RangeError('Invalid chunk size')
    const reader = this.pin()
    try {
      const source = reader.head
      const baseSeq = base?.commitSeq ?? 0
      const baseHash = this.#db.get<string>(this.#namespace('history'), String(baseSeq))
      if (!baseHash || baseSeq > source.commitSeq || (base &&
        (baseHash !== base.manifestHash || base.spaceId !== source.spaceId ||
          base.writerDomainId !== source.writerDomainId))) throw new Error('Not a verified prefix')
      const chunks: string[] = []
      let cursor: string | undefined
      let count = 0
      for (;;) {
        const page = reader.page(chunkRows, cursor)
        if (!page.length) break
        if (chunks.length >= maxChunks) throw new Error('Snapshot exceeds supported chunk count')
        const chunk = page.map(([, row]) => row)
        chunks.push(hash(chunk))
        cursor = page[page.length - 1][0]
        count += chunk.length
        yield chunk
      }
      const manifest: DomainManifest = { version: 1, source, baseSeq, baseHash, rows: count, chunks }
      return { manifest, digest: hash(manifest) }
    } finally {
      reader.release()
    }
  }

  /** In-memory convenience for small snapshots. Use snapshotStream for larger transfers. */
  snapshot(base?: DomainHead, chunkRows = 128): DomainSnapshot {
    const stream = this.snapshotStream(base, chunkRows)
    const chunks: Row[][] = []
    for (;;) {
      const step = stream.next()
      if (step.done) return { ...step.value, chunks }
      chunks.push(step.value)
    }
  }

  /**
   * The host must authenticate the expected digest and validate public contract
   * versions before import. A checksum only protects against corrupt transfer.
   */
  beginImport(manifest: DomainManifest, trustedDigest: string): void {
    this.#maintenance()
    manifest = JSON.parse(JSON.stringify(manifest))
    if (hash(manifest) !== trustedDigest || !Array.isArray(manifest.chunks) ||
      manifest.chunks.length > maxChunks || !manifest.chunks.every(validHash) ||
      natural(manifest.rows) > manifest.chunks.length * maxRows || manifest.rows < manifest.chunks.length) {
      throw new Error('Invalid snapshot manifest')
    }
    this.#db.transaction(() => {
      const expected = this.head()
      if (this.publication(trustedDigest)) return
      checkBase(manifest, expected)
      const existing = this.#db.get<ImportJob>(this.#namespace('imports'), trustedDigest)
      if (existing) return assertSame(existing.expected, expected)
      // Page the immutable list once. Each subsequent chunk reads a single
      // page rather than rewriting the entire manifest on each incoming page.
      const { chunks, ...header } = manifest
      const generation = randomUUID()
      for (let i = 0; i < chunks.length; i += maxRows) {
        this.#db.set(this.#namespace('hashes', generation), String(i / maxRows), chunks.slice(i, i + maxRows))
      }
      const job: ImportJob = {
        expected, manifest: header, generation, chunkCount: chunks.length, chunks: 0, rows: 0,
        seal: hash([trustedDigest, header, generation, chunks.length]),
      }
      this.#db.set(this.#namespace('imports'), trustedDigest, job)
    })
  }

  #job(digest: string): ImportJob {
    const job = this.#db.get<ImportJob>(this.#namespace('imports'), digest)
    if (!job || hash([digest, job.manifest, job.generation, job.chunkCount]) !== job.seal) {
      throw new Error('Unknown import')
    }
    assertSame(job.expected, this.head())
    return job
  }

  /** May arrive out of order or be resubmitted after losing the acknowledgement. */
  stageChunk(digest: string, index: number, rows: Row[]): void {
    this.#maintenance()
    const body = JSON.stringify(rows)
    if (!Array.isArray(rows) || !rows.length || rows.length > maxRows ||
      Buffer.byteLength(body) > maxBytes + rows.length + 1) {
      throw new RangeError('Invalid chunk size')
    }
    rows = JSON.parse(body)
    const chunkHash = hash(rows)
    this.#db.transaction(() => {
      const job = this.#job(digest)
      const hashes = this.#db.get<string[]>(this.#namespace('hashes', job.generation), String(Math.floor(index / maxRows)))
      if (natural(index) >= job.chunkCount || hashes?.[index % maxRows] !== chunkHash) throw new Error('Chunk mismatch')
      const receipts = this.#namespace('chunks', job.generation)
      if (this.#db.get(receipts, String(index))) return
      const data = this.#namespace('data', job.generation)
      for (const row of rows) {
        const key = rowKey(row.bucket, row.id)
        if (!natural(row.revision) || typeof row.deleted !== 'boolean' ||
          row.deleted !== (row.value === undefined) || this.#db.get(data, key)) throw new Error('Invalid row')
        this.#db.set(data, key, row)
      }
      this.#db.set(receipts, String(index), chunkHash)
      this.#db.set(this.#namespace('imports'), digest, { ...job, chunks: job.chunks + 1, rows: job.rows + rows.length })
    })
  }

  publication(digest: string): DomainHead | undefined {
    this.head()
    return this.#db.get<DomainHead>(this.#namespace('publications'), digest)
  }

  #complete(digest: string): ImportJob {
    const job = this.#job(digest)
    if (job.chunks !== job.chunkCount || job.rows !== job.manifest.rows) throw new Error('Incomplete import')
    checkBase(job.manifest, job.expected)
    return job
  }

  /** Run trusted cross-record checks against the staged data before taking the write lock. */
  inspectImport<T>(digest: string, check: (reader: ImportReader) => T): T {
    this.#maintenance()
    if (this.inTransaction || types.isAsyncFunction(check)) throw new Error('Expected a synchronous read-only check')
    return this.#db.readTransaction(() => {
      const job = this.#complete(digest)
      const ns = this.#namespace('data', job.generation)
      let open = true
      const namespace = () => {
        if (!open) throw new Error('Reader expired')
        return ns
      }
      try {
        return check({
          get: <V>(bucket: string, id: string) => this.#db.get<Row>(namespace(), rowKey(bucket, id))?.value as V | undefined,
          entries: <V>(bucket: string) => this.#entries<V>(namespace(), bucket),
          list: <V>(bucket: string) => this.#entries<V>(namespace(), bucket).map(([, value]) => value),
        })
      } finally {
        open = false
      }
    })
  }

  /** Last transaction switches exactly one pointer and persists its receipt. */
  publish(digest: string, check?: (reader: ImportReader) => boolean | void): DomainHead {
    this.#maintenance()
    if (check && !this.publication(digest) && this.inspectImport(digest, check) === false) {
      throw new Error('Snapshot validation failed')
    }
    return this.#db.transaction(() => {
      const prior = this.publication(digest)
      if (prior) return prior
      const { expected, generation, manifest } = this.#complete(digest)
      const { commitSeq, manifestHash } = manifest.source
      const head = { ...expected, dataGen: generation, commitSeq, manifestHash }
      this.#db.set(this.#namespace('retired'), expected.dataGen, expected)
      this.#db.set(this.#namespace('history'), String(commitSeq), manifestHash)
      this.#db.set(this.#namespace('publications'), digest, head)
      this.#saveHead(head)
      this.#db.delete(this.#namespace('imports'), digest)
      return head
    })
  }

  /** Cancel only unpublished data. It is reclaimed in bounded batches. */
  discardImport(digest: string): void {
    this.#maintenance()
    this.#db.transaction(() => {
      this.head()
      const job = this.#db.get<ImportJob>(this.#namespace('imports'), digest)
      if (!job) return
      this.#db.set(this.#namespace('retired'), job.generation, { ...job.expected, dataGen: job.generation })
      this.#db.delete(this.#namespace('imports'), digest)
    })
  }

  retired(): string[] {
    this.head()
    return this.#db.entries(this.#namespace('retired')).map(([gen]) => gen)
  }

  /** The host also holds a pin while a backup or rollback needs this generation. */
  collect(generation: string): 'pinned' | 'pending' | 'done' {
    this.#maintenance()
    return this.#db.transaction(() => {
      if (this.head().dataGen === generation) throw new Error('Active generation')
      if (!this.#db.get(this.#namespace('retired'), generation)) return 'done'
      if (this.#db.page(this.#namespace('pins', generation), 1).length) return 'pinned'
      for (const prefix of ['data', 'chunks', 'hashes']) {
        const namespace = this.#namespace(prefix, generation)
        const rows = this.#db.page(namespace, maxRows, undefined, undefined, maxBytes)
        for (const [id] of rows) this.#db.delete(namespace, id)
        if (rows.length && this.#db.page(namespace, 1).length) return 'pending'
      }
      this.#db.delete(this.#namespace('retired'), generation)
      return 'done'
    })
  }

  close(): void {
    this.#maintenance()
    for (const id of this.#readers.keys()) this.#release(id)
    this.#closed = true
  }
}

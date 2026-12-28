import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, statfsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { types } from 'node:util'

export { DomainStore } from './domain.ts'
export type { DomainChange, DomainHead, DomainManifest, DomainSnapshot, ImportReader } from './domain.ts'
export { WriteQueue } from './writer.ts'
export type { StoreChange, WritePriority, WriteReceipt, WriterLimits } from './writer.ts'
export { stageArchive, writeArchive } from './archive.ts'
export type { ArchiveRef } from './archive.ts'

/** Values cross the boundary as JSON snapshots. A transaction must be synchronous. */
export interface Store {
  readonly inTransaction?: boolean
  get<T>(bucket: string, id: string): T | undefined
  set<T>(bucket: string, id: string, value: T): void
  delete(bucket: string, id: string): boolean
  list<T>(bucket: string): T[]
  entries<T>(bucket: string): [string, T][]
  page?<T>(bucket: string, count: number, after?: string, range?: [string, string]): [string, T][]
  transaction<T>(fn: () => T): T
  close(): void
}

// Encoding keys as JSON also preserves embedded NULs and lone surrogates in ids.
function key(value: string): string {
  if (typeof value !== 'string') throw new TypeError('Expected a string key')
  return JSON.stringify(value)
}

function accountKey(id: string): string {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('Missing account ID')
  return createHash('sha256').update(key(id)).digest('hex')
}

function checkLocation(path: string): void {
  if (!path || path.includes('\0') || /^file:|^[\\/]{2}/i.test(path)) {
    throw new Error('A local database path is required')
  }
  const folder = dirname(resolve(path))
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  if (!lstatSync(folder).isDirectory()) throw new Error('Invalid store directory')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Invalid store file')
  }
}

const format = 2

function checkFormat(db: DatabaseSync): number {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name)
  if ((version === 0 && !tables.length)
    || (version === 1 && tables.length === 1 && tables.includes('kv'))
    || (version === format && tables.includes('store_info') && tables.includes('kv'))) return version
  throw new Error('Unsupported store format')
}

// Only the storage adapter migrates the physical schema. The application-level
// content migration and its publication fence are separate concerns.
function initialize(db: DatabaseSync, binding: string | null): string {
  const version = checkFormat(db)
  if (version < format) {
    // A generic version-1 database has no owner witness. Do not adopt it under
    // a user-supplied account, even when the file name has the expected digest.
    if (version === 1 && binding !== null) throw new Error('Store account mismatch')
    if (version === 1) db.exec('ALTER TABLE kv RENAME TO kv_legacy')
    db.exec(`
      CREATE TABLE kv (
        bucket TEXT NOT NULL CHECK(json_type(bucket)='text'),
        id TEXT NOT NULL CHECK(json_type(id)='text'),
        value TEXT NOT NULL CHECK(json_valid(value)),
        PRIMARY KEY(bucket, id)
      ) STRICT;
    `)
    if (version === 1) {
      db.exec('INSERT INTO kv SELECT bucket, id, value FROM kv_legacy ORDER BY rowid; DROP TABLE kv_legacy')
    }
    db.exec(`
      CREATE TABLE store_info (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        store_id TEXT NOT NULL,
        owner TEXT
      ) STRICT;
      CREATE INDEX kv_bucket ON kv(bucket);
      PRAGMA user_version = 2;
    `)
    db.prepare('INSERT INTO store_info VALUES (1, ?, ?)').run(randomUUID(), binding)
  }
  const info = db.prepare('SELECT store_id, owner FROM store_info WHERE singleton = 1').get()
  if (!info || info.owner !== binding || typeof info.store_id !== 'string' || !info.store_id) {
    throw new Error('Store account mismatch')
  }
  return info.store_id
}

export class SqliteStore implements Store {
  readonly #db: DatabaseSync
  readonly #read: StatementSync
  readonly #write: StatementSync
  readonly #remove: StatementSync
  readonly #scan: StatementSync
  readonly #page: StatementSync
  readonly #path: string
  readonly #id: string
  readonly #scope = new AsyncLocalStorage<{ active: boolean }>()
  #depth = 0
  #reading = false
  #closed = false

  /** Use the immutable account id after authentication, never a display name. */
  static forAccount(root: string, accountId: string): SqliteStore {
    return new SqliteStore(resolve(root, accountKey(accountId) + '.sqlite'), accountId)
  }

  constructor(path = ':memory:', accountId?: string) {
    const binding = accountId === undefined ? null : accountKey(accountId)
    this.#path = path === ':memory:' ? path : resolve(path)
    let opened: DatabaseSync | undefined
    try {
      if (path !== ':memory:') checkLocation(path)
      const db = this.#db = new DatabaseSync(path, { timeout: 3000 })
      opened = db
      checkFormat(db)
      const mode = db.prepare('PRAGMA journal_mode = WAL').get()!.journal_mode
      if (path !== ':memory:' && mode !== 'wal') throw new Error('WAL journal unavailable')
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;')
      this.#id = this.transaction(() => initialize(db, binding))
      this.#read = db.prepare('SELECT value FROM kv WHERE bucket = ? AND id = ?')
      this.#write = db.prepare(`
        INSERT INTO kv(bucket, id, value) VALUES (?, ?, ?)
        ON CONFLICT(bucket,id) DO UPDATE SET value = excluded.value
      `)
      this.#remove = db.prepare('DELETE FROM kv WHERE bucket = ? AND id = ?')
      this.#scan = db.prepare('SELECT id, value FROM kv WHERE bucket = ? ORDER BY rowid')
      this.#page = db.prepare(`
        SELECT id, value FROM kv
        WHERE bucket = ? AND id >= ? AND id < ? AND id > ? ORDER BY id LIMIT ?
      `)
    } catch (error) {
      opened?.close()
      this.#scope.disable()
      // Some Windows SQLite builds still cap the database and journal paths.
      // Only diagnose an actual open failure. Never silently choose a new DB.
      const failure = error as { code?: string, errcode?: number }
      if (process.platform === 'win32' && this.#path.length + '-journal'.length >= 260 &&
          (failure?.code === 'ENAMETOOLONG' ||
            (failure?.code === 'ERR_SQLITE_ERROR' && ((failure.errcode ?? 0) & 255) === 14))) {
        throw new Error('Cannot open SQLite on this long Windows path. Try a shorter local directory.', { cause: error })
      }
      throw error
    }
  }

  #check(): void {
    if (this.#closed) throw new Error('Store closed')
    if (this.#scope.getStore()?.active === false) throw new Error('Transaction has ended')
    if (this.#depth && !this.#db.isTransaction) throw new Error('Database rolled back the transaction')
  }

  /** External effects may be released only after the outer commit returns. */
  get inTransaction(): boolean {
    return this.#depth > 0
  }

  inspect() {
    this.#check()
    const db = this.#db
    const memory = this.#path === ':memory:'
    const disk = memory ? undefined : statfsSync(dirname(this.#path))
    return {
      transactionDomainId: this.#id,
      schemaVersion: checkFormat(db),
      durability: memory ? 'memory' as const : 'disk' as const,
      journal: db.prepare('PRAGMA journal_mode').get()!.journal_mode,
      synchronous: db.prepare('PRAGMA synchronous').get()!.synchronous,
      foreignKeys: db.prepare('PRAGMA foreign_keys').get()!.foreign_keys === 1,
      sizeBytes: Number(db.prepare('PRAGMA page_size').get()!.page_size) *
        Number(db.prepare('PRAGMA page_count').get()!.page_count),
      freeBytes: disk ? disk.bavail * disk.bsize : undefined,
    }
  }

  /** Do not grant durable capabilities to a host using an in-memory store. */
  verify() {
    this.#check()
    if (this.#depth) throw new Error('Verification must run outside a transaction')
    const db = this.#db
    if (db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok'
      || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Store integrity check failed')
    const probe = randomUUID()
    this.transaction(() => this.set('store.verify', probe, this.#id))
    this.transaction(() => {
      if (this.get('store.verify', probe) !== this.#id || !this.delete('store.verify', probe)) {
        throw new Error('Store probe failed')
      }
    })
    return this.inspect()
  }

  flush() {
    this.#check()
    if (this.#depth) throw new Error('Cannot checkpoint during a transaction')
    const result = this.#db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!
    return { busy: result.busy === 1, pages: Number(result.log), checkpointed: Number(result.checkpointed) }
  }

  get<T>(bucket: string, id: string): T | undefined {
    this.#check()
    const row = this.#read.get(key(bucket), key(id))
    return row ? JSON.parse(String(row.value)) as T : undefined
  }

  set<T>(bucket: string, id: string, value: T): void {
    this.#check()
    if (this.#reading) throw new Error('Read-only transaction')
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new TypeError('Expected JSON value')
    this.#write.run(key(bucket), key(id), encoded)
  }

  delete(bucket: string, id: string): boolean {
    this.#check()
    if (this.#reading) throw new Error('Read-only transaction')
    return this.#remove.run(key(bucket), key(id)).changes === 1
  }

  list<T>(bucket: string): T[] {
    return this.entries<T>(bucket).map(([, value]) => value)
  }

  entries<T>(bucket: string): [string, T][] {
    this.#check()
    return this.#scan.all(key(bucket)).map(row =>
      [JSON.parse(String(row.id)) as string, JSON.parse(String(row.value)) as T])
  }

  /** Keyset pagination by encoded id. `after` is exclusive. */
  page<T>(bucket: string, count: number, after?: string, range?: [string, string],
    maxBytes = Number.MAX_SAFE_INTEGER): [string, T][] {
    this.#check()
    if (!Number.isSafeInteger(count) || count < 1 || count > 1024 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid page size')
    // Encoded keys always start with a double quote.
    const rows: [string, T][] = []
    let bytes = 0
    for (const row of this.#page.iterate(key(bucket), range ? key(range[0]) : '', range ? key(range[1]) : '#',
      after === undefined ? '' : key(after), count)) {
      const encoded = String(row.value)
      bytes += Buffer.byteLength(encoded)
      if (bytes > maxBytes) {
        if (!rows.length) throw new RangeError('Row exceeds page size')
        break
      }
      rows.push([JSON.parse(String(row.id)) as string, JSON.parse(encoded) as T])
    }
    return rows
  }

  readTransaction<T>(fn: () => T): T {
    return this.#transact(fn, true)
  }

  transaction<T>(fn: () => T): T {
    return this.#transact(fn, false)
  }

  #transact<T>(fn: () => T, readOnly: boolean): T {
    this.#check()
    if (!readOnly && this.#reading) throw new Error('Read-only transaction')
    if (types.isAsyncFunction(fn)) throw new TypeError('Transaction must be synchronous')
    const nested = this.#depth > 0
    const sp = 'nested_' + this.#depth
    this.#db.exec(nested ? 'SAVEPOINT ' + sp : readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    const wasReading = this.#reading
    this.#reading = readOnly
    this.#depth++
    const scope = { active: true }
    try {
      const result = this.#scope.run(scope, fn)
      if (typeof (result as { then?: unknown } | null)?.then === 'function') {
        if (types.isPromise(result)) void result.catch(() => {})
        throw new TypeError('Transaction must be synchronous')
      }
      this.#db.exec(nested ? 'RELEASE ' + sp : 'COMMIT')
      return result
    } catch (error) {
      if (this.#db.isTransaction) {
        this.#db.exec(nested ? 'ROLLBACK TO ' + sp + '; RELEASE ' + sp : 'ROLLBACK')
      }
      throw error
    } finally {
      scope.active = false
      this.#reading = wasReading
      this.#depth--
    }
  }

  close(): void {
    if (this.#closed) return
    this.#check()
    if (this.#depth) throw new Error('Cannot close during a transaction')
    this.#db.close()
    this.#scope.disable()
    this.#closed = true
  }
}

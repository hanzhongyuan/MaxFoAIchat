import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Client, type PoolConfig } from 'pg'
import { SqliteStore } from '../../kernel/store/index.ts'
import { schema } from '../server/postgres.ts'

export type Backend = { root: string, postgres?: string | PoolConfig }
/** All three columns contain JSON text. Do not reserialize values on the way through. */
export type Row = [string, string, string]
type State = 'missing' | 'empty' | 'used'
type Write<T> = (put: (batch: readonly Row[]) => Promise<void>) => Promise<T>
const pageSize = 256

function checked(row: unknown): Row {
  try {
    if (Array.isArray(row) && row.length === 3 &&
        row.every(x => typeof x === 'string' && x.isWellFormed())) {
      for (const key of [row[0], row[1]]) {
        const decoded = JSON.parse(key)
        // Both servers look up keys by JSON.stringify(string). Reject aliases.
        if (typeof decoded !== 'string' || JSON.stringify(decoded) !== key) throw new Error()
      }
      JSON.parse(row[2])
      return row as Row
    }
  } catch { /* Never include JSON fragments from a failed parse in diagnostics. */ }
  throw new Error('INVALID_ROW')
}

// Keep concurrent puts in submission order, and never commit after a failed
// batch, even if the caller catches its rejection inside the callback.
async function writeBatches<T>(work: Write<T>, insert: (batch: readonly Row[]) => Promise<void>) {
  let pending = Promise.resolve()
  try {
    const result = await work(batch => {
      pending = pending.then(() => insert(batch))
      return pending
    })
    await pending
    return result
  } catch (error) {
    await pending.catch(() => {})
    throw error
  }
}

function sqliteFile(root: string) {
  const path = resolve(root, 'cloud.sqlite')
  const dir = lstatSync(resolve(root), { throwIfNoEntry: false })
  if (dir && !dir.isDirectory()) throw new Error('INVALID_STORE')
  function exists(suffix: string) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('INVALID_STORE')
    return !!file
  }
  const present = exists(''), wal = exists('-wal'), shm = exists('-shm'), journal = exists('-journal')
  if (!present && (wal || shm || journal)) throw new Error('INVALID_STORE')
  return { path, present, wal, shm, journal }
}

function checkSqliteSchema(db: DatabaseSync): State {
  const version = db.prepare('PRAGMA user_version').get()!.user_version
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') LIMIT 1").get()) {
    throw new Error('INVALID_STORE')
  }
  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name NOT GLOB 'sqlite_*' ORDER BY name LIMIT 3`).all().map(r => r.name)
  if (version === 0 && !tables.length) return 'missing'
  if (version === 2 && tables.length === 2 && tables[0] === 'kv' && tables[1] === 'store_info') {
    const info = db.prepare('SELECT singleton,store_id,owner FROM store_info LIMIT 2').all()
    if (info.length !== 1 || info[0].singleton !== 1 || info[0].owner !== null ||
        typeof info[0].store_id !== 'string' || !info[0].store_id) throw new Error('INVALID_STORE')
  } else if (version !== 1 || tables.length !== 1 || tables[0] !== 'kv') throw new Error('INVALID_STORE')
  const columns = db.prepare('PRAGMA table_info(kv)').all()
  if (columns.length !== 3 || columns.some((c, i) => c.name !== ['bucket', 'id', 'value'][i] ||
      c.type !== 'TEXT' || c.pk !== [1, 2, 0][i] || (version === 2 && c.notnull !== 1))) {
    throw new Error('INVALID_STORE')
  }
  return db.prepare('SELECT 1 FROM kv ORDER BY rowid LIMIT 1').get() ? 'used' : 'empty'
}

function sqliteState(db: DatabaseSync): State {
  try { return checkSqliteSchema(db) }
  catch (error) {
    // Map schema errors, corrupt pages and non-databases, preserving I/O and busy errors.
    if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
        [1, 11, 26].includes(error.errcode & 255)) throw new Error('INVALID_STORE')
    throw error
  }
}

async function* sqliteRows(db: DatabaseSync) {
  for (const {bucket, id, value} of db.prepare('SELECT bucket,id,value FROM kv ORDER BY rowid').iterate()) {
    yield checked([bucket, id, value])
  }
}

async function postgres<T>(config: string | PoolConfig, write: boolean, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionTimeoutMillis: 8000,
    ...(typeof config === 'string' ? { connectionString: config } : config) })
  let active = false, disconnected: Error | undefined
  client.on('error', error => { disconnected = error })
  try {
    await client.connect()
    await client.query(write ? 'BEGIN ISOLATION LEVEL READ COMMITTED'
      : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    active = true
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 0; SET LOCAL row_security = off')
    const result = await work(client)
    if (disconnected) throw disconnected
    if (write) {
      const commit = await client.query('COMMIT').catch(() => { throw new Error('COMMIT_UNKNOWN') })
      if (commit.command !== 'COMMIT') throw new Error('INVALID_STORE')
    } else await client.query('ROLLBACK')
    return result
  } catch (error) {
    if (active && !disconnected) await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { await client.end().catch(() => {}) }
}

async function pgState(client: Client): Promise<State> {
  const meta = await client.query(`
    SELECT c.relkind = 'r' AND EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid=c.oid AND contype='p' AND conkey=ARRAY[1,2]::smallint[]
    ) AND (SELECT count(*) FROM pg_attribute WHERE attrelid=c.oid AND attnotnull AND (
      (attnum BETWEEN 1 AND 3 AND atttypid='text'::regtype AND attname=(ARRAY['bucket','id','value'])[attnum])
      OR (attnum=4 AND attname='ordinal' AND atttypid='bigint'::regtype AND attidentity='a')
    )) = 4 AS valid
    FROM pg_class c WHERE c.oid=to_regclass('maxfo_cloud_v1')`)
  if (!meta.rowCount) return 'missing'
  if (!meta.rows[0].valid) throw new Error('INVALID_STORE')
  return (await client.query('SELECT 1 FROM maxfo_cloud_v1 LIMIT 1')).rowCount ? 'used' : 'empty'
}

async function* pgRows(client: Client) {
  for (;;) {
    const page = await client.query<Row>({ text: `FETCH FORWARD ${pageSize} FROM source_rows`, rowMode: 'array' })
    for (const row of page.rows) yield checked(row)
    if (page.rows.length < pageSize) return
  }
}

export async function inspectStore(config: Backend): Promise<State> {
  if (config.postgres !== undefined) return postgres(config.postgres, false, pgState)
  const { path, present, wal, shm, journal } = sqliteFile(config.root)
  if (!present) return 'missing'
  // On a cleanly closed WAL store even a read-only connection creates -wal
  // and -shm. Only use immutable mode for offline inspection without a WAL.
  if (wal !== shm || journal) throw new Error('INVALID_STORE')
  using db = new DatabaseSync(wal ? path : pathToFileURL(path).href + '?immutable=1', { readOnly: true })
  db.exec('PRAGMA trusted_schema = OFF; BEGIN')
  return sqliteState(db)
}

export async function snapshot<T>(config: Backend, work: (rows: AsyncIterable<Row>) => Promise<T>): Promise<T> {
  if (config.postgres !== undefined) return postgres(config.postgres, false, async client => {
    if (await pgState(client) === 'missing') throw new Error('SOURCE_MISSING')
    await client.query('DECLARE source_rows NO SCROLL CURSOR FOR SELECT bucket,id,value FROM maxfo_cloud_v1 ORDER BY ordinal')
    return work(pgRows(client))
  })
  const { path, present } = sqliteFile(config.root)
  if (!present) throw new Error('SOURCE_MISSING')
  using db = new DatabaseSync(path, { readOnly: true, timeout: 3000 })
  db.exec('PRAGMA trusted_schema = OFF; BEGIN')
  if (sqliteState(db) === 'missing') throw new Error('SOURCE_MISSING')
  return await work(sqliteRows(db))
}

export async function loadEmpty<T>(config: Backend, work: Write<T>): Promise<T> {
  if (config.postgres !== undefined) return postgres(config.postgres, true, async client => {
    // Serialize concurrent first-use DDL before the table itself can be locked.
    await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('maxfo_cloud_v1'))")
    if (!(await client.query("SELECT to_regclass('maxfo_cloud_v1') AS name")).rows[0].name) await client.query(schema)
    await client.query('LOCK TABLE maxfo_cloud_v1 IN EXCLUSIVE MODE')
    if (await pgState(client) !== 'empty') throw new Error('TARGET_NOT_EMPTY')
    return writeBatches(work, async batch => {
      for (let i = 0; i < batch.length; i += pageSize) {
        const page = batch.slice(i, i + pageSize).map(checked)
        const added = await client.query(`INSERT INTO maxfo_cloud_v1(bucket,id,value)
          SELECT b,k,v FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS r(b,k,v,n)
          ORDER BY n ON CONFLICT (bucket,id) DO NOTHING`, [0, 1, 2].map(k => page.map(r => r[k])))
        if (added.rowCount !== page.length) throw new Error('INVALID_ROW')
      }
    })
  })
  // Let the kernel own initialization and v1 upgrades. Never upgrade a used
  // destination, and repeat the emptiness check under the actual write lock.
  if (await inspectStore(config) === 'used') throw new Error('TARGET_NOT_EMPTY')
  const { path } = sqliteFile(config.root)
  new SqliteStore(path).close()
  using db = new DatabaseSync(path, { timeout: 3000 })
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; BEGIN IMMEDIATE')
  try {
    if (sqliteState(db) !== 'empty') throw new Error('TARGET_NOT_EMPTY')
    const insert = db.prepare('INSERT INTO kv(bucket,id,value) VALUES (?,?,?) ON CONFLICT(bucket,id) DO NOTHING')
    const result = await writeBatches(work, async batch => {
      for (const row of batch) if (insert.run(...checked(row)).changes !== 1) throw new Error('INVALID_ROW')
    })
    try { db.exec('COMMIT') }
    catch (error) {
      if (!db.isTransaction) throw new Error('COMMIT_UNKNOWN')
      throw error
    }
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

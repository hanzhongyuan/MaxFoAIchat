import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Client } from 'pg'
import { inspectStore, loadEmpty, snapshot, type Backend, type Row } from '../src/cloud/maintenance/store.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const rows: Row[] = Array.from({ length: 521 }, (_, i) => [
  JSON.stringify('桶\0' + i % 3), JSON.stringify('键\ud800' + (521 - i)),
  ' { "exact": 9007199254740993, "unit": "\\u5143", "index": ' + i + ' } ',
])
async function drain(source: AsyncIterable<Row>) {
  const result: Row[] = []
  for await (const row of source) result.push(row)
  return result
}
const collect = (config: Backend) => snapshot(config, drain)
const mustNotRun = async () => assert.fail('callback ran on an unavailable store')

async function checkRollback(config: Backend) {
  for (const bad of [rows[0], ['12', '"key"', 'null'], ['"b"', 'false', '1'],
    ['"b"', '"k"', '{invalid-json}'], ['"b"', '"k"', '"\ud800"']] as Row[]) {
    await assert.rejects(loadEmpty(config, async put => {
      await put([rows[0]])
      await put([rows[1], bad])
    }), { message: 'INVALID_ROW' })
    assert.equal(await inspectStore(config), 'empty')
  }
  await assert.rejects(loadEmpty(config, async put => {
    await put(rows)
    throw new Error('cancel import')
  }), /cancel import/)
  await assert.rejects(loadEmpty(config, async put => {
    await assert.rejects(put([rows[0], rows[0]]), { message: 'INVALID_ROW' })
  }), { message: 'INVALID_ROW' })
  assert.deepEqual(await collect(config), [])
}

test('SQLite maintenance never bootstraps missing sources, claims account data or inspects by writing files', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-inspect-'))
  const config = {root: join(dir.path, '测试 # %')}
  const file = join(config.root, 'cloud.sqlite')
  assert.equal(await inspectStore(config), 'missing')
  await assert.rejects(snapshot(config, mustNotRun), { message: 'SOURCE_MISSING' })
  assert.equal(existsSync(config.root), false)
  new SqliteStore(file, 'private').close()
  await assert.rejects(inspectStore(config), { message: 'INVALID_STORE' })
  await assert.rejects(loadEmpty(config, mustNotRun), { message: 'INVALID_STORE' })
  assert.deepEqual(readdirSync(config.root), ['cloud.sqlite'])
  await assert.rejects(snapshot(config, mustNotRun), { message: 'INVALID_STORE' })
  const orphan = {root: dir.path}
  writeFileSync(join(dir.path, 'cloud.sqlite-wal'), 'stale')
  await assert.rejects(loadEmpty(orphan, mustNotRun), { message: 'INVALID_STORE' })
  assert.equal(existsSync(join(dir.path, 'cloud.sqlite')), false)
})

test('SQLite maintenance rejects a non-database without replacing it', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-invalid-'))
  const config = {root: dir.path}
  writeFileSync(join(dir.path, 'cloud.sqlite'), 'not a SQLite database')
  await assert.rejects(inspectStore(config), { message: 'INVALID_STORE' })
  await assert.rejects(snapshot(config, mustNotRun), { message: 'INVALID_STORE' })
  await assert.rejects(loadEmpty(config, mustNotRun), { message: 'INVALID_STORE' })
  assert.deepEqual(readdirSync(config.root), ['cloud.sqlite'])
})

test('SQLite maintenance validates existing versions and never upgrades a used legacy source', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-legacy-'))
  const config = {root: dir.path}
  using db = new DatabaseSync(join(dir.path, 'cloud.sqlite'))
  await assert.rejects(snapshot(config, mustNotRun), { message: 'SOURCE_MISSING' })
  db.exec('CREATE TABLE kv(bucket TEXT,id TEXT,value TEXT,PRIMARY KEY(bucket,id)); PRAGMA user_version=1')
  const add = db.prepare('INSERT INTO kv VALUES (?,?,?)')
  add.run(...rows[0])
  assert.deepEqual(await collect(config), [rows[0]])
  await assert.rejects(loadEmpty(config, mustNotRun), { message: 'TARGET_NOT_EMPTY' })
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1)
  add.run('"b"', '"k"', 'not JSON')
  await assert.rejects(collect(config), { message: 'INVALID_ROW' })
  db.exec('PRAGMA user_version=999')
  await assert.rejects(snapshot(config, mustNotRun), { message: 'INVALID_STORE' })
})

test('SQLite maintenance locks import, rolls back entire batches and pins one snapshot before iteration', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-store-'))
  const config = {root: join(dir.path, '新机 # %')}
  const file = join(config.root, 'cloud.sqlite')
  await loadEmpty(config, async put => put([]))
  assert.equal(await inspectStore(config), 'empty')
  assert.deepEqual(readdirSync(config.root), ['cloud.sqlite'])
  await checkRollback(config)
  assert.equal(await loadEmpty(config, async put => {
    using other = new DatabaseSync(file, {timeout: 0})
    assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/)
    await put(rows.slice(0, 11))
    await put(rows.slice(11))
    return 42
  }), 42)
  assert.equal(await inspectStore(config), 'used')
  await assert.rejects(loadEmpty(config, mustNotRun), { message: 'TARGET_NOT_EMPTY' })
  const writer = new SqliteStore(file)
  try {
    assert.equal(writer.get<{unit: string}>('桶\0' + 0, '键\ud800521')?.unit, '元')
    assert.deepEqual(await snapshot(config, async source => {
      writer.set('new', 'key', true)
      return drain(source)
    }), rows)
    assert.deepEqual(await collect(config), [...rows, ['"new"', '"key"', 'true']])
  } finally { writer.close() }
})

test('SQLite maintenance surfaces uncertain COMMIT without retrying the write', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-commit-'))
  const config = {root: dir.path}
  const exec = DatabaseSync.prototype.exec
  await assert.rejects(loadEmpty(config, async put => {
    await put([rows[0]])
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      exec.call(this, sql)
      if (sql === 'COMMIT') throw new Error('lost acknowledgment')
    })
  }), { message: 'COMMIT_UNKNOWN' })
  t.mock.restoreAll()
  assert.deepEqual(await collect(config), [rows[0]])
})

const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL maintenance uses a private schema, transactional DDL, locked imports and a consistent cursor', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  const url = new URL(database!)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    !url.searchParams.has('host') && !url.searchParams.has('options'))
  const schema = 'maintenance_' + randomBytes(12).toString('hex')
  const config = {root: '', postgres: {connectionString: database, options: '-c search_path=' + schema}}
  const other = new Client({connectionString: database})
  await other.connect()
  try {
    await other.query('CREATE SCHEMA ' + schema)
    try {
      await other.query('SET search_path=' + schema)
      assert.equal(await inspectStore(config), 'missing')
      await assert.rejects(snapshot(config, mustNotRun), { message: 'SOURCE_MISSING' })
      await assert.rejects(loadEmpty(config, async put => {
        await put([rows[0]])
        throw new Error('rollback creation')
      }), /rollback creation/)
      assert.equal(await inspectStore(config), 'missing')
      await loadEmpty(config, async put => put([]))
      await checkRollback(config)
      await loadEmpty(config, async put => {
        await other.query('BEGIN')
        try {
          await assert.rejects(other.query('LOCK TABLE maxfo_cloud_v1 IN ROW EXCLUSIVE MODE NOWAIT'), {code: '55P03'})
        } finally { await other.query('ROLLBACK') }
        await Promise.all([put(rows.slice(0, 517)), put(rows.slice(517))])
      })
      await assert.rejects(loadEmpty(config, mustNotRun), { message: 'TARGET_NOT_EMPTY' })
      assert.deepEqual(await snapshot(config, async source => {
        await other.query('INSERT INTO maxfo_cloud_v1(bucket,id,value) VALUES ($1,$2,$3)', ['"new"', '"id"', 'false'])
        return drain(source)
      }), rows)
      assert.deepEqual(await collect(config), [...rows, ['"new"', '"id"', 'false']])
      await other.query("UPDATE maxfo_cloud_v1 SET value='invalid JSON' WHERE bucket=$1", ['"new"'])
      await assert.rejects(collect(config), { message: 'INVALID_ROW' })
    } finally { await other.query('DROP SCHEMA ' + schema + ' CASCADE') }
  } finally { await other.end() }
})

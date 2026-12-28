import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createBackup, getStatus, restoreBackup, resumeServer, type Config } from '../src/cloud/maintenance/index.ts'
import { guardCloud, readAdminIds, runShared } from '../src/cloud/server/maintenance.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const database = (root: string) => join(root, 'cloud.sqlite')
const pending = (root: string) => join(root, 'restore.pending')
const objects = (root: string) => join(root, 'objects')
const admins = (root: string) => join(root, 'administrators.json')

function rows(root: string) {
  using db = new DatabaseSync(database(root), { readOnly: true })
  return db.prepare('SELECT bucket,id,value FROM kv ORDER BY rowid').all()
}

async function seed(root: string) {
  const db = new SqliteStore(database(root))
  try {
    const cloud = createCloud(db, { files: { objectRoot: objects(root) } })
    const { token, accountId } = await cloud.call('auth.register', {
      username: '恢复中断', password: randomUUID(), deviceId: randomUUID(),
    }) as { token: string, accountId: string }
    const id = randomUUID(), bytes = randomBytes(37 + 28)
    const data = bytes.toString('base64')
    await cloud.call('files.begin', {
      id, kind: 'backup', size: 37, chunkSize: 1024, hashes: [createHash('sha256').update(bytes).digest('hex')],
    }, token)
    await cloud.call('files.put', { id, index: 0, data }, token)
    await cloud.call('files.complete', { id }, token)
    return { token, accountId, id, data }
  } finally { db.close() }
}

test('SQLite restore survives interruption between staging, commit and publication', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-interrupt-'))
  // Match the maintenance service's canonical paths even when Windows redirects TEMP to another drive.
  const base = realpathSync.native(dir.path)
  const backupDir = join(base, 'backups')
  const root = join(base, 'source')
  const { token, accountId, id, data } = await seed(root)
  const source = { root, backupDir, adminIds: [accountId] }
  const options = { passphrase: randomUUID(), migrate: false }
  const backup = await createBackup(source, options)
  const request = { file: backup.file, passphrase: options.passphrase }
  const original = rows(root)
  assert.equal(backup.rows, original.length)
  assert.equal(backup.blocks, 1)

  async function checkBlocked(target: Config) {
    const status = await getStatus(target)
    assert.deepEqual([status.state, status.pending, status.paused], ['pending', true, true])
    assert.equal(readFileSync(join(pending(target.root), 'archive.sha256'), 'utf8'), backup.sha256)
    await assert.rejects(runShared(target.root, async () => assert.fail('entered during restore')), /CLOUD_BUSY/)
    await assert.rejects(resumeServer(target), /RESTORE_PENDING/)
    await assert.rejects(createBackup(target, options), /RESTORE_PENDING/)
  }

  async function interrupt(name: string) {
    const target = { root: join(base, name), backupDir }
    await assert.rejects(restoreBackup(target, request, progress => {
      if (progress.phase === 'publishing') throw new Error('interrupted publication')
    }), /interrupted publication/)
    assert.deepEqual(rows(target.root), original)
    assert.equal(existsSync(objects(target.root)), false)
    assert.equal(existsSync(admins(target.root)), false)
    await checkBlocked(target)
    return target
  }

  async function finish(target: Config, replay = false) {
    let wroteRows = false
    const result = await restoreBackup(target, request, progress => {
      if (progress.phase === 'restoring' && progress.rows > 0) wroteRows = true
    })
    assert.equal(wroteRows, replay)
    assert.deepEqual(result, backup)
    assert.equal(existsSync(pending(target.root)), false)
    const status = await getStatus(target)
    assert.deepEqual([status.state, status.pending, status.paused], ['used', false, false])
    assert.deepEqual(rows(target.root), original)
    const adminAccountIds = readAdminIds(target.root, undefined)
    assert.deepEqual(adminAccountIds, [accountId])
    const db = new SqliteStore(database(target.root))
    const service = guardCloud(target.root, createCloud(db, {
      auth: { adminAccountIds }, files: { objectRoot: objects(target.root) },
    }))
    try {
      const me = await service.cloud.call('auth.me', {}, token) as { accountId: string, admin: boolean }
      assert.equal(me.accountId, accountId)
      assert.equal(me.admin, true)
      assert.deepEqual(await service.cloud.call('files.get', { id, index: 0 }, token), { id, index: 0, data })
    } finally { service.close(); db.close() }
  }

  await t.test('an abrupt process exit leaves the database inaccessible until a different process resumes', async () => {
    const target = { root: join(base, 'abrupt'), backupDir }
    const entrypoint = new URL('../src/cloud/maintenance/index.ts', import.meta.url).href
    // Do not unwind any restore callbacks or close the process's SQLite handles.
    const code = `
      import { readFileSync } from 'node:fs'
      import { restoreBackup } from ${JSON.stringify(entrypoint)}
      const { target, request } = JSON.parse(readFileSync(0, 'utf8'))
      await restoreBackup(target, request, event => {
        if (event.phase === 'publishing') process.exit(77)
      })`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      input: JSON.stringify({ target, request }), encoding: 'utf8', timeout: 30000, windowsHide: true,
    })
    assert.equal(child.status, 77, child.stderr)
    await checkBlocked(target)
    await finish(target)
  })

  await t.test('an empty database accepts only the original package and rolls back an interrupted replay', async () => {
    const target = await interrupt('empty')
    // Model a crash after restore.pending was sealed but before the SQLite transaction committed.
    {
      using db = new DatabaseSync(database(target.root))
      db.exec('DELETE FROM kv')
    }
    const other = await createBackup(source, options)
    assert.notEqual(other.sha256, backup.sha256)
    await assert.rejects(restoreBackup(target, { ...request, file: other.file }), /RESTORE_PENDING/)
    assert.deepEqual(rows(target.root), [])
    await checkBlocked(target)
    await assert.rejects(restoreBackup(target, request, progress => {
      if (progress.phase === 'restoring' && progress.rows > 0) throw new Error('interrupted replay')
    }), /interrupted replay/)
    assert.deepEqual(rows(target.root), [])
    await checkBlocked(target)
    await finish(target, true)
  })

  await t.test('a committed database is verified before publication and never overwritten', async () => {
    const target = await interrupt('committed')
    const db = new SqliteStore(database(target.root))
    const service = guardCloud(target.root, createCloud(db))
    try {
      await assert.rejects(service.cloud.authenticate(token), /CLOUD_UNAVAILABLE/)
      await assert.rejects(service.cloud.call('auth.me', {}, token), /CLOUD_UNAVAILABLE/)
      db.set('cloud.test', 'extra', 'preserve')
      await assert.rejects(restoreBackup(target, request), /STORE_MISMATCH/)
      assert.equal(db.get('cloud.test', 'extra'), 'preserve')
      await checkBlocked(target)
      db.delete('cloud.test', 'extra')
      await finish(target)
      assert.equal((await service.cloud.authenticate(token)).accountId, accountId)
    } finally { service.close(); db.close() }
  })

  await t.test('published objects are rechecked before moving the administrator list', async () => {
    const target = await interrupt('objects')
    const folder = objects(target.root)
    await rename(objects(pending(target.root)), folder)
    const path = join(folder, readdirSync(folder)[0])
    const bytes = readFileSync(path)
    const damaged = Buffer.from(bytes)
    damaged[0] ^= 1
    writeFileSync(path, damaged)
    await assert.rejects(restoreBackup(target, request), /OBJECT_INTEGRITY/)
    assert.equal(existsSync(admins(target.root)), false)
    assert.deepEqual(readFileSync(path), damaged)
    await checkBlocked(target)
    writeFileSync(path, bytes)
    await finish(target)
  })

  await t.test('published administrators must match before the pending marker is cleared', async () => {
    const target = await interrupt('administrators')
    await rename(objects(pending(target.root)), objects(target.root))
    await rename(admins(pending(target.root)), admins(target.root))
    const list = readFileSync(admins(target.root))
    writeFileSync(admins(target.root), '[]')
    await assert.rejects(restoreBackup(target, request), /ADMIN_CONFLICT/)
    assert.deepEqual(readAdminIds(target.root, undefined), [])
    await checkBlocked(target)
    writeFileSync(admins(target.root), list)
    await finish(target)
  })
})

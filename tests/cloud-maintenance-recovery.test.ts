import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { findAccount, handleAuth, type Session } from '../src/cloud/auth/index.ts'
import { handleFiles } from '../src/cloud/files/index.ts'
import {
  createBackup, getStatus, restoreBackup, resumeServer, saveUpload, verifyBackup,
} from '../src/cloud/maintenance/index.ts'
import { guardCloud, isPaused, readAdminIds } from '../src/cloud/server/maintenance.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const passphrase = 'synthetic backup test phrase'
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const database = (root: string) => join(root, 'cloud.sqlite')
const objects = (root: string) => join(root, 'objects')
const admins = (root: string) => join(root, 'administrators.json')

async function seed(root: string) {
  const db = new SqliteStore(database(root))
  try {
    const account = await handleAuth(db, 'auth.register', {
      username: '恢复验收', deviceId: randomUUID(), password: randomUUID(),
    }) as Session
    const id = randomUUID()
    const chunkSize = 64 * 1024
    const blocks = [randomBytes(chunkSize + 28), randomBytes(17 + 28)]
    const send = (action: string, fields: Record<string, unknown> = {}) =>
      handleFiles(db, action, { id, ...fields }, account, { objectRoot: objects(root) })
    send('files.begin', { kind: 'backup', size: chunkSize + 17, chunkSize, hashes: blocks.map(digest) })
    for (const [index, bytes] of blocks.entries()) send('files.put', { index, data: bytes.toString('base64') })
    send('files.complete')
    return { account, id, blocks }
  } finally { db.close() }
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'old')
  const data = await seed(root)
  const source = { root, backupDir: join(dir, 'exports'), adminIds: [data.account.accountId] }
  const target = { root: join(dir, 'new'), backupDir: join(dir, 'downloads') }
  mkdirSync(target.backupDir)
  return { dir, source, target, data }
}

function checkData(root: string, { account, id, blocks }: Awaited<ReturnType<typeof seed>>) {
  assert.ok(existsSync(database(root)))
  const db = new SqliteStore(database(root))
  try {
    assert.equal(findAccount(db, { username: account.username })?.accountId, account.accountId)
    for (const [index, bytes] of blocks.entries()) {
      const part = handleFiles(db, 'files.get', { id, index }, account, { objectRoot: objects(root) })
      assert.deepEqual(part, { id, index, data: bytes.toString('base64') })
    }
  } finally { db.close() }
}

function checkEmpty(root: string) {
  assert.equal(existsSync(admins(root)), false)
  if (existsSync(objects(root))) assert.deepEqual(readdirSync(objects(root)), [])
  if (existsSync(database(root))) {
    const db = new SqliteStore(database(root))
    try {
      assert.equal(findAccount(db, { username: '恢复验收' }), undefined)
      assert.deepEqual(db.entries('cloud.files.objects'), [])
    } finally { db.close() }
  }
  assert.equal(isPaused(root), false)
}

test('cloud recovery · snapshots of the same object at the same time stay distinct and portable', async t => {
  const { source, target, data } = await fixture(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const first = await createBackup(source, { passphrase, migrate: false })
  assert.equal(basename(first.file), first.file)
  assert.match(first.file, /\.maxfo$/)
  const path = join(source.backupDir, first.file)
  const bytes = readFileSync(path)
  const second = await createBackup(source, { passphrase, migrate: false })
  assert.notEqual(first.file, second.file)
  assert.deepEqual(readFileSync(path), bytes)
  await verifyBackup(source, { passphrase, file: second.file })
  assert.equal(isPaused(source.root), false)

  // Only downloaded bytes reach the new server. Upload the same package ID twice.
  const upload = await saveUpload(target, createReadStream(path, { highWaterMark: 997 }))
  const repeated = await saveUpload(target, createReadStream(path))
  assert.notEqual(repeated.file, upload.file)
  assert.equal(upload.size, bytes.length)
  assert.deepEqual(readFileSync(join(target.backupDir, upload.file)), bytes)
  assert.deepEqual(readFileSync(join(target.backupDir, repeated.file)), bytes)
  const request = { passphrase, file: upload.file }
  await verifyBackup(target, request)
  checkEmpty(target.root)
  await restoreBackup(target, request)
  assert.equal(isPaused(target.root), false)
  assert.deepEqual(JSON.parse(readFileSync(admins(target.root), 'utf8')), source.adminIds)
  assert.deepEqual(readAdminIds(target.root, undefined), source.adminIds)
  checkData(target.root, data)
})

test('cloud recovery · stored administrators survive a second backup and conflicting overrides fail cleanly', async t => {
  const { dir, source, target, data } = await fixture(t)
  const first = await createBackup(source, { passphrase, migrate: false })
  const staging = { root: join(dir, 'staging'), backupDir: source.backupDir }
  await restoreBackup(staging, { file: first.file, passphrase })
  // This server only knows the administrator list saved during restoration.
  const { file } = await createBackup(staging, { passphrase, migrate: false })
  copyFileSync(join(staging.backupDir, file), join(target.backupDir, file))
  const conflict = { ...target, adminIds: [randomUUID()] }
  await assert.rejects(restoreBackup(conflict, { file, passphrase }), /ADMIN_CONFLICT/)
  checkEmpty(target.root)
  await restoreBackup(target, { file, passphrase })
  assert.deepEqual(readAdminIds(target.root, undefined), source.adminIds)
  checkData(target.root, data)
})

test('cloud recovery · an occupied destination keeps its own database and every existing block', async t => {
  const { source, target } = await fixture(t)
  const existing = await seed(target.root)
  const { file } = await createBackup(source, { passphrase, migrate: false })
  copyFileSync(join(source.backupDir, file), join(target.backupDir, file))
  const snapshot = () => ({
    database: digest(readFileSync(database(target.root))),
    blocks: readdirSync(objects(target.root)).sort().map(name =>
      [name, digest(readFileSync(join(objects(target.root), name)))]),
  })
  const before = snapshot()
  await verifyBackup(target, { file, passphrase })
  assert.deepEqual(snapshot(), before)
  await assert.rejects(restoreBackup(target, { file, passphrase }), /TARGET_NOT_EMPTY/)
  assert.deepEqual(snapshot(), before)
  assert.equal(existsSync(admins(target.root)), false)
  assert.equal(isPaused(target.root), false)
  checkData(target.root, existing)
})

test('cloud recovery · either existing database rows or orphaned blocks alone prevent publication', async t => {
  const { dir, source, target } = await fixture(t)
  const { file } = await createBackup(source, { passphrase, migrate: false })
  copyFileSync(join(source.backupDir, file), join(target.backupDir, file))
  const db = new SqliteStore(database(target.root))
  try { db.set('cloud.test', 'keep', randomUUID()) } finally { db.close() }
  const before = digest(readFileSync(database(target.root)))
  await assert.rejects(restoreBackup(target, { file, passphrase }), /TARGET_NOT_EMPTY/)
  assert.equal(digest(readFileSync(database(target.root))), before)
  assert.equal(existsSync(admins(target.root)), false)
  if (existsSync(objects(target.root))) assert.deepEqual(readdirSync(objects(target.root)), [])

  const orphaned = { ...target, root: join(dir, 'blocks-only') }
  const folder = objects(orphaned.root)
  mkdirSync(folder, { recursive: true })
  const name = randomBytes(32).toString('hex') + '.chunk'
  const block = randomBytes(37)
  writeFileSync(join(folder, name), block)
  assert.equal((await getStatus(orphaned)).state, 'occupied')
  await assert.rejects(restoreBackup(orphaned, { file, passphrase }), /TARGET_NOT_EMPTY/)
  assert.deepEqual(readdirSync(folder), [name])
  assert.deepEqual(readFileSync(join(folder, name)), block)
  assert.equal(existsSync(admins(orphaned.root)), false)
})

test('backup folder cannot create a restore marker or include the business directory', async t => {
  const { source, dir } = await fixture(t)
  for (const backupDir of [source.root, dir, join(source.root, 'restore.pending'), join(source.root, 'objects')]) {
    await assert.rejects(getStatus({ ...source, backupDir }), /INVALID_DIRECTORY/)
  }
  assert.equal(existsSync(join(source.root, 'restore.pending')), false)
  assert.equal((await getStatus(source)).state, 'used')
})

test('cloud recovery · wrong passphrase, truncated tail and damaged payload leave a clean retry', async t => {
  const { source, target, data } = await fixture(t)
  const { file } = await createBackup(source, { passphrase, migrate: false })
  const original = readFileSync(join(source.backupDir, file))
  const damaged = Buffer.from(original)
  damaged[Math.floor(damaged.length / 2)] ^= 1
  const path = join(target.backupDir, file)
  // A freshly initialized server may already have a database with no business rows.
  new SqliteStore(database(target.root)).close()
  const empty = digest(readFileSync(database(target.root)))
  for (const [bytes, phrase] of [
    [original, passphrase + ' wrong'], [original.subarray(0, -1), passphrase], [damaged, passphrase],
  ] as const) {
    writeFileSync(path, bytes)
    const request = { file, passphrase: phrase }
    const failure = /WRONG_PASSPHRASE|BAD_PACKAGE|CORRUPT_PACKAGE/
    await assert.rejects(verifyBackup(target, request), failure)
    checkEmpty(target.root)
    await assert.rejects(restoreBackup(target, request), failure)
    checkEmpty(target.root)
    assert.equal(digest(readFileSync(database(target.root))), empty)
    assert.deepEqual(readFileSync(path), bytes)
  }
  writeFileSync(path, original)
  await restoreBackup(target, { file, passphrase })
  checkData(target.root, data)
})

test('cloud recovery · verify and restore accept only a backup name in the selected directory', async t => {
  const { source, target } = await fixture(t)
  const { file } = await createBackup(source, { passphrase, migrate: false })
  const outside = join(source.backupDir, file)
  // A valid file also exists inside, so silently stripping the directory would succeed.
  copyFileSync(outside, join(target.backupDir, file))
  await verifyBackup(target, { file, passphrase })
  for (const name of ['../exports/' + file, '..\\exports\\' + file, outside]) {
    await assert.rejects(verifyBackup(target, { file: name, passphrase }), /INVALID_NAME/)
    await assert.rejects(restoreBackup(target, { file: name, passphrase }), /INVALID_NAME/)
    checkEmpty(target.root)
  }
})

test('cloud migration · old server rejects writes until the operator cancels a failed move', async t => {
  const { source, target, data } = await fixture(t)
  assert.equal(isPaused(source.root), false)
  const { file } = await createBackup(source, { passphrase, migrate: true })
  assert.equal(isPaused(source.root), true)
  copyFileSync(join(source.backupDir, file), join(target.backupDir, file))
  await assert.rejects(restoreBackup(target, { file, passphrase: passphrase + ' wrong' }), /WRONG_PASSPHRASE/)
  checkEmpty(target.root)
  assert.equal(isPaused(source.root), true)

  // Reopen the service after migration to check the durable gate, without a listener.
  const db = new SqliteStore(database(source.root))
  const service = guardCloud(source.root, createCloud(db))
  try {
    const input = { username: '恢复写入', deviceId: randomUUID(), password: randomUUID() }
    await assert.rejects(service.cloud.call('auth.register', input), /CLOUD_UNAVAILABLE/)
    assert.equal(findAccount(db, { username: input.username }), undefined)
    await resumeServer(source)
    assert.equal(isPaused(source.root), false)
    await service.cloud.call('auth.register', input)
    assert.ok(findAccount(db, { username: input.username }))
  } finally { service.close(); db.close() }
  checkData(source.root, data)
})

test('cloud migration · source block damage aborts the move without pausing writes or publishing a backup', async t => {
  const { source } = await fixture(t)
  const dir = objects(source.root)
  const path = join(dir, readdirSync(dir)[0])
  const bytes = readFileSync(path)
  bytes[0] ^= 1
  writeFileSync(path, bytes)
  await assert.rejects(createBackup(source, { passphrase, migrate: true }), /OBJECT_INTEGRITY/)
  assert.equal(isPaused(source.root), false)
  if (existsSync(source.backupDir)) assert.deepEqual(readdirSync(source.backupDir).filter(f => f.endsWith('.maxfo')), [])
})

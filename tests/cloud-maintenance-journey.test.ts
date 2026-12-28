import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client, type PoolConfig } from 'pg'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, createCloudClient, createPostgresCloud, listenCloud, type CloudClient } from '../src/cloud/index.ts'
import type { ChatMessage, ChatRequest, ConversationView } from '../src/cloud/chat/index.ts'
import type { ControlStatus } from '../src/cloud/control/index.ts'
import { createBackup, restoreBackup } from '../src/cloud/maintenance/index.ts'
import { guardCloud, readAdminIds } from '../src/cloud/server/maintenance.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function device(network: CloudClient) {
  const masterKey = randomBytes(32)
  const client = new SyncClient({
    call: network.call, masterKey, deviceId: randomUUID(), openStore: () => new SqliteStore(),
  })
  return { client, rooms: async () => new Rooms(client, await client.refresh(), masterKey) }
}

type Device = ReturnType<typeof device>
type Server = { root: string, postgres?: PoolConfig }

async function serve<T>({ root, postgres }: Server,
  visit: (owner: Device, peer: Device, network: CloudClient) => Promise<T>) {
  const options = {
    auth: { adminAccountIds: readAdminIds(root, undefined) },
    files: { objectRoot: join(root, 'objects') },
  }
  const pg = postgres && await createPostgresCloud(postgres, { ...options, workers: 2 })
  const sqlite = pg ? undefined : new SqliteStore(join(root, 'cloud.sqlite'))
  const guarded = guardCloud(root, pg ?? createCloud(sqlite!, options))
  try {
    const server = await listenCloud(guarded.cloud, { port: 0 })
    const network = createCloudClient(server.url)
    const owner = device(network), peer = device(network)
    try { return await visit(owner, peer, network) }
    finally {
      owner.client.expire()
      peer.client.expire()
      await server.close()
    }
  } finally {
    guarded.close()
    sqlite?.close()
    await pg?.close()
  }
}

async function register({ client }: Device, username: string) {
  const password = randomUUID()
  const { accountId, deviceId, token, recoveryKey } = await client.register(username, password)
  assert.ok(recoveryKey)
  return { username, password, accountId, deviceId, token, recoveryKey }
}

async function seed(owner: Device, peer: Device) {
  const a = await register(owner, '项目负责人')
  const b = await register(peer, '校对员')
  const invite = await owner.client.call<ChatRequest>('chat.request', { username: b.username })
  await peer.client.call('chat.respond', { requestId: invite.id, accept: true })
  const { id: conversationId, revision } = await owner.client.call<ConversationView>('chat.create', {
    kind: 'project', title: '迁移验收', memberIds: [b.accountId],
  })
  const lease = await owner.client.call<ControlStatus>('control.acquire', {
    projectId: conversationId, expectedFence: 0, requestId: randomUUID(), confirmed: true,
  })
  const grant = { projectId: conversationId, objectId: conversationId, grantId: randomUUID(), purpose: 'control' }
  await owner.client.call('control.grant', {
    ...grant, requestId: randomUUID(), rights: ['pause'], expectedRevision: lease.revision,
    accountId: b.accountId, deviceId: b.deviceId, targetIdentityVersion: peer.client.session.identityVersion,
    audienceRevision: revision, expiresAt: Date.now() + 3_600_000,
  })
  const sender = await owner.rooms()
  const bytes = randomBytes(192 * 1024 + 37) // Two encrypted blocks, including a short tail.
  const first = await sender.send({
    conversationId, requestId: randomUUID(), text: '请核对附件',
    attachment: { name: '样本.bin', base64: bytes.toString('base64') },
  }, false)
  assert.equal(first.status, 'sent')
  assert.equal(first.seq, 1)
  assert.ok(first.attachmentIds?.[0])
  const receipt = { conversationId, clientId: first.clientId }
  const { ciphertext } = await owner.client.call<ChatMessage>('chat.receipt', receipt)
  assert.ok(ciphertext && !ciphertext.includes(first.text))
  const reader = await peer.rooms()
  await reader.focus(conversationId)
  await peer.client.markRead(conversationId, 1)
  const formal = Buffer.from('年报定稿\n已完成校对')
  const item = await sender.backup({
    conversationId, taskId: 'annual', deliveryId: randomUUID(), version: 'v1', filename: '年报.md', bytes: formal,
  })
  await assert.rejects(peer.client.call('files.inspect', { id: item.id }), /FILES_FORBIDDEN/)
  await owner.client.logout()
  return { a, b, conversationId, lease, grant, bytes, formal, item, receipt, ciphertext,
    messageId: first.id, attachmentId: first.attachmentIds[0] }
}

async function login(device: Device, account: Awaited<ReturnType<typeof register>>) {
  const session = await device.client.login(account.username, account.password)
  assert.equal(session.accountId, account.accountId)
  assert.notEqual(session.deviceId, account.deviceId)
  assert.equal(session.locked, true)
  await device.client.unlockHistory(account.recoveryKey)
  return device.rooms()
}

async function verify(server: Server, source: Awaited<ReturnType<typeof seed>>) {
  const { a, b, conversationId, lease, bytes, formal, item, receipt, ciphertext, messageId, attachmentId } = source
  await serve(server, async (owner, peer, network) => {
    // The original peer device retains its specific right. A logged-out session stays closed.
    assert.equal((await network.authenticate(b.token)).deviceId, b.deviceId)
    await assert.rejects(network.authenticate(a.token), /AUTH_SESSION_INVALID/)
    const pause = { ...source.grant, action: 'pause' }
    const check = await network.call('control.checkGrant', pause, b.token) as { allowed: boolean }
    assert.equal(check.allowed, true)
    await assert.rejects(network.call('control.checkGrant', { ...pause, action: 'write' }, b.token),
      /CONTROL_GRANT_REVOKED/)

    // Neither of these devices has cached messages, file chunks or account keys.
    const sender = await login(owner, a)
    const reader = await login(peer, b)
    assert.equal((await owner.client.call<{ admin: boolean }>('auth.me')).admin, true)
    assert.equal((await peer.client.call<{ admin: boolean }>('auth.me')).admin, false)
    await assert.rejects(peer.client.call('control.checkGrant', pause), /CONTROL_GRANT_REVOKED/)
    const old = await owner.client.call<ChatMessage>('chat.receipt', receipt)
    assert.equal(old.id, messageId)
    assert.ok(old.ciphertext === ciphertext)
    assert.equal(reader.room(conversationId).readSeq, 1)
    const project = { projectId: conversationId }
    const status = await owner.client.call<ControlStatus>('control.status', project)
    assert.equal(status.fence, lease.fence)
    assert.ok('deviceId' in status && status.deviceId === a.deviceId)
    await assert.rejects(peer.client.call('control.acquire', {
      ...project, expectedFence: lease.fence, requestId: randomUUID(), confirmed: true,
    }), /CONTROL_FORBIDDEN/)
    await reader.focus(conversationId)
    const history = peer.client.messages(conversationId)
    assert.deepEqual(history.map(m => [m.seq, m.id, m.text]), [[1, messageId, '请核对附件']])
    const received = await reader.download({ conversationId, messageId, id: attachmentId })
    assert.equal(received.name, '样本.bin')
    assert.ok(bytes.equals(Buffer.from(received.base64, 'base64')))
    assert.deepEqual(await sender.backups(), [item])
    assert.deepEqual(await sender.downloadBackup(item.id), { name: '年报.md', base64: formal.toString('base64') })
    assert.deepEqual(await reader.backups(), [])
    await assert.rejects(peer.client.call('files.get', { id: item.id, index: 0 }), /FILES_FORBIDDEN/)
    const reply = await peer.client.send(conversationId, '已核对', { replyTo: messageId })
    assert.equal(reply.status, 'sent')
    assert.equal(reply.seq, 2)
    assert.notEqual(reply.id, messageId)
    const messages = await owner.client.sync(conversationId)
    assert.deepEqual(messages.map(m => [m.seq, m.id, m.text, m.replyTo]), [
      [1, messageId, '请核对附件', undefined], [2, reply.id, '已核对', messageId],
    ])
  })
}

async function exportFromSource(destination: string) {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-source-'))
  const source = { root: join(dir.path, 'data'), backupDir: join(dir.path, 'exports') }
  const records = await serve(source, seed)
  const passphrase = randomBytes(32).toString('hex')
  const config = { ...source, adminIds: [records.a.accountId] }
  const { file, accounts, files, blocks } = await createBackup(config, { passphrase, migrate: true })
  assert.deepEqual([accounts, files, blocks], [2, 2, 3])
  mkdirSync(destination)
  copyFileSync(join(source.backupDir, file), join(destination, file))
  return { records, file, passphrase }
}

async function migrate(postgres?: PoolConfig) {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-destination-'))
  const target = { root: join(dir.path, 'data'), backupDir: join(dir.path, 'imports'), postgres }
  // The entire source, including the original object directory, is gone before restore.
  const { records, file, passphrase } = await exportFromSource(target.backupDir)
  await restoreBackup(target, { passphrase, file })
  await verify(target, records)
}

test('SQLite migration preserves sessions, encrypted history, files, permissions and message numbering', () =>
  migrate())

// A stable address switches to a new service. Keep the client object, its
// device keys, the original auth session and the event listener throughout.
test('an unchanged cloud address reconnects a live device to the restored server', { timeout: 30000 }, async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-same-address-'))
  const backupDir = join(dir.path, 'transfer')
  const source = { root: join(dir.path, 'old'), backupDir }
  const target = { root: join(dir.path, 'new'), backupDir }
  const start = async (root: string, port: number) => {
    const db = new SqliteStore(join(root, 'cloud.sqlite'))
    const guarded = guardCloud(root, createCloud(db, { files: {objectRoot:join(root,'objects')} }))
    try {
      const server = await listenCloud(guarded.cloud, { port, heartbeatMs: 120 })
      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        await server.close()
        guarded.close()
        db.close()
      }
      return { server, stop, [Symbol.asyncDispose]: stop }
    } catch (error) { guarded.close(); db.close(); throw error }
  }
  await using original = await start(source.root, 0)
  const address = original.server.url
  const network = createCloudClient(address, { reconnectMaxMs: 100 })
  const owner = device(network)
  const account = await register(owner, '同地址迁机')
  const { id } = await owner.client.call<ConversationView>('chat.create', { kind:'project', title:'原地址保留' })
  const sender = await owner.rooms()
  const first = await sender.send({ conversationId:id, requestId:randomUUID(), text:'切换前' }, false)
  let changed = 0, expired = false
  const until = async (test: () => boolean) => {
    const limit = Date.now() + 8000
    while (!test() && Date.now() < limit) await delay(25)
    assert.ok(test())
  }
  const stopWatching = network.watch(account.token, () => { changed++ }, () => { expired = true })
  try {
    await until(() => changed === 1)
    const passphrase = randomUUID()
    const { file } = await createBackup(source, { passphrase, migrate:true })
    await until(() => original.server.stats().connections === 0)
    await assert.rejects(network.authenticate(account.token), /CLOUD_UNAVAILABLE/)
    await restoreBackup(target, { passphrase, file })
    await original.stop()
    const previous = changed
    await using restored = await start(target.root, Number(new URL(address).port))
    assert.equal(restored.server.url, address)
    await until(() => changed > previous)
    const me = await network.authenticate(account.token)
    assert.equal(me.deviceId, account.deviceId)
    assert.equal(me.trusted, true)
    const ready = changed
    const second = await owner.client.send(id, '切换后', { replyTo:first.id })
    assert.equal(second.seq, 2)
    await until(() => changed > ready)
    assert.deepEqual((await owner.client.sync(id)).map(m => m.text), ['切换前','切换后'])
    assert.equal(expired, false)
  } finally {
    stopWatching()
    owner.client.expire()
  }
})

const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL migration from SQLite restores a working server in an independent schema', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  if (!database || !URL.canParse(database)) throw new Error('An isolated PostgreSQL test URL is required')
  const url = new URL(database)
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.searchParams.has('host') && !url.searchParams.has('options'))
  const schema = 'journey_' + randomBytes(12).toString('hex')
  const postgres = { connectionString: database, options: '-c search_path=' + schema }
  const sql = new Client(postgres)
  await sql.connect()
  try {
    await sql.query('CREATE SCHEMA ' + schema)
    try {
      await migrate(postgres)
      const { rows } = await sql.query('SELECT count(*) = count(DISTINCT ordinal) AS unique_ids FROM maxfo_cloud_v1')
      assert.equal(rows[0].unique_ids, true)
    } finally { await sql.query('DROP SCHEMA ' + schema + ' CASCADE') }
  } finally { await sql.end() }
})

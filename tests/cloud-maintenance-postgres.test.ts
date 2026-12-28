import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client, type PoolConfig } from 'pg'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, createCloudClient, createPostgresCloud, listenCloud, type CloudClient } from '../src/cloud/index.ts'
import type { ChatMessage, ConversationView } from '../src/cloud/chat/index.ts'
import { createBackup, restoreBackup, type Config } from '../src/cloud/maintenance/index.ts'
import { guardCloud, readAdminIds } from '../src/cloud/server/maintenance.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function inSchema<T>(connectionString: string, run: (postgres: PoolConfig) => Promise<T>) {
  const schema = 'migration_' + randomBytes(12).toString('hex')
  const sql = new Client({ connectionString })
  await sql.connect()
  try {
    await sql.query('CREATE SCHEMA ' + schema)
    try { return await run({ connectionString, options: '-c search_path=' + schema }) }
    finally { await sql.query('DROP SCHEMA ' + schema + ' CASCADE') }
  } finally { await sql.end() }
}

async function serve<T>({ root, postgres }: Config,
  visit: (client: SyncClient, network: CloudClient, rooms: () => Promise<Rooms>) => Promise<T>) {
  await using cleanup = new AsyncDisposableStack()
  const options = {
    auth: { adminAccountIds: readAdminIds(root, undefined) },
    files: { objectRoot: join(root, 'objects') },
  }
  const pg = postgres && await createPostgresCloud(postgres, { ...options, workers: 2 })
  const sqlite = pg ? undefined : new SqliteStore(join(root, 'cloud.sqlite'))
  if (pg) cleanup.defer(() => pg.close())
  if (sqlite) cleanup.defer(() => sqlite.close())
  const guarded = guardCloud(root, pg || createCloud(sqlite!, options))
  cleanup.defer(() => guarded.close())
  const server = await listenCloud(guarded.cloud, { port: 0 })
  cleanup.defer(() => server.close())
  const network = createCloudClient(server.url)
  const masterKey = randomBytes(32)
  const client = new SyncClient({
    call: network.call, deviceId: randomUUID(), masterKey, openStore: () => new SqliteStore(),
  })
  cleanup.defer(() => client.expire())
  return await visit(client, network, async () => new Rooms(client, await client.refresh(), masterKey))
}

async function exportProject(postgres: PoolConfig, backupDir: string) {
  using source = mkdtempDisposableSync(join(tmpdir(), 'cloud-pg-source-'))
  const config = { root: source.path, postgres, backupDir }
  return await serve(config, async (client, network, rooms) => {
    const password = randomUUID()
    const { username, accountId, deviceId, token, recoveryKey } = await client.register('迁移负责人', password)
    assert.ok(recoveryKey)
    const { id: conversationId } = await client.call<ConversationView>('chat.create', {
      kind: 'project', title: '跨库恢复',
    })
    const attachment = { name: '复核.bin', base64: randomBytes(4097).toString('base64') }
    const first = await (await rooms()).send({ conversationId, requestId: randomUUID(), text: '待复核', attachment }, false)
    assert.equal(first.status, 'sent')
    assert.ok(first.attachmentIds?.[0])
    const passphrase = randomUUID()
    const details = await createBackup({ ...config, adminIds: [accountId] }, { passphrase, migrate: true })
    assert.equal(details.database, 'postgres')
    assert.deepEqual([details.accounts, details.files, details.blocks], [1, 1, 1])
    assert.equal(existsSync(join(source.path, 'cloud.sqlite')), false)
    await assert.rejects(network.authenticate(token), /CLOUD_UNAVAILABLE/)
    return { details, passphrase, username, password, accountId, deviceId, token, recoveryKey,
      conversationId, messageId: first.id, id: first.attachmentIds[0], attachment }
  })
}

async function checkRestore(config: Config, source: Awaited<ReturnType<typeof exportProject>>) {
  const { details, passphrase, username, password, accountId, deviceId, token, recoveryKey,
    conversationId, messageId, id, attachment } = source
  const restored = await restoreBackup(config, { file: details.file, passphrase, expectedSha256: details.sha256 })
  assert.deepEqual(restored, details)
  assert.equal(existsSync(join(config.root, 'cloud.sqlite')), !config.postgres)
  const reply = await serve(config, async (client, network, rooms) => {
    assert.equal((await network.authenticate(token)).deviceId, deviceId)
    const session = await client.login(username, password)
    assert.equal(session.accountId, accountId)
    assert.notEqual(session.deviceId, deviceId)
    await client.unlockHistory(recoveryKey)
    assert.equal((await client.call<{ admin: boolean }>('auth.me')).admin, true)
    const reader = await rooms()
    assert.equal(reader.room(conversationId).title, '跨库恢复')
    await reader.focus(conversationId)
    assert.deepEqual(client.messages(conversationId).map(m => [m.seq, m.id, m.text]), [[1, messageId, '待复核']])
    assert.deepEqual(await reader.download({ conversationId, messageId, id }), attachment)
    const next = await client.send(conversationId, '已复核', { replyTo: messageId })
    assert.equal(next.status, 'sent')
    assert.equal(next.seq, 2)
    return next
  })
  // A fresh service must see the committed reply through the pre-migration session.
  await serve(config, async (_, network) => {
    const saved = await network.call('chat.receipt', { conversationId, clientId: reply.clientId }, token) as ChatMessage
    assert.deepEqual([saved.id, saved.seq, saved.replyTo], [reply.id, 2, messageId])
  })
}

const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL migration restores one archive into a fresh PostgreSQL schema and SQLite', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  if (!database || !URL.canParse(database)) throw new Error('An isolated PostgreSQL test URL is required')
  const url = new URL(database)
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.searchParams.has('host') && !url.searchParams.has('options'))
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-pg-restore-'))
  const backupDir = join(dir.path, 'exports')
  const source = await inSchema(database, postgres => exportProject(postgres, backupDir))
  // Neither the source schema nor its object directory survives the export.
  await inSchema(database, postgres => checkRestore({ root: join(dir.path, 'pg'), postgres, backupDir }, source))
  await checkRestore({ root: join(dir.path, 'sqlite'), backupDir }, source)
})

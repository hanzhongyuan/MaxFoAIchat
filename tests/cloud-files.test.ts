import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  mkdtempSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { handleAuth, type Session } from '../src/cloud/auth/index.ts'
import { createCloud, createCloudClient, listenCloud } from '../src/cloud/index.ts'
import { handleChat, type ChatMessage, type ChatRequest, type ConversationView } from '../src/cloud/chat/index.ts'
import { handleFiles, type FileOptions } from '../src/cloud/files/index.ts'
import { FileTransfers } from '../src/app/transfers/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'

const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const owner: Session = {accountId: 'owner', username: 'owner', deviceId: 'desktop', trusted: true}
type Call = (action: string, input: Record<string, unknown>) => Promise<unknown>
function temp(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'maxfo-test-file-'))
  t.after(() => rmSync(path, {recursive: true, force: true}))
  return path
}
function db(t: TestContext, path?: string) {
  const store = new SqliteStore(path)
  t.after(() => store.close())
  return store
}
function fixture(t: TestContext, options: FileOptions = {}) {
  const server = db(t)
  const connect = (user = owner): Call => async (action, input) => handleFiles(server, action, input, user, options)
  const client = (session = owner, call = connect(session), local = db(t)) =>
    new FileTransfers(local, {accountId: session.accountId, call, chunkSize: 1024})
  const backup = (app: FileTransfers, name: string, bytes: Buffer) =>
    app.stageBackup({name, bytes, deliveryId: randomUUID(), version: 'v1', selected: true, sha256: digest(bytes)})
  return {server, connect, client, backup}
}
async function group(t: TestContext) {
  const f = fixture(t)
  const {server} = f
  const register = async (username: string) =>
    await handleAuth(server, 'auth.register', {username, password: randomUUID(), deviceId: randomUUID()}) as Session
  const a = await register('alice')
  const b = await register('betty')
  const req = handleChat(server, 'chat.request', {username: b.username}, a) as ChatRequest
  handleChat(server, 'chat.respond', {requestId: req.id, accept: true}, b)
  const create = () => handleChat(server, 'chat.create', {
    kind: 'group', title: '资料', memberIds: [b.accountId],
  }, a) as ConversationView
  const send = (room: ConversationView, id: string) => handleChat(server, 'chat.send', {
    revision: room.revision, conversationId: room.id, attachmentIds: [id], clientId: randomUUID(),
    ciphertext: randomBytes(48).toString('base64url'),
  }, a) as ChatMessage
  return {...f, a, b, create, send}
}

test('P14 · freeze the selected version, resume only missing blocks after restart and lost completion ACK', async t => {
  const {a, b, create, client, send, connect, server} = await group(t)
  let store: SqliteStore
  t.after(() => store?.close())
  const dir = temp(t)
  const input = join(dir, '报价表.xlsx')
  const snapshot = Buffer.from('SAFE '.repeat(800))
  const changed = Buffer.from('COST '.repeat(800))
  writeFileSync(input, snapshot)
  const before = statSync(input)
  const room = create()
  const local = join(dir, 'account.sqlite')
  store = new SqliteStore(local)
  const puts: number[] = []
  let drop = true
  let lostReceipt = true
  const requests: string[] = []
  const call: Call = async (action, data) => {
    requests.push(JSON.stringify(data))
    if (action === 'files.put') puts.push(Number(data.index))
    const response = await connect(a)(action, data)
    if (drop && action === 'files.put') { drop = false; throw new Error('OFFLINE') }
    if (lostReceipt && action === 'files.complete') { lostReceipt = false; throw new Error('OFFLINE') }
    return response
  }
  let app = client(a, call, store)
  const d = app.stageAttachmentPath(input, {conversationId: room.id, revision: room.revision})
  await assert.rejects(app.upload(d.id, {confirmed: false}), /CONFIRM_REQUIRED/)
  assert.equal(requests.length, 0)
  await assert.rejects(app.upload(d.id, {confirmed: true}), /OFFLINE/)
  assert.equal(app.status(d.id), 'retry')
  assert.throws(() => send(room, d.id), /BINDING_DENIED/)
  store.close()
  writeFileSync(input, changed)
  utimesSync(input, before.atime, before.mtime)
  store = new SqliteStore(local)
  app = client(a, call, store)
  assert.deepEqual(app.preview(d.id), snapshot)
  await assert.rejects(app.upload(d.id, {confirmed: true}), /OFFLINE/)
  const published = await app.upload(d.id, {confirmed: true})
  assert.deepEqual(published, d)
  assert.deepEqual(puts, [0, 1, 2, 3])
  assert.equal(app.status(d.id), 'verified')
  const serialized = requests.join('') + JSON.stringify(server.list('cloud.files.objects'))
  for (const forbidden of [d.key, d.name, input, d.sha256, 'SAFE ', 'COST ']) {
    assert.equal(serialized.includes(forbidden), false)
  }
  const m = send(room, d.id)
  assert.deepEqual(await client(b).download(d, {messageId: m.id}), snapshot)
  await assert.rejects(connect(a)('files.put', {id: d.id, index: 0}), /IMMUTABLE/)
})

test('P14 · missing local snapshot never falls back to the replaced original', async t => {
  const {a, create, client, connect} = await group(t)
  const local = db(t)
  const input = join(temp(t), '报价表')
  writeFileSync(input, Buffer.alloc(4000, 1))
  let transferred = 0
  const app = client(a, async (action, data) => {
    const result = await connect(a)(action, data)
    if (action === 'files.put' && ++transferred === 1) throw new Error('OFFLINE')
    return result
  }, local)
  const d = app.stageAttachmentPath(input, {conversationId: create().id})
  await assert.rejects(app.upload(d.id, {confirmed: true}), /OFFLINE/)
  writeFileSync(input, Buffer.alloc(4000, 9))
  for (const [key] of local.entries('app.transfers.frozen')) local.delete('app.transfers.frozen', key)
  await assert.rejects(app.upload(d.id, {confirmed: true}), /SOURCE_MISSING/)
  assert.equal(transferred, 1)
})

test('P11/P18 · same bytes, independent attachment audiences and owner-only backup', async t => {
  const {a, b, create, client, connect, server, send, backup} = await group(t)
  const first = create(), other = create()
  const sender = client(a), reader = client(b)
  const bytes = randomBytes(3000)
  const publish = async (room: ConversationView) => {
    const d = sender.stageAttachment({conversationId: room.id, name: '英文稿', bytes})
    await sender.upload(d.id, {confirmed: true})
    return d
  }
  const one = await publish(first), two = await publish(other)
  const copy = backup(sender, '英文稿', bytes)
  await sender.upload(copy.id, {confirmed: true})
  assert.notEqual(one.manifestHash, two.manifestHash)
  assert.notEqual(copy.key, one.key)
  assert.throws(() => send(first, two.id), /BINDING_DENIED/)
  assert.throws(() => send(first, copy.id), /BINDING_DENIED/)
  await assert.rejects(reader.download(one, {messageId: 'pending'}), /FORBIDDEN/)
  const msg = send(first, one.id), msg2 = send(other, two.id)
  await assert.rejects(reader.download(two, {messageId: msg.id}), /FORBIDDEN/)
  assert.deepEqual(await reader.download(one, {messageId: msg.id}), bytes)
  await assert.rejects(connect(b)('files.inspect', {id: copy.id}), /FORBIDDEN/)
  await assert.rejects(connect({...a, trusted: false})('files.inspect', {id: copy.id}), /FORBIDDEN/)
  const removed = handleChat(server, 'chat.remove', {
    conversationId: first.id, revision: first.revision, accountId: b.accountId,
  }, a) as ConversationView
  await assert.rejects(reader.download(one, {messageId: msg.id}), /FORBIDDEN/)
  handleChat(server, 'chat.invite', {
    conversationId: first.id, revision: removed.revision, accountId: b.accountId,
  }, a)
  await assert.rejects(reader.download(one, {messageId: msg.id}), /FORBIDDEN/)
  assert.deepEqual(await reader.download(two, {messageId: msg2.id}), bytes)
  await sender.revoke(two.id)
  await assert.rejects(reader.download(two, {messageId: msg2.id}), /FORBIDDEN/)
  assert.deepEqual(await client({...a, deviceId: 'new'}).download(copy), bytes)
})

test('P18 · explicit backup approval, version-bound bytes, tamper checks and resumable download', async t => {
  const {client, connect, backup} = fixture(t)
  const sender = client()
  const bytes = randomBytes(2400)
  const spec = {deliveryId: 'report', name: '报告', version: '1', bytes, sha256: digest(bytes)}
  assert.throws(() => sender.stageBackup({...spec, selected: false}), /NOT_APPROVED/)
  assert.throws(() => sender.stageBackup({...spec, selected: true, sha256: 'x'}), /NOT_APPROVED/)
  const d = backup(sender, spec.name, bytes)
  await sender.upload(d.id, {confirmed: true})
  const indices: number[] = []
  const app = client(owner, async (action, input) => {
    if (action === 'files.get') {
      indices.push(Number(input.index))
      if (indices.length === 2) throw new Error('OFFLINE')
    }
    return connect()(action, input)
  })
  await assert.rejects(app.download(d), /OFFLINE/)
  assert.deepEqual(await app.download(d), bytes)
  assert.deepEqual(indices, [0, 1, 1, 2])
  await assert.rejects(app.download({...d, version: '2'}), /INTEGRITY/)
  await assert.rejects(app.download({...d, deliveryId: 'another'}), /INTEGRITY/)
  await assert.rejects(app.download({...d, name: '同名'}), /INTEGRITY/)
  await assert.rejects(app.download({...d, key: randomBytes(32).toString('base64')}), /INTEGRITY/)
  await assert.rejects(connect()('files.get', {id: d.id, index: 15}), /INVALID/)
  await assert.rejects(connect()('files.inspect', {id: d.id, key: d.key}), /INVALID/)
  const empty = backup(sender, '空文档', Buffer.alloc(0))
  await sender.upload(empty.id, {confirmed: true})
  assert.deepEqual(await app.download(empty), Buffer.alloc(0))
})

test('P11/P37 · revoke during read and change audience mid-upload, no stale object publication', async t => {
  const {a, b, server, create, client, send, connect} = await group(t)
  const first = create(), second = create()
  const sender = client(a)
  const bytes = randomBytes(2300)
  const file = sender.stageAttachment({conversationId: first.id, name: '私有记录', bytes})
  await sender.upload(file.id, {confirmed: true})
  const message = send(first, file.id)
  const reads: number[] = []
  const receiver = client(b, async (action, input) => {
    const result = await connect(b)(action, input)
    if (action === 'files.get') {
      reads.push(Number(input.index))
      await sender.revoke(file.id)
    }
    return result
  })
  await assert.rejects(receiver.download(file, {messageId: message.id}), /FORBIDDEN/)
  assert.deepEqual(reads, [0])
  await assert.rejects(connect(b)('files.get', {id: file.id, index: 1, messageId: message.id}), /FORBIDDEN/)
  const uploads: number[] = []
  const changed = client(a, async (action, input) => {
    const result = await connect(a)(action, input)
    if (action === 'files.put') {
      uploads.push(Number(input.index))
      handleChat(server, 'chat.remove', {
        conversationId: second.id, revision: second.revision, accountId: b.accountId,
      }, a)
    }
    return result
  })
  const staged = changed.stageAttachment({conversationId: second.id, revision: second.revision,
    name: '译稿', bytes})
  await assert.rejects(changed.upload(staged.id, {confirmed: true}), /AUDIENCE_STALE/)
  await assert.rejects(changed.upload(staged.id, {confirmed: true}), /AUDIENCE_STALE/)
  assert.deepEqual(uploads, [0])
  assert.equal(changed.status(staged.id), 'retry')
})

test('P05/P17 · backup tied to original identity, revocation at time zero and bad version replay', async t => {
  const {server, client, backup, connect} = fixture(t)
  const user = {...owner, identityVersion: 1}
  const app = client(user, async (action, input) => handleFiles(server, action, input, user, {}, () => 0))
  const d = backup(app, 'report', Buffer.from('v1'))
  await app.upload(d.id, {confirmed: true})
  const row = await connect(user)('files.inspect', {id: d.id}) as {chunkSize: number, size: number}
  await assert.rejects(connect(user)('files.begin', {
    id: d.id, kind: d.kind, chunkSize: row.chunkSize, size: row.size, hashes: ['0'.repeat(64)],
  }), /VERSION_CONFLICT/)
  const rebuilt = {...user, identityVersion: 2}
  await assert.rejects(client(rebuilt).download(d), /FORBIDDEN/)
  await assert.rejects(connect(rebuilt)('files.revoke', {id: d.id}), /FORBIDDEN/)
  await app.revoke(d.id)
  await assert.rejects(client(user).download(d), /FORBIDDEN/)
})

test('P18/P26 · disk ciphertext survives a replay, corruption prevents a fresh download', async t => {
  const objectRoot = join(temp(t), 'objects')
  const {client, connect, backup} = fixture(t, {objectRoot})
  let put: Record<string, unknown> | undefined
  const sender = client(owner, async (action, data) => {
    const response = await connect()(action, data)
    if (action === 'files.put') {
      put = data
      assert.deepEqual(await connect()(action, data), response)
    }
    return response
  })
  const bytes = Buffer.from('only the account owner may read this')
  const d = backup(sender, 'backup', bytes)
  await sender.upload(d.id, {confirmed: true})
  assert.ok(put)
  const names = readdirSync(objectRoot)
  assert.equal(names.length, 1)
  const [name] = names
  const path = join(objectRoot, name)
  const block = readFileSync(path)
  assert.equal(block.includes(bytes), false)
  assert.deepEqual(await client().download(d), bytes)
  block[0] ^= 1
  writeFileSync(path, block)
  await assert.rejects(client().download(d), /INTEGRITY/)
  await assert.rejects(connect()('files.status', {id: d.id}), /INTEGRITY/)
})

test('P17/P18 · restore rejects alias conflicts and late changes, skips only witnessed writes', async t => {
  const {client, connect, backup} = fixture(t)
  const sender = client()
  const items = ['A.xlsx', 'a.xlsx', '说明.pdf', 'NUL.txt'].map(name =>
    ({descriptor: backup(sender, name, Buffer.from(name))}))
  for (const item of items) await sender.upload(item.descriptor.id, {confirmed: true})
  const dir = temp(t)
  const app = client()
  const result = await app.restoreMany(dir, items)
  assert.deepEqual(result.map(r => r.status), ['conflict', 'conflict', 'restored', 'conflict'])
  assert.deepEqual(readdirSync(dir), ['说明.pdf'])
  writeFileSync(join(dir, '改名.xlsx'), 'another writer')
  const retry = await app.restoreMany(dir, [
    {...items[0], relativePath: '改名.xlsx'}, {...items[1], relativePath: '另存.xlsx'}, items[2],
  ])
  assert.deepEqual(retry.map(r => r.status), ['conflict', 'restored', 'already-restored'])
  assert.equal(retry[1].reviewLinks, true)
  assert.equal(readFileSync(join(dir, '改名.xlsx'), 'utf8'), 'another writer')
  writeFileSync(join(dir, '说明.pdf'), 'updated by owner')
  assert.equal((await app.restoreMany(dir, [items[2]]))[0].status, 'conflict')
  const identical = join(dir, '他人恢复.pdf')
  writeFileSync(identical, '说明.pdf')
  assert.equal((await app.restoreMany(dir, [{...items[2], relativePath:'他人恢复.pdf'}]))[0].status, 'conflict')
  assert.equal(readFileSync(identical, 'utf8'), '说明.pdf')
  assert.equal((await app.restoreMany(dir, [{...items[1], relativePath: '../outside'}]))[0].status, 'conflict')
  const clashing = await app.restoreMany(dir, [
    {...items[0], relativePath: 'a'}, {...items[1], relativePath: 'A/file.txt'},
  ])
  assert.deepEqual(clashing.map(r => r.status), ['conflict', 'conflict'])
  let swapped = false
  const folder = join(dir, 'external')
  mkdirSync(folder)
  const replaced = client(owner, async (action, input) => {
    if (!swapped) {
      swapped = true
      rmdirSync(folder)
      mkdirSync(join(dir, 'other'))
      mkdirSync(folder)
    }
    return connect()(action, input)
  })
  assert.equal((await replaced.restoreMany(folder, [items[2]]))[0].reason, 'FILES_DIRECTORY_CHANGED')
  assert.deepEqual(readdirSync(folder), [])
})

for(const mode of ['embedded', 'HTTP']) test('P14/P18/P27 · two accounts and three devices over ' + mode, async t => {
  const { Rooms } = await import('../src/host/rooms.ts')
  const server = db(t)
  const clients: SyncClient[] = []
  t.after(() => clients.forEach(c => c.expire()))
  const base = temp(t)
  const cloud = createCloud(server, {files: {objectRoot: join(base,'objects')}})
  const service = mode === 'HTTP' ? await listenCloud(cloud, {port: 0}) : undefined
  if (service) t.after(() => service.close())
  const traffic: string[] = []
  let dropSend = false
  const device = () => {
    const key = randomBytes(32)
    const deviceId = 'd' + clients.length
    const transport = service ? createCloudClient(service.url) : cloud
    const client = new SyncClient({
      deviceId, masterKey: key,
      openStore: accountId => SqliteStore.forAccount(join(base, deviceId), accountId),
      call: async (action, input, token) => {
        traffic.push(action)
        const result = await transport.call(action, input, token)
        if (dropSend && action === 'chat.send') {dropSend = false; throw new Error('DISCONNECTED')}
        return result
      },
    })
    clients.push(client)
    return {client, rooms: async () => new Rooms(client, await client.refresh(), key)}
  }
  const a = device(), b = device(), replacement = device()
  const password = randomUUID()
  const identity = await a.client.register('Alice', password)
  const guest = await b.client.register('Bob', randomUUID())
  const request = await a.client.call<ChatRequest>('chat.request', {username: guest.username})
  await b.client.call('chat.respond', {requestId: request.id, accept: true})
  const room = await a.client.call<ConversationView>('chat.create', {
    kind: 'project', title: '协作年报', memberIds: [guest.accountId],
  })
  const conversationId = room.id
  const offline = await a.rooms()
  const reader = await b.rooms()
  const body = randomBytes(5000)
  const attachment = {name: '附件.xlsx', base64: body.toString('base64')}
  const requestId = randomUUID()
  traffic.length = 0
  const queued = await offline.send({requestId, conversationId, text: '请核对', attachment}, true)
  const discarded = await offline.send({requestId: randomUUID(), conversationId, text: '不要发', attachment}, true)
  const plain = await offline.send({requestId: randomUUID(), conversationId, text: '普通消息'}, true)
  assert.equal(offline.discard(discarded.clientId), true)
  assert.equal(offline.files.status(discarded.attachmentIds![0]), undefined)
  assert.equal(queued.status, 'queued')
  assert.equal(traffic.length, 0)
  const descriptor = (queued.data as {attachment: {key: string}}).attachment
  assert.equal(JSON.stringify(a.client.store.list('app.transfers.stage')).includes(descriptor.key), false)
  assert.equal(JSON.stringify(offline.projectMessage(queued)).includes(descriptor.key), false)
  await a.client.logout()
  await a.client.login(identity.username, password)
  const sender = await a.rooms()
  assert.equal(a.client.outbox().length, 2)
  assert.equal(traffic.some(a => a.startsWith('files.')), false)
  dropSend = true
  const [selected, duplicate] = await Promise.all([sender.sendQueued(requestId), sender.sendQueued(requestId)])
  assert.deepEqual(selected, duplicate)
  assert.equal(selected.status, 'unknown')
  assert.throws(() => sender.discard(requestId), /RECEIPT_PENDING/)
  const receipt = await sender.sendQueued(requestId)
  assert.equal(receipt.status, 'sent')
  assert.equal(traffic.filter(a => a === 'files.put').length, 1)
  assert.equal(traffic.filter(a => a === 'chat.send').length, 1)
  assert.deepEqual(a.client.outbox().map(m => m.clientId), [plain.clientId])
  assert.equal((await sender.sendQueued(plain.clientId)).status, 'sent')
  await reader.focus(conversationId)
  assert.deepEqual(await reader.download({conversationId, id: receipt.attachmentIds![0]}), attachment)
  const formal = {
    conversationId, taskId: 'annual', version: 'v1', filename: '年报/中英文年报.md',
    bytes: Buffer.from('销售额 42\nSales 42'), deliveryId: randomUUID(),
  }
  await assert.rejects(reader.backup(formal), /群主/)
  const item = await sender.backup(formal)
  assert.deepEqual(await sender.backup(formal), item)
  await assert.rejects(sender.backup({...formal, bytes: Buffer.from('different')}), /重新确认/)
  assert.deepEqual(await reader.backups(), [])
  await assert.rejects(reader.downloadBackup(item.id), /没有/)
  const signed = await replacement.client.login(identity.username, password)
  assert.equal(signed.locked, true)
  await assert.rejects(replacement.rooms(), /LOCKED/)
  await replacement.client.unlockHistory(identity.recoveryKey!)
  const restored = await replacement.rooms()
  assert.deepEqual(await restored.backups(), [item])
  assert.deepEqual(await restored.downloadBackup(item.id), {
    name: '中英文年报.md', base64: formal.bytes.toString('base64'),
  })
  assert.equal(traffic.filter(a => a === 'chat.archiveHistory').length, 1)
  await restored.focus(conversationId)
  assert.deepEqual(await restored.download({conversationId, id: receipt.attachmentIds![0]}), attachment)
})

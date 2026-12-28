import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempDisposableSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {FileTransfers, type TransferOptions} from '../src/app/transfers/index.ts'
import {handleAuth, type Session} from '../src/cloud/auth/index.ts'
import {handleChat, type ChatMessage, type ConversationView} from '../src/cloud/chat/index.ts'
import {handleFiles} from '../src/cloud/files/index.ts'
import {createCloudClient} from '../src/cloud/server/client.ts'
import {SqliteStore} from '../src/kernel/store/index.ts'

const owner: Session = {username: 'owner', accountId: 'owner', deviceId: 'desktop', trusted: true}
const lost = () => new Error('CLOUD_RESULT_UNKNOWN')
const confirmed = {confirmed: true}
const payload = randomBytes(2700)
const backup = (app: FileTransfers) => app.stageBackup({
  selected: true, bytes: payload, version: 'v1', name: '报表.csv', deliveryId: randomUUID(),
  sha256: createHash('sha256').update(payload).digest('hex'),
})
function store(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  return db
}
function client(local: SqliteStore, call: TransferOptions['call'], accountId = owner.accountId) {
  return new FileTransfers(local, {accountId, call, chunkSize: 1024})
}

test('附件写入后实际切断每个 HTTP 回执，读取分块证据即可继续，不重发写请求', async t => {
  const remote = store(t)
  const actor = await handleAuth(remote, 'auth.register', {
    username: 'owner', deviceId: randomUUID(), password: randomUUID(),
  }) as Session
  const room = handleChat(remote, 'chat.create', {kind: 'project', title: '资料'}, actor) as ConversationView
  const writes: string[] = []
  const probes: Array<number | undefined> = []
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = []
    for await (const data of req) parts.push(Buffer.from(data))
    const {action, input} = JSON.parse(Buffer.concat(parts).toString())
    const response = handleFiles(remote, action, input, actor)
    if (['files.begin', 'files.put', 'files.complete'].includes(action)) {
      writes.push(action === 'files.put' ? action + input.index : action)
      res.destroy()
      return
    }
    if (action === 'files.status') {
      probes.push(input.index)
      if (input.index !== undefined) {
        assert.deepEqual(Object.keys(response as object).sort(), ['hash', 'id', 'index', 'received'])
      }
    }
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({data: response}))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const network = createCloudClient('http://127.0.0.1:' + address.port)
  const app = client(store(t), network.call, actor.accountId)
  const file = app.stageAttachment({
    bytes: payload, conversationId: room.id, revision: room.revision, name: '附件.csv',
  })
  assert.deepEqual(await app.upload(file.id, confirmed), file)
  assert.deepEqual(writes, ['files.begin', 'files.put0', 'files.put1', 'files.put2', 'files.complete'])
  assert.deepEqual(probes, [undefined, 0, 1, 2, undefined])
  assert.equal(app.status(file.id), 'verified')
  const message = handleChat(remote, 'chat.send', {
    conversationId: room.id, clientId: randomUUID(), revision: room.revision, attachmentIds: [file.id],
    ciphertext: randomBytes(48).toString('base64url'),
  }, actor) as ChatMessage
  assert.deepEqual(await app.download(file, {messageId: message.id}), payload)
})

test('旧服务忽略分块索引并返回完整清单时，也只采信同一份备份的实收块', async t => {
  const remote = store(t)
  const writes: number[] = []
  const app = client(store(t), async (action, input) => {
    const result = handleFiles(remote, action, action === 'files.status' ? {id: input.id} : input, owner)
    if (action === 'files.put') { writes.push(Number(input.index)); throw lost() }
    return result
  })
  const file = backup(app)
  assert.deepEqual(await app.upload(file.id, confirmed), file)
  assert.deepEqual(writes, [0, 1, 2])
  assert.deepEqual(await app.download(file), payload)
})

test('迟到的完成回执已获服务端确认，最后一块回查不会再次提交', async t => {
  const remote = store(t)
  const actions: string[] = []
  const app = client(store(t), async (action, input) => {
    actions.push(action)
    const reply = handleFiles(remote, action, input, owner)
    if (action === 'files.put' && input.index === 2) {
      handleFiles(remote, 'files.complete', {id: input.id}, owner, {}, () => 0)
      throw lost()
    }
    return reply
  })
  const file = backup(app)
  await app.upload(file.id, confirmed)
  assert.equal(app.status(file.id), 'verified')
  assert.deepEqual(actions, ['files.begin', 'files.put', 'files.put', 'files.put', 'files.status'])
  assert.deepEqual(await app.download(file), payload)
})

test('中断时未到达服务器的块等待再次确认，重开设备后只补缺失块和未完成的提交', async t => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'resume-upload-'))
  const remote = store(t)
  const writes: number[] = []
  let completes = 0
  const call: TransferOptions['call'] = async (action, input) => {
    if (action === 'files.put') {
      writes.push(Number(input.index))
      if (writes.length === 2) throw lost()
    }
    if (action === 'files.complete' && ++completes === 1) throw lost()
    return handleFiles(remote, action, input, owner)
  }
  const path = join(tmp.path, 'upload.sqlite')
  let local = new SqliteStore(path)
  try {
    const first = client(local, call)
    const file = backup(first)
    await assert.rejects(first.upload(file.id, confirmed), /CLOUD_RESULT_UNKNOWN/)
    assert.equal(first.status(file.id), 'retry')
    assert.deepEqual(writes, [0, 1])
    local.close()
    local = new SqliteStore(path)
    const resumed = client(local, call)
    await assert.rejects(resumed.upload(file.id, {confirmed: false}), /CONFIRM_REQUIRED/)
    assert.deepEqual(writes, [0, 1])
    await assert.rejects(resumed.upload(file.id, confirmed), /CLOUD_RESULT_UNKNOWN/)
    assert.equal(completes, 1)
    assert.equal(resumed.status(file.id), 'retry')
    assert.deepEqual(await resumed.upload(file.id, confirmed), file)
    assert.equal(completes, 2)
    assert.deepEqual(writes, [0, 1, 1, 2])
    assert.deepEqual(await resumed.download(file), payload)
  } finally { local.close() }
})

test('实收查询遇到断网、错误回执、撤销或用户取消时不会继续上传', async t => {
  const remote = store(t)
  for (const kind of ['offline', 'hash', 'index', 'manifest', 'revoke', 'abort']) {
    const writes: string[] = []
    const stop = new AbortController()
    const app = client(store(t), async (action, input) => {
      writes.push(action)
      if (action === 'files.status') {
        if (kind === 'offline') throw lost()
        if (kind === 'revoke') handleFiles(remote, 'files.revoke', {id: input.id}, owner)
        if (kind === 'manifest') {
          const receipt = handleFiles(remote, action, {id: input.id}, owner) as object
          return {...receipt, hashes: Array(3).fill('0'.repeat(64))}
        }
        const ack = handleFiles(remote, action, input, owner) as object
        return kind === 'hash' ? {...ack, hash: '0'.repeat(64)} : {...ack, index: 1}
      }
      const response = handleFiles(remote, action, input, owner)
      if (action === 'files.put') {
        if (kind === 'abort') stop.abort()
        throw lost()
      }
      return response
    })
    const file = backup(app)
    const expected = kind === 'offline' ? /CLOUD_RESULT_UNKNOWN/ : kind === 'revoke' ? /FILES_FORBIDDEN/
      : kind === 'abort' ? /AbortError/ : /FILES_RECEIPT_MISMATCH/
    await assert.rejects(app.upload(file.id, {...confirmed, signal: stop.signal}), expected)
    assert.equal(app.status(file.id), 'retry')
    assert.deepEqual(writes, ['files.begin', 'files.put', ...(kind === 'abort' ? [] : ['files.status'])])
  }
})

test('单块实收查询只读取目标块，最终提交仍校验全部块', async t => {
  const remote = store(t)
  const app = client(store(t), async (action, input) => {
    const response = handleFiles(remote, action, input, owner)
    if (action === 'files.put' && input.index === 1) {
      const [key] = remote.entries('cloud.files.ciphertext')[0]
      remote.set('cloud.files.ciphertext', key, 'broken')
      throw lost()
    }
    return response
  })
  const file = backup(app)
  await assert.rejects(app.upload(file.id, confirmed), /FILES_INTEGRITY/)
  const status = (index: number) => handleFiles(remote, 'files.status', {id: file.id, index}, owner)
  assert.throws(() => status(0), /INTEGRITY/)
  assert.equal((status(2) as {received: boolean}).received, true)
  assert.throws(() => status(3), /INVALID/)
  assert.throws(() => handleFiles(remote, 'files.status', {id: file.id, index: 1}, {
    ...owner, accountId: 'other',
  }), /FORBIDDEN/)
  assert.equal(app.status(file.id), 'retry')
})

test('下载丢包后跨重启复用已校验块，版本不同或授权已撤销时不交付缓存', async t => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'resume-read-'))
  const remote = store(t)
  const reader = (local: SqliteStore) => client(local, async (action, input) => {
    const response = handleFiles(remote, action, input, owner)
    if (action === 'files.get') {
      reads.push(Number(input.index))
      if (reads.length === 2) throw lost()
    }
    return response
  })
  const reads: number[] = []
  const sender = reader(store(t))
  const file = backup(sender)
  await sender.upload(file.id, confirmed)
  const path = join(tmp.path, 'download.sqlite')
  let local = new SqliteStore(path)
  try {
    await assert.rejects(reader(local).download(file), /CLOUD_RESULT_UNKNOWN/)
    local.close()
    local = new SqliteStore(path)
    const app = reader(local)
    await assert.rejects(app.download({...file, version: 'v2'}), /FILES_INTEGRITY/)
    assert.deepEqual(await app.download(file), payload)
    assert.deepEqual(reads, [0, 1, 1, 2])
    await sender.revoke(file.id)
    await assert.rejects(app.download(file), /FILES_FORBIDDEN/)
    assert.deepEqual(reads, [0, 1, 1, 2])
  } finally { local.close() }
})

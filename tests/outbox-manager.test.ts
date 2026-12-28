import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import type { ChatAgent, ConversationView } from '../src/cloud/chat/types.ts'
import { installation } from '../src/host/config.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const text = '核对本月示例'

async function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'outbox-manager-'))
  const root = realpathSync.native(temp.path)
  const config = installation(join(root, 'author'), 'embedded')
  const db = new SqliteStore()
  const service = createCloud(db, { files: { objectRoot: join(root, 'objects') } })
  const sends: string[] = [], uploads: string[] = []
  const local: Cloud = {
    ...service,
    async call(action, input, token) {
      if (action === 'chat.send') sends.push(String(input.clientId))
      if (action.startsWith('files.')) uploads.push(action)
      return service.call(action, input, token)
    },
  }
  const legacy = new SyncClient({
    call: local.call, deviceId: config.deviceId, masterKey: config.master,
    openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key),
  })
  const session = new Session(config, local)
  t.after(async () => {
    legacy.expire()
    await session.close()
    db.close()
    temp.remove()
  })
  const credentials = { username: '管理席复核', password: randomUUID() }
  await legacy.register(credentials.username, credentials.password)
  const actor = await legacy.call<ChatAgent>('chat.createAgent', {
    requestId: randomUUID(), name: 'AI 管理员', role: 'admin',
  })
  const room = await legacy.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '月报', agentIds: [actor.id],
  })
  const { id: conversationId, membershipId, revision, managerId } = room
  assert.ok(managerId && managerId !== actor.id)
  const rooms = new Rooms(legacy, await legacy.refresh(), config.master)

  // Recreate the encrypted, unsent draft from an earlier desktop. Its original
  // membership and audience are valid, even if newer composers refuse this target.
  const old = randomUUID()
  const file = rooms.files.stageAttachment({ conversationId, revision, name: '示例.txt', bytes: Buffer.from('示例') })
  legacy.store.set('app.send.intent', old, { conversationId, revision, membershipId })
  await legacy.send(conversationId, text, {
    clientId: old, offline: true, expectedRevision: revision, attachmentIds: [file.id],
    data: { assignment: managerId, attachment: rooms.files.descriptor(file.id) },
  })
  await legacy.logout()
  const call = async (action: string, input: Input = {}) => (await session.call(action, input)).data
  await call('login', credentials)
  const open = () => call('open', { conversationId })
  const initial = await open()
  const manager = initial.agents.find(a => a.id === managerId)!
  assert.equal(manager.manager, true)
  assert.equal(manager.name, actor.name)
  assert.equal(initial.agents.find(a => a.id === actor.id)?.role, 'admin')
  assert.deepEqual(initial.outbox.map(m => [m.id, m.assigneeId, m.status, m.attachment?.name]),
    [[old, managerId, 'pending', '示例.txt']])
  assert.deepEqual(uploads, [])
  assert.ok(!sends.includes(old))
  return { call, open, conversationId, managerId, old, actor, sends, uploads, initial }
}

test('待发箱 · 已保存的管理席指派不能发消息或上传附件，原待发项可删除', async t => {
  const f = await fixture(t)
  const reason = await f.call('outbox.send', { id: f.old }).then(() => '', (e: Error) => e.message)
  assert.deepEqual(f.uploads, [])
  assert.ok(!f.sends.includes(f.old))
  assert.match(reason, /管理|派工|指派|执行者|授权/)
  const after = await f.open()
  assert.deepEqual(after.outbox, f.initial.outbox)
  assert.deepEqual(after.messages.filter(m => m.mine && m.text === text), [])
  assert.deepEqual(after.projects.find(p => p.conversationId === f.conversationId)!.tasks, [])
  assert.deepEqual((await f.call('outbox.delete', { id: f.old })).outbox, [])
  assert.deepEqual(f.uploads, [])
})

test('待发箱 · 与管理席同名、岗位名为 admin 的普通执行者仍可按本人标识接单', async t => {
  const f = await fixture(t)
  const id = randomUUID()
  const queued = await f.call('send', {
    requestId: id, conversationId: f.conversationId, text, agentId: f.actor.id, queueOnly: true,
  })
  assert.equal(queued.outbox.find(m => m.id === id)?.assigneeId, f.actor.id)
  const sent = await f.call('outbox.send', { id })
  assert.deepEqual(f.sends.filter(key => key === id || key === f.old), [id])
  assert.deepEqual(f.uploads, [])
  assert.deepEqual(sent.outbox, f.initial.outbox)
  const originals = sent.messages.filter(m => m.mine && m.status === 'sent' && m.text === text)
  assert.deepEqual(originals.map(m => m.assigneeId), [f.actor.id])
  const project = sent.projects.find(p => p.conversationId === f.conversationId)!
  assert.deepEqual(project.tasks.map(task => [task.sourceMessageId, task.assigneeId]), [[originals[0].id, f.actor.id]])
})

for (const queueOnly of [false, true]) {
  test('管理席 · ' + (queueOnly ? '存入待发箱' : '在线发送') + '前拒绝新指派，不上传附件或改动原草稿', async t => {
    const f = await fixture(t)
    const requestId = randomUUID()
    const reason = await f.call('send', {
      conversationId: f.conversationId, agentId: f.managerId, requestId, text, queueOnly,
      attachment: { name: '本次示例.txt', base64: Buffer.from('本次示例').toString('base64') },
    }).then(() => '', (e: Error) => e.message)
    const after = await f.open()
    assert.deepEqual(f.uploads, [])
    assert.deepEqual(f.sends.filter(key => key === requestId || key === f.old), [])
    assert.deepEqual(after.outbox, f.initial.outbox)
    assert.deepEqual(after.messages.filter(m => m.mine && m.text === text), [])
    assert.deepEqual(after.projects.find(p => p.conversationId === f.conversationId)!.tasks, [])
    assert.match(reason, /管理|派工|指派|执行者|授权/)
  })
}

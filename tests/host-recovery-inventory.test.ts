import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { TemporaryCopies, type CopyRef } from '../src/harness/copies/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { recoveryInventory } from '../src/host/recovery-inventory.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import { HostTemporary } from '../src/host/temporary.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, ProjectView, TakeoverPreview } from '../src/shared/api.ts'
import type { RecoveryInventory } from '../src/shared/recovery-inventory.ts'

function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-inventory-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const sessions: Session[] = []
  const requests: { action: string, id: unknown, messageId: unknown }[] = []
  const invalid = { id: '' }
  const start = (name: string) => {
    const network: Cloud = { ...cloud, async call(action, input, token) {
      if (action.startsWith('files.')) requests.push({ action, id: input.id, messageId: input.messageId })
      const response = await cloud.call(action, input, token)
      if (action === 'files.inspect' && input.id === invalid.id) return { ...response as Input, messageId: 'other' }
      return response
    } }
    const session = new Session(installation(join(home, name), 'embedded'), network)
    sessions.push(session)
    return session
  }
  t.after(async () => {
    for (const session of sessions) await session.close()
    db.close()
    dir.remove()
  })
  return { start, home, db, cloud, requests, invalid }
}

function call(session: Session, action: string, input: Input = {}) {
  return session.call(action, { requestId: randomUUID(), ...input })
}

async function inventory(session: Session) {
  return (await call(session, 'restore.inventory')).result as RecoveryInventory
}

async function attach(session: Session, conversationId: string, text: string) {
  const attachment = { name: '英文稿.txt', base64: Buffer.from(text).toString('base64') }
  const { data } = await call(session, 'send', { conversationId, text: '附件', attachment })
  const message = data.messages.filter(m => m.attachment).at(-1)!
  return { id: message.attachment!.id, messageId: message.id, conversationId, attachment }
}

test('P18 · 换机仅按原消息与交付回执核对同名文件，摘录不代表原表或公式已经恢复', async t => {
  const { start, requests, home, invalid } = fixture(t)
  const first = start('first'), peer = start('peer')
  const credentials = { username: '恢复清单', password: randomUUID() }
  const { data, result } = await first.call('register', credentials)
  const { accountId } = data.session!
  const workspace = data.settings!.workspace
  const actorId = (await call(first, 'agent.create', { name: '小程', role: '撰稿' })).data.agents[0].id
  const conversationId = (await call(first, 'create', { kind: 'project', title: '月报', agentIds: [actorId] })).data.activeId!
  const steps = ['draft', 'report'].map(id => ({ id, title: id, assigneeId: actorId }))
  await call(first, 'project.plan', { conversationId, steps })
  const deadline = performance.now() + 15_000
  while ((await first.call('state', {})).data.projects[0].tasks.filter(row => row.status === 'submitted').length < 2) {
    if (performance.now() >= deadline) assert.fail('候选版本未送达')
    await delay(40)
  }
  const source = '项目,计划,实际,差额\n华南,300,315,=C2-B2'
  writeFileSync(join(workspace, '本地原表.csv'), source)
  writeFileSync(join(workspace, '未登记.txt'), '不应列出')
  const text = '收入 315，较计划增加 15。'
  for (const taskId of ['draft', 'report']) {
    const scope = { conversationId, taskId }
    mkdirSync(join(workspace, taskId))
    await call(first, 'project.revise', { ...scope, version: 'v1', text })
    if (taskId === 'report') await call(first, 'temporary.capture', {
      ...scope, actorId, path: '本地原表.csv', from: 1, to: 1, confirmed: true,
    })
    await call(first, 'project.accept', { ...scope, version: 'v2' })
    await call(first, 'project.deliver', { ...scope, version: 'v2', filename: taskId + '/中文稿.md', backup: taskId === 'report' })
  }
  const a = await attach(first, conversationId, 'Revenue 314.')
  const b = await attach(first, conversationId, 'Revenue 315.')
  await assert.rejects(inventory(peer), /登录/)
  await peer.call('login', credentials)
  await assert.rejects(inventory(peer), /解锁/)
  const { data: unlocked } = await peer.call('unlock', { recoveryKey: (result as { recoveryKey: string }).recoveryKey })
  await assert.rejects(call(peer, 'restore.inventory', { path: '本地原表.csv' }), /本账号/)
  requests.length = 0
  const before = await inventory(peer)
  assert.equal(before.accountId, accountId)
  assert.equal(before.deviceId, unlocked.session!.deviceId)
  assert.equal(before.partial, true)
  assert.deepEqual(before.items.map(row => row.kind).sort(), ['attachment', 'attachment', 'backup'])
  assert.ok(before.items.every(row => row.status === 'downloadable'))
  const backup = before.items.find(row => row.kind === 'backup')!
  assert.equal(backup.taskId, 'report')
  assert.equal(backup.version, digest(text))
  for (const item of [a, b]) {
    const row = before.items.find(r => r.id === item.id)!
    assert.equal(row.messageId, item.messageId)
    assert.equal(row.version, item.id)
    assert.ok(requests.some(r => r.id === item.id && r.messageId === item.messageId))
  }
  assert.ok(requests.every(r => r.action === 'files.inspect'))
  const scope = { conversationId }
  const preview = (await call(peer, 'control.preview', scope)).result as TakeoverPreview
  await call(peer, 'control.takeover', { ...scope, confirmed: true,
    expectedFence: preview.expectedFence, headHash: preview.headHash })
  await call(first, 'open', scope)
  await call(peer, 'open', scope)
  const after = await inventory(peer)
  assert.equal(after.partial, false)
  assert.equal(after.items.find(row => row.id === backup.id)!.projectVersion, 'v2')
  const delivery = after.items.filter(row => row.kind === 'delivery')
  assert.deepEqual(delivery.map(row => [row.name, row.taskId, row.version, row.status]),
    [['中文稿.md', 'draft', 'v2', 'version-only']])
  const refs = after.items.filter(row => row.kind === 'source')
  assert.equal(refs.length, 1)
  assert.equal(refs[0].status, 'missing-original')
  assert.equal(refs[0].version, digest(source))
  assert.ok(refs[0].expiresAt! > Date.now())
  assert.deepEqual(refs[0].ranges, [{ from: 1, to: 1 }])
  const output = JSON.stringify(after)
  for (const hidden of [workspace, '本地原表.csv', '未登记.txt', '项目,计划', '=C2-B2', text,
    a.attachment.base64, 'manifestHash', '"key"', '"base64"']) assert.ok(!output.includes(hidden))
  assert.ok(requests.every(r => r.action === 'files.inspect'))
  await assert.rejects(call(peer, 'attachment.download', { ...scope, id: a.id, messageId: b.messageId }), /原消息/)
  await assert.rejects(call(peer, 'attachment.download', { ...scope, id: a.id, version: b.id }), /版本/)
  assert.deepEqual((await call(peer, 'attachment.download', { ...scope, id: a.id, messageId: a.messageId })).result,
    a.attachment)
  assert.deepEqual((await call(peer, 'backup.download', { id: backup.id })).result,
    { name: '中文稿.md', base64: Buffer.from(text).toString('base64') })
  const checked = await inventory(peer)
  assert.deepEqual(checked.items.filter(row => row.status === 'verified').map(row => row.id).sort(),
    [a.id, backup.id].sort())
  assert.equal(checked.items.find(row => row.id === b.id)!.status, 'downloadable')
  assert.deepEqual(requests.filter(r => r.action === 'files.get').map(r => r.id), [a.id, backup.id])
  requests.length = 0
  invalid.id = a.id
  const mismatch = await inventory(peer)
  assert.equal(mismatch.partial, true)
  assert.ok(!mismatch.items.some(row => row.id === a.id))
  invalid.id = ''
  const local = SqliteStore.forAccount(join(home, 'peer', 'accounts'), accountId)
  try {
    const cache = 'app.transfers.cache'
    const [entry] = local.entries(cache).find(([key]) => key.includes(a.id))!
    local.set(cache, entry, 'broken')
  } finally { local.close() }
  assert.equal((await inventory(peer)).items.find(row => row.id === a.id)!.status, 'downloadable')
  assert.ok(requests.every(r => r.action === 'files.inspect'))
  assert.deepEqual(readdirSync(unlocked.settings!.workspace), [])
  await first.call('device.revoke', { deviceId: unlocked.session!.deviceId })
  await assert.rejects(inventory(peer), /设备|登录/)
})

test('P18 · 收件人离群后即使已核对过同一附件，也不能从缓存或其他账号取回记录', async t => {
  const { start, requests } = fixture(t)
  const owner = start('owner'), guest = start('guest')
  const sender = (await owner.call('register', { username: '发件人', password: randomUUID() })).data.session!
  const receiver = (await guest.call('register', { username: '收件人', password: randomUUID() })).data.session!
  await call(owner, 'friend.request', { username: receiver.username })
  const request = (await guest.call('state', {})).data.requests.find(r => r.from.accountId === sender.accountId)!
  await call(guest, 'friend.respond', { requestId: request.id, accept: true })
  const group = await call(owner, 'create', { kind: 'group', title: '评审', memberIds: [receiver.accountId] })
  const conversationId = group.data.activeId!
  const { id, messageId } = await attach(owner, conversationId, '仅限当前成员')
  const incoming = await inventory(guest)
  assert.deepEqual(incoming.items.map(item => [item.id, item.messageId, item.status]), [[id, messageId, 'downloadable']])
  await call(guest, 'attachment.download', { conversationId, id, messageId })
  assert.equal((await inventory(guest)).items[0].status, 'verified')
  await call(owner, 'group.member', { conversationId, accountId: receiver.accountId, remove: true })
  requests.length = 0
  assert.deepEqual((await inventory(guest)).items, [])
  await guest.call('logout', {})
  await guest.call('register', { username: '另一个账号', password: randomUUID() })
  assert.deepEqual((await inventory(guest)).items, [])
  assert.deepEqual(requests, [])
})

test('P18 · 历史有缺口时只显示已同步的附件，不触发回填或已读，撤销后不复用多块缓存', async t => {
  const { cloud } = fixture(t)
  const traffic: string[] = []
  const device = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
    call: (action, input, token) => {
      if (action.startsWith('files.') || input.conversationId === conversationId) traffic.push(action)
      return cloud.call(action, input, token)
    },
  })
  let conversationId = ''
  const sender = device('source'), receiver = device('target')
  t.after(() => { sender.expire(); receiver.expire() })
  const password = randomUUID()
  const login = await sender.register('同步缺口', password)
  conversationId = (await sender.call<{ id: string }>('chat.create', { kind: 'group', title: '资料' })).id
  const origin = new Rooms(sender, await sender.refresh(), randomBytes(32))
  const send = (size: number) => origin.send({ conversationId, requestId: randomUUID(),
    attachment: { name: '汇总.txt', base64: Buffer.alloc(size, 65).toString('base64') } }, false)
  const prior = await send(10)
  for (let i = 0; i < 100; i++) await sender.send(conversationId, '进度' + i)
  const latest = await send(420_000)
  const id = latest.attachmentIds![0]
  await receiver.login(login.username, password)
  await receiver.unlockHistory(login.recoveryKey!)
  const rooms = new Rooms(receiver, await receiver.refresh(), randomBytes(32))
  await receiver.syncRecent(conversationId)
  assert.equal(receiver.cursor(conversationId), 0)
  const list = () => recoveryInventory(rooms, {
    canRun: () => false, project: () => undefined, temporary: { recoverySources: async () => [] },
  }, {})
  traffic.length = 0
  const partial = await list()
  assert.equal(partial.partial, true)
  assert.deepEqual(partial.items.map(item => item.messageId), [latest.id])
  assert.deepEqual(traffic, ['files.inspect'])
  assert.equal(receiver.cursor(conversationId), 0)
  await receiver.sync(conversationId)
  const complete = await list()
  assert.equal(complete.partial, false)
  assert.deepEqual(complete.items.map(row => row.messageId).sort(), [prior.id, latest.id].sort())
  await rooms.download({ conversationId, id })
  assert.equal((await list()).items.find(row => row.id === id)!.status, 'verified')
  const cache = 'app.transfers.cache'
  const blocks = receiver.store.entries(cache).filter(([key]) => key.includes(id))
  assert.equal(blocks.length, 3)
  receiver.store.delete(cache, blocks[1][0])
  traffic.length = 0
  assert.equal((await list()).items.find(row => row.id === id)!.status, 'downloadable')
  assert.ok(traffic.every(action => action === 'files.inspect'))
  await rooms.download({ conversationId, id })
  await origin.files.revoke(id)
  traffic.length = 0
  const revoked = await list()
  assert.equal(revoked.partial, true)
  assert.deepEqual(revoked.items.map(item => item.messageId), [prior.id])
  assert.ok(traffic.every(action => action === 'files.inspect'))
})

test('P18 · 清单不启动保留期，改派后旧摘录不可见，结项跨成员设置期限无需读正文', async t => {
  const { home, db } = fixture(t)
  const local = { accountId: 'owner', deviceId: 'first' }
  const conversationId = 'project'
  const project: ProjectView = { conversationId, status: 'active', goal: '核对', events: [],
    tasks: [{ id: 'task', title: '校核', status: 'submitted', assigneeId: 'a', dependsOn: [] }] }
  const options: ConstructorParameters<typeof HostTemporary>[1] = {
    ...local, settings: () => ({ workspace: home, retentionDays: 7 }), project: () => project,
    canRun: () => true, canShare: () => true, authorize: async () => true,
  }
  const host = new HostTemporary(db, options)
  t.after(() => host.close())
  const take = async (actorId: string, from: number) => await host.command('temporary.capture', {
    conversationId, actorId, taskId: 'task', from, to: from, path: '原始资料.txt', confirmed: true,
  }) as CopyRef
  writeFileSync(join(home, '原始资料.txt'), '第一版\n第二行\npassword=simulated-secret')
  const a = await take('a', 1)
  project.tasks[0].assigneeId = 'b'
  assert.deepEqual(await host.recoverySources(conversationId), [])
  const b = await take('b', 2)
  await take('b', 3)
  project.tasks[0].status = 'delivered'
  const refs = await host.recoverySources(conversationId)
  assert.deepEqual(refs.map(row => row.range), [{ from: 2, to: 2 }, undefined])
  assert.ok(refs.every(row => row.expiresAt === undefined))
  assert.doesNotMatch(JSON.stringify(refs), /原始资料|第二行|simulated-secret/)
  options.authorize = async () => false
  await assert.rejects(host.recoverySources(conversationId), /调度权/)
  options.canShare = () => false
  const calls = t.mock.method(TemporaryCopies.prototype, 'page')
  assert.equal(host.snapshot(conversationId), undefined)
  assert.equal(calls.mock.callCount(), 0)
  const copies = new TemporaryCopies(db, { ...local, authorize: () => true })
  const expires = (row: CopyRef) => copies.read(row, row.id).ref?.expiresAt
  assert.ok(expires(a)! > Date.now())
  assert.equal(expires(a), expires(b))
  const denied = new TemporaryCopies(db, { ...local, authorize: (_, ref) => ref.actorId === 'b' })
  assert.throws(() => denied.finishIfPresent(b, 0), /unavailable/)
  assert.ok(expires(a)! > Date.now())
  assert.equal(copies.finishIfPresent({ ...a, taskId: 'other' }, 100), undefined)
})

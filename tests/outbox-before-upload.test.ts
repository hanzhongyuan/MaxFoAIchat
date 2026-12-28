import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const text = '核对演示数据'
const attachment = { name: '演示.txt', base64: Buffer.from('示例').toString('base64') }
const call = async (session: Session, action: string, input: Input = {}) =>
  (await session.call(action, { requestId: randomUUID(), ...input })).data

async function fixture(t: TestContext, serverClock?: () => number) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'outbox-check-'))
  const root = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const connection = { offline: false }
  const service = createCloud(db, {
    auth: { now: serverClock }, files: { objectRoot: join(root, 'objects') },
  })
  const sends: string[] = [], uploads: string[] = []
  const local: Cloud = {
    ...service,
    async call(action, input, token) {
      if (connection.offline) throw new Error('CLOUD_UNAVAILABLE')
      // Count attempts, even if the service rejects the first file request.
      if (action === 'chat.send') sends.push(String(input.clientId))
      if (['files.begin', 'files.put', 'files.complete'].includes(action)) uploads.push(action)
      return service.call(action, input, token)
    },
  }
  const owner = new Session(installation(join(root, 'owner'), 'embedded'), local)
  let partner: Session | undefined
  t.after(async () => {
    connection.offline = false
    await partner?.close()
    await owner.close()
    db.close()
    temp.remove()
  })
  const registered = await call(owner, 'register', { username: '待发复查', password: randomUUID() })
  const payerId = registered.session!.accountId
  const actor = await call(owner, 'agent.create', { name: '小程', role: '校对' })
  const agentId = actor.agents.find(a => a.role === '校对')!.id
  const parentId = (await call(owner, 'create', { kind: 'project', title: '月报', agentIds: [agentId] })).activeId!
  async function collaborate() {
    partner = new Session(installation(join(root, 'partner'), 'embedded'), service)
    const username = '协作复查'
    await call(partner, 'register', { username, password: randomUUID() })
    await call(owner, 'friend.request', { username })
    const invite = (await call(partner, 'state')).requests.find(r => r.from.accountId === payerId)!
    await call(partner, 'friend.respond', { requestId: invite.id, accept: true })
    const shared = await call(partner, 'agent.create', { name: '小林', role: '翻译', shared: true })
    const guest = shared.agents.find(a => a.role === '翻译')!.id
    const conversationId = (await call(owner, 'create', {
      kind: 'task', title: '译文', parentId, agentIds: [agentId],
    })).activeId!
    const expiresAt = Date.now() + 60_000
    const requested = await call(owner, 'collaboration.request', {
      conversationId, agentId: guest, taskId: 'translation', materialVersion: 'demo-v1',
      modelId: '演示助手', payerId, expiresAt,
    })
    const id = requested.collaborations.find(g => g.conversationId === conversationId)!.id
    await call(partner, 'collaboration.authorize', { id, approvals: { cooperate: true } })
    await call(owner, 'collaboration.authorize', { id, approvals: {
      invite: true, memoryHistory: true, materials: true, payment: true,
    } })
    await call(owner, 'collaboration.activate', { id })
    return { conversationId, guest, id, expiresAt }
  }
  return { owner, agentId, parentId, connection, collaborate, sends, uploads }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

async function queue(f: Fixture, conversationId: string, agentId: string, file: boolean) {
  const plain = randomUUID(), assigned = randomUUID()
  const input = { conversationId, text, ...(file && { attachment }) }
  f.connection.offline = true
  await call(f.owner, 'send', { ...input, requestId: plain })
  const before = await call(f.owner, 'send', { ...input, requestId: assigned, agentId })
  f.connection.offline = false
  const room = (state: AppState) => state.conversations.find(c => c.id === conversationId)!
  const project = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)!
  const open = () => call(f.owner, 'open', { conversationId })
  const originalSends = () => f.sends.filter(id => id === assigned || id === plain)
  const row = (state: AppState, key: string) => {
    const { id, conversationId, text, status, createdAt, assigneeId, attachment } = state.outbox.find(m => m.id === key)!
    return { id, conversationId, text, status, createdAt, assigneeId, attachment }
  }
  const old = row(before, assigned)
  assert.equal(before.online, false)
  assert.equal(old.assigneeId, agentId)
  assert.equal(old.status, 'pending')
  assert.equal(old.attachment?.name, file ? attachment.name : undefined)
  assert.equal(before.outbox.find(row => row.id === plain)?.status, 'pending')
  assert.equal(before.outbox.find(row => row.id === plain)?.assigneeId, undefined)
  async function rejectAssignment() {
    const reason = await call(f.owner, 'outbox.send', { id: assigned }).then(() => '', (e: Error) => e.message)
    const after = await open()
    assert.deepEqual(f.uploads, [], '失效指派不能发起附件上传')
    assert.deepEqual(originalSends(), [], '失效指派不能发出原消息')
    assert.match(reason, /项目|结项|派工|指派|授权|协作|委托|成员|范围|SYNC_AUDIENCE_CHANGED/)
    assert.deepEqual(row(after, assigned), old)
    assert.equal(after.outbox.find(row => row.id === plain)?.status, 'pending')
    assert.deepEqual(after.messages.filter(m => m.mine && m.status === 'sent' && m.text === text), [])
    assert.deepEqual(project(after).tasks, [])
  }
  async function sendPlain() {
    const sent = await call(f.owner, 'outbox.send', { id: plain })
    assert.deepEqual(originalSends(), [plain])
    assert.deepEqual(f.uploads, file ? ['files.begin', 'files.put', 'files.complete'] : [])
    assert.deepEqual(sent.outbox.map(item => item.id), [assigned])
    assert.deepEqual(row(sent, assigned), old)
    assert.deepEqual(sent.messages.filter(m => m.mine && m.status === 'sent' && m.text === text)
      .map(m => [m.assigneeId, m.attachment?.name]), [[undefined, file ? attachment.name : undefined]])
    assert.deepEqual(project(sent).tasks, [])
    const removed = await call(f.owner, 'outbox.delete', { id: assigned })
    assert.deepEqual(removed.outbox, [])
    assert.deepEqual(originalSends(), [plain])
  }
  return { before, room, project, open, rejectAssignment, sendPlain, assigned, plain, originalSends }
}

test('待发箱 · 有效指派可以上传原附件，同文普通消息留在待发箱', async t => {
  const f = await fixture(t)
  const q = await queue(f, f.parentId, f.agentId, true)
  await q.open()
  assert.deepEqual(f.uploads, [])
  assert.deepEqual(q.originalSends(), [])
  const sent = await call(f.owner, 'outbox.send', { id: q.assigned })
  assert.deepEqual(q.originalSends(), [q.assigned])
  assert.deepEqual(f.uploads, ['files.begin', 'files.put', 'files.complete'])
  assert.deepEqual(sent.outbox.map(row => [row.id, row.assigneeId]), [[q.plain, undefined]])
  const originals = sent.messages.filter(m => m.mine && m.status === 'sent' && m.text === text)
  assert.deepEqual(originals.map(m => [m.assigneeId, m.attachment?.name]), [[f.agentId, attachment.name]])
  assert.deepEqual(q.project(sent).tasks.map(task => [task.sourceMessageId, task.assigneeId]),
    [[originals[0].id, f.agentId]])
})

for (const file of [false, true]) {
  test('待发箱 · 结项不改变成员，拒绝旧指派' + (file ? '且不上传附件' : '') + '，同文普通消息仍可选发', async t => {
    const f = await fixture(t)
    const q = await queue(f, f.parentId, f.agentId, file)
    const room = { conversationId: f.parentId }
    const { result: checklist } = await f.owner.call('project.checklist', room)
    assert.deepEqual(checklist, [])
    await call(f.owner, 'project.close', { ...room, checklist })
    const back = await q.open()
    assert.equal(q.project(back).status, 'closed')
    assert.equal(q.room(back).revision, q.room(q.before).revision)
    assert.deepEqual(q.room(back).memberIds, q.room(q.before).memberIds)
    assert.deepEqual(q.room(back).agentIds, q.room(q.before).agentIds)
    await q.rejectAssignment()
    await q.sendPlain()
  })
}

test('待发箱 · 本机已到协作截止时刻，服务尚未撤出席位，旧委托不得按普通消息发出', async t => {
  const f = await fixture(t, Date.now)
  const { conversationId, guest, id, expiresAt } = await f.collaborate()
  const q = await queue(f, conversationId, guest, false)
  assert.match(q.before.outbox.find(m=>m.id===q.assigned)!.editBlocked!,/重新授权/)
  await assert.rejects(call(f.owner, 'outbox.edit', {
    id:q.assigned, text:'新委托', confirmAssigneeId:guest,
  }), /重新授权/)
  // Keep the service clock independent to exercise the host's own expiry check.
  t.mock.method(Date, 'now', () => expiresAt)
  const back = await q.open()
  assert.equal(back.collaborations.find(g => g.id === id)?.status, 'active')
  assert.equal(q.room(back).revision, q.room(q.before).revision)
  assert.ok(q.room(back).agentIds.includes(guest))
  await q.rejectAssignment()
  await q.sendPlain()
})

test('待发箱 · 协作到期改变接收范围，仍在群内的本机执行者也不能触发旧附件上传', async t => {
  const f = await fixture(t)
  const { conversationId, guest, id, expiresAt } = await f.collaborate()
  const q = await queue(f, conversationId, f.agentId, true)
  t.mock.method(Date, 'now', () => expiresAt)
  const back = await q.open()
  assert.equal(back.collaborations.find(g => g.id === id)?.status, 'revoked')
  assert.ok(q.room(back).revision! > q.room(q.before).revision!)
  assert.ok(!q.room(back).agentIds.includes(guest))
  assert.ok(q.room(back).agentIds.includes(f.agentId))
  await q.rejectAssignment()
  await assert.rejects(call(f.owner, 'outbox.send', { id: q.plain }), /成员|授权|范围|SYNC_AUDIENCE_CHANGED/)
  assert.deepEqual(f.uploads, [], '收件范围已变化的普通消息同样不能发起附件上传')
  assert.deepEqual(q.originalSends(), [])
})

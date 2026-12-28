import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const text = '请核对本期数据。'
const call = async (session: Session, action: string, input: Input = {}) =>
  (await session.call(action, { requestId: randomUUID(), ...input })).data

// Count original transmissions at the embedded service boundary. Bot replies,
// receipt queries and plan announcements never count as a user send.
async function fixture(t: TestContext, both = true) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'outbox-'))
  const root = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const service = createCloud(db, { files: { objectRoot: join(root, 'objects') } })
  const connection = { offline: false, lose: '' }
  const sent: string[] = []
  const network: Cloud = {
    ...service,
    async call(action, input, token) {
      if (connection.offline && action.startsWith('chat.')) throw new Error('CLOUD_UNAVAILABLE')
      if (action === 'chat.send') sent.push(String(input.clientId))
      const response = await service.call(action, input, token)
      if (action === 'chat.send' && connection.lose && connection.lose === input.clientId) {
        connection.offline = true
        connection.lose = ''
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return response
    },
  }
  const sessions = new Set<Session>()
  function start(device: string, cloud: Cloud) {
    const session = new Session(installation(join(root, device), 'embedded'), cloud)
    sessions.add(session)
    return session
  }
  t.after(async () => {
    connection.offline = false
    for (const session of sessions) await session.close()
    db.close()
    temp.remove()
  })
  const credentials = { username: '待发箱复核', password: randomUUID() }
  let desk = start('author', network)
  const { result } = await desk.call('register', credentials)
  async function add(role: string) {
    const data = await call(desk, 'agent.create', { name: '校对', role })
    return data.agents.find(a => a.role === role)!.id
  }
  const first = await add('表格复核'), second = await add('文字复核')
  assert.notEqual(first, second)
  const created = await call(desk, 'create', {
    title: '月报', kind: 'project', agentIds: both ? [first, second] : [first],
  })
  const conversationId = created.activeId!
  const project = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)!
  const open = () => call(desk, 'open', { conversationId })
  const send = (requestId: string, agentId?: string) =>
    call(desk, 'send', { requestId, conversationId, text, ...(agentId && { agentId }) })
  return {
    get desk() { return desk },
    first, second, conversationId, connection, project, sent, send, open,
    async restart() {
      await desk.close()
      sessions.delete(desk)
      desk = start('author', network)
      await desk.call('login', credentials)
      return open()
    },
    async otherDevice() {
      const other = start('other', service)
      await other.call('login', credentials)
      await other.call('unlock', { recoveryKey: (result as { recoveryKey: string }).recoveryKey })
      await call(other, 'open', { conversationId })
      return other
    },
    async submitted(count: number) {
      const deadline = Date.now() + 15_000
      do {
        const state = await call(desk, 'state')
        if (project(state).tasks.filter(t => t.status === 'submitted').length === count) return state
        await delay(35)
      } while (Date.now() < deadline)
      assert.fail('未收到预期数量的候选稿')
    },
  }
}

function queued(state: AppState, id: string) {
  const item = state.outbox.find(m => m.id === id)
  assert.ok(item, '原待发项应可核对')
  assert.equal(item.text, text)
  return { room: item.conversationId, status: item.status, target: 'assigneeId' in item ? item.assigneeId : undefined }
}

test('待发箱 · 同群同文的普通消息与两名同名执行者，重连重启后按原消息逐条派工', async t => {
  const f = await fixture(t)
  const plain = randomUUID(), a = randomUUID(), b = randomUUID(), discarded = randomUUID()
  const ids = new Set<string>([plain, a, b, discarded])
  f.connection.offline = true
  await f.send(plain)
  await f.send(a, f.first)
  await f.send(b, f.second)
  const offline = await f.send(discarded, f.second)
  assert.equal(offline.online, false)
  const verify = (state: AppState) => {
    assert.deepEqual(f.project(state).tasks, [])
    for (const [id, target] of [[plain, undefined], [a, f.first], [b, f.second]] as const) {
      assert.deepEqual(queued(state, id), { room: f.conversationId, status: 'pending', target })
    }
    assert.deepEqual(f.sent.filter(id => ids.has(id)), [])
  }
  verify(offline)
  await call(f.desk, 'outbox.delete', { id: discarded })
  f.connection.offline = false
  verify(await f.open())
  const restored = await f.restart()
  assert.equal(restored.outbox.length, 3)
  verify(restored)
  const message = await call(f.desk, 'outbox.send', { id: plain })
  assert.deepEqual(f.project(message).tasks, [])
  await call(f.desk, 'outbox.send', { id: b })
  const first = await f.submitted(1)
  assert.equal(f.project(first).tasks[0].assigneeId, f.second)
  assert.deepEqual(first.outbox.map(m => m.id), [a])
  assert.equal(queued(first, a).target, f.first)
  await call(f.desk, 'outbox.send', { id: a })
  await f.submitted(2)
  const latest = await call(f.desk, 'outbox.send', { id: b })
  const messages = latest.messages.filter(m => m.mine && m.text === text && m.status === 'sent')
  assert.deepEqual(messages.map(m => m.assigneeId), [undefined, f.second, f.first])
  assert.ok(messages.every(m => m.conversationId === f.conversationId))
  const tasks = f.project(latest).tasks
  assert.equal(tasks.length, 2)
  for (const source of messages) {
    assert.deepEqual(tasks.filter(t => t.sourceMessageId === source.id).map(t => t.assigneeId),
      source.assigneeId ? [source.assigneeId] : [])
  }
  assert.deepEqual(f.sent.filter(id => ids.has(id)), [plain, b, a])
  assert.deepEqual(latest.outbox, [])
})

for (const rejoin of [false, true]) {
  test('待发箱 · 断线撤下执行者后' + (rejoin ? '重新邀请原人' : '换成同名新人') + '，旧指派不投递', async t => {
    const f = await fixture(t, false)
    const other = await f.otherDevice()
    const oldId = randomUUID(), newId = randomUUID()
    const target = rejoin ? f.first : f.second
    f.connection.offline = true
    const before = await f.send(oldId, f.first)
    assert.equal(queued(before, oldId).status, 'pending')
    const initial = before.conversations.find(c => c.id === f.conversationId)!
    await call(other, 'group.member', { conversationId: f.conversationId, agentId: f.first, remove: true })
    await call(other, 'group.member', { conversationId: f.conversationId, agentId: target, remove: false, memoryHistory: true })
    f.connection.offline = false
    const back = await f.open()
    const current = back.conversations.find(c => c.id === f.conversationId)!
    assert.ok(current.revision! > initial.revision!)
    assert.equal(current.agentIds.includes(f.first), rejoin)
    assert.ok(current.agentIds.includes(target))
    assert.deepEqual(f.project(back).tasks, [])
    await assert.rejects(call(f.desk, 'outbox.send', { id: oldId }), /SYNC_AUDIENCE_CHANGED|成员|授权|范围|指派/)
    const rejected = await f.open()
    assert.deepEqual(f.sent.filter(id => id === oldId), [])
    assert.deepEqual(rejected.messages.filter(m => m.mine && m.status === 'sent' && m.text === text), [])
    assert.deepEqual(f.project(rejected).tasks, [])
    assert.equal(queued(rejected, oldId).target, f.first)
    await call(f.desk, 'outbox.delete', { id: oldId })
    await f.send(newId, target)
    const after = await f.submitted(1)
    const originals = after.messages.filter(m => m.mine && m.status === 'sent' && m.text === text)
    assert.deepEqual(originals.map(m => m.assigneeId), [target])
    assert.deepEqual(f.project(after).tasks.map(t => [t.sourceMessageId, t.assigneeId]), [[originals[0].id, target]])
    assert.deepEqual(f.sent.filter(id => id === oldId || id === newId), [newId])
    assert.deepEqual(after.outbox, [])
  })
}

test('待发箱 · 已收件但回执遗失时保留原执行者，重连只补一次工作记录', async t => {
  const f = await fixture(t)
  const id = randomUUID()
  f.connection.lose = id
  const unknown = await f.send(id, f.second)
  assert.deepEqual(queued(unknown, id), { room: f.conversationId, status: 'checking', target: f.second })
  await assert.rejects(call(f.desk, 'outbox.delete', { id }), /核对回执/)
  f.connection.offline = false
  await f.open()
  const after = await f.submitted(1)
  const originals = after.messages.filter(m => m.mine && m.status === 'sent' && m.text === text)
  assert.deepEqual(originals.map(m => m.assigneeId), [f.second])
  assert.deepEqual(f.project(after).tasks.map(t => [t.sourceMessageId, t.assigneeId]), [[originals[0].id, f.second]])
  assert.deepEqual(after.outbox, [])
  assert.deepEqual(f.sent.filter(key => key === id), [id])
})

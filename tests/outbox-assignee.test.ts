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
import type { AppState, Input, TakeoverPreview } from '../src/shared/api.ts'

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
  const uploads: string[] = []
  const network: Cloud = {
    ...service,
    async call(action, input, token) {
      if (['files.begin','files.put','files.complete'].includes(action)) uploads.push(action)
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
    first, second, conversationId, connection, project, sent, send, open, uploads,
    local(accountId: string) { return SqliteStore.forAccount(join(root,'author','accounts'),accountId) },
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
    await assert.rejects(call(f.desk, 'outbox.edit', { id:oldId, text:'改过的任务', confirmAssigneeId:f.first }), /成员|授权|范围/)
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
  await assert.rejects(call(f.desk, 'outbox.edit', { id, text:'新任务', confirmAssigneeId:f.second }), /核对回执/)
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

test('待发箱 · 离线编辑文字，重启保留原回复、原附件和独立草稿，迟到的旧操作不能复活原稿', async t => {
  const f = await fixture(t)
  const {conversationId} = f
  const base = await f.send(randomUUID())
  const replyTo = base.messages.find(m => m.mine && m.text===text)!.id
  const attachment = {name:'数据.txt',base64:Buffer.from('乙的原始数据').toString('base64')}
  const id = randomUUID(), twin = randomUUID()
  const input = {conversationId,replyTo,text:'待核对',attachment,requestId:id}
  f.connection.offline = true
  await call(f.desk,'send',{...input,requestId:twin,attachment:{...attachment,base64:'YQ=='}})
  const saved = await call(f.desk,'send',input)
  const original = saved.outbox.find(m => m.id===id)!
  await call(f.desk,'draft',{conversationId,text:'独立草稿'})
  const db = f.local(saved.session!.accountId)
  const key = (id:string) => JSON.stringify([conversationId,id])
  const stage = db.get<{id:string,revision:number}>('app.uploads',key(id))!
  const intent = db.get('app.send.intent',id)
  let next:string
  const revised = '按新口径核对\n保留两位小数'
  try {
    // A failed metadata transfer must roll back the new id and the old-id marker together.
    db.set('app.uploads',key(id),{...stage,id:randomUUID()})
    await assert.rejects(call(f.desk,'outbox.edit',{id,text:revised}),/附件/)
    assert.deepEqual((await call(f.desk,'state')).outbox,saved.outbox)
    db.set('app.uploads',key(id),stage)
    const edit = await f.desk.call('outbox.edit',{id,text:revised})
    next = (edit.result as {id:string}).id
    assert.notEqual(next,id)
    assert.equal(edit.data.online,false)
    assert.deepEqual(edit.data.outbox.find(m=>m.id===next),{...original,id:next,text:revised,replyTo})
    assert.deepEqual(edit.data.outbox.find(m=>m.id===twin),saved.outbox.find(m=>m.id===twin))
    assert.deepEqual(db.get('app.uploads',key(next)),stage)
    assert.equal(db.get('app.uploads',key(id)),undefined)
    assert.deepEqual(db.get('app.send.intent',next),intent)
    assert.equal(db.get('app.send.intent',id),undefined)
  } finally { db.close() }
  f.connection.offline = false
  const restored = await f.restart()
  assert.equal(restored.conversations.find(c=>c.id===conversationId)!.draft,'独立草稿')
  assert.deepEqual(restored.outbox.find(m=>m.id===next),{...original,id:next,text:revised,replyTo})
  for (const action of ['outbox.edit','outbox.send','outbox.delete']) {
    await assert.rejects(call(f.desk,action,{id,text:'来自旧窗口'}),/修改|版本/)
  }
  await assert.rejects(call(f.desk,'send',input),/修改|版本/)
  assert.deepEqual(f.uploads,[])
  assert.ok(!f.sent.some(key=>[twin,id,next].includes(key)))
  const sent = await call(f.desk,'outbox.send',{id:next})
  const item = sent.messages.find(m=>m.text===revised && m.mine)!
  assert.equal(item.replyTo,replyTo)
  assert.equal(item.attachment?.id,stage.id)
  assert.deepEqual(f.uploads,['files.begin','files.put','files.complete'])
  assert.deepEqual(f.sent.filter(key=>[twin,id,next].includes(key)),[next])
  assert.deepEqual(sent.outbox.map(m=>m.id),[twin])
  assert.deepEqual(f.project(sent).tasks,[])
  assert.deepEqual((await f.desk.call('attachment.download',{conversationId,id:stage.id,messageId:item.id})).result,attachment)
})

test('待发箱 · 保留本机原执行者需要明确确认，选择新版本后才派工一次', async t => {
  const f = await fixture(t)
  const id = randomUUID(), keep = randomUUID()
  f.connection.offline = true
  await f.send(keep)
  const before = await f.send(id,f.first)
  const changed = {id,text:'复核改版后的表格'}
  for (const confirmAssigneeId of [undefined,f.second]) {
    await assert.rejects(call(f.desk,'outbox.edit',{...changed,confirmAssigneeId}),/执行者|派工/)
  }
  await assert.rejects(call(f.desk,'outbox.edit',{id:keep,text:'  '}),/内容/)
  await assert.rejects(call(f.desk,'outbox.edit',{id:keep,text:'超'.repeat(100001)}),/长度/)
  assert.deepEqual((await call(f.desk,'state')).outbox,before.outbox)
  const edit = await call(f.desk,'outbox.edit',{...changed,confirmAssigneeId:f.first})
  const next = edit.outbox.find(m=>m.text===changed.text)!
  assert.notEqual(next.id,id)
  assert.equal(next.assigneeId,f.first)
  f.connection.offline = false
  const back = await f.open()
  assert.deepEqual(f.project(back).tasks,[])
  assert.ok(!f.sent.some(key=>[keep,id,next.id].includes(key)))
  await call(f.desk,'outbox.send',{id:next.id})
  const sent = await f.submitted(1)
  assert.deepEqual(sent.outbox.map(m=>m.id),[keep])
  const only = sent.messages.find(m=>m.mine && m.text===changed.text)!
  assert.deepEqual(f.project(sent).tasks.map(t=>[t.sourceMessageId,t.assigneeId]),[[only.id,f.first]])
  assert.deepEqual(f.sent.filter(key=>[keep,id,next.id].includes(key)),[next.id])
})

test('待发箱 · 接管后旧端不能保存迟到的派工编辑，仍可编辑并手动发送普通消息', async t => {
  const f = await fixture(t)
  const room = { conversationId: f.conversationId }
  await f.send(randomUUID(), f.first)
  await f.submitted(1)
  const peer = await f.otherDevice()
  const assigned = randomUUID(), plain = randomUUID()
  f.connection.offline = true
  await f.send(assigned, f.first)
  await f.send(plain)
  const { expectedFence, headHash } = (await peer.call('control.preview', room)).result as TakeoverPreview
  await call(peer, 'control.takeover', { ...room, confirmed: true, expectedFence, headHash })
  f.connection.offline = false
  const back = await f.open()
  assert.equal(f.project(back).progressPending, true)
  await assert.rejects(call(f.desk, 'outbox.edit', {
    id: assigned, text: '迟到的任务修订', confirmAssigneeId: f.first,
  }), /派工|调度/)
  await assert.rejects(call(f.desk, 'outbox.send', { id: assigned }), /派工|调度/)
  const edit = await call(f.desk, 'outbox.edit', { id: plain, text: '普通修订' })
  const next = edit.outbox.find(m => m.text === '普通修订')!.id
  const sent = await call(f.desk, 'outbox.send', { id: next })
  assert.deepEqual(sent.outbox.map(m => m.id), [assigned])
  assert.deepEqual(f.sent.filter(id => [assigned, plain, next].includes(id)), [next])
})

test('离线超过调度有效期，旧端保留历史任务并撤下当前待办', async t => {
  const f = await fixture(t)
  await f.send(randomUUID(), f.first)
  const ready = await f.submitted(1)
  const hasTodo = (state: AppState) => state.todos.some(item => item.conversationId === f.conversationId)
  assert.ok(hasTodo(ready))
  f.connection.offline = true
  const later = Date.now() + 301_000
  t.mock.method(Date, 'now', () => later)
  const expired = await f.open()
  assert.equal(expired.online, false)
  assert.equal(f.project(expired).control?.canRun, false)
  assert.equal(f.project(expired).progressPending, true)
  assert.equal(f.project(expired).tasks[0].status, 'submitted')
  assert.ok(!hasTodo(expired))
})

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, HostResponse, Input } from '../src/shared/api.ts'

function room(data: AppState, id: string) {
  const row = data.conversations.find(r => r.id === id)
  assert.ok(row?.viewKey && row.revision)
  return row
}

function created({ data, result }: HostResponse) {
  assert.ok(result && typeof result === 'object' && 'conversationId' in result && typeof result.conversationId === 'string')
  return room(data, result.conversationId)
}

function checkProject(data: AppState, id: string, goal: string) {
  const group = room(data, id)
  const project = data.projects.find(p => p.conversationId === id)
  assert.equal(project?.goal, goal)
  assert.equal(project.goalVersion, 1)
  assert.ok(project.control?.canRun)
  assert.ok(group.managerId && group.agentIds.includes(group.managerId))
  assert.ok(data.agents.some(a => a.id === group.managerId && a.manager && a.ownerId === group.ownerId))
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'room-create-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const peer = new SyncClient({
    deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
  })
  const actions: string[] = []
  const writes: Input[] = []
  let notify: () => void
  // Delay a single completed response. Later calls see the real committed cloud state.
  let intercept: ((action: string) => Promise<void> | undefined) | undefined
  const hold = (target: string) => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    intercept = action => {
      if (action !== target) return
      intercept = undefined
      entered.resolve()
      return gate.promise
    }
    return { entered: entered.promise, release: gate.resolve }
  }
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, changed) { notify = changed; return () => {} },
    async call(action, input, token) {
      actions.push(action)
      if (action === 'chat.create') writes.push(input)
      const result = await cloud.call(action, input, token)
      await intercept?.(action)
      return result
    },
  }
  const host = new Session(installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64')), remote)
  t.after(async () => {
    await host.close()
    peer.expire()
    db.close()
    dir.remove()
  })
  const me = (await host.call('register', { username: '发起人', password: randomUUID() })).data.session!
  const create = (input: Input) => host.call('create', { interactive: true, requestId: randomUUID(), ...input })
  const open = (row: Conversation) => host.call('open', { localOnly: true, conversationId: row.id, viewKey: row.viewKey })
  const refresh = () => { notify(); return host.call('state', {}) }
  async function friend() {
    const person = await peer.register('同事', randomUUID())
    const request = await peer.call<{ id: string }>('chat.request', { accountId: me.accountId })
    await host.call('friend.respond', { requestId: request.id, accept: true })
    return person.accountId
  }
  async function duringPoll<T>(run: () => Promise<T>) {
    const poll = hold('chat.state')
    const pending = refresh()
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([poll.entered, pending.then(() => assert.fail('旧轮询未被挂起'))])
      actions.length = writes.length = 0
      // Only a deadlock watchdog. Success requires completing while the old snapshot is still held.
      return await Promise.race([run(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('新会话仍在等待旧目录轮询')), 5000)
      })])
    } finally {
      clearTimeout(timer)
      poll.release()
      await pending
    }
  }
  return { host, me, peer, friend, create, open, refresh, hold, duringPoll, actions, writes, changed: () => notify() }
}

test('旧目录挂起时真人私聊与普通群只等当前创建回执，新群可立即发出第一条消息', async t => {
  const { host, peer, friend, create, open, duringPoll, actions, writes, refresh } = await fixture(t)
  const memberIds = [await friend()]
  const input = { kind: 'group', title: '校对群', memberIds, requestId: randomUUID() }
  const group = await duringPoll(async () => {
    const direct = created(await create({ kind: 'direct', memberIds }))
    assert.equal(direct.kind, 'direct')
    assert.equal((await open(direct)).data.activeId, direct.id)
    const group = created(await create(input))
    assert.equal(group.kind, 'group')
    assert.ok(group.memberIds.includes(memberIds[0]))
    assert.deepEqual(actions, ['chat.create', 'chat.create'])
    assert.equal(writes[1].requestId, input.requestId)
    assert.equal((await open(group)).data.activeId, group.id)
    const requestId = randomUUID()
    const { data } = await host.call('send', { conversationId: group.id, viewKey: group.viewKey,
      revision: group.revision, requestId, text: '第一条', background: true })
    assert.equal(data.messages.find(m => m.clientId === requestId)?.status, 'sending')
    const sent = await host.call('send.wait', { ids: [requestId] })
    assert.equal(sent.data.messages.find(m => m.clientId === requestId)?.status, 'sent')
    assert.deepEqual((await peer.sync(group.id)).map(m => m.text), ['第一条'])
    assert.equal(created(await create(input)).id, group.id)
    return group
  })
  const { data } = await refresh()
  assert.equal(data.activeId, group.id)
  assert.equal(room(data, group.id).viewKey, group.viewKey)
  assert.equal(data.conversations.filter(r => r.kind === 'group').length, 1)
})

test('对方先建的私聊可按真实回执进入，重复创建不改变会话归属', async t => {
  const { me, friend, peer, create, open, duringPoll } = await fixture(t)
  const friendId = await friend()
  await duringPoll(async () => {
    const first = await peer.call<ConversationView>('chat.create', { kind: 'direct', memberIds: [me.accountId] })
    const direct = created(await create({ kind: 'direct', memberIds: [friendId] }))
    assert.equal(direct.id, first.id)
    assert.equal(direct.ownerId, friendId)
    assert.equal((await open(direct)).data.activeId, first.id)
  })
})

test('共享智能体私聊使用真实席位，授权撤销后同号重试也不能沿用旧回执', async t => {
  const { me, friend, peer, create, refresh, duringPoll } = await fixture(t)
  const ownerId = await friend()
  const { id } = await peer.call<{ id: string }>('chat.createAgent', { name: '小雨', shared: true })
  const grant = (allow: boolean) => peer.call('chat.grantAgent', { agentId: id, accountId: me.accountId, mode: 'chat', allow })
  await grant(true)
  await refresh()
  const input = { kind: 'ai', agentIds: [id], requestId: randomUUID() }
  const chat = await duringPoll(async () => {
    const chat = created(await create(input))
    assert.equal(chat.kind, 'ai')
    assert.deepEqual(chat.agentIds, [id])
    assert.equal(chat.members?.find(m => m.accountId === ownerId)?.asAgentId, id)
    await grant(false)
    await assert.rejects(create(input), /授权|关系|权限/)
    return chat
  })
  assert.ok(!(await refresh()).data.conversations.some(r => r.id === chat.id))
})

test('项目和任务小群在旧轮询结束前取得管理员和本机目标，不向云端提交目标正文', async t => {
  const { create, duringPoll, writes, refresh } = await fixture(t)
  const goal = '仅建群设备可见的报告目标'
  const subgoal = '小群独立的校对要求'
  const { parent, child } = await duringPoll(async () => {
    const project = await create({ kind: 'project', title: '报告', goal })
    const parent = created(project)
    checkProject(project.data, parent.id, goal)
    const task = await create({ kind: 'task', title: '校对', goal: subgoal, parentId: parent.id })
    const child = created(task)
    assert.equal(child.parentId, parent.id)
    assert.notEqual(child.managerId, parent.managerId)
    checkProject(task.data, child.id, subgoal)
    assert.deepEqual(writes.map(p => p.kind), ['project', 'task'])
    assert.ok(writes.every(p => !('goal' in p)))
    return { parent, child }
  })
  const { data } = await refresh()
  checkProject(data, parent.id, goal)
  checkProject(data, child.id, subgoal)
})

for (const kind of ['project', 'task']) {
  test(kind + ' · 轮询先看到云端新群时，迟到的创建回执仍以本人填写的目标初始化', async t => {
    const { host, hold, create, changed, refresh } = await fixture(t)
    const parentId = kind === 'task' ? created(await host.call('create', { kind: 'project', title: '上级项目' })).id : undefined
    const goal = '只统计已核实的记录'
    const receipt = hold('chat.create')
    const pending = create({ kind, parentId, title: '项目标题', goal })
    try {
      await Promise.race([receipt.entered, pending.then(() => assert.fail('创建回执未被挂起'))])
      // The server has committed, but the creator has not yet learned the new ID.
      changed()
      t.mock.timers.tick(5100)
      await turn()
    } finally { receipt.release() }
    const result = await pending
    const { id } = created(result)
    checkProject(result.data, id, goal)
    checkProject((await refresh()).data, id, goal)
  })
}

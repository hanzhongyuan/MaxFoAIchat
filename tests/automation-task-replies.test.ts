import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import type { ManagerReviewDecision, ManagerReviewInput } from '../src/app/automation/contracts.ts'
import { ProjectAutomation, type Generation, type TaskTurn } from '../src/app/automation/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatAgent, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { digest } from '../src/host/config.ts'
import { Rooms } from '../src/host/rooms.ts'
import { isTaskReply, postTaskTurn } from '../src/host/task-dialogue.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, Settings } from '../src/shared/api.ts'

const question = '首批 3 件，第二批 5 件，合计多少件？'
const answer = '两批合计 8 件。'
const pass: ManagerReviewDecision = { decision: 'deliver', reason: '计算结果与原问题相符' }

async function fixture(t: TestContext, text = question, byManager = false) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'task-replies-'))
  const workspace = realpathSync.native(dir.path)
  const remote = new SqliteStore()
  let time = Date.now()
  const now = () => time
  const cloud = createCloud(remote, { auth: { now } })
  const link = { call: cloud.call, live: true }
  const sends: Input[] = [], receipts: Input[] = []
  const call: Call = async (action, input, token) => {
    if (action === 'chat.send' && input.agentId) sends.push(input)
    if (action === 'chat.receipt') receipts.push(input)
    return link.call(action, input, token)
  }
  const masterKey = randomBytes(32)
  const deviceId = randomUUID()
  const openClient = () => new SyncClient({
    call, masterKey, deviceId, now,
    openStore: id => new SqliteStore(join(workspace, digest(id).slice(0, 20) + '.sqlite')),
  })
  let client = openClient()
  const password = randomUUID()
  const user = await client.register('本机项目负责人', password)
  const worker = await client.call<ChatAgent>('chat.createAgent', { name: '核算员', role: '统计', shared: false })
  const { id } = await client.call<ConversationView>('chat.create', {
    kind: 'project', title: '库存清点', agentIds: [worker.id],
  })
  const source = await client.send(id, text, byManager ? {} : { data: { assignment: worker.id } })
  assert.equal(source.status, 'sent')
  let rooms = new Rooms(client, await client.refresh(), masterKey)
  const config: Settings = {
    workspace, notifications: false, retryCount: 3, retentionDays: 7, skillDepth: 8,
    model: { provider: 'demo', endpoint: '', model: 'test', effort: 'default', roles: ['chat'] },
  }
  const generated: Generation[] = [], reviews: ManagerReviewInput[] = [], posts: string[] = []
  const turns: TaskTurn[] = [], ids: string[] = []
  const outputs: string[] = [], decisions: ManagerReviewDecision[] = []
  const openApp = () => {
    const app: ProjectAutomation = new ProjectAutomation(client.store, {
      accountId: user.accountId, workspace, now, settings: () => config,
      ...(byManager && {
        managerCandidates: () => [{ id: worker.id, name: worker.name, role: worker.role, abilities: [] }],
        answerManager: async () => ({ assigneeId: worker.id }),
      }),
      generate: async request => { generated.push(request); return outputs.shift() ?? answer },
      canReview: () => link.live,
      reviewCandidate: async input => { reviews.push(input); return decisions.shift() ?? pass },
      post: async (group, message, agentId, clientId, replyTo) => {
        posts.push(message)
        if (!byManager) return
        const receipt = await client.send(group, message, { agentId, clientId, replyTo })
        assert.equal(receipt.status, 'sent')
        return { id: receipt.id, clientId: receipt.clientId }
      },
      postTaskTurn: async input => {
        turns.push(input)
        const assigned = app.managerAssigned(input.conversationId, input.taskId, input.sourceMessageId, input.agentId)
        return postTaskTurn(rooms, input, key => ids.push(key), assigned)
      },
    })
    app.ensure(rooms.view(rooms.room(id)), rooms.state.agents)
    return app
  }
  let app = openApp()
  t.after(async () => {
    app.stop()
    await app.idle()
    client.expire()
    remote.close()
    dir.remove()
  })
  const restart = async () => {
    app.stop()
    await app.idle()
    await client.logout()
    client = openClient()
    assert.equal((await client.login(user.username, password)).locked, false)
    rooms = new Rooms(client, await client.refresh(), masterKey)
    app = openApp()
  }
  const command = (name: string, requestId: string, fields: Input = {}) =>
    app.command('project.' + name, { conversationId: id, requestId, ...fields })
  const publish = async () => {
    if (byManager) await app.observe(id, { id: source.id, authorId: user.accountId, text })
    else await command('direct', source.id, { agentId: worker.id, text })
    await app.idle()
  }
  // Hold the room lookup before authorization, or the send response after
  // the server commit. A failed assertion must also release the pending job.
  const hold = async (action: 'chat.room' | 'chat.send', inspect: () => void | Promise<void>) => {
    const gate = Promise.withResolvers<void>()
    let waiting = false
    link.call = async (method, input, token) => {
      if (method !== action) return cloud.call(method, input, token)
      const receipt = method === 'chat.send' ? await cloud.call(method, input, token) : undefined
      waiting = true
      await gate.promise
      return method === 'chat.send' ? receipt : cloud.call(method, input, token)
    }
    const pending = publish()
    try {
      await turn()
      assert.equal(waiting, true)
      await inspect()
    } finally {
      link.call = cloud.call
      gate.resolve()
      await pending
    }
  }
  const tick = async (ms: number) => {
    time += ms
    await app.review(id)
    await app.idle()
  }
  const refresh = async () => {
    rooms.update(await client.refresh())
    app.ensure(rooms.view(rooms.room(id)), rooms.state.agents)
  }
  const history = async () => (await client.sync(id)).filter(m => m.agentId === worker.id)
  const disconnect = () => { link.call = async () => { throw new Error('CLOUD_UNAVAILABLE') } }
  const expire = () => { time = client.session.expiresAt + 1 }
  const task = () => app.view(id)!.tasks[0]
  return { get app() { return app }, get client() { return client }, get rooms() { return rooms }, now, expire, cloud, link,
    config, id, worker, source, sends, receipts, ids, turns, posts, generated, reviews, outputs, decisions, command,
    publish, hold, tick, refresh, history, disconnect, restart, task }
}

test('任务答复已被云端接收但回执丢失，再次核对原编号，不重发、不重复生成或审核', async t => {
  const f = await fixture(t)
  f.link.call = async (action, input, token) => {
    const result = await f.cloud.call(action, input, token)
    if (action === 'chat.send') throw new Error('CLOUD_RESULT_UNKNOWN')
    return result
  }
  await f.publish()
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual(f.client.outbox().map(m => [m.status, m.clientId]), [['unknown', f.ids[0]]])
  assert.equal(f.sends.length, 1)
  f.link.call = f.cloud.call
  await f.tick(999)
  assert.equal(f.receipts.length, 0)
  await f.tick(1)
  assert.deepEqual(f.receipts.map(r => r.clientId), [f.ids[0]])
  assert.deepEqual(f.client.outbox(), [])
  await f.tick(60_000)
  assert.deepEqual(f.sends.map(s => s.clientId), [f.ids[0]])
  assert.deepEqual((await f.history()).map(m => [m.replyTo, m.text, m.clientId]), [[f.source.id, answer, f.ids[0]]])
  assert.deepEqual([f.generated.length, f.reviews.length], [1, 1])
})

test('任务答复发出前断线，重开账号数据库后只恢复原执行者的已审答复', async t => {
  const f = await fixture(t)
  f.disconnect()
  await f.publish()
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.sends.length, 0)
  const first = f.turns[0]
  assert.ok(first)
  f.link.call = f.cloud.call
  await f.restart()
  f.link.live = false
  await f.tick(2_000)
  assert.equal(f.turns.length, 1)
  f.link.live = true
  await f.tick(0)
  const identity = (input: TaskTurn) => [
    input.conversationId, input.taskId, input.agentId, input.runId, input.sourceMessageId,
    input.replyMessageId, input.kind, input.text,
  ]
  assert.deepEqual(identity(f.turns[1]), identity(first))
  assert.equal(f.sends.length, 1)
  assert.deepEqual(f.client.outbox(), [])
  await f.tick(60_000)
  assert.deepEqual([f.generated.length, f.reviews.length, f.turns.length], [1, 1, 2])
  assert.deepEqual((await f.history()).map(m => [m.text, m.replyTo, m.clientId]), [[answer, f.source.id, f.ids[0]]])
})

test('一次查无回执后原件迟到，自动恢复先确认原编号，群中不产生第二条答复', async t => {
  const f = await fixture(t)
  let delayed: (() => Promise<unknown>) | undefined
  f.link.call = async (action, input, token) => {
    if (action !== 'chat.send') return f.cloud.call(action, input, token)
    delayed = () => f.cloud.call(action, input, token)
    throw new Error('CLOUD_RESULT_UNKNOWN')
  }
  await f.publish()
  assert.ok(delayed)
  f.link.call = f.cloud.call
  await f.refresh()
  assert.deepEqual(f.client.outbox().map(m => m.status), ['queued'])
  assert.equal(f.receipts.length, 1)
  await delayed()
  await f.tick(1_000)
  await f.tick(2_000)
  assert.deepEqual(f.client.outbox(), [])
  assert.deepEqual(f.sends.map(r => r.clientId), [f.ids[0]])
  assert.deepEqual((await f.history()).map(m => [m.clientId, m.text]), [[f.ids[0], answer]])
  assert.deepEqual([f.generated.length, f.reviews.length], [1, 1])
})

test('答复回执尚在途，重复项目巡检不并发投递，原请求完成后停止重试', async t => {
  const f = await fixture(t)
  await f.hold('chat.send', async () => {
    await Promise.all([f.app.review(f.id), f.app.review(f.id), f.app.review(f.id)])
    assert.equal(f.turns.length, 1)
    assert.equal(f.sends.length, 1)
  })
  await f.tick(60_000)
  assert.equal(f.turns.length, 1)
  assert.equal((await f.history()).length, 1)
  assert.deepEqual(f.client.outbox(), [])
})

for (const retries of [0, 2]) {
  test('答复断线按设置重试 ' + retries + ' 次，到限后重登不再自动发送，详情保留原结果', async t => {
    const f = await fixture(t)
    f.config.retryCount = retries
    f.disconnect()
    await f.publish()
    for (let i = 0; i < retries; i++) {
      await f.tick(1_000 * 2 ** i - 1)
      assert.equal(f.turns.length, i + 1)
      await f.tick(1)
      assert.equal(f.turns.length, i + 2)
    }
    assert.equal(f.turns.length, retries + 1)
    assert.equal(new Set(f.turns.map(input => input.runId)).size, 1)
    assert.ok(f.app.view(f.id)!.events.some(e => /尚未确认送达/.test(e.text)))
    f.link.call = f.cloud.call
    await f.restart()
    await f.tick(60_000)
    assert.equal(f.turns.length, retries + 1)
    assert.equal(f.task().text, answer)
    assert.equal(f.task().status, 'delivered')
    assert.equal(f.sends.length, 0)
    assert.deepEqual(await f.history(), [])
  })
}

test('核对原任务权限期间群成员发生变化，旧会话答复不提交，恢复后也不重发', async t => {
  const f = await fixture(t)
  await f.hold('chat.room', async () => {
    const extra = await f.client.call<ChatAgent>('chat.createAgent', { name: '另一位核算员', role: '统计', shared: false })
    const before = f.rooms.room(f.id)
    const after = await f.client.call<ConversationView>('chat.invite', {
      conversationId: f.id, agentId: extra.id, revision: before.revision, membershipId: before.membershipId,
    })
    assert.ok(after.revision > before.revision)
  })
  await f.refresh()
  await f.tick(60_000)
  assert.equal(f.turns.length, 1)
  assert.equal(f.sends.length, 0)
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual(await f.history(), [])
  const stale = await postTaskTurn(f.rooms, f.turns[0], () => assert.fail('不能为新成员登记旧答复'))
  assert.equal(stale, undefined)
})

test('群主普通消息由管理员派工，只有对应原消息、执行者和任务的分工记录能放行公开答复', async t => {
  const f = await fixture(t, '@管理员 请安排核算，' + question, true)
  await f.publish()
  const task = f.task()
  assert.equal(task.status, 'delivered')
  assert.equal(f.source.data, undefined)
  assert.equal(f.app.managerAssigned(f.id, task.id, f.source.id, f.worker.id), true)
  const published = await f.history()
  assert.deepEqual(published.filter(m => m.replyTo).map(m => [m.text, m.replyTo]), [[answer, f.source.id]])
  const other = await f.client.send(f.id, question)
  for (const change of [{ taskId: randomUUID() }, { sourceMessageId: other.id }, { agentId: randomUUID() }]) {
    const input = { ...f.turns[0], ...change, runId: randomUUID() }
    const approved = f.app.managerAssigned(f.id, input.taskId, input.sourceMessageId, input.agentId)
    assert.equal(approved, false)
    assert.equal(await postTaskTurn(f.rooms, input, () => assert.fail('无匹配分工记录'), approved), undefined)
  }
  assert.deepEqual((await f.history()).map(m => m.id), published.map(m => m.id))
})

test('两轮公开追问都核对真人回复原件，审核通过后只引用最新补充', async t => {
  const f = await fixture(t, '两批物品一共多少件？')
  const first = '请提供第一批的数量。', second = '请提供第二批的数量。'
  f.outputs.push('[[NEEDS_INPUT]]\n' + first, '[[NEEDS_INPUT]]\n' + second, '[[RESULT]]\n' + answer)
  await f.publish()
  const unrelated = await f.client.send(f.id, '原始提问的引用', { replyTo: f.source.id })
  assert.equal(isTaskReply(f.rooms, unrelated, f.source.id, f.worker.id), false)
  const supplement = async (text: string) => {
    const task = f.task()
    assert.equal(task.status, 'awaitingReply')
    assert.ok(task.questionMessageId)
    const reply = await f.client.send(f.id, text, { replyTo: task.questionMessageId })
    assert.equal(isTaskReply(f.rooms, reply, f.source.id, f.worker.id), true)
    await f.command('reply', reply.id, { taskId: task.id, version: task.version,
      expectedAssigneeId: f.worker.id, text, replyMessageId: reply.id })
    await f.app.idle()
    return reply.id
  }
  const a = await supplement('第一批 3 件。'), b = await supplement('第二批 5 件。')
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual(f.turns.map(r => [r.kind, r.sourceMessageId, r.replyMessageId]),
    [['question', f.source.id, undefined], ['question', f.source.id, a], ['answer', f.source.id, b]])
  assert.deepEqual(f.turns[2].replyChain, [a, b])
  for (const replyChain of [[unrelated.id, b], [a]]) {
    const changed = { ...f.turns[2], replyChain, runId: randomUUID() }
    const denied = await postTaskTurn(f.rooms, changed, () => assert.fail('引用链不完整时不能登记答复'))
    assert.equal(denied, undefined)
  }
  assert.deepEqual((await f.history()).map(r => [r.text, r.replyTo]), [[first, f.source.id], [second, a], [answer, b]])
  assert.equal(f.reviews.length, 1)
})

for (const byManager of [false, true]) {
  test((byManager ? '管理员' : '执行者') + '追问后在任务详情私下补充，新旧结果均不得公开，重启后仍隔离', async t => {
    const f = await fixture(t, '两批物品一共多少件？')
    const ask = '第二批实际有多少件？'
    const detail = '私下核准第二批 71 件。'
    const result = '内部清点两批合计 74 件。'
    f.outputs.push(byManager ? '第一批共 3 件，第二批数量待确认。' : '[[NEEDS_INPUT]]\n' + ask, result)
    if (byManager) f.decisions.push({ decision: 'clarify', reason: ask })
    await f.publish()
    const first = f.task()
    assert.equal(first.status, 'awaitingReply')
    const visible = byManager ? [] : [ask]
    assert.deepEqual((await f.history()).map(m => m.text), visible)
    await f.command('reply', 'private-supplement', { taskId: first.id, version: first.version,
      expectedAssigneeId: f.worker.id, text: detail })
    await f.app.idle()
    assert.equal(f.task().status, 'delivered')
    assert.equal(f.task().text, result)
    assert.ok(f.generated.at(-1)!.prompt.includes(detail))
    assert.equal(f.reviews.at(-1)!.content, result)
    await f.restart()
    await f.tick(60_000)
    assert.deepEqual((await f.history()).map(m => m.text), visible)
    assert.deepEqual(f.turns.map(m => m.text), visible)
    assert.ok(f.posts.every(message => !message.includes(detail) && !message.includes(result)))
    assert.deepEqual(f.client.outbox(), [])
  })
}

test('管理员退回错误初稿后，只允许审核通过的修订版在原群出现一次', async t => {
  const f = await fixture(t)
  f.outputs.push('两批合计 7 件。', answer)
  f.decisions.push({ decision: 'revise', reason: '合计有误，请重新加总。' }, pass)
  await f.publish()
  await f.tick(2_000)
  assert.equal(f.task().version, 'v2')
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual(f.reviews.map(r => r.version), ['v1', 'v2'])
  assert.deepEqual(f.turns.map(r => [r.runId, r.text]), [[f.generated[1].runId, answer]])
  assert.deepEqual((await f.history()).map(m => [m.replyTo, m.text]), [[f.source.id, answer]])
  assert.equal(f.sends.length, 1)
})

for (const request of ['帮我撰写一份报告，说明两批物品合计多少件？', '两批合计多少件？只在任务详情给我看，不要在群内回复。']) {
  test('文档和明确要求私下答复的指派只在详情交付 · ' + request, async t => {
    const f = await fixture(t, request)
    await f.publish()
    assert.equal(f.task().status, 'delivered')
    assert.equal(f.task().text, answer)
    await f.tick(60_000)
    assert.equal(f.ids.length, 0)
    assert.equal(f.sends.length, 0)
    assert.deepEqual(await f.history(), [])
    assert.deepEqual(f.client.outbox(), [])
  })
}

test('登录已过期时，持有旧会话和旧任务上下文的发送器不能继续发布', async t => {
  const f = await fixture(t)
  f.disconnect()
  await f.publish()
  f.link.call = f.cloud.call
  f.app.stop()
  f.expire()
  await assert.rejects(postTaskTurn(f.rooms, f.turns[0], () => assert.fail('过期后不能登记答复')),
    /AUTH_SESSION_EXPIRED|SYNC_SIGN_IN_REQUIRED/)
  assert.equal(f.sends.length, 0)
})

test('答复暂未送达即结项，重连和重新登录都不能再把已结项结果发到群里', async t => {
  const f = await fixture(t)
  f.disconnect()
  await f.publish()
  f.link.call = f.cloud.call
  const checklist = await f.command('checklist', 'inspect')
  await f.command('close', 'finish', { checklist })
  assert.equal(f.app.view(f.id)?.status, 'closed')
  await f.tick(2_000)
  await f.restart()
  await f.tick(60_000)
  assert.equal(f.turns.length, 1)
  assert.equal(f.task().text, answer)
  assert.deepEqual(await f.history(), [])
})

test('项目交接保留已审核正文，新设备不继承旧设备的群内发送许可', async t => {
  const f = await fixture(t)
  f.disconnect()
  await f.publish()
  await f.app.suspendForTransfer(f.id)
  const snapshot = JSON.parse(JSON.stringify(f.app.snapshot(f.id)))
  f.link.call = f.cloud.call
  await f.tick(60_000)
  assert.equal(f.turns.length, 1)
  const db = new SqliteStore()
  const attempted: string[] = []
  const next = new ProjectAutomation(db, {
    accountId: f.rooms.accountId, workspace: f.config.workspace, now: f.now,
    generate: async () => { attempted.push('generate'); return answer },
    reviewCandidate: async () => { attempted.push('review'); return pass },
    postTaskTurn: async () => { attempted.push('answer'); return undefined },
    post: async () => { attempted.push('post') },
  })
  try {
    next.ensure(f.rooms.view(f.rooms.room(f.id)), f.rooms.state.agents)
    next.restore(f.id, snapshot)
    next.recover(f.id)
    await next.review(f.id)
    await next.idle()
    assert.equal(next.view(f.id)?.tasks[0].text, answer)
    assert.equal(next.view(f.id)?.tasks[0].status, 'delivered')
    assert.deepEqual(attempted, [])
    assert.deepEqual(await f.history(), [])
  } finally {
    next.stop()
    await next.idle()
    db.close()
  }
})

test('公开追问后，群主在补充消息中明确要求停止公开答复，审核结果只保留在详情', async t => {
  const f = await fixture(t, '两批物品合计多少件？')
  const ask = '请提供两批物品分别有多少件。'
  f.outputs.push('[[NEEDS_INPUT]]\n' + ask, answer)
  await f.publish()
  const first = f.task()
  assert.ok(first.questionMessageId)
  const reply = await f.client.send(f.id, '第一批 3 件，第二批 5 件。结果不要发到群里，只在任务详情给我看。',
    { replyTo: first.questionMessageId })
  await f.command('reply', reply.id, { taskId: first.id, version: first.version,
    expectedAssigneeId: f.worker.id, text: reply.text, replyMessageId: reply.id })
  await f.app.idle()
  await f.tick(60_000)
  assert.equal(f.task().text, answer)
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual((await f.history()).map(m => m.text), [ask])
})

test('发送前仍在核对群权限时停止调度，本轮不得在停机后首次提交群消息', async t => {
  const f = await fixture(t)
  await f.hold('chat.room', () => {
    assert.equal(f.sends.length, 0)
    f.app.stop()
  })
  assert.equal(f.sends.length, 0)
  assert.deepEqual(await f.history(), [])
})

test('答复在核对群权限时项目已经结项，迟到的权限结果不能再放行发送', async t => {
  const f = await fixture(t)
  await f.hold('chat.room', async () => {
    const checklist = await f.command('checklist', 'check-before-close')
    await f.command('close', 'finish-before-send', { checklist })
    assert.equal(f.app.view(f.id)?.status, 'closed')
    assert.equal(f.sends.length, 0)
  })
  await f.tick(2_000)
  assert.equal(f.sends.length, 0)
  assert.deepEqual(await f.history(), [])
})

test('同一任务的发送编号不能改发别的内容，原答复仍能按编号恢复', async t => {
  const f = await fixture(t)
  f.disconnect()
  await f.publish()
  f.link.call = f.cloud.call
  const edited = { ...f.turns[0], text: '修改过的另一份答复。' }
  const ignored = await postTaskTurn(f.rooms, edited, () => assert.fail('不能登记另一份答复'))
  assert.equal(ignored, undefined)
  assert.equal(f.sends.length, 0)
  await f.tick(1_000)
  assert.deepEqual((await f.history()).map(m => [m.clientId, m.text]), [[f.ids[0], answer]])
})

test('群内已有其他真人，即使原指派和当前成员版本一致也不代发已审核答复', async t => {
  const f = await fixture(t)
  const other = new SyncClient({
    call: f.cloud.call, deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  t.after(() => other.expire())
  const guest = await other.register('项目观察员', randomUUID())
  const request = await f.client.call<{ id: string }>('chat.request', { username: guest.username })
  await other.call('chat.respond', { requestId: request.id, accept: true })
  const before = f.rooms.room(f.id)
  await f.client.call('chat.invite', {
    conversationId: f.id, accountId: guest.accountId, membershipId: before.membershipId, revision: before.revision,
    memoryHistory: true,
  })
  await f.refresh()
  const source = await f.client.send(f.id, question, { data: { assignment: f.worker.id } })
  assert.equal(source.revision, f.rooms.room(f.id).revision)
  assert.equal(f.rooms.room(f.id).memberIds.length, 2)
  await f.command('direct', source.id, { agentId: f.worker.id, text: question })
  await f.app.idle()
  await f.tick(30_000)
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.task().text, answer)
  assert.equal(f.sends.length, 0)
  assert.deepEqual((await other.sync(f.id)).map(m => m.text), [question])
})

for (const size of [4_000, 4_001]) {
  test('明确要求在群里回答时，' + size + ' 字的已审核结果' + (size === 4_000 ? '完整发送' : '只留详情'), async t => {
    const f = await fixture(t, '请在群里回答本次物品清点的完整明细。')
    const text = '计数明细。'.repeat(801).slice(0, size)
    f.outputs.push(text)
    await f.publish()
    assert.equal(f.task().text, text)
    assert.equal(f.task().status, 'delivered')
    assert.deepEqual((await f.history()).map(m => m.text.length), size === 4_000 ? [size] : [])
    assert.deepEqual(f.client.outbox(), [])
  })
}

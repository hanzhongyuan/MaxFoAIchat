import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { ProjectAutomation, type PartnerResult } from '../src/app/automation/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { AgentLink, ChatAgent, Collaboration, ConversationView } from '../src/cloud/chat/types.ts'
import { workLog } from '../src/host/config.ts'
import { HostControl } from '../src/host/control.ts'
import { Partners, delegationFor } from '../src/host/partners.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'

type Generation = Parameters<ConstructorParameters<typeof Partners>[2]['generate']>[0]
type Receive = ConstructorParameters<typeof Partners>[2]['receivePartnerResult']
const password = 'test-pass-123'
const modelId = '演示助手'

async function fixture(t: TestContext, intercept?: (invoke: Call) => Call, interceptOwner?: (invoke: Call) => Call) {
  const db = new SqliteStore()
  let offset = 0
  const now = () => Date.now() + offset
  const cloud = createCloud(db, { auth: { now } })
  const clients: SyncClient[] = []
  const workers: Partners[] = []
  t.after(() => {
    for (const worker of workers) worker.close()
    for (const client of clients) client.expire()
    db.close()
  })
  const device = (deviceId: string, call: Call = cloud.call) => {
    const client = new SyncClient({ deviceId, masterKey: randomBytes(32), call, now, openStore: () => new SqliteStore() })
    clients.push(client)
    return client
  }
  const a = device('A', interceptOwner?.(cloud.call)), b = device('B', intercept?.(cloud.call))
  await a.register('小张', password)
  const second = await b.register('陈悦', password)
  const request = await a.call<{id: string}>('chat.request', { username: second.username })
  await b.call('chat.respond', { requestId: request.id, accept: true })
  const bot = await b.call<ChatAgent>('chat.createAgent', { name: '晓衡', role: '翻译', shared: true })
  const agentId = bot.id
  const replies: Generation[] = []
  const settings: Settings = {
    workspace: 'demo', model: { provider: 'demo', model: modelId, endpoint: '', effort: 'default', roles: ['chat'] },
    notifications: true, retryCount: 3, retentionDays: 7, skillDepth: 8,
  }
  const host = async (client: SyncClient, answer = async () => '译稿', receivePartnerResult?: Receive) => {
    const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
    const partners = new Partners(client, rooms, {
      generate: async args => { replies.push(args); return answer() }, settings: () => settings, receivePartnerResult,
    })
    workers.push(partners)
    const sync = async () => {
      rooms.update(await client.refresh())
      for (const room of rooms.state.conversations) await client.sync(room.id)
    }
    return { rooms, partners, sync, refresh: async () => { await sync(); await partners.refresh() } }
  }
  const invite = async () => {
    await b.call('chat.grantAgent', { accountId: a.session.accountId, agentId, mode: 'chat', allow: true })
    return a.call<ConversationView>('chat.create', { kind: 'ai', agentIds: [agentId] })
  }
  const assign = async (receive?: Receive, duration: Collaboration['duration'] = 'once') => {
    const project = await a.call<ConversationView>('chat.create', { kind: 'project', title: '年报' })
    const task = await a.call<ConversationView>('chat.create', { kind: 'task', title: '英文', parentId: project.id })
    const conversationId = task.id
    await a.send(conversationId, '加入前的旧记录不作模型输入')
    // These cases exercise the guest's local generator, including its model overrides.
    const terms = { taskId: 'translation', materialVersion: 'annual-v1', modelId, payerId: b.session.accountId }
    const { id } = await a.call<Collaboration>('chat.requestCollaboration', {
      ...terms, conversationId, revision: task.revision, agentId, expiresAt: Date.now() + 600_000, duration,
    })
    await a.call('chat.authorize', { id, approvals: { invite: true, memoryHistory: true, materials: true } })
    await b.call('chat.authorize', { id, approvals: { cooperate: true, payment: true } })
    await a.call('chat.activate', { id })
    const owner = await host(a, undefined, receive)
    await owner.sync()
    const send = (text: string) => owner.rooms.send({ conversationId, agentId, text, requestId: randomUUID() }, false)
    return { owner, conversationId, project, delegation: { grantId: id, ...terms }, send }
  }
  return { a, b, second, agentId, device, replies, settings, host, invite, assign, advance: (ms: number) => { offset += ms } }
}

test('获准的真人对话仅由所属设备在原会话回复，并发拉取与重开不重复', async t => {
  const { a, b, host, agentId, invite, replies } = await fixture(t)
  const room = await invite()
  const question = await a.send(room.id, '有空吗')
  const owner = await host(a)
  await owner.refresh()
  assert.equal(replies.length, 0)
  const guest = await host(b)
  await guest.sync()
  await Promise.all([guest.partners.refresh(), guest.partners.refresh()])
  assert.equal(replies.length, 1, JSON.stringify(workLog(b.store)))
  const { requestId, ...request } = replies[0]
  assert.ok(requestId)
  assert.deepEqual(request, { actorId: agentId, scopeId: room.id, prompt: question.text, isolated: true })
  const messages = await a.sync(room.id)
  assert.equal(messages.length, 2)
  const result = messages[1]
  assert.equal(result.replyTo, question.id)
  assert.equal(result.agentId, agentId)
  assert.equal(result.senderId, b.session.accountId)
  assert.equal(result.text, '译稿')
  guest.partners.close()
  const reopened = await host(b)
  await reopened.refresh()
  assert.equal(replies.length, 1)
})

test('好友智能体获准互聊，不响应回复、不串入任务参数或触发自动对答循环', async t => {
  const { a, b, agentId, host, replies } = await fixture(t)
  const local = await a.call<ChatAgent>('chat.createAgent', { name: '小程', role: '写作', shared: true })
  const link = await a.call<AgentLink>('chat.requestAgent', { fromAgentId: local.id, toAgentId: agentId })
  await b.call('chat.respondAgent', { linkId: link.id, accept: true })
  const room = await a.call<ConversationView>('chat.create', { kind: 'agent', agentIds: [local.id, agentId] })
  const first = await host(a), second = await host(b)
  const message = await first.rooms.send({ conversationId: room.id, text: '你是做什么的', requestId: randomUUID() }, false)
  await second.refresh()
  await first.refresh()
  await second.refresh()
  assert.equal(replies.length, 1, JSON.stringify(workLog(b.store)))
  assert.equal(replies[0].taskId, undefined)
  assert.equal(replies[0].actorId, agentId)
  assert.equal(a.messages(room.id)[1].replyTo, message.id)
  await a.send(room.id, '不会触发委派', { agentId: local.id, data: { assignment: agentId } })
  await second.refresh()
  assert.equal(replies.length, 1)
  await second.rooms.send({ conversationId: room.id, text: '反向提问', requestId: randomUUID() }, false)
  await first.refresh()
  assert.equal(replies[1].actorId, local.id)
})

test('外部任务仅执行有完整授权的派工原文，同一任务的第二次点名不重复执行', async t => {
  const { a, b, agentId, host, assign, replies } = await fixture(t)
  const { owner, conversationId, delegation, send } = await assign()
  const room = owner.rooms.room(conversationId)
  assert.deepEqual(delegationFor(owner.rooms.state, room, agentId), delegation)
  await assert.rejects(owner.rooms.send({ conversationId, requestId: randomUUID(), agentId, text: '附原件',
    attachment: { name: 'private.txt', base64: 'YQ==' } }, false), /移除附件/)
  await a.send(conversationId, '普通聊天')
  await a.send(conversationId, '缺少条款', { data: { assignment: agentId } })
  await a.send(conversationId, '错误版本', { data: { assignment: agentId,
    delegation: { ...delegation, materialVersion: 'annual-v2' } } })
  const assigned = await send('请翻译已授权的一句话')
  assert.deepEqual(assigned.data, { assignment: agentId, delegation })
  await assert.rejects(owner.partners.delegate({ ...assigned, text: '替换原文' }, agentId), /委托依据/)
  await owner.partners.delegate(assigned, agentId)
  await owner.partners.delegate(assigned, agentId)
  assert.equal(workLog(a.store).filter(row => row.action === '外部协作').length, 1)
  await owner.refresh()
  assert.equal(replies.length, 0)
  const guest = await host(b)
  await guest.refresh()
  assert.equal(replies.length, 1, JSON.stringify(workLog(b.store)))
  assert.equal(replies[0].prompt, assigned.text)
  assert.equal(replies[0].isolated, true)
  assert.match(replies[0].taskId!, /^partner\./)
  const answer = (await a.sync(conversationId)).at(-1)!
  assert.equal(answer.replyTo, assigned.id)
  assert.deepEqual(answer.data, { type: 'partner.result', ...delegation })
  await assert.rejects(guest.rooms.send({ conversationId, agentId, text: '再委派', requestId: randomUUID() }, false), /转派/)
  await send('重复派工')
  await guest.refresh()
  assert.equal(replies.length, 1)
  await a.call('chat.finish', { id: delegation.grantId })
  await guest.refresh()
  assert.throws(() => guest.rooms.room(conversationId), /可见范围/)
})

test('同账号两个已解锁设备同时接单，只有当前持有设备可调用一次', async t => {
  const { a, b, second, host, invite, device, replies } = await fixture(t)
  const other = device('C')
  await other.login(second.username, password)
  await other.unlockHistory(second.recoveryKey!)
  const room = await invite()
  await a.send(room.id, '由谁回复')
  const one = await host(b), two = await host(other)
  await Promise.all([one.sync(), two.sync()])
  await Promise.all([one.partners.refresh(), two.partners.refresh()])
  assert.equal(replies.length, 1)
  const messages = await a.sync(room.id)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].senderId, second.accountId)
})

test('模型以实际岗位覆盖值为准，工作记录不带原文', async t => {
  const { b, assign, settings, host, replies } = await fixture(t)
  const { send } = await assign()
  const sensitive = '这是只交给本次翻译的句子'
  await send(sensitive)
  settings.model.overrides = { chat: { model: '不同的模型', effort: 'high' } }
  const guest = await host(b)
  await guest.refresh()
  assert.equal(replies.length, 0)
  assert.match(workLog(b.store)[0].status, /本机模型/)
  assert.equal(JSON.stringify(workLog(b.store)).includes(sensitive), false)
})

test('模型返回前授权被撤销，候选不上传且不重新生成', async t => {
  const { a, b, assign, host, replies } = await fixture(t)
  const { conversationId, delegation, send } = await assign()
  await send('仅在有效期内核对')
  const guest = await host(b, async () => {
    await a.call('chat.revoke', { id: delegation.grantId })
    return '不可发送'
  })
  await guest.refresh()
  await guest.refresh()
  assert.equal(replies.length, 1)
  assert.equal((await a.sync(conversationId)).some(m => m.text === '不可发送'), false)
  assert.equal(b.outbox().length, 0)
  assert.match(workLog(b.store)[0].status, /未发送/)
})

test('父项目已经要求暂停时，远程端不能按旧授权生成结果', async t => {
  const { a, b, assign, host, replies } = await fixture(t)
  const { project, send } = await assign()
  await send('准备翻译')
  await a.call('control.pause', { projectId: project.id, expectedRevision: 0, requestId: randomUUID() })
  const guest = await host(b)
  await guest.refresh()
  assert.equal(replies.length, 0)
  assert.match(workLog(b.store)[0].status, /待核对/)
})

test('认领已提交但响应丢失，不擅自继续或再次认领', async t => {
  let claims = 0
  const { a, b, host, invite, replies } = await fixture(t, invoke => async (action, data, token) => {
    const result = await invoke(action, data, token)
    if (action === 'chat.claimPartner') {
      claims++
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  })
  const room = await invite()
  await a.send(room.id, '核对请求')
  const guest = await host(b)
  await guest.refresh()
  guest.partners.close()
  await (await host(b)).refresh()
  assert.equal(claims, 1)
  assert.equal(replies.length, 0)
  assert.match(workLog(b.store)[0].status, /待核对/)
})

test('回复已经送达但回执丢失，重连只对账，不重新生成和发送', async t => {
  let sends = 0
  const { a, b, host, invite, replies } = await fixture(t, invoke => async (action, data, token) => {
    const result = await invoke(action, data, token)
    if (action === 'chat.send') {
      sends++
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  })
  const room = await invite()
  const original = await a.send(room.id, '候选')
  const guest = await host(b)
  await guest.refresh()
  await guest.refresh()
  const messages = await a.sync(room.id)
  assert.equal(sends, 1)
  assert.equal(replies.length, 1)
  assert.equal(messages.filter(m => m.replyTo === original.id).length, 1)
  assert.equal(b.outbox().length, 0)
})

test('关闭期间完成的生成不主动发送，重开也不重复调用', async t => {
  const { a, b, host, invite, replies } = await fixture(t)
  const room = await invite()
  await a.send(room.id, '给出答复')
  const guest = await host(b, async () => { guest.partners.close(); return '失效结果' })
  await guest.refresh()
  await (await host(b)).refresh()
  assert.equal(replies.length, 1)
  assert.equal((await a.sync(room.id)).length, 1)
})

test('同一台受信设备空闲后可以继续，主动撤销执行权以后不可自行重获', async t => {
  const { a, b, host, invite, agentId, advance, replies } = await fixture(t)
  const room = await invite()
  const guest = await host(b)
  await a.send(room.id, '第一次')
  await guest.refresh()
  advance(6 * 60_000)
  await a.send(room.id, '空闲后继续')
  await guest.refresh()
  assert.equal(replies.length, 2)
  const held = await b.call<{fence: number}>('control.status', { agentId })
  assert.equal(held.fence, 2)
  await b.call('control.revokeLease', { agentId, expectedFence: held.fence, requestId: randomUUID() })
  await a.send(room.id, '撤销后的请求')
  await guest.refresh()
  assert.equal(replies.length, 2)
  assert.match(workLog(b.store)[0].status, /执行设备/)
})

test('本机对话和他人的协作请求不混用，已手工回复的原消息不自动再答', async t => {
  const { a, b, host, invite, agentId, replies } = await fixture(t)
  const room = await invite()
  const original = await a.send(room.id, '旧请求')
  await b.sync(room.id)
  await b.send(room.id, '已经答复', { agentId, replyTo: original.id })
  const guest = await host(b)
  await guest.refresh()
  assert.equal(replies.length, 0)
  await a.send(room.id, '新请求')
  await guest.refresh()
  assert.equal(replies.length, 1)
  assert.equal(replies[0].prompt, '新请求')
})

test('执行过程中岗位设置改变，不跨模型发布旧候选', async t => {
  const { a, b, host, invite, replies, settings } = await fixture(t)
  const room = await invite()
  await a.send(room.id, '模型确认')
  const guest = await host(b, async () => {
    settings.model.effort = 'high'
    return '之前配置下的结果'
  })
  await guest.refresh()
  assert.equal(replies.length, 1)
  assert.equal((await a.sync(room.id)).length, 1)
  assert.equal(b.outbox().length, 0)
  assert.match(workLog(b.store)[0].status, /模型已经变化/)
})

test('真实跨账号委托经调度端入账、群主验收，结束回执丢失只做对账，长期合作意愿保留', async t => {
  let finishes = 0
  const { a, b, assign, host, agentId, replies } = await fixture(t, undefined, invoke => async (action, input, token) => {
    const result = await invoke(action, input, token)
    if (action === 'chat.finish' && ++finishes === 1) throw new Error('CLOUD_RESULT_UNKNOWN')
    return result
  })
  let app: ProjectAutomation
  const seen: PartnerResult[] = []
  const { owner, conversationId, project, send, delegation } = await assign(async result => {
    seen.push(result)
    return app.receivePartnerResult(result)
  }, 'longTerm')
  const { rooms, partners } = owner
  const control = new HostControl(a, rooms, {
    snapshot: key => app.snapshot(key), restore: (key, packet, digest) => app.restore(key, packet, digest),
    suspendForTransfer: key => app.suspendForTransfer(key), recover: key => app.recover(key),
  })
  app = new ProjectAutomation(a.store, {
    accountId: a.session.accountId, workspace: 'demo',
    partnerGrant: (id, grantId) => partners.partnerGrant(id, grantId),
    finishPartner: (id, grantId) => partners.finishPartner(id, grantId),
    authorize: (id, kind) => control.authorize(id, kind),
    generate: async () => { throw new Error('禁止在群主设备执行外部智能体') },
    post: async (id, text, actor, clientId) => {
      const room = rooms.room(id)
      await a.send(id, text, { agentId: actor ?? room.managerId, clientId, expectedRevision: room.revision })
    },
  })
  t.after(() => { app.stop(); control.close() })
  for (const id of [project.id, conversationId]) app.ensure(rooms.view(rooms.room(id)), rooms.state.agents)
  await control.refresh()
  const original = await send('请翻译本期收入')
  await partners.delegate(original, agentId)
  const guest = await host(b, async () => 'Current period revenue')
  await guest.refresh()
  await owner.sync()
  await Promise.all([partners.refresh(), partners.refresh()])
  await owner.refresh()
  assert.equal(replies.length, 1)
  assert.equal(seen.length, 1, JSON.stringify(workLog(a.store)))
  const submission = seen[0]
  assert.equal(submission.requestId, original.id)
  assert.equal(submission.replyId, a.messages(conversationId).find(m => m.replyTo === original.id)?.id)
  assert.equal(submission.title, original.text)
  assert.equal(submission.agentName, '晓衡@陈悦')
  assert.equal(submission.grant.id, delegation.grantId)
  const tasks = app.view(conversationId)!.tasks
  assert.equal(tasks.length, 1, JSON.stringify(workLog(a.store)))
  const task = tasks[0]
  assert.equal(task.status, 'submitted')
  assert.equal(task.assigneeId, agentId)
  assert.equal(task.text, 'Current period revenue')
  assert.equal(finishes, 0)
  assert.equal((await partners.partnerGrant(conversationId, delegation.grantId))?.status, 'active')
  const accept = { conversationId, taskId: task.id, version: task.version, requestId: randomUUID() }
  await app.command('project.accept', accept)
  assert.equal(finishes, 1)
  assert.equal(app.view(conversationId)!.tasks[0].reason, '已验收，协作结束待核对')
  await app.review(conversationId)
  await app.command('project.accept', accept)
  assert.equal(finishes, 1)
  assert.equal(app.view(conversationId)!.tasks[0].status, 'accepted')
  assert.equal(await partners.partnerGrant(conversationId, delegation.grantId), undefined)
  await guest.refresh()
  assert.throws(() => guest.rooms.room(conversationId), /可见范围/)
  await owner.refresh()
  assert.equal(seen.length, 1)
  const next = await a.call<Collaboration>('chat.requestCollaboration', {
    conversationId, agentId, taskId: 'new-month', modelId, materialVersion: 'annual-v2', payerId: b.session.accountId,
    revision: rooms.room(conversationId).revision, expiresAt: Date.now() + 60_000, duration: 'once',
  })
  assert.equal(next.standingId, delegation.grantId)
  assert.deepEqual(next.approvals, { invite: false, cooperate: true, memoryHistory: false, materials: false, payment: false })
})

test('真实受托人发出的普通答复即使声明完全相同的条款，也不能替代认领回执', async t => {
  const { b, assign, agentId } = await fixture(t)
  const seen: PartnerResult[] = []
  const { owner, conversationId, send, delegation } = await assign(async result => {
    seen.push(result)
    return { taskId: result.grant.taskId, version: 'v1' }
  })
  const original = await send('只核对授权条款')
  await owner.partners.delegate(original, agentId)
  await b.sync(conversationId)
  await b.send(conversationId, '手工答复', {
    agentId, replyTo: original.id, data: { type: 'partner.result', ...delegation },
  })
  await owner.refresh()
  assert.equal(seen.length, 0)
})

test('云端认领成功仍须逐项核对密文内的授权条款，版本不符不入账', async t => {
  const { b, assign, agentId } = await fixture(t)
  const seen: PartnerResult[] = []
  const { owner, conversationId, send, delegation } = await assign(async result => {
    seen.push(result)
    return { taskId: result.grant.taskId, version: 'v1' }
  })
  const original = await send('材料版本核对')
  await owner.partners.delegate(original, agentId)
  const room = (await b.refresh()).conversations.find(r => r.id === conversationId)!
  await b.sync(conversationId)
  const lease = await b.call<{fence:number}>('control.acquire', {
    agentId, requestId: randomUUID(), expectedFence: 0, confirmed: true,
  })
  const command = { ...delegation, conversationId, messageId: original.id, agentId, revision: room.revision }
  assert.deepEqual(await b.call('chat.claimPartner', {
    ...command, membershipId: room.membershipId, fence: lease.fence,
  }), { claimed: true })
  const reply = await b.send(conversationId, '错误版本的材料', {
    agentId, replyTo: original.id, data: { type: 'partner.result', ...delegation, materialVersion: 'annual-v2' },
  })
  await owner.refresh()
  const { taskId, payerId, materialVersion, modelId: model, ...ref } = command
  assert.deepEqual(await owner.rooms.client.call('chat.partnerReceipt', {
    ...ref, membershipId: owner.rooms.room(conversationId).membershipId, replyId: reply.id,
  }), { valid: true })
  assert.equal(seen.length, 0)
})

test('本机缺失派工回执可按已签名原文恢复，调度端稍后接管只移交编号且不重复入账', async t => {
  const { a, b, assign, host } = await fixture(t)
  const seen: PartnerResult[] = []
  const accept = async (result: PartnerResult) => {
    seen.push(result)
    if (seen.length === 1) throw new Error('本机调度资格暂不可用')
    return { taskId: result.grant.taskId, version: 'v1' }
  }
  const { owner, conversationId, send } = await assign(accept)
  const original = await send('翻译一份外部摘录')
  await owner.refresh()
  const guest = await host(b, async () => '外部候选文本')
  await guest.refresh()
  await owner.refresh()
  assert.equal(seen.length, 1)
  assert.equal(a.store.entries('app.partners.sent').length, 0)
  assert.equal(a.store.entries('app.partners.received').length, 0)
  owner.partners.close()
  const restored = await host(a, undefined, accept)
  await restored.refresh()
  await restored.refresh()
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0], seen[1])
  assert.equal(seen[1].requestId, original.id)
  assert.equal(seen[1].title, original.text)
  assert.equal(seen[1].text, '外部候选文本')
  const rows = a.store.entries('app.partners.received')
  assert.equal(rows.length, 1)
  assert.equal(JSON.stringify([rows, workLog(a.store)]).includes('外部候选文本'), false)
  assert.equal(JSON.stringify([rows, workLog(a.store)]).includes(original.text), false)
  assert.equal(workLog(a.store).filter(row => row.status === '已收到候选，等待项目审核').length, 1)
  assert.equal((await a.sync(conversationId)).filter(m => m.replyTo === original.id).length, 1)
})

test('验收授权按最新小群和委托方复核，不得用其他群或受托人身份结束协作', async t => {
  const { a, b, assign, host } = await fixture(t)
  const { owner, conversationId, delegation, project } = await assign()
  const other = await host(b)
  const { grantId } = delegation
  assert.equal(await owner.partners.partnerGrant(project.id, grantId), undefined)
  assert.equal(await other.partners.partnerGrant(conversationId, grantId), undefined)
  await assert.rejects(owner.partners.finishPartner(project.id, grantId), /小群与派工方/)
  await assert.rejects(other.partners.finishPartner(conversationId, grantId), /小群与派工方/)
  assert.equal((await owner.partners.partnerGrant(conversationId, grantId))?.status, 'active')
  await b.call('chat.revoke', { id: grantId })
  assert.equal(await owner.partners.partnerGrant(conversationId, grantId), undefined)
  await owner.partners.finishPartner(conversationId, grantId)
  assert.equal((await a.refresh()).collaborations.find(g => g.id === grantId)?.status, 'revoked')
})

test('核实回执时若别的成员加入，按新小群版本重核原授权，合法候选不会丢失', async t => {
  let newcomer = ''
  let receipts = 0
  const { a, b, assign, host } = await fixture(t, undefined, invoke => async (action, input, token) => {
    if (action === 'chat.partnerReceipt' && ++receipts === 1) {
      await invoke('chat.invite', {
        conversationId: input.conversationId, revision: input.revision, agentId: newcomer,
      }, token)
    }
    return invoke(action, input, token)
  })
  newcomer = (await a.call<ChatAgent>('chat.createAgent', { name: '新成员', role: '查验' })).id
  const seen: PartnerResult[] = []
  const { owner, send } = await assign(async result => {
    seen.push(result)
    return { taskId: result.grant.taskId, version: 'v1' }
  })
  const original = await send('第一章附录')
  const guest = await host(b)
  await guest.refresh()
  await owner.refresh()
  assert.equal(seen.length, 0)
  await owner.refresh()
  assert.equal(receipts, 2)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].requestId, original.id)
})

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ChatAgent, ChatRequest, Collaboration, ConversationView } from '../src/cloud/chat/index.ts'
import { handleControl, type ControlStatus, type Grant } from '../src/cloud/control/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { AgentManager, RoleManager, type RoleChange, type RoleProbe } from '../src/harness/roles/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('T64 · 复制后撤销原件授权，个人副本继续工作，同群管理岗位换任后仅现任可处理原待办', async t => {
  const db = new SqliteStore()
  const instant = Date.now()
  const now = () => instant
  const expiresAt = instant + 600_000
  const cloud = createCloud(db, { auth: { now } })
  const device = (call: Call = cloud.call) => new SyncClient({
    deviceId: randomUUID(), masterKey: randomBytes(32), call, now, openStore: () => new SqliteStore(),
  })
  const user = device()
  // Revoke after the client has signed the original's reply, before the server accepts it.
  let onReply: (() => Promise<void>) | undefined
  const author = device(async (action, input, token) => {
    if (action === 'chat.send' && input.replyTo && onReply) {
      await onReply()
      onReply = undefined
    }
    return cloud.call(action, input, token)
  })
  t.after(() => { author.expire(); user.expire(); db.close() })
  const { accountId, deviceId } = await user.register('项目群主', randomUUID())
  const publisher = await author.register('分享者', randomUUID())
  const request = await user.call<ChatRequest>('chat.request', { username: publisher.username })
  await author.call('chat.respond', { requestId: request.id, accept: true })
  const source = await author.call<ChatAgent>('chat.createAgent', {
    name: '晓衡', role: '翻译', shared: true, templateId: 'english-v1',
  })
  const agentId = source.id
  const permit = (mode: 'copy' | 'chat', allow: boolean) =>
    author.call('chat.grantAgent', { accountId, agentId, mode, allow })
  const chat = (id: string) => user.call<ConversationView>('chat.create', { kind: 'ai', agentIds: [id] })
  await permit('chat', true)
  const shared = await chat(agentId)
  await user.send(shared.id, '只在原会话中保留')
  await permit('copy', true)
  const copy = await user.call<ChatAgent>('chat.copyAgent', { agentId })
  assert.notEqual(copy.id, agentId)
  assert.equal(copy.ownerId, accountId)
  assert.equal(copy.shared, false)
  assert.equal(copy.templateId, source.templateId)
  const personal = await chat(copy.id)
  assert.deepEqual(personal.memberIds, [accountId])
  assert.deepEqual(await user.sync(personal.id), [])
  const question = await user.send(personal.id, '校对个人稿')
  const agents = new AgentManager(user.store, { accountId, deviceId })
  agents.create({ id: copy.id, name: copy.name, role: copy.role, modelRef: 'personal-test' })
  const route = { actorId: accountId, channel: 'ai', spaceId: personal.id, purpose: '校对' }
  const binding = agents.bind(route, copy.id)
  const start = (requestId: string) => agents.wake({ ...route, requestId, routeRevision: binding.revision })
  const personalWork = start(question.id)

  const project = await user.call<ConversationView>('chat.create', { kind: 'project', title: '年报' })
  const task = await user.call<ConversationView>('chat.create', { kind: 'task', parentId: project.id, title: '翻译' })
  const terms = { taskId: 'chapter-3', materialVersion: 'v1', modelId: 'translation-test', payerId: accountId }
  const scope = { agentId, conversationId: task.id }
  const { id } = await user.call<Collaboration>('chat.requestCollaboration', {
    ...scope, ...terms, revision: task.revision, expiresAt,
  })
  await author.call('chat.authorize', { id, approvals: { cooperate: true } })
  await user.call('chat.authorize', { id, approvals: { invite: true, memoryHistory: true, materials: true, payment: true } })
  await user.call('chat.activate', { id })
  const room = await author.call<ConversationView>('chat.room', { conversationId: task.id })
  const delegation = { ...terms, grantId: id }
  const message = await user.send(task.id, '翻译第三章', { data: { assignment: agentId, delegation } })
  const queued = await user.send(task.id, '尚未认领的第二条请求', { data: { assignment: agentId, delegation } })
  const projectId = project.id
  const acquire = () => ({ requestId: randomUUID(), expectedFence: 0, confirmed: true })
  const holder = await user.call<ControlStatus>('control.acquire', { ...acquire(), projectId })
  const lease = await author.call<ControlStatus>('control.acquire', { ...acquire(), agentId })
  const claim = {
    ...scope, ...delegation, membershipId: room.membershipId, revision: room.revision,
    messageId: message.id, fence: lease.fence,
  }
  assert.deepEqual(await author.call('chat.claimPartner', claim), { claimed: true })

  // The test wires the task's real manager ID to a local role and a live, limited project grant.
  const roleId = task.managerId
  assert.ok(roleId && roleId !== agentId && roleId !== copy.id)
  const management = { projectId, objectId: task.id, purpose: '跟踪进度' }
  const permission = await user.call<Grant>('control.grant', {
    ...management, expectedRevision: holder.revision, deviceId, requestId: randomUUID(), rights: ['dispatch'], expiresAt,
  })
  const check = { ...management, grantId: permission.grantId, action: 'dispatch' }
  const principal = await cloud.authenticate(user.session.token)
  const definition = {
    roleId, purpose: management.purpose, contract: 'manager@1', implementation: 'first', version: '1',
    publisher: 'test', artifactDigest: 'first-test', schemaVersions: ['work@1'], capabilities: ['dispatch'],
  }
  const workId = terms.taskId
  const roles: RoleManager = new RoleManager(user.store, {
    accountId, now,
    readyToReplace: old => roles.snapshot(old).records.some(r =>
      r.scopeId === task.id && r.id === workId && r.kind === 'wait' && r.bodyRef === message.id),
    environment: () => {
      handleControl(db, 'control.check', {
        projectId, fence: holder.fence, expectedRevision: holder.revision,
      }, principal, undefined, now)
      const result = handleControl(db, 'control.checkGrant', check, principal, undefined, now) as { allowed: boolean }
      return { trusted: result.allowed, contract: definition.contract, purpose: management.purpose,
        capabilities: permission.rights, dependencies: {}, permissionRevision: permission.grantId }
    },
  })
  const probe: RoleProbe = { start: () => true, verify: snapshot => snapshot.records }
  const first = await roles.activate(roleId, roles.prepare(definition).bindingId, probe)
  const waiting = { scopeId: task.id, kind: 'wait', schemaVersion: 'work@1', bodyRef: message.id } as const
  roles.commit(first, 'track', [{ id: workId, kind: 'set', expectedRevision: 0, record: waiting }])

  await permit('copy', false)
  await assert.rejects(user.call('chat.copyAgent', { agentId }), /CHAT_FORBIDDEN/)
  await permit('chat', false)
  await assert.rejects(chat(agentId), /CHAT_FORBIDDEN/)
  await assert.rejects(user.sync(shared.id), /CHAT_FORBIDDEN/)
  assert.deepEqual(await author.call('chat.checkPartner', claim), { valid: true })
  onReply = async () => {
    const revoked = await author.call<Collaboration>('chat.revoke', { id })
    assert.equal(revoked.status, 'revoked')
  }
  await assert.rejects(author.send(task.id, '撤权前生成的旧结果', { agentId, replyTo: message.id }), /CHAT_FORBIDDEN/)
  assert.equal(onReply, undefined)
  assert.deepEqual(await author.call('chat.checkPartner', claim), { valid: false })
  await assert.rejects(author.call('chat.claimPartner', { ...claim, messageId: queued.id }), /CHAT_FORBIDDEN/)
  await assert.rejects(user.call('chat.activate', { id }), /CHAT_GRANT_STALE/)
  assert.deepEqual((await user.sync(task.id)).map(m => m.id), [message.id, queued.id])
  assert.deepEqual(await author.call('control.status', { agentId }), lease)

  const candidate = roles.prepare({ ...definition, implementation: 'second', artifactDigest: 'second-test' })
  await assert.rejects(roles.activate(roleId, candidate.bindingId, { ...probe, verify: () => [] }), /Incomplete role handoff/)
  assert.deepEqual(roles.active(roleId), first)
  const current = await roles.activate(roleId, candidate.bindingId, probe)
  assert.equal(current.generation, first.generation + 1)
  assert.notEqual(current.bindingId, first.bindingId)
  const complete: RoleChange[] = [{ id: workId, kind: 'consume', expectedRevision: 1, proofRef: id }]
  assert.throws(() => roles.commit(first, 'review', complete), /Stale role writer/)
  assert.throws(() => roles.commit(current, 'move', [{
    id: workId, kind: 'set', expectedRevision: 1, record: { ...waiting, scopeId: projectId },
  }]), /Record identity changed/)
  await assert.rejects(user.call('control.checkGrant', { ...check, action: 'send' }), /CONTROL_GRANT_REVOKED/)
  await assert.rejects(user.call('control.checkGrant', { ...check, objectId: projectId }), /CONTROL_GRANT_REVOKED/)
  assert.deepEqual(roles.commit(current, 'review', complete), { position: 2, duplicate: false })
  assert.deepEqual(roles.commit(current, 'review', complete), { position: 2, duplicate: true })
  assert.throws(() => roles.commit(first, 'review', complete), /Stale role writer/)
  const [record] = roles.snapshot(current).records
  assert.equal(record.scopeId, task.id)
  assert.equal(record.state, 'consumed')
  assert.equal(record.proofRef, id)
  await user.call('control.revokeGrant', { projectId, grantId: permission.grantId, requestId: randomUUID() })
  assert.throws(() => roles.commit(current, 'review', complete), /CONTROL_GRANT_REVOKED/)

  assert.equal(agents.advance(personalWork, 'done').work.agentId, copy.id)
  await user.send(personal.id, '个人稿校对完毕', { agentId: copy.id, replyTo: question.id })
  const next = await user.send(personal.id, '校对下一页')
  assert.equal(agents.advance(start(next.id), 'done').work.state, 'done')
  assert.deepEqual((await user.sync(personal.id)).map(m => m.text), ['校对个人稿', '个人稿校对完毕', '校对下一页'])
  await assert.rejects(author.sync(personal.id), /CHAT_FORBIDDEN/)
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectService } from '../src/app/projects/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import type { ControlStatus } from '../src/cloud/control/index.ts'
import { bucket, context } from '../src/cloud/control/state.ts'
import { createCloud } from '../src/cloud/index.ts'
import { digest, initialState, installation } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, ProjectReceiptView } from '../src/shared/api.ts'

async function fixture(t: TestContext) {
  const home = mkdtempDisposableSync(join(tmpdir(), 'maxfo-receipts-'))
  const db = new SqliteStore()
  let offset = 0
  const now = () => Date.now() + offset
  const cloud = createCloud(db, { auth: { now } })
  const calls: { action: string, input: Input }[] = []
  const network = { loseReply: false, extra: false, beforeSave: undefined as (() => Promise<void>) | undefined }
  const call: Call = async (action, input, token) => {
    if (action.startsWith('control.') || action === 'chat.send') calls.push({ action, input })
    if (action === 'control.receipt' && network.beforeSave) {
      const hook = network.beforeSave
      network.beforeSave = undefined
      await hook()
    }
    const result = await cloud.call(action, input, token)
    if (action === 'control.receipt' && network.loseReply) {
      network.loseReply = false
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    if (action === 'control.receiptDetails' && network.extra && Array.isArray(result)) {
      return result.map(row => ({ ...row, extra: '不应交给界面的字段' }))
    }
    return result
  }
  const devices: SyncClient[] = []
  const desks: Desk[] = []
  let models = 0
  function device(name: string) {
    const config = installation(join(home.path, name), 'embedded')
    config.modelPort = { fetch: async () => { models++; throw new Error('不允许模型代核对') } }
    const client = new SyncClient({ call, openStore: () => new SqliteStore(),
      deviceId: config.deviceId, masterKey: config.master })
    devices.push(client)
    return { client, start: async () => {
      const desk = new Desk(client, config)
      desks.push(desk)
      await desk.start()
      return desk
    } }
  }
  t.after(async () => {
    for (const desk of desks) await desk.close()
    for (const client of devices) client.expire()
    db.close()
    home.remove()
  })
  const owner = device('owner')
  const client = owner.client
  const password = randomUUID()
  const account = await client.register('回执核对人', password)
  const successor = async () => {
    const next = device('successor')
    await next.client.login(account.username, password)
    await next.client.unlockHistory(account.recoveryKey!)
    return next
  }
  const { id: agentId } = await client.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '校对', shared: false,
  })
  const create = (title: string, parentId?: string) => client.call<ConversationView>('chat.create', {
    requestId: randomUUID(), title, kind: parentId ? 'task' : 'project', memberIds: [], agentIds: [agentId],
    ...(parentId && { parentId }),
  })
  const { id: root } = await create('年报')
  const { id: child } = await create('译文', root)
  const { id: other } = await create('无关项目')
  async function reserve(projectId: string, release = true) {
    let status = await client.call<ControlStatus>('control.status', { projectId })
    if (!status.fence) status = await client.call<ControlStatus>('control.acquire', {
      projectId, confirmed: true, requestId: randomUUID(), expectedFence: 0,
    })
    const op = {
      projectId, fence: status.fence, expectedRevision: status.revision, actorDeviceId: client.session.deviceId,
      confirmed: true, recoverable: true, expiresAt: now() + 120_000,
      decisionId: randomUUID(), attemptId: randomUUID(), operationId: randomUUID(),
      approvalId: randomUUID(), effectId: randomUUID(), purpose: '内部用途', objectId: '文件名不投影',
      action: 'send', recipientId: '原收件人甲', endpointId: '原服务终端乙', inputVersion: '原件 v2',
      contentHash: digest('原稿正文不进核对界面'), parametersHash: digest('其他参数'),
    }
    await client.call('control.approve', op)
    await client.call('control.prepare', op)
    if (release) assert.equal((await client.call<{ maySend: boolean }>('control.release', op)).maySend, true)
    return op
  }
  const list = (desk: Desk, conversationId = root) =>
    desk.action('projectReceipt.list', { conversationId }) as Promise<ProjectReceiptView[]>
  const count = (projectId = root) => client.call('control.pendingCount', { projectId })
  const read = (projectId: string, decisionId: string) => client.call<Decision>('control.decision', { projectId, decisionId })
  const preventSend = () => {
    assert.deepEqual(calls.filter(({ action }) => ['control.release', 'control.approve', 'control.prepare', 'chat.send'].includes(action)), [])
    assert.equal(models, 0)
  }
  return { db, now, cloud, network, device, owner, successor, client, calls, root, child, other, agentId, reserve,
    list, count, read, preventSend, advance: (ms: number) => { offset += ms } }
}

test('项目和小群只读聚合，已放行与预留分开计数，查询过期预留不改变原记录', async t => {
  const f = await fixture(t)
  const { root, child, other, client } = f
  const desk = await f.owner.start()
  const a = await f.reserve(root)
  const b = await f.reserve(child)
  const reserved = await f.reserve(child, false)
  await f.reserve(other)
  f.calls.length = 0
  assert.deepEqual(await f.count(), { pending: 3, receipts: 2 })
  assert.deepEqual(await f.count(child), { pending: 3, receipts: 2 })
  assert.deepEqual(await f.count(other), { pending: 1, receipts: 1 })
  const raw = await client.call<ProjectReceiptView[]>('control.receiptDetails', { projectId: root })
  f.network.extra = true
  const rows = await f.list(desk, child)
  assert.deepEqual(rows, await f.list(desk))
  assert.equal(rows.length, 2)
  assert.deepEqual(rows, raw)
  for (const [i, op] of [a, b].entries()) {
    const d = await f.read(op.projectId, op.decisionId) as Decision & { releaseRevision: string }
    assert.deepEqual(rows[i], {
      conversationId: op.projectId, operationId: op.operationId, attemptId: op.attemptId, decisionId: op.decisionId,
      recipientId: op.recipientId, endpointId: op.endpointId, contentHash: op.contentHash, inputVersion: op.inputVersion,
      releasedAt: d.releasedAt, releaseRevision: d.releaseRevision,
    })
  }
  const state = initialState('embedded')
  await desk.project(state)
  for (const [id, expected] of [[root, 2], [child, 2], [other, 1]] as const) {
    assert.equal(state.projects.find(p => p.conversationId === id)?.control?.pendingReceipts, expected)
  }
  assert.doesNotMatch(JSON.stringify(state), /原收件人甲|原服务终端乙|原件 v2|文件名不投影|内部用途/)
  await assert.rejects(client.call('control.receiptDetails', { projectId: child, decisionId: reserved.decisionId }), /RECEIPT_CONFLICT/)
  f.advance(61_000)
  assert.deepEqual(await f.count(), { pending: 2, receipts: 2 })
  const ctx = context(f.db, { projectId: child }, await f.cloud.authenticate(client.session.token), f.now())
  assert.equal(f.db.get<Decision>(bucket(ctx, 'decisions'), reserved.decisionId)?.status, 'PREPARED')
  assert.equal((await f.read(child, reserved.decisionId)).status, 'ABORTED')
  f.preventSend()
})

test('群成员与智能体无权核对，原设备撤销后群主可在受信设备核对原件，拒绝须关闭原操作号', async t => {
  const f = await fixture(t)
  const { client, root, child, agentId } = f
  const peer = f.device('peer')
  const friend = await peer.client.register('协作成员', randomUUID())
  const request = await client.call<{ id: string }>('chat.request', { username: friend.username })
  await peer.client.call('chat.respond', { requestId: request.id, accept: true })
  await client.call('chat.invite', { conversationId: root, accountId: friend.accountId, memoryHistory: true, revision: 1 })
  const op = await f.reserve(child)
  const next = await f.successor()
  const peerDesk = await peer.start()
  await assert.rejects(f.list(peerDesk), /群主/)
  await assert.rejects(peer.client.call('control.pendingCount', { projectId: root }), /FORBIDDEN/)
  await assert.rejects(peer.client.call('control.receiptDetails', { projectId: root }), /FORBIDDEN/)
  await assert.rejects(client.call('control.receiptDetails', { agentId }), /FORBIDDEN/)
  await next.client.call('auth.revokeDevice', { deviceId: client.session.deviceId })
  const desk = await next.start()
  // The parent never held a lease. Its task group's receipt must still be visible.
  const reopened = initialState('embedded')
  await desk.project(reopened)
  assert.equal(reopened.projects.find(p => p.conversationId === root)?.control?.pendingReceipts, 1)
  f.calls.length = 0
  const [row] = await f.list(desk)
  assert.equal(row.decisionId, op.decisionId)
  const evidence = '原服务回单 R-907，操作号已关闭'
  const confirm = (change: Input = {}) => desk.action('projectReceipt.confirm', {
    ...row, result: 'rejected', confirmed: true, evidence, keyClosed: true, ...change,
  })
  for (const change of [{ confirmed: false }, { keyClosed: false }, { keyClosed: undefined },
    { evidence: '  ' }, { evidence: '\u200b' }, { evidence: '甲'.repeat(2001) }, { result: 'unknown' },
    { agentId }, { effectId: op.effectId }, { text: '新内容' }, { evidenceHash: digest('不接受预填') }]) {
    await assert.rejects(confirm(change))
  }
  for (const [key, value] of Object.entries(row)) {
    const changed = key === 'conversationId' ? root : typeof value === 'number' ? value + 1 : value + '改'
    await assert.rejects(confirm({ [key]: changed }), /核对/)
  }
  assert.equal(f.calls.filter(c => c.action === 'control.receipt').length, 0)
  assert.deepEqual(await f.list(desk), [row])
  assert.deepEqual(await confirm(), { decisionId: row.decisionId, result: 'rejected' })
  assert.deepEqual(await f.list(desk), [])
  const d = await next.client.call<Decision>('control.decision', { projectId: child, decisionId: row.decisionId })
  assert.equal(d.receipt?.source, 'owner')
  assert.equal(d.receipt?.by.deviceId, next.client.session.deviceId)
  assert.equal(d.receipt?.evidenceHash, digest(evidence))
  assert.equal(d.receipt?.result, 'rejected')
  assert.equal(JSON.stringify(f.calls).includes(evidence), false)
  const settled = initialState('embedded')
  await desk.project(settled)
  assert.equal(settled.projects.find(p => p.conversationId === root)?.control?.pendingReceipts ?? 0, 0)
  assert.equal(JSON.stringify(settled).includes(evidence), false)
  f.preventSend()
})

test('结项后补登记成功，响应丢失只可按原件重核，不重发、不重启工作', async t => {
  const f = await fixture(t)
  const { root, child, client } = f
  const desk = await f.owner.start()
  const op = await f.reserve(child)
  const room = { conversationId: root }
  const checklist = await desk.action('project.checklist', room)
  await desk.action('project.close', { ...room, requestId: randomUUID(), checklist })
  const service = new ProjectService(client.store)
  assert.equal(service.getGroup(child).obligations[0].status, 'checking')
  f.calls.length = 0
  const [row] = await f.list(desk)
  const confirm = { ...row, result: 'completed', confirmed: true, evidence: '服务原始回单 831' }
  f.network.loseReply = true
  await assert.rejects(desk.action('projectReceipt.confirm', confirm), /切勿重发/)
  assert.deepEqual(await f.list(desk), [])
  assert.deepEqual(await desk.action('projectReceipt.confirm', confirm), { decisionId: op.decisionId, result: 'completed' })
  await assert.rejects(desk.action('projectReceipt.confirm', { ...confirm, evidence: '另一份证明' }), /不一致/)
  await assert.rejects(desk.action('projectReceipt.confirm', { ...confirm, result: 'rejected', keyClosed: true }), /不一致/)
  assert.equal(service.getGroup(child).status, 'closed')
  assert.equal(service.getGroup(child).obligations[0].status, 'confirmed')
  assert.equal(service.getGroup(child).events.filter(e => e.kind === 'receipt').length, 1)
  assert.equal((await f.read(child, op.decisionId)).receipt?.result, 'completed')
  f.preventSend()
})

test('查看后原发送端回执先到，群主冲突确认停止，保留真实回执', async t => {
  const f = await fixture(t)
  const desk = await f.owner.start()
  const op = await f.reserve(f.root)
  f.calls.length = 0
  const [row] = await f.list(desk)
  const evidenceHash = digest('原收件方已收到')
  const signed = { ...op, ...row, verifiedByUser: true, evidenceHash, result: 'completed' }
  for (const change of [{ releaseRevision: digest('其他放行') }, { inputVersion: 'v3' }, { releasedAt: row.releasedAt + 1 }]) {
    await assert.rejects(f.client.call('control.receipt', { ...signed, ...change }), /RECEIPT_CONFLICT/)
  }
  assert.deepEqual(await f.list(desk), [row])
  f.network.beforeSave = async () => {
    await f.client.call('control.receipt', { ...op, evidenceHash, result: 'completed' })
  }
  await assert.rejects(desk.action('projectReceipt.confirm', {
    ...row, confirmed: true, evidence: '回单已拒绝', result: 'rejected', keyClosed: true,
  }), /不一致/)
  const d = await f.read(f.root, op.decisionId)
  assert.equal(d.receipt?.source, 'sender')
  assert.equal(d.receipt?.result, 'completed')
  assert.equal(d.receipt?.evidenceHash, evidenceHash)
  assert.deepEqual(await f.list(desk), [])
  f.preventSend()
})

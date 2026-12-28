import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { hash } from '../src/app/automation/contracts.ts'
import { ProjectService, type CloseItem } from '../src/app/projects/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView, ProjectGrants } from '../src/cloud/chat/types.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import type { ControlStatus } from '../src/cloud/control/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import type { OutboundView } from '../src/host/outbound.ts'
import { pendingMessages, reconcileClosed } from '../src/host/pending-close.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-close-'))
  const config = installation(dir.path, 'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const requests: { action: string, id: unknown }[] = []
  const delayed = new Map<string, () => Promise<unknown>>()
  const network = {
    hold: new Set<string>(), corruptDecision: '', beforeRevoke: undefined as (() => Promise<void>) | undefined,
    afterDecision: undefined as (() => void) | undefined,
  }
  const call: Call = async (action, input, token) => {
    const id = String(input.clientId ?? input.decisionId ?? '')
    requests.push({ action, id })
    if (network.hold.has(id)) {
      if (action === 'chat.send') {
        // Hold the original request itself. A late delivery must never dispatch a second task.
        delayed.set(id, () => cloud.call(action, input, token))
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      if (action === 'chat.receipt' || action === 'control.decision') throw new Error('CLOUD_TIMEOUT')
    }
    if (action === 'control.revokeProjectGrants') await network.beforeRevoke?.()
    const result = await cloud.call(action, input, token)
    if (action === 'control.decision') network.afterDecision?.()
    return action === 'control.decision' && id === network.corruptDecision
      ? { ...result as object, releaseRevision: '0'.repeat(64) } : result
  }
  const client = new SyncClient({ call, openStore: () => new SqliteStore(),
    deviceId: config.deviceId, masterKey: config.master })
  let desk: Desk
  t.after(async () => {
    await desk?.close()
    client.expire()
    db.close()
    dir.remove()
  })
  await client.register('核对回执', randomUUID())
  const { id: agentId } = await client.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '撰写', shared: false,
  })
  const create = (title: string, parentId?: string) => client.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: parentId ? 'task' : 'project', title,
    memberIds: [], agentIds: [agentId], ...(parentId && { parentId }),
  })
  const { id: root } = await create('年报')
  const { id: child } = await create('译文', root)
  const { id: other } = await create('其他项目')
  const restart = async () => {
    await desk?.close()
    desk = new Desk(client, config)
    await desk.start()
  }
  await restart()
  const service = new ProjectService(client.store)
  const renew = () => desk.action('open', { conversationId: root })
  const checklist = () => desk.action('project.checklist', { conversationId: root }) as Promise<CloseItem[]>
  const close = (items: CloseItem[]) => desk.action('project.close', {
    conversationId: root, requestId: randomUUID(), checklist: items,
  })
  const prepare = async (projectId: string) => {
    let state = await client.call<ControlStatus>('control.status', { projectId })
    if (!state.fence) state = await client.call<ControlStatus>('control.acquire', {
      projectId, confirmed: true, requestId: randomUUID(), expectedFence: 0,
    })
    const operation = {
      projectId, expectedRevision: state.revision, fence: state.fence, actorDeviceId: config.deviceId,
      approvalId: randomUUID(), decisionId: randomUUID(), operationId: randomUUID(),
      effectId: randomUUID(), attemptId: randomUUID(), expiresAt: Date.now() + 120_000,
      confirmed: true, recoverable: true, objectId: 'draft', action: 'send', purpose: 'report',
      recipientId: '指定收件人', endpointId: 'mail', inputVersion: 'v1',
      contentHash: randomBytes(32).toString('hex'), parametersHash: randomBytes(32).toString('hex'),
    }
    await client.call('control.approve', operation)
    await client.call('control.prepare', operation)
    return operation
  }
  const release = async (projectId: string) => {
    const op = await prepare(projectId)
    assert.equal((await client.call<{ maySend: boolean }>('control.release', op)).maySend, true)
    return op
  }
  return { root, child, other, agentId, client, requests, network, service, checklist, close, release, prepare, restart,
    renew, get desk() { return desk }, async arrive(id: string) { await delayed.get(id)!(); network.hold.delete(id) } }
}

test('P20 · 小群派工回执迟到只汇报，个人待发、模拟发件和其他项目均保持原状', async t => {
  const f = await fixture(t)
  const { root, child, other, agentId, client, desk, service, network } = f
  const draft = await client.send(root, '尚未选择发布', { offline: true })
  const unrelated = randomUUID()
  network.hold.add(unrelated)
  await client.send(other, '另一份年报', { clientId: unrelated })
  const simulated = async (action: string, input = {}) => (
    await desk.action('outbound.' + action, input) as OutboundView).items[0]
  const { id, digest } = await simulated('create', {
    requestId: root, recipient: '模拟收件人', title: '年报', text: '个人模拟草稿', version: '1', interrupt: true,
  })
  await simulated('approve', { id, digest })
  assert.equal((await simulated('release', { id, digest })).status, 'unknown')
  const before = await f.checklist()
  assert.deepEqual(before, [])
  const requestId = randomUUID()
  network.hold.add(requestId)
  await desk.action('send', { conversationId: child, requestId, agentId, text: '请写内部译文' })
  await desk.action('archive', { conversationId: root, archived: true })
  assert.equal(service.getGroup(root).status, 'active')
  await assert.rejects(f.close(before), /清单/)
  const items = await f.checklist()
  assert.deepEqual(items.map(i => [i.id, i.groupId, i.kind, i.action]),
    [['message:' + requestId, child, 'external', 'reconcile']])
  assert.doesNotMatch(JSON.stringify(items), /内部译文|模拟收件人|另一份年报/)
  await assert.rejects(f.close([{ ...items[0], action: 'stop' }]), /核对/)
  await f.close(items)
  assert.equal(service.getGroup(child).obligations[0].status, 'checking')
  await f.restart()
  assert.equal(service.getGroup(child).obligations[0].status, 'checking')
  await f.arrive(requestId)
  await f.renew()
  await f.renew()
  const group = service.getGroup(child)
  assert.equal(group.status, 'closed')
  assert.deepEqual(group.tasks, [])
  assert.equal(group.obligations[0].status, 'confirmed')
  assert.deepEqual(group.events.filter(e => e.kind === 'receipt').map(e => e.ref), [items[0].id])
  assert.equal(client.store.get('app.send.intent', requestId), undefined)
  assert.equal(f.requests.filter(q => q.action === 'chat.send' && q.id === requestId).length, 1)
  assert.deepEqual(new Map(client.outbox().map(m => [m.clientId, m.status])),
    new Map([[draft.clientId, 'queued'], [unrelated, 'unknown']]))
  assert.equal(((await f.desk.action('outbound.list', {})) as OutboundView).items[0].status, 'unknown')
})

test('P20 · 根群和子群外发逐项核对，未放行预留失效，已放行的迟到回执不能复工', async t => {
  const f = await fixture(t)
  const { client, root, child, other, service, network } = f
  const original = await f.release(root)
  const second = await f.release(child)
  const unused = await f.prepare(child)
  const separate = await f.release(other)
  const items = await f.checklist()
  assert.deepEqual(items.map(i => [i.groupId, i.id, i.action]), [
    [root, 'effect:' + original.decisionId, 'reconcile'], [child, 'effect:' + second.decisionId, 'reconcile'],
  ])
  assert.doesNotMatch(JSON.stringify(items), /指定收件人|endpointId|contentHash/)
  await f.close(items)
  const aborted = await client.call<Decision & { maySend: boolean }>('control.release', unused)
  assert.equal(aborted.maySend, false)
  assert.equal(aborted.status, 'ABORTED')
  for (const op of [original, second]) {
    await assert.rejects(client.call('control.approve', { ...op, approvalId: randomUUID() }), /BLOCKED/)
    assert.equal(service.getGroup(op.projectId).obligations[0].status, 'checking')
  }
  await client.call('control.receipt', { ...original, result: 'completed', evidenceHash: randomBytes(32).toString('hex') })
  await client.call('control.receipt', { ...second, result: 'rejected', keyClosed: true, evidenceHash: randomBytes(32).toString('hex') })
  network.corruptDecision = original.decisionId
  network.hold.add(second.decisionId)
  await f.renew()
  assert.equal(service.getGroup(root).obligations[0].status, 'checking')
  assert.equal(service.getGroup(child).obligations[0].status, 'checking')
  network.corruptDecision = ''
  network.hold.clear()
  await f.renew()
  const checks = () => f.requests.filter(r => r.action === 'control.decision').length
  const count = checks()
  await f.renew()
  assert.equal(checks(), count)
  for (const [groupId, expected] of [[root, /已完成/], [child, /被拒绝/]] as const) {
    const group = service.getGroup(groupId)
    assert.equal(group.status, 'closed')
    assert.equal(group.obligations[0].status, 'confirmed')
    const events = group.events.filter(e => e.kind === 'receipt')
    assert.equal(events.length, 1)
    assert.match(events[0].text, expected)
  }
  assert.ok(!f.requests.some(r => r.action === 'control.decision' && r.id === separate.decisionId))
  for (const op of [original, second]) assert.equal(f.requests.filter(r =>
    r.action === 'control.release' && r.id === op.decisionId).length, 1)
})

test('P20 · 计划公告的迟到回执只入进展，不重发公告或重新启动已停止的周期安排', async t => {
  const f = await fixture(t)
  const { root, child, agentId, desk, network, service } = f
  await desk.action('schedule.create', { conversationId: child, requestId: randomUUID(),
    assigneeId: agentId, title: '每周复核', cadence: 'weekly', firstAt: Date.now() + 86_400_000, timeZone: 'Asia/Shanghai' })
  const requestId = randomUUID()
  const announcementId = hash(['project-status', root, requestId])
  network.hold.add(announcementId)
  await desk.action('project.plan', { conversationId: root, requestId,
    steps: [{ id: 'translate', assigneeId: agentId, title: '拟定分工' }] })
  const items = await f.checklist()
  assert.deepEqual(items.map(i => i.kind).sort(), ['external', 'periodic', 'task'])
  const announcement = items.find(i => i.kind === 'external')!
  assert.equal(announcement.id, 'message:' + announcementId)
  await f.close(items)
  await f.arrive(announcementId)
  await f.renew()
  const project = service.getGroup(root)
  assert.equal(project.obligations.find(o => o.id === announcement.id)?.status, 'confirmed')
  assert.deepEqual(project.tasks.map(t => t.status), ['cancelled'])
  assert.equal(service.getGroup(child).obligations[0].status, 'closed')
  assert.equal(f.requests.filter(q => q.action === 'chat.send' && q.id === announcementId).length, 1)
})

test('P20 · 服务端暂未收件，待发箱改用同号发送不同内容不能核销原消息', async t => {
  const f = await fixture(t)
  const { root, client, network, service } = f
  const clientId = randomUUID()
  network.hold.add(clientId)
  assert.equal((await client.send(root, '原消息', { clientId })).status, 'unknown')
  const items = await f.checklist()
  assert.equal(items.length, 1)
  await f.close(items)
  network.hold.delete(clientId)
  assert.equal((await client.reconcile(clientId)).status, 'queued')
  assert.ok(client.discard(clientId))
  assert.equal((await client.send(root, '不同内容', { clientId })).status, 'sent')
  await f.renew()
  const group = service.getGroup(root)
  assert.equal(group.obligations[0].status, 'checking')
  assert.ok(!group.events.some(e => e.kind === 'receipt'))
})

test('P20 · 撤权事务前新增外发使旧确认失效，停止的桌面不会核对，跨项目清单被拒', async t => {
  const f = await fixture(t)
  const { root, child, other, client, service } = f
  const items = await f.checklist()
  let release!: Awaited<ReturnType<typeof f.release>>
  f.network.beforeRevoke = async () => { release = await f.release(child) }
  await assert.rejects(f.close(items), /清单/)
  f.network.beforeRevoke = undefined
  assert.equal((await client.call<ProjectGrants>('control.projectGrants', { projectId: root })).closed, false)
  assert.equal(service.getGroup(root).status, 'active')
  const current = await f.checklist()
  assert.equal(current.length, 1)
  await f.close(current)
  const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
  assert.throws(() => pendingMessages(rooms, [root, other]), /结项范围/)
  await client.call('control.receipt', { ...release, result: 'completed', evidenceHash: randomBytes(32).toString('hex') })
  const before = f.requests.length
  await reconcileClosed(rooms, () => false)
  assert.equal(f.requests.length, before)
  let live = true
  f.network.afterDecision = () => { live = false }
  await reconcileClosed(rooms, () => live)
  assert.equal(service.getGroup(child).obligations[0].status, 'checking')
  await reconcileClosed(rooms, () => true)
  assert.equal(service.getGroup(child).obligations[0].status, 'confirmed')
})

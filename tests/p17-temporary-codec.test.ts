import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { hash } from '../src/app/automation/contracts.ts'
import { reassignedFinishes, type ReassignedFinish } from '../src/app/automation/transfer.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { digest } from '../src/host/config.ts'
import { ProjectSnapshots, type OwnerStatus } from '../src/host/control-snapshots.ts'
import { UserError } from '../src/host/http.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { HostTemporary } from '../src/host/temporary.ts'
import { normalizeRemovals, removeExcerpt, verifyRemovals, type RemovalRecord } from '../src/host/temporary-removals.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

// Use the real task scope, archive and wire format. No workspace file is opened.
function fixture(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const accountId = 'owner', deviceId = 'desktop', actorId = 'writer', conversationId = 'project'
  const taskId = new TaskModels(store, accountId).key(conversationId, 'draft')
  const copies = new TemporaryCopies(store, { accountId, deviceId, authorize: () => true })
  const packets = ['first', 'second'].map(operation => {
    const workId = digest(JSON.stringify(['workspace-read', taskId, actorId, operation]))
    const ctx = { workId, runId: workId, taskId, actorId }
    const ref = copies.save(ctx, { sourceId: digest('source'), source: 'tool', sync: 'text',
      operationId: workId, version: digest('same-version'), range: { unit: 'line', from: 2, to: 2 },
      text: '合成摘录' })
    return copies.forSync(ctx, ref.id, digest(JSON.stringify(['temporary/1', accountId, taskId])))!
  })
  const temporary = { contract: 'temporary/1', accountId, conversationId, from: deviceId, packets }
  const task = { id: 'draft', assigneeId: actorId, previousAssignees: [] as string[], status: 'submitted' }
  const project = { projectId: conversationId, groupId: conversationId, ownerId: accountId, tasks: [task] }
  const data = { contract: 'automation/1', owner: accountId, id: conversationId, project }
  const group = { id: conversationId, membershipId: 'seat', data, temporary }
  const body = { contract: 'maxfo.project.snapshot.1', ownerId: accountId, projectId: conversationId, groups: [group] }
  const target = { conversationId, taskId: task.id, actorId, id: packets[0].ref.id, version: packets[0].ref.version }
  const remove = (index = 0): RemovalRecord => ({
    kind: 'temporary-v1', seq: index + 1, position: index + 3,
    reference: removeExcerpt(body, { ...target, id: packets[index].ref.id }).reference,
  })
  return { body, group, task, temporary, packets, target, remove }
}

test('P17 · 同版本同行的两份独立摘录按编号逐一处理，发送设备改变不改变删除引用', t => {
  const { body, temporary, packets, remove } = fixture(t)
  const other = structuredClone(packets[1])
  const first = remove()
  assert.match(first.reference, /^temporary-v1:[0-9a-f]{64}$/)
  assert.deepEqual(packets[1], other)
  assert.equal(packets[0].kind, 'deleted')
  assert.ok(!('body' in packets[0]) && !('digest' in packets[0]))
  temporary.from = 'other'
  for (const packet of packets) packet.from = temporary.from
  packets[0].ref.expiresAt = 1
  verifyRemovals(body, [first])
  const second = remove(1)
  assert.notEqual(first.reference, second.reference)
  verifyRemovals(body, [first, second])
  for (const records of [[second], [first], [first, first], [first, { ...second, position: first.position }]]) {
    assert.throws(() => verifyRemovals(body, records), UserError)
  }
})

test('P17 · 只有完整的独立摘录可被选中，拒绝时不改变原快照', t => {
  for (const change of ['actor', 'wrong-task', 'cancelled', 'version', 'reference', 'expired', 'partial',
    'digest', 'dependent', 'derived', 'duplicate']) {
    const { body, task, packets, target } = fixture(t)
    switch (change) {
      case 'actor': target.actorId = 'reader'; break
      case 'wrong-task': target.taskId = 'other'; break
      case 'cancelled': task.status = 'cancelled'; break
      case 'version': target.version = digest('older'); break
      case 'reference': packets[0].kind = 'reference'; break
      case 'expired': packets[0].ref.expiresAt = 1; break
      case 'partial': packets[0].gaps.push({ reason: 'limit' }); break
      case 'digest': packets[0].body!.text = '修订'; break
      case 'dependent': packets[1].ref.dependencies.push(target.id); break
      case 'derived': packets[0].ref.dependencies.push(packets[1].ref.id); break
      case 'duplicate': packets.push(structuredClone(packets[0])); break
    }
    const before = structuredClone(body)
    assert.throws(() => removeExcerpt(body, target), UserError, change)
    assert.deepEqual(body, before)
  }
})

test('P17 · 删除链必须和每个实际终态逐条吻合，缺件和关联正文继续停用', t => {
  for (const change of ['missing', 'seat', 'assignee', 'device', 'range', 'version', 'body', 'summary', 'dependent']) {
    const { body, group, task, packets, remove } = fixture(t)
    const records = [remove()]
    switch (change) {
      case 'missing': packets.shift(); break
      case 'seat': group.membershipId = 'other'; break
      case 'assignee': task.assigneeId = 'reader'; break
      case 'device': packets[0].ref.deviceId = 'other'; break
      case 'range': packets[0].ref.range!.to++; break
      case 'version': packets[0].ref.version = digest('older'); break
      case 'body': packets[0].body = packets[1].body; break
      case 'summary': Object.assign(packets[0].ref, { summary: '未清理' }); break
      case 'dependent': packets[1].ref.dependencies.push(packets[0].ref.id); break
    }
    assert.throws(() => verifyRemovals(body, records), UserError, change)
    assert.throws(() => normalizeRemovals(body, records), UserError, change)
  }
})

test('P17 · 本地较早过期或撤销的无正文终态只在出站副本上按已核实记录归一', t => {
  for (const kind of ['expired', 'revoked'] as const) {
    const { body, packets, remove } = fixture(t)
    const records = [remove(), remove(1)]
    packets[0].kind = kind
    packets[1].kind = kind
    assert.throws(() => verifyRemovals(body, records), UserError)
    const next = structuredClone(body)
    next.groups[0].temporary.packets.pop()
    assert.throws(() => normalizeRemovals(next, records), UserError)
    assert.equal(next.groups[0].temporary.packets[0].kind, kind)
    normalizeRemovals(body, records)
    assert.deepEqual(packets.map(p => p.kind), ['deleted', 'deleted'])
    verifyRemovals(body, records)
  }
})

test('P17 · 改派时只保留该任务原执行者有删除记录的无正文终态', t => {
  const { body, task, packets, remove } = fixture(t)
  const records = [remove()]
  task.previousAssignees.push(task.assigneeId)
  task.assigneeId = 'reviewer'
  assert.throws(() => verifyRemovals(body, records), UserError)
  packets.pop()
  verifyRemovals(body, records)
  for (const kind of ['expired', 'revoked'] as const) {
    packets[0].kind = kind
    assert.throws(() => verifyRemovals(body, records), UserError)
    assert.throws(() => normalizeRemovals(body, []), UserError)
    normalizeRemovals(body, records)
    assert.equal(packets[0].kind, 'deleted')
  }
  task.previousAssignees.length = 0
  assert.throws(() => verifyRemovals(body, records), UserError)
})

test('P17 · 任务小群的摘录按大群归属和本群席位识别，不能挪用到其他项目', t => {
  const { body, group, target } = fixture(t)
  const root = { id: 'primary', membershipId: 'owner-seat' }
  group.data.project.projectId = root.id
  const project = { ...body, projectId: root.id, groups: [root, group] }
  assert.throws(() => removeExcerpt(project, { ...target, conversationId: root.id }), UserError)
  const { reference } = removeExcerpt(project, target)
  const records: RemovalRecord[] = [{ kind: 'temporary-v1', seq: 1, position: 4, reference }]
  verifyRemovals(project, records)
  project.projectId = root.id = group.data.project.projectId = 'another'
  assert.throws(() => verifyRemovals(project, records), UserError)
})

function finishPacket(owner: string, id: string, at: number) {
  const task = { id: 'draft', assigneeId: 'next', previousAssignees: ['prior'], status: 'accepted',
    deliveryReceipt: 'receipt', accepted: { version: 'v1' }, submission: { version: 'v1' } }
  const events = ['reassigned', 'delivered'].map((kind, i) => ({
    seq: i + 1, kind, groupId: id, actorId: owner, at, taskId: task.id, ref: i ? 'receipt' : undefined,
  }))
  const project = { groupId: id, projectId: id, ownerId: owner, adminId: 'admin', status: 'active',
    tasks: [task], events }
  const history = [{ receipt: 'receipt', version: 'v1' }]
  const detail: { history: typeof history, copyRetention?: unknown } = { history }
  const data = { contract: 'automation/1', id, owner, project, links: [[task.id, detail]] }
  return { task, events, history, project, detail, packet: () => ({ ...data, digest: hash(data) }) }
}

test('改派结束同步单项天数，零天不能回退到默认值，越界或错版拒绝', () => {
  const { packet, detail } = finishPacket('owner', 'room', 1000)
  const read = () => reassignedFinishes(packet(), 'owner', 'room', 'room')[0].retentionDays
  for (const days of [0, 3, 3650, null]) {
    detail.copyRetention = { days, revision: 1 }
    assert.equal(read(), days ?? undefined)
  }
  for (const choice of [null, { days: 1, revision: 0 }, { days: 1 }, { days: -1, revision: 1 },
    { days: 3651, revision: 2 }, { days: 2, revision: 1, taskId: 'other' }]) {
    detail.copyRetention = choice
    assert.throws(read)
  }
})

test('P17 · 拒绝改派依据、交付回执或版本不一致的清理，不从单独验收推算结束时间', () => {
  const { packet, task, history, events, project } = finishPacket('owner', 'room', 1000)
  const read = () => reassignedFinishes(packet(), 'owner', 'room', 'room')
  const result = [{ taskId: 'draft', assignees: ['prior', 'next'], at: 1000 }]
  assert.deepEqual(read(), result)
  assert.throws(() => reassignedFinishes(packet(), 'owner', 'other', 'room'))
  assert.throws(() => reassignedFinishes({ ...packet(), digest: 'wrong' }, 'owner', 'room', 'room'))
  events[0].kind = 'other'
  assert.throws(read)
  events[0].kind = 'reassigned'
  history[0].version = 'v2'
  assert.throws(read)
  history[0].version = 'v1'
  events[1].ref = 'other'
  assert.throws(read)
  task.deliveryReceipt = ''
  assert.deepEqual(read(), [])
  task.status = 'cancelled'
  events[1] = { ...events[1], kind: 'retired', actorId: 'admin', ref: undefined }
  assert.deepEqual(read(), result)
  task.status = 'accepted'
  project.status = 'closed'
  Object.assign(events[1], { kind: 'closed', actorId: 'owner', taskId: undefined })
  assert.deepEqual(read(), result)
})

test('P17 · 无临时包时重查旧版标记，失败回滚，过期立即清理且不延长较早的期限', async t => {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const device = (deviceId: string) => new SyncClient({ deviceId, masterKey: randomBytes(32),
    call: cloud.call, openStore: () => new SqliteStore() })
  const source = device('source'), old = device('old')
  t.after(() => { source.expire(); old.expire(); db.close() })
  const password = randomUUID()
  const account = await source.register('旧副本核对', password)
  await old.login(account.username, password)
  await old.unlockHistory(account.recoveryKey!)
  const group = await source.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '核对', memberIds: [], agentIds: [],
  })
  const projectId = group.id
  const { accountId, deviceId, identityVersion } = old.session
  const key = JSON.stringify([accountId, identityVersion, deviceId]) + projectId
  const day = 86_400_000, at = Date.now() - day
  const fixture = finishPacket(accountId, projectId, at)
  const hooks = { snapshot: fixture.packet, restore: () => assert.fail('不应恢复项目'),
    suspendForTransfer: async () => {}, recover: () => assert.fail('不应恢复调度') }
  const writer = new ProjectSnapshots(source, hooks, () => {})
  const lease = await source.call<OwnerStatus>('control.acquire', {
    projectId, requestId: randomUUID(), confirmed: true, expectedFence: 0,
  })
  writer.initialize(projectId, lease)
  const head = await writer.publish(projectId, [group], lease)
  const { position, hash } = head.head!
  const prior = { position, hash }
  old.store.set('host.temporary.checked', key, prior)
  const taskId = new TaskModels(old.store, accountId).key(projectId, 'draft')
  const ctx = { actorId: 'prior', taskId, workId: 'work', runId: 'run' }
  const archive = new TemporaryCopies(old.store, { accountId, deviceId, authorize: () => true })
  const data = { version: '1', sourceId: 'source', text: '旧摘录' }
  const early = archive.save(ctx, { ...data, expiresAt: at + 2 * day })
  const regular = archive.save(ctx, data)
  const successor = archive.save({ ...ctx, actorId: 'next' }, data)
  const host = new HostTemporary(old.store, {
    accountId, deviceId, settings: () => ({ retentionDays: 7, workspace: '' }),
    project: () => ({ conversationId: projectId, status: 'active', goal: '复验', events: [],
      tasks: [{ id: 'draft', assigneeId: 'prior', title: '初稿', dependsOn: [], status: 'waiting' }] }),
    canRun: () => false, canShare: () => false, authorize: async () => false,
  })
  t.after(() => host.close())
  let fail = true, calls = 0
  let saved: ReassignedFinish[] = []
  const reader = new ProjectSnapshots(old, { ...hooks,
    hasTemporary: id => host.hasShared(id), temporaryRestrict: () => assert.fail('不得导入副本'),
    temporaryFinish: (id, limits, purpose) => {
      calls++
      saved = limits
      host.finishReassigned(id, limits, purpose)
      if (fail) throw new Error('模拟存储失败')
    },
  }, () => {})
  const refresh = () => reader.restrictTemporary(projectId, () => [group], head)
  await assert.rejects(refresh(), /模拟存储失败/)
  assert.deepEqual(old.store.get('host.temporary.checked', key), prior)
  assert.equal(archive.read(ctx, regular.id).ref?.expiresAt, undefined)
  assert.throws(() => host.finishReassigned(projectId, saved, 'restrict'), UserError)
  fail = false
  await refresh()
  await refresh()
  assert.equal(calls, 2)
  assert.equal(archive.read(ctx, regular.id).ref?.expiresAt, at + 7 * day)
  assert.equal(archive.read(ctx, early.id).ref?.expiresAt, at + 2 * day)
  assert.equal(archive.read(ctx, successor.id).ref?.expiresAt, undefined)
  assert.equal(reader.read(projectId), undefined)
  const late = await writer.publish(projectId, [group], head)
  assert.equal(late.head?.position, position)
  old.store.set('host.temporary.checked', key, prior)
  t.mock.method(Date, 'now', () => at + 8 * day)
  await refresh()
  const bodies = 'harness.copies.' + digest(JSON.stringify(accountId)) + '.bodies'
  assert.equal(old.store.get(bodies, regular.id), undefined)
  assert.equal(old.store.get(bodies, early.id), undefined)
  assert.ok(old.store.get(bodies, successor.id))
})

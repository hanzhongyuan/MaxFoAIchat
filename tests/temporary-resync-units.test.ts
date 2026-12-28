import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { TemporaryCopies, type CopyPacket } from '../src/harness/copies/index.ts'
import { digest } from '../src/host/config.ts'
import { ProjectSnapshots, type OwnerStatus, type ProjectHooks } from '../src/host/control-snapshots.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { HostTemporary } from '../src/host/temporary.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { ProjectView } from '../src/shared/api.ts'

test('旧端只收紧同账号、同任务、同版已有副本，拒绝无凭据的限制，清除失效来源及其派生内容', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const identity = { accountId: 'owner', deviceId: 'peer', now: () => 100 }
  const copies = new TemporaryCopies(db, { ...identity, authorize: () => true })
  const ctx = { taskId: 'task', actorId: 'writer', workId: 'work', runId: 'run' }
  const save = (sourceId: string, dependencies?: string[]) =>
    copies.save(ctx, { sourceId, version: 'v1', text: sourceId, dependencies })
  const a = save('短期')
  const derived = save('摘要', [a.id])
  const other = save('独立')
  const limit = (expiresAt: number): CopyPacket => {
    const { body, ...packet } = copies.forSync(ctx, a.id, 'peer')!
    return { ...packet, from: 'holder', ref: { ...a, expiresAt } }
  }
  const restrict = new TemporaryCopies(db, {
    ...identity, authorize: (_, _ref, action) => action === 'restrict',
    verifyTransfer: (_, packet) => packet.from === 'holder',
  })
  assert.equal(restrict.hasShared(ctx), true)
  assert.equal(restrict.read(ctx, a.id).status, 'unavailable')
  assert.throws(() => copies.restrict(ctx, [limit(200)]))
  for (const field of [{ accountId: 'stranger' }, { taskId: 'elsewhere' }, { actorId: 'other' },
    { version: 'v2' }, { sourceId: 'other' }, { deviceId: 'elsewhere' }]) {
    const packet = limit(150)
    assert.throws(() => restrict.restrict(ctx, [limit(200), { ...packet, ref: { ...packet.ref, ...field } }]))
    assert.equal(copies.read(ctx, a.id).ref?.expiresAt, undefined)
  }
  assert.throws(() => restrict.restrict(ctx, [{ ...limit(150), digest: 'wrong' }]))
  assert.throws(() => restrict.restrict(ctx, [{ ...limit(150), kind: 'reference' }]))
  restrict.restrict(ctx, [limit(200), limit(250)])
  assert.equal(copies.read(ctx, a.id).ref?.expiresAt, 200)
  const terminal: CopyPacket = { ...limit(150), kind: 'expired', digest: undefined }
  restrict.restrict(ctx, [terminal, { ...terminal, ref: { ...terminal.ref, id: 'unknown' } }])
  restrict.restrict(ctx, [limit(500)])
  assert.equal(copies.read(ctx, a.id).status, 'expired')
  assert.equal(copies.read(ctx, derived.id).status, 'revoked')
  const bucket = 'harness.copies.' + digest(JSON.stringify(identity.accountId))
  assert.equal(db.get(bucket + '.refs', 'unknown'), undefined)
  for (const ref of [a, derived]) assert.equal(db.get(bucket + '.bodies', ref.id), undefined)
  assert.equal(copies.read(ctx, other.id).ref?.expiresAt, undefined)
  restrict.restrict(ctx, [{ ...copies.forSync(ctx, other.id, 'peer')!, from: 'holder',
    ref: { ...other, expiresAt: 100 } }])
  assert.equal(copies.read(ctx, other.id).status, 'expired')
  assert.equal(restrict.hasShared(ctx), false)
})

test('旧端核实最新分片、成员和事务后才记下已检查的快照，重试成功后重启无需再下载', async t => {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const calls: string[] = []
  let fault = ''
  const client = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
    call: async (action, input, token) => {
      const reply = await cloud.call(action, input, token)
      if (deviceId !== 'peer' || !action.startsWith('control.')) return reply
      calls.push(action)
      if (fault === 'chunk' && action === 'control.chunk') return { chunk: 'AQID' }
      if (fault === 'head' && action === 'control.status') return { ...reply as object, head: null }
      return reply
    },
  })
  const holder = client('holder')
  const peer = client('peer')
  t.after(() => { holder.expire(); peer.expire(); db.close() })
  const password = randomUUID()
  const account = await holder.register('旧端核对', password)
  const { id: actorId } = await holder.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '校对', shared: false,
  })
  const group = await holder.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '核对', memberIds: [], agentIds: [actorId],
  })
  const projectId = group.id
  await peer.login(account.username, password)
  await peer.unlockHistory(account.recoveryKey!)
  const project: ProjectView = { conversationId: projectId, status: 'active', events: [], goal: '核对',
    tasks: [{ id: 'draft', assigneeId: actorId, title: '初稿', status: 'submitted', dependsOn: [] }] }
  const prepare = (device: SyncClient) => {
    const { accountId, deviceId } = device.session
    const host = new HostTemporary(device.store, {
      accountId, deviceId, project: () => project, settings: () => ({ workspace: '', retentionDays: 7 }),
      canShare: (actor, scope) => actor === actorId && scope === projectId,
      canRun: () => false, authorize: async () => false,
    })
    t.after(() => host.close())
    const copies = new TemporaryCopies(device.store, {
      accountId, deviceId, authorize: () => true, verifyTransfer: () => true,
    })
    const hooks: ProjectHooks = {
      snapshot: () => ({ padding: '0'.repeat(1_100_000) }),
      restore: () => assert.fail('不应导入项目'),
      suspendForTransfer: async () => {}, recover: () => assert.fail('不应启动调度'),
      temporarySnapshot: id => host.snapshot(id),
      temporaryRestore: () => assert.fail('不应导入正文'),
      hasTemporary: id => host.hasShared(id),
      temporaryRestrict: (id, value) => {
        assert.throws(() => host.restore(id, value))
        host.restrict(id, value)
        if (fault === 'write') throw new Error('写入失败')
      },
    }
    return { copies, host, open: () => new ProjectSnapshots(device, hooks, () => {}) }
  }
  const source = prepare(holder)
  const target = prepare(peer)
  const owner = source.open()
  const old = target.open()
  const taskId = new TaskModels(holder.store, account.accountId).key(projectId, 'draft')
  const ctx = { taskId, actorId, workId: 'work', runId: 'run' }
  const original = source.copies.save(ctx, { sourceId: 'report', version: 'v1', text: '旧正文' })
  const seed = source.copies.forSync(ctx, original.id, 'peer')!
  const added = source.copies.save(ctx, { sourceId: 'added', version: 'v1', text: '新正文' })
  const expires = source.copies.finish(ctx, 60_000)
  const status = await holder.call<OwnerStatus>('control.acquire', {
    projectId, expectedFence: 0, requestId: randomUUID(), confirmed: true,
  })
  owner.initialize(projectId, status)
  const head = await owner.publish(projectId, [group], status)
  let reads = 0
  const groups = () => fault === 'member' && ++reads > 1 ? [{ ...group, membershipId: 'changed' }] : [group]
  const refresh = (instance = old) => instance.restrictTemporary(projectId, groups, head)
  await refresh()
  assert.equal(calls.length, 0)
  assert.equal(target.copies.restore(ctx, seed), 'restored')
  assert.throws(() => target.host.restrict(projectId, source.host.snapshot(projectId)))
  for (fault of ['chunk', 'head', 'member', 'write']) {
    await assert.rejects(refresh())
    assert.equal(target.copies.read(ctx, original.id).ref?.expiresAt, undefined)
    assert.equal(old.read(projectId), undefined)
  }
  fault = ''
  await refresh()
  assert.equal(calls.filter(c => c === 'control.sync').length, 5)
  assert.ok(calls.includes('control.chunk'))
  assert.ok(calls.every(c => ['control.sync', 'control.chunk', 'control.status'].includes(c)))
  assert.equal(target.copies.read(ctx, original.id).ref?.expiresAt, expires)
  assert.equal(target.copies.read(ctx, added.id).status, 'unavailable')
  assert.equal(old.read(projectId), undefined)
  calls.length = 0
  await refresh()
  await refresh(target.open())
  assert.equal(calls.length, 0)
  assert.equal(source.copies.invalidate(ctx, original.id, 'deleted'), true)
  const next = await owner.publish(projectId, [group], head)
  await old.restrictTemporary(projectId, groups, next)
  assert.equal(target.copies.read(ctx, original.id).status, 'deleted')
  assert.equal(old.read(projectId), undefined)
})

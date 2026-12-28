import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import type { Room } from '../src/cloud/chat/rooms.ts'
import { index } from '../src/cloud/chat/shared.ts'
import type { ConversationView, ProjectGrants } from '../src/cloud/chat/types.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import { needsControlSignature, type ControlStatus, type Manifest } from '../src/cloud/control/index.ts'
import { bucket, key } from '../src/cloud/control/state.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

type State = Extract<ControlStatus, { expiresAt: number }>
const contract = 'maxfo.project.snapshot.1'
const reference = () => 'temporary-v1:' + randomBytes(32).toString('hex')
const chunks = () => [randomBytes(64).toString('base64')]

// This fixture checks authority and transaction boundaries. Only the host
// integration tests verify that decrypted packets match the selected excerpt.
async function fixture(t: TestContext) {
  const db = new SqliteStore()
  let time = Date.now()
  const now = () => time
  const cloud = createCloud(db, { auth: { now } })
  const start = () => new SyncClient({ deviceId: randomUUID(), masterKey: randomBytes(32),
    now, call: cloud.call, openStore: () => new SqliteStore() })
  const a = start(), b = start()
  t.after(() => { a.expire(); b.expire(); db.close() })
  const password = randomUUID()
  const user = await a.register('云端核对', password)
  const peer = async () => {
    await b.login(user.username, password)
    await b.unlockHistory(user.recoveryKey!)
    return b
  }
  const room = await a.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '临时摘录', memberIds: [], agentIds: [],
  })
  const scope = { projectId: room.id }
  const status = () => a.call<State>('control.status', scope)
  const lease = await a.call<State>('control.acquire', {
    ...scope, requestId: randomUUID(), confirmed: true, expectedFence: 0,
  })
  const snapshot = (s: State) => ({
    ...scope, kind: 'snapshot', batchId: randomUUID(), fence: s.fence, contract,
    commitSeq: s.head?.fence === s.fence ? s.head.commitSeq + 1 : 1,
    previous: s.head?.hash ?? null, controlRevision: s.revision, deletionSeq: s.deletionSeq, chunks: chunks(),
  })
  const remove = (s: State, target = room) => ({
    ...snapshot(s), requestId: randomUUID(), confirmed: true, reference: reference(),
    conversationId: target.id, membershipId: target.membershipId, roomRevision: target.revision,
    expectedRevision: s.revision, expectedDeletionSeq: s.deletionSeq,
    controlRevision: s.revision + 1, deletionSeq: s.deletionSeq + 1,
  })
  await a.call('control.append', snapshot(lease))
  const stageRemoval = async (s: State) => {
    const { chunks: initial, ...request } = remove(s)
    const hashes = []
    for (const [index, chunk] of [...initial, ...chunks()].entries()) {
      const part = await a.call<{ hash: string }>('control.stage', { ...scope, fence: s.fence,
        batchId: request.batchId, index, chunk })
      hashes.push(part.hash)
    }
    return { ...request, hashes, expiresAt: now() + 300_000 }
  }
  const advance = (ms: number) => { time += ms }
  return { a, b, db, scope, status, peer, remove, snapshot, stageRemoval, now, advance, expire: () => advance(301_000) }
}

test('P17 · 分片移除缺片、错片或混传均回滚，原请求修复后只推进一次，旧批次不能复用', async t => {
  const { a, scope, status, stageRemoval, remove, snapshot, now } = await fixture(t)
  const before = await status()
  const request = await stageRemoval(before)
  const stale = await stageRemoval(before)
  const commit = (extra = {}) => a.call<Manifest>('control.removeTemporary', { ...request, ...extra })
  await assert.rejects(commit({ chunks: chunks() }), /INVALID_INPUT/)
  await assert.rejects(commit({ hashes: undefined }), /INVALID_INPUT/)
  await assert.rejects(commit({ expiresAt: undefined }), /INVALID_INPUT/)
  await assert.rejects(commit({ expiresAt: now() }), /CONFIRMATION_EXPIRED/)
  await assert.rejects(commit({ expiresAt: now() + 300_001 }), /CONFIRMATION_EXPIRED/)
  await assert.rejects(commit({ batchId: before.head!.batchId }), /BATCH_CONFLICT/)
  await assert.rejects(commit({ roomRevision: request.roomRevision + 1 }), /REVISION_STALE/)
  await assert.rejects(commit({ batchId: randomUUID() }), /INCOMPLETE_BATCH/)
  await assert.rejects(commit({ hashes: request.hashes.slice(1) }), /INCOMPLETE_BATCH/)
  await assert.rejects(commit({ hashes: request.hashes.toReversed() }), /INCOMPLETE_BATCH/)
  assert.deepEqual(await status(), before)
  assert.deepEqual(await a.call('control.deletions', scope), { items: [], next: 0, deletionSeq: 0 })
  const receipt = await commit()
  assert.deepEqual(await commit(), receipt)
  assert.deepEqual(receipt.hashes, request.hashes)
  const after = await status()
  assert.equal(after.head?.hash, receipt.hash)
  assert.equal(after.deletionSeq, 1)
  assert.equal(after.reconciledDeletionSeq, 1)
  const { chunks: _, ...fresh } = remove(after)
  const oldParts = { batchId: stale.batchId, hashes: stale.hashes }
  await assert.rejects(a.call('control.removeTemporary', { ...fresh, ...oldParts, expiresAt: stale.expiresAt }),
    /REVISION_STALE/)
  const { chunks: _unused, ...regular } = snapshot(after)
  await assert.rejects(a.call('control.commit', { ...regular, ...oldParts }), /REVISION_STALE/)
  assert.deepEqual(await status(), after)
})

test('P17 · 分片上传后进度更新或租约换代，原确认无法提交，接管设备也不能沿用旧批', async t => {
  const { a, scope, status, peer, stageRemoval, snapshot, remove, now, expire } = await fixture(t)
  const b = await peer()
  const before = await status()
  const pending = await stageRemoval(before)
  await a.call('control.append', snapshot(before))
  await assert.rejects(a.call('control.removeTemporary', pending), /REVISION_STALE/)
  const current = await status()
  const old = await stageRemoval(current)
  expire()
  const held = await b.call<State>('control.acquire', { ...scope, requestId: randomUUID(), confirmed: true,
    expectedFence: current.fence, expectedHeadHash: current.head!.hash })
  await assert.rejects(a.call('control.removeTemporary', old), /LEASE_STALE/)
  const ready = await b.call<State>('control.confirmRecovery', { ...scope, requestId: randomUUID(), verified: true,
    expectedRevision: held.revision, fence: held.fence, headHash: held.head!.hash, deletionSeq: held.deletionSeq })
  const { chunks: _, ...request } = remove(ready)
  await assert.rejects(b.call('control.removeTemporary', { ...request, batchId: old.batchId,
    hashes: old.hashes, expiresAt: now() + 300_000 }), /INCOMPLETE_BATCH/)
  assert.deepEqual(await status(), ready)
})

test('P17 · 云端删除与完整快照同事务，提交失败后沿原基线重试，旧分片失效', async t => {
  const { a, scope, status, remove, snapshot } = await fixture(t)
  assert.equal(needsControlSignature('control.removeTemporary'), true)
  const old = await status()
  const request = remove(old)
  const commit = (parameters = {}) => a.call<Manifest>('control.removeTemporary', { ...request, ...parameters })
  await assert.rejects(commit({ confirmed: false }), /CONFIRMATION_REQUIRED/)
  await assert.rejects(commit({ membershipId: undefined }), /REVISION_STALE/)
  await assert.rejects(commit({ roomRevision: request.roomRevision + 1 }), /REVISION_STALE/)
  await assert.rejects(commit({ previous: null }), /REVISION_STALE/)
  await assert.rejects(commit({ expectedDeletionSeq: 1 }), /REVISION_STALE/)
  await assert.rejects(commit({ kind: 'delta' }), /SNAPSHOT_REQUIRED/)
  await assert.rejects(commit({ reference: randomUUID() }), /INVALID_INPUT/)
  await assert.rejects(commit({ commitSeq: request.commitSeq + 1 }), /HISTORY_GAP/)
  const full = Buffer.alloc(256 * 1024).toString('base64')
  await assert.rejects(commit({ chunks: [full, full, full, full, 'YQ=='] }), /TOO_LARGE/)
  assert.deepEqual(await status(), old)
  assert.deepEqual(await a.call('control.deletions', scope), { items: [], next: 0, deletionSeq: 0 })
  const receipt = await commit()
  assert.deepEqual(await commit(), receipt)
  assert.equal(receipt.previous, old.head!.hash)
  assert.equal(receipt.position, old.head!.position + 1)
  const current = await status()
  assert.equal(current.head?.hash, receipt.hash)
  assert.equal(current.deletionSeq, 1)
  assert.equal(current.reconciledDeletionSeq, 1)
  assert.equal(current.restricted, false)
  assert.deepEqual(await a.call('control.deletions', scope), {
    items: [{ kind: 'temporary-v1', seq: 1, reference: request.reference, position: old.head!.position }],
    next: 1, deletionSeq: 1,
  })
  await assert.rejects(a.call('control.removeTemporary', { ...remove(current), reference: request.reference }),
    /REQUEST_CONFLICT/)
  const cursor = { ...scope, controlRevision: current.revision, deletionSeq: 1 }
  await assert.rejects(a.call('control.chunk', { ...cursor, position: old.head!.position, index: 0 }),
    /SNAPSHOT_REQUIRED/)
  const read = await a.call<{ items: Manifest[] }>('control.sync', cursor)
  assert.deepEqual(read.items.map(item => item.hash), [receipt.hash])
  const next = await a.call<Manifest>('control.append', snapshot(current))
  assert.equal(next.deletionSeq, 1)
  assert.equal(next.previous, receipt.hash)
  await a.call('control.removeTemporary', remove(await status()))
  assert.equal((await status()).reconciledDeletionSeq, 2)
  assert.deepEqual(await commit(), receipt)
  assert.equal((await status()).deletionSeq, 2)
})

test('P17 · 大群仅可核对本项目下的目标群，按群席位、修订、独立暂停和结项复核', async t => {
  const { a, scope, status, remove } = await fixture(t)
  const old = await status()
  const another = await a.call<ConversationView>('chat.create', { kind: 'project', title: '其他年报' })
  const task = await a.call<ConversationView>('chat.create', { kind: 'task', title: '译稿', parentId: scope.projectId })
  const target = remove(old, task)
  await assert.rejects(a.call('control.removeTemporary', remove(old, another)), /FORBIDDEN/)
  await assert.rejects(a.call('control.removeTemporary', { ...target, membershipId: another.membershipId }),
    /REVISION_STALE/)
  const pauseId = randomUUID()
  const held = await a.call<State>('control.pause', { projectId: task.id, requestId: pauseId, expectedRevision: 0 })
  await assert.rejects(a.call('control.removeTemporary', target), /BLOCKED/)
  assert.deepEqual(await status(), old)
  await a.call('control.withdrawPause', { projectId: task.id, requestId: randomUUID(),
    pauseId, expectedRevision: held.revision })
  await a.call('control.removeTemporary', target)
  const current = await status()
  const child = await a.call<State>('control.status', { projectId: task.id })
  assert.equal(child.restricted, false)
  assert.equal(child.deletionSeq, 0)
  assert.equal(current.deletionSeq, 1)
  const { groupIds, grants, released } = await a.call<ProjectGrants>('control.projectGrants', scope)
  const closed = await a.call<ProjectGrants>('control.revokeProjectGrants', {
    ...scope, fence: current.fence, expectedRevision: current.revision, expected: { groupIds, grants, released },
  })
  assert.equal(closed.closed, true)
  await assert.rejects(a.call('control.removeTemporary', remove(current)), /BLOCKED/)
  await assert.rejects(a.call('control.removeTemporary', remove(current, task)), /BLOCKED/)
  assert.deepEqual(await status(), current)
})

async function reserve(a: SyncClient, projectId: string) {
  const lease = await a.call<State>('control.acquire', {
    projectId, requestId: randomUUID(), expectedFence: 0, confirmed: true,
  })
  const op = {
    projectId, actorDeviceId: a.session.deviceId, fence: lease.fence, expectedRevision: lease.revision,
    confirmed: true, recoverable: true, expiresAt: Date.now() + 120_000,
    decisionId: randomUUID(), attemptId: randomUUID(), operationId: randomUUID(), effectId: randomUUID(),
    approvalId: randomUUID(), action: 'send', objectId: 'report', purpose: 'submit', inputVersion: 'v1',
    recipientId: 'fixture', endpointId: 'local', contentHash: 'a'.repeat(64), parametersHash: 'b'.repeat(64),
  }
  await a.call('control.approve', op)
  await a.call('control.prepare', op)
  return op
}

test('P17 · 预览后子群出现未决操作，云端保留原进度，核对回执后才允许移除', async t => {
  const { a, scope, status, remove, stageRemoval } = await fixture(t)
  const child = await a.call<ConversationView>('chat.create', { kind: 'task', title: '核对', parentId: scope.projectId })
  const before = await status()
  const proposed = remove(before)
  const staged = await stageRemoval(before)
  const op = await reserve(a, child.id)
  await assert.rejects(a.call('control.removeTemporary', proposed), /BLOCKED/)
  await assert.rejects(a.call('control.removeTemporary', staged), /BLOCKED/)
  // The embedded service records the decision only. No external sender runs.
  const released = await a.call<{ maySend: boolean }>('control.release', op)
  assert.equal(released.maySend, true)
  await assert.rejects(a.call('control.removeTemporary', proposed), /BLOCKED/)
  assert.deepEqual(await status(), before)
  await a.call('control.receipt', { ...op, result: 'completed', evidenceHash: 'c'.repeat(64) })
  const committed = await a.call<Manifest>('control.removeTemporary', proposed)
  assert.equal(committed.deletionSeq, 1)
})

for (const legacy of [false, true]) {
  test(`P17 · ${legacy ? '旧项目' : '新项目'}子群成员重建身份后隐藏回单，未核销时仍阻止主群移除`, async t => {
    const { a, b, db, scope, status, remove } = await fixture(t)
    const password = randomUUID()
    const member = await b.register('译者', password)
    const { id } = await a.call<{ id: string }>('chat.request', { accountId: member.accountId })
    await b.call('chat.respond', { requestId: id, accept: true })
    const child = await a.call<ConversationView>('chat.create', {
      kind: 'task', title: '核对', parentId: scope.projectId, memberIds: [member.accountId],
    })
    if (legacy) {
      const root = db.get<Room>('chat.rooms', scope.projectId)!
      delete root.taskIndex
      db.set('chat.rooms', root.id, root)
      index(db, 'tasks', [root.id], child.id, true)
      await a.call('chat.create', { kind: 'task', title: '新建小群', parentId: root.id })
    }
    const other = await a.call<ConversationView>('chat.create', { kind: 'project', title: '无关项目' })
    await a.call('control.release', await reserve(a, other.id))
    const before = await status()
    const proposed = remove(before)
    const op = await reserve(a, child.id)
    await a.call('control.release', op)
    assert.deepEqual(await a.call('control.pendingCount', scope), { pending: 1, receipts: 1 })
    await b.rebuildIdentity(password, { confirmed: true })
    assert.deepEqual(await a.call('control.pendingCount', scope), { pending: 0, receipts: 0 })
    assert.deepEqual(await a.call('control.receiptDetails', scope), [])
    await assert.rejects(a.call('control.removeTemporary', proposed), /CONTROL_BLOCKED/)
    assert.deepEqual(await status(), before)
    assert.deepEqual(await a.call('control.deletions', scope), { items: [], next: 0, deletionSeq: 0 })
    await a.call('chat.remove', { conversationId: child.id, accountId: member.accountId, revision: child.revision })
    assert.deepEqual(await a.call('control.pendingCount', scope), { pending: 1, receipts: 1 })
    await assert.rejects(a.call('control.removeTemporary', proposed), /CONTROL_BLOCKED/)
    await a.call('control.receipt', { ...op, result: 'completed', evidenceHash: 'c'.repeat(64) })
    const committed = await a.call<Manifest>('control.removeTemporary', proposed)
    assert.equal(committed.deletionSeq, 1)
    assert.deepEqual(await a.call('control.pendingCount', { projectId: other.id }), { pending: 1, receipts: 1 })
  })
}

test('P17 · 子群队列记录缺失时不移除，恢复记录后只读核对过期预留', async t => {
  const { a, db, scope, status, remove, advance } = await fixture(t)
  const child = await a.call<ConversationView>('chat.create', { kind: 'task', title: '核对', parentId: scope.projectId })
  const before = await status()
  const proposed = remove(before)
  const op = await reserve(a, child.id)
  const table = bucket({ key: key('project', child.id) }, 'decisions')
  const saved = db.get<Decision>(table, op.decisionId)!
  db.delete(table, op.decisionId)
  await assert.rejects(a.call('control.removeTemporary', proposed), /CONTROL_HISTORY_GAP/)
  // Missing revision data is not proof of expiry.
  db.set(table, op.decisionId, { ...saved, parentRevision: undefined })
  await assert.rejects(a.call('control.removeTemporary', proposed), /CONTROL_HISTORY_GAP/)
  assert.deepEqual(await status(), before)
  db.set(table, op.decisionId, saved)
  advance(61_000)
  assert.deepEqual(await a.call('control.pendingCount', scope), { pending: 0, receipts: 0 })
  const committed = await a.call<Manifest>('control.removeTemporary', proposed)
  assert.equal(committed.deletionSeq, 1)
  assert.deepEqual(db.get(table, op.decisionId), saved)
})

test('P17 · 删除请求回执落库失败时回滚全部变化，原请求可重试', async t => {
  const { a, db, scope, status, remove } = await fixture(t)
  const before = await status()
  const proposed = remove(before)
  const table = bucket({ key: key('project', scope.projectId) }, 'requests')
  const write = db.set.bind(db)
  db.set = (name, row, value) => {
    write(name, row, value)
    if (name === table) throw new Error('SIMULATED_RECEIPT_FAILURE')
  }
  try { await assert.rejects(a.call('control.removeTemporary', proposed), /SIMULATED_RECEIPT_FAILURE/) }
  finally { db.set = write }
  assert.deepEqual(await status(), before)
  assert.deepEqual(await a.call('control.deletions', scope), { items: [], next: 0, deletionSeq: 0 })
  const committed = await a.call<Manifest>('control.removeTemporary', proposed)
  assert.equal(committed.deletionSeq, 1)
  assert.deepEqual(await a.call('control.removeTemporary', proposed), committed)
})

test('P17 · 旧协议记录不能按引用前缀放行，后续普通快照和换代也不能解除冻结', async t => {
  const { a, scope, status, peer, remove, snapshot, expire } = await fixture(t)
  const b = await peer()
  await a.call('control.removeTemporary', remove(await status()))
  const prior = await status()
  const referenceLike = reference()
  await a.call('control.tombstone', { ...scope, reference: referenceLike,
    requestId: randomUUID(), confirmed: true, expectedRevision: prior.revision })
  const held = await status()
  assert.equal(held.deletionSeq, 2)
  assert.equal(held.reconciledDeletionSeq, 1)
  assert.equal(held.restricted, true)
  assert.deepEqual(await a.call('control.deletions', { ...scope, after: 1 }), {
    items: [{ reference: referenceLike, seq: 2, position: prior.head!.position }], next: 2, deletionSeq: 2,
  })
  await a.call('control.append', snapshot(held))
  const later = await status()
  assert.equal(later.restricted, true)
  await assert.rejects(a.call('control.removeTemporary', remove(later)), /BLOCKED/)
  await assert.rejects(a.call('control.check', { ...scope, expectedRevision: later.revision, fence: later.fence }),
    /BLOCKED/)
  expire()
  const pending = await b.call<State>('control.acquire', { ...scope, requestId: randomUUID(), confirmed: true,
    expectedFence: later.fence, expectedHeadHash: later.head!.hash })
  assert.equal(pending.recoveryPending, true)
  await assert.rejects(b.call('control.confirmRecovery', { ...scope, requestId: randomUUID(), verified: true,
    expectedRevision: pending.revision, fence: pending.fence, deletionSeq: pending.deletionSeq,
    headHash: pending.head!.hash }), /RECOVERY_REQUIRED/)
  assert.equal((await status()).recoveryPending, true)
})

test('P17 · 暂停、移交、旧代和待核对接管均阻止摘录删除，核准后允许新代继续', async t => {
  const { a, scope, status, peer, remove } = await fixture(t)
  const b = await peer()
  const old = await status()
  const pauseId = randomUUID()
  const stopped = await a.call<State>('control.pause', { ...scope, requestId: pauseId, expectedRevision: old.revision })
  await assert.rejects(a.call('control.removeTemporary', remove(stopped)), /BLOCKED/)
  const ready = await a.call<State>('control.withdrawPause', { ...scope, requestId: randomUUID(),
    expectedRevision: stopped.revision, pauseId })
  const transferId = randomUUID()
  const moving = await b.call<State>('control.acquire', {
    ...scope, requestId: transferId, expectedFence: ready.fence, confirmed: true, expectedHeadHash: ready.head!.hash,
  })
  await assert.rejects(a.call('control.removeTemporary', remove(moving)), /RECOVERY_REQUIRED/)
  const pending = await a.call<State>('control.handoff', {
    ...scope, transferId, requestId: randomUUID(), fence: moving.fence, headHash: moving.head!.hash, finalSynced: true,
  })
  await assert.rejects(a.call('control.removeTemporary', remove(ready)), /LEASE_STALE/)
  await assert.rejects(b.call('control.removeTemporary', remove(pending)), /RECOVERY_REQUIRED/)
  const verified = await b.call<State>('control.confirmRecovery', {
    ...scope, requestId: randomUUID(), expectedRevision: pending.revision, fence: pending.fence,
    headHash: pending.head!.hash, verified: true, deletionSeq: pending.deletionSeq,
  })
  const receipt = await b.call<Manifest>('control.removeTemporary', remove(verified))
  assert.equal(receipt.fence, moving.fence + 1)
  assert.equal(receipt.commitSeq, 1)
  assert.equal(receipt.deletionSeq, 1)
})

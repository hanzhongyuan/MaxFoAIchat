import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import type { SyncClient } from '../src/app/sync/index.ts'
import type { RelayWire } from '../src/cloud/chat/relay-contract.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import type { ControlStatus, Manifest } from '../src/cloud/control/index.ts'
import { answer, excerpt, fixture } from './p31-relay-fixture.ts'

// A signed removal with an opaque snapshot, as in the P17 cloud tests.
async function prepare(owner: SyncClient, project: ConversationView, target = project) {
  const scope = { projectId: project.id }
  const status = () => owner.call<ControlStatus>('control.status', scope)
  const lease = await owner.call<ControlStatus>('control.acquire', {
    ...scope, requestId: randomUUID(), confirmed: true, expectedFence: 0,
  })
  const chunks = () => [randomBytes(64).toString('base64')]
  const snapshot = { ...scope, kind: 'snapshot', contract: 'maxfo.project.snapshot.1', fence: lease.fence,
    previous: null, batchId: randomUUID(), commitSeq: 1, controlRevision: lease.revision, deletionSeq: 0, chunks: chunks() }
  const head = await owner.call<Manifest>('control.append', snapshot)
  const request = { ...snapshot, requestId: randomUUID(), batchId: randomUUID(), confirmed: true,
    reference: 'temporary-v1:' + randomBytes(32).toString('hex'), previous: head.hash, commitSeq: 2,
    conversationId: target.id, membershipId: target.membershipId, roomRevision: target.revision,
    expectedRevision: lease.revision, expectedDeletionSeq: 0, controlRevision: lease.revision + 1,
    deletionSeq: 1, chunks: chunks() }
  const before = await status()
  const commit = () => owner.call<Manifest>('control.removeTemporary', request)
  const blocked = async () => {
    await assert.rejects(commit(), /CONTROL_BLOCKED/)
    assert.deepEqual(await status(), before)
    assert.deepEqual(await owner.call('control.deletions', scope), { items: [], next: 0, deletionSeq: 0 })
  }
  return { commit, blocked }
}

async function assignment(t: TestContext, sibling = false) {
  const f = await fixture(t)
  const { requester, reviewer, payer, room, grant, data, project } = f
  const target = sibling ? await requester.call<ConversationView>('chat.create',
    { kind: 'task', parentId: project.id, title: '同项目另一小群' }) : project
  const removal = await prepare(requester, project, target)
  const { agentId } = grant
  const command = { grantId: grant.id, modelRevision: 'a'.repeat(64) }
  await payer.call('chat.allowRelay', { ...command, allow: true })
  const sent = await requester.send(room.id, excerpt, { expectedRevision: room.revision, data })
  const member = (await reviewer.refresh()).conversations.find(r => r.id === room.id)!
  await reviewer.sync(room.id)
  const { fence } = await reviewer.call<ControlStatus>('control.acquire', {
    requestId: randomUUID(), agentId, expectedFence: 0, confirmed: true,
  })
  const claim = { ...data.delegation, agentId, fence, messageId: sent.id, membershipId: member.membershipId,
    conversationId: room.id, revision: room.revision }
  const start = () => reviewer.call('chat.claimPartner', claim)
  const queue = () => reviewer.call('chat.queueRelay', claim)
  const run = async () => {
    const job = await payer.call<{ claimed: boolean, request: RelayWire }>('chat.claimRelay', command)
    assert.equal(job.claimed, true)
    return payer.sealRelay(job.request.route, 'answer', answer)
  }
  return { ...f, ...removal, claim, command, start, queue, run }
}

test('P17 · 项目摘录删除等待子群已认领的协作交付，原单不丢失也不重复执行', async t => {
  const { requester, reviewer, payer, room, project, claim, command, start, queue, run, blocked, commit } = await assignment(t)
  assert.deepEqual(await start(), { claimed: true })
  assert.deepEqual(await requester.call('control.pendingCount', { projectId: project.id }), { pending: 0, receipts: 0 })
  await blocked()
  assert.deepEqual(await queue(), { queued: true })
  await blocked()
  const response = await run()
  await blocked()
  assert.deepEqual(await reviewer.call('chat.checkPartner', claim), { valid: true })
  assert.deepEqual(await payer.call('chat.checkRelay', command), { valid: true })
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  assert.deepEqual(await payer.call('chat.completeRelay', { ...command, answer: response }), { completed: true })
  await blocked()
  const reply = await reviewer.send(room.id, answer, { agentId: claim.agentId, replyTo: claim.messageId })
  assert.equal(reply.status, 'sent')
  const receipt = await commit()
  assert.equal(receipt.deletionSeq, 1)
  assert.deepEqual(await commit(), receipt)
  assert.deepEqual(await requester.call('chat.partnerReceipt', {
    ...claim, membershipId: room.membershipId, replyId: reply.id,
  }), { valid: true })
  assert.deepEqual(await start(), { claimed: false })
})

test('P17 · 代发结果未知时同项目另一群仍须等待，明确撤权后可移除且旧单不能重放', async t => {
  const { payer, grant, command, start, queue, run, blocked, commit } = await assignment(t, true)
  assert.deepEqual(await start(), { claimed: true })
  assert.deepEqual(await queue(), { queued: true })
  const response = await run()
  assert.deepEqual(await payer.call('chat.failRelay', command), { failed: true })
  await blocked()
  assert.deepEqual(await start(), { claimed: false })
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  await payer.call('chat.revoke', { id: grant.id })
  assert.equal((await commit()).deletionSeq, 1)
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  assert.deepEqual(await payer.call('chat.completeRelay', { ...command, answer: response }), { completed: false })
})

test('P17 · 未认领的授权和同一群主其他项目中的未结认领互不阻塞', async t => {
  const { requester, reviewer, start, claim, commit } = await assignment(t)
  assert.equal((await commit()).deletionSeq, 1)
  assert.deepEqual(await start(), { claimed: true })
  const other = await requester.call<ConversationView>('chat.create', { kind: 'project', title: '独立项目' })
  assert.equal((await (await prepare(requester, other)).commit()).deletionSeq, 1)
  assert.deepEqual(await reviewer.call('chat.checkPartner', claim), { valid: true })
})

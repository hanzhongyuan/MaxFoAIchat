import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import type { RelayWire } from '../src/cloud/chat/relay-contract.ts'
import { answer, excerpt, fixture } from './p31-relay-fixture.ts'

// Exercise the authenticated cloud boundary without starting a model or a host.
async function assignment(t: TestContext, disclose = true) {
  const f = await fixture(t)
  const { requester, reviewer, payer, room, grant, data } = f
  const { agentId, id: grantId } = grant
  const command = { grantId, modelRevision: 'a'.repeat(64) }
  const pending = () => f.db.list<string>(JSON.stringify(['chat.relayPending', grantId]))
  const allow = { ...command, allow: true }
  await assert.rejects(reviewer.call('chat.allowRelay', allow), /FORBIDDEN/)
  assert.deepEqual(await payer.call('chat.allowRelay', allow), { enabled: true })
  const ready = async () => !!(await payer.refresh()).relayDevices?.find(row => row.grantId === grantId)?.ready
  const { assignment, delegation } = data
  const sent = await requester.send(room.id, excerpt, {
    expectedRevision: room.revision, data: disclose ? data : { assignment, delegation },
  })
  const member = (await reviewer.refresh()).conversations.find(r => r.id === room.id)!
  await reviewer.sync(room.id)
  const { fence } = await reviewer.call<{ fence: number }>('control.acquire', {
    requestId: randomUUID(), agentId, expectedFence: 0, confirmed: true,
  })
  const claim = { ...delegation, agentId, fence, messageId: sent.id, membershipId: member.membershipId,
    conversationId: room.id, revision: room.revision }
  assert.deepEqual(await reviewer.call('chat.claimPartner', claim), { claimed: true })
  assert.equal(await ready(), false)
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  assert.deepEqual(await reviewer.call('chat.queueRelay', claim), { queued: disclose })
  assert.equal(await ready(), disclose)
  assert.equal(pending().length, disclose ? 1 : 0)
  const result = () => reviewer.call('chat.relayResult', claim)
  const reply = () => reviewer.send(room.id, answer, { agentId, replyTo: sent.id })
  async function claimOnce() {
    const receipt = await payer.call<{ claimed: boolean; request: RelayWire }>('chat.claimRelay', command)
    assert.equal(receipt.claimed, true)
    assert.deepEqual(pending(), [])
    assert.equal(await ready(), false)
    assert.equal(await payer.openRelay(receipt.request, 'request'), excerpt)
    assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
    assert.deepEqual(await payer.call('chat.checkRelay', command), { valid: true })
    return payer.sealRelay(receipt.request.route, 'answer', answer)
  }
  return { ...f, claim, command, allow, ready, claimOnce, result, reply, pending }
}

test('P31 云端 · 旧派工未单独披露时，付款和本机许可均不能产生代发单', async t => {
  const f = await assignment(t, false)
  assert.deepEqual(await f.payer.call('chat.claimRelay', f.command), { claimed: false })
  assert.deepEqual(await f.result(), { status: 'invalid' })
  assert.deepEqual(f.db.list('chat.relayOffers'), [])
  assert.deepEqual(f.db.list('chat.relayJobs'), [])
})

test('P31 云端 · 仅原认领者收回同单答复，提前回复回滚，完成回执不被未知状态覆盖', async t => {
  const { reviewer, requester, payer, room, command, claim, claimOnce, result, reply, db, sends } = await assignment(t)
  assert.deepEqual(await reviewer.call('chat.claimRelay', command), { claimed: false })
  assert.deepEqual(await payer.call('chat.claimRelay', { ...command, modelRevision: 'b'.repeat(64) }), { claimed: false })
  assert.deepEqual(await result(), { status: 'waiting' })
  const response = await claimOnce()
  assert.deepEqual(await result(), { status: 'running' })
  await assert.rejects(reply(), /CHAT_RELAY_STALE/)
  assert.deepEqual(await reviewer.call('chat.checkPartner', claim), { valid: true })
  await assert.rejects(payer.call('chat.completeRelay', { ...command,
    answer: { ...response, route: { ...response.route, materialVersion: 'different' } },
  }), /CHAT_RELAY_INVALID/)
  await assert.rejects(payer.call('chat.completeRelay', { ...command, answer: sends[0].relay }), /ENVELOPE_UNVERIFIED/)
  const submission = { ...command, answer: response }
  assert.deepEqual(await payer.call('chat.completeRelay', submission), { completed: true })
  assert.deepEqual(await payer.call('chat.completeRelay', submission), { completed: false })
  assert.deepEqual(await payer.call('chat.failRelay', command), { failed: false })
  assert.deepEqual(await payer.call('chat.relayResult', claim), { status: 'invalid' })
  assert.deepEqual(await result(), { status: 'ready', answer: response })
  const delivered = await reply()
  assert.equal(delivered.status, 'sent')
  assert.deepEqual(await result(), { status: 'invalid' })
  const saved = JSON.stringify([db.list('chat.relayOffers'), db.list('chat.relayJobs')])
  assert.ok(!saved.includes(excerpt) && !saved.includes(answer))
  const request = sends[0].relay as RelayWire
  const replyWire = sends.at(-1)!
  assert.ok(!saved.includes(request.ciphertext) && !saved.includes(response.ciphertext))
  assert.equal((await requester.call<{ id: string }>('chat.send', sends[0])).id, claim.messageId)
  await assert.rejects(requester.call('chat.send', { ...sends[0], relay: { ...request, ciphertext: 'changed' } }),
    /CHAT_MESSAGE_CONFLICT/)
  assert.equal((await reviewer.call<{ id: string }>('chat.send', replyWire)).id, delivered.id)
  assert.deepEqual(await requester.call('chat.partnerReceipt', {
    ...claim, membershipId: room.membershipId, replyId: delivered.id,
  }), { valid: true })
})

test('P31 云端 · 明确撤销后清除未领的摘录，原消息仍可查回执', async t => {
  const { requester, payer, grant, room, pending, claim, sends, command } = await assignment(t)
  await payer.call('chat.revoke', { id: grant.id })
  assert.deepEqual(pending(), [])
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  assert.equal((await requester.call<{ id: string }>('chat.receipt', {
    conversationId: room.id, membershipId: room.membershipId, clientId: sends[0].clientId,
  })).id, claim.messageId)
})

test('P31 云端 · 显式结束清除未交付的回信密文，不允许原受托设备再取回', async t => {
  const { requester, payer, command, grant, db, result, claimOnce } = await assignment(t)
  const response = await claimOnce()
  assert.deepEqual(await payer.call('chat.completeRelay', { ...command, answer: response }), { completed: true })
  assert.ok(JSON.stringify(db.list('chat.relayJobs')).includes(response.ciphertext))
  await requester.call('chat.finish', { id: grant.id })
  assert.ok(!JSON.stringify(db.list('chat.relayJobs')).includes(response.ciphertext))
  assert.deepEqual(await result(), { status: 'invalid' })
})

test('P31 云端 · 领单和回复写入失败时，密文清理与各自的事务一起回滚', async t => {
  const { db, payer, command, ready, pending, claimOnce, reply, result, reviewer, claim } = await assignment(t)
  const before = pending()
  const remove = db.delete.bind(db)
  db.delete = (bucket, id) => {
    const removed = remove(bucket, id)
    if (bucket === JSON.stringify(['chat.relayPending', command.grantId])) throw new Error('claim write failed')
    return removed
  }
  try { await assert.rejects(payer.call('chat.claimRelay', command), /claim write failed/) }
  finally { db.delete = remove }
  assert.equal(await ready(), true)
  assert.deepEqual(pending(), before)
  const response = await claimOnce()
  assert.deepEqual(await payer.call('chat.completeRelay', { ...command, answer: response }), { completed: true })
  const write = db.set.bind(db)
  db.set = (bucket, id, value) => {
    write(bucket, id, value)
    if (bucket === 'chat.receipts') throw new Error('reply write failed')
  }
  try { assert.equal((await reply()).status, 'unknown') }
  finally { db.set = write }
  assert.deepEqual(await reviewer.call('chat.checkPartner', claim), { valid: true })
  assert.deepEqual(await result(), { status: 'ready', answer: response })
})

test('P31 云端 · 已领取设备被撤销后，原任务不再允许提交或收回结果', async t => {
  const { payer, command, claimOnce, result } = await assignment(t)
  const response = await claimOnce()
  await payer.call('auth.revokeDevice', { deviceId: payer.session.deviceId })
  await assert.rejects(payer.call('chat.completeRelay', { ...command, answer: response }), /AUTH_DEVICE_REVOKED/)
  assert.deepEqual(await result(), { status: 'invalid' })
})

test('P31 云端 · 父群暂停后撤回仍不能凭旧代次取走摘录', async t => {
  const { requester, payer, command, project, ready, result } = await assignment(t)
  const pauseId = randomUUID()
  await requester.call('control.pause', { projectId: project.id, requestId: pauseId, expectedRevision: 0 })
  assert.equal(await ready(), false)
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  await requester.call('control.withdrawPause', { projectId: project.id, requestId: randomUUID(), pauseId, expectedRevision: 1 })
  assert.equal(await ready(), false)
  assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
  assert.deepEqual(await result(), { status: 'invalid' })
})

for (const change of ['本机停用后重新批准', '撤销协作', '受托执行权到期', '协作到期', '调用结果未知']) {
  test('P31 云端 · ' + change + '，原单不再放行且不接收迟到答复', async t => {
    const { reviewer, payer, command, grant, claim, allow, claimOnce, advance, result } = await assignment(t)
    const response = await claimOnce()
    if (change === '本机停用后重新批准') {
      await payer.call('chat.allowRelay', { grantId: grant.id, allow: false })
      await payer.call('chat.allowRelay', allow)
    } else if (change === '撤销协作') {
      await payer.call('chat.revoke', { id: grant.id })
    } else if (change === '受托执行权到期') {
      advance(300_001)
    } else if (change === '协作到期') {
      for (let step = 0; step < 2; step++) {
        advance(240_000)
        await reviewer.call('control.renew', { agentId: grant.agentId, fence: claim.fence, requestId: randomUUID() })
      }
      advance(120_001)
    } else {
      assert.deepEqual(await payer.call('chat.failRelay', command), { failed: true })
    }
    assert.deepEqual(await payer.call('chat.checkRelay', command), { valid: false })
    assert.deepEqual(await payer.call('chat.completeRelay', { ...command, answer: response }), { completed: false })
    assert.deepEqual(await payer.call('chat.claimRelay', command), { claimed: false })
    assert.deepEqual(await result(), { status: change === '调用结果未知' ? 'unknown' : 'invalid' })
  })
}

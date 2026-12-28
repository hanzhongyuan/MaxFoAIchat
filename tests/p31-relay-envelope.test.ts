import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { disclosureRoute } from '../src/app/sync/relay.ts'
import { relayDigest, relayRoute, type RelayWire } from '../src/cloud/chat/relay-contract.ts'
import type { Collaboration } from '../src/cloud/chat/types.ts'
import { fixture, excerpt, answer } from './p31-relay-fixture.ts'

function recipients(ciphertext: string) {
  const envelope = JSON.parse(Buffer.from(ciphertext, 'base64url').toString())
  return envelope.recipients.map(([id]: [string]) => id).sort()
}

test('P31 · 派工独立摘录信封与回信分属不同收件人，丢回执后保留原签名', async t => {
  const { requester, reviewer, payer, room, grant, data, sends, drop } = await fixture(t)
  const clientId = randomUUID()
  drop()
  const pending = await requester.send(room.id, excerpt, { clientId, data, expectedRevision: room.revision })
  assert.equal(pending.status, 'unknown')
  assert.equal((await requester.sendQueued(clientId)).status, 'queued')
  assert.equal(sends.length, 1)
  const sent = await requester.sendQueued(clientId)
  assert.equal(sent.status, 'sent')
  assert.equal(sends.length, 2)
  assert.deepEqual(sends[0], sends[1])
  const request = sends[0].relay as RelayWire
  const replayed = await requester.call<{id: string}>('chat.send', sends[0])
  assert.equal(replayed.id, sent.id)
  const { relay: _, ...missing } = sends[0]
  await assert.rejects(requester.call('chat.send', missing), /CHAT_MESSAGE_CONFLICT/)
  assert.deepEqual(request.route, relayRoute(grant, clientId, room.revision))
  assert.ok(!JSON.stringify(sends).includes(excerpt))
  assert.deepEqual(recipients(sends[0].ciphertext as string), [grant.requesterId, grant.ownerId].sort())
  assert.deepEqual(recipients(request.ciphertext), [grant.requesterId, grant.payerId].sort())
  assert.equal(await payer.openRelay(request, 'request'), excerpt)
  await assert.rejects(reviewer.openRelay(request, 'request'), /SYNC_RELAY_FORBIDDEN/)
  await assert.rejects(payer.sync(room.id), /CHAT_FORBIDDEN/)
  assert.deepEqual(payer.messages(room.id), [])
  const response = await payer.sealRelay(request.route, 'answer', answer)
  assert.ok(!JSON.stringify(response).includes(answer))
  assert.deepEqual(recipients(response.ciphertext), [grant.payerId, grant.ownerId].sort())
  assert.equal(await reviewer.openRelay(response, 'answer'), answer)
  await assert.rejects(requester.openRelay(response, 'answer'), /SYNC_RELAY_FORBIDDEN/)
  assert.deepEqual(payer.outbox(), [])
  assert.deepEqual(reviewer.outbox(), [])
  assert.deepEqual((await reviewer.sync(room.id)).map(m => m.text), [excerpt])
  for (const field of ['clientId', 'grantId', 'agentId', 'modelId', 'materialVersion', 'taskId', 'conversationId']) {
    const route = { ...request.route, [field]: randomUUID() }
    await assert.rejects(payer.openRelay({ ...request, route }, 'request'), /UNVERIFIED/)
    await assert.rejects(reviewer.openRelay({ ...response, route }, 'answer'), /UNVERIFIED/)
  }
  await assert.rejects(reviewer.openRelay(request, 'answer'), /UNVERIFIED/)
  await assert.rejects(reviewer.sealRelay(request.route, 'answer', answer), /SYNC_RELAY_FORBIDDEN/)
  await assert.rejects(payer.sealRelay(request.route, 'answer', ''), /SYNC_RELAY_TEXT_INVALID/)
})

test('P31 · 旧派工不自动增加收件人，改稿和撤权后不沿用摘录披露许可', async t => {
  const { requester, payer, room, grant, data, sends } = await fixture(t)
  const { assignment, delegation } = data
  const original = await requester.send(room.id, excerpt, { data: { assignment, delegation } })
  assert.equal(Object.hasOwn(sends[0], 'relay'), false)
  const pending = await requester.send(room.id, excerpt, { data, offline: true })
  assert.throws(() => requester.editQueued(pending.clientId, '其他文字'), /SYNC_NOT_EDITABLE/)
  assert.equal(requester.outbox()[0].text, excerpt)
  await assert.rejects(requester.send(room.id, '已修改摘录', { data }), /SYNC_DISCLOSURE_REQUIRED/)
  await assert.rejects(requester.send(room.id, excerpt, {
    data: { ...data, delegation: { ...delegation, materialVersion: 'v4' } },
  }), /SYNC_DISCLOSURE_REQUIRED/)
  await assert.rejects(requester.send(room.id, excerpt, {
    data: { ...data, history: '其他文字' },
  }), /SYNC_DISCLOSURE_REQUIRED/)
  await assert.rejects(requester.send(room.id, excerpt, { data, replyTo: original.id }), /SYNC_RELAY_GRANT_STALE/)
  await assert.rejects(requester.send(room.id, excerpt, { data, attachmentIds: ['file-1'] }), /SYNC_RELAY_GRANT_STALE/)
  await payer.call('chat.revoke', { id: grant.id })
  await assert.rejects(requester.sendQueued(pending.clientId), /SYNC_AUDIENCE_CHANGED|SYNC_RELAY_GRANT_STALE/)
  assert.equal(sends.length, 1)
})

test('P31 · 群主本人付款只封装一个请求收件人，回信由受托人接收', async t => {
  const { requester, reviewer, payer, room, grant, data, sends } = await fixture(t, true)
  assert.equal(grant.requesterId, grant.payerId)
  const sent = await requester.send(room.id, excerpt, { data, expectedRevision: room.revision })
  assert.equal(sent.status, 'sent')
  const request = sends[0].relay as RelayWire
  assert.deepEqual(recipients(request.ciphertext), [grant.requesterId])
  assert.equal(await payer.openRelay(request, 'request'), excerpt)
  const response = await payer.sealRelay(request.route, 'answer', answer)
  assert.equal(await reviewer.openRelay(response, 'answer'), answer)
  assert.deepEqual((await reviewer.sync(room.id)).map(m => m.id), [sent.id])
})

test('P31 / T63 · 只有获准建群的智能体可凭同版新群首单代发', async t => {
  const { requester, reviewer, project, grant, sends } = await fixture(t, true)
  const { agentId, modelId, materialVersion, payerId } = grant
  const terms = { taskId: 'creator-proof', modelId, materialVersion, payerId }
  const offer = await requester.call<Collaboration>('chat.requestCreator', {
    ...terms, conversationId: project.id, membershipId: project.membershipId, revision: project.revision,
    expectedLastSeq: project.lastSeq, requestId: randomUUID(), title: '新校对群', agentId,
    creatorConfirmed: true, invite: true, memoryHistory: true, materials: true, payment: true,
    expiresAt: Date.now() + 600_000,
  })
  await reviewer.call('chat.startTask', {
    id: offer.id, requestId: randomUUID(), creatorAgentId: agentId, cooperate: true, creatorConfirmed: true,
  })
  const state = await requester.refresh()
  const room = state.conversations.find(row => row.id === offer.conversationId)!
  assert.equal(room.revision, 1)
  assert.equal(offer.revision, 1)
  const delegation = { grantId: offer.id, ...terms }
  const data = { assignment: agentId, delegation, relay: { version: 1, digest: relayDigest(delegation, excerpt) } }
  const sent = await requester.send(room.id, excerpt, { data, expectedRevision: room.revision })
  assert.equal(sent.status, 'sent')
  assert.equal(await requester.openRelay(sends[0].relay as RelayWire, 'request'), excerpt)
  assert.throws(() => disclosureRoute(sent, { ...room, creatorAgentId: 'other' }, state, Date.now()), /GRANT_STALE/)
  delete state.collaborations.find(row => row.id === offer.id)!.taskCreation
  assert.throws(() => disclosureRoute(sent, room, state, Date.now()), /GRANT_STALE/)
})

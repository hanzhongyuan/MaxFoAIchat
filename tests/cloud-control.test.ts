import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { authenticate, handleAuth, type Session } from '../src/cloud/auth/index.ts'
import { handleChat, type ChatRequest, type ConversationView } from '../src/cloud/chat/index.ts'
import { controlPayload, handleControl, type ControlStatus, type Manifest } from '../src/cloud/control/index.ts'
import { identityPublic, newIdentity } from '../src/app/sync/envelope.ts'

type Fields = Record<string, unknown>
type OwnerView = Extract<ControlStatus, { expiresAt: number }>
type Dev = Session & { token: string, challenge?: string }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function open(t: TestContext, onDisk = false) {
  const dir = onDisk ? mkdtempSync(join(tmpdir(), 'maxfo-control-')) : ''
  const path = dir ? join(dir, 'authority.sqlite') : ':memory:'
  let db = new SqliteStore(path)
  t.after(() => {
    db.close()
    if (dir) rmSync(dir, { recursive: true })
  })
  const account = { username: '作者', password: randomUUID() }
  const identities = [newIdentity(), newIdentity()]
  const first = await handleAuth(db, 'auth.register', {
    ...account, deviceId: 'office', publicKey: identityPublic(identities[0]),
  }) as Dev
  const other = async (deviceId = 'home') => {
    const pending = await handleAuth(db, 'auth.login', { ...account, deviceId }) as Dev
    await handleAuth(db, 'auth.trustDevice', { deviceId, challenge: pending.challenge }, first.token)
    return { ...authenticate(db, pending.token), token: pending.token }
  }
  const group = handleChat(db, 'chat.create', { kind: 'project', title: '年报' }, first) as ConversationView
  const scope = { projectId: group.id }
  let now = Date.now()
  const notices: string[][] = []
  const signed = (session: Session, action: string, input: Fields) => {
    if (session.accountId !== first.accountId) return input
    const version = session.identityVersion!
    const payload = controlPayload('control.' + action, input, { ...session, identityVersion: version })
    if (!payload) return input
    const privateKey = createPrivateKey({
      key: Buffer.from(identities[version - 1].s, 'base64url'), format: 'der', type: 'pkcs8',
    })
    return { ...input, signature: sign(null, payload, privateKey).toString('base64url') }
  }
  const call = <T = OwnerView>(session: Session, action: string, data: Fields = {}, domain: Fields = scope) =>
    handleControl(db, 'control.' + action, signed(session, action, { ...domain, ...data }),
      session, ids => notices.push(ids), () => now) as T
  const get = () => call(first, 'status')
  const initial = call(first, 'acquire', { confirmed: true, expectedFence: 0, requestId: 'first' })
  assert.equal(initial.fence, 1)
  return {
    first, other, initial, group, get, call, notices, scope, signed, at: () => now,
    password: account.password, futurePublic: identityPublic(identities[1]),
    advance: (amount: number) => { now += amount },
    get db() { return db },
    restart: () => {
      assert.ok(onDisk)
      db.close()
      db = new SqliteStore(path)
    },
  }
}

function proposal(holder: Session, now: number) {
  return {
    approvalId: 'approve1', fence: 1, expectedRevision: 1, confirmed: true, expiresAt: now + 180_000,
    operationId: 'operation1', effectId: 'send1', action: 'send', objectId: 'report', purpose: 'submit',
    actorDeviceId: holder.deviceId, inputVersion: 'v2', recipientId: 'recipient-A', endpointId: 'mailbox-A',
    contentHash: hash('draft'), parametersHash: hash('arguments'), recoverable: true,
    attemptId: 'attempt1', decisionId: 'decision1',
  }
}
interface Decision { status: string, maySend: boolean, receipt?: { evidenceHash: string } }

test('P13 · independent pause requests survive a lost dispatcher, failover and replay', async t => {
  const { first, other, call, initial, get, advance, notices } = await open(t)
  const second = await other()
  const backup = call(first, 'setBackup', {
    expectedRevision: initial.revision, deviceId: second.deviceId, requestId: 'backup',
  })
  const stop = { expectedRevision: backup.revision, requestId: 'pause-1' }
  const pending = call(second, 'pause', stop)
  assert.equal(pending.paused, false)
  assert.equal(pending.restricted, true)
  assert.equal(pending.pendingPauseCount, 1)
  assert.throws(() => call(first, 'check', { fence: 1, expectedRevision: pending.revision }), /BLOCKED/)
  assert.throws(() => call(second, 'pause', { ...stop, expectedRevision: 0 }), /REQUEST_CONFLICT/)
  const two = call(first, 'pause', { expectedRevision: pending.revision, requestId: 'pause-2' })
  assert.equal(call(second, 'pause', stop).pendingPauseCount, 2)
  const withdrawal = { expectedRevision: two.revision, requestId: 'withdraw', pauseId: 'pause-1' }
  assert.throws(() => call(first, 'withdrawPause', withdrawal), /PAUSE_CONFLICT/)
  const one = call(second, 'withdrawPause', withdrawal)
  assert.equal(one.pendingPauseCount, 1)
  assert.equal(one.restricted, true)
  const request = { automatic: true, expectedFence: 1, requestId: 'transfer' }
  assert.throws(() => call(second, 'acquire', request), /LEASE_BUSY/)
  advance(300_001)
  const failover = call(second, 'acquire', request)
  assert.equal(failover.deviceId, 'home')
  assert.equal(failover.fence, 2)
  assert.equal(failover.recoveryPending, true)
  assert.throws(() => call(first, 'renew', { fence: 1, requestId: 'renew-old' }), /LEASE_STALE/)
  assert.throws(() => call(second, 'check', { fence: 2, expectedRevision: failover.revision }), /RECOVERY_REQUIRED/)
  const stopped = call(second, 'acceptPause', {
    expectedRevision: failover.revision, fence: 2, pauseId: 'pause-2', requestId: 'acknowledge',
    devices: [{ accountId: first.accountId, deviceId: first.deviceId }],
  })
  assert.equal(stopped.paused, true)
  assert.equal(stopped.pauseRequests[0].waitingFor.length, 1)
  const verified = call(second, 'confirmRecovery', {
    expectedRevision: stopped.revision, fence: 2, requestId: 'recover', headHash: null, deletionSeq: 0, verified: true,
  })
  assert.throws(() => call(second, 'resume', {
    expectedRevision: verified.revision, fence: 2, requestId: 'resume',
  }), /PAUSE_PENDING/)
  const ack = call(first, 'ackPause', { expectedRevision: verified.revision, requestId: 'ack', pauseId: 'pause-2' })
  const resumed = call(second, 'resume', { expectedRevision: ack.revision, fence: 2, requestId: 'resume' })
  assert.equal(resumed.restricted, false)
  assert.equal(get().paused, false)
  assert.equal(call(first, 'acquire', { confirmed: true, expectedFence: 0, requestId: 'first' }).deviceId, 'home')
  assert.ok(notices.length)
})

test('P13 · takeover confirmation pins the previewed snapshot for live and expired leases', async t => {
  const { first, other, get, call, advance } = await open(t)
  const second = await other()
  const request = { requestId: 'preview', confirmed: true, expectedFence: 1, expectedHeadHash: null }
  const publish = (commitSeq: number, previous: string | null) => call<Manifest>(first, 'append', {
    batchId: 'progress-' + commitSeq, kind: 'snapshot', chunks: [randomBytes(48).toString('base64')],
    fence: 1, controlRevision: 1, commitSeq, previous, contract: '1',
  })
  const a = publish(1, null)
  assert.throws(() => call(second, 'acquire', request), /CONTROL_REVISION_STALE/)
  assert.equal(get().transfer, null)
  assert.equal(get().deviceId, first.deviceId)
  assert.equal(call(first, 'check', { fence: 1, expectedRevision: 1 }).active, true)

  const b = publish(2, a.hash)
  advance(300_001)
  assert.throws(() => call(second, 'acquire', { ...request, expectedHeadHash: a.hash }), /CONTROL_REVISION_STALE/)
  assert.equal(get().revision, 1)
  assert.equal(get().fence, 1)
  const current = { ...request, expectedHeadHash: b.hash }
  const acquired = call(second, 'acquire', current)
  assert.equal(acquired.fence, 2)
  assert.equal(acquired.deviceId, second.deviceId)
  assert.equal(acquired.head?.hash, b.hash)
  assert.equal(call(second, 'acquire', current).fence, 2)
})

test('Live agent handover drains the old writer without moving the project or reissuing authority', async t => {
  const { first, other, call, group, get } = await open(t)
  const second = await other()
  const agent = { agentId: group.managerId }
  const grant = { requestId: 'acquire', expectedFence: 0, confirmed: true }
  call(first, 'acquire', grant, agent)
  assert.throws(() => call(second, 'acquire', { ...grant, expectedFence: 1, confirmed: false }, agent), /CONFIRMATION/)
  const request = { ...grant, expectedFence: 1 }
  const transfer = call(second, 'acquire', request, agent)
  assert.equal(transfer.deviceId, first.deviceId)
  assert.equal(transfer.transfer?.to.deviceId, second.deviceId)
  assert.throws(() => call(first, 'check', { fence: 1, expectedRevision: transfer.revision }, agent), /RECOVERY_REQUIRED/)
  const last = call<Manifest>(first, 'append', {
    fence: 1, kind: 'snapshot', chunks: [randomBytes(48).toString('base64')], batchId: 'last',
    contract: '1', commitSeq: 1, controlRevision: transfer.revision, previous: null,
  }, agent)
  const handoff = { requestId: 'handoff', fence: 1, transferId: 'acquire', finalSynced: true }
  assert.throws(() => call(first, 'handoff', { ...handoff, headHash: null }, agent), /RECOVERY_REQUIRED/)
  const newLease = call(first, 'handoff', { ...handoff, headHash: last.hash }, agent)
  assert.equal(newLease.fence, 2)
  assert.equal(newLease.deviceId, second.deviceId)
  assert.equal(call(second, 'acquire', request, agent).fence, 2)
  assert.throws(() => call(first, 'renew', { requestId: 'late', fence: 1 }, agent), /LEASE_STALE/)
  assert.equal(get().deviceId, first.deviceId)
  assert.equal(get().fence, 1)
})

test('P37, KX10 · revoking a writer cuts delegated writes only, including on an approved operation', async t => {
  const { first, other, call, at, db } = await open(t)
  const second = await other()
  const third = await other('reader')
  const source = { objectId: 'report', purpose: 'submit', expiresAt: at() + 120_000, expectedRevision: 1 }
  const write = {
    ...source, requestId: 'grant-a', deviceId: second.deviceId, rights: ['write'], delegate: true,
  }
  call(first, 'grant', write)
  const derived = { ...write, requestId: 'grant-b', deviceId: third.deviceId, parentId: 'grant-a' }
  assert.throws(() => call(second, 'grant', { ...derived, rights: ['spend'] }), /GRANT_REVOKED/)
  assert.throws(() => call(second, 'grant', { ...derived, expiresAt: at() + 150_000 }), /FORBIDDEN/)
  call(second, 'grant', derived)
  const read = { ...source, requestId: 'reader', deviceId: third.deviceId, rights: ['read'] }
  call(first, 'grant', read)
  const arg = { ...source, grantId: 'grant-b', action: 'write' }
  const valid = call<{ dependencies: unknown[] }>(third, 'checkGrant', arg)
  assert.equal(valid.dependencies.length, 2)
  const plan = { ...proposal(first, at()), actorDeviceId: third.deviceId, action: 'write', grantId: 'grant-b' }
  call(first, 'approve', plan)
  call(first, 'prepare', plan)
  call(first, 'revokeGrant', { requestId: 'undo', grantId: 'grant-a' })
  assert.equal(call<Decision>(first, 'release', plan).status, 'ABORTED')
  assert.throws(() => call(second, 'checkGrant', { ...arg, grantId: 'grant-a' }), /GRANT_REVOKED/)
  assert.throws(() => call(third, 'checkGrant', arg), /GRANT_REVOKED/)
  assert.throws(() => call(third, 'checkGrant', { ...arg, grantId: 'reader' }), /GRANT_REVOKED/)
  assert.ok(call(third, 'checkGrant', { ...arg, grantId: 'reader', action: 'read' }))
  await handleAuth(db, 'auth.revokeDevice', { deviceId: second.deviceId }, first.token)
  assert.throws(() => call(second, 'status'), /FORBIDDEN/)
})

test('Q-01, KX05 · abort survives restart and releases are consumed only once despite a lost response', async t => {
  const { first, call, restart, at } = await open(t, true)
  const p = proposal(first, at())
  call(first, 'approve', p)
  call(first, 'abort', { decisionId: p.decisionId })
  restart()
  assert.equal(call<Decision>(first, 'prepare', p).status, 'ABORTED')
  const next = { ...p, decisionId: 'decision2' }
  assert.throws(() => call(first, 'prepare', { ...next, recoverable: false }), /UNSUPPORTED_EXIT/)
  assert.equal(call<Decision>(first, 'prepare', next).status, 'PREPARED')
  assert.equal(call<Decision>(first, 'prepare', next).maySend, false)
  assert.throws(() => call(first, 'prepare', { ...next, decisionId: 'decision3' }), /EFFECT_CONFLICT/)
  assert.throws(() => call(first, 'release', { ...next, recipientId: 'recipient-B' }), /DECISION_CONFLICT/)
  assert.equal(call<Decision>(first, 'release', next).maySend, true)
  restart()
  assert.equal(call<Decision>(first, 'release', next).maySend, false)
  assert.equal(call<Decision>(first, 'abort', next).status, 'RELEASED_TO_SEND')
  assert.equal(call<Decision[]>(first, 'pending').length, 1)
  call(first, 'pause', { requestId: 'pause', expectedRevision: 1 })
  assert.equal(call<Decision>(first, 'decision', next).maySend, false)
  const receipt = { ...next, evidenceHash: hash('receipt'), result: 'completed' }
  assert.throws(() => call(first, 'receipt', { ...receipt, recipientId: 'recipient-B' }), /RECEIPT_CONFLICT/)
  assert.throws(() => call(first, 'receipt', { ...receipt, result: 'rejected' }), /RECEIPT_UNKNOWN/)
  assert.equal(call<Decision[]>(first, 'pending').length, 1)
  const completed = call<Decision>(first, 'receipt', receipt)
  assert.equal(completed.receipt?.evidenceHash, receipt.evidenceHash)
  assert.deepEqual(call(first, 'receipt', receipt), completed)
  assert.throws(() => call(first, 'receipt', { ...receipt, result: 'rejected' }), /RECEIPT_CONFLICT/)
  assert.deepEqual(call(first, 'pending'), [])
})

test('Late receipts stay associated with the old effect after handover, owner verification is explicit', async t => {
  const { call, first, other, at, advance } = await open(t)
  const second = await other()
  const plan = proposal(first, at())
  call(first, 'approve', plan)
  call(first, 'prepare', plan)
  call(first, 'release', plan)
  advance(300_001)
  call(second, 'acquire', { expectedFence: 1, confirmed: true, requestId: 'new' })
  const result = { ...plan, result: 'completed', evidenceHash: hash('verified by owner') }
  assert.throws(() => call(second, 'receipt', result), /FORBIDDEN/)
  const accepted = call<{ receipt: { source: string } }>(second, 'receipt', { ...result, verifiedByUser: true })
  assert.equal(accepted.receipt.source, 'owner')
  assert.equal(call<Decision>(first, 'decision', plan).maySend, false)
  assert.deepEqual(call(second, 'pending'), [])
})

test('Pause, parent restriction and expiry each prevent a prepared effect leaving the device', async t => {
  const { db, first, group, call, advance, at } = await open(t)
  const task = handleChat(db, 'chat.create', { kind: 'task', title: '翻译', parentId: group.id }, first) as ConversationView
  const sub = { projectId: task.id }
  call(first, 'acquire', { requestId: 'new', expectedFence: 0, confirmed: true }, sub)
  const p = proposal(first, at())
  call(first, 'approve', p, sub)
  call(first, 'prepare', p, sub)
  call(first, 'pause', { requestId: 'freeze', expectedRevision: 1 })
  assert.equal(call(first, 'status', {}, sub).restricted, true)
  assert.equal(call<Decision>(first, 'release', p, sub).status, 'ABORTED')
  const clear = call(first, 'withdrawPause', { requestId: 'thaw', expectedRevision: 2, pauseId: 'freeze' })
  assert.equal(clear.restricted, false)
  assert.throws(() => call(first, 'prepare', { ...p, decisionId: 'stale' }, sub), /APPROVAL_STALE/)
  const q = { ...p, decisionId: 'retry', approvalId: 'new' }
  call(first, 'approve', q, sub)
  call(first, 'prepare', q, sub)
  advance(60_001)
  assert.equal(call<Decision>(first, 'release', q, sub).status, 'ABORTED')
  const r = { ...q, decisionId: 'last' }
  call(first, 'prepare', r, sub)
  call(first, 'pause', { requestId: 'pause-close', expectedRevision: 1 }, sub)
  assert.equal(call<Decision>(first, 'release', r, sub).maySend, false)
})

test('P17 · incomplete encrypted batches cannot advance, control tombstones supersede restored snapshots', async t => {
  const { first, get, call, restart } = await open(t, true)
  const before = { batchId: 'batch-1', fence: 1, controlRevision: 1, previous: null, commitSeq: 1, contract: '1' }
  const part = randomBytes(96).toString('base64')
  const firstChunk = call<{hash: string}>(first, 'stage', { ...before, index: 0, chunk: part })
  const incomplete = { ...before, kind: 'snapshot', hashes: [firstChunk.hash, hash('missing')] }
  assert.throws(() => call(first, 'commit', incomplete), /INCOMPLETE_BATCH/)
  assert.equal(get().head, null)
  restart()
  const second = call<{hash: string}>(first, 'stage', { ...before, index: 1, chunk: randomBytes(96).toString('base64') })
  const complete = { ...incomplete, hashes: [firstChunk.hash, second.hash] }
  const checkpoint = call<Manifest>(first, 'commit', complete)
  assert.equal(checkpoint.position, 1)
  assert.deepEqual(call(first, 'commit', complete), checkpoint)
  assert.throws(() => call(first, 'stage', { ...before, index: 0, chunk: randomBytes(30).toString('base64') }), /BATCH_CONFLICT/)
  const delta = { ...before, previous: checkpoint.hash, kind: 'delta', batchId: 'b2', chunks: [part], commitSeq: 2 }
  assert.throws(() => call(first, 'append', { ...delta, commitSeq: 3 }), /HISTORY_GAP/)
  assert.throws(() => call(first, 'append', { ...delta, previous: null }), /HISTORY_GAP/)
  const next = call<Manifest>(first, 'append', delta)
  assert.equal(next.position, 2)
  const page = call<{ items: {chunks: string[]}[], next: number, hasMore: boolean }>(
    first, 'sync', { controlRevision: 1, limit: 1 })
  assert.equal(page.items[0].chunks[0], part)
  assert.equal(page.next, 1)
  assert.equal(page.hasMore, true)
  call(first, 'tombstone', { requestId: 'erase', reference: randomUUID(), confirmed: true, expectedRevision: 1 })
  restart()
  assert.equal(get().deletionSeq, 1)
  assert.throws(() => call(first, 'sync', { controlRevision: 1 }), /REVISION_STALE/)
  assert.throws(() => call(first, 'sync', { controlRevision: 2, deletionSeq: 1 }), /SNAPSHOT_REQUIRED/)
  const latest = { ...delta, batchId: 'clean', commitSeq: 3, previous: next.hash, deletionSeq: 1, controlRevision: 2 }
  assert.throws(() => call(first, 'append', latest), /SNAPSHOT_REQUIRED/)
  call(first, 'append', { ...latest, kind: 'snapshot', chunks: [randomBytes(96).toString('base64')] })
  const recovered = call<{ items: Manifest[] }>(first, 'sync', { controlRevision: 2, deletionSeq: 1 })
  assert.deepEqual(recovered.items.map(item => item.batchId), ['clean'])
  assert.throws(() => call(first, 'chunk', { controlRevision: 2, deletionSeq: 1, position: 1, index: 0 }), /SNAPSHOT_REQUIRED/)
})

test('Cross-account control is limited to a live grant and the original project membership', async t => {
  const { first, db, call, group, at } = await open(t)
  const friend = await handleAuth(db, 'auth.register', {
    username: '同伴', password: randomUUID(), deviceId: 'partner',
  }) as Dev
  assert.throws(() => call(friend, 'status'), /FORBIDDEN/)
  const request = handleChat(db, 'chat.request', { username: friend.username }, first) as ChatRequest
  handleChat(db, 'chat.respond', { requestId: request.id, accept: true }, friend)
  const invite = { conversationId: group.id, accountId: friend.accountId, memoryHistory: true }
  handleChat(db, 'chat.invite', invite, first)
  assert.ok(!('deviceId' in call<ControlStatus>(friend, 'status')))
  assert.throws(() => call(friend, 'sync', { controlRevision: 1 }), /FORBIDDEN/)
  const pause = { requestId: 'stop', expectedRevision: 1, grantId: 'pause' }
  assert.throws(() => call(friend, 'pause', pause), /FORBIDDEN/)
  const grant = {
    requestId: 'pause', objectId: group.id, purpose: 'control', rights: ['pause'],
    audienceRevision: 2, targetIdentityVersion: friend.identityVersion, expectedRevision: 1,
    accountId: friend.accountId, deviceId: friend.deviceId, expiresAt: at() + 600_000,
  }
  assert.throws(() => call(first, 'grant', { ...grant, targetIdentityVersion: 2 }), /AUDIENCE_STALE/)
  call(first, 'grant', grant)
  assert.equal(call(friend, 'pause', pause).restricted, true)
  call(friend, 'withdrawPause', { requestId: 'clear', pauseId: 'stop', expectedRevision: 2 })
  handleChat(db, 'chat.remove', { ...invite, revision: 2 }, first)
  handleChat(db, 'chat.invite', { ...invite, revision: 3 }, first)
  assert.throws(() => call(friend, 'pause', { ...pause, requestId: 'retry', expectedRevision: 3 }), /GRANT_REVOKED/)
  assert.throws(() => call(first, 'grant', {
    ...grant, requestId: 'delayed', expectedRevision: 3,
  }), /AUDIENCE_STALE/)
})

test('P05 · same device, different identity cannot inherit an agent lease or deferred approval', async t => {
  const { db, first, group, call, at, password, futurePublic } = await open(t)
  const scope = { agentId: group.managerId }
  call(first, 'acquire', { confirmed: true, expectedFence: 0, requestId: 'first' }, scope)
  const plan = proposal(first, at())
  call(first, 'approve', plan, scope)
  call(first, 'prepare', plan, scope)
  const newSession = await handleAuth(db, 'auth.rebuildIdentity', {
    confirmed: true, expectedIdentityVersion: 1, publicKey: futurePublic, password,
  }, first.token) as Dev
  assert.throws(() => call(first, 'status', {}, scope), /FORBIDDEN/)
  assert.equal(call(newSession, 'status', {}, scope).active, false)
  assert.equal(call<Decision>(newSession, 'release', plan, scope).status, 'ABORTED')
  const transfer = call(newSession, 'acquire', { requestId: 'fresh', expectedFence: 1, confirmed: true }, scope)
  assert.equal(transfer.fence, 2)
  assert.equal(transfer.recoveryPending, true)
  assert.throws(() => call(newSession, 'check', { fence: 2, expectedRevision: transfer.revision }, scope), /RECOVERY_REQUIRED/)
})

test('P38 · the device signature binds the exact scope, action, receiver, contents and identity', async t => {
  const { first, db, other, signed, scope, at, call } = await open(t)
  const second = await other()
  const plan = proposal(first, at())
  const unsigned = { ...scope, ...plan }
  const request = signed(first, 'approve', unsigned)
  const run = (data: Fields, session = first, action = 'approve') =>
    handleControl(db, 'control.' + action, data, session, undefined, at)
  assert.throws(() => run(unsigned), /SIGNATURE_INVALID/)
  assert.throws(() => run(request, second), /SIGNATURE_INVALID/)
  assert.throws(() => run(request, first, 'release'), /SIGNATURE_INVALID/)
  assert.throws(() => run({ ...request, recipientId: 'someone-else' }), /SIGNATURE_INVALID/)
  assert.throws(() => run({ ...request, contentHash: hash('substitute') }), /SIGNATURE_INVALID/)
  const reversed = Object.fromEntries(Object.entries(request).reverse())
  run(reversed)
  call(first, 'prepare', plan)
  assert.equal(call<Decision>(first, 'release', plan).maySend, true)
  assert.throws(() => run(request), /APPROVAL_CONFLICT/)
})

test('P25 · independent piece receipts reconstruct a large encrypted snapshot without embedding it in a page', async t => {
  const { first, call, get } = await open(t)
  const chunks = Array.from({ length: 5 }, () => randomBytes(256 * 1024))
  const part = { batchId: 'large', fence: 1 }
  const hashes = chunks.map(c => createHash('sha256').update(c).digest('hex'))
  for (const index of [4, 0, 1, 3, 2, 0]) {
    assert.deepEqual(call(first, 'stage', { ...part, index, chunk: chunks[index].toString('base64') }),
      { index, hash: hashes[index] })
  }
  const common = { ...part, controlRevision: 1, commitSeq: 1, contract: 'report.1', kind: 'snapshot', previous: null }
  assert.throws(() => call(first, 'commit', { ...common, hashes: hashes.slice(0, 4) }), /INCOMPLETE_BATCH/)
  assert.throws(() => call(first, 'commit', { ...common, hashes: hashes.toReversed() }), /INCOMPLETE_BATCH/)
  assert.equal(get().head, null)
  const result = call<Manifest>(first, 'commit', { ...common, hashes })
  assert.equal(result.bytes, chunks.length * 256 * 1024)
  const { items } = call<{ items: Manifest[] }>(first, 'sync', { controlRevision: 1 })
  assert.equal(items.length, 1)
  assert.ok(!('chunks' in items[0]))
  const data = hashes.map((h, index) => {
    const receipt = call<{ hash: string, chunk: string }>(first, 'chunk', { index, position: 1, controlRevision: 1 })
    assert.equal(receipt.hash, h)
    return Buffer.from(receipt.chunk, 'base64')
  })
  assert.deepEqual(Buffer.concat(data), Buffer.concat(chunks))
})

test('P17 · pre-delete staging receipts cannot be published as a post-delete clean snapshot', async t => {
  const { first, call, get } = await open(t)
  const chunk = randomBytes(128).toString('base64')
  const part = { fence: 1, index: 0, batchId: 'before', chunk }
  const item = call<{ hash: string }>(first, 'stage', part)
  call(first, 'tombstone', { reference: 'removed', requestId: 'erase', expectedRevision: 1, confirmed: true })
  assert.throws(() => call(first, 'stage', part), /REVISION_STALE/)
  assert.throws(() => call(first, 'commit', {
    ...part, kind: 'snapshot', controlRevision: 2, deletionSeq: 1,
    contract: '1', commitSeq: 1, previous: null, hashes: [item.hash],
  }), /REVISION_STALE/)
  assert.equal(get().head, null)
})

test('KX05 · the whole release, reservation and approval roll back before a failed commit', async t => {
  const { first, call, db, at } = await open(t)
  const body = proposal(first, at())
  call(first, 'approve', body)
  call(first, 'prepare', body)
  assert.throws(() => db.transaction(() => {
    // The adapter cannot expose this response to an exit until its outer
    // transaction commits. Here the commit is deliberately interrupted.
    assert.equal(call<Decision>(first, 'release', body).maySend, true)
    throw new Error('disconnect before commit')
  }), /disconnect before commit/)
  assert.equal(call<Decision>(first, 'decision', body).status, 'PREPARED')
  assert.equal(call<Decision>(first, 'release', body).maySend, true)
  assert.equal(call<Decision>(first, 'release', body).maySend, false)
})

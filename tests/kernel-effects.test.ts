import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  DecisionParticipant, EffectAuthority, EffectError, EffectLedger, paymentResource,
  type BranchMessage, type Decision, type EffectFailure, type EffectIntent, type EffectReceipt, type LedgerOptions,
} from '../src/kernel/effects/index.ts'

const denied = (code: EffectFailure) => (err: unknown) => err instanceof EffectError && err.code === code

const spec = {
  id: 'project grant', subject: 'A', resource: 'file:budget', actions: ['read', 'write'],
  purpose: 'annual', expiresAt: 1000, delegable: true,
}
const write = {
  grantId: spec.id, subject: spec.subject, action: 'write', resource: spec.resource, purpose: spec.purpose,
}

test('P37 / KX10 revocation reaches delegated paths, not independent sources for the same object', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const auth = new EffectAuthority(db, { now: () => 100 })
  const tool = { ...write, grantId: 'tool', subject: 'exporter' }
  const other = { ...write, grantId: 'read-only', subject: 'B' }
  auth.grant(spec)
  auth.grant({ ...spec, id: other.grantId, subject: other.subject, actions: ['read'], delegable: false })
  auth.delegate(spec.id, { ...spec, id: 'helper', subject: 'worker', actions: ['write'] })
  auth.delegate('helper', { ...spec, id: tool.grantId, subject: tool.subject, actions: ['write'] })
  assert.deepEqual(auth.authorize(tool), [
    { grantId: 'tool', rev: 1 }, { grantId: 'helper', rev: 1 }, { grantId: spec.id, rev: 1 },
  ])
  assert.throws(() => auth.delegate('helper', { ...spec, id: 'read', actions: ['read'] }), denied('ACCESS_DENIED'))
  assert.throws(() => auth.delegate('helper', { ...spec, id: 'other', resource: 'file:other' }), denied('ACCESS_DENIED'))
  assert.throws(() => auth.delegate(spec.id, { ...spec, id: 'expired', expiresAt: 1001 }), denied('ACCESS_DENIED'))
  auth.revoke(spec.id)
  auth.revoke(spec.id)
  db.set('test', 'file', { version: 1, content: 'original' })
  for (const request of [write, tool, other]) {
    assert.throws(() => db.transaction(() => {
      auth.authorize(request)
      db.set('test', 'file', { version: 2, content: 'changed' })
    }), denied('ACCESS_DENIED'))
  }
  assert.deepEqual(db.get('test', 'file'), { version: 1, content: 'original' })
  assert.ok(auth.allows({ ...other, action: 'read' }))
  assert.throws(() => auth.grant(spec), denied('IDEMPOTENCY_CONFLICT'))
  auth.revoke('before grant')
  assert.throws(() => auth.grant({ ...spec, id: 'before grant' }), denied('IDEMPOTENCY_CONFLICT'))
})

test('T31 principal supplied by an untrusted caller cannot elevate its authority, audit omits secrets', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const auth = new EffectAuthority(db, { now: () => 10, policy: a => a.action !== 'read' })
  auth.grant(spec)
  const plugin = auth.forSubject('B')
  assert.equal(plugin.allows(write), false)
  assert.equal(auth.allows({ ...write, action: 'read' }), false)
  assert.ok(!('grant' in plugin) && !('approve' in plugin))
  assert.equal(auth.allows({ ...write, grantId: 'not-a-grant-private-value' }), false)
  assert.equal(auth.history().filter(x => x.event === 'access.denied').length, 3)
  assert.doesNotMatch(JSON.stringify(auth.history()), /not-a-grant-private-value/)
})

test('T65 ownership is conditional on previous fence, independent domains and live authority time', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-fence-'))
  let db = new SqliteStore(join(dir, 'test.sqlite'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  let time = 10
  const now = () => time
  let auth = new EffectAuthority(db, { now })
  const init = { domain: 'D', deviceId: 'one', expectedFence: 0, ttlMs: 50 }
  const lease = auth.acquire(init)
  const other = auth.acquire({ ...init, domain: 'other' })
  assert.equal(auth.renew(other, 100).expiresAt, 110)
  auth.grant({ ...spec, lease })
  auth.delegate(spec.id, { ...spec, id: 'copy' })
  const takeover = { ...init, deviceId: 'two', expectedFence: 1 }
  assert.throws(() => auth.acquire(takeover), denied('FENCE_CONFLICT'))
  db.close()
  time = 60
  db = new SqliteStore(join(dir, 'test.sqlite'))
  auth = new EffectAuthority(db, { now })
  assert.throws(() => auth.renew(lease, 200), denied('LEASE_EXPIRED'))
  const next = auth.acquire(takeover)
  assert.equal(next.fence, 2)
  assert.throws(() => auth.acquire(takeover), denied('FENCE_CONFLICT'))
  assert.throws(() => auth.assertLease(lease), denied('FENCE_CONFLICT'))
  assert.ok(!auth.allows({ ...write, grantId: 'copy' }))
  auth.relinquish(next)
  assert.throws(() => auth.assertLease(next), denied('LEASE_EXPIRED'))
  assert.equal(auth.assertLease(other).deviceId, 'one')
})

const approve = { ...write, grantId: 'approver', subject: 'owner', action: 'approve' }
const verify = { ...approve, action: 'verify' }
const request = { decisionId: 'decision', approvalId: 'approval', deadline: 400 }

function fixture(t: TestContext, options: LedgerOptions = {}, disk = false) {
  const folder = disk ? mkdtempSync(join(tmpdir(), 'maxfo-decision-')) : undefined
  const path = folder && join(folder, 'effects.sqlite')
  const clock = { value: 1 }
  const settings = { now: () => clock.value, simulation: !disk, ...options }
  let db = new SqliteStore(path)
  t.after(() => {
    db.close()
    if (folder) rmSync(folder, { recursive: true, force: true })
  })
  const ledger = new EffectLedger(db, settings)
  const auth = ledger.authority
  auth.grant(spec)
  auth.grant({ ...spec, id: approve.grantId, subject: approve.subject, actions: ['approve', 'verify'] })
  const lease = auth.acquire({ domain: 'project', deviceId: 'computer', expectedFence: 0, ttlMs: 900 })
  const intent: EffectIntent = {
    slot: 'mail', operationId: 'op', effectId: 'fx', businessKey: 'provider-1', lease, access: write,
    target: 'service@local', inputVersion: 'v1', parameters: { recipient: 'Alice', body: 'secret-content' },
    kind: 'irreversible', recovery: 'idempotent',
  }
  const approval = { id: request.approvalId, approver: approve, expiresAt: 500 }
  function restart() {
    assert.ok(path)
    db.close()
    db = new SqliteStore(path)
    return new EffectLedger(db, settings)
  }
  return { db, path, clock, ledger, auth, lease, intent, approval, restart, settings }
}

function receipt(d: Decision): EffectReceipt {
  assert.ok(d.attemptId)
  return {
    attemptId: d.attemptId, effectId: d.effectId, digest: d.digest,
    businessKey: d.businessKey, receiptRef: 'provider:123', outcome: 'confirmed',
  }
}

test('T31 / T32 / P38 reject self-approval, post-filter changes, expired or revoked delegation', t => {
  const { ledger, auth, intent, approval } = fixture(t)
  auth.grant({ ...spec, id: 'self grant', actions: ['approve'] })
  assert.throws(() => ledger.approve(intent, {
    ...approval, approver: { ...approve, grantId: 'self grant', subject: write.subject },
  }), denied('APPROVAL_INVALID'))
  assert.throws(() => ledger.approve({ ...intent, recovery: undefined }, approval), denied('UNSUPPORTED_EFFECT'))
  const variants = [
    { parameters: { recipient: 'Bob', body: 'secret-content' } }, { inputVersion: 'v2' },
    { target: 'different account' }, { parameters: { recipient: 'Alice', body: 'other' } },
    { businessKey: 'changed' }, { operationId: 'different' },
  ]
  ledger.approve(intent, approval)
  for (const [i, change] of variants.entries()) {
    const id = 'change-' + i
    ledger.prepare(intent, { ...request, decisionId: id })
    assert.throws(() => ledger.release(id, { ...intent, ...change }), denied('APPROVAL_INVALID'))
    assert.equal(ledger.state(id), 'ABORTED')
    assert.equal(ledger.approval(approval.id)?.consumedBy, null)
    assert.equal(ledger.pending().length, 0)
  }
  const decision = ledger.prepare(intent, request)
  auth.revoke(spec.id)
  assert.throws(() => ledger.release(decision.id, intent), denied('ACCESS_DENIED'))
  assert.equal(ledger.state(decision.id), 'ABORTED')
  assert.doesNotMatch(JSON.stringify([ledger.approval(approval.id), decision, auth.history()]), /secret-content/)
})

test('T32 / Q-01 one-shot release survives lost reply, takeover, late cancellation and receipt', t => {
  const { ledger, intent, approval, restart, auth, path, settings } = fixture(t, { maxQueries: 2 }, true)
  ledger.approve(intent, approval)
  const prepared = ledger.prepare(intent, request)
  assert.deepEqual(ledger.prepare(intent, request), prepared)
  assert.throws(() => ledger.prepare(intent, { ...request, decisionId: 'other' }), denied('APPROVAL_INVALID'))
  const second = new SqliteStore(path)
  const rival = new EffectLedger(second, settings)
  // Normalized key order is immaterial. The on-disk intent precedes the send.
  const first = ledger.release(prepared.id, { ...intent, parameters: { body: 'secret-content', recipient: 'Alice' } })
  assert.equal(first.issued, true)
  try {
    assert.equal(rival.release(prepared.id, intent).issued, false)
    assert.equal(rival.approval(approval.id)?.consumedBy, prepared.id)
    assert.equal(rival.attempt(prepared.id).state, 'SENT')
  } finally {
    second.close()
  }
  assert.equal(ledger.abort(prepared.id), 'RELEASED_TO_SEND')
  auth.relinquish(intent.lease)
  const lease = auth.acquire({ domain: 'project', deviceId: 'new', expectedFence: 1, ttlMs: 900 })
  const restored = restart()
  assert.equal(restored.release(prepared.id, intent).issued, false)
  const revision = {
    ...intent, lease, previousEffectId: intent.effectId, operationId: 'other-op', effectId: 'other-fx',
    businessKey: 'provider-2', parameters: { recipient: 'Bob' },
  }
  restored.approve(revision, { ...approval, id: 'new' })
  assert.throws(() => restored.prepare(revision, { ...request, decisionId: 'd2', approvalId: 'new' }),
    denied('PENDING_REVIEW'))
  assert.notEqual(restored.claimQuery(prepared.id)?.requestId, restored.claimQuery(prepared.id)?.requestId)
  assert.equal(restored.claimQuery(prepared.id), null)
  restored.cancel(lease.domain, intent.slot)
  const recovered = restart()
  assert.equal(recovered.claimQuery(prepared.id), null)
  assert.equal(recovered.pending()[0].state, 'UNKNOWN')
  const proof = receipt(first.decision)
  assert.throws(() => recovered.recordReceipt(prepared.id, { ...proof, digest: 'changed' }),
    denied('UNTRUSTED_RECEIPT'))
  recovered.recordVerification(prepared.id, { ...proof, receiptRef: 'owner verification' }, verify)
  assert.equal(recovered.attempt(prepared.id).receipt, null)
  const confirmed = recovered.recordReceipt(prepared.id, proof)
  assert.equal(confirmed.state, 'CONFIRMED')
  assert.equal(recovered.atSlot(lease.domain, intent.slot)?.attemptId, confirmed.id)
  assert.equal(confirmed.resolution?.subject, 'owner')
  assert.deepEqual(recovered.recordReceipt(prepared.id, proof), confirmed)
  assert.deepEqual(recovered.pending(), [])
  assert.throws(() => recovered.approve(revision, { ...approval, id: 'late' }), denied('DECISION_ABORTED'))
})

test('Q-01 an empty lookup or timeout is insufficient, sealed negative evidence permits a fresh approved attempt', t => {
  const { ledger, intent, approval, clock } = fixture(t, { queryWindowMs: 3 })
  ledger.approve(intent, approval)
  const d = ledger.prepare(intent, request)
  const first = ledger.release(d.id, intent).decision
  clock.value = 9
  assert.equal(ledger.claimQuery(d.id), null)
  const negative = { ...receipt(first), outcome: 'not_started' as const }
  assert.throws(() => ledger.recordReceipt(d.id, negative), denied('UNTRUSTED_RECEIPT'))
  assert.equal(ledger.attempt(d.id).state, 'UNKNOWN')
  ledger.recordReceipt(d.id, { ...negative, sealed: true })
  assert.equal(ledger.attempt(d.id).state, 'VOID')
  assert.throws(() => ledger.prepare(intent, { ...request, decisionId: 'retry' }), denied('APPROVAL_INVALID'))
  ledger.approve(intent, { ...approval, id: 'another' })
  ledger.prepare(intent, { ...request, decisionId: 'retry', approvalId: 'another' })
  const next = ledger.release('retry', intent)
  assert.ok(next.issued && next.decision.attemptId !== first.attemptId)
  assert.equal(ledger.pending().length, 1)
})

test('Q-01 / P13 abort-before-prepare, overlapping holds, stale approvals and expiry survive restart', t => {
  const { ledger, intent, approval, restart, clock } = fixture(t, {}, true)
  assert.equal(ledger.abort('not found'), 'ABORTED')
  let next = restart()
  assert.throws(() => next.prepare(intent, { ...request, decisionId: 'not found' }), denied('DECISION_ABORTED'))
  next.approve(intent, approval)
  const d = next.prepare(intent, request)
  const auth = next.authority
  auth.hold('project', 'a')
  auth.hold('project', 'b')
  auth.unhold('project', 'a')
  assert.throws(() => auth.assertOpen('project'), denied('DOMAIN_BLOCKED'))
  auth.unhold('project', 'b')
  assert.throws(() => next.release(d.id, intent), denied('APPROVAL_INVALID'))
  assert.equal(next.state(d.id), 'ABORTED')
  next.approve(intent, { ...approval, id: 'current' })
  next.prepare(intent, { ...request, approvalId: 'current', decisionId: 'new' })
  clock.value = request.deadline
  next = restart()
  assert.equal(next.expirePending(), 1)
  assert.equal(next.expirePending(), 0)
  assert.equal(next.release('new', intent).issued, false)
  assert.equal(next.approval('current')?.heldBy, null)
  assert.equal(next.approval('current')?.consumedBy, null)
})

test('release requires an outermost durable commit. A failed intent write or audit cannot grant permission', t => {
  const { ledger, db, intent, approval } = fixture(t)
  ledger.approve(intent, approval)
  const d = ledger.prepare(intent, request)
  assert.throws(() => db.transaction(() => ledger.release(d.id, intent)), denied('TRANSACTION_ACTIVE'))
  const real = new EffectLedger(db, { now: () => 1 })
  assert.throws(() => real.release(d.id, intent), denied('UNSUPPORTED_EFFECT'))
  const write = db.set.bind(db)
  db.set = (bucket, id, value) => {
    if (bucket === 'kernel.effects.audit') throw new Error('no space')
    write(bucket, id, value)
  }
  assert.throws(() => ledger.release(d.id, intent), /no space/)
  db.set = write
  assert.equal(ledger.state(d.id), 'PREPARED')
  assert.equal(ledger.approval(approval.id)?.consumedBy, null)
  assert.equal(ledger.pending().length, 0)
  ledger.revokeApproval(approval.id)
  assert.equal(ledger.release(d.id, intent).issued, false)
})

test('KX05 participant persists early abort and rolls back a failed local reservation atomically', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-participant-'))
  const path = join(dir, 'participant.sqlite')
  let db = new SqliteStore(path)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const participant = () => new DecisionParticipant(db, 'meter', message => message.digest === 'verified')
  let branch = participant()
  const msg: BranchMessage = {
    participant: 'meter', decisionId: 'send', branch: 'a', rev: 1, digest: 'verified', state: 'PREPARED',
  }
  const aborted: BranchMessage = { ...msg, state: 'ABORTED' }
  assert.equal(branch.apply(aborted).state, 'ABORTED')
  db.close()
  db = new SqliteStore(path)
  branch = participant()
  for (const m of [msg, msg, aborted]) assert.equal(branch.apply(m, 'ticket').state, 'ABORTED')
  assert.ok(!branch.reserved('ticket'))
  assert.throws(() => branch.apply({ ...msg, digest: 'unverified' }, 'ticket'), denied('UNTRUSTED_RECEIPT'))
  const independent = { ...msg, branch: 'b' }
  assert.throws(() => db.transaction(() => branch.apply(independent, 'ticket')), denied('TRANSACTION_ACTIVE'))
  const persist = db.set.bind(db)
  db.set = (bucket, id, value) => {
    if (bucket === 'kernel.effects.branches') throw new Error('interrupt before commit')
    persist(bucket, id, value)
  }
  assert.throws(() => branch.apply(independent, 'ticket'), /interrupt/)
  db.set = persist
  assert.ok(!branch.reserved('ticket'))
  const hold = branch.apply(independent, 'ticket')
  assert.deepEqual(branch.apply(independent, 'ticket'), hold)
  assert.ok(branch.reserved('ticket'))
  db.set = (bucket, id, value) => {
    if (bucket === 'kernel.effects.branches') throw new Error('interrupt during abort')
    persist(bucket, id, value)
  }
  assert.throws(() => branch.apply({ ...independent, state: 'ABORTED' }), /interrupt/)
  db.close()
  db = new SqliteStore(path)
  branch = participant()
  assert.ok(branch.reserved('ticket'))
  branch.apply({ ...independent, state: 'ABORTED' })
  assert.ok(!branch.reserved('ticket'))
  const other = { ...independent, rev: 2 }
  branch.apply(other, 'ticket')
  branch.apply({ ...other, state: 'RELEASED_TO_SEND' })
  assert.equal(branch.apply({ ...other, state: 'ABORTED' }).state, 'RELEASED_TO_SEND')
  assert.ok(branch.reserved('ticket'))
})

test('KX05 release waits for every distinct verified participant receipt', t => {
  const { ledger, intent, approval } = fixture(t, {
    verifyPreparation: record => record.reservation === 'trusted',
  })
  const remote = new SqliteStore()
  t.after(() => remote.close())
  const branches = ['owner', 'payer'].map(participant => ({ participant, branch: 'ticket', rev: 1 }))
  ledger.approve(intent, { ...approval, branches })
  assert.throws(() => ledger.prepare(intent, { ...request, branches: [] }), denied('APPROVAL_INVALID'))
  const d = ledger.prepare(intent, { ...request, branches })
  for (const b of branches) {
    assert.throws(() => ledger.release(d.id, intent), denied('RECEIPTS_INCOMPLETE'))
    const participant = new DecisionParticipant(remote, b.participant, msg => msg.digest === d.digest,
      { simulation: true })
    const response = participant.apply({ ...b, decisionId: d.id, digest: d.digest, state: d.state }, 'trusted')
    assert.throws(() => ledger.acceptPreparation({ ...response, reservation: 'unknown' }), denied('UNTRUSTED_RECEIPT'))
    assert.throws(() => ledger.acceptPreparation({ ...response, rev: 2 }), denied('UNTRUSTED_RECEIPT'))
    ledger.acceptPreparation(response)
    ledger.acceptPreparation(response)
  }
  assert.ok(ledger.release(d.id, intent).issued)
  assert.equal(ledger.decision(d.id)?.receipts.length, 2)
})

function paid(intent: EffectIntent, auth: EffectAuthority, strict = false): EffectIntent {
  const payment = { payer: 'model owner', grantId: 'payment', strict }
  auth.grant({
    ...spec, id: payment.grantId, resource: paymentResource(payment.payer, intent.target), actions: ['pay'],
  })
  return { ...intent, chargeable: true, payment }
}

test('T35 / T36 separate payer authority, late receipt and unknown usage survive restart', t => {
  const { ledger, auth, intent, approval, restart } = fixture(t, {}, true)
  assert.throws(() => ledger.approve({ ...intent, chargeable: true }, approval), denied('PAYMENT_REQUIRED'))
  const authorized = paid(intent, auth)
  assert.throws(() => ledger.approve({ ...authorized, target: 'another' }, approval), denied('ACCESS_DENIED'))
  ledger.approve(authorized, approval)
  const d = ledger.prepare(authorized, request)
  assert.equal(ledger.prepare(authorized, request).id, d.id)
  const result = ledger.release(d.id, authorized)
  assert.ok(result.issued)
  assert.ok(!ledger.release(d.id, authorized).issued)
  const next = restart()
  assert.deepEqual(next.usage('model owner'), { known: {}, unknown: 1, complete: false })
  next.recordReceipt(d.id, receipt(result.decision))
  assert.equal(next.usage('model owner').unknown, 1)
  const usage = { attemptId: result.decision.attemptId!, receiptRef: 'bill', units: { tokens: 101 } }
  next.authority.revoke('payment')
  assert.equal(next.pendingUsage('model owner')[0].attemptId, usage.attemptId)
  assert.equal(next.claimQuery(d.id), null)
  const queries = Array.from({ length: 3 }, () => next.claimUsageQuery(usage.attemptId)?.requestId)
  assert.equal(new Set(queries).size, 3)
  assert.equal(next.claimUsageQuery(usage.attemptId), null)
  assert.equal(next.usage('model owner').unknown, 1)
  assert.equal(next.recordUsage(usage), true)
  assert.equal(next.pendingUsage('model owner').length, 0)
  assert.equal(next.recordUsage(usage), false)
  assert.throws(() => next.recordUsage({ ...usage, units: { tokens: 102 } }), denied('IDEMPOTENCY_CONFLICT'))
  assert.deepEqual(next.usage('model owner'), { known: { tokens: 101 }, unknown: 0, complete: true })
  assert.throws(() => next.approve(authorized, { ...approval, id: 'try2' }), denied('ACCESS_DENIED'))
})

test('T35 / T36 a strict channel without a strict adapter or a bound refuses to send', t => {
  const { ledger, auth, intent, approval } = fixture(t)
  const strict = paid(intent, auth, true)
  ledger.approve(strict, approval)
  const d = ledger.prepare(strict, request)
  assert.throws(() => ledger.release(d.id, strict), denied('UNSUPPORTED_EFFECT'))
  assert.equal(ledger.approval(approval.id)?.consumedBy, null)
  assert.equal(ledger.pending().length, 0)
})

test('T35 / T36 optional strict adapter reserves all dimensions once, reconciles and freezes overruns', t => {
  const { ledger, auth, intent, approval } = fixture(t, { strictUsage: true })
  const paidIntent = paid(intent, auth, true)
  const payer = paidIntent.payment!.payer
  ledger.configureLimits(payer, { a: 20, b: 1000 })
  function submit(id: string, upperBounds: Record<string, number>) {
    const command = {
      ...paidIntent, slot: 'slot' + id, operationId: 'op' + id, effectId: 'effect' + id, businessKey: 'key' + id,
      payment: { ...paidIntent.payment!, upperBounds },
    }
    ledger.approve(command, { ...approval, id })
    ledger.prepare(command, { ...request, approvalId: id, decisionId: id })
    return ledger.release(id, command).decision
  }
  assert.throws(() => submit('missing', { a: 1 }), denied('UNSUPPORTED_EFFECT'))
  const a = submit('a', { a: 1, b: 700 })
  assert.throws(() => submit('b', { a: 1, b: 700 }), denied('LIMIT_EXCEEDED'))
  assert.deepEqual(ledger.limits(payer), {
    a: { maximum: 20, held: 1, used: 0, frozen: false },
    b: { maximum: 1000, held: 700, used: 0, frozen: false },
  })
  ledger.markUnknown(a.id)
  assert.equal(ledger.limits(payer)?.b.held, 700)
  ledger.recordUsage({ attemptId: a.attemptId!, receiptRef: 'charge', units: { a: 1, b: 200 } })
  const c = submit('c', { a: 1, b: 700 })
  ledger.recordUsage({ attemptId: c.attemptId!, receiptRef: 'overrun', units: { a: 1, b: 701 } })
  assert.deepEqual(ledger.limits(payer)?.b, { maximum: 1000, held: 0, used: 901, frozen: true })
  assert.throws(() => submit('d', { a: 1, b: 1 }), denied('LIMIT_EXCEEDED'))
})

test('P38 sender receives the approved immutable content once. Late success remains visible after stop', async t => {
  const { ledger, intent, approval } = fixture(t, {}, true)
  ledger.approve(intent, approval)
  const d = ledger.prepare(intent, request)
  const calls: unknown[] = []
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const stop = new AbortController()
  const sending = ledger.dispatch(d.id, intent, async delivery => {
    calls.push(delivery)
    await gate
    return { ...delivery, receiptRef: 'success', outcome: 'confirmed' }
  }, stop.signal)
  const repeat = await ledger.dispatch(d.id, intent, delivery => { calls.push(delivery); return undefined })
  assert.equal(repeat.issued, false)
  assert.equal(ledger.attempt(d.id).state, 'SENT')
  assert.equal(calls.length, 1)
  const actual = (calls[0] as { parameters: unknown }).parameters
  assert.ok(Object.isFrozen(actual))
  assert.notEqual(actual, intent.parameters)
  assert.deepEqual(actual, intent.parameters)
  stop.abort()
  ledger.cancel(intent.lease.domain, intent.slot)
  finish()
  await sending
  assert.equal(ledger.attempt(d.id).state, 'CONFIRMED')
  assert.equal(ledger.attempt(d.id).receipt?.receiptRef, 'success')
  assert.doesNotMatch(JSON.stringify(ledger.attempt(d.id)), /secret-content/)
})

test('A cancelled dispatch is never sent, a transport interruption remains unresolved', async t => {
  const { ledger, intent, approval } = fixture(t)
  ledger.approve(intent, approval)
  const d = ledger.prepare(intent, request)
  let calls = 0
  const send = () => { calls++; throw new Error('provider:secret') }
  await ledger.dispatch(d.id, intent, send, AbortSignal.abort())
  assert.equal(calls, 0)
  assert.equal(ledger.state(d.id), 'ABORTED')
  const next = ledger.prepare(intent, { ...request, decisionId: 'attempt' })
  await ledger.dispatch(next.id, intent, send)
  await ledger.dispatch(next.id, intent, send)
  assert.equal(calls, 1)
  assert.equal(ledger.attempt(next.id).state, 'UNKNOWN')
  assert.doesNotMatch(JSON.stringify(ledger.authority.history()), /provider:secret/)
})

test('An aborted revision cannot hide the earlier effect. Unknown generations retain distinct evidence', t => {
  const { ledger, intent, approval } = fixture(t)
  const one = { ...intent, kind: 'repeatable' as const }
  ledger.approve(one, approval)
  ledger.prepare(one, request)
  ledger.markUnknown(ledger.release(request.decisionId, one).decision.id)
  const two = { ...one, effectId: 'second', previousEffectId: one.effectId, businessKey: 'second' }
  ledger.approve(two, { ...approval, id: 'two' })
  ledger.prepare(two, { ...request, decisionId: 'two', approvalId: 'two' })
  ledger.abort('two')
  assert.equal(ledger.atSlot(intent.lease.domain, intent.slot)?.id, request.decisionId)
  const detached = { ...intent, operationId: 'different', businessKey: 'other', effectId: 'third' }
  ledger.approve(detached, { ...approval, id: 'detached' })
  assert.throws(() => ledger.prepare(detached, { ...request, decisionId: 'bad', approvalId: 'detached' }),
    denied('PENDING_REVIEW'))
  ledger.prepare(two, { ...request, decisionId: 'retry', approvalId: 'two' })
  const second = ledger.release('retry', two)
  assert.equal(ledger.pending().length, 2)
  ledger.recordReceipt(second.decision.id, receipt(second.decision))
  assert.deepEqual(ledger.pending().map(a => a.effectId), [one.effectId])
})

test('Every delegated policy hop and approval device are rechecked before release', t => {
  let trusted = true
  let active = true
  const { auth, ledger, intent, approval } = fixture(t, {
    verifyApproval: () => trusted,
    policy: a => a.grantId !== write.grantId || active,
  })
  auth.delegate(spec.id, { ...spec, id: 'child', subject: 'tool' })
  const actual = { ...intent, access: { ...write, grantId: 'child', subject: 'tool' } }
  ledger.approve(actual, approval)
  ledger.prepare(actual, request)
  active = false
  assert.throws(() => ledger.release(request.decisionId, actual), denied('ACCESS_DENIED'))
  active = true
  ledger.prepare(actual, { ...request, decisionId: 'another' })
  trusted = false
  assert.throws(() => ledger.release('another', actual), denied('APPROVAL_INVALID'))
  assert.equal(ledger.approval(approval.id)?.consumedBy, null)
})

test('Lossy and executable parameters never share a JSON approval', t => {
  const { intent, ledger, approval } = fixture(t)
  const bad = [undefined, NaN, Infinity, () => 1, new Date(), new Map(), [, 1], { value: undefined },
    { get recipient() { throw new Error('must not run') } }]
  for (const parameters of bad) {
    assert.throws(() => ledger.approve({ ...intent, parameters }, approval), denied('INVALID_INPUT'))
  }
  assert.equal(ledger.approval(approval.id), undefined)
})

// Synchronize two independent SQLite connections in separate worker threads.
// Both are ready before either can enter the authority transaction.
async function race(path: string, intent: EffectIntent, competitor: 'abort' | 'release'): Promise<boolean[]> {
  const source = `
    import { parentPort, workerData } from 'node:worker_threads'
    const { SqliteStore } = await import(workerData.store)
    const { EffectLedger } = await import(workerData.effects)
    const db = new SqliteStore(workerData.path)
    let issued
    try {
      const ledger = new EffectLedger(db, { now: () => 1 })
      const control = new Int32Array(workerData.gate)
      parentPort.postMessage('ready')
      if (Atomics.wait(control, 0, 0, 20000) === 'timed-out') throw new Error('gate timed out')
      issued = workerData.op === 'abort'
        ? (ledger.abort('decision'), false)
        : ledger.release('decision', workerData.intent).issued
    } finally {
      db.close()
    }
    parentPort.postMessage(issued)
  `
  const gate = new SharedArrayBuffer(4)
  const workers = ['release', competitor].map(op => new Worker(
    new URL('data:text/javascript,' + encodeURIComponent(source)),
    {
      workerData: {
        op, gate, path, intent,
        store: new URL('../src/kernel/store/index.ts', import.meta.url).href,
        effects: new URL('../src/kernel/effects/index.ts', import.meta.url).href,
      },
    },
  ))
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')))
    const result = Promise.all(workers.map(worker => once(worker, 'message')))
    Atomics.store(new Int32Array(gate), 0, 1)
    Atomics.notify(new Int32Array(gate), 0)
    return (await result).map(([issued]) => issued as boolean)
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

for (const op of ['release', 'abort'] as const) {
  test('T32 independent concurrent writers. Release versus ' + op, async t => {
    const { path, ledger, intent, approval } = fixture(t, {}, true)
    ledger.approve(intent, approval)
    const d = ledger.prepare(intent, request)
    const issued = (await race(path!, intent, op)).filter(Boolean).length
    const committed = ledger.state(d.id) === 'RELEASED_TO_SEND'
    assert.equal(issued, Number(committed))
    assert.equal(ledger.pending().length, issued)
    assert.equal(ledger.approval(approval.id)?.consumedBy, committed ? d.id : null)
    if (op === 'release') assert.equal(issued, 1)
    else assert.equal(ledger.state(d.id), committed ? 'RELEASED_TO_SEND' : 'ABORTED')
  })
}

test('Control tombstones and verifier requirements survive a restart with missing adapters', t => {
  const { ledger, db, auth, intent, approval, settings } = fixture(t, { verifyApproval: () => true })
  const domain = intent.lease.domain
  auth.unhold(domain, 'late')
  auth.hold(domain, 'late')
  assert.equal(auth.assertOpen(domain), 0)
  auth.hold(domain, 'first')
  auth.unhold(domain, 'first')
  auth.hold(domain, 'first')
  assert.equal(auth.assertOpen(domain), 2)
  ledger.revokeApproval('old')
  assert.throws(() => ledger.approve(intent, { ...approval, id: 'old' }), denied('APPROVAL_INVALID'))
  ledger.approve(intent, approval)
  ledger.prepare(intent, request)
  const missing = new EffectLedger(db, { ...settings, verifyApproval: undefined })
  assert.throws(() => missing.release(request.decisionId, intent), denied('APPROVAL_INVALID'))
  assert.equal(ledger.approval(approval.id)?.consumedBy, null)
  assert.equal(ledger.pending().length, 0)
})

test('Removing the receipt verifier never turns an unresolved action into a proven delivery', t => {
  const { ledger, db, intent, approval, settings } = fixture(t, { verifyReceipt: proof => proof.receiptRef === 'provider:123' })
  ledger.approve(intent, approval)
  ledger.prepare(intent, request)
  const released = ledger.release(request.decisionId, intent)
  const proof = receipt(released.decision)
  const missing = new EffectLedger(db, { ...settings, verifyReceipt: undefined })
  assert.throws(() => missing.recordReceipt(request.decisionId, proof), denied('UNTRUSTED_RECEIPT'))
  assert.throws(() => ledger.recordReceipt(request.decisionId, { ...proof, receiptRef: 'untrusted' }),
    denied('UNTRUSTED_RECEIPT'))
  assert.equal(ledger.pending().length, 1)
  assert.equal(ledger.recordReceipt(request.decisionId, proof).state, 'CONFIRMED')
  assert.equal(ledger.pending().length, 0)
})

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  authenticate, findAccount, handleAuth, identityChanges, isDeviceActive, isVerifiedIdentity,
  type AuthOptions, type Session,
} from '../src/cloud/auth/index.ts'
import { clearRecovery, identityProof, recovery } from '../src/host/recovery.ts'
import { identity } from '../src/host/identity.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import type { CloudCall, Input } from '../src/cloud/server/protocol.ts'

type Registered = Session & { token: string, deviceSecret: string, recoveryCode: string, challenge?: string }
type Application = { requestId: string; requestToken: string; verified: boolean; expiresAt: number }
type Reset = { recoveryCode: string; identityResetProof: string }
const password = '独立测试口令' + randomUUID()
const changed = '测试更换' + randomUUID()
const random = () => randomBytes(32).toString('base64url')

function scenario(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  let now = Date.now()
  const options: AuthOptions = { now: () => now, offlineWindowMs: 60_000 }
  const advance = (ms: number) => { now += ms }
  const session = (token: string) => authenticate(store, token, options)
  const call = <T = unknown>(action: string, input: Input = {}, token?: string) =>
    handleAuth(store, 'auth.' + action, input, token, options) as Promise<T>
  const register = (username = '小程', extra: Input = {}) =>
    call<Registered>('register', { username, password, deviceId: 'A', ...extra })
  const login = (extra: Input = {}) =>
    call<Registered>('login', { username: '小程', password, deviceId: 'B', ...extra })
  const operator = async () => {
    const admin = await register('运维')
    options.adminAccountIds = [admin.accountId]
    return admin
  }
  return { store, options, advance, now: () => now, session, register, login, call, operator }
}

test('P04 · exact names, one winner on duplicate registration, per-account device binding', async t => {
  const { call, register, login, store, session } = scenario(t)
  const pair = await Promise.allSettled([register(), register()])
  const winners = pair.filter(result => result.status === 'fulfilled')
  assert.equal(winners.length, 1)
  const a = winners[0].value
  await assert.rejects(register('🐣'), /INVALID_USERNAME/)
  const b = await register('小程2')
  assert.equal(findAccount(store, { username: '小' }), undefined)
  assert.equal(findAccount(store, { username: '小程' })?.accountId, a.accountId)
  assert.equal(findAccount(store, { accountId: b.accountId })?.username, '小程2')
  assert.equal(findAccount(store, { accountId: b.accountId, username: '小程' }), undefined)
  assert.deepEqual(Object.keys(findAccount(store, { accountId: a.accountId })!).sort(),
    ['accountId', 'identityVersion', 'username'])
  assert.notEqual(a.deviceSecret, b.deviceSecret)
  assert.equal(session(a.token).trusted, true)
  await assert.rejects(login({ password: changed }), /AUTH_LOGIN_FAILED/)
  await assert.rejects(login({ deviceId: 'A' }), /AUTH_DEVICE_PROOF_REQUIRED/)
  await assert.rejects(login({ deviceId: 'A', deviceSecret: b.deviceSecret }), /AUTH_DEVICE_PROOF_REQUIRED/)
  const again = await login({ deviceId: 'A', deviceSecret: a.deviceSecret })
  assert.equal(again.trusted, true)
  assert.equal(again.deviceSecret, undefined)
  const saved = store.list<{ password: { algorithm: string; tag: string } }>('cloud.auth.accounts')
  assert.equal(saved[0].password.algorithm, 'argon2id-v1')
  assert.notEqual(saved[0].password.tag, saved[1].password.tag)
  const dump = JSON.stringify([
    saved, store.entries('cloud.auth.sessions'), store.entries('cloud.auth.devices.' + a.accountId),
    await call('devices', {}, a.token), await call('me', {}, a.token), await call('notices', {}, a.token),
  ])
  for (const value of [a.recoveryCode, password, a.token, b.token, a.deviceSecret]) assert.ok(!dump.includes(value))
  await call('logout', {}, a.token)
  assert.throws(() => session(a.token), /SESSION_INVALID/)
  assert.equal(session(b.token).accountId, b.accountId)
})

test('P04 · Unicode code points, exact NFC lookup, persistent failed-login limits', async t => {
  const { register, login, store, call, advance } = scenario(t)
  const user = await register('Cafe\u0301')
  assert.equal(findAccount(store, { username: 'Café' })?.accountId, user.accountId)
  assert.equal(findAccount(store, { username: 'CAFÉ' }), undefined)
  await assert.rejects(register('Café'), /USERNAME_TAKEN/)
  await assert.rejects(register('\u200d'), /INVALID_USERNAME/)
  await assert.rejects(register('𠮷'.repeat(65)), /INVALID_USERNAME/)
  await assert.rejects(register('甲', { password: '𠮷'.repeat(7) }), /INVALID_PASSWORD/)
  const wide = await register('𠮷'.repeat(64), { password: '𠮷'.repeat(8) })
  assert.equal(wide.trusted, true)
  for (let i = 0; i < 8; i++) await assert.rejects(login({ username: 'Café', password: changed }), /LOGIN_FAILED/)
  await assert.rejects(login({ username: 'Café' }), /RATE_LIMITED/)
  advance(5 * 60_000)
  assert.equal((await login({ username: 'Café' })).trusted, false)
  await assert.rejects(call('invalid'), /UNKNOWN_ACTION/)
})

test('P15 · offline authorization expires independently, stale challenge and revoked devices cannot resume', async t => {
  const { now, call, advance, store, register, login, session, options } = scenario(t)
  options.sessionTtlMs = 2 * 60 * 60_000
  const user = await register()
  const other = await register('另一位')
  assert.equal(user.offlineUntil, now() + 60_000)
  advance(60_001)
  assert.ok(user.offlineUntil! < now())
  assert.equal(session(user.token).offlineUntil, now() + 60_000)
  const fresh = await login()
  assert.equal(fresh.trusted, false)
  assert.equal(fresh.offlineUntil, 0)
  const trust = (challenge: string | undefined, token = user.token) =>
    call('trustDevice', { deviceId: 'B', challenge }, token)
  await assert.rejects(trust(fresh.challenge, other.token), /DEVICE_NOT_FOUND/)
  await assert.rejects(trust(fresh.challenge, fresh.token), /DEVICE_FORBIDDEN/)
  advance(15 * 60_000)
  await assert.rejects(trust(fresh.challenge), /DEVICE_FORBIDDEN/)
  const newer = await login({ deviceSecret: fresh.deviceSecret })
  await assert.rejects(trust(fresh.challenge), /DEVICE_FORBIDDEN/)
  await trust(newer.challenge)
  assert.equal(session(newer.token).trusted, true)
  assert.equal(isDeviceActive(store, user.accountId, 'B'), true)
  assert.throws(() => session(fresh.token), /SESSION_INVALID/)
  await assert.rejects(trust(newer.challenge), /DEVICE_FORBIDDEN/)
  await call('revokeDevice', { deviceId: 'B' }, user.token)
  assert.equal(isDeviceActive(store, user.accountId, 'B'), false)
  assert.throws(() => session(newer.token), /DEVICE_REVOKED/)
  await assert.rejects(login({ deviceSecret: fresh.deviceSecret }), /DEVICE_REVOKED/)
  advance(2 * 60 * 60_000)
  assert.throws(() => session(user.token), /SESSION_EXPIRED/)
})

test('P05 · device proof, admin privacy, expiration and withdrawal of device trust', async t => {
  const { register, call, advance, operator } = scenario(t)
  const admin = await operator()
  const a = await register()
  const b = await register('同事')
  const r = await call<Application>('requestReset', { username: a.username })
  const id = { requestId: r.requestId }
  assert.equal(r.verified, false)
  await assert.rejects(call('pendingResets', {}, a.token), /ADMIN_FORBIDDEN/)
  await assert.rejects(call('approveReset', id, admin.token), /RECOVERY_DENIED/)
  await assert.rejects(call('confirmReset', id, b.token), /RECOVERY_DENIED/)
  await call('confirmReset', id, a.token)
  await assert.rejects(call('confirmReset', id, a.token), /RECOVERY_DENIED/)
  const queue = await call<{ requests: Input[] }>('pendingResets', {}, admin.token)
  assert.deepEqual(queue.requests, [{
    ...id, accountId: a.accountId, username: a.username, verified: true, approved: false, expiresAt: r.expiresAt,
  }])
  await call('approveReset', id, admin.token)
  await assert.rejects(call('claimReset', id, admin.token), /RESET_INVALID/)
  advance(15 * 60_000)
  await assert.rejects(call('claimReset', { ...r }), /RESET_INVALID/)
  await call('reissueReset', id, admin.token)
  await call('revokeDevice', { deviceId: 'A' }, a.token)
  await assert.rejects(call('claimReset', { ...r }), /RESET_INVALID/)
  assert.deepEqual(await call('pendingResets', {}, admin.token), { requests: [] })
  advance(16 * 60_000)
  await assert.rejects(call('reissueReset', id, admin.token), /RESET_INVALID/)
})

test('P05 · a single credential reset wins under replay and reissue, history stays locked', async t => {
  const { register, call, login, session, operator, store } = scenario(t)
  const historyProof = random()
  const account = await register('小程', { publicKey: random(), historyEnvelope: random(), historyProof })
  const username = account.username
  const request = (recoveryCode: string) => call<Application>('requestReset', { username, recoveryCode })
  await assert.rejects(request(account.recoveryCode), /ADMIN_UNAVAILABLE/)
  const admin = await operator()
  await assert.rejects(request(historyProof), /RECOVERY_DENIED/)
  const replacement = await call<{ recoveryCode: string }>('issueRecoveryCode', {}, account.token)
  await assert.rejects(request(account.recoveryCode), /RECOVERY_DENIED/)
  const r = await request(replacement.recoveryCode)
  await assert.rejects(request(replacement.recoveryCode), /RECOVERY_DENIED/)
  const id = { requestId: r.requestId }
  const other = await call<Application>('requestReset', { username })
  await call('confirmReset', { requestId: other.requestId }, account.token)
  await call('approveReset', id, admin.token)
  await assert.rejects(call('approveReset', id, admin.token), /RESET_CONFLICT/)
  await assert.rejects(call('claimReset', { ...r, requestToken: other.requestToken }), /RESET_INVALID/)
  const claim = () => call<{ temporaryPassword: string }>('claimReset', { ...r })
  const original = await claim()
  await assert.rejects(claim(), /RESET_INVALID/)
  await assert.rejects(login({ password: original.temporaryPassword }), /LOGIN_FAILED/)
  await call('reissueReset', id, admin.token)
  const second = await claim()
  const reset = (temporaryPassword: string) =>
    call<Reset>('resetPassword', { ...r, temporaryPassword, newPassword: changed })
  await assert.rejects(reset(original.temporaryPassword), /RESET_INVALID/)
  const dump = JSON.stringify(store.entries('cloud.auth.resets'))
  for (const v of [r.requestToken, original.temporaryPassword, second.temporaryPassword]) assert.ok(!dump.includes(v))
  const results = await Promise.allSettled([reset(second.temporaryPassword), reset(second.temporaryPassword)])
  const finished = results.filter(r => r.status === 'fulfilled')
  assert.equal(finished.length, 1)
  const credentials = finished[0].value
  assert.notEqual(credentials.recoveryCode, replacement.recoveryCode)
  assert.throws(() => session(account.token), /SESSION_INVALID/)
  await assert.rejects(call('approveReset', { requestId: other.requestId }, admin.token), /RESET_INVALID/)
  await assert.rejects(login(), /LOGIN_FAILED/)
  const after = await login({ password: changed })
  assert.equal(after.trusted, false)
  assert.equal(after.publicKey, account.publicKey)
  for (const value of [credentials.identityResetProof, credentials.recoveryCode, changed]) {
    await assert.rejects(call('unlockHistory', { historyProof: value }, after.token), /HISTORY_FORBIDDEN/)
  }
  await call('unlockHistory', { historyProof }, after.token)
  assert.equal(session(after.token).trusted, true)
  assert.match(JSON.stringify(await call('notices', {}, after.token)), /password\.reset/)
})

test('P05 · password change does not rotate keys, identity rebuild does not inherit old trust', async t => {
  const { register, login, session, call, store } = scenario(t)
  const a = await register('小程', { publicKey: random(), historyEnvelope: random(), historyProof: random() })
  const reviewer = await register('项目负责人')
  const late = await login()
  await call('changePassword', { password, newPassword: changed }, a.token)
  assert.throws(() => session(late.token), /SESSION_INVALID/)
  assert.throws(() => session(a.token), /SESSION_INVALID/)
  const again = await login({ deviceId: 'A', deviceSecret: a.deviceSecret, password: changed })
  assert.equal(again.publicKey, a.publicKey)
  assert.deepEqual(identityChanges(store, a.accountId), [])
  await assert.rejects(call('trustDevice', { deviceId: 'B', challenge: late.challenge }, again.token), /DEVICE_FORBIDDEN/)
  const oldGrant = await login({ deviceSecret: late.deviceSecret, password: changed })
  await call('trustDevice', { deviceId: 'B', challenge: oldGrant.challenge }, again.token)
  const publicKey = random()
  const input = { publicKey, expectedIdentityVersion: 1, confirmed: true, password: changed }
  const next = await call<Registered>('rebuildIdentity', input, again.token)
  assert.throws(() => session(oldGrant.token), /SESSION_INVALID/)
  assert.equal(isDeviceActive(store, a.accountId, 'B'), false)
  assert.equal(next.identityVersion, 2)
  assert.equal((await call<Input>('history', {}, next.token)).historyEnvelope, undefined)
  const changes = identityChanges(store, a.accountId)
  assert.equal(changes.length, 1)
  assert.notEqual(changes[0].oldFingerprint, changes[0].fingerprint)
  assert.equal(isVerifiedIdentity(store, reviewer.accountId, a.accountId), false)
  const { keys } = await call<{ keys: Input[] }>('keys', { accountIds: [a.accountId] }, reviewer.token)
  assert.equal(keys[0].verified, false)
  assert.equal(keys[0].fingerprint, changes[0].fingerprint)
  const historical = await call<{ keys: Input[] }>('keys',
    { accountIds: [a.accountId], identityVersion: 1 }, reviewer.token)
  assert.deepEqual(historical.keys, [{
    accountId: a.accountId, identityVersion: 1, publicKey: a.publicKey,
    fingerprint: changes[0].oldFingerprint, retired: true, verified: false,
  }])
  assert.deepEqual(await call('keys', { accountIds: [a.accountId], identityVersion: 3 }, reviewer.token), { keys: [] })
  await assert.rejects(call('verifyIdentity', historical.keys[0], reviewer.token), /IDENTITY_CONFLICT/)
  await assert.rejects(call('verifyIdentity', { ...keys[0], identityVersion: 1 }, reviewer.token), /IDENTITY_CONFLICT/)
  await call('verifyIdentity', keys[0], reviewer.token)
  assert.equal(isVerifiedIdentity(store, reviewer.accountId, a.accountId), true)
  await assert.rejects(call('rebuildIdentity', { ...input, publicKey: random() }, next.token), /IDENTITY_CONFLICT/)
})

test('P05 · window recovery keeps the private challenge in the host and accepts only verified requests', async t => {
  const { store, register, operator, options, login } = scenario(t)
  const account = await register()
  const admin = await operator()
  const host: CloudCall = (action, input, token) => handleAuth(store, action, input, token, options)
  const other: CloudCall = (...args) => host(...args)
  const request = await recovery(host, 'recovery.request', { username: account.username }) as Input
  const id = { requestId: request.requestId }
  assert.equal(request.requestToken, undefined)
  await assert.rejects(recovery(other, 'recovery.status', id), /发起申请/)
  await recovery(other, 'recovery.confirm', id, account.token)
  const status = await recovery(host, 'recovery.status', id) as Input
  assert.equal(status.verified, true)
  assert.equal(status.approved, false)
  const reviewers = await recovery(other, 'recovery.pending', {}, admin.token) as { requests: Input[] }
  assert.equal(reviewers.requests[0].requestId, id.requestId)
  await recovery(other, 'recovery.approve', id, admin.token)
  const result = await recovery(host, 'recovery.reset', { ...id, newPassword: changed }) as Input
  assert.deepEqual(Object.keys(result), ['code'])
  await assert.rejects(recovery(host, 'recovery.reset', { ...id, newPassword: password }), /发起申请/)
  assert.equal(identityProof(other, account.username), undefined)
  assert.equal(identityProof(host, admin.username), undefined)
  clearRecovery(host, account.username)
  const next = await login({ password: changed })
  assert.equal(next.trusted, false)
  assert.deepEqual(await recovery(host, 'recovery.canRebuild', {}, next.token), { available: true })
  const params = { confirmed: true, password: changed, expectedIdentityVersion: 1, publicKey: random() }
  await assert.rejects(host('auth.rebuildIdentity', params, next.token), /DEVICE_FORBIDDEN/)
  const replaced = await host('auth.rebuildIdentity', {
    ...params, identityResetProof: identityProof(host, account.username),
  }, next.token) as Registered
  assert.equal(replaced.trusted, true)
  assert.equal(replaced.identityVersion, 2)
  const activity = await recovery(host, 'recovery.activity', {}, replaced.token) as {
    accountId: string, notices: { event: string }[]
  }
  assert.equal(activity.accountId, account.accountId)
  assert.ok(activity.notices.some(entry => entry.event === 'password.reset'))
  assert.ok(activity.notices.some(entry => entry.event === 'identity.changed'))
  assert.ok(!JSON.stringify(activity).includes(String(id.requestId)))
  clearRecovery(host)
  assert.equal(identityProof(host, account.username), undefined)
  clearRecovery(other)
})

test('P05 · handoff is tied to the challenge key, requesting device and active authorizer', async t => {
  const { call, register, login, session, advance } = scenario(t)
  const historyProof = random()
  const user = await register('小程', { publicKey: random(), historyEnvelope: random(), historyProof })
  const challengePublicKey = random()
  const challengeHistoryEnvelope = random()
  const send = (target: Registered, extra: Input = {}) => call('trustDevice', {
    deviceId: target.deviceId, challenge: target.challenge, challengePublicKey, challengeHistoryEnvelope, ...extra,
  }, user.token)
  const receive = async (target: Registered) =>
    (await call<Input>('history', {}, target.token)).challengeHistoryEnvelope
  const first = await login({ challengePublicKey })
  const directory = await call<{ devices: Input[] }>('devices', {}, user.token)
  assert.equal(directory.devices.find(d => d.deviceId === first.deviceId)?.challengePublicKey, challengePublicKey)
  await assert.rejects(send(first, { challengePublicKey: random() }), /DEVICE_FORBIDDEN/)
  await send(first)
  await assert.rejects(send(first), /DEVICE_FORBIDDEN/)
  assert.equal(await receive(first), challengeHistoryEnvelope)
  assert.equal(await receive(user), undefined)
  assert.equal(session(first.token).trusted, false)
  await call('unlockHistory', { historyProof }, first.token)
  assert.equal(session(first.token).trusted, true)
  assert.equal(await receive(first), undefined)
  const second = await login({ challengePublicKey, deviceId: 'C' })
  await send(second)
  advance(15 * 60_000)
  assert.equal(await receive(second), undefined)
  const third = await login({ challengePublicKey, deviceId: 'D' })
  await send(third)
  await call('revokeDevice', { deviceId: user.deviceId }, first.token)
  assert.equal(await receive(third), undefined)
  assert.equal(session(third.token).trusted, false)
})

test('P05 · three real host windows recover a login, then explicitly rebuild an independent identity', async () => {
  const { createCloud } = await import('../src/cloud/index.ts')
  const { installation } = await import('../src/host/config.ts')
  const { Session: Window } = await import('../src/host/session.ts')
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-acct-'))
  const database = new SqliteStore()
  const adminAccountIds: string[] = []
  const cloud = createCloud(database, { auth: { adminAccountIds } })
  const open = (device: string) => new Window(installation(join(dir.path, device), 'embedded'), cloud)
  const owner = open('a'), operator = open('b'), applicant = open('c')
  const username = '测试用户'
  try {
    const original = await owner.call('register', { username, password })
    const admin = await operator.call('register', { username: '系统运维', password })
    assert.equal(admin.data.session!.admin, false)
    adminAccountIds.push(admin.data.session!.accountId)
    await operator.call('logout', {})
    const adminLogin = await operator.call('login', { username: '系统运维', password })
    assert.equal(adminLogin.data.session!.admin, true)
    const request = await applicant.call('recovery.request', { username })
    const id = { requestId: (request.result as Input).requestId }
    assert.deepEqual(Object.keys(request.result as Input).sort(), ['approved', 'expiresAt', 'requestId', 'verified'])
    await owner.call('recovery.confirm', id)
    const pending = await operator.call('recovery.pending', {})
    assert.equal((pending.result as { requests: Input[] }).requests[0].requestId, id.requestId)
    await operator.call('recovery.approve', id)
    const done = await applicant.call('recovery.reset', { ...id, newPassword: changed })
    assert.deepEqual(Object.keys(done.result as Input), ['code'])
    const after = await applicant.call('login', { username, password: changed })
    assert.equal(after.data.session!.locked, true)
    await assert.rejects(applicant.call('identity.list', {}), /解锁/)
    assert.deepEqual((await applicant.call('recovery.canRebuild', {})).result, { available: true })
    await assert.rejects(applicant.call('identity.rebuild', { password: changed }), /确认/)
    const rebuilt = await applicant.call('identity.rebuild', { password: changed, confirmed: true })
    assert.equal(rebuilt.data.session!.locked, false)
    assert.ok((rebuilt.result as Input).recoveryKey)
    assert.notEqual((rebuilt.result as Input).recoveryKey, (original.result as Input).recoveryKey)
    assert.equal(identityChanges(database, rebuilt.data.session!.accountId).length, 1)
    const view = (await applicant.call('identity.list', {})).result as { self: Input }
    assert.equal(view.self.identityVersion, 2)
    assert.equal(view.self.fingerprint, identityChanges(database, rebuilt.data.session!.accountId)[0].fingerprint)
    assert.equal(view.self.publicKey, undefined)
  } finally {
    await Promise.allSettled([owner.close(), operator.close(), applicant.close()])
    database.close()
    dir.remove()
  }
})

test('P05 · fingerprints require a current contact, independent confirmation and per-room renewal', async () => {
  const { createCloud } = await import('../src/cloud/index.ts')
  const { SyncClient } = await import('../src/app/sync/index.ts')
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-id-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const clients = ['A', 'B', 'C', 'D'].map(deviceId => new SyncClient({
    deviceId, masterKey: randomBytes(32).toString('base64'), call: cloud.call,
    openStore: id => SqliteStore.forAccount(join(dir.path, deviceId), id),
  }))
  const [a, b, c, d] = clients
  const list = async (client: typeof a) => {
    const result = await identity(client, 'identity.list', {})
    assert.ok('self' in result)
    return result
  }
  const statement = async (client: typeof a) => {
    const { accountId, fingerprint, identityVersion } = (await list(client)).self
    return { accountId, fingerprint, identityVersion, confirmed: true }
  }
  const befriend = async (sender: typeof a, recipient: typeof a) => {
    const { id } = await sender.call<{ id: string }>('chat.request', { username: recipient.session.username })
    await recipient.call('chat.respond', { requestId: id, accept: true })
  }
  try {
    const one = await a.register('小程', password)
    const two = await b.register('陈悦', password)
    const three = await c.register('晓衡', password)
    await d.register('晓衡2', password)
    await befriend(a, b)
    await befriend(b, c)
    await d.call('chat.request', { username: one.username })
    const direct = await a.call<ConversationView>('chat.create', { kind: 'direct', memberIds: [two.accountId] })
    const project = await a.call<ConversationView>('chat.create', {
      kind: 'project', title: '年报', memberIds: [two.accountId],
    })
    const group = await b.call<ConversationView>('chat.create', {
      kind: 'group', title: '讨论', memberIds: [one.accountId, three.accountId],
    })
    const initial = await list(a)
    assert.equal(initial.peers.length, 2)
    assert.equal(initial.peers.find(i => i.accountId === two.accountId)?.status, 'initial')
    const shared = initial.peers.find(i => i.accountId === three.accountId)!
    assert.equal(shared.friend, false)
    assert.deepEqual(shared.groups, ['讨论'])
    assert.doesNotMatch(JSON.stringify(initial), /publicKey|token|deviceSecret|historyEnvelope/)
    assert.equal(a.pinnedIdentity(two.accountId), undefined)
    const focus = await identity(a, 'identity.list', { accountId: two.accountId })
    assert.ok('peers' in focus)
    assert.deepEqual(focus.peers.map(i => i.accountId), [two.accountId])
    await assert.rejects(identity(a, 'identity.list', { accountId: d.session.accountId }), /不在当前好友/)
    const old = await statement(b)
    await assert.rejects(identity(a, 'identity.verify', await statement(d)), /不在当前好友/)
    await assert.rejects(identity(a, 'identity.verify', { ...old, confirmed: false }), /核实/)
    await assert.rejects(identity(a, 'identity.verify', { ...old, accountId: two.username }), /不在当前好友/)
    await identity(a, 'identity.verify', old)
    assert.equal((await list(a)).peers.find(i => i.accountId === two.accountId)?.status, 'verified')
    await a.send(direct.id, '旧身份可见')
    await b.rebuildIdentity(password, { confirmed: true })
    const current = await statement(b)
    const pending = (await list(a)).peers.find(i => i.accountId === two.accountId)!
    assert.equal(pending.status, 'review')
    assert.equal(pending.previous?.fingerprint, old.fingerprint)
    assert.equal(a.pinnedIdentity(two.accountId)?.fingerprint, old.fingerprint)
    assert.deepEqual(pending.renewals.map(r => r.conversationId).sort(), [direct.id, project.id].sort())
    const directInput = { ...current, conversationId: direct.id, revision: direct.revision }
    const projectInput = { ...current, conversationId: project.id, revision: project.revision }
    await assert.rejects(identity(a, 'identity.verify', old), /不符/)
    await assert.rejects(identity(a, 'identity.verify', { ...current, fingerprint: old.fingerprint }), /不符/)
    await assert.rejects(identity(a, 'identity.renew', directInput), /已变化/)
    await assert.rejects(a.send(direct.id, '不能发送'), /IDENTITY_CONFIRMATION_REQUIRED|IDENTITY_STALE/)
    await identity(a, 'identity.verify', {
      ...current, fingerprint: current.fingerprint.toUpperCase().match(/.{8}/g)!.join(' '),
    })
    assert.equal(a.pinnedIdentity(two.accountId)?.fingerprint, current.fingerprint)
    await assert.rejects(a.send(direct.id, '群成员未更新'), /IDENTITY_STALE/)
    await assert.rejects(identity(a, 'identity.renew', { ...directInput, revision: 101 }), /已变化/)
    await assert.rejects(identity(a, 'identity.renew', projectInput), /记忆/)
    await identity(a, 'identity.renew', directInput)
    await assert.rejects(identity(a, 'identity.renew', directInput), /已变化/)
    await a.send(direct.id, '新身份可见')
    assert.deepEqual((await b.sync(direct.id)).map(m => m.text), ['新身份可见'])
    await assert.rejects(a.send(project.id, '项目仍未更新'), /IDENTITY_STALE/)
    await identity(a, 'identity.renew', { ...projectInput, memoryHistory: true })
    assert.equal((await a.send(project.id, '项目续期')).status, 'sent')
    const ownerInput = { ...current, conversationId: group.id, revision: group.revision }
    await assert.rejects(identity(a, 'identity.renew', ownerInput), /已变化/)
    await assert.rejects(identity(b, 'identity.renew', ownerInput), /群内其他成员/)
    await identity(c, 'identity.verify', current)
    await identity(b, 'identity.renew', ownerInput)
    assert.deepEqual((await list(b)).self.renewals, [])

    // A delegated seat does not give the agent's human owner and another
    // participant access to each other's private verification directory.
    await befriend(b, d)
    await identity(d, 'identity.verify', current)
    const bot = await d.call<{ id: string }>('chat.createAgent', { name: '协作员', shared: true })
    const parent = await b.call<ConversationView>('chat.create', { kind: 'project', title: '校对' })
    const task = await b.call<ConversationView>('chat.create', {
      kind: 'task', title: '英文版', parentId: parent.id, memberIds: [one.accountId],
    })
    const { id } = await b.call<{ id: string }>('chat.requestCollaboration', {
      conversationId: task.id, taskId: 'translate', materialVersion: 'annual-v1', modelId: 'local',
      agentId: bot.id, payerId: two.accountId, expiresAt: Date.now() + 60_000,
    })
    await b.call('chat.authorize', {
      id, approvals: { invite: true, memoryHistory: true, materials: true, payment: true },
    })
    await d.call('chat.authorize', { id, approvals: { cooperate: true } })
    await b.call('chat.activate', { id })
    const visible = await a.call<ConversationView>('chat.room', { conversationId: task.id })
    assert.equal(visible.members.find(m => m.accountId === d.session.accountId)?.asAgentId, bot.id)
    await assert.rejects(identity(a, 'identity.list', { accountId: d.session.accountId }), /不在当前好友/)
    await assert.rejects(identity(d, 'identity.list', { accountId: one.accountId }), /不在当前好友/)
  } finally {
    for (const client of clients) client.expire()
    db.close()
    dir.remove()
  }
})

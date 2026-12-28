import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { emailAddress } from '../src/cloud/auth/email.ts'
import {
  authenticate, findAccount, handleAuth, type AuthOptions, type EmailMessage, type Session,
} from '../src/cloud/auth/index.ts'
import type { Input } from '../src/cloud/auth/state.ts'

const password = randomUUID()
const newPassword = randomUUID()
const email = 'Luna+desk@example.org'
const username = '新用户'
const deviceId = 'home'
type Purpose = EmailMessage['purpose']
type Receipt = Session & { token: string; deviceSecret?: string; recoveryCode?: string }
type Offer = { challengeId: string; expiresInSeconds: number; retryAfterSeconds: number }
type Verified = { emailTicket: string; username: string }
const invalid = /AUTH_EMAIL_CODE_INVALID/

function fixture(t: TestContext, legacy = false) {
  const db = new SqliteStore()
  t.after(() => db.close())
  let now = Date.now()
  const letters: EmailMessage[] = []
  const transport = {
    secret: randomUUID(),
    deliver: async (mail: EmailMessage) => {
      assert.equal(db.inTransaction, false)
      assert.match(mail.code, /^[0-9]{6}$/)
      letters.push(mail)
    },
  }
  const options: AuthOptions = { now: () => now, email: legacy ? undefined : transport }
  const advance = (seconds: number) => { now += seconds * 1000 }
  const call = <T = unknown>(method: string, input: Input = {}, token?: string) =>
    handleAuth(db, 'auth.' + method, input, token, options) as Promise<T>
  const request = (purpose: Purpose, extra: Input = {}, token?: string) =>
    call<Offer>('emailRequest', { email, purpose, deviceId, ...(purpose === 'register' && { username }), ...extra }, token)
  async function sent(purpose: Purpose, extra: Input = {}, token?: string) {
    const response = await request(purpose, extra, token)
    assert.deepEqual(Object.keys(response).sort(), ['challengeId', 'expiresInSeconds', 'retryAfterSeconds'])
    assert.equal(response.expiresInSeconds, 600)
    assert.equal(response.retryAfterSeconds, 60)
    const found = letters.find(l => l.challengeId === response.challengeId)
    assert.ok(found)
    return { email, purpose, deviceId, ...extra, challengeId: found.challengeId, code: found.code }
  }
  const confirm = (data: Input, token?: string) => call<Verified>('emailConfirm', data, token)
  async function ticket(purpose: Purpose, extra: Input = {}, token?: string) {
    const response = await confirm(await sent(purpose, extra, token), token)
    assert.equal(response.username, extra.username ?? username)
    return response.emailTicket
  }
  const register = (extra: Input = {}) => call<Receipt>('register', { username, password, deviceId, ...extra })
  const create = async (extra: Input = {}) => register({ emailTicket: await ticket('register'), ...extra })
  const login = (extra: Input) => call<Receipt>('login', { username, deviceId, ...extra })
  const session = (token: string) => authenticate(db, token, options)
  return { options, db, advance, letters, transport, call, request, sent, confirm, ticket, register, create, login, session }
}

test('邮箱格式只允许单个地址，域名规范化，原邮箱点号和加号保留', () => {
  assert.equal(emailAddress('S.ample+work@EXAMPLE.org'), 'S.ample+work@example.org')
  assert.equal(emailAddress('test@例子.测试'), 'test@xn--fsqu00a.xn--0zwm56d')
  for (const value of ['..a@example.org', 'name.@host.com', 'a b@host.com', 'a@bad_domain.cn', 'a@host',
    'a@host..org', 'a@127.0.0.1', 'a@example.org\r\nTo:b@example.org', 'a@host.com,other@example.org',
    'a@host.com.', 'a@-host.com', 'a@host-.com', 'a@host.org/extra', 'a'.repeat(65) + '@host.com',
    ['a@host.com'], null, undefined]) assert.throws(() => emailAddress(value), /AUTH_EMAIL_INVALID/)
})

test('注册需要同一设备和用户名的一次验证，邮件确认不会激活账号或泄露凭据', async t => {
  const { call, register, db, sent, confirm, ticket, advance, login } = fixture(t)
  assert.deepEqual(await call('emailStatus'), { enabled: true })
  await assert.rejects(register(), /AUTH_EMAIL_REQUIRED/)
  const message = await sent('register')
  const challenge = JSON.stringify(db.entries('cloud.auth.email.challenges'))
  assert.ok(!challenge.includes(JSON.stringify(message.code)))
  assert.ok(!challenge.includes(email))
  await assert.rejects(confirm({ ...message, deviceId: 'other' }), invalid)
  await assert.rejects(confirm({ ...message, purpose: 'login' }), invalid)
  await assert.rejects(confirm({ ...message, email: 'else@example.org' }), invalid)
  const { emailTicket } = await confirm(message)
  await assert.rejects(confirm(message), invalid)
  assert.ok(!JSON.stringify(db.entries('cloud.auth.email.challenges')).includes(emailTicket))
  assert.equal(findAccount(db, { username }), undefined)
  await assert.rejects(register({ emailTicket, username: '其他用户' }), invalid)
  await assert.rejects(register({ emailTicket, deviceId: 'other' }), invalid)
  await assert.rejects(login({ emailTicket }), invalid)
  const jobs = await Promise.allSettled([register({ emailTicket }), register({ emailTicket })])
  const winners = jobs.filter(row => row.status === 'fulfilled')
  assert.equal(winners.length, 1)
  const user = winners[0].value
  assert.equal(user.trusted, true)
  assert.equal('recoveryCode' in user, false)
  assert.equal('email' in user, false)
  assert.equal('email' in findAccount(db, { username })!, false)
  const me = await call<{emailEnabled:boolean;email:string}>('me', {}, user.token)
  assert.equal(me.email, email)
  assert.equal(me.emailEnabled, true)
  await assert.rejects(register({ emailTicket }), invalid)
  await assert.rejects(call('issueRecoveryCode', {}, user.token), /AUTH_EMAIL_BOUND/)
  advance(61)
  await assert.rejects(ticket('register', { username: '重复', email: 'luna+desk@EXAMPLE.ORG' }), /AUTH_EMAIL_TAKEN/)
})

test('同用途冷却、重发、错误计数、过期和投递失败均不会转为免验证登录', async t => {
  const { db, options, request, sent, confirm, register, advance, transport, letters } = fixture(t)
  const first = await sent('register')
  await assert.rejects(request('register', { deviceId: 'deviceB', email: email.toUpperCase() }), /AUTH_RATE_LIMITED/)
  advance(60)
  const second = await sent('register')
  await assert.rejects(confirm(first), invalid)
  const wrong = second.code === '000000' ? '111111' : '000000'
  for (let n = 0; n < 5; n++) await assert.rejects(confirm({ ...second, code: wrong }), invalid)
  await assert.rejects(confirm(second), invalid)
  advance(60)
  const third = await sent('register')
  advance(600)
  await assert.rejects(confirm(third), invalid)
  const fresh = await confirm(await sent('register'))
  advance(300)
  await assert.rejects(register(fresh), invalid)
  const renewed = await confirm(await sent('register'))
  advance(60)
  await sent('register')
  await assert.rejects(register(renewed), invalid)
  const count = letters.length
  for (const purpose of ['login','reset'] as const) {
    const reply = await request(purpose)
    assert.deepEqual(Object.keys(reply).sort(), ['challengeId','expiresInSeconds','retryAfterSeconds'])
    assert.equal(letters.length, count)
  }
  advance(60)
  options.email = { ...transport, deliver: async () => { throw new Error('private transport details') } }
  await assert.rejects(request('register'), { message: 'AUTH_EMAIL_UNAVAILABLE' })
  assert.equal(db.list('cloud.auth.accounts').length, 0)
  options.email = { ...transport, secret: 'short' }
  await assert.rejects(register(), /AUTH_EMAIL_UNAVAILABLE/)
})

test('邮箱登录不继承新设备信任，原始设备仍须提供设备证明，已撤销设备不能恢复', async t => {
  const { create, options, advance, letters, call, login, ticket } = fixture(t)
  const a = await create()
  await assert.rejects(login({ password, deviceId: 'B' }), /AUTH_EMAIL_REQUIRED/)
  await assert.rejects(login({ password }), /AUTH_DEVICE_PROOF_REQUIRED/)
  await assert.rejects(login({ password: newPassword, deviceId: 'B' }), /AUTH_LOGIN_FAILED/)
  assert.equal((await login({ password, deviceSecret: a.deviceSecret })).trusted, true)
  const emailTicket = await ticket('login', { deviceId: 'B', email: email.toLowerCase() })
  assert.equal(letters.at(-1)?.email, email)
  await assert.rejects(login({ emailTicket, username: '其他用户', deviceId: 'B' }), invalid)
  const pending = await login({ emailTicket, deviceId: 'B', challengePublicKey: 'public-key' })
  assert.equal(pending.trusted, false)
  const me = await call<{ email?: string }>('me', {}, pending.token)
  assert.equal(me.email, undefined)
  await assert.rejects(call('devices', {}, pending.token), /AUTH_DEVICE_FORBIDDEN/)
  await assert.rejects(login({ emailTicket, deviceId: 'B' }), invalid)
  await call('revokeDevice', { deviceId: 'B' }, a.token)
  advance(60)
  const later = await ticket('login', { deviceId: 'B' })
  await assert.rejects(login({ emailTicket: later, deviceId: 'B', deviceSecret: pending.deviceSecret }), /AUTH_DEVICE_REVOKED/)
  advance(60)
  const own = await ticket('login')
  await assert.rejects(login({ emailTicket: own }), /AUTH_DEVICE_PROOF_REQUIRED/)
  const trusted = await login({ emailTicket: own, deviceSecret: a.deviceSecret })
  assert.ok(trusted.trusted)
  options.email = undefined
  await assert.rejects(login({ password, deviceId: 'C' }), /AUTH_EMAIL_REQUIRED/)
  await assert.rejects(login({ emailTicket: later }), /AUTH_EMAIL_UNAVAILABLE/)
  assert.equal((await login({ password, deviceSecret: a.deviceSecret })).trusted, true)
})

test('邮箱重置密码一次生效，失效已有会话和先前签发的其他票据，保留历史密文与设备证明', async t => {
  const { db, create, call, ticket, login, session } = fixture(t)
  const a = await create({ publicKey:'public', historyEnvelope:'sealed bundle', historyProof:'a'.repeat(43) })
  const oldLogin = await ticket('login', { deviceId: 'B' })
  const reset = await ticket('reset')
  const input = { emailTicket:reset, deviceId, newPassword }
  await assert.rejects(login(input), invalid)
  await assert.rejects(call('resetByEmail', { ...input, deviceId: 'B' }), invalid)
  const jobs = await Promise.allSettled([call('resetByEmail', input), call('resetByEmail', input)])
  assert.equal(jobs.filter(r => r.status === 'fulfilled').length, 1)
  assert.throws(() => session(a.token), /AUTH_SESSION_INVALID/)
  await assert.rejects(call('resetByEmail', input), invalid)
  await assert.rejects(login({ emailTicket: oldLogin, deviceId: 'B' }), invalid)
  await assert.rejects(login({ password, deviceSecret: a.deviceSecret }), /AUTH_LOGIN_FAILED/)
  const restored = await login({ password:newPassword, deviceSecret:a.deviceSecret })
  assert.equal(restored.trusted, true)
  assert.deepEqual(await call('history', {}, restored.token), {
    publicKey:'public', identityVersion:1, historyEnvelope:'sealed bundle',
  })
  const account = db.list<Record<string, unknown>>('cloud.auth.accounts')[0]
  assert.equal(account.recoveryHash, undefined)
  assert.equal(account.rebuildPermit, undefined)
  const updated = await call('changePassword', { password:newPassword, newPassword:password }, restored.token)
  assert.deepEqual(updated, {ok:true})
})

test('旧账号仅本人可信设备凭密码首次绑定，绑定后废止旧恢复码、旧申请和过期的登录凭证', async t => {
  const { db, call, register, login, options, transport, request, ticket, session } = fixture(t, true)
  assert.deepEqual(await call('emailStatus'), {enabled:false})
  await assert.rejects(request('register'), /AUTH_EMAIL_UNAVAILABLE/)
  const a = await register()
  assert.ok(a.recoveryCode)
  const admin = await register({username:'管理员'})
  options.adminAccountIds = [admin.accountId]
  const pending = await call<{requestId:string}>('requestReset', {username})
  await call('confirmReset', pending, a.token)
  options.email = transport
  const other = await login({ password, deviceId:'other' })
  await assert.rejects(request('bind', { deviceId:'other' }, other.token), /AUTH_DEVICE_FORBIDDEN/)
  await assert.rejects(request('bind', { deviceId:'other' }, a.token), /AUTH_DEVICE_FORBIDDEN/)
  const emailTicket = await ticket('bind', {}, a.token)
  await assert.rejects(call('bindEmail', {emailTicket, deviceId, password}, admin.token), invalid)
  await assert.rejects(call('bindEmail', {emailTicket, deviceId, password:newPassword}, a.token), /AUTH_LOGIN_FAILED/)
  assert.deepEqual(await call('bindEmail', {emailTicket, deviceId, password}, a.token), {ok:true,email})
  assert.equal(session(a.token).accountId, a.accountId)
  await assert.rejects(request('bind', {}, a.token), /AUTH_EMAIL_BOUND/)
  await assert.rejects(call('approveReset', pending, admin.token), /AUTH_RESET_INVALID/)
  await assert.rejects(call('requestReset', { username,recoveryCode:a.recoveryCode }), /AUTH_RECOVERY_DENIED/)
  await assert.rejects(login({ password, deviceId:'third' }), /AUTH_EMAIL_REQUIRED/)
  assert.equal('recoveryHash' in db.get<Record<string, unknown>>('cloud.auth.accounts', a.accountId)!, false)
})

test('同一邮箱的注册和绑定先后通过验证，并发保存时只允许一个账号取得邮箱', async t => {
  const { options, transport, call, sent, confirm, register, ticket, db } = fixture(t, true)
  const a = await register()
  options.email = transport
  const pending = await sent('bind', {}, a.token)
  await assert.rejects(confirm(pending), /AUTH_SESSION_INVALID/)
  const bind = await confirm(pending, a.token)
  const enroll = await ticket('register', { username: '第二用户', email: email.toLowerCase() })
  const results = await Promise.allSettled([
    register({ username: '第二用户', emailTicket: enroll }),
    call('bindEmail', { deviceId, password, emailTicket: bind.emailTicket }, a.token),
  ])
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.find(row => row.status === 'rejected')?.reason.message, 'AUTH_EMAIL_TAKEN')
  const owners = db.list<{ email?: string; username: string }>('cloud.auth.accounts').filter(row => row.email)
  assert.equal(owners.length, 1)
  const login = await confirm(await sent('login'))
  assert.equal(login.username, owners[0].username)
})

test('更换服务端邮件密钥后，以前的验证码和临时票据同时作废', async t => {
  const { options, transport, sent, confirm, register, advance } = fixture(t)
  const code = await sent('register')
  const proof = await confirm(await sent('register', { email: 'another@example.org' }))
  options.email = { ...transport, secret: randomUUID() }
  await assert.rejects(confirm(code), invalid)
  await assert.rejects(register(proof), invalid)
  advance(60)
  const current = await confirm(await sent('register'))
  assert.ok((await register(current)).trusted)
})

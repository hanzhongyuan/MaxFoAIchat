import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AuthOptions, EmailMessage } from '../src/cloud/auth/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { AccountEmail } from '../src/host/email.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

test('已登录时后台发现发信设置，断网不阻塞界面或反复查询，迟到的状态不覆盖登录回执', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const pending = Promise.withResolvers<{ enabled: boolean }>()
  let count = 0
  const email = new AccountEmail(async (action, input, token) => {
    assert.deepEqual([action, input, token], ['auth.emailStatus', {}, undefined])
    count++
    if (count === 1) return { enabled: true }
    if (count === 2) throw new Error('网络不可用')
    return pending.promise
  }, 'local')
  email.observe(false)
  assert.equal(await email.enabled(false), false)
  assert.equal(count, 0)
  t.mock.timers.tick(90_001)
  assert.equal(await email.enabled(false), false)
  await delay(0)
  assert.equal(await email.enabled(false), true)
  t.mock.timers.tick(90_001)
  assert.equal(await email.enabled(false), true)
  await delay(0)
  assert.equal(await email.enabled(false), true)
  assert.equal(count, 2)
  t.mock.timers.tick(90_001)
  assert.equal(await email.enabled(false), true)
  assert.equal(await email.enabled(false), true)
  assert.equal(count, 3)
  email.clear()
  email.observe(false)
  pending.resolve({ enabled: true })
  await delay(0)
  assert.equal(await email.enabled(false), false)
})

const username = '月报编辑'
const email = 'editor@example.org'
const password = randomUUID()

function fixture(t: TestContext, legacy = false) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const dir = mkdtempDisposableSync(join(base, 'mail-'))
  const home = realpathSync.native(dir.path)
  const store = new SqliteStore()
  const letters: EmailMessage[] = []
  const privateValues = new Set<string>()
  let now = Date.now()
  const transport = {
    secret: randomBytes(32).toString('hex'),
    async deliver(message: EmailMessage) {
      letters.push(message)
      privateValues.add(message.code)
      privateValues.add(message.challengeId)
    },
  }
  const auth: AuthOptions = { now: () => now, email: legacy ? undefined : transport }
  const server = createCloud(store, { auth, files: { objectRoot: join(home, 'objects') } })
  const cloud: Cloud = {
    ...server,
    async call(action, input, token) {
      const response = await server.call(action, input, token)
      if (action === 'auth.emailConfirm') {
        const { emailTicket } = response as { emailTicket: string }
        assert.ok(emailTicket)
        privateValues.add(emailTicket)
      }
      return response
    },
  }
  const sessions: Session[] = []
  function device(requireModelSetup = false) {
    const config = installation(join(home, 'd' + sessions.length), 'remote', randomBytes(32).toString('base64'))
    config.requireModelSetup = requireModelSetup
    const session = new Session(config, cloud)
    sessions.push(session)
    async function call(action: string, input: Input = {}) {
      const response = await session.call(action, input)
      const body = JSON.stringify(response)
      assert.doesNotMatch(body, /"(?:emailTicket|challengeId|token|deviceSecret|historyEnvelope)":/)
      for (const secret of privateValues) assert.ok(!body.includes(JSON.stringify(secret)))
      return response
    }
    async function request(purpose: EmailMessage['purpose'], address = email, name = username) {
      const before = letters.length
      const response = await call('email.request', { purpose, email: address, ...(purpose === 'register' && { username: name }) })
      assert.deepEqual(response.result, { retryAfterSeconds: 60, expiresInSeconds: 600 })
      assert.equal(letters.length, before + 1)
      const message = letters[before]
      assert.equal(message.email, address)
      assert.equal(message.purpose, purpose)
      assert.match(message.code, /^\d{6}$/)
      return { email: address, code: message.code }
    }
    async function register() {
      const verification = await request('register')
      const result = await call('register', { username, password, ...verification })
      assert.deepEqual(result.result, { ok: true })
      assert.equal(result.data.session?.email, email)
      assert.equal(result.data.session?.locked, false)
      return result.data
    }
    return { call, request, register }
  }
  t.after(async () => {
    for (const session of sessions) await session.close()
    store.close()
    dir.remove()
  })
  return { device, letters, auth, transport, advance: (seconds: number) => { now += seconds * 1000 } }
}

test('邮箱注册只返回完成回执，错误输入可纠正，换账号或窗口不能接着验证', async t => {
  const { device, letters } = fixture(t)
  const laptop = device()
  const other = device()
  assert.equal((await laptop.call('state')).data.emailEnabled, true)
  await assert.rejects(laptop.call('register', { username, password }), /邮箱验证码/)
  const proof = await laptop.request('register')
  const values = { username, password, ...proof }
  await assert.rejects(other.call('register', values), /当前窗口/)
  await assert.rejects(laptop.call('register', { ...values, username: '另一个人' }), /当前窗口/)
  await assert.rejects(laptop.call('register', { ...values, password: '短' }), /密码须为/)
  await assert.rejects(laptop.call('register', { ...values, code: '000' }), /6 位/)
  const wrong = proof.code === '000000' ? '000001' : '000000'
  await assert.rejects(laptop.call('register', { ...values, code: wrong }), /验证码不正确/)
  const first = await laptop.call('register', values)
  assert.deepEqual(first.result, { ok: true })
  assert.equal(first.data.session?.email, email)
  assert.equal(first.data.session?.username, username)
  assert.equal(letters.length, 1)
  await assert.rejects(laptop.call('email.request', { purpose: 'reset', email }), /退出/)
  assert.equal((await laptop.call('logout')).data.session, undefined)
  await assert.rejects(laptop.call('register', values), /当前窗口/)
  const second = await laptop.call('register', { username: '小林', password,
    ...await laptop.request('register', 'lin@example.org', '小林') })
  assert.equal(second.data.session?.email, 'lin@example.org')
  assert.ok(!JSON.stringify(second).includes(email))
})

test('邮箱登录可在原设备继续阅读，新设备仍需单独解锁聊天历史', async t => {
  const { device, advance } = fixture(t)
  const laptop = device()
  const fresh = device()
  const first = await laptop.register()
  const created = await laptop.call('agent.create', { name: '月月', role: '编辑', requestId: randomUUID() })
  const conversationId = created.data.activeId
  assert.ok(conversationId)
  const text = '统计字数：二月月报'
  await laptop.call('send', { conversationId, text, requestId: randomUUID() })
  const { recoveryKey } = (await laptop.call('history.export')).result as { recoveryKey: string }
  assert.ok(recoveryKey)
  await laptop.call('logout')
  const restored = await laptop.call('email.login', await laptop.request('login'))
  assert.deepEqual(restored.result, { ok: true })
  assert.equal(restored.data.session?.locked, false)
  assert.equal(restored.data.session?.accountId, first.session?.accountId)
  assert.equal(restored.data.agents[0].name, '月月')
  await assert.rejects(fresh.call('login', { username, password }), /邮箱登录/)
  advance(61)
  const locked = await fresh.call('email.login', await fresh.request('login'))
  assert.deepEqual(locked.result, { ok: true })
  assert.equal(locked.data.session?.locked, true)
  assert.equal(locked.data.session?.email, undefined)
  assert.equal(locked.data.devices[0].trusted, false)
  assert.deepEqual(locked.data.conversations, [])
  assert.deepEqual(locked.data.agents, [])
  assert.deepEqual(locked.data.messages, [])
  await assert.rejects(fresh.call('email.request', { purpose: 'bind', email }), /认可的设备/)
  const unlocked = await fresh.call('unlock', { recoveryKey })
  assert.equal(unlocked.data.session?.locked, false)
  assert.equal(unlocked.data.session?.email, email)
  assert.equal(unlocked.data.agents[0].name, '月月')
  const history = await fresh.call('open', { conversationId })
  assert.ok(history.data.messages.some(message => message.text === text))
})

test('旧账号在可信设备上核对密码并绑定，改密后不再签发旧版恢复码', async t => {
  const { device, auth, transport, advance } = fixture(t, true)
  const laptop = device()
  assert.equal((await laptop.call('state')).data.emailEnabled, undefined)
  const legacy = await laptop.call('register', { username, password })
  assert.ok((legacy.result as { code?: string }).code)
  await laptop.call('logout')
  auth.email = transport
  const signedIn = await laptop.call('login', { username, password })
  assert.equal(signedIn.data.emailEnabled, true)
  assert.equal(signedIn.data.session?.email, undefined)
  await assert.rejects(laptop.call('email.bind', { ...await laptop.request('bind'), password: randomUUID() }), /密码不正确/)
  assert.equal((await laptop.call('state')).data.session?.email, undefined)
  advance(61)
  const bound = await laptop.call('email.bind', { ...await laptop.request('bind'), password })
  assert.equal(bound.data.session?.email, email)
  assert.deepEqual(bound.result, { ok: true })
  const changed = await laptop.call('changePassword', { oldPassword: password, newPassword: randomUUID() })
  assert.equal(changed.data.session, undefined)
  assert.deepEqual(changed.result, { ok: true })
  const returned = await laptop.call('email.login', await laptop.request('login'))
  assert.equal(returned.data.session?.accountId, legacy.data.session?.accountId)
  assert.equal(returned.data.session?.locked, false)
})

test('换机可由原设备批准解锁，收取邮件和设备确认都不会代选本机模型', async t => {
  const { device } = fixture(t)
  const laptop = device()
  const fresh = device(true)
  await laptop.register()
  const locked = await fresh.call('email.login', await fresh.request('login'))
  assert.ok(locked.data.session?.locked)
  assert.ok(!locked.data.modelSetupRequired)
  const { challenge } = (await fresh.call('device.challenge')).result as { challenge: string }
  assert.ok(challenge)
  await laptop.call('device.trust', { deviceId: locked.data.session.deviceId, challenge })
  // Locked windows poll the approved transfer at most once every three seconds.
  await delay(3100)
  const next = await fresh.call('state')
  assert.equal(next.data.session?.locked, false)
  assert.equal(next.data.session?.email, email)
  assert.equal(next.data.modelSetupRequired, true)
  await assert.rejects(fresh.call('agent.create', { name: '月月', role: '编辑' }), /保存模型配置/)
  const configured = await fresh.call('model.configure', { model: {
    provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'test-only', effort: 'default', roles: ['chat'],
  } })
  assert.ok(!configured.data.modelSetupRequired)
  assert.equal(configured.data.session?.email, email)
})

test('邮箱找回使旧会话和密码失效，已信任电脑用新密码可读原资料', async t => {
  const { device } = fixture(t)
  const laptop = device()
  const recovery = device()
  const account = await laptop.register()
  const history = (await laptop.call('history.export')).result
  const { data } = await laptop.call('agent.create', { name: '小文', role: '写作', requestId: randomUUID() })
  await laptop.call('draft', { conversationId: data.activeId, text: '原来的草稿', scroll: 0 })
  const proof = await recovery.request('reset')
  const newPassword = randomUUID()
  await assert.rejects(recovery.call('email.reset', { ...proof, newPassword: '短' }), /密码须为/)
  const reset = await recovery.call('email.reset', { ...proof, newPassword })
  assert.deepEqual(reset.result, { ok: true })
  assert.equal(reset.data.session, undefined)
  await assert.rejects(recovery.call('email.reset', { ...proof, newPassword }), /当前窗口/)
  await assert.rejects(laptop.call('history.export'), /登录/)
  assert.equal((await laptop.call('state')).data.session, undefined)
  await assert.rejects(laptop.call('login', { username, password }), /密码不正确/)
  const restored = await laptop.call('login', { username, password: newPassword })
  assert.equal(restored.data.session?.accountId, account.session?.accountId)
  assert.equal(restored.data.session?.locked, false)
  assert.equal(restored.data.conversations[0].draft, '原来的草稿')
  assert.deepEqual((await laptop.call('history.export')).result, history)
})

test('发送失败与未登记的邮箱不会返回验证码或进入登录状态', async t => {
  const { device, auth, transport, letters } = fixture(t)
  const laptop = device()
  const message = await laptop.call('email.request', { purpose: 'login', email })
  assert.deepEqual(message.result, { retryAfterSeconds: 60, expiresInSeconds: 600 })
  assert.equal(letters.length, 0)
  await assert.rejects(laptop.call('email.login', { email, code: '123456' }), /验证码不正确/)
  auth.email = { ...transport, async deliver() { throw new Error('mock mail unavailable') } }
  await assert.rejects(laptop.call('email.request', { purpose: 'register', username, email }), /发信服务暂不可用/)
  assert.equal((await laptop.call('state')).data.session, undefined)
})

test('重发需等冷却期，超时或用途不同的邮件不能重置密码', async t => {
  const { device, letters, advance } = fixture(t)
  const laptop = device()
  await laptop.register()
  await laptop.call('logout')
  const login = await laptop.request('login')
  const newPassword = randomUUID()
  await assert.rejects(laptop.call('email.reset', { ...login, newPassword }), /当前窗口/)
  const expired = await laptop.request('reset')
  await assert.rejects(laptop.call('email.request', { purpose: 'reset', email }), /操作过于频繁/)
  assert.equal(letters.length, 3)
  advance(601)
  await assert.rejects(laptop.call('email.reset', { ...expired, newPassword }), /已失效/)
  assert.equal((await laptop.call('state')).data.session, undefined)
  const retry = await laptop.request('reset')
  const reset = await laptop.call('email.reset', { ...retry, newPassword })
  assert.deepEqual(reset.result, { ok: true })
  await assert.rejects(laptop.call('email.login', login), /当前窗口/)
})

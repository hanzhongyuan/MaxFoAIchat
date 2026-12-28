import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import {
  chmodSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import nodemailer, { type SendMailOptions, type SMTPTransportOptions } from 'nodemailer'
import type { EmailMessage } from '../src/cloud/auth/state.ts'
import { createCloud } from '../src/cloud/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  mailStatus, parseMailConfig, runtimeEmail, verifyAndSaveMail, type MailConfig,
} from '../src/cloud/server/mail.ts'

// Both DNS and SMTP are fixtures. Never use a real mailbox or send an external message.
const config: MailConfig = {
  host: 'smtp.qq.com', port: 465, user: 'example@qq.com', from: 'example@qq.com', password: randomUUID(),
}
const mail: EmailMessage = { email: 'test+box@example.com', code: '012345', purpose: 'register', challengeId: randomUUID() }
const environment = Object.fromEntries(Object.entries(config).map(([key, value]) =>
  ['MAXFO_SMTP_' + key.toUpperCase(), String(value)]))
const invalid = { message: 'CLOUD_MAIL_CONFIG_INVALID' }
const unavailable = { message: 'AUTH_EMAIL_UNAVAILABLE' }
function fixtures(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-mail-'))
  t.after(() => dir.remove())
  const root = realpathSync.native(dir.path)
  const smtp = {
    calls: [] as SMTPTransportOptions[], messages: [] as SendMailOptions[],
    verifications: 0, closed: 0, refused: false, error: false,
    dns: ['93.184.216.34'], hosts: [] as string[],
  }
  t.mock.method(dns, 'lookup', async (host: string) => {
    smtp.hosts.push(host)
    return smtp.dns.map(address => ({ address, family: isIP(address) }))
  })
  t.mock.method(nodemailer, 'createTransport', (options: SMTPTransportOptions) => {
    smtp.calls.push(options)
    return {
      verify: async () => {
        smtp.verifications++
        if (smtp.error) throw new Error('Provider rejected ' + config.password)
        return true
      },
      sendMail: async (data: SendMailOptions) => {
        smtp.messages.push(data)
        if (smtp.error) throw new Error('Provider logs ' + mail.email + ' ' + mail.code + ' ' + config.password)
        return smtp.refused ? { accepted: [], rejected: [mail.email] } : { accepted: [mail.email], rejected: [] }
      },
      close: () => { smtp.closed++ },
    }
  })
  return { root, smtp, folder: join(root, '.mail'), path: join(root, '.mail', 'config.json') }
}

test('发信参数只接受固定字段、单一发件邮箱和支持 TLS 的端口', t => {
  const { root, smtp } = fixtures(t)
  assert.deepEqual(parseMailConfig({ ...config, host: 'SMTP.QQ.COM' }), config)
  assert.deepEqual(mailStatus(root, {}), { enabled: false, source: 'none' })
  assert.equal(runtimeEmail(root, {})(), undefined)
  for (const entry of [
    { ...config, host: '127.0.0.1' }, { ...config, host: '[::1]' }, { ...config, host: 'internal.local' },
    { ...config, host: 'smtp.example.com:587' }, { ...config, host: 'smtp://example.com' },
    { ...config, port: 25 }, { ...config, header: 'extra' }, { ...config, port: '465' },
    { ...config, password: '' }, { ...config, user: 'line\nbreak' },
    { ...config, from: 'Sender <test@example.com>' }, { ...config, from: 'test@example.com\r\nBcc: a@example.com' },
    { ...config, from: 'a@example.com,b@example.com' }, { ...config, tls: { rejectUnauthorized: false } },
  ]) assert.throws(() => parseMailConfig(entry), invalid)
  assert.throws(() => runtimeEmail(root, { MAXFO_SMTP_FROM: config.from }), invalid)
  assert.throws(() => runtimeEmail(root, { MAXFO_SMTP_HOST: '' }), invalid)
  const blank = Object.fromEntries(Object.keys(environment).map(k => [k, '']))
  assert.deepEqual(mailStatus(root, blank), { enabled: false, source: 'none' })
  assert.throws(() => mailStatus(root, { ...environment, MAXFO_SMTP_PORT: ' 465' }), invalid)
  assert.equal(smtp.calls.length, 0)
})

test('维护端验证后保存，运行中的云服务立即生效，旧请求保持原投递配置', async t => {
  const { root, smtp, folder, path } = fixtures(t)
  const live = runtimeEmail(root, {})
  assert.equal(live(), undefined)
  await verifyAndSaveMail(root, config, {})
  assert.equal(smtp.verifications, 1)
  assert.equal(smtp.messages.length, 0)
  assert.deepEqual(mailStatus(root, {}), { enabled: true, source: 'file' })
  assert.deepEqual(readdirSync(folder), ['config.json'])
  if (process.platform !== 'win32') {
    assert.equal(statSync(folder).mode & 0o777, 0o700)
    assert.equal(statSync(path).mode & 0o777, 0o600)
  }
  const initial = live()!
  assert.ok(initial.secret.length >= 32)
  assert.equal(live(), initial)
  assert.notEqual(runtimeEmail(root, {})()!.secret, initial.secret)
  const updated = { ...config, host: 'mail.example.com', port: 587 as const, password: randomUUID() }
  smtp.error = true
  await assert.rejects(verifyAndSaveMail(root, updated, {}), unavailable)
  assert.equal(live(), initial)
  smtp.error = false
  await verifyAndSaveMail(root, updated, {})
  assert.equal(smtp.messages.length, 0)
  const current = live()!
  assert.notEqual(current, initial)
  assert.equal(current.secret, initial.secret)
  assert.equal(readFileSync(path, 'utf8').includes(config.password), false)
  await initial.deliver(mail)
  await current.deliver(mail)
  assert.deepEqual(smtp.hosts.slice(-2), ['smtp.qq.com', 'mail.example.com'])
  assert.equal(smtp.calls.at(-2)?.secure, true)
  assert.equal(smtp.calls.at(-1)?.secure, false)
  assert.equal(smtp.calls.at(-1)?.requireTLS, true)
  for (const [i, options] of smtp.calls.entries()) {
    assert.equal(options.host, smtp.dns[0])
    assert.equal(options.tls?.servername, smtp.hosts[i])
    assert.equal(options.tls?.rejectUnauthorized, true)
    assert.equal(options.tls?.minVersion, 'TLSv1.2')
    assert.equal(options.disableFileAccess, true)
    assert.equal(options.disableUrlAccess, true)
    assert.equal(options.maxRecipients, 1)
    assert.equal(options.forceAuth, true)
    assert.ok(options.socket?.destroyed)
  }
  assert.equal(smtp.closed, smtp.calls.length)
  assert.deepEqual(mailStatus(root, environment), { enabled: true, source: 'env' })
  await assert.rejects(verifyAndSaveMail(root, updated, environment), { message: 'CLOUD_MAIL_ENV_LOCKED' })
  await runtimeEmail(root, environment)()!.deliver(mail)
  assert.equal(smtp.calls.at(-1)?.servername, 'smtp.qq.com')
})

test('四种文案仅向固定收件人发送纯文本，拒收、超时和异常使用统一错误', async t => {
  const { root, smtp } = fixtures(t)
  const send = runtimeEmail(root, environment)()!.deliver
  const titles = { register: '邮箱验证码', login: '登录验证码', reset: '账号恢复码', bind: '绑定验证码' }
  for (const purpose of Object.keys(titles) as EmailMessage['purpose'][]) {
    await send({ ...mail, purpose })
    const data = smtp.messages.at(-1)!
    assert.equal(data.subject, 'MaxFoAIchat ' + titles[purpose])
    assert.deepEqual(data.from, { name: 'MaxFoAIchat', address: config.from })
    assert.deepEqual(data.envelope, { from: config.from, to: [mail.email] })
    assert.equal(typeof data.text, 'string')
    assert.ok(String(data.text).includes(mail.code) && String(data.text).includes('10 分钟'))
    assert.equal(data.html, undefined)
    assert.equal(data.attachments, undefined)
    assert.equal(JSON.stringify(data).includes(config.password), false)
    assert.equal(JSON.stringify(data).includes(mail.challengeId), false)
  }
  await assert.rejects(send({ ...mail, email: 'a@example.com,b@example.com' }), unavailable)
  await assert.rejects(send({ ...mail, code: mail.code + '\r\n' }), unavailable)
  assert.equal(smtp.calls.length, 4)
  smtp.refused = true
  await assert.rejects(send(mail), unavailable)
  smtp.error = true
  await assert.rejects(send(mail), unavailable)
  assert.equal(smtp.messages.length, 6)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(dns, 'lookup', () => new Promise(() => { }))
  const waiting = assert.rejects(send(mail), unavailable)
  t.mock.timers.tick(15_001)
  await waiting
  assert.equal(smtp.calls.length, 6)
})

test('运行中启用邮箱后，注册接口接受模拟收件箱里的验证码，更新投递配置后仍能核验', async t => {
  const { root, smtp } = fixtures(t)
  const db = new SqliteStore()
  t.after(() => db.close())
  const getEmail = runtimeEmail(root, {})
  const cloud = createCloud(db, { auth: { get email() { return getEmail() } } })
  assert.deepEqual(await cloud.call('auth.emailStatus', {}), { enabled: false })
  await verifyAndSaveMail(root, config, {})
  assert.deepEqual(await cloud.call('auth.emailStatus', {}), { enabled: true })
  const user = { username: 'test-mail', deviceId: randomUUID(), password: randomUUID() }
  await assert.rejects(cloud.call('auth.register', user), { message: 'AUTH_EMAIL_REQUIRED' })
  const input = { username: user.username, deviceId: user.deviceId, purpose: 'register', email: mail.email }
  const receipt = await cloud.call('auth.emailRequest', input) as { challengeId: string, expiresInSeconds: number }
  assert.equal(smtp.messages.length, 1)
  assert.equal(receipt.expiresInSeconds, 600)
  assert.deepEqual(Object.keys(receipt).sort(), ['challengeId', 'expiresInSeconds', 'retryAfterSeconds'])
  const code = String(smtp.messages[0].text).match(/\d{6}/)?.[0]
  assert.ok(code)
  await verifyAndSaveMail(root, { ...config, password: randomUUID() }, {})
  const result = await cloud.call('auth.emailConfirm', { ...input, challengeId: receipt.challengeId, code }) as { emailTicket: string }
  const account = await cloud.call('auth.register', { ...user, emailTicket: result.emailTicket }) as { token: string }
  assert.ok(account.token && !('recoveryCode' in account))
})

test('校验和投递均检查全部解析结果，不能用重新解析的地址替换固定 IP', async t => {
  const { root, smtp } = fixtures(t)
  const send = runtimeEmail(root, environment)()!.deliver
  for (const ip of ['0.0.0.0', '127.0.0.1', '169.254.169.254', '100.64.0.1', '172.16.4.5', '192.168.0.1',
    '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::ffff:192.168.0.1', 'fc00::1', '2001:db8::1', '2002::1']) {
    smtp.dns = ['93.184.216.34', ip]
    await assert.rejects(verifyAndSaveMail(root, config, {}), unavailable)
    await assert.rejects(send(mail), unavailable)
  }
  assert.equal(smtp.calls.length, 0)
  smtp.dns = ['2606:4700:4700::1111']
  await send(mail)
  assert.equal(smtp.calls[0].host, smtp.dns[0])
  smtp.dns = ['10.1.2.3']
  await assert.rejects(send(mail), unavailable)
  assert.equal(smtp.calls.length, 1)
})

test('损坏或重定向的发信文件不会导致云服务退回未启用状态', async t => {
  const { root, folder, path, smtp } = fixtures(t)
  const live = runtimeEmail(root, {})
  await verifyAndSaveMail(root, config, {})
  assert.ok(live())
  writeFileSync(path, '{')
  assert.throws(() => live(), invalid)
  await verifyAndSaveMail(root, config, {})
  assert.ok(live())
  if (process.platform !== 'win32') {
    chmodSync(path, 0o644)
    assert.throws(() => live(), invalid)
    chmodSync(path, 0o600)
  }
  linkSync(path, join(root, 'linked.json'))
  assert.throws(() => live(), invalid)
  await assert.rejects(verifyAndSaveMail(root, config, {}), invalid)
  unlinkSync(path)
  assert.throws(() => live(), invalid)
  assert.throws(() => mailStatus(root, {}), invalid)
  const redirected = join(root, 'redirected')
  mkdirSync(redirected)
  // Windows sandboxes need elevated privileges to create reparse points.
  if (process.platform === 'win32') writeFileSync(join(redirected, '.mail'), 'not a directory')
  else symlinkSync(folder, join(redirected, '.mail'), 'dir')
  await assert.rejects(verifyAndSaveMail(redirected, config, {}), invalid)
  renameSync(folder, join(root, 'missing'))
  for (let i = 0; i < 2; i++)assert.throws(() => live(), invalid)
  assert.equal(smtp.verifications, 2)
})

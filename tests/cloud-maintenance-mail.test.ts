import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import nodemailer from 'nodemailer'
import { listenMaintenance } from '../src/cloud/maintenance/http.ts'

const settings = {
  host: 'smtp.example.com', port: 465, user: 'mail-operator', password: randomUUID(), from: 'sender@example.com',
}

async function start(t: TestContext, base: string, verify: () => Promise<boolean>, env = false) {
  for (const [name, value] of Object.entries(settings)) {
    const key = 'MAXFO_SMTP_' + name.toUpperCase()
    const before = process.env[key]
    if (env) process.env[key] = String(value)
    else delete process.env[key]
    t.after(() => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    })
  }
  const lookup = t.mock.method(dns, 'lookup', async () => [{ family: 4, address: '8.8.8.8' }])
  const sendMail = t.mock.fn(() => { throw new Error('unexpected mail delivery') })
  const transport = t.mock.method(nodemailer, 'createTransport', () => ({ verify, sendMail, close() {} }))
  t.after(() => assert.equal(sendMail.mock.callCount(), 0))

  const root = join(base, 'data')
  const path = join(root, '.mail', 'config.json')
  const server = await listenMaintenance({ root, backupDir: join(base, 'backups') }, { port: 0 })
  const token = new URL(server.link).hash.slice(1)
  const auth = { Authorization: 'Bearer ' + token }
  const headers = { ...auth, Origin: server.url, 'Content-Type': 'application/json' }
  async function api(name: string, status: number, body?: object, custom?: Record<string, string>) {
    const response = await fetch(server.url + '/api/' + name, {
      headers: custom ?? (body ? headers : auth), method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const result = await response.text()
    for (const secret of [settings.password, settings.user, settings.from, settings.host, token]) {
      assert.ok(!result.includes(secret), 'a private value appeared in a maintenance response')
    }
    return JSON.parse(result)
  }
  async function wait(id: string) {
    const end = Date.now() + 5000
    do {
      const status = await api('status', 200)
      assert.equal(status.job.id, id)
      if (status.job.state !== 'running') return status
      await delay(10)
    } while (Date.now() < end)
    assert.fail('mail verification timeout')
  }
  return { api, wait, lookup, transport, headers, root, path, ...server, [Symbol.asyncDispose]: server.close }
}

test('SMTP configuration requires the local maintenance origin, access token and a complete new login', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-mail-'))
  await using app = await start(t, dir.path, async () => true)
  const { Origin, Authorization, ...json } = app.headers
  await app.api('status', 401, undefined, {})
  await app.api('mail', 401, settings, { ...json, Origin })
  await app.api('mail', 403, settings, { ...json, Authorization })
  await app.api('mail', 403, settings, { ...app.headers, Origin: 'https://example.com' })
  await app.api('mail', 415, settings, { Origin, Authorization })
  await app.api('mail', 404)
  for (const change of [
    { host: '127.0.0.1' }, { host: 'relay.local' }, { port: 25 }, { password: '' },
    { from: 'moved@example.com', password: undefined }, { to: 'additional@example.com' }, { rejectUnauthorized: false },
  ]) {
    assert.deepEqual(await app.api('mail', 400, { ...settings, ...change }), { error: 'CLOUD_MAIL_CONFIG_INVALID' })
  }
  const status = await app.api('status', 200)
  assert.deepEqual(status.mail, { enabled: false, source: 'none' })
  assert.equal(status.job, null)
  assert.equal(app.lookup.mock.callCount(), 0)
  assert.equal(app.transport.mock.callCount(), 0)
  assert.ok(!existsSync(app.path))
})

test('SMTP login runs as an exclusive maintenance job, never sends mail, and preserves a working configuration on failure', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-mail-'))
  const verified = Promise.withResolvers<boolean>()
  let reject = false
  await using app = await start(t, dir.path, async () => {
    if (reject) throw new Error('provider diagnostic ' + settings.user + ' ' + settings.password)
    return verified.promise
  })
  const { job } = await app.api('mail', 202, settings)
  try {
    assert.deepEqual(job, { id: job.id, kind: 'mail', state: 'running' })
    assert.deepEqual((await app.api('status', 200)).mail, { enabled: false, source: 'none' })
    assert.equal(existsSync(app.path), false)
    for (const action of ['mail', 'backup', 'restore', 'resume']) {
      assert.deepEqual(await app.api(action, 409, settings), { error: 'BACKUP_BUSY' })
    }
  } finally { verified.resolve(true) }
  const done = await app.wait(job.id)
  assert.deepEqual(done.job, { id: job.id, kind: 'mail', state: 'done' })
  assert.deepEqual(done.mail, { enabled: true, source: 'file' })
  const original = readFileSync(app.path, 'utf8')
  assert.deepEqual(JSON.parse(original), settings)
  if (process.platform !== 'win32') assert.equal(statSync(app.path).mode & 0o077, 0)

  reject = true
  const update = await app.api('mail', 202, { ...settings, port: 587, from: 'moved@example.com', password: randomUUID() })
  const failed = await app.wait(update.job.id)
  assert.deepEqual(failed.job, { id: update.job.id, kind: 'mail', state: 'failed', error: 'AUTH_EMAIL_UNAVAILABLE' })
  assert.deepEqual(failed.mail, done.mail)
  assert.equal(readFileSync(app.path, 'utf8'), original)
  assert.equal(app.transport.mock.callCount(), 2)
})

test('environment-controlled SMTP cannot be overwritten through maintenance', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-mail-'))
  await using app = await start(t, dir.path, async () => true, true)
  assert.deepEqual((await app.api('status', 200)).mail, { enabled: true, source: 'env' })
  const { job } = await app.api('mail', 202, settings)
  assert.equal((await app.wait(job.id)).job.error, 'CLOUD_MAIL_ENV_LOCKED')
  assert.equal(app.lookup.mock.callCount(), 0)
  assert.ok(!existsSync(app.path))
})

test('a restore in progress blocks SMTP changes and damaged mail settings do not break backup status', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-mail-'))
  await using app = await start(t, dir.path, async () => true)
  mkdirSync(join(app.root, '.mail'), { recursive: true, mode: 0o700 })
  writeFileSync(app.path, settings.password, { mode: 0o600 })
  writeFileSync(join(app.root, 'restore.pending'), '')
  const status = await app.api('status', 200)
  assert.deepEqual(status.mail, { enabled: false, source: 'invalid' })
  assert.equal(status.pending, true)
  const { job } = await app.api('mail', 202, settings)
  assert.equal((await app.wait(job.id)).job.error, 'CLOUD_BUSY')
  assert.equal(app.lookup.mock.callCount(), 0)
  assert.equal(readFileSync(app.path, 'utf8'), settings.password)
})

// Keep the standard Node suite independent of locally installed browsers.
if (process.env.MAXFO_TEST_MAIL_UI === '1') {
  test('mail form verifies only on submit and clears private fields without showing saved credentials', async t => {
    using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-mail-'))
    let accept = false
    await using app = await start(t, dir.path, async () => accept)
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch(process.env.MAXFO_TEST_BROWSER
      ? { executablePath: process.env.MAXFO_TEST_BROWSER } : { channel: 'chrome' })
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } })
      page.setDefaultTimeout(10_000)
      await page.route('**/*', route => new URL(route.request().url()).origin === app.url
        ? route.continue() : route.abort())
      await page.goto(app.link)
      await page.waitForSelector('#mailFields:enabled', { state: 'attached' })
      assert.equal(await page.locator('#mailForm').isVisible(), false)
      await page.click('#mail summary')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      assert.equal(await page.getAttribute('#mailPassword', 'type'), 'password')
      await page.fill('#mailHost', settings.host)
      await page.selectOption('#mailPort', '587')
      await page.fill('#mailUser', settings.user)
      await page.fill('#mailFrom', 'previous@example.com')
      await page.fill('#mailPassword', settings.password)
      await page.fill('#mailFrom', settings.from)
      assert.equal(await page.inputValue('#mailPassword'), '')
      assert.equal(app.transport.mock.callCount(), 0)
      await page.fill('#mailPassword', settings.password)
      await page.click('#mailSubmit')
      await page.waitForSelector('#mailFeedback.error')
      assert.equal(await page.inputValue('#mailPassword'), '')
      assert.equal(existsSync(app.path), false)
      accept = true
      await page.fill('#mailPassword', settings.password)
      await page.click('#mailSubmit')
      await page.getByText('已启用 · 本机', { exact: true }).waitFor()
      assert.equal(app.transport.mock.callCount(), 2)
      assert.equal(JSON.parse(readFileSync(app.path, 'utf8')).port, 587)
      for (const id of ['mailHost', 'mailUser', 'mailFrom', 'mailPassword']) assert.equal(await page.inputValue('#' + id), '')
      await page.reload()
      await page.getByText('已启用 · 本机', { exact: true }).waitFor()
      const output = await page.evaluate(() => document.body.innerHTML + JSON.stringify([localStorage, sessionStorage]))
      for (const value of [settings.user, settings.from, settings.password]) assert.ok(!output.includes(value))
    } finally { await browser.close() }
  })
}

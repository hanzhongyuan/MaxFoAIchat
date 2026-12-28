import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { handleAuth, type AuthOptions, type EmailMessage } from '../src/cloud/auth/index.ts'
import { createBackup, restoreBackup } from '../src/cloud/maintenance/index.ts'
import { mailStatus } from '../src/cloud/server/mail.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const email = 'Ada+work@example.org'
const username = '迁机测试'
const addresses = 'cloud.auth.email.addresses'
const challenges = 'cloud.auth.email.challenges'

function presetMail(root: string, name: string) {
  const path = join(root, '.mail', 'config.json')
  const contents = JSON.stringify({
    host: 'smtp.example.org', port: 465, user: name, password: randomUUID(), from: name + '@example.org',
  })
  mkdirSync(join(root, '.mail'), { recursive: true, mode: 0o700 })
  writeFileSync(path, contents, { mode: 0o600 })
  assert.deepEqual(mailStatus(root, {}), { enabled: true, source: 'file' })
  return { path, contents }
}

function openAuth(root: string, secret: string, now: number) {
  const db = new SqliteStore(join(root, 'cloud.sqlite'))
  const inbox: EmailMessage[] = []
  const options: AuthOptions = {
    now: () => now,
    email: { secret, deliver: async message => { inbox.push(message) } },
  }
  const call = <T>(action: string, input: Record<string, unknown>, token?: string) =>
    handleAuth(db, 'auth.' + action, input, token, options) as Promise<T>
  async function request(purpose: EmailMessage['purpose'], deviceId: string) {
    const address = purpose === 'register' ? email : email.toLowerCase()
    const { challengeId } = await call<{ challengeId: string }>('emailRequest', {
      username, email: address, purpose, deviceId,
    })
    const message = inbox.find(item => item.challengeId === challengeId)
    assert.ok(message)
    assert.equal(message.email, email)
    assert.equal(message.purpose, purpose)
    return { email: address, purpose, deviceId, challengeId, code: message.code }
  }
  const confirm = (code: Awaited<ReturnType<typeof request>>) =>
    call<{ username: string, emailTicket: string }>('emailConfirm', code)
  return { db, call, request, confirm, [Symbol.dispose]: () => db.close() }
}

async function seed(root: string, secret: string, now: number) {
  using auth = openAuth(root, secret, now)
  const registration = await auth.confirm(await auth.request('register', 'original'))
  const account = await auth.call<{ accountId: string, token: string }>('register', {
    ...registration, deviceId: 'original', password: randomUUID(),
  })
  const code = await auth.request('login', 'next')
  const ticket = await auth.confirm(await auth.request('reset', 'next'))
  // Registration cooldown, pending login code and verified but unused reset ticket.
  assert.equal(auth.db.list(challenges).length, 3)
  const index = auth.db.entries<string>(addresses)
  assert.deepEqual(index.map(([, id]) => id), [account.accountId])
  return { account, index, code, ticket }
}

test('SQLite migration keeps verified email and destination SMTP settings but drops codes, tickets and cooldowns', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'cloud-mail-move-'))
  const base = realpathSync.native(dir.path)
  const backupDir = join(base, 'transfer')
  const source = { root: join(base, 'source'), backupDir }
  const target = { root: join(base, 'target'), backupDir }
  presetMail(source.root, 'old-sender')
  const local = presetMail(target.root, 'new-sender')
  // Hold the clock and test key constant so expiry or key rotation cannot mask an imported challenge.
  const now = Date.now(), secret = randomUUID(), passphrase = randomUUID()
  const { account, index, code, ticket } = await seed(source.root, secret, now)
  const { file } = await createBackup(source, { passphrase, migrate: true })
  assert.match(file, /\.maxfo$/)
  // An unconfigured machine must not inherit the old sender either.
  const clean = { root: join(base, 'clean'), backupDir }
  await restoreBackup(clean, { file, passphrase })
  assert.deepEqual(mailStatus(clean.root, {}), { enabled: false, source: 'none' })
  await restoreBackup(target, { file, passphrase })
  assert.equal(readFileSync(local.path, 'utf8'), local.contents)
  assert.deepEqual(mailStatus(target.root, {}), { enabled: true, source: 'file' })

  using auth = openAuth(target.root, secret, now)
  assert.deepEqual(auth.db.entries(addresses), index)
  assert.deepEqual(auth.db.entries(challenges), [])
  const me = await auth.call<{ email: string }>('me', {}, account.token)
  assert.equal(me.email, email)
  await assert.rejects(auth.confirm(code), /AUTH_EMAIL_CODE_INVALID/)
  await assert.rejects(auth.call('resetByEmail', {
    emailTicket: ticket.emailTicket, deviceId: 'next', newPassword: randomUUID(),
  }), /AUTH_EMAIL_CODE_INVALID/)
  const fresh = await auth.confirm(await auth.request('login', 'next'))
  assert.equal(fresh.username, username)
  const session = await auth.call<{ accountId: string }>('login', { ...fresh, deviceId: 'next' })
  assert.equal(session.accountId, account.accountId)
})

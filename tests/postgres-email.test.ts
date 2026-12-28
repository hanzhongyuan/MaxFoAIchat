import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { Client } from 'pg'
import { WebSocket } from 'ws'
import { createCloudClient, createPostgresCloud, listenCloud, type Cloud } from '../src/cloud/index.ts'
import type { AuthOptions, EmailMessage } from '../src/cloud/auth/state.ts'

test('HTTP email limits are isolated by listener, action and trusted proxy address', async t => {
  const cloud: Cloud = {
    async call() { return {ok: true} },
    async authenticate() { throw new Error('unexpected authentication') },
    subscribe: () => () => {},
  }
  for (const behindProxy of [false, true]) {
    const endpoint = await listenCloud(cloud, {port: 0, behindProxy})
    t.after(() => endpoint.close())
    async function send(address: string, action = 'auth.emailRequest') {
      const response = await fetch(endpoint.url + '/api/cloud', {
        method: 'POST', body: JSON.stringify({action, input: {}}),
        headers: {'Content-Type': 'application/json', 'X-Forwarded-For': address},
      })
      const payload = await response.json()
      if (response.status === 429) assert.deepEqual(payload, {error: 'AUTH_RATE_LIMITED'})
      return response.status
    }
    for (let i = 0; i < 30; i++) assert.equal(await send('192.0.2.10'), 200)
    assert.equal(await send('192.0.2.10'), 429)
    assert.equal(await send('192.0.2.11'), behindProxy ? 200 : 429)
    assert.equal(await send('192.0.2.10', 'auth.emailConfirm'), 200)
    assert.equal(await send('192.0.2.10', 'auth.login'), 200)
  }
})

const database = process.env.MAXFO_TEST_DATABASE_URL
const isolated = {skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL', timeout: 40_000}

async function service(t: TestContext, workers: number) {
  const sql = new Client({connectionString: database})
  const schema = 'email_' + randomUUID().replaceAll('-', '')
  await sql.connect()
  let created = false
  let close: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await close?.() }
    finally {
      try { if (created) await sql.query('DROP SCHEMA ' + schema + ' CASCADE') }
      finally { await sql.end() }
    }
  })
  await sql.query('CREATE SCHEMA ' + schema)
  created = true
  await sql.query('SET search_path TO ' + schema)
  const mailbox: EmailMessage[] = []
  const transport: AuthOptions['email'] = {
    secret: randomBytes(32).toString('base64url'),
    async deliver(mail) { mailbox.push(mail) },
  }
  let live: AuthOptions['email'] = transport
  const cloud = await createPostgresCloud({connectionString: database, options: '-c search_path=' + schema}, {
    workers, auth: {get email() { return live }},
  })
  close = () => cloud.close()
  const profile = {username: 'mailtester', deviceId: randomUUID(), email: 'mailtester@example.org'}
  return {sql, cloud, mailbox, profile, transport, setTransport: (next: AuthOptions['email']) => { live = next }}
}

function checkReceipt(receipt: unknown, mail: EmailMessage) {
  assert.deepEqual(receipt, {challengeId: mail.challengeId, retryAfterSeconds: 60, expiresInSeconds: 600})
}

test('PostgreSQL sends only the committed email, releases the worker during delivery and revokes reset sessions', isolated, async t => {
  const {sql, cloud, mailbox, profile, transport, setTransport} = await service(t, 1)
  // Reject exactly one COMMIT after its worker has generated a code. PostgreSQL
  // sequence advances survive rollback, so the next attempt may commit.
  await sql.query(`
    CREATE SEQUENCE retries;
    CREATE FUNCTION retry_once() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('retries') = 1 THEN RAISE EXCEPTION 'fixture retry' USING ERRCODE = '40001'; END IF;
      RETURN NULL;
    END $$;
    CREATE CONSTRAINT TRIGGER retry_registration AFTER INSERT OR UPDATE ON maxfo_cloud_v1
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION retry_once();
  `)
  const entered = Promise.withResolvers<EmailMessage>()
  const resume = Promise.withResolvers<void>()
  setTransport({...transport, async deliver(mail) {
    mailbox.push(mail)
    entered.resolve(mail)
    await resume.promise
  }})
  const delivery = cloud.call('auth.emailRequest', {...profile, purpose: 'register'})
  const {username, deviceId, email} = profile
  const confirm = (mail: EmailMessage) => cloud.call('auth.emailConfirm', {...mail, deviceId}) as Promise<{
    emailTicket: string, username: string
  }>
  let verified: Awaited<ReturnType<typeof confirm>>
  // Release the fake provider even if a regression leaves the sole worker
  // blocked behind it, so teardown can still drain the pending requests.
  let stalled = false
  const watchdog = setTimeout(() => { stalled = true; resume.resolve() }, 10_000)
  try {
    const mail = await Promise.race([entered.promise, delivery.then(() => { throw new Error('missing delivery') })])
    assert.equal(mailbox.length, 1)
    assert.ok(Number((await sql.query('SELECT last_value FROM retries')).rows[0].last_value) > 1)
    // There is only one worker. A second request must see the committed challenge
    // and return while the first SMTP acknowledgement is still pending.
    verified = await confirm(mail)
    assert.equal(stalled, false, 'SQL worker waited on the SMTP provider')
    assert.equal(verified.username, username)
  } finally {
    clearTimeout(watchdog)
    resume.resolve()
  }
  checkReceipt(await delivery, mailbox[0])
  const account = await cloud.call('auth.register', {username, deviceId, password: randomUUID(),
    emailTicket: verified.emailTicket}) as {token: string, accountId: string, deviceSecret: string}
  assert.ok(account.token && !('recoveryCode' in account))
  const listener = await listenCloud(cloud, {port: 0, heartbeatMs: 120_000})
  const socket = new WebSocket(listener.url.replace('http:', 'ws:') + '/api/events')
  try {
    await once(socket, 'open')
    const ready = once(socket, 'message')
    socket.send(JSON.stringify({token: account.token}))
    assert.equal(String((await ready)[0]), '{"type":"ready"}')
    const client = createCloudClient(listener.url)
    setTransport(transport)
    const reset = await client.call('auth.emailRequest', {purpose: 'reset', deviceId, email})
    assert.equal(mailbox.length, 2)
    checkReceipt(reset, mailbox[1])
    const permit = await confirm(mailbox[1])
    const closed = once(socket, 'close', {signal: AbortSignal.timeout(10_000)})
    const newPassword = randomUUID()
    const result = await client.call('auth.resetByEmail', {emailTicket: permit.emailTicket, newPassword, deviceId})
    assert.deepEqual(result, {ok: true})
    assert.equal((await closed)[0], 1008)
    await assert.rejects(cloud.authenticate(account.token), /AUTH_SESSION_INVALID/)
    const login = await cloud.call('auth.login', {
      username, password: newPassword, deviceId, deviceSecret: account.deviceSecret,
    }) as {accountId: string}
    assert.equal(login.accountId, account.accountId)
  } finally {
    socket.terminate()
    await listener.close()
  }
})

test('PostgreSQL concurrent requests send one code and reread live delivery settings without leaking errors', isolated, async t => {
  const {cloud, profile, mailbox, transport, setTransport} = await service(t, 3)
  setTransport(undefined)
  assert.deepEqual(await cloud.call('auth.emailStatus', {}), {enabled: false})
  setTransport(transport)
  assert.deepEqual(await cloud.call('auth.emailStatus', {}), {enabled: true})
  const send = (email = profile.email) => cloud.call('auth.emailRequest', {...profile, purpose: 'register', email})
  const attempts = await Promise.allSettled(Array.from({length: 5}, () => send()))
  const accepted = attempts.filter(r => r.status === 'fulfilled')
  assert.equal(accepted.length, 1)
  assert.equal(mailbox.length, 1)
  checkReceipt(accepted[0].value, mailbox[0])
  for (const result of attempts) {
    if (result.status === 'rejected') assert.equal(result.reason.message, 'AUTH_RATE_LIMITED')
  }
  // Domain errors persist their attempt counters across SQL transactions.
  const confirm = (code: string) => cloud.call('auth.emailConfirm', {
    ...mailbox[0], deviceId: profile.deviceId, code,
  })
  const wrong = mailbox[0].code === '000000' ? '111111' : '000000'
  for (let i = 0; i < 5; i++) await assert.rejects(confirm(wrong), {message: 'AUTH_EMAIL_CODE_INVALID'})
  await assert.rejects(confirm(mailbox[0].code), {message: 'AUTH_EMAIL_CODE_INVALID'})
  let deliveries = 0
  setTransport({...transport, async deliver() {
    deliveries++
    throw Object.assign(new Error('fixture: private delivery failure'), {code: '40001'})
  }})
  await assert.rejects(send('other@example.org'), {message: 'AUTH_EMAIL_UNAVAILABLE'})
  assert.equal(deliveries, 1)
  await assert.rejects(send('other@example.org'), {message: 'AUTH_RATE_LIMITED'})
  assert.equal(deliveries, 1)
  setTransport(transport)
  const unknown = await cloud.call('auth.emailRequest', {
    email: 'unknown@example.org', purpose: 'login', deviceId: profile.deviceId,
  }) as {challengeId: string}
  assert.ok(unknown.challengeId)
  assert.deepEqual(Object.keys(unknown).sort(), ['challengeId', 'expiresInSeconds', 'retryAfterSeconds'])
  assert.equal(mailbox.length, 1)
})

test('PostgreSQL existing accounts can bind email and verify a new device without inheriting trust', isolated, async t => {
  const {cloud, profile, mailbox, transport, setTransport} = await service(t, 2)
  const {username, deviceId, email} = profile
  const password = randomUUID()
  setTransport(undefined)
  const account = await cloud.call('auth.register', {username, password, deviceId}) as {
    token: string, accountId: string
  }
  setTransport(transport)
  async function verify(purpose: 'login' | 'bind', device: string, token?: string) {
    const request = await cloud.call('auth.emailRequest', {email, purpose, deviceId: device}, token)
    const message = mailbox.at(-1)!
    checkReceipt(request, message)
    assert.equal(message.purpose, purpose)
    const proof = await cloud.call('auth.emailConfirm', {...message, deviceId: device}, token) as {
      username: string, emailTicket: string
    }
    assert.equal(proof.username, username)
    return proof.emailTicket
  }
  const emailTicket = await verify('bind', deviceId, account.token)
  const changed: string[] = []
  const stop = cloud.subscribe(ids => changed.push(...ids))
  try {
    await cloud.call('auth.bindEmail', {password, deviceId, emailTicket}, account.token)
    assert.deepEqual(changed, [account.accountId])
  } finally { stop() }
  assert.equal((await cloud.authenticate(account.token)).trusted, true)
  const otherDevice = randomUUID()
  const login = await cloud.call('auth.login', {
    username, deviceId: otherDevice, emailTicket: await verify('login', otherDevice),
  }) as {token: string, accountId: string}
  assert.equal(login.accountId, account.accountId)
  assert.equal((await cloud.authenticate(login.token)).trusted, false)
  assert.equal(mailbox.length, 2)
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Server } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { decryptMessage, encryptMessage, identityPublic, newIdentity, signControlPayload } from '../src/app/sync/envelope.ts'
import { controlPayload } from '../src/cloud/control/signature.ts'
import type { ChatPage } from '../src/cloud/chat/types.ts'
import { createCloudClient } from '../src/cloud/server/client.ts'
import { listenCloud } from '../src/cloud/server/http.ts'
import { ChangeFeed, type Cloud } from '../src/cloud/server/protocol.ts'
import type { Session } from '../src/cloud/auth/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function transportFixture() {
  const feed = new ChangeFeed()
  const sessions = new Map([['token-a', 'a'], ['token-b', 'b']])
  const cloud: Cloud = {
    async call(action, input) {
      if (action === 'test.error') throw new Error('SQL failed, private data and passwords')
      if (action === 'test.deny') throw new Error('CHAT_FORBIDDEN')
      return input
    },
    async authenticate(token) {
      const accountId = sessions.get(token)
      if (!accountId) throw new Error('AUTH_INVALID_SESSION')
      return {accountId, deviceId: 'test', username: accountId} as Session
    },
    subscribe: feed.subscribe,
  }
  return {cloud, feed, sessions}
}

async function until(predicate: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout
  while (!predicate() && Date.now() < end) await delay(10)
  assert.ok(predicate(), 'expected signal before timeout')
}

test('cloud replaces a Fetch-blocked automatic loopback port before the first registration', async t => {
  const {cloud} = transportFixture()
  const calls = t.mock.method(cloud, 'call')
  const address = Server.prototype.address
  let offered = false, released = false
  // Keep real loopback listeners without requiring port 10080 to be available.
  t.mock.method(Server.prototype, 'address', function(this: Server) {
    const actual = address.call(this)
    if (!actual || typeof actual === 'string') return actual
    if (offered) {
      assert.ok(released)
      return actual
    }
    offered = true
    this.once('close', () => { released = true })
    return {...actual, port: 10080}
  })
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected startup probe'))
  const service = await listenCloud(cloud, {port: 0})
  t.after(() => service.close())
  assert.ok(offered && released)
  assert.equal(outbound.mock.callCount(), 0)
  outbound.mock.restore()
  assert.equal(service.stats().requests, 0)
  const input = {username: 'owner'}
  assert.deepEqual(await createCloudClient(service.url).call('auth.register', input), input)
  assert.equal(service.stats().requests, 1)
  assert.deepEqual(calls.mock.calls.map(row => row.arguments[0]), ['auth.register'])
  const port = Number(new URL(service.url).port)
  await assert.rejects(listenCloud(cloud, {port}), {code: 'EADDRINUSE'})
})

test('cloud releases all rejected automatic ports and its subscription on exhaustion', async t => {
  const {cloud} = transportFixture()
  let offered = 0, released = 0, stopped = 0
  cloud.subscribe = () => () => { stopped++ }
  const address = Server.prototype.address
  t.mock.method(Server.prototype, 'address', function(this: Server) {
    const actual = address.call(this)
    if (!actual || typeof actual === 'string') return actual
    assert.equal(offered, released)
    offered++
    this.once('close', () => { released++ })
    return {...actual, port: 6666}
  })
  await assert.rejects(listenCloud(cloud, {port: 0}), /没有可用端口/)
  assert.equal(offered, 8)
  assert.equal(released, offered)
  assert.equal(stopped, 1)
})

test('cloud HTTP accepts only its bounded JSON API and never discloses internal errors', async t => {
  const {cloud} = transportFixture()
  const endpoint = await listenCloud(cloud, {port: 0, maxBodyBytes: 100})
  t.after(() => endpoint.close())
  const post = (body: string, headers: Record<string,string> = {}) =>
    fetch(endpoint.url + '/api/cloud', {method: 'POST', body, headers: {'Content-Type': 'application/json', ...headers}})
  const valid = JSON.stringify({ action: 'test.echo', input: {value: '示例'} })
  const response = await post(valid)
  assert.deepEqual(await response.json(), {data: {value: '示例'}})
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await post(valid, {Origin: 'https://example.invalid'})).status, 403)
  assert.equal((await post(valid, {'Content-Type': 'text/plain'})).status, 415)
  assert.equal((await post(valid, {Authorization: 'Basic invalid'})).status, 401)
  assert.equal((await post('x'.repeat(101))).status, 413)
  assert.equal((await post('{')).status, 400)
  assert.equal((await post('{"action":"test.echo","input":[]}')).status, 400)
  assert.equal((await post('{"action":"test.echo","input":{},"token":"query"}')).status, 400)
  assert.equal((await fetch(endpoint.url + '/api/cloud?token=bad')).status, 404)
  assert.deepEqual(await (await fetch(endpoint.url + '/healthz')).json(), {ok: true})
  const client = createCloudClient(endpoint.url)
  await assert.rejects(client.call('test.error', {}), /^Error: CLOUD_FAILURE$/)
  await assert.rejects(client.call('test.deny', {}), /^Error: CHAT_FORBIDDEN$/)
  assert.ok(endpoint.stats().failures >= 8)
  await endpoint.close()
  await assert.rejects(client.call('test.echo', {}), /CLOUD_RESULT_UNKNOWN/)
})

test('cloud requires encrypted non-loopback access and refuses credential URLs', async () => {
  const {cloud} = transportFixture()
  await assert.rejects(listenCloud(cloud, {host: '0.0.0.0', port: 0}), /TLS_REQUIRED/)
  for (const url of ['http://server.invalid', 'https://foo:bar@example.invalid', 'https://example.invalid?token=x']) {
    assert.throws(() => createCloudClient(url), /CLOUD_INVALID_URL/)
  }
})

test('WS wake-ups are audience-scoped, authenticated and revoked, with no event body', {timeout: 10_000}, async t => {
  const {cloud, feed, sessions} = transportFixture()
  const endpoint = await listenCloud(cloud, {port: 0})
  t.after(() => endpoint.close())
  const socket = new WebSocket(endpoint.url.replace('http:', 'ws:') + '/api/events')
  t.after(() => socket.terminate())
  const data: string[] = []
  socket.on('message', message => data.push(message.toString()))
  await once(socket, 'open')
  socket.send(JSON.stringify({token: 'token-a'}))
  await until(() => data.length === 1)
  feed.publish(['b'])
  feed.publish(['a', 'a'])
  await until(() => data.length === 2)
  assert.deepEqual(data, ['{"type":"ready"}', '{"type":"changed"}'])
  sessions.delete('token-a')
  const closed = once(socket, 'close')
  feed.publish(['a'])
  assert.equal((await closed)[0], 1008)
  assert.equal(data.length, 2)
})

test('remote host subscribes again after transport restart, never after revocation', {timeout: 15_000}, async t => {
  const {cloud, feed, sessions} = transportFixture()
  let endpoint = await listenCloud(cloud, {port: 0})
  t.after(() => endpoint.close())
  const client = createCloudClient(endpoint.url, {reconnectMaxMs: 20})
  let changed = 0
  let expired = false
  const stop = client.watch('token-a', () => {changed++}, () => { expired = true })
  t.after(stop)
  await until(() => changed === 1)
  const port = Number(new URL(endpoint.url).port)
  await endpoint.close()
  endpoint = await listenCloud(cloud, {port})
  await until(() => changed === 2)
  feed.publish(['a'])
  await until(() => changed === 3)
  sessions.delete('token-a')
  feed.publish(['a'])
  await until(() => expired)
  assert.equal(changed, 3)
})

async function exercise(client: Pick<Cloud, 'call' | 'authenticate'>) {
  const username = 'test' + randomUUID().replaceAll('-', '').slice(0, 12)
  const identity = newIdentity()
  const publicKey = identityPublic(identity)
  const session = await client.call('auth.register', {
    username, password: 'Fixture!9-cloudA', deviceId: randomUUID(), publicKey,
  }) as Session & {token: string, deviceSecret: string}
  assert.equal(session.username, username)
  assert.equal((await client.authenticate(session.token)).accountId, session.accountId)
  const {token} = session
  await assert.rejects(client.call('chat.state', {}), /CLOUD_UNAUTHORIZED/)
  const room = await client.call('chat.create', {kind: 'project', title: '联调'}, token) as {id: string, revision: number}
  const request = {projectId: room.id, requestId: randomUUID(), confirmed: true, expectedFence: 0}
  await assert.rejects(client.call('control.acquire', request, token), /CONTROL_SIGNATURE_INVALID/)
  const proof = controlPayload('control.acquire', request, {...session, identityVersion: session.identityVersion!})!
  const take = {...request, signature: signControlPayload(identity, proof)}
  const lease = await client.call('control.acquire', take, token) as {fence: number, active: boolean}
  assert.equal(lease.active, true)
  assert.equal(lease.fence, 1)
  assert.deepEqual(await client.call('control.acquire', take, token), lease)
  const input = {conversationId: room.id, revision: room.revision}
  const own = {accountId: session.accountId, identityVersion: session.identityVersion!, publicKey}
  const envelopes = new Map<string,string>()
  const send = (clientId: string) => {
    if (!envelopes.has(clientId)) {
      envelopes.set(clientId, encryptMessage({
        ...input, clientId, id: clientId, senderId: own.accountId, senderName: username, seq: 0, createdAt: 1,
        authoredAt: 1, status: 'queued', mode: 'message', text: '内容' + clientId,
      }, identity, [own]))
    }
    return client.call('chat.send', {...input, clientId, ciphertext: envelopes.get(clientId)},
      token) as Promise<{id: string, seq: number}>
  }
  const [a,b] = await Promise.all([send('redelivery'), send('redelivery')])
  assert.equal(a.id, b.id)
  const writes = await Promise.all(Array.from({length: 6}, (_, i) => send(String(i))))
  assert.deepEqual(writes.map(row => row.seq).sort((a,b) => a-b), [2,3,4,5,6,7])
  await assert.rejects(client.call('chat.send', {...input, clientId: 'redelivery', ciphertext: 'different'}, token),
    /CHAT_MESSAGE_CONFLICT/)
  const page = await client.call('chat.messages', input, token) as ChatPage
  assert.equal(page.messages.length, 7)
  assert.equal(decryptMessage(page.messages[0], identity, own, own).text, '内容redelivery')
  return {token, room, accountId: session.accountId, session, identity, own}
}

test('unsigned test messages require explicit opt-in and cannot be enabled via user input', async () => {
  const {createCloud} = await import('../src/cloud/index.ts')
  const db = new SqliteStore()
  try {
    const service = createCloud(db)
    const {token} = await service.call('auth.register', {
      username: 'keyless', password: 'Fixture!9-cloudA', deviceId: 'local',
    }) as {token: string}
    const room = await service.call('chat.create', {kind: 'project', title: '测试'}, token) as {id: string, revision: number}
    const input = {conversationId: room.id, revision: room.revision,
      ciphertext: 'opaque', clientId: 'sample', allowTestMessages: true}
    for (const action of ['chat.send', 'chat.forward', 'chat.archiveHistory', 'chat.claimPartner']) {
      await assert.rejects(service.call(action, input, token), /CHAT_IDENTITY_REQUIRED/)
    }
    const acquire = {projectId: room.id, confirmed: true, expectedFence: 0, requestId: 'lease', allowTestMessages: true}
    for (const action of ['control.acquire', 'control.pause', 'control.grant', 'control.append', 'control.release']) {
      await assert.rejects(service.call(action, acquire, token), /CONTROL_SIGNATURE_INVALID/)
    }
    const fixture = createCloud(db, {allowTestMessages: true})
    assert.equal((await fixture.call('control.acquire', acquire, token) as {fence: number}).fence, 1)
    await assert.rejects(fixture.call('control.grant', acquire, token), /CONTROL_SIGNATURE_INVALID/)
    assert.equal((await fixture.call('chat.send', input, token) as {seq: number}).seq, 1)
  } finally { db.close() }
})

test('real cloud account, room, receipt and deduplication through HTTP and SQLite', async () => {
  const { createCloud } = await import('../src/cloud/index.ts')
  const db = new SqliteStore()
  const endpoint = await listenCloud(createCloud(db), {port: 0})
  try { await exercise(createCloudClient(endpoint.url)) }
  finally { await endpoint.close(); db.close() }
})

test('embedded cloud never lets a failing observer override a commit', async () => {
  const {createCloud} = await import('../src/cloud/index.ts')
  const db = new SqliteStore()
  try {
    const service = createCloud(db)
    service.subscribe(() => { throw new Error('observer') })
    const events: string[][] = []
    service.subscribe(ids => events.push(ids))
    const {token, accountId} = await exercise(service)
    assert.ok(events.length >= 7 && events.every(ids => ids.length === 1 && ids[0] === accountId))
    await service.call('auth.logout', {}, token)
    await assert.rejects(service.authenticate(token), /AUTH_SESSION_INVALID/)
  } finally { db.close() }
})

test('session, chat and control share the injected clock without binding authentication to a lease', async () => {
  const {createCloud} = await import('../src/cloud/index.ts')
  const db = new SqliteStore()
  let time = Date.UTC(2025, 1, 1)
  try {
    const service = createCloud(db, {auth: {now: () => time}, allowTestMessages: true})
    const {token} = await service.call('auth.register', {
      username: 'clock', password: 'Fixture!9-cloudA', deviceId: 'local',
    }) as {token: string}
    const room = await service.call('chat.create', {kind: 'project', title: '时钟'}, token) as {id: string, createdAt: number}
    assert.equal(room.createdAt, time)
    const lease = await service.call('control.acquire', {
      projectId: room.id, requestId: 'lease', confirmed: true, expectedFence: 0,
    }, token) as {expiresAt: number}
    assert.ok(lease.expiresAt > time)
    time = lease.expiresAt + 1
    assert.equal((await service.call('control.status', {projectId: room.id}, token) as {active: boolean}).active, false)
    assert.equal((await service.authenticate(token)).username, 'clock')
  } finally { db.close() }
})

// Require an explicitly disposable test DB. Never use the application's URL.
const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL accepts a burst of registrations and returning devices without duplicating accounts', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  const {createPostgresCloud} = await import('../src/cloud/index.ts')
  const {Client} = await import('pg')
  const sql = new Client({connectionString: database})
  const schema = 'signup_' + randomUUID().replaceAll('-', '')
  await sql.connect()
  let created = false
  try {
    await sql.query('CREATE SCHEMA ' + schema)
    created = true
    const cloud = await createPostgresCloud({connectionString: database, options: '-c search_path=' + schema},
      {workers: 4})
    try {
      const users = Array.from({length: 16}, (_, index) => ({
        username: 'newuser' + index, password: randomUUID(), deviceId: randomUUID(),
      }))
      const registered = await Promise.all(users.map(input =>
        cloud.call('auth.register', input) as Promise<Session & {token: string, deviceSecret: string}>))
      assert.equal(new Set(registered.map(s => s.accountId)).size, users.length)
      const logins = await Promise.all(users.map((input, index) =>
        cloud.call('auth.login', {...input, deviceSecret: registered[index].deviceSecret}) as Promise<Session>))
      for (const [index, session] of logins.entries()) {
        assert.equal(session.username, users[index].username)
        assert.equal(session.accountId, registered[index].accountId)
        assert.equal(session.trusted, true)
      }
      // Even unrelated groups can contend on the same small PostgreSQL indexes.
      const rooms = await Promise.all(registered.map(async (owner, index) => {
        const peer = registered[(index + 1) % registered.length]
        const request = await cloud.call('chat.request', {username: peer.username}, owner.token) as {id: string}
        await cloud.call('chat.respond', {requestId: request.id, accept: true}, peer.token)
        return cloud.call('chat.create', {
          kind: 'group', title: 'group' + index, memberIds: [peer.accountId],
        }, owner.token) as Promise<{id: string}>
      }))
      assert.equal(new Set(rooms.map(r => r.id)).size, registered.length)
      const same = {...users[0], username: 'samenewuser'}
      const pair = await Promise.allSettled([cloud.call('auth.register', same), cloud.call('auth.register', same)])
      assert.equal(pair.filter(r => r.status === 'fulfilled').length, 1)
      assert.match(pair.find(r => r.status === 'rejected')?.reason?.message ?? '', /AUTH_USERNAME_TAKEN/)
    } finally { await cloud.close() }
  } finally {
    try { if (created) await sql.query('DROP SCHEMA ' + schema + ' CASCADE') } finally { await sql.end() }
  }
})

test('PostgreSQL durable conversations under concurrent writers and restart', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  const {createPostgresCloud} = await import('../src/cloud/index.ts')
  const cloud = await createPostgresCloud(database!, {workers: 3})
  const state = await exercise(cloud).then(async current => {
    const second = await cloud.call('auth.login', {
      username: current.session.username, password: 'Fixture!9-cloudA', deviceId: randomUUID(),
    }) as Session & {token: string, challenge: string}
    assert.equal(second.trusted, false)
    await assert.rejects(cloud.call('files.status', {}, second.token), /AUTH_DEVICE_FORBIDDEN/)
    await cloud.call('auth.trustDevice', {deviceId: second.deviceId, challenge: second.challenge}, current.token)
    assert.equal((await cloud.authenticate(second.token)).trusted, true)
    await cloud.call('auth.revokeDevice', {deviceId: second.deviceId}, current.token)
    await assert.rejects(cloud.authenticate(second.token), /AUTH_DEVICE_REVOKED/)
    return {...current, second}
  }).finally(() => cloud.close())
  const {token, room, accountId, second, identity, own} = state
  const reopened = await createPostgresCloud(database!)
  try {
    assert.equal((await reopened.authenticate(token)).accountId, accountId)
    await assert.rejects(reopened.authenticate(second.token), /AUTH_DEVICE_REVOKED/)
    const lease = await reopened.call('control.status', {projectId: room.id}, token) as {fence: number, deviceId: string}
    assert.equal(lease.fence, 1)
    assert.equal(lease.deviceId, state.session.deviceId)
    const page = await reopened.call('chat.messages', {conversationId: room.id}, token) as ChatPage
    assert.equal(page.messages.length, 7)
    assert.equal(decryptMessage(page.messages[0], identity, own, own).text, '内容redelivery')
    await reopened.call('auth.changePassword', {password: 'Fixture!9-cloudA', newPassword: 'Fixture!9-cloudB'}, token)
    await assert.rejects(reopened.authenticate(token), /AUTH_SESSION_INVALID/)
  } finally { await reopened.close() }
  const afterReset = await createPostgresCloud(database!)
  try {
    await assert.rejects(afterReset.authenticate(token), /AUTH_SESSION_INVALID/)
    const login = await afterReset.call('auth.login', {
      username: state.session.username, password: 'Fixture!9-cloudB', deviceId: state.session.deviceId,
      deviceSecret: state.session.deviceSecret,
    }) as Session
    assert.equal(login.accountId, accountId)
    assert.equal(login.trusted, true)
  } finally { await afterReset.close() }
})

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, createCloudClient, listenCloud } from '../src/cloud/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ready = '{"type":"ready"}'
const changed = '{"type":"changed"}'

async function fixture(t: TestContext, afterCheck?: (token: string) => Promise<void> | undefined) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const checks = new Map<string, number>()
  const service = await listenCloud({
    ...cloud,
    authenticate(token) {
      checks.set(token, (checks.get(token) ?? 0) + 1)
      const checked = cloud.authenticate(token)
      if (!afterCheck) return checked
      return checked.then(async session => {
        await afterCheck(token)
        return session
      })
    },
  }, { port: 0 })
  t.after(async () => { await service.close(); db.close() })
  const http = createCloudClient(service.url)
  function device(call = cloud.call) {
    const client = new SyncClient({
      call, deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
    })
    t.after(() => client.expire())
    return client
  }
  async function watch(client: SyncClient) {
    const { token } = client.session
    const socket = new WebSocket(service.url.replace('http:', 'ws:') + '/api/events')
    t.after(() => socket.terminate())
    const frames: string[] = []
    socket.on('message', data => frames.push(data.toString()))
    await once(socket, 'open', { signal: t.signal })
    const handshake = once(socket, 'message', { signal: t.signal })
    socket.send(JSON.stringify({ token }))
    await handshake
    assert.deepEqual(frames, [ready])
    async function expectChanges(count: number, rechecks = count) {
      // The pong follows all earlier frames on this connection, including
      // any duplicates already dispatched by this turn's queue.
      await nextTurn()
      const pong = once(socket, 'pong', { signal: t.signal })
      socket.ping()
      await pong
      assert.equal(frames.length - 1, count)
      assert.deepEqual(frames, [ready, ...Array(count).fill(changed)])
      assert.equal(checks.get(token), 1 + rechecks)
    }
    const closed = new Promise<number>(resolve => socket.once('close', resolve))
    return { socket, frames, closed, expectChanges, checks: () => checks.get(token) }
  }
  return { service, device, http, watch }
}

test('one WS wake per device covers a full burst, including HTTP catch-up across pages', { timeout: 30_000 }, async t => {
  const { device, http, watch } = await fixture(t)
  const writer = device(), reader = device(http.call), pending = device(http.call), other = device()
  const password = randomUUID()
  const account = await writer.register('writer', password)
  await other.register('other', randomUUID())
  const login = await reader.login(account.username, password)
  await writer.trustDevice(login.deviceId, login.challenge!)
  assert.equal(await reader.tryDeviceUnlock(), true)
  assert.equal((await pending.login(account.username, password)).trusted, false)
  const room = await writer.call<{ id: string }>('chat.create', { kind: 'project', title: '校稿' })
  const separate = await other.call<{ id: string }>('chat.create', { kind: 'project', title: '独立项目' })
  const [old, current, locked, unrelated] = await Promise.all([writer, reader, pending, other].map(watch))

  // The writer is embedded so sequential commits share a turn. The
  // receiving device fetches, verifies and decrypts over the loopback API.
  const texts = Array.from({ length: 101 }, (_, i) => '第' + (i + 1) + '段')
  const firstWake = once(current.socket, 'message', { signal: t.signal })
  for (const text of texts) await writer.send(room.id, text)
  assert.equal((await firstWake)[0].toString(), changed)
  assert.deepEqual((await reader.sync(room.id)).map(m => m.text), texts)
  assert.equal(reader.cursor(room.id), texts.length)
  await Promise.all([
    old.expectChanges(1), current.expectChanges(1), locked.expectChanges(0, 1), unrelated.expectChanges(0),
  ])

  await other.send(separate.id, '独立消息')
  await Promise.all([
    old.expectChanges(1), current.expectChanges(1), locked.expectChanges(0, 1), unrelated.expectChanges(1),
  ])

  await writer.send(room.id, '末段')
  await other.send(separate.id, '另一账号同时更新')
  await writer.logout()
  assert.equal(await old.closed, 1008)
  assert.deepEqual(old.frames, [ready, changed])
  await Promise.all([current.expectChanges(2), locked.expectChanges(0, 2), unrelated.expectChanges(2)])
  assert.deepEqual((await reader.sync(room.id)).map(m => m.text), [...texts, '末段'])
  assert.equal(reader.cursor(room.id), texts.length + 1)
})

test('WS rechecks spanning logout and unlock use the new status of each device', { timeout: 15_000 }, async t => {
  const captured = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const delayed = new Set<string>()
  const { device, http, watch } = await fixture(t, token => {
    if (!delayed.delete(token)) return
    if (!delayed.size) captured.resolve()
    return resume.promise
  })
  const old = device(), current = device(http.call)
  const password = randomUUID()
  const account = await old.register('original', password)
  const login = await current.login(account.username, password)
  assert.equal(login.trusted, false)
  const room = await old.call<{ id: string }>('chat.create', { kind: 'project', title: '交接' })
  const [previous, active] = await Promise.all([watch(old), watch(current)])
  // Hold both real authentication results after SQLite read them. Both
  // answers will be obsolete when the delayed calls return.
  delayed.add(account.token)
  delayed.add(login.token)
  await old.send(room.id, '初稿')
  await captured.promise
  await Promise.all([previous.expectChanges(0, 1), active.expectChanges(0, 1)])
  const outcome = Promise.race([
    previous.closed,
    once(previous.socket, 'message', { signal: t.signal }).then(([frame]) => frame.toString()),
  ])
  await old.send(room.id, '终稿')
  await old.logout()
  assert.equal((await current.unlockHistory(account.recoveryKey!)).trusted, true)
  resume.resolve()
  assert.equal(await outcome, 1008)
  assert.deepEqual(previous.frames, [ready])
  await active.expectChanges(1, 2)
  assert.deepEqual((await current.sync(room.id)).map(m => m.text), ['初稿', '终稿'])
})

test('closing the listener cancels queued WS checks before dispatch', { timeout: 15_000 }, async t => {
  const { device, watch, service } = await fixture(t)
  const writer = device()
  await writer.register('closing', randomUUID())
  const peer = await watch(writer)
  await writer.call('chat.create', { kind: 'project', title: '关闭前写入' })
  await Promise.all([service.close(), peer.closed])
  await nextTurn()
  assert.equal(peer.checks(), 1)
  assert.deepEqual(peer.frames, [ready])
})

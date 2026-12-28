import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createCloud, createPostgresCloud, listenCloud } from '../src/cloud/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ready = '{"type":"ready"}', changed = '{"type":"changed"}'
const limits = { timeout: 20_000 }

async function until(predicate: () => boolean) {
  const end = Date.now() + 5000
  while (!predicate() && Date.now() < end) await delay(5)
  assert.ok(predicate(), 'timed out waiting for the next authentication or frame')
}

async function fixture(t: TestContext, database?: string, heartbeatMs = 30_000) {
  const store = new SqliteStore()
  const pg = database && await createPostgresCloud(database, { workers: 2, allowTestMessages: true })
  const cloud = pg || createCloud(store, { allowTestMessages: true })
  const held = new Map<string, Array<() => void>>()
  const checks = new Map<string, number>()
  const endpoint = await listenCloud({
    ...cloud,
    async authenticate(token) {
      checks.set(token, (checks.get(token) ?? 0) + 1)
      const session = await cloud.authenticate(token)
      const pending = held.get(token)
      if (pending) await new Promise<void>(resolve => pending.push(resolve))
      return session
    },
  }, { port: 0, heartbeatMs })
  t.after(async () => {
    const stopped = endpoint.close()
    for (const group of held.values()) for (const release of group) release()
    await stopped
    if (pg) await pg.close()
    store.close()
  })
  async function user() {
    const { token } = await cloud.call('auth.register', {
      username: 'live' + randomUUID(), password: randomUUID(), deviceId: randomUUID(),
    }) as { token: string }
    const room = await cloud.call('chat.create', { kind: 'project', title: '稿件' }, token) as { id: string, revision: number }
    async function watch() {
      const socket = new WebSocket(endpoint.url.replace('http:', 'ws:') + '/api/events')
      const frames: string[] = []
      socket.on('message', frame => frames.push(frame.toString()))
      const closed = new Promise<number>(resolve => socket.once('close', resolve))
      await once(socket, 'open', { signal: t.signal })
      socket.send(JSON.stringify({ token }))
      await once(socket, 'message', { signal: t.signal })
      assert.deepEqual(frames, [ready])
      async function flush() {
        await turn()
        const pong = once(socket, 'pong', { signal: t.signal })
        socket.ping()
        await pong
      }
      return { frames, closed, flush }
    }
    const gates: Array<() => void> = []
    return {
      watch, gates, checks: () => checks.get(token) ?? 0,
      hold() { held.set(token, gates) },
      release() { held.delete(token); for (const release of gates) release() },
      send: () => cloud.call('chat.send', {
        conversationId: room.id, revision: room.revision, ciphertext: 'fixture', clientId: randomUUID(),
      }, token),
      create: () => cloud.call('chat.create', { kind: 'project', title: '另一项目' }, token),
      logout: () => cloud.call('auth.logout', {}, token),
    }
  }
  return { user, endpoint }
}

async function exercise(t: TestContext, database?: string) {
  const f = await fixture(t, database)
  const a = await f.user()
  const peer = await a.watch()
  a.hold()
  for (let i = 0; i < 3; i++) {
    await a.send()
    await until(() => a.gates.length === i + 1)
    await a.send()
    a.gates[i]()
    await peer.flush()
    assert.deepEqual(peer.frames, [ready, ...Array(i + 1).fill(changed)])
    assert.equal(a.checks(), i + 2)
  }
  // A later append must not erase an earlier untyped event's need to recheck.
  await a.send()
  await until(() => a.gates.length === 4)
  await a.create()
  await a.send()
  a.gates[3]()
  await until(() => a.gates.length === 5)
  await peer.flush()
  assert.equal(peer.frames.length, 4)
  await a.logout()
  a.release()
  assert.equal(await peer.closed, 1008)
  assert.deepEqual(peer.frames, [ready, changed, changed, changed])
}

test('continuous sends wake a checked socket while untyped events still invalidate an in-flight read',
  limits, t => exercise(t))

const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL conveys message-only wakes across the worker and preserves logout during recheck', {
  ...limits, skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, t => exercise(t, database))

test('a message arriving during a heartbeat still starts its own authentication', limits, async t => {
  const f = await fixture(t, undefined, 500)
  const a = await f.user(), peer = await a.watch()
  a.hold()
  await until(() => a.gates.length === 1)
  await a.send()
  a.gates[0]()
  await until(() => a.gates.length === 2)
  await peer.flush()
  assert.deepEqual(peer.frames, [ready])
  a.release()
  await until(() => peer.frames.length === 2)
  assert.deepEqual(peer.frames, [ready, changed])
})

test('one slow account leaves two slots for another and the listener never exceeds eight rechecks', limits, async t => {
  const f = await fixture(t)
  const a = await f.user(), b = await f.user()
  const first = await Promise.all(Array.from({ length: 8 }, a.watch))
  const other = await Promise.all(Array.from({ length: 3 }, b.watch))
  a.hold()
  b.hold()
  await a.send()
  await turn()
  assert.equal(a.gates.length, 6)
  await b.send()
  await turn()
  assert.equal(a.gates.length + b.gates.length, 8)
  b.release()
  await until(() => other.every(peer => peer.frames.length === 2))
  assert.equal(a.gates.length, 6)
  assert.ok(first.every(peer => peer.frames.length === 1))
  a.release()
  await until(() => first.every(peer => peer.frames.length === 2))
  for (const peer of [...first, ...other]) assert.deepEqual(peer.frames, [ready, changed])
})

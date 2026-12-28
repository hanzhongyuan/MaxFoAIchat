import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import type { Session } from '../src/cloud/auth/index.ts'
import { createCloudClient } from '../src/cloud/server/client.ts'
import { listenCloud } from '../src/cloud/server/http.ts'
import { ChangeFeed } from '../src/cloud/server/protocol.ts'

const limits = { timeout: 15_000 }
const ready = '{"type":"ready"}'

async function until(check: () => boolean) {
  const deadline = performance.now() + 8_000
  while (!check() && performance.now() < deadline) await delay(10)
  assert.ok(check(), 'expected the notification connection to recover')
}

// Simulate one-way loss without closing the underlying TCP socket. The server
// can omit ready or stop heartbeats independently of the WebSocket handshake.
async function fixture(t: TestContext, omitFirstReady = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/api/events' })
  const observed = { connections: 0, changes: 0, expired: 0, ping: true }
  server.on('connection', socket => {
    socket.on('error', () => socket.terminate())
    socket.once('message', frame => {
      assert.deepEqual(JSON.parse(frame.toString()), { token: 'reader' })
      observed.connections++
      if (!omitFirstReady || observed.connections > 1) socket.send(ready)
    })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const ping = setInterval(() => {
    if (!observed.ping) return
    for (const peer of server.clients) if (peer.readyState === WebSocket.OPEN) peer.ping()
  }, 40)
  const client = createCloudClient('http://127.0.0.1:' + address.port, {
    reconnectMaxMs: 80, watchReadyTimeoutMs: 1_000, watchIdleTimeoutMs: 800,
  })
  const stop = client.watch('reader', () => { observed.changes++ }, () => { observed.expired++ })
  t.after(async () => {
    stop()
    clearInterval(ping)
    for (const peer of server.clients) peer.terminate()
    const closed = once(server, 'close')
    server.close()
    await closed
  })
  return { observed, server, stop }
}

test('WS pings before ready cannot hide a lost authentication response', limits, async t => {
  const { observed, server } = await fixture(t, true)
  await until(() => observed.changes === 1)
  assert.equal(observed.connections, 2)
  for (const peer of server.clients) peer.send('{"type":"changed"}')
  await until(() => observed.changes === 2)
  assert.equal(observed.expired, 0)
})

test('WS heartbeats maintain a quiet subscription and silent loss triggers catch-up', limits, async t => {
  const { observed, server, stop } = await fixture(t)
  await until(() => observed.changes === 1)
  await delay(1_200)
  assert.equal(observed.connections, 1)
  assert.equal(observed.changes, 1)
  observed.ping = false
  await until(() => observed.changes === 2)
  assert.equal(observed.connections, 2)
  assert.equal(observed.expired, 0)
  stop()
  stop()
  await until(() => server.clients.size === 0)
  await delay(200)
  assert.equal(observed.connections, 2)
})

test('stopping a subscription cancels its pending reconnect', limits, async t => {
  const { observed, server, stop } = await fixture(t)
  await until(() => observed.changes === 1)
  for (const peer of server.clients) peer.terminate()
  await until(() => server.clients.size === 0)
  stop()
  await delay(200)
  assert.equal(observed.connections, 1)
  assert.equal(observed.expired, 0)
})

test('WS retries a slow session lookup, ignores its late result and stops on confirmed revocation', limits, async t => {
  const feed = new ChangeFeed()
  const release = Promise.withResolvers<void>()
  let checks = 0, changes = 0, expired = 0, revoked = false
  const server = await listenCloud({
    async call() {},
    async authenticate() {
      if (++checks === 1) await release.promise
      if (revoked) throw new Error('AUTH_SESSION_INVALID')
      return { accountId: 'reader', deviceId: 'one', trusted: true } as Session
    },
    subscribe: feed.subscribe,
  }, { port: 0, watchAuthTimeoutMs: 300 })
  const client = createCloudClient(server.url, { reconnectMaxMs: 60 })
  const stop = client.watch('reader', () => { changes++ }, () => { expired++ })
  t.after(async () => { stop(); release.resolve(); await server.close() })
  await until(() => changes === 1 || expired > 0)
  assert.equal(expired, 0)
  assert.equal(checks, 2)
  release.resolve()
  feed.publish(['reader'])
  await until(() => changes === 2)
  assert.equal(checks, 3)
  assert.equal(server.stats().connections, 1)
  revoked = true
  feed.publish(['reader'])
  await until(() => expired === 1)
  await delay(200)
  assert.equal(checks, 4)
  assert.equal(changes, 2)
  assert.equal(server.stats().connections, 0)
})

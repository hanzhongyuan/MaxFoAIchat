import {strict as assert} from 'node:assert'
import {once} from 'node:events'
import {createServer, type ServerResponse} from 'node:http'
import {test, type TestContext} from 'node:test'
import {createCloudClient} from '../src/cloud/server/client.ts'

async function fixture(t: TestContext, respond: (res: ServerResponse, call: number) => void) {
  const calls: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    calls.push(body)
    respond(res, calls.length)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {calls, url: 'http://127.0.0.1:' + address.port}
}

test('retries interrupted reads using the original cursor, including a truncated JSON response', async t => {
  const {calls, url} = await fixture(t, (res, n) => {
    if (n === 1) return res.destroy()
    if (n === 2) return res.end('{"data":')
    res.end('{"data":{"next":12}}')
  })
  const client = createCloudClient(url, {readRetryBaseMs: 1})
  const input = {after: 11}
  const response = client.call('chat.messages', input)
  input.after = 999
  assert.deepEqual(await response, {next: 12})
  assert.equal(calls.length, 3)
  assert.ok(calls.every(payload => JSON.parse(payload).input.after === 11))
})

test('受阻的好友查询按原账号重试，发送申请不自动重试', async t => {
  const {calls, url} = await fixture(t, (res, n) => {
    if (n === 2) return res.end('{"data":{"status":"notFound"}}')
    res.destroy()
  })
  const client = createCloudClient(url, {readRetryBaseMs: 1})
  const input = {username: '小明'}
  assert.deepEqual(await client.call('chat.searchFriend', input), {status: 'notFound'})
  await assert.rejects(client.call('chat.request', input), /CLOUD_RESULT_UNKNOWN/)
  assert.deepEqual(calls.map(body => JSON.parse(body)), [
    {action: 'chat.searchFriend', input}, {action: 'chat.searchFriend', input}, {action: 'chat.request', input},
  ])
})

test('never replays a command, attachment write or sign-in with a missing receipt', async t => {
  const {calls, url} = await fixture(t, res => res.destroy())
  const client = createCloudClient(url, {readRetryBaseMs: 1})
  for (const action of ['auth.register', 'auth.login', 'chat.send', 'chat.create',
    'chat.received', 'files.put', 'files.complete', 'control.acquire', 'new.command']) {
    const before = calls.length
    await assert.rejects(client.call(action, {}), /CLOUD_RESULT_UNKNOWN/)
    assert.equal(calls.length, before + 1)
  }
})

test('retries service busy for reads, obeys Retry-After and stops on auth or non-transient errors', async t => {
  const {calls, url} = await fixture(t, (res, n) => {
    if (n === 1) return res.writeHead(503).end('{"error":"CLOUD_BUSY"}')
    if (n === 2) return res.end('{"data":"ok"}')
    if (n === 3) return res.writeHead(503, {'Retry-After': '120'}).end('{"error":"CLOUD_UNAVAILABLE"}')
    if (n === 4) return res.writeHead(403).end('{"error":"AUTH_DEVICE_REVOKED"}')
    if (n === 5) return res.writeHead(429).end('{"error":"AUTH_RATE_LIMITED"}')
    if (n === 6) return res.writeHead(307, {Location:'/other'}).end()
    res.writeHead(503).end('{"error":"CLOUD_BUSY"}')
  })
  const client = createCloudClient(url, {readRetryBaseMs: 1})
  assert.equal(await client.call('chat.receipt', {}), 'ok')
  await assert.rejects(client.call('chat.state', {}), /CLOUD_UNAVAILABLE/)
  await assert.rejects(client.call('auth.me', {}), /AUTH_DEVICE_REVOKED/)
  await assert.rejects(client.call('auth.devices', {}), /AUTH_RATE_LIMITED/)
  await assert.rejects(client.call('auth.keys', {}), /CLOUD_RESULT_UNKNOWN/)
  await assert.rejects(client.call('chat.create', {}), /CLOUD_BUSY/)
  assert.equal(calls.length, 7)
  const single = createCloudClient(url, {readRetries: 0})
  await assert.rejects(single.call('chat.room', {}), /CLOUD_BUSY/)
  assert.equal(calls.length, 8)
})

test('read failures stop within the shared time and attempt budgets', async t => {
  const {calls, url} = await fixture(t, () => {})
  const client = createCloudClient(url, {timeoutMs: 1800, readRetryBaseMs: 2})
  const start = performance.now()
  await assert.rejects(client.call('files.status', {}), /CLOUD_RESULT_UNKNOWN/)
  assert.ok(performance.now() - start < 3100)
  assert.ok(calls.length >= 1 && calls.length <= 3)
  for (const options of [{timeoutMs: 0}, {readRetries: -1}, {readRetries: 6}, {readRetryBaseMs: NaN}]) {
    assert.throws(() => createCloudClient(url, options), /CLOUD_INVALID_CONFIG/)
  }
})

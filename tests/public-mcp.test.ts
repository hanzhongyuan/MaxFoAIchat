import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { searchMcp } from '../src/host/featured/public-mcp.ts'
import { UserError } from '../src/host/http.ts'

const sample = {
  name: 'io.github.example/filesystem', version: '1.2.3', description: 'Read files',
  repository: { url: 'https://github.com/example/filesystem' },
  packages: [{ transport: { type: 'stdio' }, runtimeArguments: [{ value: 'omitted' }] }],
}
const meta = (status: string, isLatest = true) => ({ 'io.modelcontextprotocol.registry/official': { status, isLatest } })
const empty = () => Response.json({ servers: [], metadata: { count: 0 } })

test('registry sends only a trimmed keyword to one fixed endpoint and projects latest active metadata', async () => {
  let requests = 0
  const result = await searchMcp('  Excel 表格  ', undefined, async (input, init) => {
    requests++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname, 'https://registry.modelcontextprotocol.io/v0.1/servers')
    assert.deepEqual([...url.searchParams], [['search', 'Excel 表格'], ['limit', '10'], ['version', 'latest']])
    assert.equal(init?.method, 'GET')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.cache, 'no-store')
    assert.equal(init?.referrerPolicy, 'no-referrer')
    assert.deepEqual([...new Headers(init?.headers)], [['accept', 'application/json']])
    assert.equal(init?.body, undefined)
    assert.ok(init?.signal instanceof AbortSignal)
    return Response.json({ servers: [
      { server: sample, _meta: meta('active') },
      { server: { ...sample, name: 'io.github.example/old' }, _meta: meta('active', false) },
      { server: { ...sample, name: 'io.github.example/gone' }, _meta: meta('deleted') },
      { server: { ...sample, name: 'io.github.example/sk-abcdefghijklm' } },
      { server: sample },
    ], metadata: { nextCursor: 'not returned to the browser', count: 5 } })
  })
  assert.equal(requests, 1)
  assert.deepEqual(result, { items: [{
    name: sample.name, version: sample.version, description: sample.description, source: sample.repository.url,
    kind: 'stdio 软件包 · 当前无法直接接入',
  }], more: true })
})

test('invalid or credential-like input never triggers a fetch', async () => {
  let requests = 0
  for (const query of ['', ' '.repeat(5), 'x'.repeat(81), 'https://example.invalid', 'x&limit=500',
    'wrong\nline', '<script>', 'Bearer test-value', 'sk-abcdefghijklm']) {
    await assert.rejects(searchMcp(query, undefined, async () => { requests++; return empty() }), UserError)
  }
  assert.equal(requests, 0)
})

test('registry excludes remote URLs, icons, executable configuration and invalid repository addresses', async () => {
  const unsafe = ['http://github.com/a/b', 'https://github.com.example.invalid/a/b', 'https://github.com/a/b?token=x',
    'https://user:private@github.com/a/b', 'https://github.com/a/../b', 'javascript:alert(1)', 'https://127.0.0.1/a/b']
  const servers = unsafe.map((url, i) => ({ server: {
    name: 'example.org/server-' + i, version: 'latest', description: '<img src="private">',
    icons: [{ src: 'https://private.invalid/icon' }], repository: { url },
    remotes: [{ type: 'streamable-http', url: 'https://private.invalid', headers: [{ value: 'private' }] }],
  } }))
  const result = await searchMcp('PDF', undefined, async () => Response.json({
    servers: [null, ...servers, { server: { ...sample, packages: [{ transport: { type: 'streamable-http' } }] } }],
  }))
  assert.equal(result.more, false)
  assert.equal(result.items.length, unsafe.length + 1)
  for (const item of result.items.slice(0, -1)) {
    assert.equal(item.source, undefined)
    assert.equal(item.description, '')
    assert.match(item.kind, /远程服务/)
  }
  assert.match(result.items.at(-1)!.kind, /HTTP 软件包/)
  assert.doesNotMatch(JSON.stringify(result), /private|runtimeArguments|javascript:/)
  const large = Array.from({ length: 12 }, (_, i) => ({ server: { ...sample, name: sample.name + i } }))
  const clipped = await searchMcp('PDF', undefined, async () => Response.json({ servers: large }))
  assert.equal(clipped.items.length, 10)
  assert.equal(clipped.more, true)
})

test('malformed, oversized, redirected and rate limited responses stop without retry or leaking data', async () => {
  for (const response of [
    Response.redirect('https://example.invalid/'),
    Response.json({ private: 'secret' }),
    Response.json({ servers: [] }, { headers: { 'Content-Length': '5000000' } }),
    Response.json({ servers: [], private: 'x'.repeat(300_000) }),
    new Response('private', { headers: { 'Content-Type': 'application/json' } }),
    new Response('private', { status: 429 }),
  ]) {
    let requests = 0
    await assert.rejects(searchMcp('Excel', undefined, async () => { requests++; return response }),
      error => error instanceof UserError && !/private|secret|example\.invalid/.test(error.message))
    assert.equal(requests, 1)
  }
})

test('a transient failure retries once, an explicit cancellation never retries', async () => {
  let requests = 0
  const data = await searchMcp('filesystem', undefined, async () =>
    ++requests === 1 ? new Response('temporary', { status: 503 }) : empty())
  assert.equal(requests, 2)
  assert.deepEqual(data, { items: [], more: false })
  const controller = new AbortController()
  const dispatch = async () => {
    requests++
    controller.abort(new Error('private'))
    return empty()
  }
  await assert.rejects(searchMcp('PDF', controller.signal, dispatch), /取消/)
  await assert.rejects(searchMcp('PDF', controller.signal, dispatch), /取消/)
  assert.equal(requests, 3)
})

test('slow responses receive a deadline per attempt and the second failure is final', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 5000)
    return timeout(10)
  })
  let requests = 0
  await assert.rejects(searchMcp('PDF', undefined, async (_input, init) => {
    requests++
    await delay(1000, undefined, { signal: init?.signal ?? undefined })
    return empty()
  }), /暂时无法连接/)
  assert.equal(requests, 2)
})

test('ending a session releases the search even if its transport ignores abort', { timeout: 1000 }, async () => {
  const session = new AbortController()
  const pending = searchMcp('Excel', session.signal, () => new Promise<Response>(() => {}))
  session.abort(new Error('private reason'))
  await assert.rejects(pending, error => error instanceof UserError && error.message === '已取消 MCP 目录查询。')
})

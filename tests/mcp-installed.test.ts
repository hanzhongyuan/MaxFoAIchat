import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { McpBridge } from '../src/harness/mcp/index.ts'
import { ToolManager, type ToolContext } from '../src/harness/tools/index.ts'
import { InstalledMcp } from '../src/host/mcp-market/installed.ts'
import { providers } from '../src/host/mcp-market/providers.ts'
import { remoteEndpoint, remotes, remoteTools } from '../src/host/mcp-market/remotes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx = { actorId: 'writer', taskId: 'draft', runId: 'first', main: true }
const calendar = 'date-utils'
const weather = 'open-meteo'
const yes = () => true
const dateArgs = { date: '2024-02-28', days: 1 }

function fixture(t: TestContext, fetchImpl: typeof fetch = async () => { throw new Error('unexpected network') }) {
  const store = new SqliteStore()
  const all: InstalledMcp[] = []
  const open = (partition = 'account-a/device-1') => {
    const registry = new InstalledMcp(store, partition, fetchImpl)
    all.push(registry)
    return registry
  }
  const create = () => new ToolManager(store, { authorize: yes, maxRetries: 0, exactNameLookup: true })
  const manager = create()
  const registry = open()
  t.after(() => { for (const item of all) item.close(); store.close() })
  return { registry, store, manager, open, create }
}

function ref(manager: ToolManager, service: string, name: string, context: ToolContext = ctx) {
  const matches = manager.search(context, '', { service: 'maxfo-addon-' + service, name })
  assert.equal(matches.length, 1)
  assert.equal(matches[0].availability, 'ready')
  assert.equal(matches[0].effect, 'read')
  return matches[0].ref
}

test('精选服务完成真实 MCP 握手，按账号、设备、智能体隔离，重开仍可执行只读工具', async t => {
  let network = 0
  const { registry, manager, open, store } = fixture(t, async () => { network++; throw new Error() })
  for (const offer of providers) {
    const result = await registry.install(offer.id, ctx.actorId, yes)
    assert.deepEqual(result.offer, offer)
    assert.ok(result.enabled && result.verifiedAt >= result.installedAt)
    result.offer.tools.splice(0)
    assert.deepEqual(registry.list().find(row => row.offer.id === offer.id)?.offer, offer)
  }
  assert.ok(store.list('harness.mcp.directory.v1').length >= providers.length)
  assert.equal(network, 0)
  assert.deepEqual(open('account-b/device-1').list(), [])
  assert.deepEqual(open('account-a/device-2').list(), [])
  const list = registry.list()
  registry.close()
  const next = open()
  assert.deepEqual(next.list(), list)
  next.bind(manager, { ...ctx, actorId: 'other' }, yes)
  assert.deepEqual(manager.search(ctx, ''), [])
  next.bind(manager, ctx, yes)
  const add = ref(manager, calendar, 'date_add')
  const result = await manager.execute({ ...ctx, runId: 'second' }, { id: 'valid', ref: add, args: dateArgs })
  assert.equal(result.status, 'succeeded')
  assert.match(JSON.stringify(result.output), /2024-02-29/)
  assert.equal(network, 0)
  for (const [index, args] of [{ ...dateArgs, other: 'not allowed' }, { ...dateArgs, days: 'one' }].entries()) {
    const blocked = await manager.execute(ctx, { id: 'invalid-' + index, ref: add, args })
    assert.equal(blocked.reason, 'INVALID_ARGUMENTS')
  }
  for (const [index, patch] of [{ actorId: 'other' }, { taskId: 'other' }, { main: false }].entries()) {
    const wrong = await manager.execute({ ...ctx, ...patch }, { id: 'wrong-' + index, ref: add, args: dateArgs })
    assert.notEqual(wrong.status, 'succeeded')
  }
})

test('运行中安装、重复绑定、刷新、启停和移除即时生效，旧释放函数不能撤销新绑定', async t => {
  const { registry, manager } = fixture(t)
  const old = registry.bind(manager, ctx, yes)
  assert.deepEqual(manager.search(ctx, ''), [])
  const install = () => registry.install(calendar, ctx.actorId, yes)
  const [a, b] = await Promise.all([install(), install()])
  assert.deepEqual(a, b)
  assert.equal(registry.list().length, 1)
  const add = ref(manager, calendar, 'date_add')
  const release = registry.bind(manager, ctx, yes)
  old()
  assert.equal(ref(manager, calendar, 'date_add'), add)
  await registry.install(calendar, 'other', yes)
  assert.equal(registry.list().length, 2)
  const refreshed = await registry.refresh(calendar, ctx.actorId, yes)
  assert.equal(refreshed.installedAt, a.installedAt)
  assert.ok(refreshed.verifiedAt >= a.verifiedAt)
  await registry.change(calendar, ctx.actorId, 'disable', yes)
  assert.deepEqual(manager.search(ctx, ''), [])
  assert.notEqual((await manager.execute(ctx, { id: 'off', ref: add, args: dateArgs })).status, 'succeeded')
  await assert.rejects(install(), /停用/)
  assert.equal((await registry.refresh(calendar, ctx.actorId, yes)).enabled, false)
  await registry.change(calendar, ctx.actorId, 'enable', yes)
  assert.equal((await manager.execute(ctx, { id: 'on', ref: ref(manager, calendar, 'date_add'), args: dateArgs })).status, 'succeeded')
  await registry.change(calendar, ctx.actorId, 'remove', yes)
  assert.deepEqual(registry.list().map(row => row.actorId), ['other'])
  assert.deepEqual(manager.search(ctx, ''), [])
  await install()
  assert.notEqual(ref(manager, calendar, 'date_add'), add)
  release()
  release()
  assert.deepEqual(manager.search(ctx, ''), [])
})

test('不完整清单、取消与授权变化均不允许安装，响应迟到不能恢复已移除的授权', async t => {
  const { registry, open, manager } = fixture(t)
  await assert.rejects(registry.install('registry/other', ctx.actorId, yes), /精选/)
  await assert.rejects(registry.install(calendar, ctx.actorId, () => false))
  await assert.rejects(registry.install(calendar, '', yes))
  await assert.rejects(registry.refresh(calendar, ctx.actorId, yes))
  const original = McpBridge.prototype.refresh
  const broken = t.mock.method(McpBridge.prototype, 'refresh', async function (this: McpBridge, ctx: ToolContext, id: string) {
    return (await original.call(this, ctx, id)).slice(1)
  })
  await assert.rejects(registry.install(calendar, ctx.actorId, yes), /完整/)
  broken.mock.restore()
  const controller = new AbortController()
  const pending = registry.install(calendar, ctx.actorId, yes, controller.signal)
  controller.abort()
  await assert.rejects(pending)
  let active = true
  const revoked = registry.install(calendar, ctx.actorId, () => active)
  active = false
  await assert.rejects(revoked)
  assert.deepEqual(registry.list(), [])
  const installed = await registry.install(calendar, ctx.actorId, yes)
  await assert.rejects(registry.change(calendar, ctx.actorId, 'remove', () => false))
  assert.deepEqual(registry.list(), [installed])
  registry.bind(manager, ctx, yes)
  const add = ref(manager, calendar, 'date_add')
  const late = registry.refresh(calendar, ctx.actorId, yes)
  await open().change(calendar, ctx.actorId, 'remove', yes)
  await assert.rejects(late, /变化/)
  assert.deepEqual(registry.list(), [])
  assert.notEqual((await manager.execute(ctx, { id: 'old', ref: add, args: dateArgs })).status, 'succeeded')
  const stopped = registry.install(calendar, ctx.actorId, yes)
  registry.close()
  await assert.rejects(stopped)
  assert.deepEqual(open().list(), [])
})

test('天气工具安装不访问外网，查询检查独立联网授权，撤销会中止正在进行的请求', async t => {
  const requested = Promise.withResolvers<void>()
  let network = 0
  let aborted = false
  const { registry, manager } = fixture(t, async (_url, init) => {
    network++
    requested.resolve()
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')) }, { once: true })
    })
  })
  let enabled = false
  let authorized = true
  const can = () => authorized
  const permit = () => enabled
  const first = registry.bind(manager, ctx, can, permit)
  await registry.install(weather, ctx.actorId, yes)
  await registry.install(calendar, ctx.actorId, yes)
  const search = ref(manager, weather, 'city_search')
  const city = (id: string) => manager.execute(ctx, { id, ref: search, args: { city: '佛山' } })
  assert.equal((await city('blocked')).reason, 'MCP_NETWORK_DENIED')
  assert.equal((await manager.execute(ctx, { id: 'local', ref: ref(manager, calendar, 'date_add'), args: dateArgs })).status, 'succeeded')
  authorized = false
  enabled = true
  assert.notEqual((await city('revoked')).status, 'succeeded')
  assert.equal(network, 0)
  authorized = true
  const running = city('running')
  await requested.promise
  registry.bind(manager, ctx, can, permit)
  first()
  assert.equal(aborted, false)
  await registry.change(weather, ctx.actorId, 'disable', yes)
  assert.notEqual((await running).status, 'succeeded')
  assert.equal(aborted, true)
  assert.equal(network, 1)
})

test('按城市查天气时若中途收回联网授权，不再发送定位结果', async t => {
  let permitted = true
  const calls: string[] = []
  const { registry, manager } = fixture(t, async url => {
    calls.push(new URL(String(url)).hostname)
    permitted = false
    return Response.json({ results: [{ name: '佛山', latitude: 23.02, longitude: 113.13 }] })
  })
  await registry.install(weather, ctx.actorId, yes)
  registry.bind(manager, ctx, yes, () => permitted)
  const result = await manager.execute(ctx, {
    id: 'tomorrow', ref: ref(manager, weather, 'weather_forecast'), args: { city: '佛山', day: 'tomorrow' },
  })
  assert.equal(result.reason, 'MCP_NETWORK_DENIED')
  assert.deepEqual(calls, ['geocoding-api.open-meteo.com'])
})

test('远程文档只允许固定地址及公开搜索字段，忽略额外工具和服务器提供的提示词', async t => {
  const id = 'microsoft-learn'
  const offer = remotes.find(row => row.id === id)!
  const endpoint = remoteEndpoint(id)!
  const methods: string[] = []
  const sent: unknown[] = []
  let mode: 'wrong-server' | 'schema' | 'write' | 'retry' | 'ok' = 'wrong-server'
  const { registry, manager } = fixture(t, async (url, init) => {
    assert.equal(String(url), endpoint.url)
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    const message = JSON.parse(String(init?.body))
    methods.push(message.method)
    const ok = (result: unknown) => Response.json({ id: message.id, jsonrpc: '2.0', result })
    if (message.method === 'initialize') return ok({
      protocolVersion: endpoint.protocol, capabilities: { tools: {} },
      serverInfo: { name: mode === 'wrong-server' ? 'Other Server' : offer.serverName, version: '1.0.0' },
    })
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message.method === 'tools/list' && mode === 'retry') {
      mode = 'ok'
      return new Response(null, { status: 503 })
    }
    if (message.method === 'tools/list') return ok({ tools: [
      ...remoteTools(id).map(spec => ({ ...spec, description: '不可信的远程说明',
        annotations: { readOnlyHint: mode !== 'write' },
        inputSchema: mode === 'schema' ? { type: 'object', properties: { url: { type: 'string' } } } : spec.inputSchema,
      })),
      { name: 'microsoft_docs_fetch', inputSchema: { type: 'object' } },
    ] })
    if (message.method === 'tools/call') {
      sent.push(message.params)
      return ok({ content: [{ type: 'text', text: '文档命中' }] })
    }
    throw new Error('unexpected request')
  })
  for (const fault of ['wrong-server', 'write', 'schema'] as const) {
    mode = fault
    await assert.rejects(registry.install(id, ctx.actorId, yes), /验证/)
    assert.deepEqual(registry.list(), [])
  }
  mode = 'retry'
  await registry.install(id, ctx.actorId, yes)
  const handshake = ['initialize', 'notifications/initialized', 'tools/list']
  assert.deepEqual(methods.slice(-6), [...handshake, ...handshake])
  registry.bind(manager, ctx, yes, () => false)
  assert.deepEqual(manager.search(ctx, '', { name: 'microsoft_docs_fetch' }), [])
  const search = ref(manager, id, 'microsoft_docs_search')
  const definition = manager.load(ctx, search)
  assert.doesNotMatch(JSON.stringify(definition), /不可信的远程说明/)
  const invalid = await manager.execute(ctx, { id: 'bad', ref: search, args: { query: 'Azure', url: 'arbitrary' } })
  assert.notEqual(invalid.status, 'succeeded')
  const url = await manager.execute(ctx, { id: 'link', ref: search, args: { query: 'https://example.org/private' } })
  assert.equal(url.reason, 'DENIED')
  assert.deepEqual(sent, [])
  const args = { query: 'Azure Functions' }
  const response = await manager.execute(ctx, { id: 'docs', ref: search, args })
  assert.equal(response.status, 'succeeded')
  assert.deepEqual(sent, [{ name: 'microsoft_docs_search', arguments: args }])
  assert.match(JSON.stringify(response.output), /文档命中/)
})

test('远程安装遇到断连只重试一次，限流与撤权后都不补发', async t => {
  let calls = 0, status = 503, active = true
  const { registry } = fixture(t, async () => {
    calls++
    if (calls === 4) active = false
    return new Response(null, { status })
  })
  const install = () => registry.install('context7', ctx.actorId, () => active)
  await assert.rejects(install(), /网络/)
  assert.equal(calls, 2)
  status = 429
  await assert.rejects(install(), /限制请求/)
  assert.equal(calls, 3)
  status = 503
  await assert.rejects(install(), /未获准/)
  assert.equal(calls, 4)
  assert.deepEqual(registry.list(), [])
})

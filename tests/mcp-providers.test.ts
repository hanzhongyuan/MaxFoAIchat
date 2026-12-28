import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { McpBridge } from '../src/harness/mcp/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { createProviderFetch, providers, providerTools } from '../src/host/mcp-market/providers.ts'

const ctx = { actorId: 'assistant', taskId: 'local-test', runId: 'first', main: true }
const endpoint = (id: string) => 'https://maxfo-tools.invalid/' + id + '/mcp'
const service = (id: string) => 'maxfo-addon-' + id
const jsonHeaders = { 'Content-Type': 'application/json' }
const locations = { results: [{ name: '佛山', country: '中国', admin1: '广东省', country_code: 'CN',
  latitude: 23.0268, longitude: 113.1315, unrequested: 'never expose extra fields' }] }
const forecast = {
  timezone: 'Asia/Shanghai',
  current: { time: '2026-12-31T22:00', weather_code: 2, temperature_2m: 16.5, wind_speed_10m: 8 },
  daily: { time: ['2026-12-31', '2027-01-01'], weather_code: [2, 61],
    temperature_2m_max: [20.5, 18], temperature_2m_min: [11, 12], precipitation_probability_max: [0, 63] },
}
type Result = {
  source: { name: string, service: string }
  content: [{ type: string, text: string }]
  structuredContent: Record<string, unknown> & {
    evidence: { checkedAt: string, tool: string, provider: string, version: string }
  }
}

function setup(t: TestContext, upstream?: typeof fetch, timeoutMs = 9000) {
  const requests: { url: URL, options?: RequestInit }[] = []
  const transport = createProviderFetch(async (input, init) => {
    const url = new URL(String(input))
    requests.push({ url, options: init })
    if (upstream) return upstream(input, init)
    return Response.json(url.hostname.startsWith('geocoding-') ? locations : forecast)
  })
  const db = new SqliteStore()
  const methods: string[] = []
  const bridge = new McpBridge(db, { timeoutMs, authorize: c => c.actorId === ctx.actorId, fetch: (input, init) => {
    methods.push(JSON.parse(String(init?.body)).method)
    return transport(input, init)
  } })
  const manager = new ToolManager(db, { authorize: () => true, maxRetries: 0 })
  t.after(() => { bridge.close(); db.close() })
  for (const p of providers) {
    bridge.register({ id: service(p.id), bindingRef: 'local-' + p.id, expectedServer: p.serverName,
      transport: { type: 'http', url: endpoint(p.id) },
      tools: Object.fromEntries(p.tools.map(name => [name, { effect: 'read' as const }])) })
  }
  async function run(id: string, name: string, args: Record<string, unknown>) {
    const ref = await bridge.attach(manager, ctx, service(id), name)
    const result = await manager.execute(ctx, { id: randomUUID(), ref, args })
    assert.equal(result.status, 'succeeded', JSON.stringify(result))
    const { source, content, structuredContent: data } = result.output as Result
    assert.equal(source.name, name)
    assert.equal(source.service, service(id))
    assert.equal(content[0].type, 'text')
    assert.equal(data.evidence.provider, id)
    assert.equal(data.evidence.tool, name)
    assert.equal(data.evidence.version, '1.0.0')
    assert.ok(Number.isFinite(Date.parse(data.evidence.checkedAt)))
    return { data, text: content[0].text }
  }
  async function raw(id: string, name: string, args: unknown, signal = new AbortController().signal) {
    const loaded = await bridge.load(ctx, service(id), name)
    return loaded.execute(args as Record<string, unknown>, { ...ctx, signal, deadline: Date.now() + timeoutMs,
      attempt: 1, operationId: randomUUID(), requestId: randomUUID(), effectId: randomUUID() })
  }
  return { requests, transport, bridge, methods, run, raw }
}

test('精选服务通过真实 MCP 握手及目录比对，安装、查询和加载均不联系上游', async t => {
  const { requests, bridge, methods } = setup(t)
  assert.equal(providers.length, 8)
  assert.deepEqual(providerTools('exa-web').map(t => t.name), ['web_search_exa'])
  assert.deepEqual(providerTools('market-index').map(t => t.name), ['index_week'])
  assert.deepEqual(providerTools('github-projects').map(t => t.name), ['search_projects'])
  assert.deepEqual(providerTools('unknown'), [])
  for (const p of providers) {
    assert.equal(p.kind, 'bundled')
    assert.equal(p.serverName, service(p.id))
    assert.equal(p.installable, true)
    const before = methods.length
    const names = (await bridge.refresh(ctx, service(p.id))).map(hit => hit.name)
    assert.deepEqual(methods.slice(before), ['initialize', 'notifications/initialized', 'tools/list'])
    assert.deepEqual(names, p.tools)
    assert.deepEqual(providerTools(p.id).map(tool => tool.name), names)
    for (const spec of providerTools(p.id)) {
      const loaded = await bridge.load(ctx, service(p.id), spec.name)
      assert.equal(loaded.effect, 'read')
      assert.equal(loaded.description, spec.description)
      assert.deepEqual(loaded.inputSchema, spec.inputSchema)
      assert.equal(loaded.inputSchema.additionalProperties, false)
      assert.equal(spec.annotations.readOnlyHint, true)
      assert.equal(spec.annotations.destructiveHint, false)
      assert.equal(spec.annotations.openWorldHint, ['open-meteo','open-meteo-gfs','market-index','github-projects','exa-web'].includes(p.id))
    }
  }
  await assert.rejects(bridge.load({ ...ctx, actorId: 'other' }, service('open-meteo'), 'weather_forecast'), /DENIED/)
  assert.equal(requests.length, 0)
})

test('自动选模先解析城市，再发预报请求，只发送经授权的查询字段，返回模型时刻、中文预报和署名', async t => {
  const { run, requests } = setup(t)
  const { data, text } = await run('open-meteo', 'weather_forecast', { city: '佛山', countryCode: 'cn', day: 'tomorrow' })
  assert.equal(requests.length, 2)
  const [search, weather] = requests
  assert.equal(search.url.origin + search.url.pathname, 'https://geocoding-api.open-meteo.com/v1/search')
  assert.deepEqual(Object.fromEntries(search.url.searchParams), { name: '佛山', countryCode: 'CN', count: '5', language: 'zh', format: 'json' })
  assert.equal(weather.url.origin + weather.url.pathname, 'https://api.open-meteo.com/v1/forecast')
  assert.deepEqual(Object.fromEntries(weather.url.searchParams), { latitude: '23.0268', longitude: '113.1315',
    timezone: 'auto', forecast_days: '2', current: 'temperature_2m,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_min,temperature_2m_max,precipitation_probability_max' })
  for (const { options } of requests) {
    assert.equal(options?.redirect, 'error')
    assert.equal(options?.credentials, 'omit')
    assert.equal(options?.method, 'GET')
    assert.equal(options?.body, undefined)
    assert.deepEqual(Object.fromEntries(new Headers(options?.headers)), { accept: 'application/json' })
    assert.ok(options?.signal)
  }
  assert.equal(data.timezone, 'Asia/Shanghai')
  assert.deepEqual(data.daily, [{ date: '2027-01-01', minC: 12, maxC: 18, weatherCode: 61, condition: '小雨', precipitationProbabilityMax: 63 }])
  assert.match(text, /模型估算.*16\.5 °C/)
  assert.match(text, /Open-Meteo.*CC BY 4\.0.*GeoNames/)
  assert.doesNotMatch(JSON.stringify(data), /never expose/)
})

test('两种天气都能查城市和坐标，坐标查询跳过地名服务，零降水概率和缺报分开', async t => {
  const { run, requests } = setup(t, async url => Response.json(String(url).includes('/search?') ? locations : {
    ...forecast, daily: { ...forecast.daily, precipitation_probability_max: [0, null] },
  }))
  const places = await run('open-meteo', 'city_search', { city: '佛山' })
  assert.match(places.text, /广东省.*佛山.*23\.0268.*113\.1315/)
  for (const [id, tool, path] of [['open-meteo', 'weather_forecast', '/v1/forecast'], ['open-meteo-gfs', 'gfs_forecast', '/v1/gfs']]) {
    const before = requests.length
    const { text } = await run(id, tool, { latitude: 0, longitude: -89.3 })
    assert.equal(requests.length, before + 1)
    assert.equal(requests.at(-1)?.url.pathname, path)
    assert.match(text, /降水概率 0%/)
    assert.match(text, /降水概率暂无数据/)
    const city = await run(id, tool, { city: '佛山', day: 'today' })
    assert.equal(requests.length, before + 3)
    assert.equal(requests.at(-1)?.url.pathname, path)
    assert.match(city.text, /佛山/)
    assert.doesNotMatch(city.text, /2027-01-01/)
  }
})

test('当地时间按指定时刻处理夏令时，支持跨日和闰年，单位换算在本机完成', async t => {
  const { run, requests } = setup(t)
  const time = (at: string) => run('world-clock', 'world_time', { timezone: 'America/New_York', at })
  assert.equal((await time('2024-03-10T06:59Z')).data.localTime, '2024-03-10T01:59:00')
  assert.equal((await time('2024-03-10T07:00Z')).data.localTime, '2024-03-10T03:00:00')
  const now = await run('world-clock', 'world_time', { timezone: 'Asia/Shanghai' })
  assert.equal(now.data.offset, '+08:00')
  const leap = await run('date-utils', 'date_add', { date: '2024-03-01', days: -1 })
  assert.equal(leap.data.date, '2024-02-29')
  assert.equal(leap.data.leapYear, true)
  assert.equal((await run('date-utils', 'calendar_info', { date: '1900-03-01' })).data.dayOfYear, 60)
  const convert = async (value: number, from: string, to: string) =>
    (await run('unit-converter', 'convert_unit', { value, from, to })).data.result
  assert.equal(await convert(100, 'C', 'F'), 212)
  assert.equal(await convert(32, 'F', 'C'), 0)
  assert.equal(await convert(-459.67, 'F', 'K'), 0)
  assert.equal(await convert(12.123456789012345, 'm', 'm'), 12.123456789012345)
  assert.equal(await convert(1, 'mi', 'km'), 1.609344)
  assert.equal(await convert(72, 'km/h', 'm/s'), 20)
  assert.equal(await convert(1, 'GiB', 'MiB'), 1024)
  assert.equal(requests.length, 0)
})

test('直接经 MCP 调用也校验互斥位置参数、日期、时区及单位，不发出多余请求', async t => {
  const { raw, requests } = setup(t)
  for (const args of [{}, { city: '佛山', latitude: 20 }, { city: 'Berlin', latitude: 52, longitude: 13 },
    { countryCode: 'CN', latitude: 0, longitude: 0 }, { city: '福州', day: 'nextYear' },
    { latitude: '11', longitude: 22 }, { latitude: 90.1, longitude: 0 }, { latitude: 0, longitude: -181 },
    { city: '佛山', url: 'https://example.invalid/' }, { city: 'https://example.invalid/' },
    { city: 'a@b.com' }, { city: 'Berlin\nnext' }, { city: 'x'.repeat(73) }]) {
    assert.equal((await raw('open-meteo', 'weather_forecast', args)).code, 'TOOL_FAILURE')
  }
  assert.equal((await raw('world-clock', 'world_time', { timezone: 'Moon/Crater' })).code, 'TOOL_FAILURE')
  assert.equal((await raw('date-utils', 'calendar_info', { date: '2025-02-29' })).code, 'TOOL_FAILURE')
  assert.equal((await raw('date-utils', 'date_add', { date: '9999-12-31', days: 1 })).code, 'TOOL_FAILURE')
  for (const args of [{ value: 4, from: 'km', to: 'kg' }, { value: 0, from: 'constructor', to: 'C' },
    { value: -1, from: 'K', to: 'C' }, { value: -459.6700001, from: 'F', to: 'K' }]) {
    assert.equal((await raw('unit-converter', 'convert_unit', args)).code, 'TOOL_FAILURE')
  }
  assert.equal(requests.length, 0)
})

test('嵌入式传输严格限定端点，接受通知，拒绝越界、错误请求与未知方法', async t => {
  const { transport, requests } = setup(t)
  const url = endpoint('open-meteo')
  const post = (body: string) => transport(url, { method: 'POST', headers: jsonHeaders, body })
  for (const path of ['https://example.invalid/', url + '?q=1', url + '#token', endpoint('unknown'), url.replace('https://','http://')]) {
    assert.equal((await transport(path)).status, 404)
  }
  assert.equal((await transport(url)).status, 405)
  assert.equal((await post('x'.repeat(17 * 1024))).status, 413)
  assert.equal((await (await post('{')).json()).error.code, -32700)
  assert.equal((await (await post('[]')).json()).error.code, -32600)
  const rpc = (method: string) => post(JSON.stringify({ jsonrpc: '2.0', method, id: 12 }))
  assert.deepEqual(await (await rpc('ping')).json(), { jsonrpc: '2.0', id: 12, result: {} })
  assert.equal((await (await rpc('resources/read')).json()).error.code, -32601)
  assert.equal((await (await rpc('tools/call')).json()).error.code, -32602)
  assert.equal((await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }))).status, 202)
  assert.equal(requests.length, 0)
})

test('天气接口在重定向、异常类型、超限流、无定位、缺项和异常时间时均不拼凑结果', async t => {
  const responses = [
    () => Response.redirect('https://example.invalid/'),
    () => new Response('not JSON'),
    () => Response.json({}, { status: 429 }),
    () => Response.json(locations, { headers: { 'content-length': '100000' } }),
    () => Response.json({ ...locations, padding: 'x'.repeat(70 * 1024) }),
    () => Response.json({ results: [] }),
    () => Response.json({ results: [{ name: '佛山', latitude: 999, longitude: 140 }] }),
    () => Response.json({ results: [{ name: '<invalid>', latitude: 0, longitude: 0 }] }),
  ]
  const { raw, requests } = setup(t, async () => responses.shift()!())
  const count = responses.length
  for (let n = 0; n < count; n++) {
    assert.equal((await raw('open-meteo', 'weather_forecast', { city: '佛山' })).code, 'TOOL_FAILURE')
    assert.equal(requests.length, n + 1)
  }
  responses.push(() => Response.json({ ...forecast, current: {} }),
    () => Response.json({ ...forecast, daily: { ...forecast.daily, time: ['2026-12-31','2027-01-03'] } }))
  for (let n = 0; n < 2; n++) {
    assert.equal((await raw('open-meteo-gfs', 'gfs_forecast', { latitude: 1, longitude: 2 })).code, 'TOOL_FAILURE')
  }
})

test('按城市查询的两次请求各限 12 秒，共用 14 秒时限，预报阶段不会重置总时限', async t => {
  const deadlines: { ms: number, timer: AbortController }[] = []
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController()
    deadlines.push({ ms, timer })
    return timer.signal
  })
  const started = Promise.withResolvers<AbortSignal>()
  const fetch = createProviderFetch(async (url, init) => {
    if (new URL(String(url)).pathname === '/v1/search') return Response.json(locations)
    started.resolve(init!.signal!)
    return new Promise<Response>(() => {})
  })
  const pending = fetch(endpoint('open-meteo'), { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'weather_forecast', arguments: { city: '佛山' } } }) })
  const signal = await started.promise
  assert.deepEqual(deadlines.map(d => d.ms), [14_000, 12_000, 12_000])
  deadlines[0].timer.abort(new DOMException('timeout', 'TimeoutError'))
  await assert.rejects(pending, { name: 'TimeoutError' })
  assert.equal(signal.aborted, true)
})

test('上游不响应时，真实 MCP 桥的取消信号传递到天气请求，终止后不再请求预报', async t => {
  const ongoing = Promise.withResolvers<AbortSignal>()
  const { raw, requests } = setup(t, async (_url, init) => {
    ongoing.resolve(init!.signal!)
    return new Promise<Response>(() => {})
  })
  const control = new AbortController()
  const pending = raw('open-meteo', 'weather_forecast', { city: '佛山' }, control.signal)
  const signal = await ongoing.promise
  control.abort()
  assert.equal((await pending).code, 'STOPPED')
  assert.equal(signal.aborted, true)
  assert.equal(requests.length, 1)
})

test('上游忽略中止时，桥仍遵守截止时间，并且不泄露上游报错内容', async t => {
  let offline = false
  const { raw, transport, requests } = setup(t, async () => {
    if (offline) throw new Error('internal upstream detail')
    return new Promise<Response>(() => {})
  }, 180)
  const limit = setTimeout(() => {}, 2000)
  t.after(() => clearTimeout(limit))
  const result = await raw('open-meteo', 'weather_forecast', { city: '佛山' })
  assert.equal(result.code, 'TIMEOUT')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].options?.signal?.aborted, true)
  offline = true
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'city_search', arguments: { city: '佛山' } } })
  const request = new Request(endpoint('open-meteo'), { method: 'POST', headers: jsonHeaders, body })
  const response = await (await transport(request)).json()
  assert.equal(response.result.isError, true)
  assert.doesNotMatch(JSON.stringify(response), /internal upstream detail/)
})

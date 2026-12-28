import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProviderError } from '../src/host/mcp-market/provider-kit.ts'
import { marketProviders } from '../src/host/mcp-market/provider-market.ts'
import { createProviderFetch } from '../src/host/mcp-market/providers.ts'

const [{ offer, entries: [entry] }] = marketProviders
const symbol = '000001'
// Synthetic quotes following the public daily-bar response format.
const dates = [11,14,15,16,17,18,21,22,23,24,25,28].map(d => 20261200 + d)
const prices = [940,950,960,970,980,990,1000,1010,1000,1000,1030,1040.125]
function payload(days = dates, code = symbol) {
  return { code, total: 100, begin: 100 - days.length, end: 100, kline: days.map((date, i) => [date, prices[i]]) }
}
function clock(t: TestContext, now = '2026-12-28T09:00:00Z') {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
}
async function call(fetch: typeof globalThis.fetch, input: Record<string, unknown> = { symbol }, signal = new AbortController().signal) {
  return entry.call(input, { fetch, signal })
}
const read = (body: unknown) => call(async () => Response.json(body))

test('指数收盘查询只读，逐日收益以前一交易日为基准，累计收益与上周收盘分列', async t => {
  clock(t)
  assert.equal(offer.id, 'market-index')
  assert.deepEqual(offer.tools, ['index_week'])
  assert.equal(entry.definition.annotations.openWorldHint, true)
  assert.equal(entry.definition.annotations.readOnlyHint, true)
  for (const [code, name] of [['000001','上证指数'],['000300','沪深300']]) {
    const endpoint = 'https://yunhq.sse.com.cn:32042/v1/sh1/dayk/' + code + '?select=date,close&begin=-13&end=-1'
    const requests: unknown[] = []
    const { data, text } = await call(async (url, init) => {
      const { signal, ...options } = init!
      requests.push([url, options, signal instanceof AbortSignal])
      return Response.json({ ...payload(dates, code), extra: 'EXTRANEOUS' })
    }, { symbol: code })
    assert.deepEqual(requests, [[endpoint, {
      method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error',
      cache: 'no-store', referrerPolicy: 'no-referrer',
    }, true]])
    assert.deepEqual(data, {
      symbol: code, name, timezone: 'Asia/Shanghai', asOf: '2026-12-28',
      baseline: { date: '2026-12-21', close: 1000 }, previousWeekClose: { date: '2026-12-25', close: 1030 },
      daily: [
        { date: '2026-12-22', close: 1010, change: 10, changePct: 1 },
        { date: '2026-12-23', close: 1000, change: -10, changePct: -0.9901 },
        { date: '2026-12-24', close: 1000, change: 0, changePct: 0 },
        { date: '2026-12-25', close: 1030, change: 30, changePct: 3 },
        { date: '2026-12-28', close: 1040.125, change: 10.125, changePct: 0.983 },
      ],
      change: 40.125, changePct: 4.0125, source: 'https://www.sse.com.cn/', endpoint,
      retrievedAt: '2026-12-28T09:00:00.000Z',
    })
    assert.ok(text.includes(name))
    assert.match(text, /五日累计 \+40\.125 点（\+4\.0125%）/)
    assert.match(text, /上海证券交易所.*非商业.*不构成投资建议/)
    assert.doesNotMatch(text, /EXTRANEOUS/)
  }
})

test('只允许明确选择支持的指数代码，拒绝额外参数且不联网', async () => {
  let calls = 0
  for (const args of [{}, { symbol: 1 }, { symbol: '000002' }, { symbol: '000001&debug=1' },
    { symbol, endpoint: 'https://example.org' }, Object.create({ symbol })]) {
    await assert.rejects(call(async () => { calls++; return Response.json(payload()) }, args), /参数不符合/)
  }
  assert.equal(calls, 0)
})

test('北京时间未收盘排除当日，跨收盘的响应不能当作收盘，周末按自然周回溯', async t => {
  clock(t, '2026-12-27T01:00:00Z')
  const weekend = await read(payload(dates.slice(0, -1)))
  assert.equal(weekend.data.asOf, '2026-12-25')
  assert.deepEqual(weekend.data.previousWeekClose, { date: '2026-12-18', close: 990 })
  t.mock.timers.setTime(Date.parse('2026-12-28T06:59:59Z'))
  const open = await read(payload())
  assert.equal(open.data.asOf, '2026-12-25')
  assert.deepEqual(open.data.previousWeekClose, { date: '2026-12-25', close: 1030 })
  assert.doesNotMatch(open.text, /1040\.125/)
  await assert.rejects(call(async () => { t.mock.timers.tick(1000); return Response.json(payload()) }), /跨过收盘/)
  assert.equal((await read(payload())).data.asOf, '2026-12-28')
})

test('中秋、国庆、春节及周末调休按上交所休市安排处理，整周休市不虚构上周收盘', async t => {
  clock(t, '2026-02-24T03:00:00Z')
  const days = [20260206,20260209,20260210,20260211,20260212,20260213]
  const holiday = await read(payload(days))
  assert.equal(holiday.data.asOf, '2026-02-13')
  assert.equal(holiday.data.previousWeekClose, null)
  for (const date of [20260214, 20260216, 20260223]) await assert.rejects(read(payload([...days, date])), ProviderError)
  t.mock.timers.setTime(Date.parse('2026-10-03T08:00:00Z'))
  const autumnData = payload([20260921,20260922,20260923,20260924,20260928,20260929,20260930])
  const autumn = await read(autumnData)
  assert.equal(autumn.data.asOf, '2026-09-30')
  assert.deepEqual(autumn.data.previousWeekClose, { date: '2026-09-24', close: 970 })
  t.mock.timers.setTime(Date.parse('2026-10-07T08:00:00Z'))
  assert.deepEqual((await read(autumnData)).data.previousWeekClose, { date: '2026-09-30', close: 1000 })
})

test('行情为空、滞后、缺失、错序、重复、错码或价格异常一律不计算', async t => {
  clock(t)
  const body = payload()
  await assert.rejects(read(payload([])), /未返回/)
  await assert.rejects(read(payload(dates.slice(-5))), /基准收盘/)
  await assert.rejects(read(payload(dates.slice(0, -1))), /尚未更新/)
  await assert.rejects(read(payload(dates.filter(d => d !== 20261224))), /交易日缺漏/)
  for (const bad of [null, { ...body, error: true }, { ...body, code: '000300' }, { ...body, begin: 87 },
    { ...body, total: 101 }, payload([20261210, ...dates]), payload(dates.toReversed()),
    ...[[20261229,123], [20261225,100], [20261232,123], [20261228,1.00001], [20261228,0], [20261228,-1],
      [20261228,1000001], [20261228,'100'], [20261228,123,456], null].map(row => ({ ...body, kline: [...body.kline.slice(0, -1), row] }))]) {
    await assert.rejects(read(bad), ProviderError)
  }
})

test('通过 MCP 查询跨年收盘，成功返回出处，缺少最新交易日只返回错误', async t => {
  clock(t, '2027-01-04T08:00:00Z')
  const days = [20261224,20261225,20261228,20261229,20261230,20261231,20270104]
  const transport = createProviderFetch(async () => Response.json(payload(days)))
  const query = async () => {
    const response = await transport('https://maxfo-tools.invalid/market-index/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'index_week', arguments: { symbol } } }),
    })
    return (await response.json()).result
  }
  const { structuredContent: data } = await query()
  assert.equal(data.asOf, '2027-01-04')
  assert.equal(data.previousWeekClose.date, '2026-12-31')
  assert.deepEqual(data.evidence, { provider: offer.id, version: offer.version, source: offer.source,
    tool: 'index_week', checkedAt: data.retrievedAt })
  days.pop()
  const stale = await query()
  assert.equal(stale.isError, true)
  assert.equal(stale.structuredContent, undefined)
  assert.match(stale.content[0].text, /尚未更新/)
})

test('上游限流、跳转、错误媒体类型、响应过大、断线，返回可读错误且不泄漏原文', async () => {
  await assert.rejects(call(async () => new Response('IGNORE', { status: 429 })), /已限流/)
  await assert.rejects(call(async () => Response.redirect('https://example.org')), /格式异常/)
  await assert.rejects(call(async () => new Response(JSON.stringify(payload()))), /格式异常/)
  await assert.rejects(call(async () => Response.json({}, { headers: { 'content-length': '8193' } })), /大小限制/)
  await assert.rejects(read({ ...payload(), extra: 'x'.repeat(8192) }), /大小限制/)
  await assert.rejects(call(async () => { throw new Error('IGNORE') }), err =>
    err instanceof ProviderError && err.message.includes('检查网络') && !err.message.includes('IGNORE'))
})

test('外部取消原样上报，请求及读取正文均受超时限制', async t => {
  const controller = new AbortController()
  const reason = new Error('cancelled by caller')
  await assert.rejects(call(async () => {
    controller.abort(reason)
    return new Promise<Response>(() => {})
  }, { symbol }, controller.signal), e => e === reason)
  const timeouts: number[] = []
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeouts.push(ms)
    const timer = new AbortController()
    setImmediate(() => timer.abort())
    return timer.signal
  })
  await assert.rejects(call(() => new Promise<Response>(() => {})), /超时/)
  let cancelled = false
  const stream = new ReadableStream({ cancel() { cancelled = true } })
  await assert.rejects(call(async () => new Response(stream, { headers: { 'content-type': 'application/json' } })), /超时/)
  assert.equal(cancelled, true)
  assert.deepEqual(timeouts, [8000,8000])
})

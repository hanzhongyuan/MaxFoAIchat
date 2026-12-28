import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createTextStats, type ToolSummary } from '../src/harness/tools/index.ts'
import { localTools } from '../src/host/featured/tools.ts'
import { mcpCatalog, McpMarket } from '../src/host/mcp-market/index.ts'
import { providerTools } from '../src/host/mcp-market/providers.ts'
import { remoteTools } from '../src/host/mcp-market/remotes.ts'
import { capabilityNeed, rankCapabilities, restrictTopic, topicFor } from '../src/host/mcp-market/search.ts'
import { createPublicWebTool } from '../src/host/public-web-tool.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

// Exercise actual catalog descriptions without installing anything or invoking any tool.
const addons = mcpCatalog.flatMap(offer => [...providerTools(offer.id), ...remoteTools(offer.id)]
  .map(tool => ({ ...tool, service: 'maxfo-addon-' + offer.id })))
const entries: ToolSummary[] = [createPublicWebTool(), ...localTools(), createTextStats(), ...addons]
  .map(({ name, description, service }) => ({
    ref: 'ref:' + name, service, name, description, effect: 'read', availability: 'ready',
    bindingRef: 'test', version: '1.0.0',
  }))
const rank = (term: string, available = entries) => rankCapabilities(term, available, mcpCatalog)
const without = (name: string) => entries.filter(entry => entry.name !== name)

function expectSpecialist(term: string, name: string, offerId: string) {
  assert.deepEqual(rank(term), ['ref:' + name], term)
  assert.deepEqual(rank(term, [...entries].reverse()), ['ref:' + name], term)
  // A false positive here prevents the host from taking its missing-tool path.
  assert.deepEqual(rank(term, without(name)), [], term)
  assert.deepEqual(topicFor(term, mcpCatalog).matches.map(item => item.id), [offerId], term)
}

test('专用行情和开源项目优先于通用网页，主题中的 forecast 不等于天气预报', () => {
  for (const term of ['上证指数收盘行情', 'web search stock index', 'SSE Composite Index', 'stock forecast', 'index_week'])
    expectSpecialist(term, 'index_week', 'market-index')
  assert.match(capabilityNeed('stock forecast', 'stock forecast'), /forecast/u)
  for (const term of ['网页检索 GitHub 开源项目', 'open source projects', 'search_projects'])
    expectSpecialist(term, 'search_projects', 'github-projects')
  assert.ok(rank('weather forecast').includes('ref:weather_forecast'))
})

test('增加或减少天数与查询已知日期的星期使用不同工具，缺失时同服务其他功能不能冒充', () => {
  for (const term of ['日期加 5 天', '15 天后是几号', '7 个自然日后是星期几', 'add days to date', 'date add', 'date_add'])
    expectSpecialist(term, 'date_add', 'date-utils')
  for (const term of ['查询日期是星期几', 'day of week', 'calendar_info'])
    expectSpecialist(term, 'calendar_info', 'date-utils')
  for (const [term, disabled] of [['日期减 2 天', 'date_add'], ['查周几', 'calendar_info']]) {
    const topic = topicFor(term, mcpCatalog)
    assert.equal(restrictTopic(term, topic, (_, name) => name !== disabled), undefined)
  }
  assert.deepEqual(rank('日期工具').sort(), ['ref:calendar_info', 'ref:date_add'])
})

test('本机日期差仅比较两个日期，缺少时不转给日期加减、查星期或网页工具', () => {
  for (const term of ['两日期相差天数', '日期差', 'date difference', 'days between two dates', 'date_difference']) {
    assert.deepEqual(rank(term), ['ref:date_difference'], term)
    assert.deepEqual(rank(term, without('date_difference')), [], term)
    assert.deepEqual(topicFor(term, mcpCatalog).matches, [], term)
  }
})

test('公开网页检索优先使用 Exa，只有 Codex 时仍可请求安装 Exa', () => {
  for (const term of ['网页检索', '公开网页检索', '联网搜索', '网络搜索', '联网查询', '搜网页', 'web search',
    'public web search', 'search the web', 'search online', 'Exa', 'web_search_exa', 'Exa 检索 GitHub 项目'])
    expectSpecialist(term, 'web_search_exa', 'exa-web')
})

test('优先返回已安装的 Exa，同时保留第三方同类工具，明确点名时不替换供应方', () => {
  const extra: ToolSummary = { ...entries[0], ref: 'workspace:web', service: 'workspace',
    name: 'lookup', description: '网页搜索，公开网页检索，web search' }
  const available = [extra, ...entries]
  assert.deepEqual(rank('公开网页检索', available), ['ref:web_search_exa', extra.ref])
  assert.deepEqual(rank('公开网页检索', [extra]), [extra.ref])
  assert.deepEqual(rank('Exa 检索 GitHub 项目', [extra]), [])
  assert.deepEqual(rank('web_search_exa', [extra]), [])
  const offset = { ...extra, ref: 'workspace:offset', name: 'offset', description: '日期加减' }
  assert.deepEqual(rank('日期加 5 天', [offset, ...without('date_add')]), [offset.ref])
})

test('明确指定本机 web_search 不改投 Exa，其他明确工具仍按原名查找', () => {
  assert.deepEqual(rank('web_search'), ['ref:web_search'])
  assert.deepEqual(rank('web_search', without('web_search')), [])
  assert.deepEqual(topicFor('web_search', mcpCatalog).matches, [])
  assert.deepEqual(rank('text_stats'), ['ref:text_stats'])
})

test('已挂 Codex 的 find_tool 仍能走 Exa 申请、确认安装和当前会话重新发现，不发起实际搜索', async t => {
  const store = new SqliteStore(':memory:')
  const agent = { id: 'agent', name: '助理', role: '调研', ownerId: 'one', ownerName: '本人', shared: false }
  const ctx = { actorId: agent.id, taskId: 'test', runId: 'run', main: true }
  const yes = () => true
  let outbound = 0
  const market = new McpMarket(store, {
    accountId: agent.ownerId, deviceId: 'test', agents: () => [agent], online: yes,
    fetch: async () => { outbound++; throw new Error('unexpected network call') },
    settings: () => ({ workspace: '.', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
      model: { provider: 'demo', model: '', endpoint: '', effort: 'default', roles: [] } }),
  })
  t.after(() => { market.close(); store.close() })
  await market.command('mcp.market.settings', { automatic: false, onlineSearch: false, weatherAccess: false })
  const consultation = market.lookup({ actorId: agent.id, requestId: ctx.runId, conversationId: 'chat' },
    '核实公开资料', yes, new AbortController().signal, () => {})
  const tools = market.turnTools(agent.id, ctx.taskId, yes, consultation)
  market.bind(tools, ctx, yes)
  tools.register(createPublicWebTool())
  const names = (query: string) => tools.search(ctx, query).map(row => row.name)
  assert.deepEqual(names('web_search'), ['web_search'])
  const finder = tools.definitions(ctx).find(row => row.name === 'find_tool')!
  const result = tools.execute(ctx, { id: 'find', ref: finder.ref, args: { query: '网页检索' } })
  await setImmediate()
  const [request] = market.list()
  assert.equal(request?.status, 'pending')
  assert.deepEqual(request.offers.map(row => row.id), ['exa-web'])
  await market.command('mcp.market.respond', { id: request.id, accept: true, offerId: 'exa-web' })
  assert.equal((await result).status, 'succeeded')
  assert.deepEqual(names('网页检索'), ['web_search_exa'])
  assert.deepEqual(names('web_search'), ['web_search'])
  assert.equal(market.researchAccess, false)
  assert.equal(outbound, 0)
})

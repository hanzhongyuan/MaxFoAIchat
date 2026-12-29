import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createProviderFetch } from '../src/host/mcp-market/providers.ts'
import { flowStep, TaskFlows } from '../src/host/task-flow.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

// Exercise the in-process MCP endpoint. Only its upstream HTTP calls are simulated.
function fixture(t: TestContext, upstream: typeof fetch) {
  const store = new SqliteStore()
  const flows = new TaskFlows(store, 'account', 'device', new Uint8Array(32))
  t.after(() => { flows.close(); store.close() })
  const key = {conversationId:'room', membershipId:'member', taskId:'task'}
  const transport = createProviderFetch(upstream)
  const nodes = () => flows.view(key).nodes
  const call = (id: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    flows.run(key, () => flowStep({kind:'tool', title:'测试工具'}, () =>
      transport('https://maxfo-tools.invalid/' + id + '/mcp', {
        method:'POST', signal, headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}}),
      })))
  return {call, nodes, network:() => nodes().filter(n => n.kind === 'network')}
}

test('按城市查询时依次展示地名和预报的实际等待，不记录地点、坐标和原始响应', async t => {
  t.mock.timers.enable({apis:['Date'], now:Date.now()})
  const progress: string[][] = []
  const {call, nodes, network} = fixture(t, async url => {
    progress.push(network().map(n => n.status))
    if (String(url).includes('/search?')) {
      t.mock.timers.tick(280)
      return Response.json({results:[{name:'佛山',latitude:23.0268,longitude:113.1315}]})
    }
    t.mock.timers.tick(475)
    return Response.json({
      timezone:'Asia/Shanghai',
      current:{time:'2026-12-31T22:00', weather_code:2, temperature_2m:16.5, wind_speed_10m:8},
      daily:{time:['2026-12-31','2027-01-01'], weather_code:[2,61],
        temperature_2m_max:[20.5,18], temperature_2m_min:[11,12], precipitation_probability_max:[0,63]},
    })
  })
  const response = await call('open-meteo', 'weather_forecast', {city:'佛山', day:'tomorrow'})
  assert.match(await response.text(), /2027-01-01 小雨/)
  assert.deepEqual(progress, [['running'], ['succeeded','running']])
  const stages = network()
  assert.deepEqual(stages.map(n => n.title), ['Open-Meteo 地名查询', 'Open-Meteo 天气预报'])
  assert.deepEqual(stages.map(n => n.endedAt! - n.startedAt), [280,475])
  const parent = nodes().find(n => n.kind === 'tool')!
  assert.ok(stages.every(n => n.parentId === parent.id && n.status === 'succeeded' && n.endedAt! >= n.startedAt))
  assert.ok(stages[0].endedAt! <= stages[1].startedAt)
  assert.doesNotMatch(JSON.stringify(nodes()), /佛山|23\.0268|113\.1315|2027-01-01|小雨|https?:|open-meteo\.com/iu)
})

test('坐标查询跳过地名服务，网络错误不披露原文，本机换算和无效参数不产生联网节点', async t => {
  let calls = 0
  const {call, network} = fixture(t, async () => { calls++; throw Error('不展示的故障原文') })
  await call('unit-converter', 'convert_unit', {value:1, from:'km', to:'m'})
  await call('open-meteo', 'weather_forecast', {city:'!'})
  assert.equal(network().length, 0)
  const response = await call('open-meteo-gfs', 'gfs_forecast', {latitude:0, longitude:-89.3})
  assert.match(await response.text(), /当前无法获取天气数据/)
  assert.equal(calls, 1)
  assert.deepEqual(network().map(n => [n.title,n.status]), [['Open-Meteo GFS 天气预报','failed']])
  assert.doesNotMatch(JSON.stringify(network()), /故障原文|-89\.3|https?:/u)
})

test('取消地名查询会结束计时，迟到响应不会继续启动预报', async t => {
  const abort = new AbortController()
  const late = Promise.withResolvers<Response>()
  const {call, network} = fixture(t, async () => {
    abort.abort()
    return late.promise
  })
  await assert.rejects(call('open-meteo','weather_forecast',{city:'佛山'},abort.signal), {name:'AbortError'})
  late.resolve(Response.json({results:[{name:'佛山',latitude:23.0268,longitude:113.1315}]}))
  assert.deepEqual(network().map(n => [n.title,n.status]), [['Open-Meteo 地名查询','cancelled']])
  assert.ok(network()[0].endedAt !== undefined)
})

test('GitHub 搜索与并行 README 读取分列，单个受限时其他项目仍可用', async t => {
  let concurrent = 0
  const {call, network} = fixture(t, async input => {
    const url = String(input)
    if (url.includes('/search/')) return Response.json({incomplete_results:false, total_count:2,
      items:['sample/first','sample/second'].map(full_name => ({
        full_name, html_url:'https://github.com/' + full_name, private:false, license:{spdx_id:'MIT'},
        stargazers_count:10, updated_at:'2026-12-20T09:31:01Z',
      }))})
    concurrent = Math.max(concurrent, network().filter(n => n.status === 'running').length)
    if (url.includes('/second/')) return new Response(null,{status:429})
    const text = '## 功能\n支持会话和任务分工。'
    return Response.json({type:'file', encoding:'base64', size:Buffer.byteLength(text),
      content:Buffer.from(text).toString('base64')})
  })
  const response = await call('github-projects','search_projects',{topic:'ai-chat', includeReadme:true})
  const result = await response.text()
  assert.match(result, /支持会话和任务分工/)
  assert.match(result, /GitHub 限流/)
  assert.equal(concurrent, 2)
  const [search,...readmes] = network()
  assert.equal(search.title, 'GitHub 公开仓库检索')
  assert.equal(search.status, 'succeeded')
  assert.deepEqual(readmes.map(n => n.status).sort(), ['failed','succeeded'])
  assert.ok(readmes.every(n => n.title === '读取 GitHub 项目 README' && n.parentId === search.parentId))
  assert.doesNotMatch(JSON.stringify(network()), /sample|支持会话|ai-chat|https?:/u)
})

test('指数响应异常保留原工具错误，网络节点只标记失败', async t => {
  const {call, network} = fixture(t, async () => Response.json({code:'000001', error:'未验证的错误详情'}))
  const response = await call('market-index', 'index_week', {symbol:'000001'})
  assert.match(await response.text(), /上交所指数行情不完整/)
  assert.deepEqual(network().map(n => [n.title,n.status]), [['上交所指数收盘行情查询','failed']])
  assert.doesNotMatch(JSON.stringify(network().map(n => [n.title,n.note])), /000001|错误详情|https?:/u)
})

test('Exa 握手、能力确认和查询共用一个联网步骤，限流重试信号透传', async t => {
  let limited = true
  const {call, network} = fixture(t, async (_, init) => {
    const {method,id} = JSON.parse(String(init?.body))
    const reply = (result: unknown) => Response.json({jsonrpc:'2.0', id, result})
    if (method === 'initialize') return reply({protocolVersion:'2025-06-18', capabilities:{tools:{}},
      serverInfo:{name:'exa-search-server',version:'3.7.0'}})
    if (method === 'notifications/initialized') return new Response(null,{status:202})
    if (method === 'tools/list') return reply({tools:[{name:'web_search_exa',
      inputSchema:{type:'object', properties:{query:{type:'string'}}, required:['query']}}]})
    if (limited) return reply({isError:true,content:[{type:'text',text:'Rate limit 429 upstream details'}]})
    return reply({content:[], structuredContent:{results:[
      {title:'产品简介', url:'https://example.org/guide', text:'支持团队聊天与语音会议。'},
    ]}})
  })
  const response = await call('exa-web','web_search_exa',{query:'协作产品对比'})
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('Retry-After'), '5')
  assert.deepEqual(network().map(n => [n.title,n.status]), [['Exa 公开网页检索','failed']])
  limited = false
  const retry = await call('exa-web','web_search_exa',{query:'协作产品对比'})
  assert.match(await retry.text(), /语音会议/)
  assert.deepEqual(network().map(n => n.status), ['failed','succeeded'])
  assert.equal(network()[1].note, '取得 1 条公开来源')
  assert.doesNotMatch(JSON.stringify(network()), /协作产品对比|upstream details|语音会议|产品简介|https?:/u)
})

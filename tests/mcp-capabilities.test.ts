import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createTextStats } from '../src/harness/tools/index.ts'
import { HostConnectors } from '../src/host/connectors.ts'
import { Learning } from '../src/host/learning.ts'
import { discoveryFor, discoveryGuidance, managerGuidanceFor, McpMarket, mcpCatalog } from '../src/host/mcp-market/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { capabilityEnabled } from '../src/shared/agent-capabilities.ts'
import type { Agent, Settings } from '../src/shared/api.ts'
import type { McpSearch } from '../src/shared/mcp-market.ts'

const agent: Agent = { id: 'writer', name: '小满', role: '编辑', ownerId: 'one', ownerName: '本人', shared: false }
const manager: Agent = { ...agent, id: 'manager', manager: true, name: 'AI 管理员' }
const ctx = { actorId: agent.id, taskId: 'work', runId: 'run', main: true }
const request = { actorId: agent.id, requestId: 'run', conversationId: 'chat' }
const calendar = { id: 'date-utils', actorId: ctx.actorId }
const dateKey = 'mcp:date-utils:date_add'
const infoKey = 'mcp:date-utils:calendar_info'
const settings: Settings = {
  workspace: '.', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
  model: { provider: 'demo', model: '', endpoint: '', effort: 'default', roles: [] },
}
const yes = () => true

function fixture(t: TestContext, fetchImpl?: typeof fetch) {
  const db = new SqliteStore()
  const changes: Record<string, boolean> = {}
  const group: Record<string, boolean> = {}
  const capability = (id: string, key: string) => capabilityEnabled(id === manager.id ? group : changes, id === manager.id, key)
  const options = { accountId: 'one', agents: () => [agent, manager], settings: () => settings, capability }
  const learning = new Learning(db, { ...options, canUse: yes })
  let outbound = 0
  const market = new McpMarket(db, { ...options, deviceId: 'desktop', online: yes, learning,
    fetch: fetchImpl ?? (async () => { outbound++; throw new Error('no network') }),
    managerRoom: actor => actor === manager.id ? 'room' : undefined, scope: id => id })
  t.after(async () => {
    market.close()
    await learning.close()
    db.close()
    assert.equal(outbound, 0)
  })
  const missing = (query: string) => market.missing(request, query, yes, new AbortController().signal)
  const tools = market.turnTools(ctx.actorId, ctx.taskId, yes)
  market.bind(tools, ctx, yes)
  return { db, market, changes, group, capability, tools, missing }
}

test('工具管理员提示随能力设置变化，关闭技能或申请时不再引导模型申请', () => {
  assert.equal(discoveryFor(yes), discoveryGuidance)
  assert.doesNotMatch(discoveryFor(key => key !== 'skills'), /技能|find_skill/)
  assert.doesNotMatch(discoveryFor(key => key !== 'tool:find_skill'), /find_skill/)
  assert.match(discoveryFor(key => key !== 'onlineSkills'), /不能联网查找技能/)
  assert.doesNotMatch(discoveryFor(key => key !== 'acquire'), /安装技能|比较 MCP/)
  assert.match(managerGuidanceFor(key => key !== 'acquire'), /仅查找已有工具/)
  assert.match(managerGuidanceFor(key => key !== 'useTools'), /未启用工具/)
})

test('关闭单个工具会阻止检索、精确加载、旧引用与回执复用，其他工具和服务安装状态保持独立', async t => {
  const { market, changes, tools, missing } = fixture(t)
  const stats = tools.register(createTextStats())
  assert.equal(tools.load(ctx, stats).name, 'text_stats')
  changes['tool:text_stats'] = false
  assert.throws(() => tools.load(ctx, stats))
  changes[dateKey] = false
  market.capabilitiesChanged()
  assert.deepEqual(market.installedFor(ctx.actorId), [])
  await market.command('mcp.market.install', calendar)
  assert.deepEqual(tools.search(ctx, '').map(t => t.name), ['calendar_info'])
  assert.match((await missing('date_add')).notice, /未启用/)
  assert.throws(() => tools.find(ctx, { service: 'maxfo-addon-date-utils', name: 'date_add' }))
  assert.deepEqual(market.list(), [])
  const ref = tools.search(ctx, '')[0].ref
  const read = { id: 'check', ref, args: { date: '2024-02-29' } }
  assert.equal((await tools.execute(ctx, read)).status, 'succeeded')
  assert.ok(tools.inspect(ctx, read.id))
  changes[infoKey] = false
  assert.throws(() => tools.load(ctx, ref))
  assert.equal(tools.inspect(ctx, read.id), undefined)
  assert.notEqual((await tools.execute(ctx, read)).status, 'succeeded')
  await assert.rejects(market.command('mcp.market.install', calendar), /未启用/)
  assert.equal(market.installedFor(ctx.actorId)[0].enabled, true)
  assert.deepEqual(market.installedFor(manager.id), [])
  changes[dateKey] = true
  market.capabilitiesChanged()
  assert.deepEqual(tools.search(ctx, '').map(t => t.name), ['date_add'])
  const add = tools.search(ctx, '')[0]
  assert.equal((await tools.execute(ctx, { id:'next', ref:add.ref, args:{ date:'2024-02-28', days:1 } })).status, 'succeeded')
  changes.useTools = false
  market.capabilitiesChanged()
  assert.deepEqual(tools.search(ctx, ''), [])
  assert.deepEqual(tools.definitions(ctx).map(t => t.name), ['find_tool'])
  assert.equal(market.installedFor(ctx.actorId)[0].enabled, true)
  assert.deepEqual(mcpCatalog.find(row => row.id === calendar.id)?.tools, ['date_add', 'calendar_info'])
})

test('群管理员默认无工具权限，启用后仍受原群限制，关闭后可以手工停用或移除已装服务', async t => {
  const { market, group } = fixture(t)
  const context = { ...request, actorId:manager.id, conversationId:'room' }
  const params = { ...calendar, actorId:manager.id }
  assert.equal(market.canConsult(context), false)
  assert.match((await market.missing(context,'日历',yes,new AbortController().signal)).notice, /未启用工具/)
  await assert.rejects(market.command('mcp.market.install', params), /未启用工具/)
  group.useTools = true
  market.capabilitiesChanged()
  assert.equal(market.canConsult(context), true)
  assert.equal(market.canConsult({ ...context, conversationId:'different' }), false)
  assert.deepEqual(market.installedFor(manager.id), [])
  await market.command('mcp.market.install', params)
  group.useTools = false
  market.capabilitiesChanged()
  const change = (action: string) => market.command('mcp.market.change', { ...params, action })
  assert.equal(market.installedFor(manager.id)[0].enabled,true)
  await assert.rejects(change('refresh'), /未启用工具/)
  await change('disable')
  assert.equal(market.installedFor(manager.id)[0].enabled,false)
  await assert.rejects(change('enable'), /未启用工具/)
  await change('remove')
  assert.deepEqual(market.installedFor(manager.id),[])
})

test('关闭申请后可继续使用本人手动安装的既有服务，缺少工具时不联网、不申请', async t => {
  const { market, changes, missing } = fixture(t)
  changes.acquire = false
  assert.match((await missing('查询天气')).notice, /未启用工具申请/)
  assert.match((await missing('安装技能 会议纪要')).notice, /未启用工具申请/)
  await market.command('mcp.market.install', calendar)
  const result = await missing('日历')
  assert.ok('service' in result && result.service === 'maxfo-addon-date-utils')
  assert.deepEqual(market.list(), [])
  changes.acquire = true
  changes['mcp:open-meteo:city_search'] = changes['mcp:open-meteo:weather_forecast'] = false
  assert.match((await missing('Open-Meteo')).notice,/未启用/)
  changes['featured:meeting-actions'] = false
  assert.match((await missing('安装技能 会议纪要')).notice, /未获准/)
  changes['featured:meeting-actions'] = true
  changes.skills = false
  assert.match((await missing('安装技能 会议纪要')).notice, /未启用技能/)
  assert.deepEqual(market.list(), [])
})

test('审批只显示可用子工具，撤回能力会终止待批请求，迟到的批准不能产生授权或安装', async t => {
  const { market, changes, missing } = fixture(t)
  await market.command('mcp.market.settings',{ automatic:true, onlineSearch:false, weatherAccess:false })
  changes[dateKey] = false
  const search = await market.command('mcp.market.search',{actorId:ctx.actorId,query:'日历'}) as McpSearch
  assert.deepEqual(search.offers[0].tools,['calendar_info'])
  const done = missing('日历')
  await setImmediate()
  const row = market.list()[0]
  assert.equal(row.status,'pending')
  assert.deepEqual(row.offers[0].tools,['calendar_info'])
  changes[infoKey] = false
  market.capabilitiesChanged()
  changes[infoKey] = true
  assert.match((await done).notice, /取消/)
  await assert.rejects(market.command('mcp.market.respond',{id:row.id,accept:true,offerId:calendar.id,always:true}))
  assert.equal(market.directInstall(request.conversationId),false)
  assert.deepEqual(market.installedFor(ctx.actorId),[])
  const skill = missing('安装技能 会议纪要')
  await setImmediate()
  assert.equal(market.list()[0].status,'pending')
  changes['featured:meeting-actions'] = false
  market.capabilitiesChanged()
  assert.match((await skill).notice, /取消/)
})

test('同一轮的历史安装回执不会让已停用服务重新可用', async t => {
  const { market, missing } = fixture(t)
  await market.command('mcp.market.settings',{automatic:true, onlineSearch:false, weatherAccess:false})
  const initial = missing('日历')
  await setImmediate()
  const [pending] = market.list()
  await market.command('mcp.market.respond',{id:pending.id,accept:true,offerId:calendar.id})
  assert.ok('service' in await initial)
  await market.command('mcp.market.change',{...calendar,action:'disable'})
  const duplicate = await missing('日历')
  assert.match(duplicate.notice,/停用/)
  assert.equal('service' in duplicate, false)
  assert.equal(market.list().length,1)
  assert.equal(market.installedFor(ctx.actorId)[0].enabled,false)
})

test('城市定位后撤回预报能力，不得再向天气服务发送坐标，城市检索仍可用', async t => {
  const calls: string[] = []
  const { market, changes, tools } = fixture(t, async url => {
    calls.push(new URL(String(url)).hostname)
    changes['mcp:open-meteo:weather_forecast'] = false
    market.capabilitiesChanged()
    return Response.json({results:[{name:'佛山',latitude:23.02,longitude:113.13}]})
  })
  await market.command('mcp.market.settings',{automatic:true,onlineSearch:false,weatherAccess:true})
  await market.command('mcp.market.install',{actorId:ctx.actorId,id:'open-meteo'})
  const [forecast] = tools.search(ctx,'',{name:'weather_forecast'})
  const result = await tools.execute(ctx,{id:'forecast',ref:forecast.ref,args:{city:'佛山',day:'tomorrow'}})
  assert.notEqual(result.status,'succeeded')
  assert.deepEqual(calls,['geocoding-api.open-meteo.com'])
  assert.deepEqual(tools.search(ctx,'').map(t=>t.name),['city_search'])
})

test('手动接入的同名服务使用独立授权，目录刷新、已选引用和直接调用均受限', async t => {
  const { db, market, changes, capability, tools } = fixture(t)
  const rpc: string[] = []
  const server = 'maxfo-addon-date-utils'
  const url = 'http://127.0.0.1:18337/mcp'
  const descriptor = (name:string) => ({name, description:'本机核对',
    inputSchema:{type:'object', properties:{}, additionalProperties:false}})
  t.mock.method(globalThis,'fetch',async (input:RequestInfo|URL,init?:RequestInit) => {
    assert.equal(String(input),url)
    const {method,id,params} = JSON.parse(String(init?.body))
    rpc.push(method)
    if(!id && method.startsWith('notifications/'))return new Response(null,{status:202})
    const result = method==='initialize'
      ? {protocolVersion:params.protocolVersion,serverInfo:{name:'fixture',version:'1.0'},capabilities:{tools:{}}}
      : method==='tools/list' ? {tools:[descriptor('date_add'),descriptor('calendar_info'),descriptor('excluded')]}
      : {content:[{type:'text',text:'核对完成'}]}
    return Response.json({jsonrpc:'2.0',id,result})
  })
  const host = new HostConnectors(db, 'one', capability)
  t.after(()=>host.close())
  host.configure([{ id:server, serverName:'fixture', url, tools:['date_add','calendar_info'], actors:[ctx.actorId] }])
  changes[dateKey] = false
  const first = 'local:'+server+':date_add', second = 'local:'+server+':calendar_info'
  changes[first] = changes[second] = false
  host.bind(tools,ctx,yes)
  assert.deepEqual(await host.refresh(ctx),[])
  await assert.rejects(host.refresh(ctx,server))
  const finder = tools.definitions(ctx)[0]
  const find = (id:string) => tools.execute(ctx,{id,ref:finder.ref,args:{service:server,name:'date_add'}})
  await find('before')
  assert.deepEqual(rpc,[])
  changes[first] = true
  await market.command('mcp.market.install',calendar)
  assert.deepEqual(await host.refresh({...ctx,actorId:manager.id}),[])
  assert.deepEqual(await host.refresh(ctx,server),[{service:server,count:1}])
  assert.deepEqual(host.search(ctx).map(t=>t.name),['date_add'])
  await find('after')
  const [manual] = tools.search(ctx,'',{name:'date_add'})
  assert.ok(manual)
  assert.equal((await tools.execute(ctx,{id:'check',ref:manual.ref,args:{}})).status,'succeeded')
  changes[first] = false
  assert.deepEqual(host.search(ctx),[])
  assert.throws(()=>tools.load(ctx,manual.ref))
  assert.notEqual((await tools.execute(ctx,{id:'again',ref:manual.ref,args:{}})).status,'succeeded')
  assert.equal(rpc.filter(method=>method==='tools/call').length,1)
  assert.deepEqual(tools.search(ctx,'').map(t=>t.name),['calendar_info'])
})

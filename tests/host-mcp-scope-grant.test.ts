import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { McpMarket, type ToolRequestContext } from '../src/host/mcp-market/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { capabilityEnabled } from '../src/shared/agent-capabilities.ts'
import type { Agent, Settings } from '../src/shared/api.ts'
import type { McpMarketView } from '../src/shared/mcp-market.ts'

const worker: Agent = { id:'worker', name:'小满', ownerId:'owner', ownerName:'群主', role:'助理', shared:false }
const manager: Agent = { ...worker, id:'manager', name:'管理员', manager:true }
const weather = 'open-meteo'
const lookup = 'https://geocoding-api.open-meteo.com/v1/search'
const forecast = 'https://api.open-meteo.com/v1/forecast'
const yes = () => true
const settings: Settings = {
  workspace:'.', notifications:false, retryCount:0, skillDepth:8, retentionDays:7,
  model:{provider:'local', endpoint:'http://127.0.0.1:11434/v1', model:'tools', effort:'default', roles:['chat']},
}

function request(conversationId:string, actor = worker):ToolRequestContext {
  return {conversationId, actorId:actor.id, requestId:randomUUID(),
    ...(!actor.manager && !['private','human'].includes(conversationId) && {taskId:'work-'+conversationId})}
}

// Exercise the real comparison, installation, capability filtering, MCP adapter and
// provider. Only the model's decision and the two external HTTP responses are scripted.
async function fixture(t:TestContext) {
  const db = new SqliteStore()
  const unexpected = t.mock.method(globalThis,'fetch',async()=>{ throw new Error('不应访问外网') })
  const network:string[] = []
  const access = {
    admission:'membership-1', recommended:weather as string|null, comparisons:0,
    afterLocation:async()=>{}, agent:{} as Record<string,boolean>, manager:{} as Record<string,boolean>,
  }
  const market = new McpMarket(db,{
    accountId:worker.ownerId, deviceId:'desktop', settings:()=>settings, agents:()=>[worker, manager], online:yes,
    managerRoom:id=>id===manager.id?'root':undefined,
    capability:(id,key)=>capabilityEnabled(id===manager.id?access.manager:access.agent,id===manager.id,key),
    scope:room=>{
      if (['root','task','sibling'].includes(room)) return JSON.stringify(['project','root',access.admission])
      if (room==='other') return JSON.stringify(['project','other','membership-2'])
      if (room==='private') return JSON.stringify(['ai','private','membership-3',worker.id])
    },
    modelPort:{fetch:async()=>{
      access.comparisons++
      const content = JSON.stringify({recommended:access.recommended, reason:access.recommended?'可按地名查询天气。':'未找到符合条件的服务。'})
      return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
    }},
    fetch:async input=>{
      const url = new URL(String(input))
      const path = url.origin+url.pathname
      network.push(path)
      if (path===lookup && url.searchParams.get('name')==='广州') {
        await access.afterLocation()
        return Response.json({results:[{name:'广州',country_code:'CN',latitude:23.1291,longitude:113.2644}]})
      }
      assert.equal(path,forecast)
      assert.equal(url.searchParams.get('latitude'),'23.1291')
      assert.equal(url.searchParams.get('longitude'),'113.2644')
      const now=Date.now()
      const day=(offset:number)=>new Date(now+(offset*24+8)*3600000).toISOString().slice(0,10)
      return Response.json({timezone:'Asia/Shanghai',
        current:{time:day(0)+'T10:00',weather_code:2,temperature_2m:16,wind_speed_10m:8},
        daily:{time:[day(0),day(1)],weather_code:[2,61],temperature_2m_min:[11,12],
          temperature_2m_max:[20,18],precipitation_probability_max:[0,63]}})
    },
  })
  t.after(()=>{
    market.close()
    db.close()
    assert.equal(unexpected.mock.callCount(),0)
  })
  await market.command('mcp.market.settings',{automatic:true,onlineSearch:false,weatherAccess:false,researchAccess:false})
  const scope = (conversationId:string, allow:boolean)=>market.command('mcp.market.scope',{conversationId,allow})
  const missing = (context:ToolRequestContext, query='天气预报')=>
    market.missing(context,query,yes,AbortSignal.timeout(5000))
  const install = (actor = worker)=>market.command('mcp.market.install',{actorId:actor.id,id:weather})
  const bind = (context:ToolRequestContext, can=yes)=>{
    const ctx = {actorId:context.actorId,taskId:context.taskId??context.conversationId,runId:context.requestId,main:true}
    const tools = market.turnTools(ctx.actorId,ctx.taskId,can)
    market.bind(tools,ctx,can,context)
    const find = ()=>tools.search(ctx,'',{name:'weather_forecast'})[0]?.ref
    const invoke = (ref=find())=>tools.execute(ctx,{id:randomUUID(),ref,args:{city:'广州',day:'tomorrow'}})
    return {find,invoke}
  }
  const pending = async ()=>{
    for (let i=0; i<50 && market.list()[0]?.status==='searching'; i++) await yieldToHost()
    const row=market.list()[0]
    assert.equal(row.status,'pending')
    return row
  }
  return {market,access,network,scope,missing,install,bind,pending}
}

test('大群授权后，小群立即安装并使用天气工具。已安装的同一智能体跨群和私聊不继承授权',async t=>{
  const {market,scope,missing,bind,network}=await fixture(t)
  await scope('root',true)
  assert.deepEqual(['root','task','sibling','other','private','human'].map(id=>market.directInstall(id)),
    [true,true,true,false,false,undefined])
  await assert.rejects(scope('human',true))
  const context=request('task')
  const turn=bind(context)
  const acquired=await missing(context)
  assert.ok('service' in acquired && acquired.service==='maxfo-addon-open-meteo',acquired.notice)
  const [row]=market.list()
  assert.deepEqual([row.status,row.decision,row.selected,row.deadline],['installed','scope',weather,undefined])
  assert.equal(row.taskId,context.taskId)
  assert.deepEqual(network,[])
  assert.equal((await turn.invoke()).status,'succeeded')
  assert.equal((await bind(request('root')).invoke()).status,'succeeded')
  assert.equal((await bind(request('sibling')).invoke()).status,'succeeded')
  await scope('private',true)
  for (const chat of ['other','private','human']) {
    assert.equal((await bind(request(chat)).invoke()).reason,'MCP_NETWORK_DENIED')
  }
  assert.equal((await bind({...request('root'),taskId:undefined}).invoke()).reason,'MCP_NETWORK_DENIED')
  assert.deepEqual(network,[lookup,forecast,lookup,forecast,lookup,forecast])
  const view=await market.command('mcp.market.list',{}) as McpMarketView
  assert.deepEqual([view.weatherAccess,view.researchAccess],[false,false])
  assert.equal(view.installed.length,1)
  assert.equal(view.requests.length,1)
})

test('小群在定位完成后撤销项目授权，原引用不能继续发送坐标。成员资格变化也不会复用旧授权',async t=>{
  const {market,access,scope,bind,install,network}=await fixture(t)
  await install()
  const turn=bind(request('task'))
  const ref=turn.find()
  assert.equal((await turn.invoke(ref)).reason,'MCP_NETWORK_DENIED')
  await scope('root',true)
  access.afterLocation=async()=>{await scope('sibling',false)}
  assert.equal((await turn.invoke(ref)).reason,'MCP_NETWORK_DENIED')
  assert.deepEqual(network,[lookup])
  assert.equal(market.directInstall('root'),false)
  assert.equal((await turn.invoke(ref)).reason,'MCP_NETWORK_DENIED')
  await scope('task',true)
  assert.equal(market.directInstall('root'),true)
  access.admission='new-membership'
  assert.equal(market.directInstall('task'),false)
  assert.equal((await turn.invoke(ref)).reason,'MCP_NETWORK_DENIED')
  assert.deepEqual(network,[lookup])
  assert.equal(market.installedFor(worker.id)[0].enabled,true)
})

test('项目授权仍受执行者能力、当前任务与管理员所在群限制',async t=>{
  const {market,scope,access,missing,bind,install,network}=await fixture(t)
  await scope('root',true)
  const work=request('task')
  access.agent.acquire=false
  assert.match((await missing(work)).notice,/未启用工具申请/)
  assert.deepEqual(market.list(),[])
  await install()
  let current=true
  const turn=bind(work,()=>current)
  const ref=turn.find()
  assert.ok(ref)
  access.agent['mcp:open-meteo:weather_forecast']=false
  market.capabilitiesChanged()
  assert.equal(turn.find(),undefined)
  assert.notEqual((await turn.invoke(ref)).status,'succeeded')
  access.agent['mcp:open-meteo:weather_forecast']=true
  market.capabilitiesChanged()
  const restored=turn.find()
  assert.ok(restored)
  current=false
  assert.notEqual((await turn.invoke(restored)).status,'succeeded')
  await assert.rejects(install(manager),/未启用工具/)
  access.manager.useTools=true
  market.capabilitiesChanged()
  await install(manager)
  assert.equal((await bind(request('task',manager)).invoke()).reason,'MCP_NETWORK_DENIED')
  assert.deepEqual(network,[])
  assert.equal((await bind(request('root',manager)).invoke()).status,'succeeded')
  assert.deepEqual(network,[lookup,forecast])
})

test('工具管理员没有推荐时，已授权项目立即返回未核实，开启授权也能结束原待办',async t=>{
  const {market,scope,access,missing,pending,network}=await fixture(t)
  access.recommended=null
  const waiting=missing(request('task'))
  const row=await pending()
  assert.equal(row.recommended,undefined)
  assert.ok(row.offers.some(o=>o.installable))
  await scope('root',true)
  assert.match((await waiting).notice,/未核实/)
  const result=await missing(request('sibling'))
  assert.match(result.notice,/未核实/)
  assert.equal(market.list()[0].deadline,undefined)
  assert.deepEqual(market.list().map(r=>r.status),['unavailable','unavailable'])
  assert.equal(access.comparisons,2)
  assert.deepEqual(market.installedFor(worker.id),[])
  assert.deepEqual(network,[])
})

test('项目授权不会覆盖本轮个人主动拒绝，即使改用同一服务的其他检索词',async t=>{
  const {market,scope,missing,pending,network}=await fixture(t)
  const context=request('task')
  const waiting=missing(context)
  const row=await pending()
  assert.equal(row.recommended,weather)
  await market.command('mcp.market.respond',{id:row.id,accept:false})
  assert.match((await waiting).notice,/拒绝/)
  await scope('root',true)
  assert.match((await missing(context,'天气')).notice,/拒绝/)
  assert.equal(market.list().length,1)
  assert.match((await missing(context,'city_search')).notice,/拒绝/)
  assert.deepEqual(market.list().map(r=>r.status),['rejected','rejected'])
  assert.deepEqual(market.installedFor(worker.id),[])
  assert.deepEqual(network,[])
})

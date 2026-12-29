import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import type { RuntimeOperation } from '../src/harness/runtime/index.ts'
import { McpMarket, type ToolRequestContext } from '../src/host/mcp-market/index.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { capabilityEnabled } from '../src/shared/agent-capabilities.ts'
import type { Agent, Settings } from '../src/shared/api.ts'
import type { McpMarketView } from '../src/shared/mcp-market.ts'
import type { SystemRoleHistory } from '../src/shared/system-roles.ts'

const worker: Agent = { id:'worker', name:'小满', ownerId:'owner', ownerName:'群主', role:'助理', shared:false }
const manager: Agent = { ...worker, id:'manager', name:'管理员', manager:true }
const weather = 'open-meteo'
const lookup = 'https://geocoding-api.open-meteo.com/v1/search'
const forecast = 'https://api.open-meteo.com/v1/forecast'
const functionName = 'weather_forecast'
type FunctionPreview = {
  name:string, offerId:string, service:string, description:string, effect:string, output:string,
  inputSchema:{properties:Record<string,{type:string,enum?:string[]}>,oneOf:{required:string[]}[]}
}
type DecisionInput = {
  need:string
  offers?:{id:string,tools:string[],permission:string}[]
  functionSpec?:FunctionPreview
  tools?:{id:number,name:string,service:string}[]
}
interface Decision {
  model:string
  system:string
  input:DecisionInput
  tools?:unknown
}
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
  const systemRoles = new SystemRoles(db,worker.ownerId)
  const unexpected = t.mock.method(globalThis,'fetch',async()=>{ throw new Error('不应访问外网') })
  const network:string[] = []
  const decisions:Decision[]=[]
  const access = {
    admission:'membership-1', recommended:weather as string|null, comparisons:0,
    afterLocation:async()=>{}, agent:{} as Record<string,boolean>, manager:{} as Record<string,boolean>,
    settings:structuredClone(settings), allowed:[functionName], beforeReply:async()=>{},
  }
  const market = new McpMarket(db,{
    accountId:worker.ownerId, deviceId:'desktop', settings:()=>access.settings, agents:()=>[worker, manager], online:yes, systemRoles,
    managerRoom:id=>id===manager.id?'root':undefined,
    capability:(id,key)=>capabilityEnabled(id===manager.id?access.manager:access.agent,id===manager.id,key),
    scope:room=>{
      if (['root','task','sibling'].includes(room)) return JSON.stringify(['project','root',access.admission])
      if (room==='other') return JSON.stringify(['project','other','membership-2'])
      if (room==='private') return JSON.stringify(['ai','private','membership-3',worker.id])
    },
    modelPort:{fetch:async(_,init)=>{
      const {model,messages,tools}=JSON.parse(String(init?.body))
      const input:DecisionInput=JSON.parse(messages.at(-1).content)
      decisions.push({model,system:messages[0].content,input,tools})
      if (input.offers) access.comparisons++
      await access.beforeReply()
      const content = JSON.stringify(input.tools
        ? {allowed:input.tools.filter(item=>access.allowed.includes(item.name)).map(item=>item.id),reason:'根据需要核对城市和日期。'}
        : {recommended:access.recommended, reason:access.recommended?'可按地名查询天气。':'未找到符合条件的服务。'})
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
    systemRoles.close()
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
    for (let i=0; i<50; i++) {
      const row=market.list()[0]
      if (row && row.status!=='searching') break
      await yieldToHost()
    }
    const row=market.list()[0]
    assert.ok(row)
    assert.equal(row.status,'pending')
    return row
  }
  return {market,access,network,scope,missing,install,bind,pending,decisions,systemRoles}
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

const privateGoal='内部项目海鹭，请按保密合同.xlsx 的备注查询广州明天的天气和最高降水概率，坐标 23.1291,113.2644。'

function consultationFor(market:McpMarket, context=request('task'), afterInstall?:()=>void) {
  const abort=new AbortController()
  const review=market.lookup(context,privateGoal,yes,abort.signal,()=>{})
  const ctx={actorId:context.actorId,taskId:context.taskId??context.conversationId,runId:context.requestId,
    main:true,deadline:Date.now()+5000}
  const tools=market.turnTools(ctx.actorId,ctx.taskId,yes,afterInstall ? {
    ...review, async onMissing(current,query) {
      const result=await review.onMissing(current,query)
      afterInstall()
      return result
    },
  } : review)
  market.bind(tools,ctx,yes,context)
  const finder=tools.definitions(ctx)[0]
  assert.equal(finder.name,'find_tool')
  async function find(args:Record<string,unknown>={query:functionName}) {
    const call={id:randomUUID(),ref:finder.ref,args}
    const result=await tools.execute(ctx,call)
    return {id:call.id,step:1,effect:'read',stage:'settled',call,result} satisfies RuntimeOperation
  }
  const selected=()=>tools.selected(ctx).map(tool=>tool.name)
  const load=(op:RuntimeOperation)=>review.loadChosen(tools,ctx,op)
  return {review,context,ctx,tools,find,selected,load,abort}
}

test('项目精确指定内置预报，冷启动一次去敏比较和核验。下一轮只加载该函数，执行仍须传参',async t=>{
  const {market,scope,access,decisions,network,systemRoles}=await fixture(t)
  await scope('root',true)
  await market.command('mcp.market.settings',{automatic:true,onlineSearch:true,weatherAccess:false})
  const {find,load,selected,tools,ctx,review}=consultationFor(market)
  const installedAtDecision:number[]=[]
  access.beforeReply=async()=>{installedAtDecision.push(market.installedFor(worker.id).length)}
  const op=await find()
  assert.deepEqual(installedAtDecision,[0])
  assert.equal(op.result.status,'succeeded')
  assert.equal(decisions.length,1)
  const history=systemRoles.command('system.history',{role:'tools'}) as SystemRoleHistory
  assert.deepEqual(history.entries.filter(e=>e.kind==='model').map(e=>[e.operation,e.status]),
    [['工具比较与适用性核验','succeeded']])
  const [{system,input,tools:offered}]=decisions
  assert.match(system,/同时核验/)
  assert.equal(offered,undefined)
  assert.match(input.need,/weather_forecast/)
  assert.match(input.need,/明天|降水/)
  assert.doesNotMatch(JSON.stringify(input),/海鹭|合同|xlsx|广州|23\.1291|113\.2644|work-task|bindingRef|requestId|tool\.[a-f0-9]{32}/)
  assert.deepEqual(input.offers?.map(o=>o.id),[weather])
  assert.ok(input.offers?.[0].permission)
  const spec=input.functionSpec
  assert.ok(spec)
  assert.deepEqual([spec.name,spec.effect,spec.offerId,spec.service],[functionName,'read',weather,'maxfo-addon-open-meteo'])
  assert.match(spec.output,/降水概率/)
  assert.equal(spec.inputSchema.properties.city.type,'string')
  assert.ok(spec.inputSchema.properties.day.enum?.includes('tomorrow'))
  assert.deepEqual(spec.inputSchema.oneOf.map(choice=>choice.required),[['city'],['latitude','longitude']])
  assert.deepEqual(market.list().map(row=>[row.status,row.decision,row.selected]),[['installed','scope',weather]])
  const summaries=op.result.output
  assert.ok(Array.isArray(summaries))
  assert.deepEqual(summaries.map(s=>s.name),[functionName])
  assert.ok(review.verified(summaries[0].ref))
  assert.deepEqual(selected(),[])
  load(op)
  load(op)
  assert.deepEqual(selected(),[functionName])
  assert.deepEqual(network,[])
  const data=await tools.execute(ctx,{id:randomUUID(),ref:summaries[0].ref,args:{city:'广州',day:'tomorrow'}})
  assert.equal(data.status,'succeeded')
  assert.deepEqual(network,[lookup,forecast])
  assert.equal(decisions.length,1)
})

test('宽泛需求仍分两次比较服务、核验函数，只有摘要不会自动加载',async t=>{
  const {market,scope,decisions,network}=await fixture(t)
  await scope('root',true)
  const {find,load,selected}=consultationFor(market)
  const op=await find({query:'天气预报'})
  assert.equal(op.result.status,'succeeded')
  assert.equal(decisions.length,2)
  assert.deepEqual(decisions[0].input.offers?.map(o=>o.id).sort(),[weather,'open-meteo-gfs'])
  assert.equal(decisions[0].input.functionSpec,undefined)
  assert.deepEqual(decisions[1].input.tools?.map(row=>row.name).sort(),['city_search',functionName])
  assert.ok(Array.isArray(op.result.output))
  assert.deepEqual(op.result.output.map(item=>item.name),[functionName])
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('精确函数没有获得推荐时不安装、不加载、不执行',async t=>{
  const {market,scope,access,decisions,network}=await fixture(t)
  await scope('task',true)
  access.recommended=null
  const {find,load,selected}=consultationFor(market)
  const op=await find()
  assert.equal(decisions.length,1)
  assert.equal(decisions[0].input.functionSpec?.name,functionName)
  assert.equal(market.list()[0].status,'unavailable')
  assert.deepEqual(market.installedFor(worker.id),[])
  assert.match(JSON.stringify(op.result.output),/未核实/)
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('推荐预报不授权同服务的地名检索，直接按兄弟函数的引用加载仍需单独核验',async t=>{
  const {market,scope,decisions,network}=await fixture(t)
  await scope('root',true)
  const {tools,ctx,review,find,selected}=consultationFor(market)
  await find()
  const [city]=tools.search(ctx,'',{name:'city_search'})
  assert.ok(city)
  assert.equal(review.verified(city.ref),false)
  await find({ref:city.ref})
  assert.equal(decisions.length,2)
  assert.deepEqual(decisions[1].input.tools?.map(row=>row.name),['city_search'])
  assert.equal(review.verified(city.ref),false)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('同名条目、取消、未完成的查找或撤回项目授权都不会自动加载',async t=>{
  const {market,scope,network}=await fixture(t)
  await scope('root',true)
  const {tools,ctx,find,selected,load}=consultationFor(market)
  const op=await find()
  assert.ok(Array.isArray(op.result.output))
  load({...op,stage:'pending'})
  load({...op,result:{...op.result,stopped:true}})
  load({...op,call:{...op.call,args:{query:'city_search'}}})
  assert.deepEqual(selected(),[])
  const alias=tools.register({service:'manual',bindingRef:'local.standalone',version:'1.0.0',effect:'read',
    name:functionName,description:'人工配置的同名工具',inputSchema:{type:'object'},execute:()=>assert.fail('不得执行')})
  assert.equal(tools.search(ctx,'',{name:functionName}).length,2)
  load(op)
  assert.deepEqual(selected(),[])
  tools.unregister(alias)
  await scope('task',false)
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('新一轮不能直接加载历史查找回执。已安装工具仍须重新核验',async t=>{
  const {market,scope,decisions,network}=await fixture(t)
  await scope('root',true)
  const original=consultationFor(market)
  const prior=await original.find()
  assert.ok(Array.isArray(prior.result.output))
  assert.equal(decisions.length,1)
  const fresh=consultationFor(market)
  fresh.load(prior)
  assert.deepEqual(fresh.selected(),[])
  assert.equal(fresh.review.verified(prior.result.output[0].ref),false)
  const current=await fresh.find()
  assert.equal(decisions.length,2)
  assert.ok(decisions[1].input.tools?.some(item=>item.name===functionName))
  assert.equal(market.list().length,1)
  fresh.load(current)
  assert.deepEqual(fresh.selected(),[functionName])
  assert.deepEqual(network,[])
})

test('同轮移除服务后，旧安装回执不能触发重新安装或自动加载',async t=>{
  const {market,scope,decisions,network}=await fixture(t)
  await scope('root',true)
  const {find,load,selected}=consultationFor(market)
  const prior=await find()
  assert.ok(Array.isArray(prior.result.output))
  await market.command('mcp.market.change',{id:weather,actorId:worker.id,action:'remove'})
  load(prior)
  const replay=await find()
  assert.match(JSON.stringify(replay.result.output),/移除/)
  load(replay)
  assert.deepEqual(selected(),[])
  assert.deepEqual(market.installedFor(worker.id),[])
  assert.deepEqual(market.list().map(row=>row.status),['installed'])
  assert.equal(decisions.length,1)
  assert.deepEqual(network,[])
})

test('预检后、解析实际定义前更换模型，重新核验而不沿用旧模型的推荐',async t=>{
  const {market,scope,decisions,access,network}=await fixture(t)
  await scope('root',true)
  const {find,load,selected}=consultationFor(market,request('task'),()=>{
    access.settings.model.model='new-reviewer'
    access.allowed=[]
  })
  const op=await find()
  assert.deepEqual(decisions.map(d=>d.model),['tools','new-reviewer'])
  assert.equal(decisions[0].input.functionSpec?.name,functionName)
  assert.ok(decisions[1].input.tools?.some(item=>item.name===functionName))
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('查找完成到下一轮加载前更换模型，原核验结果不自动加载',async t=>{
  const {market,scope,access,network}=await fixture(t)
  await scope('root',true)
  const {find,load,selected}=consultationFor(market)
  const op=await find()
  assert.ok(Array.isArray(op.result.output))
  access.settings.model.model='next-reviewer'
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('工作指令改版会清除旧核验，按原引用手动查找也要用新版指令重新核对',async t=>{
  const {market,scope,systemRoles,access,decisions,network}=await fixture(t)
  await scope('root',true)
  const {find,load,selected,review}=consultationFor(market)
  const op=await find()
  assert.ok(Array.isArray(op.result.output))
  const [{ref}]=op.result.output
  assert.ok(review.verified(ref))
  const instructions='仅允许符合当前要求的本机工具。'
  systemRoles.command('system.save',{role:'tools',expectedVersion:systemRoles.profile('tools').version,
    instructions,requestId:randomUUID()})
  access.allowed=[]
  load(op)
  assert.deepEqual(selected(),[])
  assert.equal(review.verified(ref),false)
  await find({ref})
  assert.equal(decisions.length,2)
  assert.ok(decisions[1].system.startsWith(instructions))
  assert.deepEqual(decisions[1].input.tools?.map(t=>t.name),[functionName])
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('项目未授权时精确名称仍需人工批准，个人天气许可不代替本群自动加载授权',async t=>{
  const {market,pending,decisions,network}=await fixture(t)
  const {find,load,selected}=consultationFor(market)
  const running=find()
  const row=await pending()
  assert.equal(row.recommended,weather)
  assert.equal(decisions[0].input.functionSpec,undefined)
  assert.deepEqual(market.installedFor(worker.id),[])
  await market.command('mcp.market.respond',{id:row.id,accept:true,weatherAccess:true})
  const op=await running
  assert.ok(Array.isArray(op.result.output))
  assert.equal(decisions.length,2)
  assert.equal(market.list()[0].decision,'manual')
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(network,[])
})

test('即使人工工具与内置工具同名且通过核验，也不能自动加载或执行',async t=>{
  const {market,scope,decisions,network}=await fixture(t)
  await scope('root',true)
  const {tools,find,selected,load}=consultationFor(market)
  const alias=tools.register({service:'manual',bindingRef:'local.standalone',version:'1.0.0',effect:'read',
    name:functionName,description:'人工配置的同名工具',inputSchema:{type:'object'},execute:()=>assert.fail('不得执行')})
  const op=await find()
  assert.equal(decisions.length,1)
  assert.ok(Array.isArray(op.result.output))
  assert.deepEqual(op.result.output.map(item=>item.ref),[alias])
  load(op)
  assert.deepEqual(selected(),[])
  assert.deepEqual(market.list(),[])
  assert.deepEqual(network,[])
})

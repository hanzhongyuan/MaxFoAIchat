import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import { mcpWaitMs, type McpMarketView, type McpRequest, type McpSearch } from '../src/shared/mcp-market.ts'
import type { SystemRoleHistory } from '../src/shared/system-roles.ts'

interface Packet {
  messages: { role: string, content: string, tool_call_id?: string }[]
  tools?: { function: { name: string, parameters: object } }[]
}
interface Check {
  need:string
  tools:{id:number,name:string,description:string,inputSchema:{properties?:Record<string,unknown>},
    effect:string,output?:string,permission?:string}[]
}

const clock = 'world-clock'
const purpose = '用本机时区数据库换算，不必向第三方发送日期。'
const question = '内部活动珊瑚礁，2026 年 1 月 1 日 18:00 UTC 是上海几点？'
const moment = { timezone: 'Asia/Shanghai', at: '2026-01-01T18:00:00Z' }
const expected = '2026-01-02T02:00:00'
const decline = '本轮没有可用的工具，未取得查询结果。'
const blocked = '天气工具暂未获准联网，未取得天气数据。'
const flows = {
  clock: {query:'时区', recommended:clock, reason:purpose, tool:'world_time', args:moment},
  units: {query:'单位换算', recommended:'unit-converter', reason:'可在本机换算长度。', tool:'convert_unit',
    args:{value:3,from:'in',to:'cm'}},
  weather: {query:'天气预报', recommended:'open-meteo', reason:'默认服务会自动选用天气模型，另一项使用指定模型。',
    tool:'gfs_forecast',args:{city:'广州',day:'tomorrow'}},
}

function request(id: string, name: string, args: object) {
  const call = {id, type:'function', function:{name, arguments:JSON.stringify(args)}}
  return Response.json({choices:[{finish_reason:'tool_calls', message:{role:'assistant', tool_calls:[call]}}]})
}
function reply(content: string) {
  return Response.json({choices:[{finish_reason:'stop', message:{role:'assistant', content}}]})
}
function receipt(packet: Packet) {
  return JSON.parse(packet.messages.at(-1)!.content)
}
function definitions(packet: Packet) {
  return packet.tools?.map(tool => tool.function.name) ?? []
}

async function fixture(t: TestContext, verification:'match'|'unsuitable'|'malformed'='match',managerReplies:string[]=[]) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, {recursive:true})
  const dir = mkdtempDisposableSync(join(root, 'mcp-flow-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('本例不应连接外网') })
  const comparisons: Packet[] = []
  const checks: Check[] = []
  const turns: Packet[] = []
  let flow:typeof flows[keyof typeof flows]=flows.clock
  const choose = (name:keyof typeof flows) => { flow=flows[name] }
  // Only script the model protocol. Search results, refs, schemas, approval
  // records and local time conversions must all come from the real host.
  config.modelPort = {fetch: async (url, init) => {
    assert.equal(String(url), 'https://chat.invalid/v1/chat/completions')
    const packet: Packet = JSON.parse(String(init?.body))
    const last = packet.messages.at(-1)!
    if (packet.messages[0].content.includes('本轮只比较工具')) {
      comparisons.push(packet)
      return reply(JSON.stringify({recommended:flow.recommended, reason:flow.reason}))
    }
    if (packet.messages[0].content.includes('本轮只核验工具适用性')) {
      const check:Check=JSON.parse(last.content)
      checks.push(check)
      if (verification==='malformed') return reply('名字看着合适')
      const allowed=verification==='unsuitable'?[]:check.tools.filter(t=>t.name===flow.tool).map(t=>t.id)
      return reply(JSON.stringify({allowed,reason:allowed.length?'具备所需的查询或换算能力。':'无法列出历次时区规则变更。'}))
    }
    turns.push(packet)
    if (!definitions(packet).length && managerReplies.length) return reply(managerReplies.shift()!)
    if (last.role !== 'tool') return request('discover', 'find_tool',
      {query:verification==='unsuitable'?'时区规则历史变更':flow.query})
    const result = receipt(packet)
    switch (last.tool_call_id) {
      case 'discover': {
        const summary = Array.isArray(result.output) && result.output.find((row:{name:string}) => row.name === flow.tool)
        if (result.output?.notice?.includes('天气数据')) return reply(blocked)
        if (!summary && verification!=='match') {
          return request('by-name','find_tool',{service:'maxfo-addon-world-clock',name:flow.tool})
        }
        return summary ? request('load', 'find_tool', {ref:summary.ref}) : reply(decline)
      }
      case 'by-name': return reply(decline)
      case 'load': return request('convert', flow.tool, flow.args)
      case 'convert': {
        if (result.reason==='MCP_NETWORK_DENIED') return reply(blocked)
        const data=result.output?.structuredContent
        const answer=String(data?.localTime ?? data?.result ?? '没有工具结果')
        return reply(packet.messages[0].content.includes('[[NEEDS_INPUT]]') ? '[[RESULT]]\n'+answer : answer)
      }
      default: return reply('意外的工具回执')
    }
  }}
  const session = new Session(config, createCloud(db))
  t.after(async () => {
    try { await session.close() } finally { db.close(); dir.remove() }
    assert.equal(outbound.mock.callCount(), 0)
  })
  const call = (action:string, input:Input={}) =>
    session.call(action, action.startsWith('model.') ? input : {requestId:randomUUID(), ...input})
  const command = async <T>(action:string, input:Input={}) => (await call(action, input)).result as T
  const until = async (ready:(state:AppState)=>unknown) => {
    const deadline = performance.now()+12_000
    let state:AppState
    do {
      state=(await call('state')).data
      if (ready(state)) return state
      await delay(25)
    } while (performance.now()<deadline)
    assert.fail(JSON.stringify({notice:state.notice, requests:state.mcpRequests, calls:turns.map(definitions),
      messages:state.messages.map(m=>m.text), comparisons:comparisons.length}))
  }
  await call('register', {username:'工具联调', password:randomUUID()})
  await call('model.configure', {model:{provider:'api',endpoint:'https://chat.invalid/v1',model:'daily',effort:'low',
    roles:['chat']},apiKey:randomUUID()})
  await call('mcp.market.settings', {automatic:true, onlineSearch:false, weatherAccess:false})
  const create = async (name:string) => {
    const {data}=await call('agent.create',{name,role:'通用助手',profile:{instructions:'专属的时区提示词'}})
    const room=data.conversations.find(r=>r.id===data.activeId)!
    return {agentId:room.agentIds[0],conversationId:room.id}
  }
  const pending = async (conversationId:string) => {
    const select = (s:AppState) => s.mcpRequests?.find(r=>r.conversationId===conversationId&&r.status==='pending')
    return select(await until(select))!
  }
  const respond = (id:string, accept:boolean) => command<McpRequest>('mcp.market.respond',{id,accept})
  const list = () => command<McpMarketView>('mcp.market.list')
  const history = () => command<SystemRoleHistory>('system.history',{role:'tools'})
  return {call, until, pending, respond, list, history, create, turns, comparisons, checks, choose}
}

async function enableManagerTools(call:Awaited<ReturnType<typeof fixture>>['call'],agentId:string) {
  await call('agent.capabilities.save',{agentId,revision:'',capabilities:{useTools:true}})
}

test('管理员默认分工，遇到“我没有工具”会复核。执行者找工具管理员并在原群交回换算结果',async t=>{
  const {call,until,pending,respond,turns,list,create,checks}=await fixture(t,'match',['我没有工具，无法核实时区。','[[ASSIGN:1]]'])
  const other=await create('小林')
  const {agentId}=await create('小满')
  const {data:mine}=await call('state')
  await call('agent.configure',{agentId:other.agentId,revision:mine.agentProfiles![other.agentId].revision,
    profile:{capabilities:{acceptDelegation:false}}})
  const {data}=await call('create',{kind:'project',title:'跨时区会议',agentIds:[other.agentId,agentId]})
  const group=data.conversations.find(r=>r.id===data.activeId)!
  const send={conversationId:group.id,requestId:randomUUID(),text:question,background:true,viewKey:group.viewKey,revision:group.revision}
  await call('send',send)
  const row=await pending(group.id)
  assert.equal(row.actorId,agentId)
  assert.ok(row.taskId)
  const {data:running}=await call('state')
  const original=running.messages.find(m=>m.text===question)!
  const plan=running.messages.find(m=>m.manager)!
  assert.ok(plan&&plan.text.includes('小满'))
  assert.equal(plan.replyTo,original.id)
  assert.equal(running.projects[0].tasks.length,1)
  assert.equal(running.projects[0].tasks[0].id,row.taskId)
  assert.equal(running.projects[0].tasks[0].title,question)
  assert.deepEqual(turns.map(definitions),[[],[],['find_tool']])
  assert.match(turns[0].messages[0].content,/小满/)
  assert.doesNotMatch(JSON.stringify(turns.slice(0,2)),/小林|专属的时区提示词/)
  await call('send',send)
  await respond(row.id,true)
  const result=await until(s=>s.projects[0].tasks[0]?.status==='submitted'&&s.messages.some(m=>m.text===expected))
  assert.equal(result.projects[0].tasks.length,1)
  const answer=result.messages.find(m=>m.text===expected)!
  assert.equal(answer.agentId,agentId)
  assert.equal(answer.replyTo,original.id)
  assert.ok(answer.seq>plan.seq)
  assert.doesNotMatch(JSON.stringify(result.messages),/ASSIGN:|我没有工具/)
  assert.equal(result.messages.filter(m=>m.manager).length,1)
  assert.deepEqual((await list()).installed.map(i=>i.actorId),[agentId])
  assert.ok(checks.some(c=>c.tools.some(tool=>tool.name==='world_time')))
})

test('开启亲自用工具后，未指派的问题由管理员申请，在原消息下使用真实工具回执回答',async t=>{
  const {call, until, pending, respond, list, history, create, turns, comparisons, checks}=await fixture(t)
  const {agentId}=await create('小满')
  const {data}=await call('create',{kind:'project',title:'会议日程',agentIds:[agentId]})
  const group=data.conversations.find(r=>r.id===data.activeId)!
  const conversationId=group.id
  const manager=group.managerId!
  await enableManagerTools(call,manager)
  await call('send',{conversationId,text:question,background:true,viewKey:group.viewKey,revision:group.revision})
  const request=await pending(conversationId)
  assert.equal(request.actorId,manager)
  assert.equal(request.taskId,undefined)
  assert.equal(request.recommended,clock)
  assert.ok(request.autoInstall&&request.deadline)
  assert.equal(comparisons.length,1)
  assert.deepEqual(definitions(turns[0]),['find_tool'])
  assert.match(turns[0].messages[0].content,/工具管理员/)
  assert.doesNotMatch(turns[0].messages[0].content,/专属的时区提示词|没有联网、文件或执行工具/)
  assert.equal((await respond(request.id,true)).status,'installed')
  const answered=await until(s=>s.messages.some(m=>m.manager&&m.text===expected))
  const post=answered.messages.find(m=>m.manager)!
  assert.equal(post.agentId,manager)
  assert.equal(post.replyTo,answered.messages.find(m=>m.text===question)?.id)
  assert.equal(answered.projects[0].tasks.length,0)
  assert.deepEqual(turns.map(definitions),[['find_tool'],['find_tool'],['find_tool','world_time'],['find_tool','world_time']])
  assert.equal(receipt(turns[3]).output.structuredContent.evidence.provider,clock)
  assert.ok(checks.some(c=>c.tools.some(t=>t.name==='world_time')))
  assert.doesNotMatch(JSON.stringify([comparisons,checks,request]),/珊瑚礁|专属的时区提示词/)
  assert.deepEqual((await list()).installed.map(r=>r.actorId),[manager])
  assert.ok((await history()).entries.some(r=>r.operation==='工具适用性核验'&&r.status==='succeeded'))
  await call('send',{conversationId,text:'@管理员 请再核对一下该时间。'})
  await until(s=>s.messages.filter(m=>m.manager&&m.text===expected).length===2)
  assert.equal((await list()).requests.length,1)
  assert.equal(turns.length,8)
  assert.equal(comparisons.length,1)
  assert.deepEqual(definitions(turns[4]),['find_tool'])
  assert.doesNotMatch(JSON.stringify(turns[4].messages),/tool_call_id|bindingRef/)
})

test('只有群主和管理员时也能申请天气工具，未授权取数就说明缺项，不向外发送城市',async t=>{
  const {call,until,pending,list,choose,comparisons}=await fixture(t)
  choose('weather')
  const {data}=await call('create',{kind:'project',title:'出行安排'})
  const room=data.conversations.find(r=>r.id===data.activeId)!
  assert.deepEqual(room.agentIds,[room.managerId])
  await enableManagerTools(call,room.managerId!)
  const text='管理员，帮我查一下广州明天天气。'
  await call('send',{conversationId:room.id,text})
  const row=await pending(room.id)
  assert.equal(row.actorId,room.managerId)
  assert.equal(row.taskId,undefined)
  assert.equal(row.recommended,'open-meteo')
  assert.doesNotMatch(JSON.stringify([comparisons,row]),/广州/)
  await call('mcp.market.respond',{id:row.id,accept:true,offerId:'open-meteo-gfs'})
  const answer=await until(s=>s.messages.some(m=>m.manager&&m.text===blocked))
  assert.equal(answer.messages.find(m=>m.manager)?.replyTo,answer.messages.find(m=>m.text===text)?.id)
  const view=await list()
  assert.equal(view.weatherAccess,false)
  assert.deepEqual(view.installed.map(i=>[i.actorId,i.offer.id]),[[room.managerId,'open-meteo-gfs']])
  assert.equal(view.requests.length,1)
})

test('大群和小群共用项目安装规则，各用本群的管理员，拒绝后不借用其他群的工具',async t=>{
  const {call, until, pending, respond, list, create, turns}=await fixture(t)
  const {agentId}=await create('小满')
  const {data:parent}=await call('create',{kind:'project',title:'日程',agentIds:[agentId]})
  const parentId=parent.activeId!
  const parentManager=parent.conversations.find(r=>r.id===parentId)!.managerId
  const {data:child}=await call('create',{kind:'task',title:'会议',parentId,agentIds:[agentId]})
  const conversationId=child.activeId!
  const childManager=child.conversations.find(r=>r.id===conversationId)!.managerId
  assert.notEqual(parentManager,childManager)
  await enableManagerTools(call,parentManager!)
  await enableManagerTools(call,childManager!)
  await call('mcp.market.scope',{conversationId:parentId,allow:true})
  await call('send',{conversationId,text:'@管理员 '+question})
  const answer=await until(s=>s.messages.some(m=>m.manager&&m.text===expected))
  const installed=answer.mcpRequests?.find(r=>r.conversationId===conversationId)
  assert.equal(installed?.actorId,childManager)
  assert.equal(installed?.decision,'scope')
  assert.equal(installed?.taskId,undefined)
  await call('mcp.market.scope',{conversationId,allow:false})
  await call('open',{conversationId:parentId})
  await call('send',{conversationId:parentId,text:'@管理员 '+question})
  const other=await pending(parentId)
  assert.equal(other.actorId,parentManager)
  assert.equal((await respond(other.id,false)).status,'rejected')
  const stopped=await until(s=>s.messages.some(m=>m.manager&&m.text===decline))
  assert.ok(!stopped.messages.some(m=>m.text===expected))
  assert.ok(stopped.projects.every(p=>!p.tasks.length))
  assert.deepEqual((await list()).installed.map(i=>i.actorId),[childManager])
  assert.deepEqual(turns.slice(4).map(definitions),[['find_tool'],['find_tool']])
  await assert.rejects(respond(other.id,true))
})

test('更换管理员会终止原岗位待批申请，旧申请不能替新岗位安装或发言',async t=>{
  const {call, until, pending, respond, list, create}=await fixture(t)
  const {agentId}=await create('小满')
  const {data}=await call('create',{kind:'project',title:'例会',agentIds:[agentId]})
  const room=data.conversations.find(r=>r.id===data.activeId)!
  const conversationId=room.id
  await enableManagerTools(call,room.managerId!)
  await call('send',{conversationId,text:question})
  const original=await pending(conversationId)
  const {data:after}=await call('control.rebuildManager',{conversationId,confirmed:true,
    revision:room.revision,expectedManagerId:room.managerId,expectedManagerGeneration:room.managerGeneration??1})
  const next=after.conversations.find(r=>r.id===conversationId)!
  assert.notEqual(next.managerId,original.actorId)
  assert.ok(!after.agentProfiles?.[next.managerId!]?.capabilities?.useTools)
  await enableManagerTools(call,next.managerId!)
  await assert.rejects(respond(original.id,true))
  assert.equal((await list()).requests.find(r=>r.id===original.id)?.status,'cancelled')
  assert.deepEqual((await list()).installed,[])
  await call('send',{conversationId,text:'@管理员 帮我再核对一次。'})
  const current=await pending(conversationId)
  assert.equal(current.actorId,next.managerId)
  await respond(current.id,true)
  const done=await until(s=>s.messages.some(m=>m.agentId===next.managerId&&m.text===expected))
  assert.ok(!done.messages.some(m=>m.agentId===original.actorId))
})

test('真人主动找工具会留下比较记录，但不会产生安装倒计时或替用户选定智能体',async t=>{
  const {call, list, history, choose, comparisons, turns}=await fixture(t)
  choose('weather')
  const {result}=await call('mcp.market.search',{query:'找能查天气预报的工具'})
  const page=result as McpSearch
  assert.deepEqual(page.offers.map(o=>o.id).sort(),['open-meteo','open-meteo-gfs'])
  assert.equal(page.recommended,'open-meteo')
  assert.equal(page.reason,flows.weather.reason)
  assert.equal(comparisons.length,1)
  assert.equal(turns.length,0)
  assert.ok((await history()).entries.some(r=>r.kind==='model'&&r.status==='succeeded'))
  await assert.rejects(call('mcp.market.install',{id:page.recommended}))
  const view=await list()
  assert.deepEqual(view.requests,[])
  assert.deepEqual(view.installed,[])
})

test('私聊缺工具时在原会话申请，安装后继续同一轮加载和调用，再次使用无需申请', async t=>{
  const {call, until, pending, respond, list, history, create, turns, comparisons, checks}=await fixture(t)
  const {agentId, conversationId}=await create('小满')
  const initial=(await history()).profile
  const custom='优先比较工具的联网范围。'
  await call('system.save',{role:'tools',expectedVersion:initial.version,instructions:custom})
  await call('send',{conversationId,text:question})
  const row=await pending(conversationId)
  assert.equal(row.actorId,agentId)
  assert.equal(row.actorName,'小满')
  assert.equal(row.taskId,undefined)
  assert.equal(row.recommended,clock)
  assert.equal(row.reason,purpose)
  assert.equal(row.autoInstall,true)
  assert.ok(row.deadline!>=row.createdAt+mcpWaitMs && row.deadline!<=row.updatedAt+mcpWaitMs)
  assert.equal(comparisons.length,1)
  assert.ok(comparisons[0].messages[0].content.includes(custom))
  assert.deepEqual(definitions(comparisons[0]),[])
  assert.ok(JSON.parse(comparisons[0].messages.at(-1)!.content).offers.some((o:{id:string})=>o.id===clock))
  assert.doesNotMatch(JSON.stringify([comparisons,row]),/珊瑚礁|专属的时区提示词/)
  assert.deepEqual(turns.map(definitions),[['find_tool']])
  assert.deepEqual((await list()).installed,[])
  assert.ok((await call('state')).data.todos.some(todo=>todo.conversationId===conversationId&&todo.title.includes('小满')))
  await assert.rejects(call('mcp.market.respond',{id:row.id,accept:true,offerId:'unit-converter',always:true}))
  assert.equal((await call('state')).data.conversations.find(c=>c.id===conversationId)?.directInstall,false)
  await assert.rejects(call('mcp.market.respond',{id:row.id,accept:true,weatherAccess:true}))
  assert.equal((await list()).weatherAccess,false)
  const installed=await respond(row.id,true)
  assert.equal(installed.status,'installed')
  assert.equal(installed.selected,clock)
  assert.equal(installed.decision,'manual')
  const state=await until(s=>s.messages.some(m=>m.text===expected&&m.agentId===agentId))
  assert.equal(state.messages.find(m=>m.text===expected)?.replyTo,state.messages.find(m=>m.text===question)?.id)
  assert.ok(!state.messages.some(m=>m.text.includes(purpose)))
  assert.ok(!state.todos.some(todo=>todo.conversationId===conversationId))
  const view=await list()
  assert.deepEqual(view.installed.map(item=>[item.actorId,item.offer.id,item.enabled]),[[agentId,clock,true]])
  assert.ok(view.installed[0].verifiedAt>=view.installed[0].installedAt)
  assert.equal(view.requests[0].id,row.id)
  assert.equal(view.requests[0].status,'installed')
  const initialChecks=checks.length
  assert.ok(initialChecks>0)
  const verified=checks.flatMap(c=>c.tools).find(t=>t.name==='world_time')
  assert.ok(verified?.description && verified.inputSchema.properties?.timezone)
  assert.ok(verified.output?.includes('UTC') && verified.permission)
  assert.equal(verified.effect,'read')
  assert.ok(Number.isSafeInteger(verified.id) && !('ref' in verified) && !('bindingRef' in verified))
  const models=(await history()).entries.filter(entry=>entry.kind==='model')
  assert.equal(models.length,comparisons.length+initialChecks)
  assert.ok(models.every(m=>m.version===initial.version+1&&m.model==='daily'&&m.status==='succeeded'))
  assert.doesNotMatch(JSON.stringify(models),/珊瑚礁|时区提示词|chat\.invalid/)
  await call('send',{conversationId,text:'请用同一工具复核一次。'})
  await until(s=>s.messages.filter(m=>m.text===expected&&m.agentId===agentId).length===2)
  assert.equal(comparisons.length,1)
  assert.ok(checks.length>initialChecks,'复用已安装工具仍要核对本轮适用性')
  assert.equal((await list()).requests.length,1)
  assert.equal(turns.length,8)
  for (const base of [0,4]) {
    assert.deepEqual(turns.slice(base,base+4).map(definitions),[
      ['find_tool'],['find_tool'],['find_tool','world_time'],['find_tool','world_time'],
    ])
    const summary=receipt(turns[base+1]).output[0]
    assert.equal(summary.name,'world_time')
    assert.equal(summary.service,'maxfo-addon-world-clock')
    assert.equal(summary.inputSchema,undefined)
    const loaded=receipt(turns[base+2]).output
    assert.equal(loaded.ref,summary.ref)
    assert.deepEqual(loaded.inputSchema,turns[base+2].tools![1].function.parameters)
    const result=receipt(turns[base+3])
    assert.equal(result.status,'succeeded')
    assert.equal(result.output.structuredContent.localTime,expected)
    assert.equal(result.output.structuredContent.evidence.provider,clock)
  }
})

for (const verification of ['unsuitable','malformed'] as const) {
  const description=verification==='unsuitable'?'能力不满足本轮需求':'核验没有返回有效结构'
  test('本机命中已安装时钟，'+description+'时不向执行者提供定义或执行入口', async t=>{
    const {call, until, create, turns, checks}=await fixture(t,verification)
    const {agentId,conversationId}=await create('小满')
    await call('mcp.market.install',{id:clock,actorId:agentId})
    const text=verification==='unsuitable'?'请列出上海时区规则历史变更。':question
    await call('send',{conversationId,text})
    const state=await until(s=>s.messages.some(m=>m.agentId===agentId&&m.status==='sent'))
    assert.ok(state.messages.some(m=>m.text===decline&&m.agentId===agentId))
    assert.ok(checks.some(c=>c.tools.some(tool=>tool.name==='world_time')))
    if (verification==='unsuitable') assert.ok(checks.some(c=>c.need.includes('历史')))
    assert.deepEqual(turns.map(definitions),[['find_tool'],['find_tool'],['find_tool']])
    assert.equal(turns[2].messages.at(-1)!.tool_call_id,'by-name')
    for (const turn of turns.slice(1)) {
      assert.doesNotMatch(JSON.stringify(receipt(turn)),/inputSchema|bindingRef|structuredContent/)
    }
    assert.ok(!turns.some(packet=>packet.messages.some(m=>m.tool_call_id==='convert')))
  })
}

test('同账号其他智能体的安装不能复用，拒绝后原智能体收到未安装回执且不能重复批准', async t=>{
  const {call, until, pending, respond, list, create, turns}=await fixture(t)
  const teammate=await create('小林')
  await call('mcp.market.install',{id:clock,actorId:teammate.agentId})
  const {agentId,conversationId}=await create('小满')
  await call('send',{conversationId,text:question})
  const row=await pending(conversationId)
  assert.equal(row.actorId,agentId)
  assert.equal((await respond(row.id,false)).status,'rejected')
  await until(s=>s.messages.some(m=>m.text===decline&&m.agentId===agentId))
  const result=receipt(turns[1])
  assert.deepEqual(result.output.matches,[])
  assert.match(result.output.notice,/拒绝|不同意/)
  assert.deepEqual(turns.map(definitions),[['find_tool'],['find_tool']])
  await assert.rejects(respond(row.id,true))
  const view=await list()
  assert.deepEqual(view.installed.map(item=>item.actorId),[teammate.agentId])
  assert.equal(view.requests[0].status,'rejected')
})

test('项目任务暂停会终止属于本次执行的安装申请，迟到的同意不会安装或继续执行', async t=>{
  const {call, until, pending, respond, list, create, turns}=await fixture(t)
  const {agentId}=await create('小满')
  const group=await call('create',{kind:'project',title:'活动安排',agentIds:[agentId]})
  const conversationId=group.data.activeId!
  await call('send',{conversationId,agentId,text:question})
  const row=await pending(conversationId)
  const task=(await call('state')).data.projects[0].tasks[0]
  assert.equal(task.status,'running')
  assert.equal(task.id,row.taskId)
  await call('project.pause',{conversationId,taskId:task.id})
  const paused=await until(s=>s.mcpRequests?.some(r=>r.id===row.id&&r.status==='cancelled'))
  assert.equal(paused.projects[0].tasks[0].status,'paused')
  await assert.rejects(respond(row.id,true))
  assert.deepEqual((await list()).installed,[])
  assert.equal(turns.length,1)
})

test('从天气推荐中改选其他模型只安装指定服务，未批准联网时不发出城市查询', async t=>{
  const {call, until, pending, list, create, choose, comparisons}=await fixture(t)
  const {conversationId}=await create('小满')
  choose('weather')
  await call('send',{conversationId,text:'帮我查一下广州明天天气。'})
  const row=await pending(conversationId)
  assert.equal(row.recommended,'open-meteo')
  assert.deepEqual(row.offers.map(o=>o.id).sort(),['open-meteo','open-meteo-gfs'])
  assert.doesNotMatch(JSON.stringify(comparisons),/广州/)
  const {result}=await call('mcp.market.respond',{id:row.id,accept:true,offerId:'open-meteo-gfs'})
  assert.equal((result as McpRequest).selected,'open-meteo-gfs')
  await until(s=>s.messages.some(m=>m.text===blocked))
  const view=await list()
  assert.equal(view.weatherAccess,false)
  assert.deepEqual(view.installed.map(i=>i.offer.id),['open-meteo-gfs'])
})

test('手动停用的工具不会因下一次查询自动启用或重新申请安装', async t=>{
  const {call, until, list, create, turns}=await fixture(t)
  const {agentId,conversationId}=await create('小满')
  await call('mcp.market.install',{id:clock,actorId:agentId})
  await call('mcp.market.change',{id:clock,actorId:agentId,action:'disable'})
  await call('send',{conversationId,text:question})
  await until(s=>s.messages.some(m=>m.text===decline))
  const view=await list()
  assert.deepEqual(view.installed.map(r=>[r.offer.id,r.enabled]),[[clock,false]])
  assert.ok(view.requests.every(r=>r.status==='unavailable'))
  assert.deepEqual(turns.map(definitions),[['find_tool'],['find_tool']])
})

test('私聊勾选以后直接安装只影响当前会话，同一智能体进项目仍先确认，取消授权后恢复逐项询问', async t=>{
  const {call, until, pending, respond, list, create, choose}=await fixture(t)
  const {conversationId,agentId}=await create('小满')
  const enabled=(state:AppState,id:string)=>!!state.conversations.find(c=>c.id===id)?.directInstall
  await call('send',{conversationId,text:question})
  const first=await pending(conversationId)
  const accepted=await call('mcp.market.respond',{id:first.id,accept:true,always:true})
  assert.equal(enabled(accepted.data,conversationId),true)
  await until(s=>s.messages.some(m=>m.text===expected))
  choose('units')
  await call('send',{conversationId,text:'3 英寸是多少厘米？'})
  const done=await until(s=>s.messages.some(m=>m.text==='7.62'))
  const auto=done.mcpRequests?.find(r=>r.selected==='unit-converter')
  assert.equal(auto?.conversationId,conversationId)
  assert.equal(auto?.status,'installed')
  assert.equal(auto?.decision,'scope')
  assert.equal(done.todos.some(t=>t.conversationId===conversationId),false)
  choose('weather')
  const group=await call('create',{kind:'project',title:'活动安排',agentIds:[agentId]})
  const project=group.data.activeId!
  assert.equal(enabled(group.data,project),false)
  assert.equal(enabled(group.data,conversationId),true)
  await call('send',{conversationId:project,agentId,text:'请查明天广州的天气。'})
  const other=await pending(project)
  assert.equal(other.actorId,agentId)
  assert.ok(other.taskId)
  await respond(other.id,false)
  await call('open',{conversationId})
  const restored=await call('mcp.market.scope',{conversationId,allow:false})
  assert.equal(enabled(restored.data,conversationId),false)
  await call('send',{conversationId,text:'请查明天广州的天气。'})
  const last=await pending(conversationId)
  assert.equal(last.taskId,undefined)
  assert.notEqual(last.id,other.id)
  await respond(last.id,false)
  assert.deepEqual((await list()).installed.map(r=>r.offer.id).sort(),['unit-converter',clock])
})

test('项目授权覆盖任务小群，原任务继续到候选稿，小群撤回后全项目恢复申请',async t=>{
  const {call, until, pending, respond, list, create, choose}=await fixture(t)
  const {agentId}=await create('小满')
  const group=await call('create',{kind:'project',title:'跨区会议',agentIds:[agentId]})
  const parentId=group.data.activeId!
  const child=await call('create',{kind:'task',title:'时差核对',parentId,agentIds:[agentId]})
  const conversationId=child.data.activeId!
  const {data}=await call('mcp.market.scope',{conversationId:parentId,allow:true})
  for (const id of [parentId,conversationId]) assert.equal(data.conversations.find(c=>c.id===id)?.directInstall,true)
  await call('send',{conversationId,agentId,text:question})
  const selected=(s:AppState)=>s.projects.find(p=>p.conversationId===conversationId)?.tasks[0]
  const done=await until(s=>selected(s)?.status==='submitted')
  const task=selected(done)!
  assert.equal(task.text,expected)
  const row=(await list()).requests[0]
  assert.equal(row.taskId,task.id)
  assert.equal(row.status,'installed')
  assert.equal(row.decision,'scope')
  const restored=await call('mcp.market.scope',{conversationId,allow:false})
  for (const id of [parentId,conversationId]) assert.equal(restored.data.conversations.find(c=>c.id===id)?.directInstall,false)
  choose('units')
  await call('send',{conversationId,agentId,text:'3 英寸是多少厘米？'})
  const next=await pending(conversationId)
  assert.equal(next.recommended,'unit-converter')
  assert.notEqual(next.taskId,task.id)
  await respond(next.id,false)
  assert.deepEqual((await list()).installed.map(r=>r.offer.id),[clock])
})

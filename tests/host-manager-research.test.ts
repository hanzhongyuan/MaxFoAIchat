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
import { defaultAgent } from '../src/shared/agent-templates.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import type { McpMarketView, McpOffer } from '../src/shared/mcp-market.ts'

const market = { title:'调研一下股市最近一周的走势，做一个分析报告', question:'请指定市场和基准指数。',
  answer:'A 股市场，以上证指数最近五个交易日为准。', query:'股票行情', provider:'market-index',
  tool:'index_week', args:{symbol:'000001'} }
const products = { title:'做一个类似我们的产品调研', question:'我们的产品解决什么问题？想比较哪些功能？',
  answer:'我们做的是人和 AI 共同协作的群聊工具，限 GitHub 开源同类，比较群内派工与成果审查。',
  query:'GitHub 开源项目', provider:'github-projects', tool:'search_projects', args:{topic:'ai-chat',limit:2} }
const plan='调研计划：先查同类产品，再比较群内派工和审查流程，最后写报告。'
const falseClaim='上证指数最近五个交易日上涨 9.87%，收于 5123.45 点，走势强劲。'
const blocked='未获联网授权，无法核实市场数据。'
// Synthetic post-close prices and project descriptions. Only upstream HTTP and the model are replaced.
function indexData(url:URL) {
  assert.equal(url.origin+url.pathname,'https://yunhq.sse.com.cn:32042/v1/sh1/dayk/000001')
  assert.deepEqual(Object.fromEntries(url.searchParams),{select:'date,close',begin:'-13',end:'-1'})
  const prices=[2980,2990,3000,3010,3020,3010,3000,3030,2990,3030,3020,3060]
  const kline=[11,14,15,16,17,18,21,22,23,24,25,28].map((day,i)=>[20261200+day,prices[i]])
  return Response.json({code:'000001',total:100,begin:88,end:100,kline})
}
function repositories(url:URL) {
  assert.equal(url.origin+url.pathname,'https://api.github.com/search/repositories')
  assert.deepEqual(Object.fromEntries(url.searchParams),
    {q:'topic:ai-chat is:public archived:false',sort:'stars',order:'desc',per_page:'20'})
  const items=[['group-chat','支持在群聊中向智能体派工'],['group-review','提供智能体成果审查队列']].map(([name,description],id)=>({
    id:id+1,private:false,fork:false,archived:false,disabled:false,full_name:'demo/'+name,name,description,
    html_url:'https://github.com/demo/'+name,homepage:null,license:{spdx_id:'MIT',name:'MIT License'},
    language:'TypeScript',stargazers_count:42-id,updated_at:'2026-01-06T00:00:00Z',pushed_at:'2026-01-05T02:00:00Z',
  }))
  return Response.json({total_count:items.length,incomplete_results:false,items})
}
type Message = {role:string,content:string,tool_call_id?:string}
function reply(content:string) {
  return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})
}
function invoke(id:string,name:string,args:object) {
  const call = {id,type:'function',function:{name,arguments:JSON.stringify(args)}}
  return Response.json({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[call]}}]})
}

type Scenario='normal'|'plan'|'incorrect'|'denied'|'fabricated'|'scope'
async function exercise(t:TestContext,c:typeof market|typeof products,scenario:Scenario='normal') {
  const denied=scenario==='denied'||scenario==='fabricated'
  const scoped=scenario==='scope'
  const rejected=scenario==='plan'?plan:scenario==='incorrect'?falseClaim:undefined
  const correction=c===market?'涨幅与行情回执不符，请重新查询并更正收盘点位和五日累计涨幅。':
    '请实际检索公开项目，给出比较结论和可核验的来源。'
  // Pin the post-close snapshot independently of the host date. Poll deadlines use performance.now().
  if(c===market)t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-28T09:00:00Z')})
  const root=process.platform==='win32'&&realpathSync.native(tmpdir()).length>100?join(process.cwd(),'.cache'):tmpdir()
  mkdirSync(root,{recursive:true})
  const dir=mkdtempDisposableSync(join(root,'research-'))
  const db=new SqliteStore()
  const config=installation(realpathSync.native(dir.path),'remote',randomBytes(32).toString('base64'))
  config.requireModelSetup=true
  config.managerReview=true
  let assignments=0, turns=0, report='', outside=false
  let comparisons=0, verified=false
  const reviews:string[]=[]
  const release=Promise.withResolvers<void>()
  const errors:unknown[]=[]
  const upstream=t.mock.method(globalThis,'fetch',async (input:Parameters<typeof fetch>[0])=>{
    const url=new URL(String(input))
    assert.ok(!denied&&!outside)
    return c===products?repositories(url):indexData(url)
  })
  config.modelPort={fetch:async(url,init)=>{
    try {
      assert.equal(String(url),'https://model.invalid/v1/chat/completions')
      const messages:Message[]=JSON.parse(String(init?.body)).messages
      const system=messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')
      const last=messages.at(-1)!
      if(system.includes('本轮只审核本任务的候选成果')){
        const {content,requirements,evidence}=JSON.parse(last.content)
        assert.ok(requirements.join('\n').includes(c.answer))
        reviews.push(content)
        if(denied||content===plan)assert.deepEqual(evidence,[])
        else assert.match(evidence.join('\n'),c===market?/上证指数.*3000.*3060.*2%/:/GitHub.*group-chat.*group-review/)
        if(content===rejected)return reply(JSON.stringify({decision:'revise',reason:correction}))
        assert.equal(content,denied?falseClaim:report)
        if(!denied)await release.promise
        return reply(JSON.stringify({decision:'deliver',reason:'范围、结论及其依据均已核对。'}))
      }
      if(system.includes('本轮只比较工具')){
        const offers:McpOffer[]=JSON.parse(last.content).offers
        const choice=offers.find(o=>o.installable&&o.id===c.provider&&o.tools.includes(c.tool))
        assert.ok(choice)
        comparisons++
        return reply(JSON.stringify({recommended:choice.id,reason:'只读查询明确的公开资料。'}))
      }
      if(system.includes('本轮只核验工具适用性')){
        const tools:{name:string,id:number}[]=JSON.parse(last.content).tools
        const allowed=tools.filter(row=>row.name===c.tool).map(row=>row.id)
        if(allowed.length)verified=true
        return reply(JSON.stringify({allowed,reason:c.query}))
      }
      if(system.includes('[[ASSIGN:')){
        assignments++
        assert.ok(last.content.includes(c.title))
        return reply('[[ASSIGN:1]]')
      }
      assert.ok(system.includes('[[NEEDS_INPUT]]'))
      if(last.role!=='tool'){
        assert.ok(messages.some(m=>m.content.includes(c.title)))
        if(outside)return invoke('discover','find_tool',{query:c.query})
        if(++turns===1) return reply('[[NEEDS_INPUT]]\n'+c.question)
        assert.ok(messages.some(m=>m.content.includes(c.answer)))
        if(scenario==='plan'&&turns===2)return reply('[[RESULT]]\n'+plan)
        if(rejected&&turns===3)assert.ok(messages.some(m=>m.content.includes(correction)))
        if(denied&&reviews.length)return reply('[[BLOCKED]]\n'+blocked)
        if(scenario==='fabricated')return reply('[[RESULT]]\n'+falseClaim)
        return invoke('discover','find_tool',{query:c.query})
      }
      const receipt=JSON.parse(last.content)
      if((denied||outside)&&last.tool_call_id==='read'){
        assert.equal(receipt.reason,'MCP_NETWORK_DENIED',last.content)
        if(outside)return reply('[[BLOCKED]]\n本项目未授权查询。')
        return reply('[[RESULT]]\n'+falseClaim)
      }
      assert.equal(receipt.status,'succeeded',last.content)
      if(last.tool_call_id==='discover'){
        const summary=Array.isArray(receipt.output)&&receipt.output.find((row:{name:string})=>row.name===c.tool)
        assert.ok(summary?.ref,last.content)
        return invoke('load','find_tool',{ref:summary.ref})
      }
      if(last.tool_call_id==='load')return invoke('read',c.tool,c.args)
      assert.equal(last.tool_call_id,'read')
      const data=receipt.output.structuredContent
      assert.equal(data?.evidence?.provider,c.provider,last.content)
      if(c===market){
        assert.deepEqual(data.daily.map((d:{close:number})=>d.close),[3030,2990,3030,3020,3060])
        assert.deepEqual([data.baseline.date,data.baseline.close,data.asOf,data.changePct],['2026-12-21',3000,'2026-12-28',2])
        if(scenario==='incorrect'&&turns===2)return reply('[[RESULT]]\n'+falseClaim)
        report='上证指数走势分析（'+data.daily[0].date+' 至 '+data.daily[4].date+'）\n'+
          '最近五个交易日自前收 3000 点升至 3060 点，累计上涨 '+data.changePct+'%。期内一度跌至 2990 点，随后回升至本周最高收盘位。仅据收盘价不能推断下周涨跌。来源：'+data.evidence.source
      }else{
        const [a,b]=data.projects
        assert.deepEqual([a.fullName,b.fullName],['demo/group-chat','demo/group-review'])
        report='同类开源产品调研\n'+a.url+' 的简介称'+a.description+'，'+b.url+' 的简介称'+b.description+
          '。前者侧重任务分派，后者侧重审查。建议我们的群聊将派工与审查串在同一任务内。范围仅限本次 GitHub 公开介绍，功能未经实测。'
      }
      return reply('[[RESULT]]\n'+report)
    } catch(error) {
      errors.push(error)
      return new Response(null,{status:400})
    }
  }}
  const session=new Session(config,createCloud(db))
  t.after(async()=>{release.resolve();try {await session.close()} finally {db.close();dir.remove()}})
  const call=async(action:string,input:Input={})=>(await session.call(action,
    action==='state'||action.startsWith('model.')?input:{requestId:randomUUID(),...input})).data
  await call('register',{username:'调研测试',password:randomUUID()})
  await call('model.configure',{model:{provider:'api',endpoint:'https://model.invalid/v1',model:'research',
    effort:'low',roles:['chat','manager']},apiKey:randomUUID()})
  const agent=defaultAgent('assistant')!
  const owned=await call('agent.create',{name:agent.name,role:agent.role,templateId:agent.id})
  const agentId=owned.conversations.find(r=>r.id===owned.activeId)!.agentIds[0]
  // Deliberately grant weather only in the negative cases. It cannot authorize research.
  const inventory=async()=>(await session.call('mcp.market.list',{})).result as McpMarketView
  await call('mcp.market.settings',{automatic:!scoped,onlineSearch:false,weatherAccess:denied,researchAccess:!denied&&!scoped})
  if(!scoped&&scenario!=='fabricated')await call('mcp.market.install',{id:c.provider,actorId:agentId})
  const group=await call('create',{kind:'project',title:'调研工作组',agentIds:[agentId]})
  const conversationId=group.activeId!
  const managerId=group.conversations.find(r=>r.id===conversationId)!.managerId
  assert.ok(managerId&&managerId!==agentId)
  if(scoped){
    const enabled=await call('mcp.market.scope',{conversationId,allow:true})
    assert.equal(enabled.conversations.find(r=>r.id===conversationId)?.directInstall,true)
    assert.deepEqual((await inventory()).installed,[])
  }
  const task=(s:AppState)=>s.projects.find(p=>p.conversationId===conversationId)?.tasks[0]
  async function until(check:(s:AppState)=>unknown){
    const end=performance.now()+12_000
    let state:AppState
    do {
      state=await call('state')
      if(errors.length) throw errors[0]
      if(scoped)assert.ok(!state.mcpRequests?.some(r=>r.status==='pending'))
      if(check(state))return state
      if(task(state)?.status==='failed')break
      await delay(25)
    } while(performance.now()<end)
    assert.fail(JSON.stringify({task:task(state),messages:state.messages.map(m=>m.text)}))
  }
  const sent=await call('send',{conversationId,text:c.title})
  const source=sent.messages.find(m=>m.mine&&m.text===c.title)!
  const asked=await until(s=>task(s)?.questionMessageId)
  const pending=task(asked)!
  assert.equal(pending.status,'awaitingReply')
  assert.equal(pending.assigneeId,agentId)
  const question=asked.messages.find(m=>m.id===pending.questionMessageId)!
  assert.deepEqual([question.agentId,question.text,question.replyTo],[agentId,c.question,source.id])
  assert.equal(assignments,1)
  assert.equal(reviews.length,0)
  assert.equal(upstream.mock.callCount(),0)
  const next=await call('send',{conversationId,text:c.answer,questionTaskId:pending.id,replyTo:question.id})
  const supplement=next.messages.find(m=>m.mine&&m.text===c.answer)!
  if(denied){
    const held=await until(s=>task(s)?.status==='failed'||task(s)?.managerReview?.state==='blocked'||task(s)?.status==='delivered')
    assert.deepEqual(reviews,[falseClaim])
    assert.equal(upstream.mock.callCount(),0)
    assert.equal(task(held)?.status,'failed')
    assert.equal(task(held)?.reason,blocked)
    assert.ok(!held.messages.some(m=>m.text.includes('9.87%')||m.text.includes('审核通过并交付')))
    return
  }
  const checking=await until(s=>!!report&&reviews.includes(report)&&task(s)?.managerReview?.state==='reviewing')
  assert.ok(!checking.messages.some(m=>m.text===report||m.text===plan||m.text.includes('9.87%')))
  assert.equal(task(checking)?.managerReview?.managerId,managerId)
  release.resolve()
  // Reports stay in task details. A short chat answer follows the user's public supplement.
  const done=await until(s=>task(s)?.status==='delivered'&&s.messages.some(m=>m.status==='sent'&&
    (c===market ? m.agentId===managerId&&/交付.*任务详情/.test(m.text) : m.text===report)))
  assert.deepEqual(done.projects.find(p=>p.conversationId===conversationId)?.tasks.map(t=>t.id),[pending.id])
  assert.equal(task(done)?.sourceMessageId,source.id)
  assert.equal(task(done)?.managerReview?.state,'delivered')
  assert.equal(task(done)?.text,report)
  assert.deepEqual(reviews,rejected?[rejected,report]:[report])
  assert.equal(upstream.mock.callCount(),scenario==='incorrect'?2:1)
  assert.equal(assignments,1)
  await call('open',{conversationId:owned.activeId})
  const reopened=await call('open',{conversationId})
  assert.equal(task(reopened)?.text,report)
  assert.ok(!reopened.messages.some(m=>m.text.includes('9.87%')))
  assert.deepEqual(reopened.messages.filter(m=>m.text===report||m.text===plan).map(m=>[m.agentId,m.replyTo,m.status,m.text]),
    c===market ? [] : [[agentId,supplement.id,'sent',report]])
  if(scoped){
    const view=await inventory()
    assert.deepEqual([view.automatic,view.onlineSearch,view.weatherAccess,view.researchAccess],[false,false,false,false])
    assert.deepEqual([comparisons,verified,turns],[1,true,2])
    assert.deepEqual(view.installed.map(i=>[i.actorId,i.offer.id,i.enabled,i.verifiedAt>=i.installedAt]),
      [[agentId,c.provider,true,true]])
    assert.deepEqual(view.requests.map(r=>[r.conversationId,r.taskId,r.actorId,r.selected,r.status,r.decision,r.deadline]),
      [[conversationId,pending.id,agentId,c.provider,'installed','scope',undefined]])
    // The same actor retains the installed tool in a second project, but not the first project's data access.
    outside=true
    const other=await call('create',{kind:'project',title:'未授权组',agentIds:[agentId]})
    const otherId=other.activeId!
    assert.equal(other.conversations.find(r=>r.id===otherId)?.directInstall,false)
    await call('send',{conversationId:otherId,agentId,text:c.title+'\n'+c.answer})
    const job=(s:AppState)=>s.projects.find(p=>p.conversationId===otherId)?.tasks[0]
    const refused=await until(s=>job(s)?.status==='failed')
    assert.equal(job(refused)?.reason,'本项目未授权查询。')
    assert.equal(upstream.mock.callCount(),1)
  }
}

test(market.title+' · 补充市场后核验行情，交付分析报告',t=>exercise(t,market))
test(products.title+' · 补充产品范围后检索公开项目，给出比较和来源',t=>exercise(t,products))
test('同类调研只交计划，管理员退回原执行者完成检索和比较',t=>exercise(t,products,'plan'))
test('执行者查到行情却错报涨幅，管理员依据回执退回，用户只收到修正版',t=>exercise(t,market,'incorrect'))
test('未授权行情查询，即使管理员误批也不能交付编造的股指涨幅',t=>exercise(t,market,'denied'))
test('执行者未查询就编造上证涨幅，管理员误批也不得交付',t=>exercise(t,market,'fabricated'))
test('仅本项目授权，自动核验并安装行情工具，当次完成报告，另一项目无权取数',t=>exercise(t,market,'scope'))
test('仅本项目授权，自动核验并安装项目检索工具，当次完成调研，另一项目无权取数',t=>exercise(t,products,'scope'))

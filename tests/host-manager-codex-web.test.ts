import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { codexEndpoint, installation } from '../src/host/config.ts'
import { createCodexAdapter } from '../src/host/local-codex.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { defaultAgent } from '../src/shared/agent-templates.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const title='调研与我们类似的人和 AI 协作群聊产品，比较群内派工和成果审核，给出结论和公开来源链接。'
const query='AI 聊天软件 竞品 功能 对比'
const sources=['https://example.org/chat','https://example.com/review']
const blocked='无法使用公开网页检索，尚未核实同类产品的功能。'
type Scenario={grant:'global'|'group'|'other'|'none',api?:boolean,revoke?:boolean,disabled?:boolean,roleInterruption?:'dispatch'|'tools'|'review',interruption?:'once'|'twice'|'off'|'unavailable'|'http'|'revoked'}
type Message={role:string,content:string,tool_call_id?:string}
function reply(content:string) {
  return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})
}
function invoke(id:string,name:string,args:object) {
  const call={id,type:'function',function:{name,arguments:JSON.stringify(args)}}
  return Response.json({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[call]}}]})
}

async function exercise(t:TestContext,{grant,api=false,revoke=false,disabled=false,interruption,roleInterruption}:Scenario) {
  // Refuse any accidental CLI/login probe or HTTP call outside the injected transports.
  const spawn=t.mock.method(childProcess,'spawn',()=>assert.fail('不得启动真实本机进程'))
  syncBuiltinESMExports()
  t.after(()=>{spawn.mock.restore();syncBuiltinESMExports();assert.equal(spawn.mock.callCount(),0)})
  const outbound=t.mock.method(globalThis,'fetch',async()=>assert.fail('不得访问外部服务'))
  const root=process.platform==='win32'&&realpathSync.native(tmpdir()).length>100?join(process.cwd(),'.cache'):tmpdir()
  mkdirSync(root,{recursive:true})
  const dir=mkdtempDisposableSync(join(root,'codex-web-'))
  const db=new SqliteStore()
  const config=installation(realpathSync.native(dir.path),'remote',randomBytes(32).toString('base64'))
  config.requireModelSetup=true
  config.managerReview=true
  const available=!api&&!disabled&&(grant==='global'||grant==='group')
  const deliver=available&&!revoke&&(!interruption||interruption==='once')
  const model=api?'api-research':'codex-research'
  const errors:unknown[]=[]
  const release=Promise.withResolvers<void>()
  const resume=Promise.withResolvers<void>()
  let checks=0,lookups=0,loads=0,searches=0,reviewed=0
  let generations=0, recoveryProbes=0, firstPayload='', decisionAttempts=0
  const lost=createCodexAdapter(async argv=>{
    assert.equal(argv[argv.indexOf('--web-search')+1],'disabled')
    return false
  })
  let codexProbes=0,codexTurns=0,apiTurns=0,report='',checkedAt=''
  const adapter=createCodexAdapter(async (argv,run)=>{
    assert.equal(argv[argv.indexOf('--web-search')+1],'live')
    assert.deepEqual(JSON.parse(run.input.split('\n').at(-1)!),{query})
    assert.ok(!run.input.includes(title))
    const text='甲平台支持群聊派工 '+sources[0]+'?utm_source=demo\n乙平台提供成果审核队列 '+sources[1]+'#details'
    const emit=(event:object)=>run.receive(JSON.stringify(event))
    emit({type:'thread.started'})
    emit({type:'turn.started'})
    // One repeated event, three distinct completed searches and two sources.
    for(const id of ['one','one','two','three'])emit({type:'item.completed',item:{type:'web_search',id,query}})
    emit({type:'item.completed',item:{type:'agent_message',text}})
    emit({type:'turn.completed'})
    return true
  })
  async function complete(init?:RequestInit) {
    try {
      const {messages,tools=[]}=JSON.parse(String(init?.body)) as {messages:Message[],tools?:{function:{name:string}}[]}
      const system=messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')
      const last=messages.at(-1)!
      const role = system.includes('本轮只审核本任务的候选成果') ? 'review'
        : system.includes('本轮只核验工具适用性') ? 'tools' : system.includes('[[ASSIGN:') ? 'dispatch' : undefined
      if(roleInterruption && role===roleInterruption){
        decisionAttempts++
        if(!firstPayload)firstPayload=String(init?.body)
        assert.equal(String(init?.body),firstPayload)
        if(decisionAttempts===1)return lost.complete(init!)
      }
      if(system.includes('本轮只审核本任务的候选成果')){
        const {content,evidence}=JSON.parse(last.content)
        assert.ok(deliver)
        assert.equal(content,report)
        assert.equal(evidence.length,1)
        assert.ok(checkedAt&&evidence[0].includes(checkedAt))
        assert.match(evidence[0],/本机 Codex .*完成 3 次联网搜索，返回 2 个公开来源链接，候选稿引用其中 2 个/)
        assert.ok(!evidence[0].includes(query))
        reviewed++
        await release.promise
        return reply(JSON.stringify({decision:'deliver',reason:'比较结论和两条引用已核对。'}))
      }
      if(system.includes('本轮只核验工具适用性')){
        const candidates:{name:string,id:number}[]=JSON.parse(last.content).tools
        const allowed=candidates.filter(row=>row.name==='web_search').map(row=>row.id)
        assert.equal(allowed.length,1)
        checks++
        return reply(JSON.stringify({allowed,reason:'同类产品的公开介绍可通过网页检索。'}))
      }
      if(system.includes('[[ASSIGN:'))return reply('[[ASSIGN:1]]')
      assert.ok(system.includes('[[NEEDS_INPUT]]'))
      const exposed=tools.some(row=>row.function.name==='web_search')
      if(last.role!=='tool'){
        assert.equal(exposed,false)
        assert.ok(messages.some(m=>m.content.includes(title)))
        assert.equal(/find_tool[^\n]*web_search/.test(system),available,'执行者收到的网页调研指引应与权限一致')
        if(!api&&!disabled&&!available)assert.ok(system.includes('公开网页调研未获授权'))
        lookups++
        return invoke('discover','find_tool',{query:'web_search',...(!available&&{service:'maxfo.web'})})
      }
      const receipt=JSON.parse(last.content)
      if(last.tool_call_id==='discover'){
        assert.equal(receipt.status,'succeeded',last.content)
        if(!available){
          assert.deepEqual(receipt.output,[])
          assert.equal(exposed,false)
          return reply('[[BLOCKED]]\n'+blocked)
        }
        const summary=receipt.output.find((row:{name:string})=>row.name==='web_search')
        assert.ok(summary?.ref,last.content)
        return invoke('load','find_tool',{ref:summary.ref})
      }
      if(last.tool_call_id==='load'){
        assert.equal(receipt.status,'succeeded',last.content)
        assert.equal(exposed,true)
        loads++
        if(revoke)await resume.promise
        return invoke('search','web_search',{query})
      }
      assert.equal(last.tool_call_id,'search')
      if(revoke){
        assert.equal(receipt.reason,'DENIED',last.content)
        return reply('[[BLOCKED]]\n'+blocked)
      }
      assert.equal(receipt.status,'succeeded',last.content)
      const data=receipt.output
      if(interruption){
        generations++
        if(!firstPayload)firstPayload=String(init?.body)
        assert.equal(String(init?.body),firstPayload)
        assert.equal(searches,1)
        if(interruption==='http')return Response.json({error:{code:'codex_incomplete'}},{status:502})
        if(interruption!=='once'||generations===1)return lost.complete(init!)
      }
      checkedAt=data.checkedAt
      assert.ok(Number.isFinite(Date.parse(checkedAt)))
      assert.equal(data.searches,3)
      assert.deepEqual(data.sources,sources)
      assert.match(data.content[0].text,/实际搜索 3 次[\s\S]*甲平台支持群聊派工[\s\S]*乙平台提供成果审核队列/)
      report='同类产品调研\n甲平台侧重群聊派工（'+data.sources[0]+'），乙平台侧重成果审核（'+data.sources[1]+
        '）。建议把派工与审核放进同一任务，减少切换。仅基于公开介绍，功能未经实测。'
      return reply('[[RESULT]]\n'+report)
    } catch(error) {
      errors.push(error)
      return new Response(null,{status:400})
    }
  }
  config.modelPort={
    fetch:async(url,init)=>{
      apiTurns++
      assert.equal(String(url),'https://model.invalid/v1/chat/completions')
      return complete(init)
    },
    codexAvailable:async()=>{
      codexProbes++
      if(generations){
        recoveryProbes++
        if(interruption==='revoked')await resume.promise
        return interruption!=='unavailable'
      }
      return true
    },
    codexCompletion:async init=>{codexTurns++;return complete(init)},
    webSearch:async input=>{
      searches++
      assert.deepEqual(Object.keys(input).sort(),['effort','model','query','signal'])
      assert.deepEqual([input.model,input.effort,input.query,input.signal.aborted],[model,'high',query,false])
      return adapter.webSearch(input)
    },
  }
  const session=new Session(config,createCloud(db))
  t.after(async()=>{
    release.resolve()
    resume.resolve()
    try {await session.close()} finally {db.close();dir.remove()}
    assert.equal(outbound.mock.callCount(),0)
    assert.equal(searches,available&&!revoke?1:0)
    if(api)assert.equal(codexProbes,0)
    assert.equal(api?codexTurns:apiTurns,0)
  })
  const call=async(action:string,input:Input={})=>(await session.call(action,
    action==='state'||action.startsWith('model.')?input:{requestId:randomUUID(),...input})).data
  await call('register',{username:'公开调研测试',password:randomUUID()})
  await call('model.configure',{model:{provider:api?'api':'codex',endpoint:api?'https://model.invalid/v1':codexEndpoint,
    model,effort:'high',roles:['chat','manager']},...(api&&{apiKey:randomUUID()})})
  if(interruption==='off')await call('settings.customize',{expected:{},customization:{autoRegenerate:false},interactive:true})
  const agent=defaultAgent('assistant')!
  const owned=await call('agent.create',{name:agent.name,role:agent.role,templateId:agent.id,
    ...(disabled&&{profile:{capabilities:{'tool:web_search':false}}})})
  const agentId=owned.conversations.find(r=>r.id===owned.activeId)!.agentIds[0]
  const authorize=(researchAccess:boolean)=>call('mcp.market.settings',{automatic:false,onlineSearch:false,weatherAccess:true,researchAccess})
  assert.equal(owned.mcpResearchAccess,false)
  if(grant==='global')assert.equal((await authorize(true)).mcpResearchAccess,true)
  const scope=async(conversationId:string,allow:boolean)=>{
    const changed=await call('mcp.market.scope',{conversationId,allow})
    assert.equal(changed.conversations.find(c=>c.id===conversationId)?.directInstall,allow)
    assert.equal(changed.mcpResearchAccess,false)
  }
  if(grant==='other'){
    const other=await call('create',{kind:'project',title:'另一项目',agentIds:[agentId]})
    await scope(other.activeId!,true)
  }
  const group=await call('create',{kind:'project',title:'产品调研组',agentIds:[agentId]})
  const conversationId=group.activeId!
  assert.ok(!group.conversations.find(r=>r.id===conversationId)!.directInstall)
  if(grant==='group')await scope(conversationId,true)
  const managerId=group.conversations.find(r=>r.id===conversationId)!.managerId
  assert.ok(managerId&&managerId!==agentId)
  const task=(s:AppState)=>s.projects.find(p=>p.conversationId===conversationId)?.tasks[0]
  async function until(check:(s:AppState)=>unknown){
    const end=performance.now()+12_000
    let state:AppState
    do {
      state=await call('state')
      if(errors.length)throw errors[0]
      if(check(state))return state
      if(task(state)?.status==='failed'||task(state)?.status==='delivered')break
      await delay(25)
    } while(performance.now()<end)
    assert.fail(JSON.stringify({task:task(state),messages:state.messages.map(m=>m.text),checks,lookups,loads,searches}))
  }
  const sent=await call('send',{conversationId,text:title,...(roleInterruption!=='dispatch'&&{agentId})})
  const source=sent.messages.find(m=>m.mine&&m.text===title)!
  if(revoke){
    await until(()=>loads===1)
    assert.equal(searches,0)
    if(grant==='group')await scope(conversationId,false)
    else assert.equal((await authorize(false)).mcpResearchAccess,false)
    resume.resolve()
  }
  if(interruption==='revoked'){
    await until(()=>recoveryProbes===1)
    await scope(conversationId,false)
    resume.resolve()
  }
  if(deliver){
    const held=await until(s=>reviewed===1&&task(s)?.managerReview?.state==='reviewing')
    assert.ok(report&&sources.every(url=>report.includes(url)))
    assert.equal(task(held)?.managerReview?.managerId,managerId)
    assert.ok(!held.messages.some(m=>m.text===report))
    release.resolve()
  }
  const done=await until(s=>task(s)?.status===(deliver?'delivered':'failed'))
  const result=task(done)!
  assert.equal(result.assigneeId,agentId)
  assert.equal(result.sourceMessageId,source.id)
  if(interruption){
    const replaced=interruption==='once'||interruption==='twice'
    assert.equal(generations,replaced?2:1)
    assert.equal(recoveryProbes,['off','http'].includes(interruption)?0:1)
    assert.equal(done.records.filter(r=>r.status.includes('可能重复计费')).length,replaced?1:0)
    if(interruption==='twice')assert.match(result.reason!,/重复计费/)
  }
  if(roleInterruption){
    assert.equal(decisionAttempts,2)
    assert.equal(searches,1)
    assert.equal(done.records.filter(r=>r.status.includes('可能重复计费')).length,1)
  }
  assert.equal(lookups,1)
  assert.equal(checks,available?1:0)
  assert.equal(loads,available?1:0)
  assert.ok((api?apiTurns:codexTurns)>0)
  if(deliver){
    assert.equal(result.managerReview?.state,'delivered')
    assert.equal(result.text,report)
    assert.equal(reviewed,1)
  }else{
    assert.equal(reviewed,0)
    assert.ok(!done.messages.some(m=>m.text.includes('审核通过并交付')))
    if(interruption)assert.ok(result.reason)
    else if(revoke)assert.match(result.reason??'',/授权|权限|无法使用公开网页检索/)
    else assert.equal(result.reason,blocked)
  }
}

for(const roleInterruption of ['dispatch','tools','review'] as const){
  test('项目决策本机模型中断后自动恢复一次，不重复派工、检索或交付 · '+roleInterruption,t=>
    exercise(t,{grant:'group',roleInterruption}))
}

for(const interruption of ['once','twice','off','unavailable','http','revoked'] as const){
  test('本机 Codex 项目查询后生成中断，单次恢复不重放检索 · '+interruption,t=>
    exercise(t,{grant:'group',interruption}))
}

test('本机 Codex 执行群内同类产品调研，管理员核验搜索次数与引用后交付',t=>exercise(t,{grant:'global'}))
test('API 模型即使开启调研授权也不能发现或调用本机 Codex',t=>exercise(t,{grant:'global',api:true}))
test('API 模型即使开启本群自动安装并使用也不能调用本机 Codex',t=>exercise(t,{grant:'group',api:true}))
test('本机 Codex 未开启调研授权时不能发现或调用网页检索',t=>exercise(t,{grant:'none'}))
test('加载 web_search 后撤销调研授权，旧调用不能发起检索',t=>exercise(t,{grant:'global',revoke:true}))
test('仅本群授权自动安装并使用时，Codex 调研经管理员审核交付，不改变全局授权',t=>exercise(t,{grant:'group'}))
test('加载 web_search 后撤销本群授权，不再发起检索',t=>exercise(t,{grant:'group',revoke:true}))
test('群内自动安装和使用授权不覆盖执行者已关闭的网页调研能力',t=>exercise(t,{grant:'group',disabled:true}))
test('同一执行者在另一项目的安装授权不能带入当前群',t=>exercise(t,{grant:'other'}))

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

const question = '查询一下广州明天的天气，直接在本群回复我'
const excuse = '天气已经查到了，但当前没有群聊消息发送功能，因此我无法直接回复到「弱智群」，也没有发送成功的回执。'
const forecast = '广州明天小雨，12 至 18 摄氏度，最高降水概率 63%。出门建议带伞。数据来源 Open-Meteo。'
const unverified = '已经由现场人员独立确认。'
const removeClaim = '只删除未经证实的现场确认说法，保留已核实的天气数据与来源。'
const denied = '天气数据访问尚未获准，未取得广州明天的天气。'
const correction = '请直接提交广州明天的天气、气温、降水概率和来源，不需要自行发送群消息。'
const approve = JSON.stringify({decision:'deliver',reason:'给出了广州明天的天气、温度、降水概率和来源。'})
const revise = JSON.stringify({decision:'revise',reason:correction})
const clarify = JSON.stringify({decision:'clarify',reason:'是否可以授予发送群聊消息的权限？'})
type Packet = { messages: {role:string, content:string, tool_call_id?:string}[] }
type Review = {content:string, evidence:string[], reply:(value:string|number)=>void}
type Scenario = 'normal'|'named'|'typed'|'revision'|'retry'|'wrongApproval'|'mixed'|'blocked'|'permission'|'denied'|'reuse'
function textReply(content:string) {
  return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})
}
function invoke(id:string,name:string,args:object) {
  const call = {id,type:'function',function:{name,arguments:JSON.stringify(args)}}
  return Response.json({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[call]}}]})
}

async function fixture(t:TestContext, scenario:Scenario) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root,{recursive:true})
  const dir = mkdtempDisposableSync(join(root,'weather-review-'))
  const db = new SqliteStore()
  const upstream:string[] = []
  const now = Date.now()
  const date = (days:number) => new Date(now+(days*24+8)*3600000).toISOString().slice(0,10)
  const readings:number[] = []
  // Only the weather remotes and model responses are simulated. All messages,
  // tool discovery, MCP authorization, task versions and reviews go through Session.
  t.mock.method(globalThis,'fetch',async (input:Parameters<typeof fetch>[0])=>{
    const url=new URL(String(input))
    upstream.push(url.origin+url.pathname)
    if (url.origin+url.pathname==='https://geocoding-api.open-meteo.com/v1/search' &&
      url.searchParams.get('name')==='广州') {
      return Response.json({results:[{name:'广州',admin1:'广东省',country:'中国',country_code:'CN',
        latitude:23.1291,longitude:113.2644}]})
    }
    if (url.origin+url.pathname!=='https://api.open-meteo.com/v1/forecast' ||
      url.searchParams.get('latitude')!=='23.1291' || url.searchParams.get('longitude')!=='113.2644') {
      throw new Error('未预期的网络请求')
    }
    // This observation is absent from the worker's draft. It changes on rework
    // and stays fixed when the manager alone retries the same review.
    readings.push(16.5+readings.length)
    return Response.json({timezone:'Asia/Shanghai',
      current:{time:date(0)+'T10:00',weather_code:2,temperature_2m:readings.at(-1),wind_speed_10m:8},
      daily:{time:[date(0),date(1)],weather_code:[2,61],temperature_2m_max:[20.5,18],
        temperature_2m_min:[11,12],precipitation_probability_max:[0,63]}})
  })
  const config = installation(realpathSync.native(dir.path),'remote',randomBytes(32).toString('base64'))
  config.requireModelSetup=true
  config.managerReview=true
  const reviews:Review[]=[]
  const workerPrompts:string[]=[]
  const assignments:string[]=[]
  const drafts:string[]=[]
  const issues:string[]=[]
  config.modelPort={fetch:async(url,init)=>{
    try {
      assert.equal(String(url),'https://weather-model.invalid/v1/chat/completions')
      const {messages}=JSON.parse(String(init?.body)) as Packet
      const last=messages.at(-1)!
      const system=messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')
      if (system.includes('本轮只审核本任务的候选成果')) {
        const {content,evidence}=JSON.parse(last.content)
        const gate=Promise.withResolvers<string|number>()
        reviews.push({content,evidence,reply:gate.resolve})
        const timeout=setTimeout(()=>gate.resolve(503),20_000)
        const value=await gate.promise.finally(()=>clearTimeout(timeout))
        return typeof value==='number'?new Response(null,{status:value}):textReply(value)
      }
      if (system.includes('本轮只核验工具适用性')) {
        const {tools}=JSON.parse(last.content) as {tools:{name:string,id:number}[]}
        const allowed=tools.filter(row=>row.name==='weather_forecast').map(row=>row.id)
        return textReply(JSON.stringify({allowed,reason:'可按城市查询指定日期的天气预报。'}))
      }
      if (system.includes('[[ASSIGN:')) {
        assignments.push(system)
        assert.ok(system.includes('小满'))
        return textReply('[[ASSIGN:1]]')
      }
      if (!system.includes('[[NEEDS_INPUT]]')) throw new Error('未识别的模型调用')
      if (last.role!=='tool') {
        workerPrompts.push(system)
        assert.ok(messages.some(m=>m.content.includes(question)))
        if (scenario==='reuse' && drafts.length) {
          const prompt=messages.filter(m=>m.role==='user').map(m=>m.content).join('\n')
          assert.ok(prompt.includes(removeClaim)&&prompt.includes(drafts[0]))
          const receipt=reviews[0].evidence[0].replace(/^本稿查询。/u,'')
          assert.ok(prompt.split('已核验的前稿工具回执')[1]?.includes(receipt),
            '补做提示应包含管理员核过的原始摘要，含旧稿未写的当前温度和风速')
          const fixed=drafts[0].replace(unverified,'')
          drafts.push(fixed)
          return textReply('[[RESULT]]\n'+fixed)
        }
        return invoke('discover','find_tool',{query:'天气预报'})
      }
      const receipt=JSON.parse(last.content)
      if (scenario==='denied' && (receipt.reason==='MCP_NETWORK_DENIED'||receipt.output?.notice?.includes('天气数据'))) {
        return textReply('[[BLOCKED]]\n'+denied)
      }
      if (last.tool_call_id==='discover') {
        const summary=receipt.output.find((item:{name:string})=>item.name==='weather_forecast')
        assert.ok(summary?.ref)
        return invoke('load','find_tool',{ref:summary.ref})
      }
      if (last.tool_call_id==='load') return invoke('weather','weather_forecast',{city:'广州',day:'tomorrow'})
      assert.equal(last.tool_call_id,'weather')
      assert.equal(receipt.status,'succeeded')
      const data=receipt.output.structuredContent
      assert.equal(data.evidence.provider,'open-meteo')
      assert.equal(data.current.temperatureC,readings.at(-1))
      assert.equal(data.daily.length,1)
      const [tomorrow]=data.daily
      assert.deepEqual([tomorrow.condition,tomorrow.minC,tomorrow.maxC,tomorrow.precipitationProbabilityMax],
        ['小雨',12,18,63])
      const first=drafts.length===0
      const bad=first && ['revision','wrongApproval','blocked','permission'].includes(scenario)
      const draft=first&&scenario==='reuse'?forecast+unverified:
        first&&scenario==='mixed'?forecast+'\n'+excuse:bad?excuse:forecast
      drafts.push(draft)
      const marker=first&&scenario==='blocked'?'[[BLOCKED]]':
        first&&scenario==='permission'?'[[NEEDS_INPUT]]':'[[RESULT]]'
      return textReply(marker+'\n'+draft)
    } catch (error) {
      issues.push(String(error))
      return new Response(null,{status:400})
    }
  }}
  const cloud=createCloud(db)
  const login={username:'天气联测',password:randomUUID()}
  let session=new Session(config,cloud)
  t.after(async()=>{
    for(const review of reviews)review.reply(503)
    try {await session.close()} finally {db.close();dir.remove()}
  })
  const call=async(action:string,input:Input={})=>(await session.call(action,
    action==='state'||action.startsWith('model.')?input:{requestId:randomUUID(),...input})).data
  await call('register',login)
  await call('model.configure',{model:{provider:'api',endpoint:'https://weather-model.invalid/v1',model:'forecast',
    effort:'low',roles:['chat','manager']},apiKey:randomUUID()})
  const agent=defaultAgent('assistant')!
  const owned=await call('agent.create',{name:agent.name,role:agent.role,templateId:agent.id})
  const agentId=owned.conversations.find(r=>r.id===owned.activeId)!.agentIds[0]
  await call('mcp.market.settings',{automatic:true,onlineSearch:false,weatherAccess:scenario!=='denied'})
  await call('mcp.market.install',{id:'open-meteo',actorId:agentId})
  const group=await call('create',{kind:'project',title:'弱智群',agentIds:[agentId]})
  const conversationId=group.activeId!
  const room=group.conversations.find(r=>r.id===conversationId)!
  assert.deepEqual(room.memberIds,[group.session!.accountId])
  assert.deepEqual(upstream,[])
  const task=(s:AppState)=>s.projects.find(p=>p.conversationId===conversationId)?.tasks[0]
  const userText=scenario==='typed'?'小满，'+question:question
  const sent=await call('send',{conversationId,text:userText,...(scenario==='named'&&{agentId})})
  const source=sent.messages.find(m=>m.mine&&m.text===userText)!
  assert.ok(source?.id)
  async function restart() {
    await session.close()
    session=new Session(config,cloud)
    await call('login',login)
    const restored=await call('open',{conversationId})
    assert.equal(task(restored)?.managerReview?.state,'blocked')
    assert.equal(task(restored)?.sourceMessageId,source.id)
  }
  async function until(test:(s:AppState)=>unknown) {
    const end=Date.now()+12_000
    let state:AppState
    do {
      state=await call('state')
      assert.deepEqual(issues,[])
      if (test(state))return state
      if (task(state)?.status==='failed' || state.messages.some(m=>m.text.includes('无法直接回复'))) break
      await delay(25)
    } while (Date.now()<end)
    assert.fail(JSON.stringify({scenario,drafts,reviews:reviews.length,queries:upstream.length,
      status:task(state)?.status,reason:task(state)?.reason,review:task(state)?.managerReview,
      messages:state.messages.map(m=>m.text)}))
  }
  async function review(attempt:number,content:string) {
    const state=await until(s=>reviews.length>=attempt&&task(s)?.managerReview?.state==='reviewing')
    assert.equal(task(state)?.managerReview?.attempt,attempt)
    assert.equal(task(state)?.managerReview?.managerId,room.managerId)
    assert.equal(task(state)?.assigneeId,agentId)
    assert.equal(task(state)?.sourceMessageId,source.id)
    const current=reviews[attempt-1]
    assert.equal(current.content,content)
    assert.ok(Array.isArray(current.evidence))
    const evidence=current.evidence.join('\n')
    assert.doesNotMatch(evidence,/23\.1291|113\.2644|https?:\/\/|weather_forecast|latitude|longitude/u)
    assert.equal(current.evidence.length,1,'每次审核都应收到本次已核实的天气回执，包括误报缺少发信工具的首稿')
    assert.ok(evidence.includes('Open-Meteo')&&evidence.includes('广州'))
    assert.ok(!content.includes(String(readings.at(-1))))
    assert.ok(evidence.includes(readings.at(-1)+' °C')&&evidence.includes('8 km/h'))
    assert.ok(evidence.includes(date(1)+' 小雨')&&evidence.includes('12 至 18 °C')&&evidence.includes('63%'))
    for (const older of readings.slice(0,-1)) assert.ok(!evidence.includes(older+' °C'))
    assert.ok(!state.messages.some(m=>m.text===forecast||m.text.includes('无法直接回复')))
    return current.reply
  }
  async function delivered() {
    const done=await until(s=>task(s)?.status==='delivered'&&s.messages.some(m=>m.text===forecast&&m.status==='sent'))
    assert.equal(task(done)?.text,forecast)
    assert.equal(task(done)?.managerReview?.state,'delivered')
    const answers=done.messages.filter(m=>m.text===forecast)
    assert.equal(answers.length,1)
    assert.deepEqual([answers[0].agentId,answers[0].conversationId,answers[0].replyTo],[agentId,conversationId,source.id])
    await call('open',{conversationId:owned.activeId})
    const reopened=await call('open',{conversationId})
    assert.deepEqual(reopened.messages.filter(m=>m.text===forecast).map(m=>[m.id,m.status,m.replyTo]),
      [[answers[0].id,'sent',source.id]])
    assert.ok(!done.messages.some(m=>m.text.includes('无法直接回复')||m.text.includes('没有群聊消息发送功能')))
    assert.equal(assignments.length,scenario==='named'?0:1)
    assert.equal(workerPrompts.length,drafts.length)
    if (scenario==='reuse') assert.ok(!done.messages.some(m=>m.text.includes(unverified)))
    const lookup=['https://geocoding-api.open-meteo.com/v1/search','https://api.open-meteo.com/v1/forecast']
    assert.deepEqual(upstream,scenario==='reuse'?lookup:drafts.flatMap(()=>lookup))
  }
  return {call,conversationId,until,task,review,delivered,drafts,workerPrompts,upstream,reviews,restart}
}

for(const scenario of ['normal','named','typed'] as const) {
  test('明确本群天气问答，'+(scenario==='named'?'点名小满':scenario==='typed'?'直接打字叫小满':'管理员派工')+'审核后由小满引用原消息发出预报',async t=>{
    const {review,delivered,drafts}=await fixture(t,scenario)
    const answer=await review(1,forecast)
    answer(approve)
    await delivered()
    assert.deepEqual(drafts,[forecast])
  })
}

test('天气执行模型在系统说明中明确看到由客户端发送本群消息',async t=>{
  const {review,workerPrompts}=await fixture(t,'normal')
  const answer=await review(1,forecast)
  answer(approve)
  assert.match(workerPrompts[0],/本群的消息由客户端发送/)
})

for(const [scenario,description] of [
  ['revision','管理员正确退回'],['wrongApproval','管理员误判通过仍应退回'],['blocked','仅因没有本群发信工具报受阻也要送审'],
  ['mixed','有真实天气数据但附带无法发送说明仍应退回'],
  ['permission','执行者和管理员误认为需用户开通群发权限时也应自动退回'],
] as const) {
  test('天气已经查到却声称无法回复，'+description+'，小满补做后只发送修正版',async t=>{
    const {review,delivered,drafts}=await fixture(t,scenario)
    const draft=scenario==='mixed'?forecast+'\n'+excuse:excuse
    const first=await review(1,draft)
    first(scenario==='permission'?clarify:scenario==='wrongApproval'||scenario==='mixed'?approve:revise)
    const second=await review(2,forecast)
    second(approve)
    await delivered()
    assert.deepEqual(drafts,[draft,forecast])
  })
}

test('只删未核实的措辞时小满复用前稿天气回执，管理员二审后只发修正版，不重查地名和天气',async t=>{
  const {review,delivered,drafts,upstream,reviews}=await fixture(t,'reuse')
  const first=await review(1,forecast+unverified)
  assert.equal(upstream.length,2)
  first(JSON.stringify({decision:'revise',reason:removeClaim}))
  const second=await review(2,forecast)
  const receipt=reviews[0].evidence[0].replace(/^本稿查询。/u,'')
  assert.match(reviews[1].evidence[0],/^本任务前 1 稿/u)
  assert.ok(reviews[1].evidence[0].endsWith(receipt))
  second(approve)
  await delivered()
  assert.deepEqual(drafts,[forecast+unverified,forecast])
  assert.equal(reviews.length,2)
})

test('真正缺少天气联网授权时停止查询，不能当成回群措辞问题送审和交付',async t=>{
  const {task,until,drafts,upstream,reviews}=await fixture(t,'denied')
  const state=await until(s=>task(s)?.status==='failed')
  assert.equal(task(state)?.reason,denied)
  assert.equal(task(state)?.managerReview,undefined)
  assert.deepEqual(drafts,[])
  assert.deepEqual(upstream,[])
  assert.deepEqual(reviews,[])
  assert.ok(!state.messages.some(m=>m.text===forecast))
})

for (const reopen of [false,true]) {
  test('天气审核服务暂时失败，'+(reopen?'重新登录后':'原窗口')+'重审通过只回群一次，不重复查询天气',async t=>{
    const {review,call,until,conversationId,task,delivered,drafts,restart}=await fixture(t,'retry')
    const first=await review(1,forecast)
    first(503)
    const state=await until(s=>task(s)?.managerReview?.state==='blocked')
    const held=task(state)!
    assert.ok(held.managerReview?.retryable)
    assert.ok(!state.messages.some(m=>m.text===forecast))
    if(reopen)await restart()
    await call('project.retryReview',{conversationId,taskId:held.id,version:held.version})
    const second=await review(2,forecast)
    second(approve)
    await delivered()
    assert.deepEqual(drafts,[forecast])
  })
}

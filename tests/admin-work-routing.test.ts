import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mayOfferWorkers } from '../src/app/automation/manager-intent.ts'
import type { ManagerAnswer } from '../src/app/automation/contracts.ts'
import { managerAnswers } from '../src/host/manager-answer.ts'
import { McpMarket } from '../src/host/mcp-market/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'

const worker = {id:'local-worker-id',name:'小满',role:'通用助手',abilities:['调研','天气预报']}
const products = '做一个类似我们的产品调研'
test('分别调用和分别安排不会被当成别调用、别安排',()=>{
  for(const request of ['请分别调用两个工具','请分别安排采购和验收','请分别再查一次']) assert.ok(mayOfferWorkers(request,false))
  for(const request of ['请别调用工具','先别安排其他人','现在别再派工','请不要分别安排，只讨论']) assert.ok(!mayOfferWorkers(request,false))
})

const stocks = '调研一下股市最近一周的走势，做一个分析报告'

function fixture(t:TestContext,withTools=false) {
  const store = new SqliteStore()
  const network=t.mock.method(globalThis,'fetch',async()=>{throw new Error('禁止真实联网')})
  const settings:Settings = {workspace:process.cwd(),notifications:false,retryCount:0,retentionDays:7,skillDepth:1,
    model:{provider:'local',endpoint:'http://localhost:11434/v1',model:'reviewer',effort:'low',roles:['chat']}}
  const calls:{role:string,content:string}[][] = []
  const replies:(string|Response|(()=>string))[] = []
  const signal = new AbortController().signal
  const access={valid:true}
  const market=withTools?new McpMarket(store,{
    accountId:'owner', deviceId:'device',settings:()=>settings,online:()=>true,managerRoom:()=>'room',
    agents:()=>[{id:'manager',name:'管理员',ownerId:'owner',ownerName:'本人',role:'管理员',shared:false,manager:true}],
    modelPort:{fetch:async()=>Response.json({choices:[{finish_reason:'stop',
      message:{role:'assistant',content:JSON.stringify({allowed:[1],reason:'统计文本长度。'})}}]})},
  }):undefined
  t.after(()=>{market?.close();store.close();assert.equal(network.mock.callCount(),0)})
  const manager = managerAnswers(store,{
    settings:()=>settings, signal,market, canRun:()=>access.valid, authorize:async()=>true,
    port:{fetch:async(_,init)=>{
      calls.push(JSON.parse(String(init?.body)).messages)
      const next=replies.shift()
      const content=typeof next==='function'?next():next
      return content instanceof Response?content:Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
    }},
  })
  const ask = (text:string, candidates?:ManagerAnswer['candidates'], history:ManagerAnswer['history']=[],messageId='q'+calls.length) =>
    manager.answer({conversationId:'room',managerId:'manager',messageId,
      current:()=>true,signal,text,candidates,history})
  return {ask,calls,replies,access}
}

test('缺调研对象、市场或城市时，管理员模型收到优先派原话、让执行者在原任务内追问的规则',async t=>{
  const {ask,calls,replies}=fixture(t)
  for (const text of [products,stocks,'帮我查明天的天气']) {
    replies.push('[[ASSIGN:1]]')
    const before=calls.length
    assert.deepEqual(await ask(text,[worker]),{assigneeId:worker.id})
    assert.equal(calls.length,before+1)
    const [system,question]=calls[before]
    assert.equal(system.role,'system')
    assert.match(system.content,/有合适的执行者.*优先按原话派工.*执行者在原任务内追问/)
    assert.match(system.content,/产品定位或比较对象.*市场或基准指数.*城市/)
    assert.match(system.content,/分析报告.*一名执行者/)
    assert.doesNotMatch(system.content,/足以独立执行|需要多步分工时先澄清|local-worker-id/)
    assert.deepEqual(question,{role:'user',content:text})
  }
})

test('复核沿用同一规则，补充信息、无候选或未获派工权限时不鼓励另建任务',async t=>{
  const {ask,calls,replies}=fixture(t)
  replies.push('我没有联网工具。','[[ASSIGN:1]]')
  assert.deepEqual(await ask(stocks,[worker]),{assigneeId:worker.id})
  assert.equal(calls.length,2)
  assert.match(calls[1][0].content,/优先按原话派工.*执行者在原任务内追问/)
  assert.equal(calls[1].at(-1)?.content,stocks)

  const history:ManagerAnswer['history']=[{role:'user',content:stocks},{role:'assistant',content:'哪个市场？'}]
  replies.push('已了解市场范围。','请添加合适成员。','请群主确认。')
  assert.equal(await ask('A 股',[worker],history),'已了解市场范围。')
  assert.match(calls[2][0].content,/只有补充信息.*不能单独派发/)
  assert.deepEqual(calls[2].slice(1),[...history,{role:'user',content:'A 股'}])
  assert.equal(await ask(products,[]),'请添加合适成员。')
  assert.equal(await ask(products),'请群主确认。')
  assert.equal(calls.length,5)
  for(const messages of calls.slice(3))assert.doesNotMatch(messages[0].content,/优先按原话派工|\[\[ASSIGN:/)
})

test('明确调研仅获追问、计划或口头承诺时复核一次，模型可选第二人，重放不再调用',async t=>{
  const {ask,calls,replies}=fixture(t)
  const roster=[{...worker,id:'first',name:'小林'},worker]
  for(const [text,initial] of [
    [products,'你们的产品是什么？'],
    ['给我一份交货核算报告。请分别调用日期和单位工具，判断是否超过上限。','我已算出，不知道怎么使用工具。'],
    ['请写一份客服反馈分析报告。原话为「很卡」「导出失败」。','我直接写了一份。'],
    ['把以下进展写成一份面向项目群的周报。任务已完成。','已写好。'],
    ['明天出差。请查广州天气，写一份简短的出差报告，附上建议。','收到。'],
    [stocks,'我会先确认交易日，收集数据，再撰写报告。'],
    ['@管理员 请帮我查近期行情，交一份报告','我已经安排小林处理。'],
    ['请做一个竞品调研','我没有工具，无法核实数据。'],
  ]){
    const before=calls.length
    replies.push(initial,'[[ASSIGN:2]]')
    const send=()=>ask(text,roster,[],'request-'+before)
    assert.deepEqual(await send(),{assigneeId:worker.id})
    assert.deepEqual(await send(),{assigneeId:worker.id})
    assert.equal(calls.length,before+2)
    const [system,question]=calls[before+1]
    assert.match(system.content,/复核群内分工.*直接按原话派工.*原任务内追问/)
    assert.match(system.content,/不得默认选择第一人/)
    assert.equal(calls[before+1].length,2)
    assert.deepEqual(question,{role:'user',content:text})
    assert.doesNotMatch(JSON.stringify(calls[before+1]),/local-worker-id/)
  }
})

test('复核不能确认人选时不采用任意首人，不公开虚构的派工或完成声明',async t=>{
  const {ask,calls,replies}=fixture(t)
  for(const result of ['是哪个市场？','我已派给小满。','已完成调研，报告已经提交。','[[ASSIGN:9]]',
    new Response(null,{status:503}),Response.json({choices:[{finish_reason:'length',
      message:{role:'assistant',content:'[[ASSIGN:1]]'}}]})]){
    const before=calls.length
    replies.push('已完成调研。',result)
    const message=await ask(stocks,[worker])
    assert.equal(typeof message,'string')
    assert.match(String(message),/尚未派工.*指派.*发送/)
    assert.doesNotMatch(String(message),/小满|已完成|已派|提交|ASSIGN/)
    assert.equal(calls.length,before+2)
  }
})

test('只问方案、讨论、否定、引用、转述、待办和无关聊天不触发调研复核',async t=>{
  const {ask,calls,replies}=fixture(t)
  for(const text of [
    '做一个同类产品调研方案','只提方案，先讨论下产品调研','做同类产品调研你觉得怎么安排合适？',
    '你建议做一次同类产品调研吗','今天和大家聊了下产品调研','做产品调研真累啊',
    '不要做调研','做一个类似我们的产品调研，先别派工','“做一个类似我们的产品调研”',
    '请不要给我写报告。','“请写一份客服反馈分析报告。”','怎么写报告？','请写一份周报模板。',
    '原文：调研一下股市最近一周的走势，做一个分析报告','请转述：做一个类似我们的产品调研',
    '请复述这句话：做一个类似我们的产品调研','查一下同类产品调研待办状态','调研做得怎么样了？',
    '今天行情如何','帮我写一篇故事','A 股',
  ]){
    const before=calls.length
    replies.push('收到你的消息。')
    assert.equal(await ask(text,[worker]),'收到你的消息。',text)
    assert.equal(calls.length,before+1,text)
  }
})

test('管理员已实际使用工具后不再改派调研任务',async t=>{
  const {ask,calls,replies}=fixture(t,true)
  const invoke=(id:string,name:string,args:object)=>Response.json({choices:[{finish_reason:'tool_calls',
    message:{role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]})
  replies.push(invoke('load','find_tool',{service:'local.text',name:'text_stats'}),
    invoke('stats','text_stats',{text:'测试'}),'已取得工具结果。')
  assert.equal(await ask(products,[worker]),'已取得工具结果。')
  assert.equal(calls.length,3)
  assert.match(calls[2].at(-1)!.content,/"characters":2/)
  assert.ok(calls.every(messages=>!messages[0].content.includes('复核群内分工')))
})

test('有工具但未使用时可复核，复核途中撤权则丢弃模型选人结果',async t=>{
  const {ask,calls,replies,access}=fixture(t,true)
  replies.push('需要比较哪些功能？',()=>{access.valid=false;return '[[ASSIGN:1]]'})
  assert.equal(await ask(products,[worker]),undefined)
  assert.equal(calls.length,2)
  assert.match(calls[0][0].content,/本群开启了管理员亲自使用只读工具/)
  assert.match(calls[1][0].content,/复核群内分工/)
})

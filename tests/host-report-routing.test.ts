import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mayOfferWorkers } from '../src/app/automation/manager-intent.ts'
import { managerAnswers } from '../src/host/manager-answer.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('分别不含否定语义，但前面的禁止派工仍对分别安排、分别调用生效',()=>{
  for(const text of ['请分别调用两个工具','请分别安排采购和验收','请你分别执行两项核算']){
    assert.equal(mayOfferWorkers(text,false),true,text)
    assert.equal(mayOfferWorkers(text,true),false,text)
    assert.equal(mayOfferWorkers('@管理员 '+text,true),true,text)
  }
  for(const text of ['请不要分别安排','请不要分别调用工具','先别分别安排两个人','请勿自动分别执行','别再派工']){
    assert.equal(mayOfferWorkers(text,false),false,text)
    assert.equal(mayOfferWorkers('@管理员 '+text,true),false,text)
  }
})

test('报告请求保留原话由模型选人，长串引导词、引用和否定不额外复核',{timeout:10_000},async t=>{
  const store=new SqliteStore()
  t.after(()=>store.close())
  const signal=new AbortController().signal
  const calls:string[]=[]
  const manager=managerAnswers(store,{
    settings:()=>({workspace:process.cwd(),notifications:false,retryCount:0,retentionDays:1,skillDepth:1,
      model:{provider:'local',endpoint:'http://localhost:11434/v1',model:'test',effort:'low',roles:['chat']}}),
    signal,canRun:()=>true,authorize:async()=>true,
    port:{fetch:async(_,init)=>{
      const {messages}=JSON.parse(String(init?.body))
      calls.push(messages.at(-1).content)
      const content=messages[0].content.includes('复核群内分工')?'[[ASSIGN:2]]':'我先核对资料。'
      return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
    }},
  })
  const candidates=['one','two'].map(id=>({id,name:id,role:'助手',abilities:[]}))
  const ask=(text:string)=>manager.answer({text,conversationId:'room',managerId:'manager',messageId:'m'+calls.length,
    signal,current:()=>true,candidates,history:[]})
  for(const text of [
    '＠AI 管理员：请帮我根据上周资料提供一份工作报告。',
    '请根据各部门报表，把昨日数据整理成一份客服月报；附上建议。',
    '请把「完成排期」「验证通过」写成一份周报。',
    '给我一份核算报告。请分别调用两个工具，判断是否超过上限。',
  ]){
    const before=calls.length
    assert.deepEqual(await ask(text),{assigneeId:'two'},text)
    assert.deepEqual(calls.slice(before),[text,text])
  }
  const long=('根据'+'把'.repeat(58)+'；').repeat(340)+'报告模板'
  for(const text of ['请不要分别安排，给我一份核算报告。','“请根据数据写一份核算报告。”','怎么写一份周报？',long]){
    const before=calls.length
    assert.equal(await ask(text),'我先核对资料。')
    assert.equal(calls.length,before+1)
  }
})

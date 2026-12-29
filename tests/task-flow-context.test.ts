import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { open, seal } from '../src/app/sync/envelope.ts'
import { ModelManager, type ModelRequest } from '../src/harness/model/index.ts'
import { TaskFlows, flowEvent, flowStep, traceRole, withRoleFlow, type FlowKey } from '../src/host/task-flow.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const task:FlowKey={conversationId:'room',membershipId:'seat',taskId:'task'}
const source:FlowKey={...task,taskId:'question',source:true}
const other:FlowKey={...task,taskId:'other'}
const contexts='app.device.task-context.v1'

function setup(t:TestContext) {
  const db=new SqliteStore()
  const master=randomBytes(32)
  const make=()=>new TaskFlows(db,'user','device',master)
  const flows=make()
  t.after(()=>{flows.close();db.close()})
  return {db,master,flows,make}
}

function request(id:string):ModelRequest {
  return {requestId:id,workId:'work',actorId:'worker',purpose:'draft',
    config:{provider:'deterministic',model:'selected'},
    messages:[{role:'system',content:'约定格式'},{role:'user',content:'用户的原始问题'}]}
}

test('每次准入后的实际请求单独归档，拒收、重试、续写不合并，缓存和未发送的请求不记入',async t=>{
  const {db,flows,master}=setup(t)
  const req=request('continuation')
  req.config={provider:'openai-compatible',model:'selected',baseURL:'http://127.0.0.1:1/v1',
    credentialRef:'private-reference',reasoningEffort:'medium'}
  const sent:string[]=[]
  let now=Date.now()
  const models=new ModelManager(db,{
    authorize:()=>true, credential:()=> 'private-credential',
    now:()=>now, sleep:async ms=>{now+=ms}, jitterMs:()=>0,
    isTemporaryRejection:event=>event.status===429,
    fetch:async(_,init)=>{
      sent.push(String(init?.body))
      if(sent.length===1)return Response.json({error:'private-error'},{status:429})
      const first=sent.length===2
      return Response.json({model:'selected',usage:{prompt_tokens:9,completion_tokens:3,total_tokens:12},
        choices:[{message:{role:'assistant',content:first?'第一段。':'第二段。',reasoning_content:'private-reasoning'},
          finish_reason:first?'length':'stop'}]})
    },
  })
  const response=await flows.run(task,()=>flowStep({kind:'model',title:'写报告'},()=>models.complete(req)))
  assert.equal(response.kind,'answer')
  assert.equal(response.text,'第一段。第二段。')
  assert.deepEqual(await flows.run(task,()=>models.complete(req)),response)
  await flows.run(task,()=>models.complete({...req,requestId:'denied',beforeAttempt:()=>false}))
  const view=flows.view(task), calls=view.calls!
  assert.deepEqual(calls.map(c=>[c.attempt,c.status]),[['initial','rejected'],['retry','ok'],['continue','ok']])
  assert.ok(calls.every(c=>c.parentId===view.nodes[0].id&&c.effort==='medium'))
  assert.deepEqual(calls.map(c=>c.id),models.attempts(req.requestId).map(c=>c.transmissionId))
  const details=calls.map(c=>flows.context(task,c.id)!)
  assert.deepEqual(details.map(d=>d.messages),sent.map(text=>JSON.parse(text).messages))
  assert.deepEqual(details.map(d=>d.submitted),sent.map(text=>({kind:'chat',text})))
  assert.deepEqual(details.map(d=>d.reply),[undefined,'第一段。','第二段。'])
  assert.deepEqual(details[2].usage,{input:9,output:3,total:12})
  assert.equal(details[2].messages[2].content,'第一段。')
  assert.equal(details[2].messages.at(-1)?.role,'user')
  assert.doesNotMatch(JSON.stringify(view),/约定格式|原始问题|第一段|第二段/)
  const stored=db.entries<string>(contexts)
  assert.doesNotMatch(JSON.stringify(stored),/约定格式|原始问题|第一段|第二段/)
  const plaintext=JSON.stringify(stored.map(([id,value])=>open(master,[contexts,id],value)))
  assert.match(plaintext,/用户的原始问题/)
  assert.doesNotMatch(plaintext,/private-|127\.0\.0\.1|authorization/)
})

test('压缩请求中断后重做，工具参数中断后追加修复提示，均按实际发送顺序保留',async t=>{
  const {db,flows}=setup(t)
  const data=request('compression')
  data.purpose='context.compress'
  data.config={provider:'openai-compatible',model:'selected',baseURL:'http://127.0.0.1:1/v1'}
  data.regeneration={scope:'history',inputVersion:'version1'}
  let sent=0
  const models=new ModelManager(db,{
    authorize:()=>true,allowRegeneration:()=>true,
    fetch:async()=>{
      if(++sent===1)throw new Error('模拟网络中断')
      if(sent===2)return Response.json({choices:[{message:{content:'压缩后'},finish_reason:'stop'}]})
      const broken=sent===3
      const fn={name:'read',arguments:broken?'{"broken":':'{"file":"out"}'}
      return Response.json({choices:[{message:{role:'assistant',tool_calls:[{id:'tool-call',type:'function',function:fn}]},
        finish_reason:broken?'length':'tool_calls'}]})
    },
  })
  const compressed=await flows.run(task,()=>models.complete(data))
  assert.equal(compressed.kind,'answer')
  const tools=[{ref:'lookup',name:'read',description:'读取',inputSchema:{type:'object'}}]
  const repaired=await flows.run(task,()=>models.complete({...request('read'),config:data.config,tools}))
  assert.equal(repaired.kind,'tools')
  const details=flows.view(task).calls!.map(call=>flows.context(task,call.id)!)
  assert.deepEqual(details.map(d=>[d.attempt,d.status]),[
    ['initial','unknown'],['regenerate','ok'],['initial','invalid'],['repair','ok']])
  assert.equal(details[1].purpose,'context.compress')
  assert.equal(details[1].reply,'压缩后')
  assert.equal(details[2].proposals,undefined)
  assert.match(details[3].messages.at(-1)!.content,/未执行/)
  assert.deepEqual(details[3].proposals,repaired.calls)
})

test('按来源消息关联管理员，完整保留长提示、图片、工具定义和调用结果，索引不读取上下文',async t=>{
  const {db,flows}=setup(t)
  const tool={ref:'tool:forecast',name:'forecast',description:'天气预测',inputSchema:{type:'object'}}
  const proposal={id:'weather',ref:tool.ref,args:{city:'广州'}}
  const req=request('weather')
  req.config.acceptsImages=true
  req.tools=[tool]
  req.outputFormat='json'
  req.messages=[
    {role:'system',content:'规则'.repeat(20_000)+'末尾'},
    {role:'user',content:'问天气',images:['data:image/png;base64,aW1hZ2U=']},
    {role:'assistant',content:'先查资料',calls:[proposal]},
    {role:'tool',content:'预计小雨',callId:proposal.id},
  ]
  const models=new ModelManager(db,{simulate:r=>r.requestId==='weather'?[proposal]:'已完成'})
  const end=flows.run(source,()=>traceRole({id:'receipt',role:'manager',operation:'分工',kind:'model',version:1,
    startedAt:Date.now(),status:'running'},()=>{}))
  await flows.run(other,()=>withRoleFlow(end,()=>models.complete(req)))
  end('succeeded')
  await flows.run(task,()=>models.complete(request('answer')))
  const {calls,nodes}=flows.view(task,source)
  const [first,second]=calls!
  assert.equal(first.role,'manager')
  assert.equal(first.parentId,nodes[0].id)
  assert.equal(second.role,undefined)
  assert.equal(flows.context(task,first.id),undefined)
  assert.equal(flows.context({...task,membershipId:'new'},first.id,source),undefined)
  assert.equal(flows.context(other,first.id),undefined)
  assert.equal(flows.context(task,first.id,{...source,conversationId:'elsewhere'}),undefined)
  const details=flows.context(task,first.id,source)!
  assert.deepEqual(details.messages,req.messages)
  assert.deepEqual(details.tools,[tool])
  assert.deepEqual(details.proposals,[proposal])
  assert.equal(details.outputFormat,'json')
  const reads=t.mock.method(db,'get')
  assert.deepEqual(flows.index(task,source),[{conversationId:'room',taskId:'task',actorId:'worker',
    count:2,lastAt:second.startedAt}])
  assert.equal(reads.mock.callCount(),2)
  assert.ok(reads.mock.calls.every(read=>read.arguments[0]!==contexts))
})

test('并行任务与临时解绑互不串线，关闭时在途上下文可恢复，迟到结果不改写已中断记录',async t=>{
  const {db,flows,make}=setup(t)
  const gate=Promise.withResolvers<string>()
  const started=Promise.withResolvers<void>()
  const models=new ModelManager(db,{simulate:r=>{
    if(r.requestId==='pending'){started.resolve();return gate.promise}
    return r.requestId
  }})
  const pending=flows.run(task,()=>models.complete(request('pending')))
  await started.promise
  await flows.run(other,async()=>{
    await flows.run(undefined,()=>models.complete(request('detached')))
    await models.complete(request('other'))
  })
  const peer=make()
  t.after(()=>peer.close())
  const view=peer.view(task)
  const [call]=view.calls!
  assert.equal(call.status,'running')
  assert.equal(peer.context(task,call.id)?.requestId,'pending')
  assert.equal(peer.view(other).calls?.length,1)
  assert.equal(peer.context(other,call.id),undefined)
  flows.close()
  const interrupted=peer.context(task,call.id)!
  assert.equal(interrupted.status,'interrupted')
  assert.equal(interrupted.endedAt,undefined)
  assert.notEqual(peer.view(task).revision,view.revision)
  gate.resolve('迟到')
  assert.equal((await pending).kind,'answer')
  assert.deepEqual(peer.context(task,call.id),interrupted)
})

test('旧流程独立调用表头可续用，有模型的计数和时间保持不变，无模型的本机处理按已知身份入索引',async t=>{
  const {db,flows,master}=setup(t)
  const models=new ModelManager(db)
  const journal='app.device.task-flow.v1'
  await flows.run(task,()=>flowStep({kind:'run',title:'旧执行',actor:'名称相同'},()=>models.complete(request('legacy'))))
  const expected=flows.view(task)
  const [call]=expected.calls!
  const detail=flows.context(task,call.id)
  const [stream,value]=db.entries<string>(journal).find(([id])=>!id.includes('.'))!
  const {calls,...header}=open<{calls:unknown,count:number,revision:string}>(master,[journal,stream],value)
  db.set(journal,stream,seal(master,[journal,stream],header))
  db.set(journal,stream+'.calls',seal(master,[journal,stream+'.calls'],calls))
  assert.deepEqual(flows.view(task).calls,expected.calls)
  assert.deepEqual(flows.context(task,call.id),detail)
  const worker={conversationId:task.conversationId,taskId:task.taskId,actorId:'worker',count:1,lastAt:call.startedAt}
  assert.deepEqual(flows.index(task),[worker])
  await flows.run(source,()=>flowStep({kind:'assignment',title:'本地分工',actor:'名称相同',actorId:'manager'},async()=>{
    flowEvent({kind:'local',title:'使用本机分工规则'})
  }))
  await flows.run(task,()=>flowStep({kind:'run',title:'后续本地处理',actorId:'worker'},async()=>{
    flowEvent({kind:'local',title:'结果核对'})
  }))
  const nodes=flows.view(task,source).nodes
  const local=nodes.find(node=>node.title==='使用本机分工规则')!
  assert.equal(local.actorId,'manager')
  assert.equal(nodes.find(node=>node.title==='旧执行')!.actorId,undefined)
  assert.deepEqual(flows.context(task,call.id,source),detail)
  const reads=t.mock.method(db,'get')
  assert.deepEqual(flows.index(task,source),[{...worker,actorId:'manager',count:0,lastAt:local.startedAt},worker])
  assert.equal(reads.mock.callCount(),2)
  assert.ok(reads.mock.calls.every(read=>read.arguments[0]===journal&&!read.arguments[1].includes('.')))
})

test('上下文写入失败不影响业务，回滚索引或保留可查的未完成输入',async t=>{
  const {db,flows}=setup(t)
  const put=db.set.bind(db)
  let failInput=true
  t.mock.method(db,'set',(namespace:string,id:string,value:unknown)=>{
    if(namespace===contexts&&(failInput||id.endsWith('.out')))throw new Error('模拟存储不可用')
    put(namespace,id,value)
  })
  const models=new ModelManager(db)
  assert.equal((await flows.run(task,()=>models.complete(request('one')))).kind,'answer')
  assert.deepEqual(flows.index(task),[])
  failInput=false
  assert.equal((await flows.run(task,()=>models.complete(request('two')))).kind,'answer')
  const [call]=flows.view(task).calls!
  assert.equal(call.status,'interrupted')
  assert.equal(flows.context(task,call.id)?.requestId,'two')
})

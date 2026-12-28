import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { AgentManager } from '../src/harness/roles/agents.ts'
import { TemporaryCopies, type CopyContext } from '../src/harness/copies/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { UserError } from '../src/host/http.ts'
import { installation } from '../src/host/config.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { Session } from '../src/host/session.ts'
import type { AttachmentRequest } from '../src/host/attachments.ts'
import type { AppState, Settings } from '../src/shared/api.ts'

type Reply = Parameters<Intelligence['answer']>[0]
type Options = ConstructorParameters<typeof Intelligence>[1]
interface Call { url:string; model:string; reasoning_effort?:string; messages:{role:string, content:string}[] }

const accountId = 'alice'
const deviceId = 'desktop'
const actorId = 'writer'
const selected = { conversationId:'team-a', taskId:'draft', confirmed:true, model:'novel', effort:'high' }
const evidence = (scope:string) => ({
  scope, kind:'evidence' as const, id:'attachment-original', version:'rev1', text:'原始清单中的总数为 837。'
})

async function fixture(t:TestContext, attachment?:Options['attachment']) {
  const store = new SqliteStore()
  const calls:Call[] = []
  const settings:Settings = {
    workspace:process.cwd(), notifications:true, retryCount:0, retentionDays:0, skillDepth:1,
    model:{provider:'local', endpoint:'http://127.0.0.1:11434/v1', model:'general', effort:'medium',
      roles:['chat'], overrides:{chat:{model:'writer-base', effort:'low'}}},
  }
  let reply = () => Response.json({choices:[{message:{role:'assistant', content:'答复完毕'}, finish_reason:'stop'}]})
  const options:Options = {
    accountId, deviceId, settings:()=>settings, canRun:()=>true, attachment,
    agents:()=>[{id:actorId, ownerId:accountId, ownerName:'本人', name:'小程', role:'撰稿', shared:false}],
    memory:async()=>[], modelPort:{fetch:async (url,init)=>{
      calls.push({url:String(url), ...JSON.parse(String(init?.body))})
      return reply()
    }},
  }
  const brain = new Intelligence(store, options)
  await brain.start()
  t.after(async()=>{await brain.close();store.close()})
  const ask = (patch:Partial<Reply>={}) => brain.answer({
    actorId, requestId:randomUUID(), scopeId:'team-a', taskId:'draft', prompt:'请核实原文', ...patch
  })
  return {brain, settings, calls, ask, store, setReply:(next:typeof reply)=>{reply=next}}
}

test('P06 · 任务选择只改本项目、本任务的后续调用，取消后恢复岗位默认值', async t=>{
  const {brain, settings, calls, ask, store} = await fixture(t)
  const defaults = structuredClone(settings)
  brain.setTaskModel('team-a','draft',{...selected, model:'  novel  '})
  assert.deepEqual(brain.taskModel('team-a','draft'),{model:'novel',effort:'high'})
  assert.equal(brain.taskModel('team-b','draft'),undefined)
  assert.equal(brain.taskModel('team-a','summary'),undefined)
  assert.equal(await ask(),'答复完毕')
  assert.equal(new AgentManager(store,{accountId,deviceId}).list()[0].modelRef,'writer-base')
  await ask({scopeId:'team-b'})
  await ask({taskId:'summary'})
  await ask({scopeId:accountId,taskId:undefined})
  brain.setTaskModel('team-a','draft',{...selected,effort:'default'})
  await ask()
  assert.equal(Object.hasOwn(calls.at(-1)!, 'reasoning_effort'), false)
  brain.setTaskModel('team-a','draft',{conversationId:'team-a',taskId:'draft',confirmed:true,clear:true})
  assert.equal(brain.taskModel('team-a','draft'),undefined)
  await ask()
  assert.deepEqual(calls.map(c=>[c.model,c.reasoning_effort]),[
    ['novel','high'],['writer-base','low'],['writer-base','low'],['writer-base','low'],
    ['novel',undefined],['writer-base','low'],
  ])
  assert.ok(calls.every(c=>c.url===defaults.model.endpoint+'/chat/completions'))
  assert.deepEqual(settings,defaults)
})

test('P06 · 未确认、越界、无效选项和模型服务变更均阻止发送，服务拒绝也不降级', async t=>{
  const {brain,settings,calls,ask,setReply} = await fixture(t)
  const set = (patch:Record<string,unknown>={})=>brain.setTaskModel('team-a','draft',{...selected,...patch})
  for(const patch of [{confirmed:false},{confirmed:1},{taskId:'other'},{conversationId:'team-b'},
    {model:' '},{model:'x'.repeat(257)},{effort:'auto'},{effort:undefined},{clear:true},{clear:'false'},
    {endpoint:'http://localhost:9999/v1'},{provider:'demo'}]){
    assert.throws(()=>set(patch),UserError)
  }
  assert.equal(brain.taskModel('team-a','draft'),undefined)
  set()
  const endpoint = settings.model.endpoint
  settings.model.endpoint='http://localhost:11333/v1'
  await assert.rejects(ask(),/服务已变化/)
  settings.model.endpoint=endpoint
  settings.model.provider='demo'
  assert.throws(()=>set(),/本机模型/)
  await assert.rejects(ask(),/服务已变化/)
  settings.model.provider='local'
  settings.model.roles=[]
  assert.throws(()=>set(),/岗位/)
  await assert.rejects(ask(),/岗位/)
  assert.equal(calls.length,0)
  settings.model.roles=['chat']
  setReply(()=>Response.json({error:'unsupported effort'}, {status:400}))
  await assert.rejects(ask(),/推理强度/)
  assert.deepEqual(calls.map(c=>[c.model,c.reasoning_effort]),[['novel','high']])
})

test('同名计划步骤分开固定提示词版本和临时副本，到期动作可重复', async t=>{
  const {brain,store,ask,calls} = await fixture(t)
  await ask()
  await brain.manage('prompt.save',{id:'scene',version:1,text:'新版项目场景'})
  await ask({scopeId:'team-b'})
  await ask()
  assert.deepEqual(calls.map(c=>c.messages.some(m=>m.role==='system'&&m.content.includes('新版项目场景'))),
    [false,true,false])
  const copies = new TemporaryCopies(store,{accountId,deviceId,authorize:()=>true})
  const before = store.list<CopyContext>('app.taskCopies')
  assert.equal(before.length,2)
  brain.finishTask('draft','team-a')
  brain.finishTask('draft','team-a')
  const [remaining] = store.list<CopyContext>('app.taskCopies')
  const done = before.find(c=>c.taskId!==remaining.taskId)!
  assert.equal(copies.page(done).items.length,0)
  assert.equal(copies.page(remaining).items.length,2)
  await ask({scopeId:'team-b'})
  brain.finishTask('draft','team-b')
  assert.equal(copies.page(remaining).items.length,0)
})

test('附件按原消息和序号读取，作为用户证据进入模型；私聊与项目分开校验',async t=>{
  const reads:AttachmentRequest[]=[]
  const {calls,ask,store} = await fixture(t,async input=>{
    reads.push(input)
    if(input.messageId==='plain')return
    return evidence(input.conversationId==='direct'?accountId:input.conversationId)
  })
  await ask({sourceMessageId:'dispatched'})
  await ask({scopeId:accountId,taskId:undefined,sourceConversationId:'direct',sourceMessageId:'original',sourceSeq:19})
  await ask({sourceMessageId:'plain'})
  await ask()
  assert.deepEqual(reads.map(r=>[r.actorId,r.conversationId,r.messageId,r.seq]),[
    [actorId,'team-a','dispatched',undefined],[actorId,'direct','original',19],[actorId,'team-a','plain',undefined],
  ])
  assert.ok(reads.every(r=>r.signal instanceof AbortSignal))
  assert.deepEqual(calls.map(c=>c.messages.filter(m=>m.content.includes('837')).map(m=>m.role)),
    [['user'],['user'],[],[]])
  assert.ok(!JSON.stringify(store.list('app.audit')).includes('837。'))
})

test('附件权限错误保留原提示，受邀与离线私聊不读取附件或复用项目选择',async t=>{
  const issue=new UserError('原件版本无法核对')
  let reads=0
  const {brain,calls,ask,settings}=await fixture(t,async input=>{
    reads++
    if(input.messageId==='bad')throw issue
    return evidence(input.messageId==='outside'?'team-b':'team-a')
  })
  brain.setTaskModel('team-a','draft',selected)
  await assert.rejects(ask({sourceMessageId:'bad'}),e=>e===issue)
  await assert.rejects(ask({sourceMessageId:'outside'}),/附件权限/)
  await assert.rejects(ask({sourceMessageId:'bad',sourceConversationId:'team-b'}),/附件权限/)
  assert.equal(calls.length,0)
  await ask({isolated:true,sourceMessageId:'bad'})
  await ask({privateOnly:true,taskId:undefined,scopeId:accountId,sourceMessageId:'bad'})
  assert.equal(reads,2)
  assert.deepEqual(calls.map(c=>c.model),['writer-base','writer-base'])
  settings.model.provider='demo'
  await assert.rejects(ask({sourceMessageId:'demo',taskId:'other'}),/演示模式无法分析附件/)
  assert.match(await ask({taskId:'other'}),/演示候选稿/)
  assert.equal(calls.length,2)
})

test('准备附件期间更改模型服务时，已经开始的任务也不再发送材料',async t=>{
  const ready=Promise.withResolvers<void>()
  const pending=Promise.withResolvers<void>()
  const {brain,calls,settings,ask}=await fixture(t,async()=>{
    ready.resolve()
    await pending.promise
    return evidence('team-a')
  })
  brain.setTaskModel('team-a','draft',selected)
  const result=ask({sourceMessageId:'dispatched'})
  await ready.promise
  settings.model.endpoint='http://localhost:9900/v1'
  pending.resolve()
  await assert.rejects(result,UserError)
  assert.equal(calls.length,0)
})

test('工具调用完成后重新核对附件；变更版本和无法完整容纳的附件不发给模型',async t=>{
  let reads=0
  const {calls,ask,setReply}=await fixture(t,async input=>{
    if(input.messageId==='large')return {...evidence('team-a'),text:'a'.repeat(32*1024)}
    return {...evidence('team-a'),version:String(++reads)}
  })
  setReply(()=>Response.json({choices:[{
    message:{role:'assistant',tool_calls:[{id:'search',type:'function',
      function:{name:'find_tool',arguments:JSON.stringify({query:'统计'})}}]},
    finish_reason:'tool_calls',
  }]}))
  await assert.rejects(ask({sourceMessageId:'dispatched'}),/附件发生变化/)
  assert.equal(reads,2)
  assert.equal(calls.length,1)
  await assert.rejects(ask({sourceMessageId:'large',prompt:'b'.repeat(32000)}),/容量/)
  assert.equal(calls.length,1)
})

test('工作台 · 私聊和点名任务只读各自的加密附件，换模型并重启后按原消息重试',async t=>{
  const root=process.platform==='win32'&&realpathSync.native(tmpdir()).length>100?join(process.cwd(),'.cache'):tmpdir()
  mkdirSync(root,{recursive:true})
  const dir=mkdtempDisposableSync(join(root,'maxfo-material-'))
  const db=new SqliteStore()
  const cloud=createCloud(db)
  const files:{action:string,body:string}[]=[]
  const network:Cloud={...cloud,call:async(action,input,token)=>{
    if(action.startsWith('files.'))files.push({action,body:JSON.stringify(input)})
    return cloud.call(action,input,token)
  }}
  const config=installation(realpathSync.native(dir.path),'embedded')
  const calls:Call[]=[]
  const personal='私人记录编号 72815'
  const project='地区,份数\n南区,93017'
  const release=Promise.withResolvers<void>()
  config.modelPort={fetch:async(url,init)=>{
    const call:Call={url:String(url),...JSON.parse(String(init?.body))}
    calls.push(call)
    if(call.model==='standard'&&call.messages.some(m=>m.content.includes(project))){
      await release.promise
      return Response.json({error:'unsupported effort'},{status:400})
    }
    return Response.json({choices:[{message:{role:'assistant',content:'已收到材料'},finish_reason:'stop'}]})
  }}
  let session=new Session(config,network)
  t.after(async()=>{release.resolve();await session.close();db.close();dir.remove()})
  async function until(ready:(data:AppState)=>boolean,initial?:AppState) {
    const deadline=Date.now()+8_000
    let state=initial
    do{
      if(state&&ready(state))return state
      await delay(30)
      state=(await session.call('state',{})).data
    }while(Date.now()<deadline)
    assert.fail(JSON.stringify({notice:state.notice,tasks:state.projects.flatMap(p=>p.tasks.map(t=>[t.status,t.reason]))}))
  }
  const credentials={username:'sources',password:randomUUID()}
  const defaults=(await session.call('register',credentials)).data.settings!
  const settings={...defaults,model:{...defaults.model,provider:'local',model:'standard',roles:['chat'],effort:'medium'}}
  await session.call('settings.save',{settings})
  const {data:agent}=await session.call('agent.create',{name:'助手',role:'校对',requestId:randomUUID()})
  const agentId=agent.agents[0].id
  const file=(text:string)=>({name:'清单.csv',base64:Buffer.from(text).toString('base64')})
  const dm=await session.call('send',{conversationId:agent.activeId,requestId:randomUUID(),text:'请核对',
    attachment:file(personal)})
  await until(state=>state.messages.some(m=>m.agentId===agentId&&m.text==='已收到材料'),dm.data)
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].messages.filter(m=>m.content.includes(personal)).map(m=>m.role),['user'])
  const invalid=await session.call('send',{conversationId:agent.activeId,requestId:randomUUID(),text:'请核对',
    attachment:{...file(personal),name:'不可读.pdf'}})
  await until(state=>!!state.notice?.includes('UTF-8'),invalid.data)
  assert.equal(calls.length,1)

  const created=await session.call('create',{kind:'project',title:'核对清单',agentIds:[agentId],requestId:randomUUID()})
  const conversationId=created.data.activeId!
  const send=(text:string,attachment?:ReturnType<typeof file>)=>session.call('send',{
    conversationId,requestId:randomUUID(),text,agentId,attachment,
  })
  const sent=await send('核对群内清单',file(project))
  const running=await until(state=>state.projects[0].tasks[0]?.status==='running'&&calls.length===2,sent.data)
  const taskId=running.projects[0].tasks[0].id
  const choice={...selected,conversationId,taskId}
  await assert.rejects(session.call('task.model',choice),/正在运行/)
  release.resolve()
  const failed=await until(state=>state.projects[0].tasks[0]?.status==='failed')
  const original=failed.messages.find(m=>m.assigneeId===agentId&&m.attachment)
  assert.ok(original?.attachment)
  await assert.rejects(session.call('task.model',{...choice,confirmed:false}))
  const saved=await session.call('task.model',choice)
  const binding={model:'novel',effort:'high'}
  assert.deepEqual(saved.data.projects[0].tasks[0].modelOverride,binding)
  assert.equal(saved.data.projects[0].tasks[0].status,'failed')
  assert.equal(saved.data.settings!.model.model,'standard')
  assert.equal(calls.length,2)
  await session.close()
  session=new Session(config,network)
  const reopened=await session.call('login',credentials)
  assert.deepEqual(reopened.data.projects[0].tasks[0].modelOverride,binding)
  const prior=files.length
  const retry=await session.call('project.retry',{conversationId,taskId,requestId:randomUUID()})
  await until(state=>state.projects[0].tasks[0]?.status==='submitted',retry.data)
  // Encrypted chunks may be cached. Access to the exact file/message must be
  // verified again before and after decrypting them for this new run.
  assert.deepEqual(files.slice(prior).filter(f=>f.action==='files.inspect').map(f=>JSON.parse(f.body)),
    Array(2).fill({id:original.attachment.id,messageId:original.id}))
  const plain=await send('不含附件的新任务')
  await until(state=>state.projects[0].tasks.filter(t=>t.status==='submitted').length===2,plain.data)
  assert.deepEqual(calls.map(c=>[c.model,c.reasoning_effort]),[
    ['standard','medium'],['standard','medium'],['novel','high'],['standard','medium'],
  ])
  for(const c of calls.slice(1,3)) {
    assert.deepEqual(c.messages.filter(m=>m.content.includes(project)).map(m=>m.role),['user'])
    assert.ok(c.messages.every(m=>!m.content.includes(personal)))
  }
  assert.ok(calls[3].messages.every(m=>!m.content.includes(project)&&!m.content.includes(personal)))
  assert.equal(files.filter(f=>f.action==='files.get').length,2)
  const upstream=JSON.stringify([db.list('chat.messages'),files])
  for(const source of [personal,project]) {
    assert.ok(!upstream.includes(source.split('\n').at(-1)!))
    assert.ok(!upstream.includes(file(source).base64))
  }
  await session.call('project.accept',{conversationId,taskId,requestId:randomUUID()})
  await assert.rejects(session.call('task.model',choice),/已经结束/)
  const unsupported=await send('核对扫描件',{...file(project),name:'扫描件.pdf'})
  const blocked=await until(state=>state.projects[0].tasks.some(t=>t.title==='核对扫描件'&&t.status==='failed'),unsupported.data)
  assert.match(blocked.projects[0].tasks.find(t=>t.title==='核对扫描件')?.reason??'',/UTF-8/)
  assert.ok(!blocked.messages.some(m=>m.agentId&&m.text.includes('UTF-8')))
  assert.equal(calls.length,4)
})

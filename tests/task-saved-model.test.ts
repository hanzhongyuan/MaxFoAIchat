import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation, saveSettings, settings, type Installation } from '../src/host/config.ts'
import { UserError } from '../src/host/http.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { editModels, modelCatalog } from '../src/host/model-catalog.ts'
import { forgetBinding, modelConnection, saveModelBinding } from '../src/host/model-connection.ts'
import { Session } from '../src/host/session.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, ModelSettings } from '../src/shared/api.ts'

const primary:ModelSettings = {provider:'api',endpoint:'https://example.invalid/v1',model:'primary',effort:'low',roles:['chat']}
const actorId = 'writer'
const scope = {conversationId:'project-a',taskId:'draft',confirmed:true}
const saved = {name:'报告专用',provider:'api',endpoint:primary.endpoint,model:'report',effort:'medium'}
const local = {name:'本机核对',provider:'local',endpoint:'http://localhost:16678/v1',model:'desktop',effort:'low'}

async function fixture(t:TestContext) {
  const store = new SqliteStore()
  const account = randomUUID()
  const first = randomUUID(), second = randomUUID()
  const calls:{url:string;model:string;effort?:string;billing:string}[]=[]
  const network = t.mock.method(globalThis,'fetch',async()=>{throw new Error('测试禁止联网')})
  const install:Installation={home:'/unused',deviceId:randomUUID(),mode:'embedded',master:randomBytes(32),
    modelPort:{fetch:async(url,init)=>{
      const {model,reasoning_effort:effort}=JSON.parse(String(init?.body))
      const header=new Headers(init?.headers).get('authorization')
      const billing=header===null?'local':header==='Bearer '+first?'daily':header==='Bearer '+second?'project':'unknown'
      calls.push({url:String(url),model,effort,billing})
      return Response.json({choices:[{message:{role:'assistant',content:'核对完毕'},finish_reason:'stop'}]})
    }}}
  saveSettings(store,{workspace:process.cwd(),notifications:false,retryCount:0,retentionDays:1,skillDepth:1,model:primary})
  saveModelBinding(store,install,account,primary,first)
  const current=()=>settings(store,install,account)
  const catalog=()=>modelCatalog(store,install,account,current().model)
  const edit=(action:string,input:Input)=>editModels(store,install,account,action,{revision:catalog().revision,...input},()=>true)
  const port=modelConnection(store,install,account,()=>current().model)
  const taskModels=new TaskModels(store,account,install)
  const key=taskModels.key(scope.conversationId,scope.taskId)
  const choice=(profileId:string,patch:Input={})=>({...scope,catalogRevision:catalog().revision,profileId,
    model:catalog().profiles.find(item=>item.id===profileId)?.model,effort:'high',...patch})
  const set=(input:Input)=>taskModels.set(scope.conversationId,scope.taskId,input,current())
  const ready=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>()
  const brain=new Intelligence(store,{
    accountId:account,deviceId:install.deviceId,settings:current,canRun:()=>true,
    agents:()=>[{id:actorId,ownerId:account,ownerName:'本人',name:'小程',role:'校对',shared:false}],
    memory:async()=>[],modelPort:port,taskModels,
    attachment:async request=>{if(request.messageId==='wait'){ready.resolve();await resume.promise}return undefined},
  })
  t.after(async()=>{resume.resolve();await brain.close();store.close();assert.equal(network.mock.callCount(),0)})
  await brain.start()
  const ask=(patch:Partial<Parameters<Intelligence['answer']>[0]>={})=>brain.answer({
    requestId:randomUUID(),scopeId:scope.conversationId,taskId:scope.taskId,prompt:'请核对这组样例',actorId,...patch,
  })
  return {store,account,install,calls,first,second,choice,edit,port,catalog,taskModels,key,current,set,ask,ready,resume}
}

test('已保存任务连接实际执行，两个同址账号分开计费，不修改岗位或其他会话',async t=>{
  const {store,account,first,second,ask,edit,choice,catalog,current,set,taskModels,key,calls,port}=await fixture(t)
  await edit('model.save',{profile:saved,apiKey:second})
  await edit('model.save',{profile:local})
  const api=catalog().profiles.find(p=>p.name===saved.name)!
  const desktop=catalog().profiles.find(p=>p.name===local.name)!
  const before=current()
  assert.ok(!Object.values(catalog().assignments).some(row=>row.profileId===api.id))
  set(choice(api.id))
  assert.deepEqual(taskModels.get(scope.conversationId,scope.taskId),{
    model:saved.model,effort:'high',provider:'api',profileId:api.id,
  })
  const credential=taskModels.resolve(current(),key).credentialRef!
  assert.ok(credential)
  assert.equal(port.credential?.(credential),undefined)
  assert.equal(calls.length,0)
  assert.equal(await ask(),'核对完毕')
  await ask({scopeId:'other-project'})
  await ask({taskId:'summary'})
  await ask({scopeId:account,taskId:undefined})
  await ask({isolated:true})
  await ask({privateOnly:true})
  set(choice(desktop.id,{effort:'default'}))
  await ask()
  set({...scope,clear:true,catalogRevision:catalog().revision})
  await ask()
  const daily={url:primary.endpoint+'/chat/completions',model:primary.model,effort:'low',billing:'daily'}
  assert.deepEqual(calls,[
    {...daily,model:'report',effort:'high',billing:'project'},daily,daily,daily,daily,daily,
    {url:local.endpoint+'/chat/completions',model:'desktop',effort:undefined,billing:'local'},daily,
  ])
  assert.deepEqual(current(),before)
  assert.equal(taskModels.get(scope.conversationId,scope.taskId),undefined)
  const publicData=JSON.stringify([catalog(),store.entries('app.audit'),store.entries('app.taskModels')])
  for(const key of [first,second])assert.ok(!publicData.includes(key))
})

test('保存时校验目录版本和本人确认，切换后旧授权立即失效，接手、修订和跨账号不能复用',async t=>{
  const {store,install,account,catalog,choice,edit,second,set,taskModels,current,key,ask,calls}=await fixture(t)
  await edit('model.save',{profile:saved,apiKey:second})
  const item=catalog().profiles.find(p=>p.name===saved.name)!
  for (const patch of [
    {confirmed:false},{confirmed:1},{model:'other'},{effort:'auto'},{clear:true},{apiKey:'unexpected'},
    {connectionId:'unknown'},{endpoint:saved.endpoint},{profileId:'missing'},{profileId:'demo',model:'演示助手'},
    {catalogRevision:undefined},{catalogRevision:'stale'},{taskId:'other'},{conversationId:'other'},
  ]) assert.throws(()=>set(choice(item.id,patch)),UserError)
  assert.equal(taskModels.get(scope.conversationId,scope.taskId),undefined)
  set(choice(item.id))
  const revision=()=>taskModels.revision(scope.conversationId,scope.taskId,current())
  const first=revision()
  const port=taskModels.access(current,key)!.port
  const ref=taskModels.resolve(current(),key).credentialRef!
  assert.equal(port.credential?.(ref),second)
  assert.throws(()=>set({...scope,clear:true,confirmed:false,catalogRevision:catalog().revision}),/请确认/)
  assert.throws(()=>set({...scope,clear:true,catalogRevision:'outdated'}),/已更新/)
  set(choice(item.id))
  assert.notEqual(revision(),first)
  assert.throws(()=>port.credential?.(ref),/已变化/)
  assert.equal(new TaskModels(store,account,install).revision(scope.conversationId,scope.taskId,current()),revision())
  assert.equal(new TaskModels(store,randomUUID(),install).get(scope.conversationId,scope.taskId),undefined)
  const other=new TaskModels(store,account,{...install,deviceId:randomUUID()})
  assert.equal(other.needsSelection(scope.conversationId,scope.taskId,current()),true)
  assert.equal(other.get(scope.conversationId,scope.taskId),undefined)
  taskModels.inheritAssignment(scope.conversationId,scope.taskId,'new-revision')
  assert.equal(taskModels.needsSelection(scope.conversationId,'new-revision',current()),true)
  await assert.rejects(ask({taskId:'new-revision'}),/明确选择/)
  taskModels.restore(scope.conversationId,scope.taskId,first,true,current())
  assert.equal(taskModels.needsSelection(scope.conversationId,scope.taskId,current()),true)
  assert.throws(()=>set({...scope,clear:true,catalogRevision:catalog().revision}),/明确选择/)
  await assert.rejects(ask(),/明确选择/)
  assert.equal(calls.length,0)
  set(choice(item.id))
  await ask()
  assert.equal(calls.at(-1)?.billing,'project')
  taskModels.clearAssignment(scope.conversationId,scope.taskId)
  assert.equal(taskModels.needsSelection(scope.conversationId,scope.taskId,current()),true)
  await assert.rejects(ask(),/明确选择/)
  assert.equal(calls.length,1)
})

test('材料准备期间轮换同址凭据、改模型或删除连接不回退，目录改名不影响已确认任务',async t=>{
  const {store,install,account,catalog,choice,edit,second,set,taskModels,current,key,ask,calls,ready,resume}=await fixture(t)
  await edit('model.save',{profile:saved,apiKey:second})
  const item=catalog().profiles.find(p=>p.name===saved.name)!
  const existing=()=>catalog().profiles.find(p=>p.id===item.id)!
  const needed=()=>taskModels.needsSelection(scope.conversationId,scope.taskId,current())
  set(choice(item.id))
  const receipt=taskModels.resolve(current(),key)
  await edit('model.save',{profile:{...existing(),name:'报告专用改名',effort:'low'}})
  assert.equal(taskModels.resolve(current(),key).revision,receipt.revision)
  const old=choice(item.id)
  const pending=ask({sourceMessageId:'wait'})
  await ready.promise
  await edit('model.save',{profile:existing(),apiKey:randomUUID()})
  resume.resolve()
  await assert.rejects(pending)
  assert.equal(needed(),true)
  assert.throws(()=>set(old),/已更新/)
  await assert.rejects(ask(),/已变化/)
  set(choice(item.id))
  await edit('model.save',{profile:{...existing(),model:'changed'}})
  assert.equal(needed(),true)
  await assert.rejects(ask(),/已变化/)
  set(choice(item.id))
  await edit('model.save',{profile:{...existing(),endpoint:'https://new-service.invalid/v1'},apiKey:second})
  assert.equal(needed(),true)
  await assert.rejects(ask(),/已变化/)
  set(choice(item.id))
  forgetBinding(store,install,account,item.id)
  assert.equal(needed(),true)
  assert.throws(()=>set(choice(item.id)),/已变化/)
  await edit('model.save',{profile:existing(),apiKey:second})
  set(choice(item.id))
  await edit('model.delete',{id:item.id})
  assert.equal(needed(),true)
  await assert.rejects(ask(),/已变化/)
  assert.equal(calls.length,0)
})

test('没有连接版本号的旧数据先照常使用，首次重新保存即要求当前任务核对',async t=>{
  const {store,install,account,catalog,choice,first,set,taskModels,current,key,ask,calls}=await fixture(t)
  for (const [id] of store.entries('app.device.single-model-versions'))store.delete('app.device.single-model-versions',id)
  const legacy={endpoint:primary.endpoint,provider:primary.provider,model:'manual',effort:'low'}
  store.set('app.taskModels',key,legacy)
  assert.equal(taskModels.resolve(current(),key).model,'manual')
  const old=choice(catalog().assignments.chat!.profileId)
  set(old)
  await ask()
  assert.equal(calls.length,1)
  saveModelBinding(store,install,account,primary,first)
  assert.notEqual(catalog().revision,old.catalogRevision)
  await assert.rejects(ask(),/已变化/)
  assert.throws(()=>set(old),/已更新/)
  store.set('app.taskModels',key,legacy)
  await assert.rejects(ask(),/已变化/)
  assert.equal(calls.length,1)
})

test('旧版单连接同名换密钥需重选，首次迁移目录仍能用原任务的确认',async t=>{
  const {store,install,account,catalog,choice,edit,second,set,taskModels,current,key,ask,calls}=await fixture(t)
  const item=catalog().assignments.chat!.profileId
  const stale=choice(item)
  set(stale)
  saveModelBinding(store,install,account,primary,second)
  assert.notEqual(catalog().revision,stale.catalogRevision)
  assert.throws(()=>set(stale),/已更新/)
  await assert.rejects(ask(),/已变化/)
  set(choice(item))
  const before=taskModels.resolve(current(),key)
  await edit('model.assign',{assignments:catalog().assignments})
  assert.equal(taskModels.resolve(current(),key).revision,before.revision)
  await ask()
  assert.deepEqual(calls,[{url:primary.endpoint+'/chat/completions',model:primary.model,effort:'high',billing:'project'}])
})

test('工作台重登后仅按项目任务的明确确认使用备用连接，私聊指令和账号不会混入',async t=>{
  const root=process.platform==='win32'&&realpathSync.native(tmpdir()).length>100?join(process.cwd(),'.cache'):tmpdir()
  mkdirSync(root,{recursive:true})
  const dir=mkdtempDisposableSync(join(root,'task-model-'))
  const db=new SqliteStore()
  const cloud=createCloud(db)
  const first=randomUUID(),second=randomUUID()
  const personal='本人的私人指令内容'
  const messages:string[]=[]
  const remote:Cloud={...cloud,call:async(action,input,token)=>{
    messages.push(JSON.stringify(input))
    return cloud.call(action,input,token)
  }}
  const install=installation(realpathSync.native(dir.path),'embedded')
  const attempts:{model:string;effort:string;billing:string;private:boolean}[]=[]
  install.modelPort={fetch:async(_url,init)=>{
    const {model,reasoning_effort:effort}=JSON.parse(String(init?.body))
    const header=new Headers(init?.headers).get('authorization')
    const billing=header==='Bearer '+first?'daily':header==='Bearer '+second?'project':header?'unexpected':'local'
    attempts.push({model,effort,billing,private:String(init?.body).includes(personal)})
    return model===primary.model?Response.json({error:'unsupported effort'},{status:400}):
      Response.json({choices:[{message:{role:'assistant',content:'已完成核对'},finish_reason:'stop'}]})
  }}
  let session=new Session(install,remote)
  t.after(async()=>{await session.close();db.close();dir.remove()})
  const call=async(action:string,input:Input={})=>{
    const response=await session.call(action,input)
    for(const value of [first,second])assert.ok(!JSON.stringify(response).includes(value))
    return response.data
  }
  const credentials={username:'task-profile',password:randomUUID()}
  await call('register',credentials)
  const initial=await call('model.configure',{model:primary,apiKey:first})
  const changed=await call('model.save',{revision:initial.modelCatalog!.revision,profile:saved,apiKey:second})
  const state=await call('model.save',{revision:changed.modelCatalog!.revision,profile:local})
  const catalog=state.modelCatalog!
  const profileId=catalog.profiles.find(p=>p.name===saved.name)!.id
  const ownId=catalog.profiles.find(p=>p.name===local.name)!.id
  const actor=await call('agent.create',{name:'核对员',role:'校对',requestId:randomUUID(),catalogRevision:catalog.revision,
    profile:{profileId:ownId,instructions:personal,effort:'medium'}})
  const agentId=actor.agents.find(a=>a.name==='核对员')!.id
  const room=await call('create',{kind:'project',title:'核对项目',agentIds:[agentId],requestId:randomUUID()})
  const conversationId=room.activeId!
  const taskId='draft'
  const until=async(status:string)=>{
    const deadline=Date.now()+12_000
    while(Date.now()<deadline){
      const state=await call('state')
      const item=state.projects.find(p=>p.conversationId===conversationId)?.tasks.find(t=>t.id===taskId)
      if(item?.status===status)return item
      await delay(30)
    }
    assert.fail('未进入预期任务状态 '+status)
  }
  await call('project.plan',{conversationId,steps:[{id:taskId,title:'核对清单',assigneeId:agentId}],requestId:randomUUID()})
  const failed=await until('failed')
  assert.deepEqual(attempts,[{model:primary.model,effort:'low',billing:'daily',private:false}])
  const input={conversationId,taskId,confirmed:true,profileId,catalogRevision:catalog.revision,model:saved.model,effort:'high'}
  await assert.rejects(call('task.model',{...input,confirmed:false}),/请确认/)
  const result=await call('task.model',input)
  const bound={provider:'api',profileId,model:saved.model,effort:'high'}
  assert.deepEqual(result.projects[0].tasks[0].modelOverride,bound)
  assert.deepEqual(result.settings?.model,state.settings?.model)
  assert.equal(attempts.length,1)
  await session.close()
  session=new Session(install,remote)
  await call('login',credentials)
  assert.deepEqual((await until('failed')).modelOverride,bound)
  assert.equal(attempts.length,1)
  await call('project.retry',{conversationId,taskId,pauseId:failed.pauseId,requestId:randomUUID()})
  const done=await until('submitted')
  assert.equal(done.text,'已完成核对')
  assert.deepEqual(attempts.at(-1),{model:saved.model,effort:'high',billing:'project',private:false})
  await call('send',{conversationId:actor.activeId,requestId:randomUUID(),text:'请答复'})
  for(let i=0;i<150 && attempts.length<3;i++){await delay(35);await call('state')}
  assert.deepEqual(attempts.at(-1),{model:local.model,effort:'medium',billing:'local',private:true})
  for(const value of [first,second,primary.endpoint,local.endpoint,personal,profileId,ownId]) {
    assert.ok(!messages.some(message=>message.includes(value)),'授权数据只应保存在当前设备')
  }
})

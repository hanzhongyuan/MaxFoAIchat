import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, realpathSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {createCloud} from '../../../src/cloud/index.ts'
import {installation,digest} from '../../../src/host/config.ts'
import {Session} from '../../../src/host/session.ts'
import {SqliteStore} from '../../../src/kernel/store/index.ts'
import {fingerprint,writeNew} from '../../review/bridge.ts'
import {waitForReply} from '../../wait-for-reply.ts'
import {actor,cases,goal} from './cases.mjs'
import {endpoint,model,timeoutMs} from './port.mjs'

const root=resolve('artifacts/admin-journey')
const recording=process.argv[2]??'run-Gq5dQJ'
const retryFrom=process.argv[3]
assert.match(recording,/^run-[a-z0-9]{6}$/i)
if(retryFrom) assert.match(retryFrom,/^contrast-[a-z0-9]{6}$/i)
const fileHash=p=>fingerprint(readFileSync(p))
const src='scripts/scenarios/admin-journey/'
const frozen='1970e9809d8a72fbf38a48cc821bcf7429798bea6c8a409faba0df677b8bf251'
assert.equal(fileHash(src+'contrast-expectations.md'),frozen)
assert.ok(existsSync(join(root,recording,'trace.json')))
const dir=mkdtempSync(join(root,'contrast-'))
console.log('输出',dir)
for(const p of ['requests','answers','captured'])mkdirSync(join(dir,p))
const save=(name,obj)=>writeNew(join(dir,name),obj)
delete process.env.MAXFO_VECTORS_FILE
const real=Date.now
let offset=0
Date.now=()=>real()+offset
const time=()=>({hostMs:Date.now(),realMs:real(),offset})
const jump=ms=>{offset+=ms;console.log('宿主前移',ms)}
const matrix=[
  {key:'original-text',reply:'original',assign:false},
  {key:'manager-text',reply:'manager',assign:false},
  {key:'original-task',reply:'original',assign:true},
  {key:'manager-task',reply:'manager',assign:true},
  {key:'independent',reply:'none',assign:true},
]
const inputs=Object.fromEntries([src+'contrast.mjs',src+'cases.mjs','src/host/desk.ts','src/app/automation/index.ts',
  'src/app/projects/review.ts','src/host/rooms.ts'].map(f=>[f,fileHash(f)]))
save('scenario.json',{frozen,inputs,matrix,recording,retryFrom,time:time(),node:process.version})
const packetIds=new Set()
let empty=false
function read(path) {
  const s=lstatSync(path)
  assert.ok(s.isFile()&&s.size<256000&&s.nlink===1&&realpathSync.native(path)===path)
  return readFileSync(path)
}
const port=async(url,init)=>{
  assert.equal(String(url),endpoint+'/chat/completions')
  assert.equal(init.method,'POST')
  const headers=new Headers(init.headers)
  assert.ok([...headers.keys()].every(k=>k==='content-type'||k==='x-client-request-id'))
  const id=headers.get('x-client-request-id')
  assert.ok(id&&!packetIds.has(id))
  packetIds.add(id)
  const name=String(packetIds.size).padStart(2,'0')+'.json'
  const packet=JSON.parse(init.body)
  assert.equal(packet.model,model)
  const answerFile=join(dir,'answers',name)
  assert.ok(!existsSync(answerFile))
  save('requests/'+name,init.body)
  const issued=time()
  const user=packet.messages.findLast(m=>m.role==='user')?.content
  const isEmpty=!empty&&user.includes(cases.E.text)
  const replayD=user.includes(cases.D.assignment)
  const replay=replayD?recording:retryFrom
  const kind=isEmpty?'empty-fault':replay?'replay':'live'
  console.log(kind,'requests/'+name)
  if(isEmpty){
    empty=true
    writeNew(answerFile,{answer:''})
  }else if(replay){
    const prior=replayD?'04.json':name
    const old=JSON.parse(read(join(root,replay,'requests',prior)))
    assert.deepEqual(packet,old,'重放请求不一致')
    const raw=read(join(root,replay,'answers',prior))
    const receipt=JSON.parse(read(join(root,replay,'captured',prior)))
    assert.equal(receipt.answerDigest,fingerprint(raw))
    writeNew(answerFile,raw.toString())
  }
  const bytes=await waitForReply(answerFile,init.signal??AbortSignal.timeout(timeoutMs),100,read,x=>x)
  const {answer}=JSON.parse(bytes)
  assert.ok(typeof answer==='string'&&(isEmpty?answer==='':answer.trim()))
  const response={id:randomUUID(),model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:answer}}]}
  save('captured/'+name,{id,kind,issued,received:time(),response,requestDigest:fingerprint(init.body),answerDigest:fingerprint(bytes)})
  return Response.json(response)
}

const clean=new AsyncDisposableStack()
async function go(){
  const tmp=clean.use(mkdtempDisposableSync(join(root,'private-')))
  const db=new SqliteStore()
  clean.defer(()=>db.close())
  const cloud=createCloud(db,{files:{objectRoot:join(tmp.path,'objects')}})
  const config=installation(tmp.path,'embedded')
  clean.defer(()=>config.master.fill(0))
  config.modelPort={fetch:port,timeoutMs}
  const session=new Session(config,cloud)
  clean.defer(()=>session.close())
  const call=async(action,input={})=>(await session.call(action,input)).data
  const start=await call('register',{username:'澄清对照'+randomUUID().slice(0,7),password:randomUUID()})
  assert.ok(!start.projects.length&&!start.agents.length)
  await call('settings.save',{settings:{...start.settings,notifications:false,
    model:{...start.settings.model,provider:'local',roles:['chat'],model,endpoint}}})
  const account=new DatabaseSync(join(tmp.path,'accounts',digest(JSON.stringify(start.session.accountId))+'.sqlite'),{readOnly:true})
  clean.defer(()=>account.close())
  const statement=account.prepare('SELECT value FROM kv WHERE bucket=? AND id=?')
  const messages=[],groups={},ids={},checks={}
  const worker=(await call('agent.create',{requestId:randomUUID(),name:actor,role:'校对员',shared:false})).agents.find(a=>a.name===actor)
  const agentId=worker.id
  const context=async key=>{
    const data=await call('create',{kind:'project',title:'对照'+key,agentIds:[agentId],memberIds:[],goal,memoryHistory:true,requestId:randomUUID()})
    const {id,managerId}=data.conversations.find(c=>c.id===data.activeId)
    assert.ok(id&&managerId&&agentId!==managerId)
    groups[key]={id,managerId}
    ids[key]={}
  }
  async function record(key,phase) {
    const {id}=groups[key]
    const data=await call('open',{conversationId:id})
    assert.ok(data.online&&data.activeId===id)
    const {tasks,events}=data.projects.find(p=>p.conversationId===id)
    const {requests,lastReview}=JSON.parse(statement.get(JSON.stringify('app.projects.groups'),JSON.stringify(id)).value)
    const shot={...time(),key,phase,requests,lastReview,messages:data.messages,tasks,events,modelRequests:packetIds.size}
    const name=key+'-'+phase+'.json'
    save(name,shot)
    checks[name]=fileHash(join(dir,name))
    return shot
  }
  async function send(key,text,assign=false,replyTo) {
    const conversationId=groups[key].id
    const input={conversationId,text,requestId:randomUUID(),...(assign&&{agentId}),...(replyTo&&{replyTo})}
    const data=await call('send',input)
    const source=data.messages.findLast(m=>m.mine&&m.text===text)
    assert.ok(source?.status==='sent'&&source.replyTo===replyTo&&source.assigneeId===input.agentId)
    messages.push({input,id:source.id,...time()})
    return source.id
  }
  async function until(ready,ms=20000) {
    const end=real()+ms
    while(real()<end){
      const data=await call('state')
      if(ready(data))return data
      await delay(200)
    }
    throw Error('未收到预期产品回执')
  }
  const task=(data,key)=>data.projects.find(p=>p.conversationId===groups[key].id).tasks[0]
  await context('idle')
  await context('empty')
  await send('empty',cases.E.text,true)
  await until(s=>task(s,'empty')?.status==='failed')
  const failed=await record('empty','failed')
  for(const {key} of matrix) {
    await context(key)
    await send(key,cases.D.context)
    ids[key].original=await send(key,cases.D.text)
  }
  jump(190000)
  await delay(6200)
  for(const {key,reply,assign} of matrix){
    const start=await record(key,'before')
    const prompts=start.messages.filter(m=>m.manager)
    assert.equal(prompts.length,1)
    ids[key].manager=prompts[0].id
    ids[key].clarification=await send(key,cases.D.assignment,assign,ids[key][reply])
    if(assign) await until(s=>task(s,key)?.status==='submitted')
    await record(key,'sent')
  }
  await call('open',{conversationId:groups.independent.id})
  ids.independent.again=await send('independent',cases.D.assignment,true)
  await until(s=>s.projects.find(p=>p.conversationId===groups.independent.id).tasks.filter(t=>t.status==='submitted').length===2)
  jump(450000)
  await delay(6500)
  const results={}
  for(const {key} of matrix){
    const after=await record(key,'late')
    results[key]={origin:after.requests.find(r=>r.messageId===ids[key].original)?.status,
      requests:after.requests.map(r=>r.status),tasks:after.tasks.map(t=>t.status),
      managerPosts:after.messages.filter(m=>m.manager).length}
  }
  await record('idle','before')
  await send('idle',cases.Dq.text)
  await delay(6800)
  const idle=await record('idle','late')
  const paused=await record('empty','before-retry')
  assert.equal(paused.tasks[0].id,failed.tasks[0].id)
  const retry={conversationId:groups.empty.id,taskId:paused.tasks[0].id,pauseId:paused.tasks[0].pauseId,requestId:randomUUID()}
  await call('project.retry',retry)
  await until(s=>task(s,'empty').status==='submitted'&&s.messages.some(m=>m.agentId===agentId),timeoutMs)
  const retried=await record('empty','retried')
  const first=idle.messages.find(m=>m.manager)
  save('trace.json',{groups,ids,checks,messages,results,agentId,retry,requests:packetIds.size,time:time(),
    retryText:retried.tasks[0].text,firstIdlePromptMs:first?first.createdAt-idle.messages[0].createdAt:null})
  console.log(results)
}
try{await go()} catch(e){save('INCOMPLETE.json',{message:e.message,time:time()});throw e}
finally {try{await clean.disposeAsync()}finally{Date.now=real}}


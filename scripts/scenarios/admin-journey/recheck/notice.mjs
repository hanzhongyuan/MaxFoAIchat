import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempDisposableSync,mkdtempSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {createCloud} from '../../../../src/cloud/index.ts'
import {installation} from '../../../../src/host/config.ts'
import {Session} from '../../../../src/host/session.ts'
import {SqliteStore} from '../../../../src/kernel/store/index.ts'
import {writeNew,fingerprint} from '../../../review/bridge.ts'
import {endpoint,model,makePort,timeoutMs} from '../port.mjs'
import {actor,scenarios,goal} from './scenarios.mjs'

delete process.env.MAXFO_VECTORS_FILE
const root=resolve('artifacts/admin-journey')
mkdirSync(root,{recursive:true})
const dir=mkdtempSync(join(root,'notice-'))
const start=Date.now()
const inputs=Object.fromEntries(['src/app/automation/index.ts','src/host/desk.ts','src/app/projects/index.ts',
 'scripts/scenarios/admin-journey/recheck/notice.mjs'].map(f=>[f,fingerprint(readFileSync(f))]))
const clean=new AsyncDisposableStack()
try {
  const tmp=clean.use(mkdtempDisposableSync(join(root,'scratch-')))
  const db=new SqliteStore()
  clean.defer(()=>db.close())
  const cloud=createCloud(db)
  const users={},ids={},names={}
  const ask=async(who,action,input={})=>(await users[who].call(action,input)).data
  const port=makePort(dir,undefined,scenarios.blank.text,()=>({wall:Date.now()}))
  for(const who of ['owner','member']){
    const cfg=installation(join(tmp.path,who),'embedded')
    clean.defer(()=>cfg.master.fill(0))
    cfg.modelPort={fetch:port.fetch,timeoutMs}
    const session=new Session(cfg,cloud)
    clean.defer(()=>session.close())
    users[who]=session
    names[who]=who+randomUUID().slice(0,8)
    const state=await ask(who,'register',{username:names[who],password:randomUUID()})
    ids[who]=state.session.accountId
    await ask(who,'settings.save',{settings:{...state.settings,notifications:false,
      model:{...state.settings.model,provider:'local',roles:['chat'],endpoint,model}}})
  }
  clean.defer(()=>port.close())
  await ask('owner','friend.request',{username:names.member})
  const req=(await ask('member','state')).requests.find(r=>r.from.accountId===ids.owner)
  await ask('member','friend.respond',{requestId:req.id,accept:true})
  const worker=(await ask('owner','agent.create',{name:actor,role:'展签校对员',requestId:randomUUID()})).agents.find(a=>a.name===actor)
  const {activeId:conversationId}=await ask('owner','create',{kind:'project',title:scenarios.blank.title,goal,
    memberIds:[ids.member],agentIds:[worker.id],requestId:randomUUID(),memoryHistory:true})
  await ask('member','open',{conversationId})
  await ask('owner','send',{conversationId,text:scenarios.blank.text,agentId:worker.id,requestId:randomUUID()})
  await delay(6500)
  const views={}
  for(const who of ['owner','member']){
    const state=await ask(who,'open',{conversationId})
    views[who]={messages:state.messages,tasks:state.projects.find(p=>p.conversationId===conversationId)?.tasks}
  }
  const [task]=views.owner.tasks
  assert.ok(task.status==='failed'&&!task.text&&!task.version)
  assert.deepEqual(views.owner.messages.map(m=>m.id),views.member.messages.map(m=>m.id))
  const manager=views.owner.messages.filter(m=>m.manager)
  assert.equal(manager.length,1)
  assert.ok(manager[0].text.includes(task.id)&&manager[0].text.includes('待群主处理'))
  assert.equal(port.events.length,1)
  writeNew(join(dir,'trace.json'),{start,end:Date.now(),inputs,views,ids,worker:worker.id})
  console.log(dir,manager[0].text)
}finally{await clean.disposeAsync()}

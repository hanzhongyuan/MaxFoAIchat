import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, InProcessModel, localAnswers, writeNew } from '../../review/bridge.ts'

export const labels = {invite:'邀请',cooperate:'任务协作',memoryHistory:'全部群记忆及历次修订披露',materials:'任务资料',payment:'付款'}
export const project = (state, id) => state.projects.find(p => p.conversationId === id)
export const grant = (state, id) => state.collaborations.find(g => g.id === id)
export const recommendation = (state, task) => project(state,task.conversationId).invitations.find(i => i.id === task.id)

export async function until(read, ready, ms=20_000) {
  const deadline = performance.now()+ms
  do {
    const state = await read()
    if (ready(state)) return state
    await delay(75)
  } while (performance.now() < deadline)
  throw new Error('等待超时 '+ready.toString())
}

// The clock is local to this Node process. A new Session is a real restart of the same installation.
export async function run(name, scenario) {
  const start = Date.now(), began = performance.now()
  const root = resolve(import.meta.dirname,'../../../artifacts/silent-invite')
  mkdirSync(root,{recursive:true})
  assert.equal(realpathSync.native(root),root)
  const dir = mkdtempSync(join(root,name+'-'))
  const temp = mkdtempDisposableSync(join(root,'private-'))
  assert.equal(realpathSync.native(temp.path),temp.path)
  console.log('证据目录',dir)
  const cleanup = new AsyncDisposableStack()
  cleanup.defer(()=>temp.remove())
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp.path
  delete process.env.MAXFO_VECTORS_FILE
  let offset = 0, failure
  mock.method(Date,'now',()=>start+offset)
  cleanup.defer(()=>mock.restoreAll())
  const trace = {name,start,clock:'Node Date.now injected in host and embedded cloud',node:process.version,
    installs:{},operations:[],requests:[],checkpoints:[],passed:false}
  const setTime = elapsed => {
    assert.ok(elapsed>=offset)
    offset=elapsed
    console.log('自推荐送达起计时',offset,'ms')
  }
  const save = (key,value) => {
    trace.checkpoints.push({key,offset,elapsedMs:Math.round(performance.now()-began),value})
    writeNew(join(dir,key+'.json'),value)
    console.log('取证',key)
  }
  const model = new InProcessModel(['auxiliary'],localAnswers(dir))
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(temp.path,'files')}})
  cleanup.defer(()=>db.close())
  globalThis.fetch = async()=>{ throw Error('本次验证不连接外部服务') }
  try {
    async function register(device,username) {
      const config = installation(join(temp.path,device),'embedded')
      const login = {username,password:randomUUID()}
      config.modelPort = { timeoutMs:600_000, fetch:async(url,init)=>{
        trace.requests.push({device,offset,digest:fingerprint(init.body),sentAt:new Date().toISOString()})
        assert.equal(device,'payer')
        return model.fetch(url,init)
      }}
      const connect = ()=>new Session(config,{...cloud,async call(action,input,token){
        if (/^chat\.(activate|authorize|claimPartner|partnerReceipt|finish|queueRelay|claimRelay|completeRelay)$/.test(action)) {
          const {id,approvals,recommendationId,grantId,taskId,messageId,replyId}=input
          trace.operations.push({offset,device,action,id,approvals,recommendationId,grantId,taskId,messageId,replyId})
        }
        return cloud.call(action,input,token)
      }})
      let session=connect()
      cleanup.defer(async()=>{await session.close();config.master.fill(0)})
      const call = async(action,input={})=>(await session.call(action,{requestId:randomUUID(),...input})).data
      const initial = await call('register',login)
      const {accountId,deviceId}=initial.session
      trace.installs[device]={accountId,deviceId}
      await call('settings.save',{settings:{...initial.settings,retryCount:0,model:{...initial.settings.model,
        provider:'local',endpoint:model.endpoint,model:model.name,roles:['chat']}}})
      return {call,accountId,username,get session(){return session},
        open:conversationId=>call('open',{conversationId}),state:()=>call('state'),
        approve:(id,approvals)=>call('collaboration.authorize',{id,approvals}),
        restart:async()=>{
          await session.close()
          session=connect()
          const state=await call('login',login)
          assert.equal(state.session.deviceId,deviceId)
          assert.equal(state.session.accountId,accountId)
          return state
        }}
    }
    const owner = await register('owner','林组长')
    const guest = await register('guest','孟校对')
    const payer = await register('payer','宋出资')
    for(const person of [guest,payer]){
      await owner.call('friend.request',{username:person.username})
      const request=(await person.state()).requests.find(r=>r.from.accountId===owner.accountId)
      await person.call('friend.respond',{requestId:request.id,accept:true})
    }
    const agent=(await guest.call('agent.create',{name:'清禾',role:'英文校对',shared:true})).agents.find(a=>a.ownerId===guest.accountId&&a.name==='清禾')
    const parentId=(await owner.call('create',{kind:'project',title:'港口周报',goal:'交付中英双语周报'})).activeId
    const newRoom = async title => {
      const state=await owner.call('create',{kind:'task',parentId,title,goal:'请英文校对核准周报摘要'})
      const room=state.conversations.find(c=>c.id===state.activeId)
      assert.ok(room.managerId)
      assert.deepEqual(room.agentIds.filter(id=>id!==room.managerId),[])
      return room.id
    }
    cleanup.defer(()=>model.close())
    await scenario({owner,guest,payer,agent,parentId,newRoom,dir,db,trace,start,setTime,save,model,cleanup,tmp:temp.path})
    assert.equal(trace.requests.length,model.receipts.length)
    assert.ok(!model.pending.size)
    trace.passed=true
  } catch(error) {
    failure=error
  } finally {
    model.close()
    try { await cleanup.disposeAsync() } catch(error) { failure??=error }
    trace.receipts=model.receipts.map(r=>({...r,transmission:model.transmissionId(r.ref),capture:model.captureHash(r.ref)}))
    trace.elapsedMs=Math.round(performance.now()-began)
    trace.passed=trace.passed&&!failure
    if(failure) trace.error=failure.stack
    trace.driver=fingerprint(readFileSync(import.meta.filename))
    writeNew(join(dir,'trace.json'),trace)
    console.log('通过',trace.passed,'实耗',trace.elapsedMs,'ms')
  }
  if(failure) throw failure
}

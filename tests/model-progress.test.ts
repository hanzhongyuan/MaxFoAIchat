import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { createCodexAdapter } from '../src/host/local-codex.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

test('重连属于原请求，私聊和项目同时重连时互不覆盖，不写群消息、工作记录或重发请求', async t=>{
  const dir=mkdtempDisposableSync(join(tmpdir(),'maxfo-reconnect-'))
  const db=new SqliteStore()
  const cloud=createCloud(db)
  const config=installation(realpathSync.native(dir.path),'embedded')
  const release=[Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  const frames:((event:object)=>void)[]=[]
  const diagnostic='diagnostic-'+randomUUID()
  const adapter=createCodexAdapter(async (_,ctx)=>{
    const index=frames.length
    const emit=(event:object)=>ctx.receive(JSON.stringify(event))
    frames.push(emit)
    emit({type:'thread.started'})
    emit({type:'turn.started'})
    await release[index].promise
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({answer:'完成'+index,calls:[]})}})
    emit({type:'turn.completed'})
    return true
  })
  config.modelPort={fetch:async(_,init,notify)=>adapter.complete(init!,notify)}
  const session=new Session(config,cloud)
  t.after(async()=>{
    for(const gate of release)gate.resolve()
    await session.close()
    db.close()
    dir.remove()
  })
  const call=async(action:string,input:Input={})=>(await session.call(action,{requestId:randomUUID(),...input})).data
  async function until(ready:(state:AppState)=>boolean){
    const deadline=Date.now()+10_000
    do{
      const state=await call('state')
      assert.ok(!JSON.stringify(state).includes(diagnostic))
      if(ready(state))return state
      await delay(20)
    }while(Date.now()<deadline)
    assert.fail('未在预期时间内收到状态')
  }
  const saved=(await call('register',{username:'模型重连测试',password:randomUUID()})).settings!
  await call('settings.save',{settings:{...saved,model:{...saved.model,provider:'local',model:'standard',roles:['chat']}}})
  const personal=await call('agent.create',{name:'小满',role:'校对'})
  const agentId=personal.agents[0].id
  const dm=personal.activeId!
  await call('send',{conversationId:dm,text:'单独核对'})
  const waiting=await until(s=>frames.length===1&&s.messages.some(m=>m.status==='generating'))
  assert.ok(!waiting.messages.some(m=>m.reconnecting))
  frames[0]({type:'error',message:'Reconnecting... 1/4 '+diagnostic})
  const first=await until(s=>s.messages.some(m=>!!m.reconnecting))
  const live=first.messages.find(m=>m.status==='generating')!
  assert.equal(live.text,'正在重新连接模型… 1/4')
  assert.deepEqual(live.reconnecting,{attempt:1,total:4})
  const group=(await call('create',{kind:'project',title:'重连测试',agentIds:[agentId]})).activeId!
  await call('send',{conversationId:group,text:'核对群内清单',agentId})
  const running=await until(s=>frames.length===2&&s.projects[0]?.tasks[0]?.status==='running')
  assert.ok(!running.projects[0].tasks[0].reconnecting)
  assert.equal(running.projects[0].tasks[0].thinking,true)
  frames[1]({type:'error',message:'Reconnecting… 2/5 '+diagnostic})
  const parallel=await until(s=>!!s.projects[0].tasks[0].reconnecting)
  assert.deepEqual(parallel.projects[0].tasks[0].reconnecting,{attempt:2,total:5})
  assert.equal(parallel.projects[0].tasks[0].thinking,undefined)
  assert.ok(!parallel.messages.some(m=>m.reconnecting||m.text.includes('重新连接模型')))
  assert.ok(!JSON.stringify(parallel.records).includes('重新连接模型'))
  const switched=await call('open',{conversationId:dm})
  assert.equal(switched.messages.find(m=>m.id===live.id)?.reconnecting?.attempt,1)
  frames[0]({type:'item.completed',item:{type:'reasoning'}})
  const resumed=await until(s=>s.messages.some(m=>m.id===live.id&&!m.reconnecting))
  assert.equal(resumed.messages.find(m=>m.id===live.id)?.text,'正在处理…')
  assert.equal(resumed.projects[0].tasks[0].reconnecting?.attempt,2)
  release[0].resolve()
  await until(s=>s.messages.some(m=>m.agentId===agentId&&m.text==='完成0'))
  release[1].resolve()
  const done=await until(s=>s.projects[0].tasks[0].status==='submitted')
  assert.ok(!done.projects[0].tasks[0].reconnecting)
  assert.equal(done.projects[0].tasks[0].thinking,undefined)
  assert.ok(!JSON.stringify(done).includes('重新连接模型'))
  assert.ok(!JSON.stringify(db.list('chat.messages')).includes('重新连接模型'))
  assert.equal(frames.length,2)
})

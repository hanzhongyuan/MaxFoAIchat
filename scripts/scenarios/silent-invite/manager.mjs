import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fingerprint } from '../../review/bridge.ts'
import { project,run } from './fixture.mjs'

// Keep the invitation switch untouched. Compare directory-only with a fully signed application.
await run('manager',async({owner,guest,payer,agent,newRoom,trace,start,setTime,save,model})=>{
  trace.scenario=fingerprint(readFileSync(import.meta.filename))
  const rooms=[]
  for(const signed of [false,true]){
    const conversationId=await newRoom(signed?'预先授权的校对':'寻找英文校对')
    const taskId=signed?'周报校对-乙':'周报校对-甲'
    if(signed){
      const state=await owner.call('collaboration.request',{conversationId,taskId,agentId:agent.id,modelId:model.name,
        payerId:payer.accountId,expiresAt:start+3_600_000,materialVersion:'摘要-v9',duration:'once'})
      const {id}=state.collaborations.find(g=>g.taskId===taskId)
      await owner.approve(id,{invite:true,memoryHistory:true,materials:true})
      await guest.approve(id,{cooperate:true})
      await payer.approve(id,{payment:true})
    }
    rooms.push({conversationId,signed})
    const task='@管理员 本群缺英文校对，请从好友分享的名片中推荐合适人选，在本小群公布分工计划和推荐理由。任务编号'+taskId+
      '，只校对周报摘要-v9 的语法，保留全部数字。请留出十分钟让大家提意见，授权齐全才邀请。'
    await owner.call('send',{conversationId,text:task})
  }
  const observe=async name=>{
    const data=[]
    for(const room of rooms){
      const state=await owner.open(room.conversationId)
      const p=project(state,room.conversationId)
      const card=state.agents.find(a=>a.id===agent.id)
      assert.ok(card.shared&&!card.manager)
      data.push({...room,card:{id:card.id,name:card.name,role:card.role},messages:state.messages,
        grants:state.collaborations.filter(g=>g.conversationId===room.conversationId),tasks:p.tasks,invitations:p.invitations})
    }
    save(name,data)
    assert.ok(data.every(row=>row.messages.some(m=>m.manager)))
    assert.ok(data.every(row=>!row.tasks.length&&!row.invitations.length))
    assert.equal(data[0].grants.length,0)
    assert.equal(data[1].grants[0].status,'pending')
    assert.ok(Object.values(data[1].grants[0].approvals).every(Boolean))
  }
  await observe('01-initial')
  setTime(180_001)
  await observe('02-three-minutes')
  setTime(610_000)
  await owner.restart()
  await observe('03-after-ten-minutes')
  assert.equal(trace.requests.length,0)
  assert.equal(trace.operations.filter(op=>op.action==='chat.activate').length,0)
})

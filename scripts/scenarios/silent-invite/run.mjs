import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fingerprint } from '../../review/bridge.ts'
import { grant,labels,project,recommendation,run,until } from './fixture.mjs'

const dispatch = process.argv.includes('--dispatch')
await run(dispatch?'dispatch':'matrix',async({owner,guest,payer,agent,parentId,newRoom,db,trace,start,setTime,save,model})=>{
  trace.scenario=fingerprint(readFileSync(import.meta.filename))
  const cases = [], all = Object.keys(labels)
  const approve = async (id,keys) => {
    for (const [person,available] of [[owner,['invite','memoryHistory','materials']],[guest,['cooperate']],[payer,['payment']]]) {
      const selected=available.filter(k=>keys.includes(k))
      if(selected.length) await person.approve(id,Object.fromEntries(selected.map(k=>[k,true])))
    }
  }
  const activations=()=>trace.operations.filter(op=>op.action==='chat.activate')
  const summarize = state=>cases.map(t=>{
    const g=grant(state,t.id), p=project(state,t.conversationId)
    const room=state.conversations.find(r=>r.id===t.conversationId)
    return {key:t.key,id:t.id,conversationId:t.conversationId,grant:g.status,approvals:g.approvals,
      invite:recommendation(state,t),taskCount:p.tasks.length,guestJoined:room.agentIds.includes(agent.id),
      activations:activations().filter(c=>c.id===t.id).length}
  })
  for(const key of ['complete',...all,'unpublished','objected']){
    const taskId='校对-'+key
    const conversationId=await newRoom(taskId)
    const room={conversationId}
    if(key==='complete'){
      const rejected=[]
      for(const assigneeId of [undefined,agent.id]){
        try {
          await owner.call('project.plan',{...room,steps:[{id:taskId,title:'英文校对本周摘要',assigneeId}]})
        } catch(error) {rejected.push({assignee:assigneeId?'external':'vacant',message:error.message})}
      }
      const initial=await owner.open(conversationId)
      save('01-plan-attempts',{rejected,tasks:project(initial,conversationId).tasks,messages:initial.messages})
      assert.equal(rejected.length,2)
      assert.equal(project(initial,conversationId).tasks.length,0)
    }
    const terms={...room,taskId,agentId:agent.id,modelId:model.name,payerId:payer.accountId,
      materialVersion:'周报摘要-v7',expiresAt:start+3_600_000,duration:'once'}
    const state=await owner.call('collaboration.request',terms)
    const {id}=state.collaborations.find(g=>g.taskId===taskId)
    const t={key,id,...terms}
    cases.push(t)
    const ref={...room,id,confirmed:true,autoInvite:true}
    if(key==='unpublished'){
      await assert.rejects(owner.call('invitation.recommend',{...ref,autoInvite:false}),/单独确认/)
    }else{
      await owner.call('invitation.recommend',ref)
      const visible=await owner.open(conversationId)
      const rec=recommendation(visible,t)
      const messages=visible.messages.filter(m=>m.text.includes('缺人推荐'))
      assert.equal(messages.length,1)
      const msg=messages[0]
      const manager=visible.conversations.find(r=>r.id===conversationId).managerId
      assert.equal(msg.agentId,manager)
      assert.ok(msg.text.includes(agent.name)&&msg.text.includes(taskId))
      assert.ok(!msg.text.includes(terms.materialVersion))
      assert.equal(rec.publishedAt,msg.createdAt)
      assert.equal(rec.publishedAt,start)
      assert.equal(rec.dueAt,start+600_000)
      assert.ok(Object.values(grant(visible,id).approvals).every(x=>x===false))
      t.publication=msg
      if(key==='objected') await owner.call('send',{...room,text:'请暂缓邀请，等我核对范围。',replyTo:msg.id})
    }
    await approve(id,all.filter(k=>k!==key))
  }
  save('02-published',cases)
  const [main]=cases
  setTime(599_999)
  await owner.call('invitation.recommend',{conversationId:main.conversationId,id:main.id,confirmed:true,autoInvite:true})
  await owner.restart()
  const before=await owner.open(main.conversationId)
  assert.equal(before.messages.filter(m=>m.text.includes('缺人推荐')).length,1)
  assert.equal(recommendation(before,main).dueAt,start+600_000)
  assert.equal(activations().length,0)
  assert.ok(summarize(before).every(r=>r.grant==='pending'&&!r.guestJoined&&!r.taskCount))
  assert.equal(trace.requests.length,0)
  save('03-before',summarize(before))
  setTime(600_000)
  const after = await until(()=>owner.open(main.conversationId),s=>{
    const rows=summarize(s)
    return rows[0].grant==='active'&&rows.slice(1,6).every(r=>r.invite.reason?.includes('等待授权'))&&
      rows.at(-1).invite.status==='held'
  })
  const results=summarize(after)
  save('04-deadline',results)
  assert.equal(activations().length,1)
  assert.equal(activations()[0].recommendationId,main.publication.id)
  assert.equal(activations()[0].offset,600_000)
  for(const row of results) {
    assert.equal(row.taskCount,0)
    assert.equal(row.guestJoined,row.key==='complete')
    assert.equal(row.grant,row.key==='complete'?'active':'pending')
    if(row.key==='complete') assert.equal(row.invite.status,'joined')
    else if(row.key==='objected')assert.equal(row.invite.status,'held')
    else if(row.key==='unpublished')assert.equal(row.invite,undefined)
    else {
      assert.equal(row.invite.reason,'等待授权：'+labels[row.key])
      assert.deepEqual(Object.keys(row.approvals).filter(k=>!row.approvals[k]),[row.key])
      await assert.rejects(guest.open(row.conversationId),/可见范围/)
      await assert.rejects(owner.call('send',{conversationId:row.conversationId,agentId:agent.id,text:'先校对这句。'}),/不在当前群/)
    }
  }
  const admitted=await guest.open(main.conversationId)
  assert.deepEqual(admitted.messages,[])
  assert.deepEqual(admitted.conversations.filter(r=>['project','task'].includes(r.kind)).map(r=>[r.id,r.asAgentId]),[[main.conversationId,agent.id]])
  await assert.rejects(guest.open(parentId),/可见范围/)
  await assert.rejects(payer.open(main.conversationId),/可见范围/)
  assert.equal(db.list('chat.partners').length,0)
  assert.equal(trace.requests.length,0)
  setTime(612_000)
  await owner.restart()
  for(const t of cases.filter(t=>all.includes(t.key))){
    await approve(t.id,[t.key])
    const resumed=await until(()=>owner.open(t.conversationId),s=>grant(s,t.id).status==='active'&&recommendation(s,t).status==='joined')
    assert.equal(recommendation(resumed,t).dueAt,start+600_000)
    assert.equal(activations().filter(c=>c.recommendationId===t.publication.id).length,1)
  }
  const resumed=await owner.open(main.conversationId)
  save('05-resumed',summarize(resumed))
  assert.ok(summarize(resumed).every(r=>r.taskCount===0&&r.activations===(['objected','unpublished'].includes(r.key)?0:1)))
  assert.equal(activations().length,6)
  assert.equal(trace.requests.length,0)
  if(!dispatch) return
  const {id,modelId,materialVersion,payerId,agentId,conversationId,taskId}=main
  await payer.call('collaboration.relay',{id,allow:true,modelId,materialVersion})
  const text='请校对港口周报的英文摘要，保留数字和日期，仅返回修订后的英文句子。On 18 June, the team have checked 275 boxes and find 2 damaged labels.'
  await owner.call('send',{conversationId,agentId,text,relayDisclosure:{grantId:id,modelId,materialVersion,payerId,text}})
  await guest.open(conversationId)
  const submitted=await until(async()=>{
    await guest.state()
    await payer.state()
    return owner.open(conversationId)
  },state=>project(state,conversationId).tasks.some(t=>t.id===taskId&&t.status==='submitted'),600_000)
  const task=project(submitted,conversationId).tasks.find(t=>t.id===taskId)
  assert.equal(task.assigneeId,agentId)
  assert.equal(trace.requests.length,1)
  assert.equal(trace.requests[0].device,'payer')
  assert.equal(model.receipts[0].digest,fingerprint(task.text))
  const claims=db.list('chat.partners').filter(c=>c.grantId===id)
  assert.equal(claims.length,1)
  assert.equal(claims[0].payerId,payerId)
  assert.equal(claims[0].deviceId,trace.installs.guest.deviceId)
  const msg=submitted.messages.find(m=>m.text===text)
  assert.equal(claims[0].messageId,msg.id)
  assert.ok(submitted.messages.some(m=>m.replyTo===msg.id&&m.text===task.text&&m.agentId===agentId))
  save('06-submitted',{task,messages:submitted.messages})
  await owner.call('project.accept',{conversationId,taskId,version:task.version})
  const end=await until(()=>owner.open(conversationId),state=>grant(state,id).status==='finished')
  const accepted=project(end,conversationId).tasks.find(t=>t.id===taskId)
  assert.equal(accepted.status,'accepted')
  assert.equal(accepted.version,task.version)
  assert.equal(grant(await payer.state(),id).status,'finished')
  await assert.rejects(guest.open(conversationId),/可见范围/)
  save('07-accepted',{accepted,status:grant(end,id).status,requests:trace.requests})
})

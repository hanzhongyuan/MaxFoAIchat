import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import type { BackupRestorePlan } from '../../../src/shared/backup-restore.ts'
import type { RecoveryInventory } from '../../../src/shared/recovery-inventory.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'

delete process.env.MAXFO_VECTORS_FILE
const base=resolve('artifacts/reaudit')
mkdirSync(base,{recursive:true})
const directory=realpathSync.native(mkdtempSync(join(base,'check-')))
const evidence:Record<string,unknown>={node:process.version,started:new Date().toISOString(),
  script:fingerprint(readFileSync(import.meta.filename,'utf8'))}
console.log('用户场景独立复核',directory)
using home=mkdtempDisposableSync(join(directory,'desk-'))
const db=new SqliteStore()
const cloud=createCloud(db,{files:{objectRoot:join(home.path,'objects')}})
let ownerOffline=false
const connected:Cloud={...cloud,async call(action,input,token) {
  if(ownerOffline && action.startsWith('chat.')) throw new Error('CLOUD_UNAVAILABLE')
  return cloud.call(action,input,token)
}}
const create=(device:string)=>new Session(installation(join(home.path,device),'embedded'),device==='owner'?connected:cloud)
const owner=create('owner'), member=create('member'), fresh=create('fresh')
async function call(session:Session,action:string,input:Input={}) {
  return session.call(action,{requestId:randomUUID(),...input})
}
async function until(pass:(state:AppState)=>boolean) {
  const end=Date.now()+20_000
  do {
    const {data}=await owner.call('state',{})
    if(pass(data)) return data
    await delay(50)
  } while(Date.now()<end)
  assert.fail('逾时未收到预期状态')
}
try {
  const credentials={username:'试用群主',password:randomUUID()}
  const {data:initial,result:registered}=await owner.call('register',credentials)
  const {data:peer}=await member.call('register',{username:'项目同事',password:randomUUID()})
  assert.equal(initial.settings!.model.provider,'demo')
  assert.equal(initial.agents.length,0)
  const template=initial.templates!.find(t=>t.id==='assistant')!
  const {data:agent}=await call(owner,'agent.create',{templateId:template.id,name:template.name,role:template.role})
  const agentId=agent.agents[0].id
  await call(owner,'send',{conversationId:agent.activeId,text:'统计字数：四个汉字'})
  const chat=await until(s=>s.messages.some(m=>m.text.includes('4 个字符')))
  const reply=chat.messages.find(m=>m.text.includes('4 个字符'))!
  assert.equal(reply.agentId,agentId)
  evidence.trial={provider:initial.settings!.model.provider,template:template.id,reply:reply.text}
  await call(owner,'friend.request',{username:peer.session!.username})
  const invite=(await member.call('state',{})).data.requests.find(r=>r.from.accountId===initial.session!.accountId)!
  await call(member,'friend.respond',{requestId:invite.id,accept:true})
  const {data:created}=await call(owner,'create',{kind:'project',title:'试用月报',goal:'核对两版测试文稿',
    memberIds:[peer.session!.accountId],agentIds:[agentId]})
  const conversationId=created.activeId!
  await member.call('state',{})
  await call(member,'open',{conversationId})
  const text='请整理月报。'
  await call(member,'send',{conversationId,text})
  const afterMessage=await until(s=>s.messages.some(m=>m.senderId===peer.session!.accountId && m.text===text))
  assert.equal(afterMessage.projects[0].tasks.length,0)
  const rejected:Record<string,string>={}
  for (const [action,args] of [
    ['send',{conversationId,text,agentId}],
    ['project.plan',{conversationId,steps:[{id:'test',title:text,assigneeId:agentId}]}],
  ] as const) {
    await assert.rejects(call(member,action,args),error=>{
      if(!(error instanceof Error))return false
      rejected[action]=error.message
      return /派工|授权|权限|指派|群主/u.test(error.message)
    })
  }
  const ownerToHuman:Record<string,string>={}
  for (const [action,args] of [
    ['send',{conversationId,text,agentId:peer.session!.accountId}],
    ['project.plan',{conversationId,steps:[{id:'human',title:text,assigneeId:peer.session!.accountId}]}],
  ] as const) {
    await assert.rejects(call(owner,action,args),error=>{
      if(!(error instanceof Error))return false
      ownerToHuman[action]=error.message
      return /执行者|授权|智能体|群成员/u.test(error.message)
    })
  }
  assert.equal((await owner.call('state',{})).data.projects[0].tasks.length,0)
  evidence.member={plainMessageSent:true,tasks:0,memberToAgent:rejected,ownerToHuman}
  const command={conversationId,text,agentId,requestId:randomUUID()}
  await call(owner,'send',command)
  await call(owner,'send',command)
  const submitted=await until(s=>s.projects[0].tasks[0]?.status==='submitted')
  assert.equal(submitted.projects[0].tasks.length,1)
  const candidate=submitted.projects[0].tasks[0]
  assert.ok(candidate.text && candidate.text.includes('本地演示候选稿'))
  assert.equal(candidate.version,'v1')
  const current={conversationId,taskId:candidate.id,version:candidate.version}
  let pauseRejection=''
  await assert.rejects(call(owner,'project.pause',current),error=>{
    if(!(error instanceof Error))return false
    pauseRejection=error.message
    return error.message.includes('不能暂停已提交')
  })
  evidence.submitted={ownerDispatchAttempts:2,sameRequestId:true,tasks:1,demo:candidate.text,version:candidate.version,pauseRejection}
  const {data:accepted}=await call(owner,'project.accept',current)
  const workspace=initial.settings!.workspace
  assert.equal(accepted.projects[0].tasks[0].status,'accepted')
  assert.deepEqual(readdirSync(workspace),[])
  const filename='月报试用.md'
  const publication={...current,requestId:randomUUID(),filename,backup:true}
  const delivered=await call(owner,'project.deliver',publication)
  const receipt=delivered.result as {backup:string}
  assert.equal(receipt.backup,'verified')
  const retried=await call(owner,'project.deliver',publication)
  assert.deepEqual(retried.result,delivered.result)
  assert.equal(readFileSync(join(workspace,filename),'utf8'),candidate.text)
  const corrected='本次按人工核对后的第二版交付。'
  const revision=(await call(owner,'project.revise',{...current,text:corrected})).result as {taskId:string,version:string}
  assert.equal(revision.version,'v2')
  const next={conversationId,taskId:revision.taskId,version:revision.version}
  await call(owner,'project.accept',next)
  const latestName='月报复核.md'
  const latest=await call(owner,'project.deliver',{...next,filename:latestName,backup:false})
  assert.equal(readFileSync(join(workspace,latestName),'utf8'),corrected)
  const summary=(plan:BackupRestorePlan)=>plan.items.map(({name,version,status})=>({name,version,status}))
  const preview=async (device:Session)=>(await call(device,'restore.preview')).result as BackupRestorePlan
  const inventory=async (device:Session)=>{
    const {partial,items}=(await call(device,'restore.inventory')).result as RecoveryInventory
    return {partial,items:items.map(({kind,name,version,projectVersion,status})=>({kind,name,version,projectVersion,status}))}
  }
  const originalInventory=await inventory(owner)
  const here=await preview(owner)
  assert.equal(here.items.length,1)
  assert.equal(here.items[0].status,'newer')
  await fresh.call('login',credentials)
  await fresh.call('unlock',{recoveryKey:(registered as {recoveryKey:string}).recoveryKey})
  const freshInventory=await inventory(fresh)
  const there=await preview(fresh)
  assert.equal(there.items.length,1)
  assert.equal(there.items[0].name,filename)
  assert.equal(there.items[0].status,'missing')
  const restored=(await call(fresh,'restore.apply',{planId:there.planId,confirmed:true})).result as BackupRestorePlan
  const restoredText=readFileSync(join(there.directory,filename),'utf8')
  assert.equal(restoredText,candidate.text)
  assert.deepEqual(readdirSync(there.directory),[filename])
  const single={...next,requestId:randomUUID()}
  const verified=await call(owner,'project.backup',single)
  assert.deepEqual((await call(owner,'project.backup',single)).result,verified.result)
  await fresh.call('state',{})
  const two=await preview(fresh)
  assert.equal(two.items.length,2)
  assert.equal(two.items.find(i=>i.name===filename)?.status,'same')
  assert.equal(two.items.find(i=>i.name===latestName)?.status,'missing')
  const filled=(await call(fresh,'restore.apply',{planId:two.planId,confirmed:true})).result as BackupRestorePlan
  const finalText=readFileSync(join(two.directory,latestName),'utf8')
  assert.equal(finalText,corrected)
  assert.equal(readFileSync(join(two.directory,filename),'utf8'),candidate.text)
  assert.deepEqual(readdirSync(two.directory).sort(),[filename,latestName].sort())
  evidence.delivery={acceptedFiles:0,firstBackup:receipt.backup,sameReceipt:true,
    latest:latest.data.projects[0].tasks.map(({version,status,reason,history})=>({version,status,reason,
      history:history?.map(h=>({version:h.version,fields:Object.keys(h).sort()}))})),
    originalInventory,freshInventory,originalPreview:summary(here),newDevicePreview:summary(there),recovered:summary(restored),
    originalDigest:fingerprint(candidate.text),restoredDigest:fingerprint(restoredText),latestDigest:fingerprint(corrected),
    afterSecondBackup:summary(two),afterSecondRestore:summary(filled),secondRestoredDigest:fingerprint(finalText)}
  // Two messages with the same visible text have deliberately different downstream effects.
  ownerOffline=true
  const before=await until(s=>!s.online)
  assert.ok(before.projects[0].control?.canRun)
  const draft='请核对本期数据。'
  const plain=randomUUID(), assigned=randomUUID(), deleted=randomUUID()
  await call(owner,'send',{conversationId,text:draft,requestId:plain})
  await call(owner,'send',{conversationId,text:draft,agentId,requestId:assigned})
  const {data:queued}=await call(owner,'send',{conversationId,text:draft,agentId,requestId:deleted})
  assert.equal(queued.outbox.length,3)
  const items=queued.outbox.map(row=>({intent:row.id===plain?'message':row.id===assigned?'assignment':'delete assignment',
    fields:Object.keys(row).sort(),text:row.text,status:row.status,minute:Math.floor(row.createdAt/60_000)}))
  assert.ok(items.every(i=>i.text===draft&&i.status==='pending'))
  await call(owner,'outbox.delete',{id:deleted})
  ownerOffline=false
  const back=await until(s=>s.online)
  assert.deepEqual(back.outbox.map(row=>row.id).sort(),[plain,assigned].sort())
  assert.equal(back.projects[0].tasks.length,before.projects[0].tasks.length)
  const {data:plainSent}=await call(owner,'outbox.send',{id:plain})
  assert.equal(plainSent.projects[0].tasks.length,before.projects[0].tasks.length)
  await call(owner,'outbox.send',{id:assigned})
  const sent=await until(s=>s.projects[0].tasks.some(t=>t.title===draft && t.status==='submitted'))
  const messages=sent.messages.filter(m=>m.mine&&m.text===draft)
  assert.equal(messages.length,2)
  assert.equal(messages.filter(m=>m.assigneeId===agentId).length,1)
  assert.equal(sent.projects[0].tasks.length,before.projects[0].tasks.length+1)
  const posted=messages.find(m=>m.assigneeId===agentId)!
  assert.equal(sent.projects[0].tasks.filter(t=>t.sourceMessageId===posted.id).length,1)
  assert.equal(sent.outbox.length,0)
  evidence.outbox={items,afterDelete:back.outbox.length,reconnectedAutoDispatch:0,ordinaryTasks:0,assignedTasks:1,
    sourceMatches:true,remaining:sent.outbox.length}
  evidence.passed=true
} finally {
  await Promise.all([owner.close(),member.close(),fresh.close()])
  db.close()
  writeNew(join(directory,'check.json'),evidence)
  console.log(JSON.stringify(evidence,null,2))
}

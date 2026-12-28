// Read-only checks for a completed live run. Screenshots, raw requests and
// answer bytes are compared to the capture taken during the same run.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

const base = resolve(import.meta.dirname,'../../../artifacts/stop-private-trial/artifacts/live-desk')
const run = process.argv[2]
assert.match(run??'',/^run-[a-zA-Z0-9_-]{6}$/)
const dir=join(base,run)
assert.equal(realpathSync.native(dir),dir)
const get=(...path)=>readFileSync(join(dir,...path))
const read=(...path)=>JSON.parse(get(...path).toString('utf8').replace(/^\uFEFF/,''))
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const trace=read('evidence.json')
assert.ok(trace.completed && trace.summary?.privacyChecked && !trace.failure)
assert.deepEqual(trace.errors,[])
const {room,manager,privateRoom,privateIds,chatFiles}=trace.summary
assert.ok(chatFiles?.length,'需要采用等待私聊实际发出后再点击确认的记录')
const snapshots={}
for(const s of trace.steps){
  assert.deepEqual(read(s.name+'.json'),s)
  assert.equal(digest(get(s.name+'.png')),s.sha256)
  snapshots[Number(s.name.slice(0,2))]=s
}
const messages=id=>snapshots[id].host.messages
const project=id=>snapshots[id].host.projects.find(p=>p.conversationId===room)
const tasks=id=>project(id).tasks
const statuses=id=>tasks(id).map(t=>t.status)
assert.equal(trace.steps.length,19)
assert.notEqual(snapshots[2].host.accountId,snapshots[3].host.accountId)
const [en,zh,merge]=tasks(2)
assert.notEqual(en.assigneeId,zh.assigneeId)
assert.deepEqual(merge.dependsOn.sort(),[en.id,zh.id].sort())
assert.deepEqual(statuses(2),['running','running','waiting'])
assert.deepEqual(statuses(5),statuses(2))
assert.deepEqual(statuses(8),statuses(2))
assert.deepEqual(statuses(9),['paused','running','waiting'])
assert.deepEqual(statuses(15),['paused','submitted','waiting'])
assert.deepEqual(statuses(18),['paused','submitted','waiting','submitted'])
assert.equal(tasks(15)[0].pauseId,tasks(18)[0].pauseId)
assert.equal(tasks(18)[0].assigneeId,en.assigneeId)
assert.ok(!tasks(18)[0].text && !tasks(18)[0].reassignment)
assert.ok(tasks(18)[2].dependsOn.includes(en.id))
assert.ok(tasks(18)[2].blockers.includes('等待前置成果'))
assert.deepEqual(messages(3).map(m=>m.id),messages(6).map(m=>m.id))
const priv=messages(5)
assert.equal(priv.length,2)
assert.equal(priv[0].text,'请停下英文版')
assert.equal(priv[1].agentId,en.assigneeId)
assert.ok(priv.every(m=>m.conversationId===privateRoom))
const publicChecks=trace.steps.filter(s=>s.device==='B').map(s=>[s.body,s.host])
for(const s of trace.steps.filter(s=>s.device==='A'))publicChecks.push(s.host.projects,s.host.messages.filter(m=>m.conversationId===room))
const pausePosts=messages(10).slice(messages(3).length)
assert.deepEqual(pausePosts.map(m=>m.agentId),[en.assigneeId,manager])
assert.match(pausePosts[0].text,/@管理员.*英文版.*影响.*群主确认/)
assert.match(pausePosts[1].text,/1 项工作直接依赖.*独立步骤.*群主确认/)
assert.ok(messages(13).every(m=>!m.text.includes('同意转达')))
const relay=messages(14).filter(m=>m.text.includes('同意转达'))
assert.equal(relay.length,1)
assert.equal(relay[0].agentId,en.assigneeId)
assert.equal(messages(14).filter(m=>m.text.startsWith('工作计划')).length,1)
const plans=messages(19).filter(m=>m.text.startsWith('工作计划'))
assert.equal(plans.length,2)
assert.match(plans[1].text,/中文版单行稿/)
assert.equal(project(2).goalVersion,project(18).goalVersion)
const actions=trace.actions.filter(a=>a.action.startsWith('project.'))
assert.deepEqual(actions.map(a=>a.action),['project.plan','project.pausePrivate','project.relayPause','project.plan'])
assert.ok(actions.every(a=>a.device==='A'&&a.ok))
for(const a of actions.slice(1,3)){
  assert.equal(a.input.taskId,en.id)
  assert.equal(a.input.agentId,en.assigneeId)
  assert.equal(a.input.privateConversationId,privateRoom)
  assert.deepEqual(Object.keys(a.input).sort(),['agentId','conversationId','privateConversationId','requestId','taskId'])
}
assert.equal(priv[1].status,'sent')
assert.equal(trace.model.length,3+chatFiles.length)
assert.equal(readdirSync(join(dir,'requests')).length,trace.model.length)
assert.equal(readdirSync(join(dir,'answers')).length,trace.model.length-1)
assert.equal(readdirSync(join(dir,'captured')).length,trace.model.length-1)
const evidence=[]
for(const [i,entry] of trace.model.entries()){
  const file=entry.file
  const packet=read('requests',file)
  const prompt=packet.messages.at(-1).content
  if(chatFiles.includes(file)){
    assert.equal(entry.status,'answered')
    assert.ok(packet.messages.some(m=>m.role==='user'&&m.content===priv[0].text))
    assert.ok(entry.finishedAt<=snapshots[5].at)
    if(file===chatFiles.at(-1))assert.equal(read('answers',file).answer,priv[1].text)
  } else {
    publicChecks.push(packet)
  }
  if(entry.status==='aborted'){
    assert.ok(i<2 && prompt.includes(en.title))
    assert.ok(!existsSync(join(dir,'answers',file)))
    assert.ok(!existsSync(join(dir,'captured',file)))
    assert.ok(entry.finishedAt>=actions[1].at && entry.finishedAt<=snapshots[10].at)
  }else{
    const receipt=read('captured',file)
    assert.equal(entry.transmission,receipt.transmission)
    assert.equal(receipt.requestDigest,digest(get('requests',file)))
    assert.equal(receipt.answerDigest,digest(get('answers',file)))
    const {answer,calls}=read('answers',file)
    const returned=receipt.response.choices[0].message
    if(calls){
      assert.deepEqual(returned.tool_calls.map(c=>({name:c.function.name,args:JSON.parse(c.function.arguments)})),calls)
      const following=read('requests',trace.model[i+1].file)
      for(const c of returned.tool_calls){
        assert.ok(following.messages.some(m=>m.role==='tool'&&m.tool_call_id===c.id))
      }
    } else assert.equal(returned.content,answer)
    if(i<2)assert.equal(tasks(15)[1].text,answer)
    if(i===trace.model.length-1)assert.equal(tasks(18)[3].text,answer)
  }
  evidence.push({file,status:entry.status,prompt:prompt.slice(-95)})
}
const publicData=JSON.stringify(publicChecks)
for(const secret of [priv[0].text,priv[1].text,privateRoom,...privateIds])assert.ok(!publicData.includes(secret))
console.log(JSON.stringify({run,steps:trace.steps.length,model:evidence,actions:actions.map(a=>a.action),
  group:messages(19).map(m=>[m.senderName,m.text]),memberTasks:snapshots[19].host.projects.length,
  privateLeak:false,verified:true},null,2))

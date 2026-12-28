import assert from 'node:assert/strict'
import {readFileSync,readdirSync} from 'node:fs'
import {basename,join} from 'node:path'
import {fingerprint} from '../../review/bridge.ts'
import {cases} from './cases.mjs'

const dir=process.argv[2]
assert.ok(dir&&/^contrast-[a-z0-9]{6}$/i.test(basename(dir)))
const raw=file=>readFileSync(join(dir,file))
const get=file=>JSON.parse(raw(file))
const scenario=get('scenario.json')
const trace=get('trace.json')
const {groups,ids,agentId}=trace
assert.equal(scenario.frozen,'1970e9809d8a72fbf38a48cc821bcf7429798bea6c8a409faba0df677b8bf251')
assert.equal(new Set(Object.values(groups).map(g=>g.managerId)).size,7)
assert.equal(trace.requests,6)
const names=Array.from({length:trace.requests},(_,i)=>String(i+1).padStart(2,'0')+'.json')
for(const sub of ['requests','answers','captured']) assert.deepEqual(readdirSync(join(dir,sub)).sort(),names)
for(const name of names){
  const receipt=get('captured/'+name)
  const request=get('requests/'+name)
  const answer=get('answers/'+name)
  assert.equal(fingerprint(raw('requests/'+name)),receipt.requestDigest)
  assert.equal(fingerprint(raw('answers/'+name)),receipt.answerDigest)
  assert.equal(receipt.response.choices[0].message.content,answer.answer)
  const prompt=request.messages.findLast(m=>m.role==='user')?.content
  assert.ok(prompt.includes(['01.json','06.json'].includes(name)?cases.E.text:cases.D.assignment))
  assert.ok(request.messages.some(m=>m.role==='system'&&m.content.includes('小程')))
  if(name==='01.json') assert.ok(receipt.kind==='empty-fault'&&answer.answer==='')
  else if(name==='06.json') assert.ok(receipt.kind===(scenario.retryFrom?'replay':'live')&&answer.answer==='YC-284')
  else assert.ok(receipt.kind==='replay'&&answer.answer==='There are seven boxes in the warehouse.')
}
const checks={}
for(const [file,hash] of Object.entries(trace.checks)) {
  assert.equal(fingerprint(raw(file)),hash)
  const shot=get(file)
  assert.ok(shot.messages.every(m=>m.status==='sent'&&m.conversationId===groups[shot.key].id&&
    (!m.agentId||m.agentId===(m.manager?groups[shot.key].managerId:agentId))))
  checks[file]=shot
}
const snapshot=(key,phase)=>checks[key+'-'+phase+'.json']
const matrix={}
for(const {key,reply,assign} of scenario.matrix){
  const before=snapshot(key,'before')
  const late=snapshot(key,'late')
  const original=before.messages.find(m=>m.id===ids[key].original)
  const prompt=before.messages.find(m=>m.id===ids[key].manager)
  assert.ok(original.mine&&original.text===cases.D.text)
  assert.ok(prompt.manager&&prompt.createdAt-original.createdAt>=180000)
  assert.equal(before.tasks.length,0)
  const clarification=late.messages.find(m=>m.id===ids[key].clarification)
  assert.equal(clarification.text,cases.D.assignment)
  assert.equal(clarification.assigneeId,assign?agentId:undefined)
  assert.equal(clarification.replyTo,ids[key][reply])
  assert.ok(late.hostMs-original.createdAt>=600000)
  assert.equal(late.tasks.length,assign?(key==='independent'?2:1):0)
  for(const task of late.tasks) {
    assert.ok(task.status==='submitted'&&task.version==='v1'&&task.assigneeId===agentId)
    assert.equal(task.text,'There are seven boxes in the warehouse.')
    assert.ok([ids[key].clarification,ids[key].again].includes(task.sourceMessageId))
  }
  assert.equal(new Set(late.tasks.map(t=>t.sourceMessageId)).size,late.tasks.length)
  assert.equal(new Set(late.tasks.map(t=>t.id)).size,late.tasks.length)
  const req=late.requests.find(r=>r.messageId===original.id)
  const summary={origin:req.status,requests:late.requests.map(r=>r.status),tasks:late.tasks.map(t=>t.status),
    managerPosts:late.messages.filter(m=>m.manager).length}
  assert.deepEqual(trace.results[key],summary)
  matrix[key]={...summary,linked:!!req.taskId&&late.tasks.some(t=>t.id===req.taskId)}
}
const failed=snapshot('empty','failed'),paused=snapshot('empty','before-retry'),retried=snapshot('empty','retried')
assert.ok(paused.hostMs-failed.hostMs>=600000)
assert.equal(failed.tasks[0].status,'failed')
assert.equal(paused.tasks[0].status,'failed')
assert.ok(!paused.tasks[0].text&&!paused.tasks[0].version)
assert.equal(trace.retry.pauseId,paused.tasks[0].pauseId)
assert.equal(trace.retry.taskId,failed.tasks[0].id)
assert.equal(retried.tasks.length,1)
assert.equal(retried.tasks[0].id,failed.tasks[0].id)
assert.equal(retried.tasks[0].sourceMessageId,failed.tasks[0].sourceMessageId)
assert.equal(retried.tasks[0].status,'submitted')
assert.equal(retried.tasks[0].text,'YC-284')
assert.equal(retried.tasks[0].version,'v1')
const idle=snapshot('idle','late')
assert.ok(snapshot('idle','before').messages.length===0)
assert.ok(idle.messages[0].createdAt-snapshot('idle','before').lastReview>=600000)
const first=idle.messages.find(m=>m.manager)
assert.equal(trace.firstIdlePromptMs,first?first.createdAt-idle.messages[0].createdAt:null)
console.log(JSON.stringify({directory:basename(dir),wallMs:trace.time.realMs-scenario.time.realMs,
  clockShiftMs:trace.time.offset,checks:Object.keys(checks).length,requests:names.length,
  firstIdlePromptMs:trace.firstIdlePromptMs,matrix,retry:{sameTask:true,version:retried.tasks[0].version,
    before:paused.messages.filter(m=>m.manager).map(m=>m.text),after:retried.messages.filter(m=>m.manager).map(m=>m.text)}},null,2))

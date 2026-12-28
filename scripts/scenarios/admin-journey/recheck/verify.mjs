import assert from 'node:assert/strict'
import {join,basename} from 'node:path'
import {readFileSync,readdirSync} from 'node:fs'
import {fingerprint} from '../../../review/bridge.ts'

const dir=process.argv[2]
assert.ok(dir&&/^integrated-[a-z0-9]{6}$/i.test(basename(dir)))
const raw=f=>readFileSync(join(dir,f))
const get=f=>JSON.parse(raw(f))
const plan=get('scenario.json')
const trace=get('trace.json')
const {scenarios,inputs}=plan
const {start,end,actions,results,sent,rooms,ids}=trace
assert.equal(inputs['scripts/scenarios/admin-journey/recheck/scenarios.mjs'],'b69ea13131c96240c62ba6eb9259d1ecd3fdefa99e82b73686f87ab6e3328119')
assert.deepEqual(trace.errors,[])
assert.ok(Object.keys(get('build.json')).some(k=>k.endsWith('.js')))
assert.equal(rooms.owner.memberIds.length,2)
assert.equal(new Set(Object.values(rooms).map(r=>r.managerId)).size,6)
assert.ok(actions.length>0&&actions.every(a=>a.online))
assert.ok(Math.abs(end.wall-start.wall-end.monotonic+start.monotonic)<1500,'实际时钟与单调时钟不一致')
assert.equal(actions.filter(a=>a.action==='send').length,9)
assert.equal(actions.filter(a=>a.action==='project.retry').length,1)
assert.equal(trace.failure,1)
assert.equal(trace.live,2)
const ports=[]
for(const [part,files] of [['failure',['01.json']],['live',['01.json','02.json']]]) {
  for(const d of ['answers','requests','captured'])assert.deepEqual(readdirSync(join(dir,part,d)).sort(),files)
  for(const file of files) {
    const name=d=>part+'/'+d+'/'+file
    const request=get(name('requests'))
    const answer=get(name('answers')).answer
    const receipt=get(name('captured'))
    assert.equal(receipt.requestDigest,fingerprint(raw(name('requests'))))
    assert.equal(receipt.answerDigest,fingerprint(raw(name('answers'))))
    assert.equal(receipt.response.choices[0].message.content,answer)
    assert.ok(receipt.received.monotonic>=receipt.issued.monotonic)
    assert.equal(receipt.mode,part==='failure'?'empty-fault':'live')
    assert.ok(request.messages.some(m=>m.role==='system'&&m.content.includes('叶青')))
    ports.push({part,file,answer,asked:receipt.issued.wall,prompt:request.messages.findLast(m=>m.role==='user').content})
  }
}
assert.deepEqual(ports.map(p=>p.answer),['','B-318','HJ-590'])
assert.equal(ports[0].prompt,ports[2].prompt)
assert.ok(ports[0].prompt.includes(scenarios.blank.text))
assert.ok(ports[1].prompt.includes(scenarios.scope.assignment)&&!ports[1].prompt.includes('南厅'))
assert.ok(ports[0].asked>=sent.blank.at&&ports[0].asked<sent.quiet.at)
assert.ok(ports[1].asked>=sent.assignment.at&&ports[1].asked<ports[2].asked)
assert.ok(actions.find(a=>a.action==='project.retry').wall>=ports[1].asked)
assert.equal(results.length,26)
assert.ok(actions.filter(a=>a.action==='send').every(a=>a.input.conversationId===a.room))
const shots={}
for(const {name,json,owner,member} of results) {
  const file=name+'.json'
  assert.equal(fingerprint(raw(file)),json)
  if(owner)assert.equal(fingerprint(raw(name+'-owner.png')),owner)
  if(member)assert.equal(fingerprint(raw(name+'-member.png')),member)
  const s=shots[name]=get(file)
  assert.deepEqual(s.room,rooms[s.key])
  for(const who of ['owner','member']) {
    const view=s.views[who]
    assert.ok(view.messages.every(m=>m.status==='sent'&&m.conversationId===s.room.id))
    assert.ok(view.messages.every(m=>!m.agentId||m.agentId===(m.manager?s.room.managerId:ids.worker)))
    assert.equal(view.messages[0].text,scenarios[s.key].text)
    assert.equal(view.messages[0].id,sent[s.key].id)
    assert.equal(view.messages[0].senderId,ids[scenarios[s.key].by??'owner'])
    if(['before','due','repeat'].includes(s.phase)) {
      assert.equal(view.screen.length,view.messages.length)
      assert.ok(view.messages.every((m,i)=>view.screen[i].includes(m.text)))
      assert.ok(view.messages[0].createdAt<=s.wall)
    }
  }
  if(['before','due','repeat'].includes(s.phase))assert.deepEqual(s.views.owner.messages.map(m=>m.id),s.views.member.messages.map(m=>m.id))
}
const snap=(key,phase='repeat')=>shots[key+'-'+phase]
const posts=(key,phase)=>snap(key,phase).views.owner.messages.filter(m=>m.manager)
const tasks=(key,phase)=>snap(key,phase).views.owner.tasks
const requests=(key,phase)=>snap(key,phase).diagnostic.requests
const report={}
for(const key of Object.keys(scenarios)){
  const before=snap(key,'before')
  const due=snap(key,'due')
  const repeat=snap(key)
  assert.ok(before.wall-sent[key].at<180000)
  assert.ok(due.wall-sent[key].at>=180000&&repeat.wall-due.wall>=10000)
  assert.deepEqual(posts(key,'due').map(m=>m.id),posts(key).map(m=>m.id))
  assert.ok(repeat.failure===1&&repeat.live===0)
  const replies=posts(key)
  report[key]={firstMs:replies.length?replies[0].createdAt-sent[key].at:null,waitedMs:repeat.wall-sent[key].at,
    before:posts(key,'before').length,after:replies.length,managerText:replies[0]?.text,
    requests:requests(key).map(r=>r.status),tasks:tasks(key).map(t=>t.status)}
}
assert.equal(tasks('blank').length,1)
const stalled=tasks('blank')[0]
assert.ok(stalled.status==='failed'&&stalled.pauseId&&!stalled.text&&!stalled.version)
assert.equal(snap('blank').diagnostic.tasks[0].status,'paused')
assert.ok(posts('blank').length===1&&posts('blank')[0].text.includes(stalled.id)&&posts('blank')[0].text.includes('暂停'))
const retry=actions.find(a=>a.action==='project.retry').input
assert.equal(retry.taskId,stalled.id)
assert.equal(retry.pauseId,stalled.pauseId)
assert.equal(tasks('blank','retried').length,1)
const resumed=tasks('blank','retried')[0]
assert.equal(resumed.id,stalled.id)
assert.equal(resumed.version,'v1')
assert.equal(resumed.text,'HJ-590')
assert.equal(resumed.sourceMessageId,sent.blank.id)
assert.equal(resumed.status,'submitted')
assert.equal(trace.candidate,resumed.text)
assert.equal(posts('blank','retried').filter(m=>m.text.includes('暂停')).length,1)
assert.equal(posts('blank','retried').filter(m=>m.text.includes('已恢复')).length,1)
assert.deepEqual([posts('quiet'),requests('quiet'),tasks('quiet')],[[],[],[]])
assert.equal(report.owner.before,0)
assert.ok(report.owner.firstMs>=180000&&report.owner.after===1&&report.owner.managerText.includes('负责人'))
assert.equal(report.scope.before,1)
assert.equal(report.scope.after,1)
assert.ok(report.scope.firstMs>=0&&report.scope.firstMs<180000&&report.scope.managerText.includes('范围'))
assert.equal(sent.supplement.replyTo,posts('scope')[0].id)
assert.ok(snap('scope').wall-sent.supplement.at>=180000)
assert.equal(requests('scope').length,1)
const [req]=requests('scope')
assert.equal(req.questionMessageId,posts('scope')[0].id)
assert.deepEqual(req.supplements,[{messageId:sent.supplement.id,text:scenarios.scope.supplement}])
assert.equal(sent.assignment.replyTo,sent.supplement.id)
assert.equal(tasks('scope','assigned').length,1)
const assigned=tasks('scope','assigned')[0]
assert.equal(assigned.sourceMessageId,sent.assignment.id)
assert.equal(assigned.text,'B-318')
assert.equal(assigned.version,'v1')
assert.equal(assigned.status,'submitted')
assert.equal(assigned.assigneeId,ids.worker)
assert.equal(requests('scope','assigned').length,1)
assert.equal(requests('scope','assigned')[0].taskId,assigned.id)
assert.equal(snap('scope','assigned').diagnostic.tasks[0].origin.messageId,sent.scope.id)
assert.equal(sent.response.replyTo,sent.answered.id)
for(const who of ['owner','member']) {
  const m=snap('answered','before').views[who].messages[1]
  assert.equal(m.id,sent.response.id)
  assert.equal(m.senderId,ids.member)
  assert.equal(m.text,scenarios.answered.response)
}
for(const key of ['quiet','owner','member','answered','scope'])assert.equal(tasks(key).length,0)
const summary={run:basename(dir),wallMs:end.wall-start.wall,monotonicMs:end.monotonic-start.monotonic,
  browser:trace.browser,changedDuringRun:trace.changedDuringRun,checks:results.length,
  statePolls:Object.fromEntries(['owner','member'].map(who=>[who,actions.filter(a=>a.who===who&&a.action==='state').length])),
  controls:{blankRetrySameTask:true,scopeAssignmentLinked:true,scopeSupplementHeldMs:snap('scope').wall-sent.supplement.at,
    memberReplyDelayMs:sent.response.at-sent.answered.at},report,
  observations:{noMemberIntake:requests('member').length===0&&posts('member').length===0,
    answeredStillFollowed:!!posts('answered').length&&posts('answered')[0].text===posts('owner')[0].text},
  calls:ports.map(({part,file,answer})=>({part,file,answer})),build:fingerprint(raw('build.json')),trace:fingerprint(raw('trace.json'))}
console.log(JSON.stringify(summary,null,2))


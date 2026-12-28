import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const asJSON=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
const textOf=p=>p.messages.filter(m=>m.role==='user').map(m=>m.content).join('\n')

function checkTransport(dir,plan,turns,traceOnly,stationery) {
  let count=0
  const transmissions=new Set(),calls=new Set(),summary=[]
  assert.deepEqual(turns.map(t=>t.id),traceOnly?['D']:['A','B','C','D'])
  for(const turn of turns) {
    const {first,last,id,content}=turn
    const index='ABCD'.indexOf(id)
    assert.equal(first,count+1)
    const value=plan.assignments[index].split('：')[1]
    const expected={characters:Array.from(value).length,lines:value.split(/\r\n|\r|\n/u).length,bytes:Buffer.byteLength(value)}
    const text='【本机统计】共 '+expected.characters+' 个字符，'+expected.lines+' 行，UTF-8 占 '+expected.bytes+' 字节。'
    const proposals=[]
    let context='',measurement
    for(let i=first;i<=last;i++) {
      count++
      const name=String(i).padStart(2,'0')+'.json'
      const raw=part=>readFileSync(join(dir,part,name))
      const packet=asJSON(raw('requests')),reply=asJSON(raw('answers')),receipt=asJSON(raw('captured'))
      assert.equal(hash(raw('requests')),receipt.requestDigest)
      assert.equal(hash(raw('answers')),receipt.answerDigest)
      assert.ok(receipt.transmission&&!transmissions.has(receipt.transmission))
      transmissions.add(receipt.transmission)
      assert.ok(receipt.receivedAt>=receipt.issuedAt)
      assert.ok(textOf(packet).includes(plan.assignments[index]+'\n\n项目目标\n'+plan.goal))
      if(i===first)context=packet.messages.map(m=>m.content).join('\n')
      assert.deepEqual(packet.messages.flatMap(m=>m.tool_calls??[]),proposals)
      for(const call of proposals) {
        const rows=packet.messages.filter(m=>m.role==='tool'&&m.tool_call_id===call.id)
        assert.equal(rows.length,1)
        const result=JSON.parse(rows[0].content)
        if(call.function.name==='find_tool') {
          assert.equal(result.status,'succeeded')
          continue
        }
        assert.equal(call.function.name,'text_stats')
        assert.deepEqual(JSON.parse(call.function.arguments),{text:value})
        assert.equal(result.status,'succeeded')
        assert.deepEqual(result.output,expected)
        measurement=result.output
      }
      const {message,finish_reason}=receipt.response.choices[0]
      if(i===last) {
        assert.equal(finish_reason,'stop')
        assert.deepEqual(reply,{answer:message.content})
        assert.equal(message.content.trim(),content)
      } else {
        assert.equal(finish_reason,'tool_calls')
        assert.deepEqual(reply.calls,message.tool_calls.map(c=>({name:c.function.name,args:JSON.parse(c.function.arguments)})))
        for(const c of message.tool_calls) {
          assert.ok(!calls.has(c.id)&&packet.tools.some(t=>t.function.name===c.function.name))
          calls.add(c.id)
          proposals.push(c)
        }
      }
    }
    assert.deepEqual(measurement,expected)
    const hint=context.split('\n').find(s=>/经验线索|可选技能/u.test(s))
    const observed=index<2?text:index===2&&!stationery?text.replace('【本机统计】',''):text.replace('共 '+expected.characters+' 个','共 '+(expected.characters+1)+' 个')
    assert.equal(content,observed)
    summary.push({id,first,last,task:plan.assignments[index],type:index<2?'独立代答':'人工故障',output:content,
      expected:text,measurement,hint:hint??null,tools:proposals.map(c=>c.function.name)})
  }
  for(const folder of ['requests','answers','captured'])assert.equal(readdirSync(join(dir,folder)).length,count)
  return {count,summary}
}

export function verify(dir) {
  const read=file=>asJSON(readFileSync(join(dir,file)))
  const {plan,inputs,node,traceOnly,stationery}=read('scenario.json')
  const {answers,events,shots,steps,errors,workspaceEmpty,project,relogin}=read('browser.json')
  assert.ok(relogin&&workspaceEmpty)
  assert.deepEqual(errors,[])
  const transport=checkTransport(dir,plan,answers,traceOnly,stationery)
  const turns=transport.summary
  assert.equal(turns[0].hint,null)
  const phases={}
  for(const {name,hash:h} of steps) {
    const file=name+'.json'
    assert.equal(hash(readFileSync(join(dir,file))),h)
    const step=read(file)
    assert.equal(step.name,name)
    assert.ok(!phases[name])
    phases[name]=step
  }
  for(const [name,h] of Object.entries(shots))assert.equal(hash(readFileSync(join(dir,name))),h)
  assert.equal(events.filter(e=>e.action==='skill.get').length,traceOnly?0:2)
  const revisions=events.filter(e=>e.action==='project.revise')
  assert.deepEqual(revisions.map(e=>e.input.corrected??false),traceOnly?[true]:stationery?[false,false,true]:[true,false,true])
  for(const e of events) {
    assert.equal(e.status,200)
    if(e.action.startsWith('project.'))assert.equal(e.input.conversationId,project)
  }
  const activity=read('revisions.json')
  assert.equal(activity.length,revisions.length)
  for(const {input} of revisions)assert.ok(activity.some(row=>row[2]===input.taskId&&row[4]==='修订成果'))
  for(const turn of turns)assert.ok(phases[turn.id+'1-submitted'].screen.includes(turn.output))
  assert.deepEqual(phases['D2-accepted'].lessons,phases['D2-reopened'].lessons)
  assert.deepEqual(phases['D2-accepted'].lessons,phases.reopened.lessons)
  if (traceOnly) {
    const correction=phases['D2-revised'].lessons.flatMap(l=>l.events).find(e=>e.outcome==='correction')
    const fixed=phases['D2-accepted'].lessons.flatMap(l=>l.events).find(e=>e.feedback==='accepted')
    assert.ok(correction&&fixed)
    assert.equal(correction.taskId,fixed.taskId)
    assert.equal(correction.deliveryId,fixed.deliveryId)
    assert.deepEqual([correction.artifactVersion,fixed.artifactVersion],['v1','v2'])
    assert.equal(revisions[0].input.text,turns[0].expected)
    const expanded=phases['D2-expanded'].screen, timeline=phases.timeline.screen
    assert.ok(expanded.includes('修订前后对照')&&expanded.includes(turns[0].expected))
    assert.ok(timeline.includes('群主提交修订稿'))
    return { schema:1,node,inputs,project,transport,
      proof:{correctedNumericalErrorConfirmed:correction.methodConfirmed,
        numericalErrorScored:phases['D2-revised'].lessons.some(l=>l.failureCount>0),
        totals:{successes:phases.reopened.lessons.reduce((n,l)=>n+l.successCount,0),
          failures:phases.reopened.lessons.reduce((n,l)=>n+l.failureCount,0)},
        expanded,oldTextInComparison:expanded.includes(turns[0].output),
        oldTextInTimeline:timeline.includes(turns[0].output),userFacingRows:activity.map(row=>row.slice(4)),reloginStable:true},
      hashes:{screenshots:Object.keys(shots).length,stages:steps.length}}
  }
  assert.match(turns[1].hint,/1 成，0 败，其中 1 次成功仅有程序自评/u)
  assert.match(turns[2].hint,/可选技能 文本计数核对 v1/u)
  assert.match(turns[3].hint,/可选技能 文本计数核对 v1/u)
  assert.ok(phases['before-acceptance'].screen.includes('还没有可用技能'))
  assert.ok(phases['after-one'].screen.includes('还没有可用技能'))
  const skill=read('after-two-skill.json')
  assert.equal(skill.source,'learned')
  assert.equal(skill.name,'文本计数核对')
  assert.equal(skill.scopeId,project)
  assert.equal(skill.status,'已启用')
  assert.equal(skill.activeRevision,1)
  assert.deepEqual(skill.checks.map(c=>[c.label,c.passed]),[['多行文本',true],['空文本',true],['多字节字符',true]])
  assert.deepEqual(read('reopened-skill.json'),skill)
  const initial=phases['A1-submitted'].lessons[0]
  const main=name=>phases[name].lessons.find(l=>l.id===initial.id)
  const table=Object.keys(phases).map(name=>{
    const {successCount,failureCount,score,caseCount,acceptedCases,unresolved}=main(name)
    assert.equal(score,successCount/(successCount+2*failureCount+2))
    return {name,successCount,failureCount,score,caseCount,acceptedCases,unresolved}
  })
  assert.deepEqual([main('A1-submitted').successCount,main('B1-submitted').successCount],[1,2])
  assert.deepEqual(['B1-submitted','A1-accepted','B1-accepted'].map(n=>main(n).acceptedCases),[0,1,2])
  assert.deepEqual(main('B1-accepted').facts.map(f=>f.feedbackTypes),[['self','accepted'],['self','accepted']])
  assert.equal(new Set(main('B1-accepted').facts.map(f=>f.deliveryId)).size,2)
  if (stationery) {
    assert.ok(inputs['isolated/index.html']&&!inputs['dist/index.html'])
    const noPeriod=s=>s.replace(/。$/u,'')
    assert.deepEqual(revisions.map(e=>e.input.text),[noPeriod(turns[1].expected),noPeriod(turns[2].expected),turns[3].expected])
    assert.equal(turns[0].output,turns[3].output)
    const eventsAt=name=>phases[name].lessons.flatMap(l=>l.events)
    const delta=(before,after)=>{
      const prior=new Set(eventsAt(before).map(e=>e.eventId))
      const added=eventsAt(after).filter(e=>!prior.has(e.eventId))
      assert.equal(added.length,1)
      return added[0]
    }
    const b=delta('after-two','B2-revised')
    const c=delta('C1-submitted','C2-revised')
    const d=delta('D1-submitted','D2-revised')
    const fixed=delta('D2-revised','D2-accepted')
    assert.deepEqual([b.outcome,c.outcome,d.outcome,fixed.outcome],['change','change','correction','success'])
    for (const name of ['B2','C2','D2']) {
      const before=phases[name==='B2'?'after-two':name[0]+'1-submitted'].receipts
      assert.deepEqual(phases[name+'-revised'].receipts,before)
      assert.deepEqual(phases[name+'-accepted'].receipts,before)
    }
    assert.deepEqual(main('B2-accepted'),main('C1-submitted'))
    assert.deepEqual(main('C2-accepted'),main('D1-submitted'))
    assert.equal(main('B2-revised').score,main('after-two').score)
    assert.equal(main('C2-revised').score,main('C1-submitted').score)
    assert.equal(main('B2-accepted').acceptedCases,2)
    assert.equal(main('D1-submitted').failureCount,0)
    assert.equal(main('D1-submitted').score,4/6)
    assert.equal(d.taskId,fixed.taskId)
    assert.equal(d.deliveryId,fixed.deliveryId)
    assert.notEqual(d.deliveryId,main('A1-submitted').facts[0].deliveryId)
    assert.deepEqual([d.artifactVersion,fixed.artifactVersion],['v1','v2'])
    const ledger=phases.reopened.receipts
    assert.deepEqual(phases['D2-accepted'].receipts,ledger)
    assert.equal(new Set(ledger.map(e=>e.id)).size,7)
    assert.equal(new Set(ledger.map(e=>e.ref)).size,1)
    assert.ok(ledger.every(e=>e.status==='succeeded'&&e.attempts===1))
    const business=ledger.filter(e=>e.source==='business')
    const trials=ledger.filter(e=>e.source==='trial')
    assert.equal(business.length,4)
    assert.equal(trials.length,3)
    assert.equal(ledger.length,7)
    assert.deepEqual(trials.map(e=>e.sample),['line','empty','unicode'])
    assert.ok(trials.every(e=>e.passed))
    assert.deepEqual(trials.map(e=>[e.output.characters,e.output.lines,e.output.bytes]),[[3,2,5],[0,0,0],[1,1,4]])
    for(const [index,row] of business.entries()) {
      const turn=turns[index]
      assert.equal(row.arg,turn.task.split('：')[1])
      assert.deepEqual(row.output,turn.measurement)
      assert.ok(row.digestMatches&&row.stage==='settled'&&row.runStatus==='candidate')
      const packet=read('requests/'+String(turn.last).padStart(2,'0')+'.json')
      assert.equal(packet.messages.filter(m=>m.role==='tool'&&m.tool_call_id===row.callId).length,1)
    }
    const end=main('reopened')
    const scored=main('D2-revised').failureCount===1
    if(scored) {
      assert.match(d.steps,/转述/u)
      assert.equal(d.methodConfirmed,true)
      assert.equal(main('D2-revised').unresolved,1)
      assert.equal(main('D2-revised').acceptedCases,3)
      assert.equal(main('D2-revised').score,4/8)
      assert.deepEqual(main('D2-revised').facts[0],main('B1-accepted').facts[0])
      assert.deepEqual(fixed.resolves,[d.correctionId])
      assert.equal(end.unresolved,0)
      assert.deepEqual([end.successCount,end.failureCount,end.acceptedCases,end.score],[5,1,4,5/9])
    }
    assert.deepEqual(end.warnings,[])
    return { schema:2,node,inputs,project,transport,table,
      trial:{name:skill.name,status:skill.status,checks:skill.checks,revision:skill.activeRevision},
      proof:{numericalErrorScored:scored,correctionReason:d.steps,uncheckedChanges:[b.outcome,c.outcome],
        methodConfirmed:d.methodConfirmed,duplicateAnswerIndependent:d.deliveryId!==main('A1-submitted').facts[0].deliveryId,
        fixedResolves:fixed.resolves?.includes(d.correctionId)??false,
        totals:{successes:end.successCount,failures:end.failureCount,cases:end.acceptedCases,score:end.score},
        tool:{business:business.length,trials:trials.length,successes:ledger.filter(e=>e.status==='succeeded').length,
          failures:ledger.filter(e=>e.status==='failed').length,attempts:ledger.reduce((s,e)=>s+e.attempts,0),
          warnings:end.warnings},userFacingRows:activity.map(row=>row.slice(4)),
        expanded:phases['D2-expanded'].screen,reloginStable:true},hashes:{screenshots:Object.keys(shots).length,stages:steps.length}}
  }
  const c=main('C2-revised')
  const cEvent=c.events.at(-1)
  assert.equal(cEvent.outcome,'correction')
  assert.equal(cEvent.methodConfirmed,true)
  assert.equal(c.failureCount,1)
  assert.equal(c.unresolved,1)
  assert.equal(main('C2-accepted').unresolved,0)
  assert.deepEqual(main('C2-accepted').events.at(-1).resolves,[cEvent.correctionId])
  assert.equal(main('B2-revised').events.at(-1).outcome,'change')
  assert.equal(main('B2-revised').score,main('C2-accepted').score)
  assert.equal(main('B2-accepted').acceptedCases,main('C2-accepted').acceptedCases)
  assert.deepEqual(main('D1-submitted'),main('B2-accepted'))
  assert.deepEqual(revisions.map(r=>r.input.text),[turns[2].expected,turns[1].expected.replace(/。$/u,''),turns[3].expected])
  const d=phases['D2-revised'].lessons.flatMap(l=>l.events)
    .find(e=>e.outcome==='correction'&&e.eventId!==cEvent.eventId)
  assert.ok(d)
  const end=main('reopened')
  const replay={
    schema:1,node,inputs,project,transport,table,
    trial:{name:skill.name,status:skill.status,checks:skill.checks,revision:skill.activeRevision},
    proof:{independentAcceptedBeforeSkill:main('after-two').acceptedCases,
      correctionForMissingLabel:cEvent.methodConfirmed,correctedNumericalErrorConfirmed:d.methodConfirmed,
      numericalErrorScored:main('D2-revised').failureCount>main('D1-submitted').failureCount,
      numericalFixAddsCase:main('D2-accepted').acceptedCases>main('D2-revised').acceptedCases,
      userFacingRows:activity.map(row=>row.slice(4)),reloginStable:true,
      totals:{successes:end.successCount,failures:end.failureCount,cases:end.acceptedCases,score:end.score}},
    hashes:{screenshots:Object.keys(shots).length,stages:steps.length}
  }
  return replay
}
if(import.meta.main) {
  const result=verify(process.argv[2])
  console.log(JSON.stringify(result,null,2))
  if(process.argv.includes('--require-failure')&&!result.proof.numericalErrorScored) {
    console.error('勾选原做法有误后，错误字符数未计为一次失败')
    process.exitCode=1
  }
}

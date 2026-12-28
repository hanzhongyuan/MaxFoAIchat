import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'

const run = process.argv[2]
assert.match(run,/^run-[a-z0-9]{6}$/i)
const dir=resolve(import.meta.dirname,'../../../artifacts/memory-browser-live',run)
assert.equal(dir,realpathSync.native(dir))
const get=(...args)=>readFileSync(join(dir,...args))
const json=(...args)=>JSON.parse(get(...args))
const plan=json('plan.json'), evidence=json('evidence.json')
assert.equal(fingerprint(get('plan.json')),evidence.plan)
const late=process.argv.includes('--timeout')
assert.ok(!plan.smoke && (late ? !evidence.complete : evidence.complete))
const {requests,steps,actions,room}=evidence
const chat=[], compare=[], ids=new Set()
for (const {reply,role,ref,phase,raw,digest,transmission} of requests) {
  assert.match(reply,/^auxiliary-[0-9a-f]{16}\.md$/u)
  assert.equal(role,['check','extract'].includes(phase)?phase:'judge')
  assert.match(transmission,/^[a-f0-9-]{36}$/iu)
  assert.ok(!ids.has(transmission))
  ids.add(transmission)
  const q=json(role,'requests',reply.replace(/\.md$/,'.json'))
  assert.equal(q.ref,ref)
  assert.equal(q.reply,reply)
  assert.equal(fingerprint(JSON.stringify([transmission,q.role,q.input])),ref)
  const answer=get(role,'answers',reply)
  assert.deepEqual(answer,get(role,'captured',reply))
  assert.equal(fingerprint(answer),raw)
  const content=answer.toString('utf8').trim()
  assert.equal(fingerprint(content),digest)
  if(phase==='chat') chat.push({messages:q.input.messages,content})
  if(phase==='compare') compare.push(JSON.parse(content))
}
for(const role of ['check','extract','judge']) {
  const files=requests.filter(r=>r.role===role).map(r=>r.reply).sort()
  assert.ok(existsSync(join(dir,role,'DONE')))
  assert.deepEqual(readdirSync(join(dir,role,'requests')).sort(),files.map(f=>f.replace(/\.md$/,'.json')))
  for (const part of ['answers','captured']) assert.deepEqual(readdirSync(join(dir,role,part)).sort(),files)
}
for(const row of steps) {
  assert.match(row.name,/^[a-z0-9-]+$/u)
  assert.equal(fingerprint(get(row.name+'.png')),row.image)
  assert.equal(row.host.accountId,room[row.who])
  for(const m of row.host.memories) assert.equal(m.scopeId,room.scopeId)
}
const step=name=>steps.find(s=>s.name===name)
const find=(stage,action,who='owner')=>actions.find(a=>a.stage===stage && a.action===action && a.who===who)
const has=(row,name)=>row?.buttons.some(b=>b.name===name && !b.disabled)
if(late) {
  const extracted=find('03-standalone','memory.extract')
  const [start,check]=requests.map(q=>Date.parse(q.at))
  const elapsed=Date.parse(extracted.at)-start
  assert.equal(evidence.failure.stage,'03-standalone')
  assert.deepEqual(requests.map(r=>r.phase),['extract','check'])
  assert.ok(elapsed>180000 && check-start<180000 && Date.parse(extracted.at)-check<180000)
  assert.ok(extracted.ok && extracted.result.length===1 && !extracted.result[0].confirmed)
  assert.equal(extracted.result[0].text,plan.initial)
  assert.ok(!actions.some(a=>a.action==='memory.confirm'))
  const owner=step('failure-owner')
  assert.deepEqual(owner.host.memories,extracted.result)
  assert.ok(owner.screen.includes('本机响应超时，请先检查处理结果') && has(owner,'确认提炼') &&
    owner.screen.includes('提交了记忆建议') && step('failure-member').screen.includes('提交了记忆建议'))
  assert.deepEqual(step('failure-member').host.memories,[])
  console.log({run,elapsedMs:elapsed,firstMs:check-start,secondMs:Date.parse(extracted.at)-check,
    timeoutStillVisible:true,pending:owner.host.memories.length,confirmed:0,evidence:fingerprint(get('evidence.json'))})
  process.exit(0)
}
const initial=step('07-owner-confirmed').host.memories[0]
const single=(row,text,version)=>row?.host.memories.length===1 && row.host.memories[0].confirmed &&
  row.host.memories[0].id===initial.id && row.host.memories[0].text===text && row.host.memories[0].version===version
const checks={}
const check=(name,condition)=>{checks[name]=Boolean(condition)}
const abortedPolls=evidence.errors.filter(e=>e.action==='state' && e.reason==='net::ERR_ABORTED')
check('noExternalOrPageError',evidence.errors.length===abortedPolls.length)
const mixed=find('01-mixed','memory.extract')
const mixedResult=mixed?.result?.requestId===step('01-mixed')?.extra.requestId && mixed?.result?.requestId
  ?step('01-mixed').extra.result:mixed?.result
check('mixed',mixed?.ok && Array.isArray(mixedResult) && mixedResult.length===0 && mixed.start===mixed.end &&
  step('01-mixed').screen.includes('未提炼出新记忆。消息含否定表述，可单独发送仍有效的要求再提炼。'))
check('memberScope',!has(step('00-member-message'),'提炼候选记忆') && !has(step('00-member-message'),'指派') &&
  has(step('02-owner-chat'),'提炼候选记忆') && has(step('02-owner-chat'),'指派'))
check('memberTasks',step('10-member-tasks').screen.includes('本群的工作安排请查看群内计划和进度消息') &&
  step('10-member-tasks').host.tasks.length===0 && !has(step('10-member-tasks'),'发布计划'))
check('extracted',!step('04-member-pending').extra.manual &&
  step('03-standalone').extra.phases.join(',')==='extract,check' &&
  step('04-member-pending').host.memories.length===0 && step('05-owner-pending').host.memories[0]?.confirmed===false)
check('approval',!has(step('04-member-pending'),'确认') && has(step('05-owner-pending'),'确认') &&
  has(step('06-member-confirmed'),'建议修改') && single(step('06-member-confirmed'),plan.initial,1) &&
  single(step('07-owner-confirmed'),plan.initial,1))
check('compared',compare.length===1 && compare[0].kind==='conflict' && compare[0].proposed===plan.change &&
  compare[0].existing===plan.initial && !has(step('13-owner-change'),'确认') &&
  step('11-changed').extra.phases.join(',')==='extract,check,compare')
const blocked=find('14-punctuation','memory.save')
const stayed=name=>{
  const rows=step(name)?.host.memories
  return rows?.length===2 && rows.some(r=>r.id===initial.id && r.confirmed && r.version===1 && r.text===plan.initial) &&
    rows.some(r=>r.id===blocked?.input.id && !r.confirmed && r.warning?.includes('冲突') && r.text===plan.change)
}
check('punctuation',blocked && !blocked.ok && blocked.error.includes('冲突') &&
  blocked.input.text===plan.change+plan.punctuation && step('14-punctuation').extra.edit.status===400 &&
  blocked.start===blocked.end && step('14-punctuation').extra.disabledBefore && !step('14-punctuation').extra.disabledAfter &&
  single(step('15-member-after-edit'),plan.initial,1) && stayed('16-owner-after-edit'))
check('reject',find('17-reject','memory.delete')?.ok && single(step('17-member-original'),plan.initial,1))
for(const name of ['18-owner-history','19-member-history']) {
  const row=step(name)
  const h=row.extra.history
  check(name,single(row,plan.change,2) && h.length===2 &&
    h.every((m,i)=>m.confirmed && m.id===initial.id && m.version===i+1 && m.text===[plan.initial,plan.change][i]))
}
const firstId=step('08-first-task').extra.taskId
const before=step('09-first-accepted').host.tasks.find(t=>t.id===firstId)
const old=step('20-old-task')
const changed=old.host.tasks.find(t=>t.id===firstId)
check('needsReview',before?.status==='accepted' && has(step('09-first-accepted'),'正式交付') &&
  changed?.impact?.reaccept && !has(old,'正式交付') && !has(old,'验收通过') && has(old,'修订') &&
  old.screen.includes(plan.initial) && old.screen.includes(plan.change) && changed.text===plan.expected[0] &&
  changed.impact.changes.some(c=>c.id===initial.id && c.from===1 && c.to===2 &&
    c.kind==='updated' && c.before===plan.initial && c.after===plan.change))
check('twoPrompts',chat.length===2)
for(const [index,name] of ['08-first-task','21-next-task'].entries()) {
  const q=chat[index]
  const actual=step(name)
  const submitted=actual.host.tasks.find(t=>t.id===actual.extra.taskId)
  const messages=q?.messages.map(m=>m.content) ?? []
  const memories=messages.filter(m=>m.startsWith('【记忆 '))
  const expected=[plan.initial,plan.change][index]
  const wrong=plan.expected[1-index]
  check(name,memories.length===1 && memories[0].split('\n').slice(1).join('\n')===expected &&
    messages.some(m=>m.includes(plan.question)) && !messages.some(m=>m.includes(wrong)||m.includes('24册')) &&
    submitted?.status==='submitted' && submitted.text===actual.extra.content &&
    submitted.text===q.content && q.content===plan.expected[index])
}
// A revision of an already accepted task is submitted and accepted on a linked task.
const edit=find('22-revise-task','project.revise')
const accept=find('22-revise-task','project.accept')
const accepted=step('23-reaccepted')
const linked=accepted?.host.tasks.find(t=>t.id===firstId)
const revised=accepted?.host.tasks.find(t=>t.id===accept?.input.taskId)
const freshId=step('21-next-task').extra.taskId
check('reaccepted',edit?.ok && edit.input.taskId===firstId && edit.input.version==='v1' &&
  edit.input.text===plan.expected[1] && !edit.input.corrected && accept?.ok && accept.input.version==='v2' &&
  linked?.reason==='已关联修订任务' && linked.text===plan.expected[0] &&
  step('22-revised-task')?.extra.copiedFrom===freshId && ![firstId,freshId].includes(revised?.id) &&
  step('22-revised-task')?.host.tasks.some(t=>t.id===revised?.id && t.status==='submitted') &&
  revised?.status==='accepted' && revised.version==='v2' && revised.revisionDiff?.beforeVersion===before.version &&
  revised.text===plan.expected[1] && !revised.impact?.reaccept && has(accepted,'正式交付'))
check('manualMemberProposal',find('25-manual-proposal','memory.propose','member')?.ok &&
  find('25-manual-proposal','memory.confirm')?.ok &&
  step('26-member-manual-approved')?.host.memories.some(m=>m.confirmed && m.text===plan.memberProposal))
const summary={run,requests:requests.length,screenshots:steps.length,abortedPolls:abortedPolls.length,evidence:fingerprint(get('evidence.json')),
  checks,failures:Object.keys(checks).filter(k=>!checks[k])}
console.log(summary)
if(process.argv.includes('--save')) writeNew(join(dir,'summary.json'),summary)
else if(existsSync(join(dir,'summary.json'))) assert.deepEqual(summary,json('summary.json'))
if(summary.failures.length) process.exitCode=1

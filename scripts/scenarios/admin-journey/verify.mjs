import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, basename } from 'node:path'
import { fingerprint } from '../../review/bridge.ts'

const dir = process.argv[2]
assert.ok(dir && /^run-[a-z0-9]{6}$/i.test(basename(dir)), '请传入演练目录')
const raw = name => readFileSync(join(dir,name))
const get = name => JSON.parse(raw(name))
const scenario = get('scenario.json')
const trace = get('trace.json')
const {cases} = scenario
const {rooms,workerId,actions,sent} = trace
assert.equal(scenario.inputs['scripts/scenarios/admin-journey/expectations.md'],'ace69138edc3d3b19fb210e9acd62d622c2134b593f5eff10d1288afdb5bd79e')
assert.deepEqual(trace.errors,[])
assert.ok(actions.length>0 && actions.every(a=>a.online))
assert.equal(actions.filter(a=>a.action==='create').length,Object.keys(cases).length)
assert.equal(actions.filter(a=>a.action==='agent.create').length,1)
assert.equal(actions.filter(a=>a.action==='send').length,Object.keys(sent).length)
assert.equal(new Set(Object.values(rooms).map(r=>r.managerId)).size, Object.keys(cases).length)
for (const r of Object.values(rooms)) {
  assert.ok(r.managerId && r.managerId!==workerId && r.agentIds.includes(workerId))
}
const calls = []
for (const sub of ['requests','answers','captured']) assert.deepEqual(readdirSync(join(dir,sub)).sort(),trace.transmissions)
for (const name of trace.transmissions) {
  const request = get('requests/'+name)
  const answer = get('answers/'+name)
  const capture = get('captured/'+name)
  assert.ok(request.messages.some(m=>m.role==='system'&&m.content.includes('小程')))
  assert.equal(capture.requestDigest,fingerprint(raw('requests/'+name)))
  assert.equal(capture.answerDigest,fingerprint(raw('answers/'+name)))
  assert.equal(capture.response.choices[0].message.content,answer.answer)
  assert.ok(capture.received.realMs>=capture.issued.realMs)
  const prompt = request.messages.findLast(m=>m.role==='user').content
  calls.push({name,mode:capture.mode,prompt,answer:answer.answer})
}
const shots = {}
for (const item of trace.checkpoints) {
  assert.equal(fingerprint(raw(item.name+'.json')),item.hash)
  if (item.imageHash) assert.equal(fingerprint(raw(item.name+'.png')),item.imageHash)
  const s = get(item.name+'.json')
  assert.ok(s.online && s.status==='active' && s.hostMs-s.realMs===s.offset)
  assert.ok(s.messages.every(m=>m.conversationId===s.room.id && m.status==='sent'))
  assert.ok(s.messages.filter(m=>m.manager).every(m=>m.agentId===s.room.managerId))
  assert.deepEqual(s.room,rooms[s.key])
  shots[item.name]=s
}
const check = (key,phase='late') => shots[key+'-'+phase]
const managers = shot => shot.messages.filter(m=>m.manager)
const inbox = shot => shot.diagnostic.requests
const results = {}
for (const key of Object.keys(cases)) {
  const initial = check(key,'sent')
  const late = check(key)
  const original = initial.messages.find(m=>m.id===sent[key].id)
  assert.ok(original?.mine && original.text===cases[key].text)
  const actual = actions.find(a=>a.action==='send'&&a.input.conversationId===rooms[key].id&&a.input.text===original.text)
  assert.ok(actual && actual.input.agentId===original.assigneeId)
  const wait = late.hostMs-sent[key].hostMs
  assert.ok(wait>=600000)
  const posts = managers(late)
  const before = check(key,'before')
  if (before) {
    assert.ok(before.hostMs-sent[key].hostMs<180000, '时间窗口过长，无法证明三分钟前状态')
    assert.deepEqual(managers(before),[])
  }
  const repeat = check(key,'repeat')
  if (repeat) assert.deepEqual(managers(repeat).map(m=>m.id),posts.map(m=>m.id))
  results[key] = {button:sent[key].buttonText, actor:sent[key].assigneeId===workerId?scenario.actor:null,
    elapsedMs:wait,realElapsedMs:late.realMs-sent[key].realMs,
    firstFollowUpMs:posts.length?posts[0].createdAt-original.createdAt:null,
    managerPosts:posts.length, managerReplies:posts.map(m=>m.text),quoted:posts.filter(m=>m.replyTo).length,
    requests:inbox(late).map(m=>m.status),tasks:late.tasks.map(t=>({status:t.status,text:t.text,reason:t.reason}))}
}
if (scenario.wall) assert.ok(trace.steps.every(s=>s.offset===0))
else assert.ok(trace.steps.some(s=>s.offset>0))
function assignment(key,label,text) {
  const late = check(key)
  assert.equal(sent[label].assigneeId,workerId)
  assert.equal(late.tasks.length,1)
  const [task] = late.tasks
  assert.equal(task.assigneeId,workerId)
  assert.equal(task.sourceMessageId,sent[label].id)
  assert.equal(task.title,text)
  const matched = calls.filter(c=>c.prompt.includes(text))
  assert.equal(matched.length,1)
  const [call] = matched
  if (key==='E') {
    assert.equal(call.mode,'empty-fault')
    assert.equal(call.answer,'')
    assert.equal(task.status,'failed')
    assert.ok(!task.text && !task.version && task.reason)
    assert.ok(task.reason.includes('重试'))
    assert.ok(!late.messages.some(m=>m.text.includes('候选稿已生成')))
  } else {
    assert.ok(call.mode===(scenario.replay?'replay':'live'))
    assert.equal(task.status,'submitted')
    assert.equal(task.text,call.answer)
    assert.equal(late.messages.filter(m=>m.agentId===workerId && m.text.includes('候选稿已生成')).length,1)
  }
}
assignment('B','B',cases.B.text)
assignment('Bt','Bt',cases.Bt.text)
assignment('D','D2',cases.D.assignment)
assignment('E','E',cases.E.text)
assert.equal(sent.D2.replyTo,sent.D.id)
assert.equal(inbox(check('D')).length,1)
assert.equal(inbox(check('D'))[0].taskId,check('D').tasks[0].id)
assert.equal(check('D','review').tasks.length,0)
assert.equal(inbox(check('D','review'))[0].status,'clarifying')
assert.equal(check('B').tasks[0].text,'QZ-842')
assert.equal(check('Bt').tasks[0].text,'LD-705')
assert.ok(sent.C2 && sent.C2.replyTo===managers(check('C','review'))[0]?.id)
assert.ok(!sent.C.assigneeId && !sent.C2.assigneeId)
const tips = ['A','C','D','Dq'].map(key=>managers(check(key,'review'))[0]?.text)
for (const key of ['A','C','D','Dq']) {
  const review=check(key,'review')
  const first=managers(review)[0]
  if(first) {
    assert.ok(first.createdAt-sent[key].createdAt>=180000)
    assert.ok(review.screen.some(line=>line.includes(first.text)), '产品界面未显示追问')
  }
}
for (const key of ['A','C','D','Dq','Db']) assert.equal(check(key,'review').modelRequests,3)
assert.equal(check('C','reply').modelRequests,3)
assert.ok(check('E').modelRequests===calls.length)
const findings = {
  unwantedPrompt: managers(check('A')).length>0 && !check('A').tasks.length,
  punctuationChangesIntake: cases.Dq.text===cases.Db.text+'？' && inbox(check('Dq')).length>0 && inbox(check('Db')).length===0,
  samePrompt: tips.every(t=>t&&t===tips[0]),
  clarificationUnlinked: inbox(check('C')).filter(r=>r.status==='clarifying').length===2 &&
    managers(check('C')).length===2 && !check('C').tasks.length,
  explicitAssignmentLinked: inbox(check('D'))[0].status==='assigned' && managers(check('D')).length===1,
  failedTaskWithoutGroupWarning: !managers(check('E')).length && check('E').messages.length===1,
  noManagerModelRequest: calls.length===4 && calls.every(c=>[cases.B.text,cases.Bt.text,cases.D.assignment,cases.E.text].some(text=>c.prompt.includes(text))),
}
const summary = {directory:basename(dir),clock:scenario.wall?'wall':'shifted',replay:scenario.replay??null,
  realSeconds:(trace.end.realMs-scenario.start.realMs)/1000,simulatedSeconds:(trace.end.hostMs-scenario.start.hostMs)/1000,
  browser:trace.browser,checks:trace.checkpoints.length,onlinePolls:actions.filter(a=>a.action==='state').length,
  requests:calls.map(({name,mode,answer})=>({name,mode,answer})),results,findings}
console.log(JSON.stringify(summary,null,2))


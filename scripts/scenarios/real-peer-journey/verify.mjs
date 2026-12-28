import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname,'../../../artifacts/real-peer-journey')
const run = process.argv[2] ?? 'run-qXocSh'
assert.match(run,/^run-[a-zA-Z0-9]{6}$/)
const dir = join(root,run)
const sha = b => createHash('sha256').update(b).digest('hex')
const bytes = (...args) => {
  const path = join(dir,...args)
  assert.ok(path.startsWith(dir) && realpathSync.native(path)===path)
  return readFileSync(path)
}
const json = (...args) => JSON.parse(bytes(...args))
const trace = json('evidence.json')
assert.ok(trace.completed)
assert.deepEqual(trace.errors,[])
for (const file of ['harness.mjs','run.mjs']) {
  assert.equal(sha(readFileSync(join(import.meta.dirname,file))),trace.drivers[file],file+' 改动过')
}
assert.equal(trace.steps.length,25)
for(const [i,s] of trace.steps.entries()){
  assert.ok(s.name.startsWith(String(i+1).padStart(2,'0')+'-'))
  assert.match(s.name,/^[a-z0-9-]+$/)
  assert.equal(sha(bytes(s.name+'.png')),s.screenshot)
  assert.equal(s.host.outbox,0,s.name)
}
const step = i => trace.steps[i-1]
const host = i => step(i).host
const room = (i,kind) => host(i).conversations.find(c=>c.kind===kind)
const grant = i => host(i).collaborations[0]
const userA = host(2).accountId, userB = host(1).accountId
assert.ok(userA && userB && userA!==userB)
const a = host(2).agents.find(t=>t.ownerId===userA && !t.manager)
const b = host(2).agents.find(t=>t.ownerId===userB && !t.manager)
assert.ok(a.shared && b.shared && a.id!==b.id && a.name===b.name)
const local = a.name, foreign = b.name+'@'+b.ownerName
assert.ok(!host(1).friends.length && !host(1).links.length)
assert.equal(host(2).friends[0].accountId,userB)
assert.ok(step(2).body.includes(foreign) && !host(2).links.length)
assert.ok(step(4).body.includes(a.name+'@'+a.ownerName+' → '+b.name))
const link = host(4).links[0]
assert.equal(link.fromAgentId,a.id)
assert.equal(link.toAgentId,b.id)
assert.equal(link.status,'pending')
for (const i of [5,6,7,8,9,14,15,16,22,23,24,25]) {
  assert.equal(host(i).links[0].id,link.id)
  assert.equal(host(i).links[0].status,'accepted')
}
assert.equal(step(5).details.status,400)
assert.deepEqual(trace.actions.filter(x=>!x.success).map(x=>x.action),['create','agent.copy'])
assert.deepEqual(trace.cloud.filter(x=>!x.success).map(x=>[x.action,x.error]),
  [['chat.create','CHAT_FORBIDDEN'],['chat.copyAgent','CHAT_FORBIDDEN']])
assert.ok(!trace.cloud.some(x=>x.action==='chat.grantAgent'))
assert.ok(room(7,'agent').id===room(8,'agent').id)
assert.ok(step(7).details.title.includes(foreign) && step(8).details.title.includes(local+'@'+a.ownerName))
assert.equal(host(7).messages.length,2)
assert.equal(host(8).messages.length,4)
assert.ok(!host(8).collaborations.length && !host(9).collaborations.length)
assert.deepEqual(host(7).messages.map(m=>m.id),host(8).messages.slice(0,2).map(m=>m.id))
assert.deepEqual(host(8).messages.map(m=>m.agentId),[a.id,b.id,b.id,a.id])
assert.deepEqual(host(8).messages.map(m=>m.senderId),[userA,userB,userB,userA])
assert.deepEqual(trace.pending.map(p=>p.device+p.name),['B01.json','A01.json','B02.json'])
assert.equal(new Set(trace.pending.map(p=>p.transmission)).size,3)
for(const device of ['A','B']) {
  for(const part of ['requests','answers','captured']){
    assert.deepEqual(readdirSync(join(dir,device,part)).sort(),
      trace.pending.filter(p=>p.device===device).map(p=>p.name))
  }
}
function turn(i,source,reply,task) {
  const { device,name,transmission,issuedAt } = trace.pending[i]
  const sent = json(device,'requests',name)
  const actual = json(device,'answers',name).answer
  const receipt = json(device,'captured',name)
  assert.equal(receipt.requestDigest,sha(bytes(device,'requests',name)))
  assert.equal(receipt.answerDigest,sha(bytes(device,'answers',name)))
  assert.equal(receipt.transmission,transmission)
  assert.equal(receipt.issuedAt,issuedAt)
  assert.ok(Date.parse(issuedAt)<=Date.parse(receipt.receivedAt))
  assert.equal(receipt.response.model,sent.model)
  assert.equal(receipt.response.choices[0].message.content,actual)
  assert.deepEqual(sent.messages.map(m=>m.role),['system','user'])
  assert.ok(!sent.tools?.length)
  assert.equal(sent.messages[1].content,source.text)
  assert.match(sent.messages[0].content,task?/受邀的协作助手/:/只获准普通交流/)
  assert.equal(reply.replyTo,source.id)
  assert.equal(reply.text,actual)
  assert.equal(reply.status,'sent')
  assert.equal(reply.conversationId,source.conversationId)
  if (!task) assert.match(actual,/授权/)
  return actual
}
const m = host(8).messages
turn(0,m[0],m[1],false)
turn(1,m[2],m[3],false)
const project = room(9,'project'), task = room(9,'task')
assert.equal(task.parentId,project.id)
assert.ok(!task.agentIds.includes(b.id) && !task.memberIds.includes(userB))
assert.ok(!step(9).details.choices.some(c=>c.includes(foreign)))
const proposal = grant(11)
assert.ok(proposal.duration==='once' && proposal.agentId===b.id && proposal.conversationId===task.id)
assert.equal(proposal.ownerId,userB)
assert.equal(proposal.requesterId,userA)
assert.equal(proposal.payerId,userB)
assert.equal(proposal.modelId,json('B','requests','02.json').model)
assert.equal(proposal.status,'pending')
const groupApproval = { invite:true,memoryHistory:true,materials:true }
const ownerApproval = { cooperate:true,payment:true }
const steps = trace.actions.filter(x=>x.action==='collaboration.authorize')
assert.deepEqual(steps.map(x=>[x.device,x.input]),[
  ['A',{ id:proposal.id,approvals:groupApproval }],['B',{ id:proposal.id,approvals:ownerApproval }]
])
assert.ok(Object.values(proposal.approvals).every(x=>!x))
assert.deepEqual(grant(12).approvals,{...groupApproval,cooperate:false,payment:false})
assert.deepEqual(grant(13).approvals,grant(12).approvals)
assert.equal(step(12).details.canInvite,false)
assert.ok(!room(13,'task') && !room(13,'project'))
assert.deepEqual(grant(14).approvals,{...groupApproval,...ownerApproval})
assert.equal(grant(14).status,'pending')
assert.ok(step(14).body.includes('邀请加入小群') && !room(14,'task').agentIds.includes(b.id))
for(const i of [15,16,17,18,19,20,21]){
  assert.equal(grant(i).status,'active')
  assert.equal(grant(i).id,proposal.id)
  assert.equal(room(i,'task').id,task.id)
  assert.ok(room(i,'task').agentIds.includes(b.id))
}
assert.equal(room(16,'task').asAgentId,b.id)
assert.ok(!room(16,'project') && !room(20,'project'))
assert.equal(host(16).messages.length,0)
const prior = host(9).messages[0].text
for(const i of [16,20,22]) assert.ok(!JSON.stringify(step(i)).includes(prior))
assert.ok(step(17).details.choices.some(c=>c.includes(foreign)))
assert.equal(step(18).details.attachmentDisabled,true)
const find = i => host(i).messages.find(m=>m.assigneeId===b.id)
const source = find(19)
assert.equal(source.id,find(20).id)
assert.equal(source.senderId,userA)
const replies = host(19).messages.filter(m=>m.replyTo===source.id)
assert.equal(replies.length,1)
const reply = replies[0]
assert.equal(reply.agentId,b.id)
assert.equal(reply.senderId,userB)
assert.equal(reply.senderName,foreign)
assert.equal(host(20).messages.find(m=>m.id===reply.id).senderName,local)
const answer = turn(2,source,reply,true)
const values = Array.from(source.text.matchAll(/(\d+)\s*册/g),m=>Number(m[1]))
assert.equal(values.length,4)
const [open,added,loaned,back] = values
const total = open+added-loaned+back
assert.deepEqual(Array.from(answer.matchAll(/\d+/g),m=>Number(m[0])),[...values,total])
assert.ok(step(21).body.includes(answer) && answer.includes('册'))
assert.equal(host(19).tasks.find(t=>t.id===proposal.taskId).status,'submitted')
assert.equal(host(23).tasks.find(t=>t.id===proposal.taskId).status,'accepted')
assert.equal(trace.actions.filter(x=>x.action==='project.accept' && x.success).length,1)
assert.equal(trace.actions.filter(x=>x.action==='collaboration.finish').length,0)
assert.equal(trace.cloud.filter(x=>x.action==='chat.finish' && x.success).length,1)
for(const i of [22,23,24,25]) {
  assert.equal(grant(i).id,proposal.id)
  assert.equal(grant(i).status,'finished')
}
assert.ok(!room(22,'task') && !room(22,'project'))
assert.ok(!room(24,'task').agentIds.includes(b.id) && !room(24,'task').memberIds.includes(userB))
assert.deepEqual(step(24).details.choices,step(9).details.choices)
assert.ok(host(24).messages.some(m=>m.id===reply.id && m.text===answer))
assert.ok(step(25).body.includes('查看互聊') && host(25).friends.some(f=>f.accountId===userB))
console.log(JSON.stringify({
  run,traceSha256:sha(bytes('evidence.json')),browser:trace.browser,screenshots:trace.steps.length,
  observedHostActions:trace.actions.length,observedCloudActions:trace.cloud.length,modelCalls:trace.pending.length,
  requesterApprovals:Object.keys(groupApproval),ownerApprovals:Object.keys(ownerApproval),
  answer,total,afterAcceptance:grant(23).status,aiFriends:host(25).links[0].status,
  observations:{
    targetPreselectedAfterChoosingLocalAgent:Boolean(step(3).details.selectedAfterSource),
    targetOptions:step(3).details.targets.slice(1),
    pendingShowsRoomTitleOutsideMaterial:step(13).body.replaceAll(proposal.materialVersion,'').includes(task.title),
    pendingShowsRoomId:step(13).body.includes(task.id),
    pendingTaskCode:proposal.taskId,material:proposal.materialVersion,
    titleAtEntry:room(16,'task').title
  }
},null,2))

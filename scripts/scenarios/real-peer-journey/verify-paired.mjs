import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname,'../../../artifacts/real-peer-journey')
const run = process.argv[2]
assert.match(run,/^run-[A-Za-z0-9]{6}$/)
const dir = join(root,run)
assert.equal(realpathSync.native(dir),dir)
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const read = (...parts)=>JSON.parse(readFileSync(join(dir,...parts),'utf8'))
const trace = read('evidence.json')
const oldPath = join(root,'run-YWVkIm','evidence.json')
assert.equal(hash(oldPath),'79674fbde0059d31a56b308216fcee522bd2acc380716a474341e2a51caef3b8')
const old = JSON.parse(readFileSync(oldPath,'utf8'))
const original = old.steps[3].details
assert.equal(original.text[0],original.text[1])
assert.equal(original.accessibility[0],original.accessibility[1])
assert.ok(trace.completed)
assert.deepEqual(trace.errors,[])
assert.equal(trace.steps.length,20)
for(const name of ['harness.mjs','paired-approval.mjs']) {
  assert.equal(trace.drivers[name],hash(join(import.meta.dirname,name)))
}
for(const [index,s] of trace.steps.entries()){
  assert.match(s.name,/^\d\d-[a-z-]+$/)
  assert.equal(Number(s.name.slice(0,2)),index+1)
  assert.equal(s.screenshot,hash(join(dir,s.name+'.png')))
  assert.deepEqual(s.host.links,[])
  assert.equal(s.host.friends.length,1)
  assert.equal(s.host.outbox,0)
}
const step = n=>trace.steps[n-1]
const host = n=>step(n).host
const details = n=>step(n).details
const room = (n,title)=>host(n).conversations.find(c=>c.title===title && c.kind==='task')
const grant = (n,id)=>host(n).collaborations.find(g=>g.id===id)
const card = (n,id)=>details(n).text[details(n).ids.indexOf(id)]
const east = '东馆小组',north = '北馆小组',hidden='群名不可见，请核对申请编号'
const eastId = details(2).ids[0],northId = details(3).ids[0]
assert.notEqual(eastId,northId)
const a = host(2).accountId,b=host(4).accountId
assert.ok(a!==b)
for(const [n,title,id] of [[2,east,eastId],[3,north,northId]]){
  const roomId = room(n,title).id
  assert.equal(host(n).activeId,roomId)
  assert.equal(grant(n,id).conversationId,roomId)
  assert.equal(grant(4,id).conversationId,roomId)
  assert.ok(card(n,id).includes(title))
  assert.equal(grant(n,id).requesterId,a)
  assert.equal(grant(n,id).ownerId,b)
  assert.equal(grant(n,id).payerId,b)
  assert.equal(grant(n,id).modelId,'本机协作代答')
  assert.equal(grant(n,id).duration,'once')
}
const comparable = ({id,createdAt,conversationId,...rest})=>rest
assert.deepEqual(comparable(grant(4,eastId)),comparable(grant(4,northId)))
for(const n of [4,5]){
  const {ids,text,layout,accessibility}=details(n)
  assert.deepEqual([...ids].sort(),[eastId,northId].sort())
  assert.ok(layout.contentWidth<=layout.width)
  assert.deepEqual(layout.selectable,['all','all'])
  for(const labels of [text,accessibility]){
    assert.equal(labels.length,2)
    assert.notEqual(labels[0],labels[1])
    assert.ok(labels.every((value,i)=>value.includes(ids[i]) && value.includes(hidden)))
    // Once the grant number is removed, the two visible cards must agree.
    assert.equal(labels[0].replaceAll(ids[0],''),labels[1].replaceAll(ids[1],''))
  }
}
assert.equal(details(5).layout.screenWidth,390)
for(const n of [4,5,6,8]) {
  assert.ok(!room(n,east) && !room(n,north))
  assert.ok(!step(n).body.includes(east) && !step(n).body.includes(north))
  assert.ok(card(n,eastId).includes(hidden) && card(n,northId).includes(hidden))
}
const groupOnly = {invite:true,memoryHistory:true,materials:true,cooperate:false,payment:false}
assert.deepEqual(grant(4,eastId).approvals,groupOnly)
assert.deepEqual(grant(6,eastId).approvals,{...groupOnly,cooperate:true})
assert.deepEqual(grant(7,eastId).approvals,grant(6,eastId).approvals)
assert.equal(details(7).canInvite,false)
assert.deepEqual(grant(8,eastId).approvals,{...groupOnly,cooperate:true,payment:true})
assert.equal(grant(8,eastId).status,'pending')
assert.ok(card(9,eastId).includes('邀请加入小群'))
const recorded = trace.actions.filter(a=>a.action.startsWith('collaboration.') && a.device==='B')
assert.deepEqual(recorded.map(r=>[r.action,r.input]),[
  ['collaboration.authorize',{ id:eastId,approvals:{cooperate:true} }],
  ['collaboration.authorize',{ id:eastId,approvals:{payment:true} }],
  ['collaboration.revoke',{ id:northId }]
])
assert.ok(trace.actions.every(a=>a.success))
assert.equal(trace.cloud.filter(a=>a.action==='chat.activate' && a.success).length,1)
assert.equal(trace.cloud.filter(a=>a.action==='chat.finish' && a.success).length,1)
assert.equal(trace.cloud.filter(a=>a.action==='chat.revoke' && a.success).length,1)
for(const n of [10,11,14]){
  assert.equal(grant(n,eastId).status,'active')
  assert.equal(room(n,east).asAgentId,grant(n,eastId).agentId)
  assert.ok(!room(n,north) && !host(n).conversations.some(c=>c.kind==='project'))
  assert.ok(!step(n).body.includes(north))
}
assert.ok(card(10,eastId).includes(east) && card(10,northId).includes(hidden))
assert.ok(!card(10,northId).includes(east))
assert.equal(host(11).messages.length,0)
const oldMessage = host(2).messages[0].text
for(const s of trace.steps.filter(s=>s.device==='B')) assert.ok(!JSON.stringify(s).includes(oldMessage))
assert.equal(trace.pending.length,1)
const [{device,name,transmission,issuedAt}]=trace.pending
assert.equal(device,'B')
assert.equal(name,'01.json')
for(const part of ['requests','answers','captured']){
  assert.deepEqual(readdirSync(join(dir,'A',part)),[])
  assert.deepEqual(readdirSync(join(dir,'B',part)),[name])
}
const sent = read(device,'requests',name), answer = read(device,'answers',name).answer
const receipt = read(device,'captured',name)
assert.equal(hash(join(dir,device,'requests',name)),receipt.requestDigest)
assert.equal(hash(join(dir,device,'answers',name)),receipt.answerDigest)
assert.equal(transmission,receipt.transmission)
assert.equal(issuedAt,receipt.issuedAt)
assert.ok(Date.parse(issuedAt)<=Date.parse(receipt.receivedAt))
assert.equal(answer,receipt.response.choices[0].message.content)
assert.equal(sent.model,grant(13,eastId).modelId)
assert.deepEqual(sent.messages.map(m=>m.role),['system','user'])
assert.match(sent.messages[0].content,/受邀的协作助手/)
const source = host(13).messages.find(m=>m.assigneeId===grant(13,eastId).agentId)
assert.equal(source.text,sent.messages[1].content)
assert.equal(source.conversationId,grant(13,eastId).conversationId)
assert.ok(!JSON.stringify(sent).includes(oldMessage))
for(const n of [13,14,16]){
  const replies = host(n).messages.filter(m=>m.replyTo===source.id)
  assert.equal(replies.length,1)
  assert.equal(replies[0].text,answer)
  assert.equal(replies[0].agentId,source.assigneeId)
  assert.equal(replies[0].senderId,b)
  assert.equal(replies[0].conversationId,source.conversationId)
}
const nums = Array.from(source.text.matchAll(/(\d+)\s*册/g),m=>Number(m[1]))
assert.equal(nums.length,3)
const expected = nums[0]-nums[1]+nums[2]
assert.deepEqual(Array.from(answer.matchAll(/\d+/g),m=>Number(m[0])),[...nums,expected])
assert.ok(answer.includes('册'))
assert.equal(host(13).tasks.find(t=>t.conversationId===source.conversationId).status,'submitted')
assert.equal(host(16).tasks.find(t=>t.conversationId===source.conversationId).status,'accepted')
for(const n of [15,17,18,19]){
  assert.ok(!room(n,east) && !room(n,north) && !step(n).body.includes(east) && !step(n).body.includes(north))
}
for(let n=3;n<=20;n++) {
  assert.deepEqual(grant(n,northId).approvals,groupOnly)
  assert.equal(grant(n,northId).status,n<19?'pending':'revoked')
  if(n>=15) assert.equal(grant(n,eastId).status,'finished')
}
assert.ok(card(16,eastId).includes('已结束') && card(16,eastId).includes(east))
assert.deepEqual(details(17).ids,[northId])
assert.ok(card(18,northId).includes('确认撤销') && card(18,northId).includes(hidden))
assert.deepEqual(details(19).ids,[])
assert.ok(card(20,northId).includes('已撤销') && card(20,northId).includes(north))
console.log(JSON.stringify({
  run,archiveSha256:hash(join(dir,'evidence.json')),screenshots:trace.steps.length,
  originalIdentical:true,newDistinctByIdOnly:true,pendingNamesHidden:true,activeNameVisible:east,afterRemovalHidden:true,
  eastId,northId,authorizedByNumber:eastId,independentPayment:true,afterAcceptance:grant(16,eastId).status,
  untouchedOtherRequest:grant(17,northId).status,afterSeparateRevocation:grant(20,northId).status,
  modelRequests:trace.pending.length,answer,expected,smallScreen:details(5).layout,
  sourcesUnchanged:isDeepStrictEqual(trace.before.sources,trace.after.sources),
  distUnchanged:isDeepStrictEqual(trace.before.dist,trace.after.dist)
},null,2))

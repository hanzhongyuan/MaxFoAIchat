import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defaultAgent } from '../../../src/app/defaults/index.ts'
import type { Question } from '../../review/bridge.ts'

const round=process.argv[2]
assert.match(round,/^round-[a-zA-Z0-9]{6}$/)
const root=resolve('artifacts/reaudit',round)
assert.equal(realpathSync.native(root),root)
const read=(file:string)=>readFileSync(join(root,file),'utf8')
const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
const expected=['assistant','planning','memory','knowledge','experience','audit'].sort()
const scope=JSON.parse(read('scope.json')) as {reviewer:string,roles:string[]}
assert.equal(scope.reviewer,sha(read('runner-source.txt')))
assert.deepEqual(scope.roles.sort(),expected)
const plan=JSON.parse(read('plan.json')) as {group:string,requestBinding:string,
  steps:{id:string,title:string,assigneeId:string}[],materials:{role:string,digest:string}[]}
const receipts=JSON.parse(read('receipts.json')) as {group:string,externalRequests:number,
  output:{role:string,request:string,version:string,output:string,hash:string}[],transmissions:Record<string,string>,
  events:{text:string,at:number}[],messages:{seq:number,senderName:string,role:string,text:string}[]}
assert.equal(plan.requestBinding,'sha256-transmission-v1')
assert.equal(receipts.group,plan.group)
assert.equal(receipts.externalRequests,0)
assert.deepEqual(plan.steps.map(s=>s.id).sort(),expected)
assert.deepEqual(plan.materials.map(s=>s.role).sort(),expected)
assert.deepEqual(receipts.output.map(s=>s.role).sort(),expected)
assert.equal(new Set(plan.steps.map(s=>s.assigneeId)).size,6)
assert.equal(new Set(Object.values(receipts.transmissions)).size,6)
assert.equal(Object.keys(receipts.transmissions).length,6)
for(const dir of ['requests','answers','reports']) assert.equal(readdirSync(join(root,dir)).length,6)
const checked=expected.map(role=>{
  const actor=defaultAgent(role)!
  const receipt=receipts.output.find(r=>r.role===role)!
  assert.match(receipt.request,/^[a-f0-9]{64}$/)
  const stem=role+'-'+receipt.request.slice(0,16)
  const q=JSON.parse(read('requests/'+stem+'.json')) as Question
  const tx=receipts.transmissions[q.ref]
  assert.match(tx,/^[0-9a-f-]{36}$/)
  assert.equal(q.ref,sha(JSON.stringify([tx,role,q.input])))
  assert.equal(q.ref,receipt.request)
  assert.equal(q.role,role)
  assert.equal(q.reply,stem+'.md')
  assert.equal(receipt.version,'v1')
  assert.equal(receipt.output,'reports/'+role+'.md')
  const answer=read('answers/'+stem+'.md').trim()
  assert.equal(answer,read('reports/'+role+'.md'))
  assert.equal(receipt.hash,sha(answer))
  const {title}=plan.steps.find(s=>s.id===role)!
  const {digest}=plan.materials.find(s=>s.role===role)!
  const messages=q.input.messages
  assert.deepEqual(messages.map(m=>m.role),['system','user','user'])
  assert.ok(messages[0].content.includes(actor.instructions))
  assert.equal(messages[1].content.split('\n',1)[0],'【原始证据 task-material@'+digest+'】')
  assert.equal(sha(messages[1].content.slice(messages[1].content.indexOf('\n')+1)),digest)
  assert.ok(messages[2].content.startsWith(title))
  const eventTexts=['已接手'+title,title+' 已提交候选，等待验收。',title+' 已验收。',title+' 已正式交付。']
  const events=receipts.events.filter(e=>eventTexts.includes(e.text))
  assert.deepEqual(events.map(e=>e.text),eventTexts)
  assert.ok(events.every((e,i)=>i===0 || e.at>=events[i-1].at))
  const posts=receipts.messages.filter(m=>m.text.startsWith('「'+title+'」v1 '))
  assert.equal(posts.length,3)
  assert.equal(posts[0].senderName,actor.name)
  assert.equal(posts[0].role,actor.role)
  assert.ok(posts[0].text.endsWith('候选稿已生成，请在任务中预览验收。'))
  assert.ok(posts[1].text.endsWith('已验收，尚未写入正式目录。'))
  assert.ok(posts[2].text.endsWith('已正式交付。'))
  return {role,name:actor.name,version:receipt.version,hash:receipt.hash,posts:posts.map(m=>m.seq),
    started:events[0].at,submitted:events[1].at}
})
assert.ok(Math.max(...checked.map(r=>r.started)) < Math.min(...checked.map(r=>r.submitted)))
console.log(JSON.stringify({round,group:plan.group,externalRequests:receipts.externalRequests,concurrent:6,checked},null,2))

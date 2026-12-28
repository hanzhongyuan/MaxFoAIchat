import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

const sha = input=>createHash('sha256').update(input).digest('hex')
const root=resolve(import.meta.dirname,'../../../artifacts/silent-invite')
const labels={invite:'邀请',cooperate:'任务协作',memoryHistory:'全部群记忆及历次修订披露',materials:'任务资料',payment:'付款'}
const args=process.argv.slice(2)
assert.ok(args.length,'请指定一个或多个已归档目录名')
for(const name of args){
  assert.match(name,/^(manager|dispatch|browser|matrix)-[a-zA-Z0-9]{6}$/)
  const dir=join(root,name)
  assert.equal(realpathSync.native(dir),dir)
  const raw=(...path)=>readFileSync(join(dir,...path))
  const json=(...path)=>JSON.parse(raw(...path))
  const trace=json('trace.json')
  const {requests,receipts,checkpoints,installs,operations,ui}=trace
  assert.equal(trace.passed,true)
  assert.equal(trace.name,name.split('-')[0])
  assert.equal(new Set(Object.values(installs).map(r=>r.accountId)).size,3)
  assert.equal(new Set(Object.values(installs).map(r=>r.deviceId)).size,3)
  const script=({matrix:'run',dispatch:'run',manager:'manager',browser:'browser'})[trace.name]
  assert.equal(sha(readFileSync(join(import.meta.dirname,script+'.mjs'))),trace.scenario)
  assert.equal(sha(readFileSync(join(import.meta.dirname,'fixture.mjs'))),trace.driver)
  const points={}
  for(const {key,offset,value} of checkpoints){
    assert.match(key,/^\d\d-[a-z-]+$/)
    assert.deepEqual(json(key+'.json'),value)
    if(trace.name==='browser')assert.equal(sha(raw(key+'.png')),value.digest)
    points[key]={offset,value}
  }
  const activated=operations.filter(op=>op.action==='chat.activate')
  const authorized=operations.filter(op=>op.action==='chat.authorize')
  for(const op of authorized){
    for(const [key,confirmed] of Object.entries(op.approvals)){
      assert.ok(Object.hasOwn(labels,key))
      assert.equal(confirmed,true)
      assert.equal(op.device,({cooperate:'guest',payment:'payer'})[key]??'owner')
    }
  }
  assert.equal(new Set(activated.map(r=>r.id)).size,activated.length)
  for(const op of activated){
    assert.ok(op.offset>=600_000&&op.device==='owner'&&op.recommendationId)
    const relevant=authorized.filter(item=>item.id===op.id&&item.offset<=op.offset&&operations.indexOf(item)<operations.indexOf(op))
    assert.deepEqual(relevant.flatMap(r=>Object.keys(r.approvals)).sort(),Object.keys(labels).sort())
  }
  if(trace.name==='manager'){
    assert.deepEqual(checkpoints.map(p=>p.offset),[0,180001,610000])
    for(const {value} of checkpoints){
      assert.equal(value.length,2)
      for(const row of value){
        assert.ok(!row.invitations.length&&!row.tasks.length)
        assert.equal(row.grants.length,Number(row.signed))
        if(row.signed)assert.ok(row.grants[0].status==='pending'&&Object.values(row.grants[0].approvals).every(Boolean))
        const [message]=row.messages.filter(m=>m.manager)
        assert.equal(row.messages.length,2)
        assert.match(message.text,/请确认要处理的对象、范围和要求/)
      }
    }
    assert.equal(activated.length,0)
    assert.equal(requests.length,0)
  }else if(trace.name==='browser'){
    assert.equal(trace.errors.length,0)
    assert.match(points['01-vacant-plan'].value.text,/请先在群成员中添加一个自己的智能体/)
    assert.match(points['03-visible-recommendation'].value.text,/缺人推荐.*清禾/)
    assert.equal(points['06-payment-blocked'].offset,606000)
    assert.match(points['06-payment-blocked'].value.text,/等待授权：付款/)
    assert.match(points['07-joined'].value.text,/已邀请入群/)
    assert.equal(activated.length,1)
    assert.equal(activated[0].offset,612000)
    const calls=ui.filter(op=>op.action==='invitation.recommend')
    assert.equal(calls.length,1)
    assert.ok(calls[0].input.autoInvite&&calls[0].input.confirmed)
    assert.equal(calls[0].input.id,activated[0].id)
    assert.ok(!ui.some(op=>op.action==='collaboration.activate'))
    if(points['10-accepted']){
      assert.deepEqual(ui.slice(-3).map(r=>r.action),['collaboration.relay','send','project.accept'])
      assert.equal(ui.at(-3).device,'payer')
      assert.equal(ui.at(-2).input.relayDisclosure.payerId,installs.payer.accountId)
      assert.equal(ui.at(-2).input.relayDisclosure.text,ui.at(-2).input.text)
      assert.equal(ui.at(-2).input.relayDisclosure.grantId,activated[0].id)
    }
  }else{
    assert.equal(points['01-plan-attempts'].value.rejected.length,2)
    const before=points['03-before'],due=points['04-deadline'],after=points['05-resumed']
    assert.deepEqual([before.offset,due.offset,after.offset],[599999,600000,612000])
    assert.equal(new Set(before.value.map(r=>r.conversationId)).size,8)
    assert.ok(before.value.every(r=>!r.guestJoined&&!r.activations&&r.grant==='pending'))
    assert.equal(activated.length,6)
    assert.equal(activated.filter(op=>op.offset===600000).length,1)
    assert.ok([before,due,after].every(p=>p.value.every(r=>r.taskCount===0)))
    for(const row of due.value){
      assert.equal(row.guestJoined,row.key==='complete')
      const last=after.value.find(r=>r.id===row.id)
      assert.equal(last.guestJoined,!['objected','unpublished'].includes(row.key))
      if(row.key==='unpublished'){assert.equal(row.invite,undefined);continue}
      assert.equal(row.invite.dueAt-row.invite.publishedAt,600000)
      if(row.key==='objected'){assert.equal(last.invite.status,'held');continue}
      if(row.key!=='complete'){
        assert.equal(row.invite.reason,'等待授权：'+labels[row.key])
        assert.deepEqual(Object.keys(row.approvals).filter(k=>!row.approvals[k]),[row.key])
      }
      assert.equal(last.invite.status,'joined')
      assert.equal(last.activations,1)
      const sent=points['02-published'].value.find(r=>r.id===row.id).publication
      assert.ok(sent.manager&&sent.status==='sent')
      assert.equal(sent.id,activated.find(r=>r.id===row.id).recommendationId)
      assert.equal(sent.createdAt,row.invite.publishedAt)
    }
  }
  const delivery=points['07-accepted']?.value??points['10-accepted']?.value
  assert.equal(requests.length,Number(!!delivery))
  assert.equal(receipts.length,requests.length)
  for(const key of ['answers','requests','captured'])assert.equal(readdirSync(join(dir,key)).length,requests.length)
  if(delivery){
    assert.equal(delivery.status,'finished')
    const task=delivery.accepted??delivery.task
    assert.equal(task.status,'accepted')
    const [receipt]=receipts,[request]=requests
    assert.equal(request.device,'payer')
    assert.equal(request.offset,612000)
    const stem=receipt.role+'-'+receipt.ref.slice(0,16)
    assert.match(stem,/^auxiliary-[a-f0-9]{16}$/)
    const {input,ref,role}=json('requests',stem+'.json')
    assert.equal(request.digest,sha(JSON.stringify(input)))
    assert.equal(ref,sha(JSON.stringify([receipt.transmission,role,input])))
    assert.equal(ref,receipt.ref)
    assert.deepEqual(input.messages.filter(m=>m.role==='user').map(m=>m.content),[task.title])
    const answer=raw('answers',stem+'.md')
    assert.deepEqual(answer,raw('captured',stem+'.md'))
    assert.equal(sha(answer),receipt.capture)
    assert.equal(answer.toString('utf8').trim(),task.text)
    assert.equal(sha(task.text),receipt.digest)
  }
  console.log(name,'证据一致',JSON.stringify({elapsedMs:trace.elapsedMs,activations:activated.length,requests:requests.length,
    checkpoints:checkpoints.length,traceSHA256:sha(raw('trace.json'))}))
}

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'

const dir=resolve(process.argv[2]??'artifacts/queued-trial')
const trace=JSON.parse(readFileSync(join(dir,'trace.json'),'utf8'))
const digest=path=>createHash('sha256').update(readFileSync(path)).digest('hex')
assert.equal(trace.completed,true,JSON.stringify(trace.failure))
assert.deepEqual(trace.errors,[])
for(const [name,hash] of Object.entries(trace.drivers)) {
  assert.ok(['driver.mjs','run.mjs'].includes(name))
  assert.equal(digest(join(import.meta.dirname,name)),hash,name)
}
for(const frame of trace.steps) {
  assert.match(frame.name,/^[a-zA-Z0-9_-]+$/)
  assert.equal(digest(join(dir,frame.name+'.png')),frame.sha256,frame.name)
}
const step=name=>{
  const hit=trace.steps.find(f=>f.name===name)
  assert.ok(hit,name)
  return hit
}
const a=step('02-original-A').host
const b=step('01-original-B').host
assert.equal(a.room,b.room)
assert.equal(a.account,b.account)
assert.notEqual(a.device,b.device)
const unknown=step('03-unknown-A')
assert.equal(unknown.host.online,false)
assert.equal(unknown.ui.boxes.length,1)
assert.equal(unknown.ui.boxes[0].disabled,true)
assert.equal(unknown.host.outbox[0].status,'checking')
const prior=unknown.host.outbox[0]
const query=trace.events.filter(e=>e.event==='simulated-timeout' && e.action==='chat.receipt')
assert.equal(query.length,1)
assert.equal(query[0].clientId,prior.id)
const offline=step('06-offline-outbox-A')
assert.equal(offline.host.online,false)
assert.equal(offline.host.outbox.length,3)
assert.ok(offline.ui.boxes.every(row=>!row.checked))
const [first,second]=['甲','乙'].map(letter=>offline.host.outbox.find(row=>row.text.startsWith(letter)))
for (const row of [first,second]) {
  assert.equal(row.status,'pending')
  assert.ok(row.file)
  const call=trace.events.find(e=>e.event==='host' && e.action==='send' && e.id===row.id)
  assert.equal(call.queueOnly,true)
  assert.equal(call.online,false)
}
assert.notEqual(first.id,second.id)
assert.notEqual(first.file,second.file)
const retained=step('06b-offline-selected-A')
assert.equal(retained.ui.boxes.filter(row=>row.checked).length,1)
assert.ok(retained.ui.boxes.find(row=>row.checked).text.includes(second.text))
assert.ok(retained.ui.buttons.find(row=>row.text.includes('发送所选（1）')).disabled)
const after=step('07b-reconnected-selection-A')
assert.equal(after.host.online,true)
assert.equal(trace.observations.retainedSelection.checked,after.ui.boxes.some(row=>row.checked && row.text.includes(second.text)))
assert.equal(trace.observations.retainedSelection.autoSent,0)
const target=step('07-decision-B').host
assert.equal(b.version,1)
assert.equal(target.version,2)
assert.notEqual(target.goal,b.goal)
assert.deepEqual(trace.events.filter(e=>e.event==='clock').map(e=>e.simulated),
  ['2026-12-27T22:30:00+08:00','2026-12-28T08:30:00+08:00'])
assert.equal(target.online,true)
assert.equal(step('09-before-selection-B').host.outbox.length,0)
assert.ok(!step('09-before-selection-B').host.messages.some(m=>[first.text,second.text].includes(m.text)))
const deviceA=step('09b-project-A')
assert.ok(deviceA.ui.project.includes(deviceA.host.goal))
assert.ok(deviceA.host.messages.some(m=>m.text.includes(target.goal)))
for(const d of ['A','B']) assert.ok(trace.events.some(e=>e.event==='network' && e.device===d && e.online && e.rejected>0))
const before=step('10-default-A')
assert.equal(before.host.online,true)
assert.equal(before.host.outbox.length,2)
assert.equal(before.ui.boxes.length,2)
assert.ok(before.ui.boxes.every(row=>!row.checked))
assert.ok(before.ui.buttons.some(v=>v.text.includes('发送所选（0）') && v.disabled))
const selected=step('11-only-first-A')
const checked=selected.ui.boxes.filter(row=>row.checked)
assert.equal(checked.length,1)
assert.ok(checked[0].text.includes(first.text))
const beforeSelection=trace.events.slice(0,trace.events.findIndex(e=>e.event==='snapshot' && e.name===selected.name))
assert.equal(beforeSelection.filter(e=>e.action==='files.begin' || e.action==='outbox.send' ||
  (e.action==='chat.send' && [first.id,second.id].includes(e.clientId))).length,0)
const commands=trace.events.filter(e=>e.event==='host' && ['outbox.send','outbox.delete'].includes(e.action))
assert.deepEqual(commands.map(e=>[e.device,e.action,e.id,e.status]),
  [['A','outbox.send',first.id,200],['A','outbox.delete',second.id,200]])
assert.deepEqual(step('12-only-old-left-A').host.outbox.map(r=>r.id),[second.id])
assert.ok(step('15-delete-confirm-A').ui.buttons.some(b=>b.text.includes('确认删除') && !b.disabled))
assert.ok(trace.events.indexOf(commands[1])>trace.events.findIndex(e=>e.name==='15-delete-confirm-A'))
for(const event of ['received','accepted']) {
  const rows=trace.events.filter(e=>e.event===event)
  assert.deepEqual(rows.filter(e=>e.action==='files.begin').map(e=>e.file),[first.file])
  for(const [item,expected] of [[prior,1],[first,1],[second,0]]) {
    const transmissions=rows.filter(e=>e.action==='chat.send' && e.clientId===item.id)
    assert.equal(transmissions.length,expected)
    if(item===first)assert.deepEqual(transmissions[0].files,[first.file])
  }
}
assert.equal(trace.observations.attachmentVerified,true)
assert.equal(trace.events.filter(e=>e.event==='stopped').length,2)
for(const [device,initial,final,seq,offset] of [['A','04-draft-A','18-restarted-A',4,7],['B','05-draft-B','19-restarted-B',10,13]]) {
  const saved=step(initial)
  const restored=step(final)
  assert.equal(restored.device,device)
  assert.equal(restored.host.device,saved.host.device)
  assert.equal(saved.host.online,false)
  assert.equal(restored.host.online,true)
  assert.deepEqual(restored.host.outbox,[])
  assert.ok(saved.ui.draft)
  assert.equal(saved.ui.draft,restored.ui.draft)
  assert.equal(saved.ui.draft,restored.host.draft)
  assert.equal(restored.ui.first,saved.ui.first)
  assert.equal(restored.host.anchor.seq,seq)
  assert.ok(Math.abs(restored.ui.offset-offset)<=1)
  assert.ok(Math.abs(restored.host.anchor.offset-offset)<=1)
  for(const [item,expected] of [[prior,1],[first,1],[second,0]]) {
    const messages=restored.host.messages.filter(m=>m.text===item.text)
    assert.equal(messages.length,expected)
    if(!expected)continue
    const receipt=trace.events.find(e=>e.event==='accepted' && e.action==='chat.send' && e.clientId===item.id)
    assert.deepEqual([messages[0].id,messages[0].seq,messages[0].status],[receipt.id,receipt.seq,'sent'])
  }
}
assert.notEqual(step('04-draft-A').ui.draft,step('05-draft-B').ui.draft)
const other=step('21-read-elsewhere-A')
assert.ok(step('18-restarted-A').host.unread>0)
assert.equal(other.host.unread,0)
assert.equal(other.ui.first,step('04-draft-A').ui.first)
assert.equal(other.ui.offset,step('04-draft-A').ui.offset)
assert.equal(other.ui.draft,step('04-draft-A').ui.draft)
assert.equal(step('20-verified-B').host.unread,0)
assert.ok(trace.events.some(e=>e.event==='host' && e.action==='read' && e.device==='B'))
const display=step('22-decision-vs-panel-A')
assert.ok(display.ui.visible.some(v=>v?.includes(target.goal)))
assert.equal(display.ui.project,trace.observations.display.project)
assert.ok(display.ui.project.includes(display.host.goal))
console.log(JSON.stringify({verified:true,frames:trace.steps.length,observations:trace.observations},null,2))

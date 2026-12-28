// Read-only evidence validation. Product failures are reported separately from evidence integrity.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const out=fileURLToPath(new URL('../../../artifacts/period-journey/',import.meta.url))
const names=process.argv.slice(2)
assert.ok(names.length,'请提供一项或多项本机证据目录名')
const hash=b=>createHash('sha256').update(b).digest('hex')
for(const name of names){
  assert.match(name,/^(clean|partition|accepted|delivered|harness)-[\w-]{6}$/)
  const dir=join(out,name)
  const raw=file=>{
    assert.match(file,/^[\w.-]+\.(png|md|json)$/)
    return readFileSync(join(dir,file))
  }
  const get=key=>JSON.parse(raw(key+'.json'))
  const report=get('report')
  assert.ok(!readdirSync(dir).some(f=>f.startsWith('private-')))
  if(name.startsWith('harness-')){
    const [initial,reopen,both,current,late,final]=report.stages
    assert.equal(report.simulatedClock,true)
    assert.equal(Date.parse(reopen.now)-Date.parse(initial.now),14*86400000)
    assert.deepEqual(initial.existing.map(p=>p.status),['done','checking','cancelled'])
    assert.deepEqual(initial.existing,reopen.existing)
    assert.deepEqual(reopen.missing.map(p=>p.id),both.existing.slice(3).map(p=>p.id))
    assert.equal(both.tasks.length,5)
    assert.equal(new Set(both.tasks.map(t=>t.id)).size,5)
    assert.deepEqual(both.existing.slice(0,3),initial.existing)
    assert.deepEqual(current.existing.slice(3).map(p=>p.status),['active','done'])
    assert.deepEqual(current.existing[4],late.existing[4])
    assert.deepEqual(late.existing[1].gaps,['source'])
    assert.deepEqual(final.existing.map(p=>p.status),['done','done','cancelled','done','done'])
    assert.equal(final.goal.status,'OBSERVING')
    console.log(name,'Harness 数据核对通过')
    continue
  }
  assert.ok(report.finished&&!report.failure&&!report.errors.length&&report.simulatedTime)
  assert.deepEqual(report.sourceBefore,report.sourceAfter)
  for(const f of report.files)assert.equal(hash(raw(f.file)),f.sha256,f.file)
  assert.equal(report.files.length,readdirSync(dir).length-1)
  for(const shot of report.ui)assert.equal(hash(raw(shot.name+'.png')),shot.hash)
  assert.ok(report.processes.every(p=>p.code===0 && !p.signal))
  assert.ok(report.marks.some(m=>m.ms===14*86400000 && !m.active.length))
  assert.deepEqual(report.takeoverReplays,['已返回','已返回'])
  const before=get('02-before-stop'), split=get('03-current-ahead'), old=get('09-old-fenced')
  const next=get('10-restored'), restarted=get('11-second-restart')
  const history=get('10-group-history')
  assert.deepEqual(before.tasks.map(t=>t.status),['delivered','submitted','failed'])
  assert.ok(raw('2026-11-23.md').toString().includes(before.tasks[0].text))
  assert.equal(before.device,split.device)
  assert.notEqual(before.device,next.device)
  assert.equal(next.device,restarted.device)
  assert.equal(old.control.canRun,false)
  assert.equal(next.control.canRun,true)
  assert.equal(split.schedules[0].issued,5)
  assert.deepEqual(split.tasks.map(t=>t.status),['delivered','submitted','failed','running','submitted'])
  assert.deepEqual(split.tasks.map(t=>t.id),next.tasks.map(t=>t.id))
  assert.deepEqual(next.tasks,restarted.tasks)
  assert.equal(next.tasks.length,5)
  assert.equal(new Set(next.tasks.map(t=>t.id)).size,5)
  for (const call of report.calls) {
    const request=raw(call.call+'-request.json'),reply=raw(call.call+'-response.json')
    assert.equal(hash(request),call.requestHash)
    assert.equal(hash(reply),call.replyHash)
    const prompt=JSON.parse(request).messages.findLast(m=>m.role==='user').content
    assert.ok(prompt.includes('周报 · '+call.date+'｜'))
    assert.ok(prompt.includes('每周按期次交付一份独立核对记录'))
    if(call.status===200)assert.equal(JSON.parse(reply).choices[0].message.content,call.date+' 已核对 '+call.name+'-'+call.call)
    else assert.ok(call.date===report.dates[2]&&call.status===400)
  }
  const current=report.dates[4], prior=report.dates[3]
  const calls=date=>report.calls.filter(m=>m.date===date)
  assert.ok(Date.parse(calls(prior)[0].returned)>Date.parse(calls(current)[0].returned))
  for (const [i,period] of report.perPeriod.entries()){
    assert.equal(period.date,report.dates[i])
    assert.equal(period.id,next.tasks[i].id)
    assert.equal(period.announced,history.filter(m=>m.text.startsWith('工作计划')&&m.text.includes(period.date)).length)
    assert.equal(period.submitted,history.filter(m=>m.text.includes('候选稿已生成')&&m.text.includes(period.date)).length)
    assert.deepEqual(period.calls,calls(period.date).slice(0,report.mode==='clean'?1:Infinity).map(c=>c.name))
  }
  if(report.mode==='clean'){
    const more=get('12-second-gap'), retry=get('13-manual-resume')
    assert.equal(more.schedules[0].issued,7)
    assert.equal(more.tasks[2].status,'failed')
    assert.deepEqual(more.tasks.map(t=>t.id),retry.tasks.map(t=>t.id))
    assert.equal(retry.tasks[2].status,'submitted')
    assert.equal(report.calls.length,8)
    assert.equal(calls(report.dates[2]).length,2)
    assert.equal(calls(current).length,1)
  }else{
    const offline=get('05-disconnected')
    assert.equal(offline.online,false)
    assert.ok(report.marks.some(m=>m.ms===301000))
    assert.equal(calls(prior)[0].disconnected,false)
    assert.deepEqual(get('08-before-old-reply').tasks,next.tasks)
    if(['accepted','delivered'].includes(report.mode)){
      assert.equal(offline.tasks[4].status,report.mode)
      assert.ok(history.some(m=>m.text.includes(current)&&m.text.includes('已验收')))
      if(report.mode==='delivered'){
        assert.ok(existsSync(join(dir,current+'.md')))
        assert.ok(raw(current+'.md').toString().includes(offline.tasks[4].text))
        assert.equal(history.filter(m=>m.text.includes(current)&&m.text.includes('已正式交付')).length,1)
      }
    }
  }
  console.log(name,'证据核对通过',JSON.stringify({
    productChecks:[report.checks.filter(c=>c.pass).length,report.checks.length],
    issuedAtPreview:report.preview.schedules[0].issued,issuedAtOld:old.schedules[0].issued,
    currentOnOld:[old.tasks[4].status,old.tasks[4].text],currentOnNew:[next.tasks[4].status,next.tasks[4].text],
    priorCalls:calls(prior).length,currentCalls:calls(current).length,plans:report.perPeriod[4].announced,
    candidateNotifications:report.perPeriod[4].submitted}))
}


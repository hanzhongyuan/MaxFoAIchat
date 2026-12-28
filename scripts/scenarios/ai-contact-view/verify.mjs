import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'

assert.match(process.argv[2]||'',/^run-[A-Za-z0-9]+$/)
const root=resolve(import.meta.dirname,'../../../artifacts/ai-contact-view',process.argv[2])
const report=JSON.parse(readFileSync(join(root,'evidence.json'),'utf8'))
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
const snap=index=>report.shots.find(s=>s.file.startsWith(String(index).padStart(2,'0')+'-'))
const room=index=>snap(index).state.rooms.find(r=>r.id===snap(index).state.activeId)
assert.equal(report.done,true)
assert.deepEqual(report.failures,[])
const firstPass=report.driver==='1178db30b12c338709bdd64186ce3d9ae4d3af4c182089af5a968210924ec74c'
const legacy=firstPass||report.driver==='4d25160801720ab3fdaedf37bcc14e54ef852c7caad4fceba0fbc606065ab84c'
if(!legacy) {
  assert.equal(report.driver,digest(join(import.meta.dirname,'run.mjs')))
  for(const [file,sha] of Object.entries(report.sources))assert.equal(sha,digest(join(import.meta.dirname,'../../../ui',file)))
}
assert.equal(report.shots.length,legacy?(firstPass?18:24):35)
const has=(i,text)=>snap(i).text.includes(text)||snap(i).labels.some(l=>l.label.includes(text))
for (const s of report.shots){
  assert.match(s.file,/^[a-z\d-]+$/)
  assert.equal(s.sha256,digest(join(root,s.file+'.png')))
  assert.doesNotMatch(s.text,/账号恢复码|历史恢复密钥|请输入密码/)
}
const shared=snap(1).state
const bots=Object.fromEntries(shared.agents.filter(a=>a.name==='晓衡').map(a=>[a.ownerName,a.id]))
assert.equal(new Set(Object.values(bots)).size,3)
assert.equal(shared.friends.length,2)
assert.equal(shared.links.length,0)
assert.equal(shared.agents.some(a=>a.name==='保密助手'),false)
if(legacy)assert.ok(report.events.some(e=>e.key==='A'&&e.action==='create'&&e.selection.agentIds?.[0]===bots.林舟&&!e.ok))
else {
  assert.ok(!report.events.some(e=>e.key==='A'&&e.action==='create'&&!e.ok))
  assert.equal(report.events.filter(e=>e.action==='agent.grant').length,5)
  assert.equal(report.events.filter(e=>e.action==='agent.link').length,1)
  assert.equal(room(34).id,room(9).id)
  assert.equal(snap(32).card,'晓衡@林舟')
  assert.ok(snap(32).text.includes('私聊未授权'))
  assert.ok(snap(33).text.includes('好友分享的智能体'))
  for(const [i,owner,allowed] of [[2,'林舟',false],[3,'陈悦',true],[8,'林舟',false],[8,'陈悦',true],[18,'林舟',false]]) {
    const snapshot=snap(i)
    assert.equal(snapshot.state.agents.find(a=>a.id===bots[owner]).canChat,allowed)
    assert.equal(snapshot.directory.find(row=>row.name==='晓衡@'+owner).status,allowed?'可私聊':'私聊未授权')
  }
}
assert.deepEqual(room(4).agentIds,[bots.陈悦])
assert.ok(has(4,'晓衡@陈悦'))
assert.ok(report.linkOptions.some(l=>l.includes('晓衡@陈悦')))
assert.ok(report.linkOptions.some(l=>l.includes('晓衡@林舟')))
assert.equal(snap(6).state.links[0].status,'pending')
assert.ok(snap(6).text.includes('暂无可查看的 AI 好友关系'))
const relationship=snap(8).state.links
assert.equal(relationship.length,1)
assert.equal(relationship[0].status,'accepted')
assert.deepEqual([relationship[0].fromAgentId,relationship[0].toAgentId],[bots.许言,bots.林舟])
assert.deepEqual(room(9).agentIds.slice().sort(),[bots.许言,bots.林舟].sort())
assert.ok(has(9,room(9).agentIds.map(id=>id===bots.许言?'晓衡':'晓衡@林舟').join(' ⇄ ')))
assert.ok(has(10,'晓衡@陈悦')&&!has(10,'晓衡@林舟'))
assert.ok(has(11,'晓衡@陈悦')&&has(11,'晓衡@林舟'))
assert.deepEqual(room(12).agentIds,[bots.陈悦])
assert.equal(room(13).kind,'project')
assert.ok(room(13).agentIds.includes(bots.陈悦))
assert.ok(has(13,'晓衡@陈悦'))
for(const index of [14,15])assert.ok(snap(index).labels.some(l=>l.label.includes('接收成员')&&l.label.includes('晓衡@陈悦')))
assert.equal(report.events.some(e=>e.action==='forward'),false)
const long=snap(16).labels.filter(l=>l.label.startsWith('公司年度财务报告'))
assert.equal(long.length,2)
if(legacy)assert.ok(long.every(l=>l.suffixOffset>=l.width&&!l.title))
else for(const [i,area] of [[16,'contacts'],[25,'contacts'],[19,'rooms'],[26,'rooms'],[19,'participants'],[20,'heading']]){
  const rows=snap(i).labels.filter(l=>l.area===area&&l.label.startsWith('公司年度财务报告'))
  assert.equal(rows.length,['contacts','rooms'].includes(area)?2:1)
  assert.ok(rows.every(l=>l.title===l.label && l.parts.length===1 && l.parts[0].visible && l.label.endsWith(l.parts[0].text)),JSON.stringify(rows))
}
for (const name of ['晓衡','晓衡@陈悦','晓衡@林舟']){
  assert.ok(snap(17).labels.some(l=>l.label===name&&l.width>=l.content))
}
assert.ok(snap(18).state.rooms.some(r=>r.kind==='agent'&&r.agentIds.includes(bots.林舟)))
assert.ok(!snap(18).state.rooms.some(r=>r.kind==='ai'&&r.agentIds.includes(bots.林舟)))
assert.ok(snap(18).state.rooms.some(r=>r.kind==='ai'&&r.agentIds.includes(bots.陈悦)))
let extended
if(!firstPass){
  const longRooms=snap(19).labels.filter(l=>l.area==='rooms')
  assert.equal(longRooms.length,2)
  if(legacy)assert.ok(longRooms.every(l=>l.suffixOffset>=l.width&&!l.title))
  const owners=['陈悦','林舟']
  const getBot=(i,owner)=>snap(i).state.agents.find(a=>a.ownerName===owner&&a.name.startsWith('公司年度财务报告'))
  assert.deepEqual(room(19).agentIds,[getBot(19,'林舟').id])
  assert.deepEqual(room(20).agentIds,[getBot(20,'陈悦').id])
  for (const [i,owner] of owners.entries()) {
    const label=getBot(i+21,owner).name+'@'+owner
    const audience=snap(i+21).labels.find(l=>l.label.includes('接收成员'))
    assert.ok(audience.label.includes(label))
    assert.ok(audience.width>=audience.content)
  }
  const duplicates=snap(23).state.agents.filter(a=>a.ownerName==='陈悦'&&a.name==='晓衡')
  assert.equal(duplicates.length,2)
  assert.equal(new Set(duplicates.map(a=>a.id)).size,2)
  assert.equal(new Set(duplicates.map(a=>a.role)).size,1)
  assert.deepEqual(report.sameOwnerOptions.map(o=>o.id).sort(),duplicates.map(a=>a.id).sort())
  assert.equal(new Set(report.sameOwnerOptions.map(o=>o.text)).size,legacy?1:2)
  if(legacy)assert.ok([23,24].every(i=>snap(i).labels.filter(l=>l.area==='contacts'&&l.label==='晓衡@陈悦').length===2))
  else {
    const labels=report.sameOwnerOptions.map(o=>o.text.split(' · ')[0])
    assert.deepEqual([snap(23).card,snap(24).card].sort(),labels.slice().sort())
    for(const i of [23,24,35]){
      const entries=snap(i).labels.filter(l=>l.area==='contacts')
      assert.deepEqual(entries.map(l=>l.label).sort(),labels.slice().sort())
      assert.ok(entries.every(l=>l.parts.length===2&&l.parts.every(p=>p.visible)),JSON.stringify(entries))
    }
    const chosen=duplicates.find(a=>a.canChat)
    const expected=report.sameOwnerOptions.find(o=>o.id===chosen.id).text.split(' · ')[0]
    assert.ok(expected.includes(chosen.id.slice(-8)))
    assert.equal(snap(28).card,expected)
    assert.deepEqual(snap(28).directory,[{name:expected,status:'可私聊'}])
    assert.deepEqual(room(29).agentIds,[chosen.id])
    assert.ok(snap(29).labels.some(l=>l.area==='heading'&&l.label===expected))
    assert.ok(snap(31).labels.some(l=>l.area==='forward'&&l.label.includes(expected)))
  }
  extended={longRooms,sameOwnerOptions:report.sameOwnerOptions}
}
console.log(JSON.stringify({verified:report.shots.length,browser:report.browser,targets:report.targets,longNames:long,...extended},null,2))

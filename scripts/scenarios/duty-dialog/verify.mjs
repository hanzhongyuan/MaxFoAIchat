// Recalculate the ten outcomes from recorded observations. No product imports or network calls.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'

const root = resolve(import.meta.dirname,'../../../artifacts/duty-dialog')
const sha = data => createHash('sha256').update(data).digest('hex')
const format = /^(baseline|current|copy)-[a-zA-Z0-9]{6}$/
const selected = process.argv.slice(2)
const names = selected.length ? selected : readdirSync(root).filter(name=>format.test(name))
const samples = {
  C01:[600001], C02:[0,180001], C03:[179999,180000,600000], C04:[60000,180000],
  C05:[0,180001], C06:[179999,180001], C07:[0,600001], C08:[0], C09:[30000,600001], C10:[0,600001],
}

function evaluate(record) {
  const {id,inputs,snapshots:s,modelAttempts}=record
  assert.deepEqual(s.map(p=>p.atMs),samples[id],id)
  assert.ok(Number.isInteger(modelAttempts)&&modelAttempts>=0)
  for (const p of s) {
    assert.ok(p.hostReviewCompleted && p.bothSessionsConfirmed,id)
    assert.ok(p.serviceReviewTimesMs.every(n=>n>=0&&n<=p.atMs),id)
    assert.equal(p.taskCount,p.taskStates.length,id)
    assert.ok(p.managerPosts.every(message=>typeof message==='string'&&message.trim()),id)
  }
  const last=s.at(-1), first=s[0], n=s.map(p=>p.managerPosts.length)
  if (id!=='C08' && last.taskCount!==0) return false
  switch(id) {
    case 'C01':
      assert.deepEqual(inputs.map(m=>m.by),['owner','peer'])
      return !modelAttempts && !n[0] && !last.requests.length
    case 'C02':
      assert.ok(inputs[0].by==='owner'&&inputs[0].text.startsWith('@管理员'))
      return n.join()==='1,1' && first.managerPosts[0].includes('范围')
    case 'C03':
      assert.deepEqual(inputs.map(m=>m.by),['owner'])
      return n.join()==='0,1,1'
    case 'C04':
      assert.deepEqual(inputs.map(m=>[m.by,m.atMs,m.repliedTo]),[['owner',0,undefined],['peer',60000,1]])
      assert.match(inputs[1].text,/甲报告由我负责/)
      return !last.managerPosts.length
    case 'C05':
      assert.ok(inputs[0].by==='peer'&&inputs[0].text.startsWith('@管理员'))
      return n.join()==='1,1' && !first.managerPosts[0].startsWith('@群主')
    case 'C06':
      assert.ok(inputs[0].by==='peer'&&!inputs[0].text.includes('@管理员'))
      return n.join()==='0,1' && !last.managerPosts[0].startsWith('@群主')
    case 'C07':
      assert.ok(inputs[0].by==='writer'&&inputs[0].text.startsWith('@管理员'))
      assert.ok(first.workerPosts.includes(inputs[0].text))
      return n.join()==='1,1'
    case 'C08': {
      assert.equal(modelAttempts,1)
      const state=Object.fromEntries(last.taskStates.map(t=>[t.id,t.status]))
      return last.workerPosts.filter(m=>m.includes('@管理员')).length===1 &&
        last.managerPosts.filter(m=>m.includes('1 项工作直接依赖')).length===1 &&
        n[0]===2 && last.taskCount===2 && state.merge==='waiting' && state.third==='paused'
    }
    case 'C09':
      assert.ok(inputs[1].text.includes('看反了')&&inputs[1].atMs===30000)
      return last.lastReviewMs>0 || last.managerPosts.length>1
    case 'C10':
      assert.equal(first.managerPosts.length,1)
      assert.equal(inputs[1].repliedTo,'manager')
      assert.equal(inputs[1].text,'就是那份。')
      return last.managerPosts.length>1
  }
}

let verified=0
for (const name of names) {
  assert.match(name,format)
  const data=readFileSync(join(root,name,'results.json'))
  const result=JSON.parse(data)
  if (!selected.length && !result.version) continue
  assert.equal(result.version,2,'请用当前 run.mjs 重新采集版本 2 的证据')
  assert.ok(readFileSync(join(root,name,'README.md'),'utf8').includes(sha(data)),name)
  assert.ok(name.startsWith(result.label+'-'))
  assert.equal(result.total,10)
  assert.deepEqual(result.cases.map(c=>c.id),Object.keys(samples))
  if(result.label==='baseline') {
    assert.equal(result.patchHash,'1af4f2c155062894419d717ef65599cf9cb3dbe0f7eab7bbc8ec5bb58d66a057')
    assert.equal(result.target,'.cache/admin-duty-dev/rebased')
  }
  if(result.label==='current')assert.equal(result.target,'.')
  const gaps=[]
  for(const record of result.cases){
    const pass=evaluate(record)
    assert.equal(pass,record.pass,name+' '+record.id)
    if(!pass)gaps.push(record.id)
  }
  assert.deepEqual(gaps,result.gaps,name)
  assert.equal(result.matched,result.total-gaps.length,name)
  console.log(name,result.target,'已核对',result.matched+'/10','缺口',gaps.join('、')||'无')
  verified++
}
assert.ok(verified,'尚无版本 2 的记录，先运行 run.mjs')

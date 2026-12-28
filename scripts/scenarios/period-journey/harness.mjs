// Independent lower-layer exercise. No HostSchedules, no project UI and no model.
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GoalManager, TaskScheduler } from '../../../src/harness/tasks/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const out=fileURLToPath(new URL('../../../artifacts/period-journey/',import.meta.url))
mkdirSync(out,{recursive:true})
const dir=mkdtempSync(join(out,'harness-'))
const temp=mkdtempDisposableSync(join(dir,'private-'))
const path=join(temp.path,'goal.sqlite')
const owner='test-owner', worker='test-editor', goal='weekly'
const firstDue=Date.parse('2026-11-23T09:00+08:00'), everyMs=7*86400000
const id=i=>String(firstDue+i*everyMs)
const date=i=>new Date(Number(id(i))).toISOString().slice(0,10)
const task=i=>'issue.'+id(i)
const plan=p=>[{id:'issue.'+p.id,assignee:worker,requirement:p.requirement+' '+new Date(p.dueAt).toISOString().slice(0,10)}]
let clock=Number(id(2)), recover=true
const now=()=>clock
const result={real:new Date().toISOString(), simulatedClock:true,scope:'GoalManager + TaskScheduler, two handles to a single local SQLite file, controlled authorizations',checks:[],stages:[]}
const save=()=>writeFileSync(join(dir,'report.json'),JSON.stringify(result,null,2)+'\n')
function check(name,value) {
  result.checks.push({name,pass:!!value})
  save()
  assert.ok(value,name)
}
const stores=new Set()
function connect(){
  const db=new SqliteStore(path)
  stores.add(db)
  const sched=new TaskScheduler(db,{scopeId:'weekly-test',now,authorize:request=>request.action!=='recover'||recover,canRelease:()=>true})
  const goals=new GoalManager(db,sched,{now})
  return {sched,goals,close(){db.close();stores.delete(db)}}
}
function inspect(label,device){
  const {goals,sched}=device
  const rows=goals.catchUp(goal,owner)
  const stage={label,now:new Date(clock).toISOString(),goal:goals.get(goal,owner),existing:rows.existing,
    missing:rows.missing,tasks:sched.list(owner).map(t=>({id:t.id,status:t.status,result:t.result}))}
  result.stages.push(stage)
  save()
  return stage
}
const answer=i=>({ref:'report:'+date(i),version:'v1'})
const evidence=(i,criterion)=>({id:'check.'+i+'.'+criterion,criterion,met:true,evidence:['source:'+i+':'+criterion]})
function finish(device,i,ticket){
  const {sched,goals}=device
  sched.submit(ticket??sched.claim(task(i),worker,'run.'+i),answer(i))
  return goals.evaluate(goal,owner,id(i),1,['date','source'].map(c=>evidence(i,c)))
}
try {
  const old=connect()
  old.goals.create({id:goal,owner,type:'MAINTENANCE',requirement:'按期核对报告日期及出处',
    autonomy:3,criteria:['date','source'],cadence:{firstDue,everyMs}})
  const issued=old.goals.catchUp(goal,owner,{policy:'all',plan})
  check('首批三期任务已建，彼此独立',issued.dispatched.length===3&&new Set(old.sched.list(owner).map(t=>t.roundId)).size===3)
  const done=finish(old,0)
  old.sched.submit(old.sched.claim(task(1),worker,'pending'),answer(1))
  const pending=old.goals.evaluate(goal,owner,id(1),1,[evidence(1,'date')])
  old.goals.cancel(goal,owner,id(2),'群主明确取消第三期')
  check('首期完成，第二期缺少来源证据，第三期明确取消',done.status==='done'&&pending.status==='checking'&&
    pending.gaps.join()==='source'&&old.goals.period(goal,owner,id(2)).status==='cancelled')
  inspect('关库之前',old)
  old.close()
  clock+=2*everyMs
  const a=connect(), b=connect()
  const reopened=inspect('重开同一库，快进两周，未指定策略',a)
  check('缺省只列缺期，不派工',reopened.missing.map(p=>p.id).join()===[id(3),id(4)].join()&&
    reopened.existing.length===3&&reopened.tasks.length===3)
  recover=false
  const forbidden=a.goals.catchUp(goal,owner,{policy:'all',plan})
  check('没有恢复权限时即使指定全部补做也只报告',forbidden.dispatched.length===0&&forbidden.missing.length===2)
  recover=true
  let other
  const primary=a.goals.catchUp(goal,owner,{policy:'all',plan:p=>{
    // At this point a read the missing rows. Let b commit both rows before a's transaction begins.
    other??=b.goals.catchUp(goal,owner,{policy:'all',plan})
    return plan(p)
  }})
  const recovered=inspect('两个连接交错恢复',a)
  check('两个连接交错发现同一批缺期，实际只派两次',primary.dispatched.length===0&&other.dispatched.length===2&&
    recovered.tasks.length===5&&recovered.missing.length===0)
  assert.deepEqual(a.goals.period(goal,owner,id(0)),done)
  assert.deepEqual(a.goals.period(goal,owner,id(1)),pending)
  check('已达成与缺证据的原始记录保留，取消期仍为取消',a.goals.period(goal,owner,id(2)).status==='cancelled')
  const late=a.sched.claim(task(3),worker,'late')
  const current=finish(b,4)
  check('新一期提前完成不代替上一期',current.status==='done'&&a.goals.period(goal,owner,id(3)).status==='active')
  inspect('本期先到',a)
  const prior=finish(a,3,late)
  assert.deepEqual(b.goals.period(goal,owner,id(4)),current)
  check('上一期迟到结果只进入该期，未改写已完成本期',prior.status==='done'&&
    a.goals.get(goal,owner).status==='ACTIVE'&&a.goals.period(goal,owner,id(1)).status==='checking')
  inspect('上期后到，第二期仍缺证据',b)
  const added=b.goals.evaluate(goal,owner,id(1),1,[evidence(1,'source')])
  check('补齐第二期证据后维持型目标回到观察',added.status==='done'&&b.goals.get(goal,owner).status==='OBSERVING')
  a.close(); b.close()
  const later=connect()
  const again=later.goals.catchUp(goal,owner,{policy:'all',plan})
  check('再次关库重开仍不重派，任务共五项',again.dispatched.length===0&&later.sched.list(owner).length===5)
  inspect('再开库检查',later)
  console.log(dir,result.checks.length)
} finally {
  for(const db of stores)db.close()
  temp.remove()
  save()
}


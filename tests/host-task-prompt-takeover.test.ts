import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { hash } from '../src/app/automation/contracts.ts'
import { createCloud } from '../src/cloud/index.ts'
import { ModelManager } from '../src/harness/model/index.ts'
import { installation } from '../src/host/config.ts'
import { PromptBook } from '../src/host/prompts.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, Input, TaskPromptView, TaskView } from '../src/shared/api.ts'

test('交接清单只含选版指纹。缺项、明文和重复条目回滚，老版交接保持原有任务选择', async t => {
  const ownerId='owner'
  const agent={id:'writer',name:'小程',role:'撰稿',ownerId,ownerName:'本人',shared:false}
  const room:Conversation={id:'report',title:'月报',kind:'project',ownerId,managerId:'manager',
    agentIds:[agent.id,'manager'],memberIds:[ownerId],unread:0,archived:false,lastText:'',lastAt:0,draft:''}
  function fixture() {
    const store=new SqliteStore()
    const book=new PromptBook(store,ownerId,()=>assert.fail('无需模型设置'),new ModelManager(store))
    const app=new ProjectAutomation(store,{
      accountId:ownerId,workspace:'',post:async()=>{},generate:async()=>'候选',
      taskModelRevision:()=>hash('model'),restoreTaskModel:()=>{},
      taskPromptRefs:(_,id)=>book.exportTask(id),restoreTaskPrompts:(_,id,refs)=>book.restoreTask(id,refs),
    })
    app.ensure(room,[agent,{...agent,id:'manager',manager:true}])
    t.after(async()=>{app.stop();await app.idle();store.close()})
    return {book,app}
  }
  const source=fixture(),target=fixture()
  const secret='原设备私有正文'
  await source.book.save({id:'scene',version:1,text:secret})
  source.book.pinTask('draft',agent)
  await source.app.command('project.plan',{conversationId:room.id,requestId:randomUUID(),
    steps:[{id:'draft',assigneeId:agent.id,title:'月报说明'}]})
  await source.app.idle()
  await source.app.suspendForTransfer(room.id)
  const packet=JSON.parse(JSON.stringify(source.app.snapshot(room.id)))
  const {digest:_,promptRefs,...legacy}=packet
  assert.ok(!JSON.stringify(packet).includes(secret))
  assert.equal(promptRefs.length,1)
  const refs=promptRefs[0][1] as [string,number,string][]
  assert.deepEqual(refs.map(r=>r[0]),['framework','persona','agent','scene'])
  assert.ok(refs.every(r=>r.length===3&&/^[a-f0-9]{64}$/.test(r[2])))
  await source.book.save({id:'scene',version:2,text:'移交后新默认'})
  assert.deepEqual(JSON.parse(JSON.stringify(source.app.snapshot(room.id))),packet)
  await target.app.suspendForTransfer(room.id)
  for(const invalid of [
    [], [['other',refs]], [['draft',refs.slice(1)]],
    [['draft',[...refs.slice(0,3),refs[0]]]], [['draft',[...refs.slice(0,3),['scene',2,secret]]]],
  ]){
    const tampered={...legacy,promptRefs:invalid}
    assert.throws(()=>target.app.restore(room.id,{...tampered,digest:hash(tampered)}),/提示词/)
    assert.equal(target.app.view(room.id)?.tasks.length,0)
  }
  const oldPacket={...legacy,digest:hash(legacy)}
  target.book.pinTask('draft',agent)
  await target.book.save({id:'scene',version:1,text:'新默认'})
  target.app.restore(room.id,oldPacket)
  assert.deepEqual(JSON.parse(JSON.stringify(target.app.snapshot(room.id))),oldPacket)
  assert.equal(target.book.forTask('draft',agent).views.find(p=>p.id==='scene')?.version,1)
  target.book.manager.draft({id:'scene',kind:'scene',purpose:'chat',text:secret})
  target.app.restore(room.id,packet,oldPacket.digest)
  assert.ok(target.book.needsSelection('draft'))
  assert.ok(!JSON.stringify(target.book.forTask('draft',agent)).includes(secret))
  assert.throws(()=>target.book.render('draft',agent,true),/选择本任务的提示词/)
  target.book.inheritTask('draft','revision')
  assert.ok(target.book.needsSelection('revision'))
  assert.deepEqual(target.book.exportTask('revision'),refs)
})

test('接管任务按正文匹配本机已启用版。未匹配时保留原稿，逐项确认前禁止新生成，再次移交保留原要求', async t => {
  const dir = mkdtempDisposableSync(join(import.meta.dirname, 'task-prompts-'))
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  let fail = false
  const received: string[] = []
  function device(name: string) {
    const config = installation(join(dir.path, name), 'embedded')
    config.modelPort = { fetch: async (_, init) => {
      if (fail) return Response.json({error:'unsupported effort'}, {status:400})
      if (name === 'target') received.push(JSON.parse(String(init?.body)).messages
        .filter((m: {role: string})=>m.role==='system').map((m: {content:string})=>m.content).join('\n'))
      return Response.json({choices:[{message:{role:'assistant',content:name+'候选稿'},finish_reason:'stop'}]})
    } }
    return new Session(config, cloud)
  }
  const a = device('source')
  let b = device('target')
  t.after(async () => { await b.close(); await a.close(); db.close(); dir.remove() })
  const call = (s: Session, action: string, input: Input = {}) => s.call(action, {requestId:randomUUID(), ...input})
  async function setup(s: Session) {
    const {settings} = (await call(s,'state')).data
    await call(s, 'settings.save', {settings:{...settings,retryCount:0,model:{
      ...settings!.model,provider:'local',model:'writer',roles:['chat'],
    }}})
  }
  const credentials = {username:'接管核对',password:randomUUID()}
  const {recoveryKey} = (await call(a,'register',credentials)).result as {recoveryKey:string}
  await setup(a)
  const {data} = await call(a,'agent.create',{name:'小程',role:'编辑'})
  const assigneeId = data.agents.find(v=>v.name==='小程')!.id
  const {activeId:conversationId} = (await call(a,'create',{kind:'project',title:'报表',agentIds:[assigneeId]})).data
  const scope = (taskId: string) => ({conversationId,taskId})
  const task = (data: AppState, id: string) => data.projects.find(p=>p.conversationId===conversationId)?.tasks.find(t=>t.id===id)
  async function until(s: Session, id: string, status: TaskView['status']) {
    const end = performance.now()+15_000
    let last
    do {
      last = task((await call(s,'state')).data,id)
      if(last?.status===status)return last
      await delay(40)
    } while (performance.now()<end)
    assert.fail(id+' 预期 '+status+'，实际 '+last?.status+' '+last?.reason)
  }
  const save = (s: Session, id: string, version: number, text: string) => call(s,'prompt.save',{id,version,text})
  const plan = (id: string) => call(a,'project.plan',{conversationId,steps:[{id,title:'整理'+id,assigneeId}]})
  const view = async (s: Session, taskId: string, id='scene') =>
    ((await call(s,'task.prompt.list',scope(taskId))).result as TaskPromptView[]).find(p=>p.id===id)!
  async function transfer(from: Session, to: Session) {
    await call(from,'open',{conversationId})
    const preview = await call(to,'control.preview',{conversationId})
    const {expectedFence,headHash} = preview.result as Input
    await call(to,'control.takeover',{conversationId,confirmed:true,expectedFence,headHash})
    await call(from,'open',{conversationId})
    return (await call(to,'open',{conversationId})).data
  }
  const source = '私有模板，按风险排序。'
  const same = '{{name}}按证据分组。'
  const local = '本机按地区排序。'
  await save(a,'scene',1,source)
  await save(a,'persona',1,same)
  await plan('month')
  const draft = await until(a,'month','submitted')
  await plan('week')
  await until(a,'week','submitted')
  fail = true
  await plan('day')
  await until(a,'day','failed')
  fail = false
  await save(a,'scene',2,'默认改为按金额排序。')
  await call(a,'task.prompt.switch',{...scope('week'),id:'scene',version:1,expectedVersion:2,confirmed:true})
  await call(b,'login',credentials)
  await call(b,'unlock',{recoveryKey})
  await setup(b)
  await save(b,'scene',1,local)
  await save(b,'persona',1,'同号异文。')
  await save(b,'persona',2,same)
  await save(b,'persona',3,'本机另一默认。')
  const moved = await transfer(a,b)
  assert.equal(task(moved,'month')?.promptSelectionRequired,true)
  assert.equal(task(moved,'month')?.text,draft.text)
  assert.equal(task(moved,'month')?.version,draft.version)
  assert.equal((await view(b,'month','persona')).version,3)
  assert.equal((await view(b,'week')).version,1)
  assert.ok(!task(moved,'week')?.promptSelectionRequired)
  const missing = await view(b,'month')
  assert.equal(missing.handoff?.sourceVersion,2)
  assert.equal(missing.version,0)
  assert.ok(!JSON.stringify([moved,missing]).includes(source))
  const pending = await view(b,'day')
  await b.close()
  b = device('target')
  await call(b,'login',credentials)
  await call(b,'open',{conversationId})
  assert.deepEqual(await view(b,'day'),pending)
  await call(b,'project.retry',scope('day'))
  assert.ok((await until(b,'day','failed')).promptSelectionRequired)
  assert.equal(received.length,0)
  const change = {...scope('day'),id:'scene',version:2,expectedVersion:0,expectedActiveVersion:2,
    expectedAssigneeId:assigneeId,confirmation:pending.handoff!.confirmation,confirmed:true,requestId:randomUUID()}
  for(const patch of [{confirmation:undefined},{confirmation:missing.handoff!.confirmation},{expectedVersion:2},
      {expectedActiveVersion:1},{expectedAssigneeId:'other'},{confirmed:false}]) {
    await assert.rejects(call(b,'task.prompt.switch',{...change,...patch}))
  }
  const changed = await call(b,'task.prompt.switch',change)
  assert.ok(!task(changed.data,'day')?.promptSelectionRequired)
  assert.equal((await view(b,'day')).version,2)
  assert.equal((await view(b,'month')).version,0)
  await call(b,'task.prompt.switch',change)
  assert.equal(received.length,0)
  await call(b,'project.retry',scope('day'))
  await until(b,'day','submitted')
  assert.equal(received.length,1)
  assert.ok(received[0].includes(local) && received[0].includes('小程按证据分组。'))
  await save(a,'scene',3,'离线期间新默认。')
  const returned = await transfer(b,a)
  assert.ok(!task(returned,'month')?.promptSelectionRequired)
  assert.equal(task(returned,'month')?.version,draft.version)
  assert.equal((await view(a,'month')).version,2)
  assert.equal((await view(a,'month','persona')).version,2)
  assert.equal((await view(a,'week')).version,1)
  assert.equal(task(returned,'day')?.promptSelectionRequired,true)
  assert.equal((await view(a,'day')).version,0)
})

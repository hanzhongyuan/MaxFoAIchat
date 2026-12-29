import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { open } from '../src/app/sync/envelope.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { flowEvent, flowStep, startFlowStep, TaskFlows, traceRole, withRoleFlow, type FlowKey } from '../src/host/task-flow.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { SystemRoleDetail, SystemRoleId, SystemRoleInvocation } from '../src/shared/system-roles.ts'

const bucket = 'app.device.task-flow.v1'
const task: FlowKey = {conversationId:'项目群甲', membershipId:'首次加入', taskId:'任务甲'}
const source: FlowKey = {...task, taskId:'原始消息', source:true}
const other: FlowKey = {...task, taskId:'任务乙'}
const invocation = ():SystemRoleInvocation => ({
  id:'本机调用编号', role:'manager', version:1, kind:'model', operation:'核对交付', status:'running', startedAt:Date.now(),
})

function setup(t:TestContext) {
  const db = new SqliteStore()
  const master = randomBytes(32)
  const make = (account='本机账号', device='设备甲', key=master) => {
    const journal = new TaskFlows(db,account,device,key)
    t.after(()=>journal.close())
    return journal
  }
  t.after(()=>db.close())
  return {db,master,make,flows:make()}
}

test('账号、设备、安装密钥、群、入群资格、任务与消息各自隔离，合并原消息时仅接受本群同次入群的消息', t=>{
  const {flows,make} = setup(t)
  const add = (key:FlowKey,title:string)=>flows.run(key,()=>flowEvent({kind:'request',title}))
  const sameId: FlowKey = {...task,source:true}
  const previous = {...source,membershipId:'上次加入'}
  const elsewhere = {...source,conversationId:'项目群乙'}
  add(source,'原始要求')
  add(sameId,'同编号消息')
  add(task,'任务进展')
  add(other,'其他任务')
  add(previous,'旧资格')
  add(elsewhere,'其他群')
  const titles = (key:FlowKey,from?:FlowKey)=>flows.view(key,from).nodes.map(row=>row.title)
  assert.deepEqual(titles(task),['任务进展'])
  assert.deepEqual(titles(sameId),['同编号消息'])
  assert.deepEqual(titles(task,source),['原始要求','任务进展'])
  for (const invalid of [other,task,previous,elsewhere]) assert.deepEqual(titles(task,invalid),['任务进展'])
  for (const viewer of [make('其他账号'),make(undefined,'设备乙'),make(undefined,undefined,randomBytes(32))]) {
    assert.deepEqual(viewer.view(task,source).nodes,[])
    viewer.run(task,()=>flowEvent({kind:'assignment',title:'独立派工'}))
    assert.deepEqual(viewer.view(task).nodes.map(n=>n.title),['独立派工'])
  }
  assert.deepEqual(titles(task),['任务进展'])
  const copy = flows.view(task)
  copy.nodes[0].title = '外部改动'
  assert.deepEqual(titles(task),['任务进展'])
  assert.equal(make().view(task).revision,copy.revision)
  assert.notEqual(flows.view(task,source).revision,copy.revision)
})

test('交错异步步骤按当前任务与父节点关联，离开作用域不会误记，空作用域临时关闭记录', async t=>{
  const {flows} = setup(t)
  const gates = [Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  const work = flows.run(task,()=>flowStep({kind:'run',title:'汇总'},async()=>{
    const children = gates.map((gate,i)=>flowStep({kind:'tool',title:'查询'+i},async()=>{
      await gate.promise
      flowEvent({kind:'network',title:'请求'+i})
      return i
    },value=>({status:value===0?'waiting':'succeeded',note:'进度'+value})))
    const values = await Promise.all(children)
    flows.run(undefined,()=>flowEvent({kind:'request',title:'未绑定'}))
    flowEvent({kind:'result',title:'完成汇总'})
    return values
  }))
  const running = flows.view(task)
  assert.equal(running.nodes.length,3)
  assert.ok(running.nodes.every(n=>n.status==='running' && n.endedAt===undefined))
  await flows.run(other,()=>flowStep({kind:'run',title:'其他任务'},async()=>{
    gates[1].resolve()
    await Promise.resolve()
    flowEvent({kind:'network',title:'其他查询'})
    gates[0].resolve()
  }))
  assert.deepEqual(await work,[0,1])
  flowEvent({kind:'result',title:'未绑定'})
  const {nodes,revision} = flows.view(task)
  assert.notEqual(revision,running.revision)
  assert.equal(nodes.length,6)
  const find = (title:string)=>nodes.find(n=>n.title===title)!
  for (let i=0;i<2;i++) {
    const tool = find('查询'+i)
    assert.equal(tool.parentId,find('汇总').id)
    assert.equal(find('请求'+i).parentId,tool.id)
    assert.equal(tool.status,i===0?'waiting':'succeeded')
    assert.equal(tool.note,'进度'+i)
  }
  assert.equal(find('完成汇总').parentId,find('汇总').id)
  assert.ok(nodes.every(n=>n.endedAt!==undefined && n.endedAt>=n.startedAt))
  const second = flows.view(other).nodes
  assert.deepEqual(second.map(n=>n.title),['其他任务','其他查询'])
  assert.equal(second[1].parentId,second[0].id)
})

test('真实岗位需求和答复按需读取，列表不含详情或回执编号，流程存储只加密保存回执引用', async t=>{
  const {flows,db,master} = setup(t)
  const roles = new SystemRoles(db,'本机账号','设备甲',master)
  t.after(()=>roles.close())
  const demand = '核对交付目录中的两份月报'
  const response = '两份文件均已签收'
  const finish = flows.run(source,()=>roles.begin('manager',{operation:'核对交付',kind:'model',model:'demo',effort:'medium',demand}))
  await flows.run(other,()=>withRoleFlow(finish,async()=>{
    await Promise.resolve()
    flowEvent({kind:'local',title:'核对清单'})
  }))
  finish('succeeded',response)
  assert.deepEqual(flows.view(other).nodes,[])
  const view = flows.view(task,source)
  const [node,child] = view.nodes
  assert.equal(node.detail,true)
  assert.equal(node.status,'succeeded')
  assert.equal(node.role,'manager')
  assert.equal(node.model,'demo')
  assert.equal(child.parentId,node.id)
  const reads:string[] = []
  const read = (role:SystemRoleId,id:string)=>{
    reads.push(id)
    return roles.command('system.detail',{role,id}) as SystemRoleDetail
  }
  assert.equal(flows.detail(task,node.id,read),undefined)
  assert.equal(flows.detail(task,child.id,read,source),undefined)
  assert.equal(flows.detail({...task,membershipId:'重新入群'},node.id,read,source),undefined)
  assert.deepEqual(reads,[])
  assert.deepEqual(flows.detail(task,node.id,read,source),{id:node.id,demand,response})
  assert.equal(reads.length,1)
  const listing = JSON.stringify(view)
  for(const field of [reads[0],demand,response,'"receipt"','"demand"','"response"']) assert.ok(!listing.includes(field))
  const rows = db.entries<string>(bucket)
  assert.ok(rows.length>=2)
  const raw = JSON.stringify(rows)
  for (const field of ['本机账号','设备甲',source.conversationId,source.membershipId,source.taskId,'核对交付',node.id,reads[0]]) {
    assert.ok(!raw.includes(field))
  }
  const journal = JSON.stringify(rows.map(([id,value])=>open(master,[bucket,id],value)))
  assert.ok(journal.includes(reads[0]))
  assert.ok(!journal.includes(demand) && !journal.includes(response))
  for (const change of [{role:'chat' as const},{id:'另一份回执'},{startedAt:node.startedAt+1}]) {
    assert.equal(flows.detail(task,node.id,(role,id)=>{
      const detail = read(role,id)
      return {...detail,entry:{...detail.entry,...change}}
    },source),undefined)
  }
})

test('同机窗口能看到在途调用，关闭后再打开显示中断，无结束时刻，迟到的结束通知不改写历史', t=>{
  const {flows,make,db,master} = setup(t)
  const finish = flows.run(task,()=>startFlowStep({kind:'tool',title:'未完成的查询'}))
  const peer = make()
  const live = peer.view(task)
  assert.equal(live.nodes[0].status,'running')
  assert.equal(live.nodes[0].endedAt,undefined)
  // Only the sealed records that existed before shutdown may survive the restart.
  const persisted = db.entries<string>(bucket)
  flows.close()
  const reopened = new SqliteStore()
  t.after(()=>reopened.close())
  for (const [id,body] of persisted) reopened.set(bucket,id,body)
  const restored = new TaskFlows(reopened,'本机账号','设备甲',master)
  t.after(()=>restored.close())
  const recovered = restored.view(task)
  assert.equal(recovered.nodes[0].id,live.nodes[0].id)
  assert.equal(recovered.nodes[0].status,'interrupted')
  assert.equal(recovered.nodes[0].endedAt,undefined)
  assert.notEqual(recovered.revision,live.revision)
  finish('succeeded','迟到')
  assert.deepEqual(peer.view(task).nodes,recovered.nodes)
  assert.equal(peer.view(task).revision,recovered.revision)
  assert.equal(flows.run(task,()=>{flowEvent({kind:'local',title:'已关闭'});return 42}),42)
  assert.equal(peer.view(task).nodes.length,1)
})

test('流程页写入后表头保存失败会整体回滚，业务值、异常和岗位回调均照常返回', async t=>{
  const {db,flows} = setup(t)
  const put = db.set.bind(db)
  let writes = 0
  const outage = t.mock.method(db,'set',(namespace:string,id:string,value:unknown)=>{
    if (namespace===bucket && ++writes%2===0) throw new Error('模拟本地写入失败')
    put(namespace,id,value)
  })
  const result = {completed:true}
  const original = new Error('业务原始异常')
  const received:string[] = []
  await flows.run(task,async()=>{
    const value = await flowStep({kind:'tool',title:'本机处理'},async()=>{
      db.set('business','record',result)
      return result
    })
    assert.equal(value,result)
    await assert.rejects(flowStep({kind:'review',title:'业务失败'},async()=>{throw original}),e=>e===original)
    const finish = traceRole(invocation(),(status,response)=>received.push(status,response!))
    finish('succeeded','答复仍然返回')
  })
  assert.ok(writes>0)
  assert.deepEqual(received,['succeeded','答复仍然返回'])
  assert.deepEqual(db.get('business','record'),result)
  assert.deepEqual(db.entries(bucket),[])
  outage.mock.restore()
  const end = flows.run(task,()=>startFlowStep({kind:'tool',title:'结束前只读'}))
  db.readTransaction(()=>end('succeeded'))
  assert.equal(flows.view(task).nodes[0].status,'interrupted')
  assert.equal(flows.view(task).nodes[0].endedAt,undefined)
})

test('记录业务失败与取消而不收录异常原文，诊断回调失败不能改变成功结果', async t=>{
  const {flows} = setup(t)
  const errors = [new Error('业务错误详情'),new DOMException('用户取消详情','AbortError')]
  await flows.run(task,async()=>{
    for (const error of errors) {
      await assert.rejects(flowStep({kind:'model',title:'模型调用'},async()=>{throw error}),e=>e===error)
    }
    const value = await flowStep({kind:'delivery',title:'正式交付'},async()=>42,()=>{throw new Error('诊断错误详情')})
    assert.equal(value,42)
  })
  const {nodes} = flows.view(task)
  assert.deepEqual(nodes.map(n=>n.status),['failed','cancelled','succeeded'])
  assert.ok(nodes.every(n=>n.endedAt!==undefined))
  assert.doesNotMatch(JSON.stringify(nodes),/错误详情|取消详情/u)
})

test('跨页后回填早期节点只重写该页与表头，重复结束无效，缺页时其余记录仍可查', t=>{
  const {flows,db} = setup(t)
  const end = flows.run(task,()=>startFlowStep({kind:'run',title:'跨页运行'}))
  flows.run(task,()=>{
    for (let i=1;i<=65;i++) flowEvent({kind:'context',title:'步骤'+i})
  })
  const previous = new Map(db.entries<string>(bucket))
  const live = flows.view(task)
  assert.equal(live.nodes.length,66)
  assert.equal(previous.size,4)
  end('succeeded','本轮已完成')
  const settled = flows.view(task)
  assert.notEqual(live.revision,settled.revision)
  assert.equal(settled.nodes[0].status,'succeeded')
  assert.equal(settled.nodes[0].note,'本轮已完成')
  assert.deepEqual(settled.nodes.slice(1),live.nodes.slice(1))
  const saved = db.entries<string>(bucket)
  assert.equal(saved.filter(([id,body])=>previous.get(id)!==body).length,2)
  end('failed','迟到错误')
  assert.deepEqual(db.entries(bucket),saved)
  const middle = saved.find(([id])=>id.endsWith('.1'))!
  db.delete(bucket,middle[0])
  const partial = flows.view(task)
  assert.equal(partial.truncated,true)
  assert.deepEqual(partial.nodes,[...settled.nodes.slice(0,32),...settled.nodes.slice(64)])
})

test('超过 128 页时仅淘汰最早整页，已淘汰的岗位回执不能被迟到的完成通知复活', t=>{
  const {db,flows} = setup(t)
  const capacity = 128*32
  const first = flows.run(task,()=>traceRole(invocation(),()=>{}))
  const append = (i:number)=>flowEvent({kind:'local',title:'记录'+i,actorId:i===1?'旧执行者':undefined})
  flows.run(task,()=>{for (let i=1;i<capacity;i++) append(i)})
  const full = flows.view(task)
  assert.equal(full.nodes.length,capacity)
  assert.equal(full.truncated,undefined)
  assert.equal(flows.index(task)[0]?.actorId,'旧执行者')
  flows.run(task,()=>append(capacity))
  assert.deepEqual(flows.index(task),[])
  const retained = flows.view(task)
  assert.equal(retained.truncated,true)
  assert.equal(retained.nodes.length,capacity+1-32)
  assert.deepEqual(retained.nodes.slice(0,-1).map(n=>n.id),full.nodes.slice(32).map(n=>n.id))
  assert.equal(retained.nodes.at(-1)?.title,'记录'+capacity)
  assert.equal(db.entries(bucket).length,129)
  first('succeeded','迟到的答复')
  assert.equal(flows.detail(task,full.nodes[0].id,()=>assert.fail('不应再读取过期的回执')),undefined)
  assert.equal(flows.view(task).revision,retained.revision)
})

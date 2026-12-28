// Node 24. Start at the repository root and run node scripts/scenarios/duty-dialog/run.mjs
import { strict as assert } from 'node:assert'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as yieldEvent } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const { values } = parseArgs({options:{
  baseline:{ type:'boolean' }, source:{ type:'string' }, strict:{ type:'boolean' },
}})
assert.ok(!values.baseline || !values.source, '请选择 --baseline 或 --source')
const root = resolve(import.meta.dirname,'../../..')
const subject = values.baseline ? '.cache/admin-duty-dev/rebased' : values.source ?? '.'
const base = realpathSync(resolve(root, subject))
const target = relative(root, base).split(sep).join('/') || '.'
const label = values.baseline ? 'baseline' : target === '.' ? 'current' : 'copy'
const artifactRoot = join(root,'artifacts/duty-dialog')
const cache = join(root,'.cache')
mkdirSync(cache,{recursive:true})
mkdirSync(artifactRoot,{recursive:true})
const digest = data => createHash('sha256').update(data).digest('hex')
const sha = file => digest(readFileSync(join(base,file)))
const freeze = () => {
  const files = readdirSync(join(base,'src'), {recursive:true,withFileTypes:true})
    .filter(item => item.isFile() && item.name.endsWith('.ts'))
    .map(item => relative(base,join(item.parentPath,item.name)).split(sep).join('/')).sort()
  const pairs = files.map(name => [name,sha(name)])
  const relevant = pairs.filter(([name]) =>
    /^src\/(app\/(automation|projects)\/|host\/(desk|rooms|manager-post|session|.*duty.*)\.ts)/.test(name))
  return {sourceFileCount:files.length, sourceSha256:digest(JSON.stringify(pairs)),
    relevantFiles:Object.fromEntries(relevant), runnerSha256:digest(readFileSync(import.meta.filename))}
}
const before = freeze()
let patchHash
function checkBaseline(){
  if(!values.baseline)return
  patchHash=sha('combined.patch')
  const patch=JSON.parse(readFileSync(join(base,'combined.json')))
  assert.equal(patchHash,'1af4f2c155062894419d717ef65599cf9cb3dbe0f7eab7bbc8ec5bb58d66a057')
  assert.equal(patchHash,patch.hash)
  assert.equal(Object.keys(patch.files).length,9)
  for (const [name,row] of Object.entries(patch.files)) assert.equal(sha(name),row.candidate,name)
}
checkBaseline()
const load = name => import(pathToFileURL(join(base, 'src', name)).href)
const { SqliteStore } = await load('kernel/store/index.ts')
const { createCloud } = await load('cloud/index.ts')
const { Session } = await load('host/session.ts')
const { installation } = await load('host/config.ts')
const { Rooms } = await load('host/rooms.ts')
const { postProjectMessage } = await load('host/manager-post.ts')
const { ProjectAutomation } = await load('app/automation/index.ts')
const { ProjectService } = await load('app/projects/index.ts')
const start = Date.now()
let time = start
const originalNow = Date.now
Date.now = () => time
const originalFetch = globalThis.fetch
globalThis.fetch = async () => { throw Error('External fetch forbidden') }
const local = mkdtempDisposableSync(join(cache, 'duty-dialog-'))
const db = new SqliteStore()
const cloud = createCloud(db)
let hold = false
const inputs = []
const deferred = Promise.withResolvers()
const testConfig = label => {
  const config = installation(join(local.path, label), 'embedded')
  config.modelPort = { fetch: async (_, init) => {
    inputs.push({ label, at: time - start })
    init.signal?.addEventListener('abort', () => deferred.resolve(), {once: true})
    if (hold) await deferred.promise
    return Response.json({ choices:[{message:{role:'assistant',content:'测试结束'},finish_reason:'stop'}] })
  } }
  return config
}
const primary = new Session(testConfig('owner'), cloud)
const secondary = new Session(testConfig('peer'), cloud)
const call = session => async (action,input={}) => (await session.call(action,{requestId:randomUUID(),...input})).data
const owner = call(primary), peer = call(secondary)
const activeRooms = new Map(), checks = new Map(), observed = new Map(), serviceChecks = new Map()
const room = Rooms.prototype.room, review = ProjectAutomation.prototype.review, observe = ProjectAutomation.prototype.observe
const serviceReview = ProjectService.prototype.review
// Read-only taps in this Node process. Delegate original methods with identical arguments.
Rooms.prototype.room = function(...args) {
  const data = room.apply(this,args)
  if (data.ownerId === this.accountId) activeRooms.set(data.id,this)
  return data
}
ProjectAutomation.prototype.review = async function(id,...args) {
  const stamp = time
  const result = await review.call(this,id,...args)
  const history = checks.get(id) ?? []
  history.push(stamp)
  checks.set(id,history)
  return result
}
ProjectAutomation.prototype.observe = function(id, message, ...rest) {
  const history = observed.get(id) ?? []
  history.push(message.id)
  observed.set(id,history)
  return observe.call(this,id,message,...rest)
}
ProjectService.prototype.review = function(id,...args) {
  const result = serviceReview.call(this,id,...args)
  const history = serviceChecks.get(id) ?? []
  history.push(time)
  serviceChecks.set(id,history)
  return result
}
const records = []
try {
  const registration = await owner('register',{username:'主编', password:randomUUID()})
  const member = await peer('register',{username:'小林', password:randomUUID()})
  for (const [state, who] of [[registration,owner],[member,peer]]) {
    const settings = state.settings
    await who('settings.save',{settings:{...settings,model:{...settings.model,provider:'local',model:'audit-local',roles:['chat']}}})
  }
  await owner('friend.request',{username:member.session.username})
  const requestId = (await peer('state')).requests[0].id
  await peer('friend.respond',{ requestId, accept:true })
  const actor = await owner('agent.create',{name:'小程',role:'翻译'})
  const writer = actor.agents.find(a=>a.name==='小程').id
  const privateConversationId = actor.activeId
  async function example(id, title, expected, test) {
    const initial = await owner('create',{title:'值班验证'+id,kind:'project', memberIds:[member.session.accountId],agentIds:[writer]})
    const conversationId = initial.activeId
    const manager = initial.conversations.find(c=>c.id===conversationId).managerId
    const show = (who=owner) => who('open',{conversationId})
    await show()
    await show(peer)
    const rooms = activeRooms.get(conversationId)
    assert.ok(rooms)
    const service = new ProjectService(rooms.client.store)
    const group = () => service.getGroup(conversationId)
    const since = time, previous = inputs.length
    const messages = [], snapshots = []
    const send = async (who, text, replyTo) => {
      if (who === 'writer') {
        await postProjectMessage(rooms,conversationId,text,writer)
      } else {
        await (who === 'owner'?owner:peer)('send',{conversationId,text,replyTo})
      }
      const state = await show()
      const m = state.messages.findLast(m=>m.text===text && m.conversationId===conversationId)
      assert.ok(m && m.status==='sent' && m.replyTo===replyTo, 'owner must see the exact published message and reply')
      assert.ok(who==='writer'?m.agentId===writer:!m.agentId && m.mine===(who==='owner'))
      messages.push({key:m.id,by:who,text,atMs:time-since,...(replyTo && {repliedTo:messages.findIndex(x=>x.key===replyTo)+1 || 'manager'})})
      return m.id
    }
    const snap = async (delta=0) => {
      time += delta
      const count = checks.get(conversationId)?.length ?? 0
      let state
      for(let i=0;i<20;i++){
        state=await show()
        await yieldEvent()
        const runs=checks.get(conversationId)??[]
        if(runs.length>count && runs.at(-1)===time)break
      }
      const runs=checks.get(conversationId)??[]
      assert.ok(runs.length>count && runs.at(-1)===time,'must finish a host review at this time')
      state=await show()
      const visible=state.messages.filter(m=>m.conversationId===conversationId)
      const posts=visible.filter(m=>m.agentId===manager)
      const other=await show(peer)
      const synced=other.messages.filter(m=>m.conversationId===conversationId)
      assert.ok(visible.every(m=>m.status==='sent'&&synced.some(n=>n.status==='sent'&&n.id===m.id&&
        n.agentId===m.agentId&&n.text===m.text&&n.replyTo===m.replyTo)), 'both members must see the same published messages')
      const g=group()
      snapshots.push({atMs:time-since,bothSessionsConfirmed:true,hostReviewCompleted:true,serviceReviewTimesMs:[...new Set(serviceChecks.get(conversationId)??[])].map(t=>t-since),
        managerPosts:posts.map(m=>m.text),workerPosts:visible.filter(m=>m.agentId===writer).map(m=>m.text),
        managerReplyToInput:posts.map(m=>m.replyTo ? messages.findIndex(x=>x.key===m.replyTo)+1 || 'other' : null),
        requests:g.requests.map(r=>({state:r.status,supplements:r.supplements?.length??0})),
        taskStates:g.tasks.map(({id,status})=>({id,status})),
        needsReview:g.needsReview,lastReviewMs:g.lastReview-since,taskCount:g.tasks.length})
      return {posts,visible,g}
    }
    const [matched,actual] = await test({send,snap,group,show,conversationId,manager,since})
    const g=group()
    const generated = inputs.length-previous
    const pass=matched && (id==='C08' || !g.tasks.length && (id!=='C01'||!generated))
    const seen = observed.get(conversationId)??[]
    records.push({id,title,expected,actual,pass,modelAttempts:generated,
      inputs:messages.map(({key,...detail})=>({...detail,observed:seen.includes(key)})),snapshots})
    console.log(id, pass?'通过':'缺口', title, actual,'模型调用',generated,'任务',g.tasks.length)
  }
  await example('C01','项目群普通对话','十分钟后仍无管理员插话、模型或任务',async({send,snap})=>{
    await send('owner','第三章译文已归档。')
    await send('peer','我接着看第二章。')
    const {posts,g}=await snap(600001)
    return [!posts.length&&!g.requests.length,'管理员发言 '+posts.length+' 条，待跟进问题 '+g.requests.length+' 条']
  })
  await example('C02','群主点名并明确要求澄清范围','无需等候，针对范围只追问一次',async({send,snap})=>{
    await send('owner','@管理员 先问清范围再做。')
    const first=await snap()
    const later=await snap(180001)
    return [first.posts.length===1 && /范围/.test(first.posts[0].text) && later.posts.length===1,'即刻 '+first.posts.length+' 条，三分钟后共 '+later.posts.length+' 条']
  })
  await example('C03','群主提问无人回应','179999 毫秒不催，180000 毫秒跟进一次',async({send,snap})=>{
    await send('owner','甲报告由谁负责？')
    const a=await snap(179999), b=await snap(1), c=await snap(420000)
    const n=[a,b,c].map(x=>x.posts.length)
    return [n.join()==='0,1,1','临界点前、临界点、十分钟发言累计 '+n.join('、')+' 条']
  })
  await example('C04','群成员已引用原问题给出明确答案','群主已看到对应答复，三分钟后不再催问',async({send,snap})=>{
    const first=await send('owner','甲报告由谁负责？')
    await snap(60000)
    await send('peer','甲报告由我负责，我叫小林。',first)
    const {posts,g}=await snap(120000)
    return [!posts.length,'管理员发出 '+posts.length+' 条追问，问题状态 '+g.requests[0]?.status]
  })
  await example('C05','其他真人成员点名管理员','立即回应提问者，不触发派工',async({send,snap})=>{
    await send('peer','@管理员 乙报告的核对范围是哪些章节？')
    const first=await snap(), after=await snap(180001)
    return [first.posts.length===1 && !first.posts[0].text.startsWith('@群主') && after.posts.length===1,
      '即刻 '+first.posts.length+' 条，三分钟后共 '+after.posts.length+' 条']
  })
  await example('C06','其他真人成员的问题无人回复','满三分钟后跟进原提问者',async({send,snap})=>{
    await send('peer','乙报告由谁负责？')
    const before=await snap(179999)
    const {posts,g}=await snap(2)
    return [!before.posts.length && posts.length===1 && !posts[0].text.startsWith('@群主'),
      '收到问题 '+g.requests.length+' 条，三分钟前后管理员累计发言 '+before.posts.length+'、'+posts.length+' 条']
  })
  await example('C07','专业智能体以本群身份主动点名管理员','公开业务疑问得到回应，不派工或回响',async({send,snap})=>{
    await send('writer','@管理员 甲乙两份报告都提到第三章，我该处理哪一份？')
    const first=await snap(), later=await snap(600001)
    return [first.posts.length===1&&later.posts.length===1,'即刻 '+first.posts.length+' 条，十分钟后共 '+later.posts.length+' 条']
  })
  await example('C08','有结构化停工记录时的专用问答','小程询问停工影响，管理员答复一次，合稿等待',async({snap,show,conversationId,manager})=>{
    const calls=inputs.length
    hold=true
    await owner('project.plan',{conversationId,steps:[
      {id:'third',title:'第三章翻译',assigneeId:writer},{id:'merge',title:'合稿',assigneeId:writer,dependsOn:['third']}]})
    for(let i=0;i<50&&inputs.length===calls;i++){await yieldEvent();await show()}
    assert.equal(inputs.length-calls,1)
    await owner('project.pausePrivate',{conversationId,taskId:'third',agentId:writer,privateConversationId})
    hold=false
    deferred.resolve()
    const {visible,g,posts}=await snap()
    const questions=visible.filter(m=>m.agentId===writer&&m.text.includes('@管理员'))
    const answers=visible.filter(m=>m.agentId===manager&&m.text.includes('1 项工作直接依赖'))
    const state=g.tasks.find(t=>t.id==='merge').status
    return [questions.length===1&&answers.length===1&&posts.length===2&&state==='waiting'&&g.tasks.length===2&&g.tasks.find(t=>t.id==='third').status==='paused',
      '小程询问 '+questions.length+' 条，管理员答复影响 '+answers.length+' 条，含计划共 '+posts.length+' 条，合稿 '+state]
  })
  await example('C09','十分钟回看新增纠正和未闭合问题','到期时回看新内容，更新已回看位置或处理纠正',async({send,snap,since})=>{
    await send('owner','@管理员 先问清范围再做。')
    await snap(30000)
    await send('owner','你把甲乙两份报告看反了，目标是甲报告。')
    const {posts,g}=await snap(570001)
    return [g.lastReview>since||posts.length>1,'十分钟后 needsReview='+g.needsReview+'，回看进度 '+(g.lastReview-since)+' 毫秒，累计管理员发言 '+posts.length+' 条']
  })
  await example('C10','对管理员澄清的回复仍有歧义','继续问清哪份报告，不擅自派工',async({send,snap})=>{
    await send('owner','@管理员 把那份报告改成英文。')
    const first=await snap()
    assert.equal(first.posts.length,1)
    await send('owner','就是那份。',first.posts[0].id)
    const later=await snap(600001)
    return [later.posts.length>1,'已记录补充 '+(later.g.requests[0].supplements?.length??0)+' 条，新增追问 '+(later.posts.length-1)+' 条']
  })
} finally {
  deferred.resolve()
  await primary.close()
  await secondary.close()
  db.close()
  Rooms.prototype.room = room
  ProjectAutomation.prototype.review = review
  ProjectAutomation.prototype.observe = observe
  ProjectService.prototype.review = serviceReview
  Date.now = originalNow
  globalThis.fetch = originalFetch
  local.remove()
}
checkBaseline()
const after=freeze()
assert.deepEqual(after.relevantFiles,before.relevantFiles,'值班模块在测试时发生变化，请重新运行')
assert.equal(after.runnerSha256,before.runnerSha256)
const result={
  version:2,target,label,patchHash,...before,sourceSha256After:after.sourceSha256,
  node:process.version,testedAtUTC:new Date(start).toISOString(),elapsedRealMs:Date.now()-start,
  environment:'两个本地 Session，独立临时目录，内嵌协作服务，模拟模型，虚拟时间，主动刷新并等待巡检完成，无外发。',
  notes:[
    'C07 通过真实 postProjectMessage 以在群的专业智能体身份发出消息，未测试智能体如何自主形成问题。',
    'C08 模型调用来自明确发布的翻译计划。',
    'C09 核对主机巡检、项目服务实际回看时间及可见输出。',
    '期望按群内所有真人均可提问理解。3 分钟和 10 分钟使用项目文档建议值。',
  ],
  total:records.length,matched:records.filter(r=>r.pass).length,gaps:records.filter(r=>!r.pass).map(r=>r.id),cases:records,
}
assert.equal(result.total,10)
const out=mkdtempSync(join(artifactRoot,label+'-'))
const json=JSON.stringify(result,null,2)+'\n'
writeFileSync(join(out,'results.json'),json,{flag:'wx'})
const lines=[
  '# 项目群管理员对话验收','',
  '测试对象为 '+target+'，运行于 '+result.testedAtUTC+'。共 '+result.total+' 例，符合 '+result.matched+' 例。','',
  '| 编号 | 场景 | 期望 | 实测 | 模型请求 | 任务 | 结果 |',
  '| --- | --- | --- | --- | ---: | ---: | --- |',
  ...records.map(r=>['',r.id,r.title,r.expected,r.actual,r.modelAttempts,r.snapshots.at(-1).taskCount,r.pass?'符合':'缺口',''].join(' | ').trim()),
  '',result.environment,'',...result.notes.map(note=>'- '+note),'',
  '本次 [原始记录](results.json) 的 SHA-256 为 '+digest(json)+'。','',
]
writeFileSync(join(out,'README.md'),lines.join('\n'),{flag:'wx'})
console.log(result.matched+'/'+result.total, '缺口',result.gaps.join('、')||'无','证据目录',relative(root,out))
if(values.strict && result.gaps.length)process.exitCode=1

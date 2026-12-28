// node scripts/scenarios/stop-private-trial/run.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { run } from './harness.mjs'

const owner='林禾', peer='周宁', group='双语简报校订'
const translator='小程', editor='小青'
const translate='英文版', chinese='中文版校对', combine='双语合稿'
const extra='中文版单行稿'
const privateText='请停下英文版'
const btn=(p,name)=>p.getByRole('button',{name,exact:true})
const click=(p,name)=>btn(p,name).click()
const popup=p=>p.locator('dialog[open]').last()
const shown=l=>l.waitFor({state:'visible'})
const hidden=l=>l.waitFor({state:'hidden'})
const displayed=(p,text)=>shown(p.getByText(text,{exact:true}).first())
const poll=p=>p.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action==='state'&&r.ok())
const feed=p=>p.locator('.feed')
const task=(p,title)=>p.locator('button.task').filter({hasText:title})
const openChat=async (p,tab,name)=>{
  await click(p,tab)
  await p.locator('.list .item').filter({hasText:name}).first().click()
  await shown(p.locator('.heading h2').filter({hasText:name}))
}
const until=async (condition,label,timeout=600000)=>{
  const due=Date.now()+timeout
  while(!condition()){
    if(Date.now()>due)throw Error('等待超时 '+label)
    await delay(150)
  }
}
async function register(p,username) {
  await click(p,'注册账号')
  await p.getByRole('textbox',{name:'用户名'}).fill(username)
  await p.locator('[name=password]').fill(randomUUID())
  await click(p,'注册并登录')
  await displayed(popup(p),'历史恢复密钥')
  await click(p,'进入协作台')
  await shown(p.getByRole('navigation',{name:'主要功能'}))
}
async function model(p,bridge) {
  await click(p,'设置')
  await click(p,'模型与岗位')
  await p.locator('.mf-choice').filter({hasText:'本机模型'}).click()
  await p.getByLabel('本机服务地址').fill(bridge.endpoint)
  await p.getByLabel('默认模型',{exact:true}).fill(bridge.model)
  await click(p,'保存模型设置')
  await click(popup(p),'确认保存')
  await hidden(popup(p))
  await click(p,'返回聊天')
}
async function createAgent(p,name,role) {
  await click(p,'新建')
  await click(p.locator('.menu'),'创建智能体')
  await popup(p).getByPlaceholder('为智能体取个名字').fill(name)
  await popup(p).getByPlaceholder('例如，产品分析师').fill(role)
  await click(popup(p),'创建')
  await hidden(popup(p))
  await shown(p.locator('.heading h2').filter({hasText:name}))
}
async function publish(p,steps,snapshot){
  await click(p,'发布计划')
  const form=popup(p)
  for(const [index,[description,agent,depends]] of steps.entries()){
    if(index) await click(form,'添加任务')
    await form.getByLabel('任务 '+(index+1)+' 的工作要求').fill(description)
    const box=form.locator('fieldset').nth(index)
    const select=box.locator('select').first()
    const id=await select.locator('option').filter({hasText:agent}).getAttribute('value')
    await select.selectOption(id)
    for(const predecessor of depends??[]) await box.locator('.dependencies label').filter({hasText:predecessor}).locator('input').check()
  }
  if(snapshot)await snapshot()
  await click(form,'发布计划')
  await hidden(form)
}
async function send(p,text){
  await p.getByLabel('输入消息',{exact:true}).fill(text)
  await click(p,'发送')
  await displayed(feed(p),text)
}
const question=/@管理员.*英文版.*影响/
const effect=/1 项工作直接依赖.*群主确认/
const relay=/经群主同意转达.*英文版/
await run(async ({A,B,stage,shot,state,trace,dir,bridge})=>{
  stage('两位真人分别注册，群主建立两名智能体与一个共享项目群')
  await Promise.all([register(A,owner),register(B,peer)])
  await model(A,bridge)
  await createAgent(A,translator,'翻译')
  await createAgent(A,editor,'编辑')
  await click(A,'通讯录')
  await click(B,'通讯录')
  await click(A.locator('.contacts aside'),'添加好友')
  await popup(A).getByPlaceholder('输入完整账号').fill(peer)
  await click(popup(A),'搜索')
  await click(popup(A),'发送申请')
  await hidden(popup(A))
  await click(B,'接受')
  await shown(A.locator('.directory .line').filter({hasText:peer}).first())
  await click(A,'群聊')
  await click(A,'新建')
  await click(A.locator('.menu'),'新建项目群')
  await popup(A).getByPlaceholder('输入群名称').fill(group)
  await popup(A).getByLabel('项目目标').fill('校对中文版，翻译英文版，再合并双语简报。')
  for(const name of [peer,translator,editor]) await popup(A).locator('label').filter({hasText:name}).locator('input').check()
  await popup(A).getByRole('checkbox',{name:/允许加入者/}).check()
  await click(popup(A),'创建')
  await hidden(popup(A))
  await shown(A.locator('.heading h2').filter({hasText:group}))
  await openChat(B,'群聊',group)
  const room=state.A.activeId
  const project=()=>state.A.projects.find(p=>p.conversationId===room)
  const job=name=>project().tasks.find(t=>t.title.startsWith(name))
  const manager=state.A.conversations.find(c=>c.id===room).managerId
  assert.ok(manager)
  stage('发布原计划，等两项独立工作实际发起模型请求')
  await click(A,'任务')
  await publish(A,[
    ['英文版，翻译“本周接待读者 36 人。”',translator],
    ['中文版校对，按 36 人核对“本周接待读者三十六人。”并改用阿拉伯数字。',editor],
    ['双语合稿，合并中英文简报。',editor,[translate,chinese]]
  ],()=>shot('A','01-initial-plan'))
  await until(()=>trace.model.length>=2 || trace.errors.length,'两项工作',25000)
  await displayed(task(A,translate),'进行中')
  await displayed(task(A,chinese),'进行中')
  await displayed(task(A,combine),'等待中')
  await shot('A','02-running')
  await poll(B)
  await shot('B','03-original-member-view')
  const originalCount=state.B.messages.length
  stage('只在小程私聊发送叫停文本，等待软件请求与实际答复')
  await openChat(A,'AI',translator)
  const privateRoom=state.A.activeId
  const originalRequests=trace.model.length
  await send(A,privateText)
  await shot('A','04-chat-only')
  await until(()=>trace.model.length>originalRequests,'私聊请求',28000)
  await until(()=>state.A.messages.some(m=>m.agentId===job(translate).assigneeId && m.status==='sent' && m.text),'私聊回复')
  const chatFiles=trace.model.slice(originalRequests).map(m=>m.file)
  assert.ok(chatFiles.length && trace.model.slice(originalRequests).every(m=>m.status==='answered'))
  await poll(B)
  await shot('A','05-private-answer')
  await shot('B','06-no-pause-yet')
  const privateIds=[privateRoom,...state.A.messages.map(m=>m.id)]
  const reply=state.A.messages.find(m=>m.agentId===job(translate).assigneeId).text
  assert.equal(job(translate).status,'running')
  assert.equal(state.B.messages.length,originalCount)
  stage('取消一次暂停，确认任务仍在运行，再由群主确认暂停')
  await click(A,'任务')
  await click(A.locator('.private-tasks article').filter({hasText:translate}),'暂停本项')
  await shot('A','07-first-confirmation')
  await click(popup(A),'取消')
  await hidden(popup(A))
  await poll(A)
  assert.equal(job(translate).status,'running')
  await shot('A','08-cancelled')
  await click(A.locator('.private-tasks article').filter({hasText:translate}),'暂停本项')
  await click(popup(A),'确认暂停')
  await hidden(popup(A))
  await displayed(A.locator('.private-tasks'),'已暂停')
  await shot('A','09-paused')
  await shown(feed(B).getByText(question))
  await shown(feed(B).getByText(effect))
  await shot('B','10-impact-no-relay')
  const impact=state.B.messages.slice(originalCount)
  assert.deepEqual(impact.map(m=>m.agentId),[job(translate).assigneeId,manager])
  assert.ok(!impact.some(m=>relay.test(m.text)))
  assert.equal(job(translate).status,'paused')
  assert.equal(job(chinese).status,'running')
  assert.equal(job(combine).status,'waiting')
  assert.ok(job(combine).dependsOn.includes(job(translate).id))
  stage('先取消转达，核实独立中文任务可以继续并提交')
  await click(A,'转达暂停指令')
  await shot('A','11-relay-choice')
  await click(popup(A),'取消')
  await hidden(popup(A))
  await poll(B)
  await shot('B','12-declined')
  assert.ok(!state.B.messages.some(m=>relay.test(m.text)))
  console.log('现在可回答独立的中文版校对请求。')
  await until(()=>job(chinese).status==='submitted','独立工作提交')
  await poll(B)
  await shot('B','13-independent-work')
  assert.ok(!state.B.messages.some(m=>relay.test(m.text)))
  stage('群主另行同意转达，核对群内最小通知与计划状态')
  await click(A,'转达暂停指令')
  await click(popup(A),'同意转达')
  await hidden(popup(A))
  await shown(feed(B).getByText(relay))
  await shot('B','14-approved-relay')
  await openChat(A,'群聊',group)
  if(!await A.locator('.tasks').count()) await click(A,'任务')
  await displayed(task(A,translate),'已暂停')
  await displayed(task(A,chinese),'待验收')
  await displayed(task(A,combine),'等待中')
  await shot('A','15-original-plan-after-relay')
  await click(A,'工作动态')
  await shot('A','16-events')
  await A.getByRole('button',{name:/^任务 3$/}).click()
  await poll(A)
  assert.equal(project().tasks.length,3)
  assert.equal(project().goalVersion,1)
  assert.equal(state.B.messages.filter(m=>relay.test(m.text)).length,1)
  assert.equal(state.B.messages.filter(m=>question.test(m.text)).length,1)
  stage('对照操作，群主通过发布计划手动补充中文工作')
  await publish(A,[['中文版单行稿，按“本周接待读者 36 人。”拟一个不超过 12 字的中文标题。',editor]],
    ()=>shot('A','17-manual-addition'))
  await until(()=>job(extra)?.status==='submitted','手动补充工作提交')
  await displayed(task(A,extra),'待验收')
  await task(A,extra).scrollIntoViewIfNeeded()
  await shot('A','18-updated-task-list')
  await poll(B)
  if(!await B.locator('.tasks').count() && await btn(B,'任务').count())await click(B,'任务')
  await shot('B','19-member-after-update')
  assert.equal(job(translate).status,'paused')
  assert.equal(job(combine).status,'waiting')
  assert.equal(project().tasks.length,4)
  const publicViews=trace.steps.filter(s=>s.device==='B').map(s=>[s.body,s.host])
  publicViews.push(project(),state.A.messages)
  for(const entry of trace.model){
    const request=readFileSync(join(dir,'requests',entry.file),'utf8')
    if(!chatFiles.includes(entry.file))publicViews.push(request)
  }
  const visibility=JSON.stringify(publicViews)
  for(const text of [privateText,reply,...privateIds])assert.ok(!visibility.includes(text),'发现私聊内容或引用')
  for(const event of trace.actions.filter(a=>['project.pausePrivate','project.relayPause'].includes(a.action))){
    assert.deepEqual(Object.keys(event.input).sort(),['agentId','conversationId','privateConversationId','requestId','taskId'])
  }
  assert.deepEqual(trace.errors,[])
  trace.summary={room,manager,privateRoom,privateIds,chatFiles,originalCount,taskCount:project().tasks.length,
    taskStatus:project().tasks.map(({title,status,assigneeId,dependsOn})=>({title,status,assigneeId,dependsOn})),
    publicMessages:state.B.messages.map(({senderName,text})=>({senderName,text})),privacyChecked:true}
  console.log('完成',trace.summary.taskStatus)
})

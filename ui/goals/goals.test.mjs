/** node --test ui/goals/goals.test.mjs · actual Vue task panel and three temporary embedded sessions. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const root=fileURLToPath(new URL('../../',import.meta.url))
const entry=`
  import { createApp, shallowRef, h } from 'vue'
  import Tasks from '/ui/components/Tasks.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const state=shallowRef()
  const history=shallowRef()
  const command=async(action,input={})=>{
    const reply=await window.dispatch(action,input)
    history.value=undefined
    state.value=reply.data
    return reply.result
  }
  window.refresh=()=>command('state')
  window.project=()=>state.value.projects[0]
  window.showProjection=(data,earlier)=>{history.value=earlier;state.value=data}
  window.refresh().then(()=>{
    const app=createApp({render:()=>h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),project:window.project(),history:history.value
    })})
    app.provide(key,{state,me:state.value.session.accountId,command,notify:()=>{}})
    app.mount('#app')
  })
`

async function launch() {
  if(process.env.MAXFO_TEST_BROWSER)return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER,headless:true})
  const errors=[]
  for(const channel of ['chrome','msedge',undefined]){
    try{return await chromium.launch({channel,headless:true})}catch(e){errors.push(e)}
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const db=new SqliteStore()
  const cloud=createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const sessions=['owner','cn','both'].map(name=>new Session(installation(join(dir.path,name),'embedded'),cloud))
  const [owner,...members]=sessions
  let browser
  dir.defer(async()=>{
    await browser?.close()
    for(const session of sessions)await session.close()
    db.close()
  })
  const invoke=(session,action,input={})=>session.call(action,{requestId:randomUUID(),...input})
  await invoke(owner,'register',{username:'组长',password:randomUUID()})
  const memberIds=[]
  for(const [i,session] of members.entries()){
    const username=['小何','小林'][i]
    const user=await invoke(session,'register',{username,password:randomUUID()})
    memberIds.push(user.data.session.accountId)
    await invoke(owner,'friend.request',{username})
    const request=(await session.call('state',{})).data.requests[0]
    await invoke(session,'friend.respond',{requestId:request.id,accept:true})
  }
  const created=await invoke(owner,'agent.create',{name:'小程',role:'写作'})
  const room=await invoke(owner,'create',{kind:'project',title:'年报项目',goal:'交付双语年报',memberIds,
    agentIds:[created.data.agents[0].id]})
  const conversationId=room.data.activeId
  for(const session of members)await invoke(session,'open',{conversationId})
  const {output}=await build({
    root,configFile:false,logLevel:'error',
    plugins:[vue(),{name:'test-goals',resolveId(id){if(id==='goals-spec')return id},load(id){if(id==='goals-spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'goals-spec',output:{inlineDynamicImports:true}}}
  })
  browser=await launch()
  const page=await browser.newPage({viewport:{width:390,height:760}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(8000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    : route.abort())
  await page.goto('http://localhost/')
  const calls=[]
  await page.exposeFunction('dispatch',async(action,input)=>{
    if(action!=='state')calls.push({action,input})
    try{return await owner.call(action,input)}catch(e){errors.push(action+' '+e.message);throw e}
  })
  await page.addStyleTag({content:output.find(v=>v.fileName.endsWith('.css')).source})
  await page.addScriptTag({content:output.find(v=>v.type==='chunk').code,type:'module'})
  t.after(()=>assert.deepEqual(errors,[]))
  return {page,calls,memberIds,owner,conversationId,send:async(i,text)=>{
    const {data}=await invoke(members[i],'send',{conversationId,text})
    return data.messages.find(m=>m.text===text).id
  }}
}

test('P30 / P10 · 两位编辑原话、群主取舍、已验收候选复核和修订后重验', {timeout:120000}, async t=>{
  const {page,calls,memberIds,send,owner,conversationId}=await setup(t)
  const dialog=page.locator('dialog[open]')
  const button=(name,scope=dialog)=>scope.getByRole('button',{name,exact:true})
  const hit=name=>button(name).click()
  const close=()=>button('关闭').last().click()
  const text=name=>dialog.getByText(name,{exact:true}).first().waitFor()
  const label=name=>dialog.getByLabel(name)
  const task=page.locator('button.task')
  const project=()=>page.evaluate(()=>window.project())
  const sync=()=>page.waitForFunction(async()=>{await window.refresh();return window.project().tasks.some(t=>t.status==='submitted')},null,{polling:125})
  const fit=async()=>assert.equal(await dialog.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth),true)

  await button('发布计划',page).click()
  await label('任务 1 的工作要求').fill('合并双语年报')
  await label('任务 1 的交期').fill('2099-10-20T12:00')
  await hit('添加任务')
  await label('任务 2 的工作要求').fill('制作摘要')
  await label('合并双语年报').check()
  await fit()
  await hit('发布计划')
  await dialog.waitFor({state:'hidden'})
  await sync()
  const initial=(await project()).tasks[0]
  assert.equal(initial.dueAt,new Date('2099-10-20T12:00').getTime())
  assert.equal((await project()).tasks[1].dueAt,undefined)
  await page.locator('.changes').click()
  for(const id of memberIds){
    await hit('编辑权限')
    await label('群成员').selectOption(id)
    await hit('确认授权')
    await text('目标变更')
  }
  assert.deepEqual((await project()).editors,memberIds)
  const cn=await send(0,'只交中文年报')
  const both=await send(1,'交付双语年报')
  for(const id of [cn,both]){
    await hit('登记变更')
    await page.waitForFunction(async id=>{
      await window.refresh()
      return [...document.querySelectorAll('option')].some(o=>o.value===id)
    },id,{polling:150})
    await label('要求来源').selectOption(id)
    await label('仅影响指定任务及其后续依赖').check()
    await label('合并双语年报').check()
    await hit('确认登记')
    await text('目标变更')
    assert.equal(calls.at(-1).input.messageId,id)
    assert.equal(calls.at(-1).input.goal,undefined)
  }
  const conflict=await project()
  assert.deepEqual(conflict.goals.map(g=>g.status),['conflict','conflict'])
  assert.ok(conflict.tasks.every(t=>t.blockers.includes('目标待裁定')))
  await close()
  assert.ok(await button('发布计划',page).isEnabled())
  await task.first().click()
  await label('候选稿正文').waitFor()
  assert.equal(await button('验收通过').count(),0)
  assert.equal(await button('正式交付').count(),0)
  await close()
  await page.locator('.changes').click()
  await hit('裁定目标')
  await label('采用 小何').check()
  await label('合并双语年报').uncheck()
  await dialog.locator('.m-error').waitFor()
  assert.ok(await button('裁定并取消 1 项任务').isDisabled())
  await label('保留当前目标').check()
  await fit()
  await hit('确认裁定')
  await text('目标变更')
  await dialog.locator('summary').click()
  await text('第 2 版 · 组长 裁定「交付双语年报」')
  assert.equal((await project()).goal,'交付双语年报')
  assert.ok((await project()).goals.every(g=>g.decision.version===2))
  await close()

  await page.locator('.review').first().click()
  await hit('提示延期风险')
  await label('延期原因').fill('中英文数据冲突，双语版预计晚一天，可先预览中文稿')
  await hit('确认提示')
  await text('交期与复核')
  assert.ok((await project()).tasks[0].riskReportedAt)
  await close()
  await task.first().click()
  await hit('验收通过')
  await button('正式交付').waitFor()
  await close()
  await page.locator('.review').first().click()
  await hit('提出专业分歧')
  await label('分歧及待核对的依据').fill('两种语言的营业额不符，请核对源表')
  await label('独立复核人').selectOption(memberIds[1])
  await hit('确认提出')
  await text('待独立复核')
  const disputed=await project()
  const copy=disputed.disputes[0].taskId
  assert.notEqual(copy,initial.id)
  assert.equal(disputed.tasks[0].status,'accepted')
  assert.equal(disputed.tasks.find(t=>t.id===copy).text,initial.text)
  await hit('登记独立复核')
  await dialog.getByText(/尚未找到复核人的文字消息/).waitFor()
  await send(0,'不是本次复核人')
  const evidence=await send(1,'2026年源表与译稿不符，仍需核实')
  await page.waitForFunction(async id=>{
    await window.refresh()
    return [...document.querySelectorAll('option')].some(o=>o.value===id)
  },evidence,{polling:150})
  assert.equal(await label('复核原话').locator('option').count(),2)
  await label('复核原话').selectOption(evidence)
  await label('仍有分歧，交群主裁定').check()
  await fit()
  await hit('确认登记')
  await text('待群主裁定')
  await hit('裁定分歧')
  await label('裁定意见及依据').fill('按原始底表更正译稿，仍须中英双语')
  await label('全部分歧解决后安排修订').check()
  await hit('确认裁定')
  await text('已解决')
  await close()
  await page.waitForFunction(async id=>{
    await window.refresh()
    return window.project().tasks.some(t=>t.id===id && t.status==='submitted')
  },copy,{polling:150,timeout:15000})
  const final=await project()
  assert.equal(final.goal,'交付双语年报')
  assert.equal(final.disputes[0].review,'2026年源表与译稿不符，仍需核实')
  assert.equal(final.disputes[0].needsRevision,true)
  const latest=final.tasks.findIndex(t=>t.id===copy)
  assert.notEqual(final.tasks[latest].version,disputed.disputes[0].version)
  await task.nth(latest).click()
  await button('验收通过').waitFor()
  assert.equal(await button('正式交付').count(),0)
  await close()
  assert.ok(!calls.some(c=>c.action==='project.deliver'))
  const {data}=await owner.call('state',{})
  assert.deepEqual(readdirSync(data.settings.workspace),[])

  // Simulate a read-only projection to test the rendering distinction even when the
  // current host does not expose local project data to a non-owner.
  data.conversations.find(c=>c.id===conversationId).ownerId=memberIds[0]
  await page.evaluate(d=>window.showProjection(d),data)
  assert.equal(await page.locator('.goal .m-tag').innerText(),'进行中')
  assert.equal(await button('发布计划',page).count(),0)
  await page.locator('.changes').click()
  assert.equal(await button('编辑权限').count(),0)
  assert.equal(await button('登记变更').count(),0)
  await close()
  await task.nth(latest).click()
  assert.equal(await button('验收通过').count(),0)
})

test('临近交期自动提示，未授权建议不暂停，裁定期间新要求须重新核对', {timeout:90000}, async t=>{
  const {page,owner,send,conversationId,calls}=await setup(t)
  const dialog=page.locator('dialog[open]')
  const hit=(name,scope=dialog)=>scope.getByRole('button',{name,exact:true}).click()
  const field=name=>dialog.getByLabel(name)
  const project=()=>page.evaluate(()=>window.project())
  await hit('发布计划',page)
  await field('任务 1 的工作要求').fill('检查两种语言的金额')
  const soon=new Date(Date.now()+6*60_000)
  await field('任务 1 的交期').fill(new Date(+soon-soon.getTimezoneOffset()*60_000).toISOString().slice(0,16))
  await hit('发布计划')
  await dialog.waitFor({state:'hidden'})
  await page.waitForFunction(async()=>{
    await window.refresh()
    const task=window.project().tasks[0]
    return task?.status==='submitted' && !!task.riskReportedAt
  },null,{polling:200,timeout:15000})
  const task=(await project()).tasks[0]
  assert.ok(task.riskReportedAt<task.dueAt)
  assert.equal(calls.some(c=>c.action==='project.reportRisk'),false)
  await page.locator('button.task').getByText('已提示延期风险').waitFor()
  const suggestion=await send(0,'我建议增加数据附注')
  // Reproduce the chat pane's separate history window using an actual older page.
  const {data}=await owner.call('open',{conversationId})
  const original=data.messages.find(m=>m.id===suggestion)
  const {result}=await owner.call('history.page',{conversationId,beforeSeq:original.seq+1,limit:100})
  data.messages=data.messages.filter(m=>m.seq>original.seq)
  await page.evaluate(({data,earlier})=>window.showProjection(data,earlier),{data,earlier:[...result.messages,...data.messages]})
  await page.locator('.changes').click()
  await hit('登记变更')
  await field('要求来源').selectOption(suggestion)
  await dialog.getByText(/仅登记为建议/).waitFor()
  await hit('确认登记')
  await dialog.getByText('建议',{exact:true}).waitFor()
  assert.deepEqual((await project()).tasks[0].blockers,[])
  await hit('裁定目标')
  await field('保留当前目标').check()
  await owner.call('project.proposeGoal',{conversationId,requestId:randomUUID(),baseVersion:1,goal:'保留双语和完整附注'})
  await page.evaluate(()=>window.refresh())
  await dialog.getByRole('alert').waitFor()
  assert.ok(await page.locator('.bar .m-primary').isDisabled())
  assert.ok(await dialog.getByRole('button',{name:'确认裁定'}).isDisabled())
  await hit('返回列表')
  await hit('裁定目标')
  await field('采用 组长').check()
  await hit('确认裁定')
  await dialog.getByText('暂无待核对的要求。',{exact:true}).waitFor()
  const final=await project()
  assert.equal(final.goal,'保留双语和完整附注')
  assert.equal(final.goalVersion,2)
  assert.equal(final.tasks[0].status,'submitted')
  assert.deepEqual(calls.at(-1).input.keep,[task.id])
  assert.equal(calls.filter(c=>c.action==='project.decideGoal').length,1)
})

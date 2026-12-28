/** node --test ui/manager-replacement/manager-replacement.test.mjs · real ChatWindow and RoomInfo, local browser. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { portraitUrl } from '../avatars/illustrate.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

const entry = `
  import { createApp, h, shallowRef } from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import { key } from '/ui/desk.ts'
  import { Drafts } from '/ui/drafts.ts'
  import '/ui/style.css'
  const state = shallowRef()
  async function command(action,input={}) {
    const {data,result} = await window.dispatch(action,input)
    state.value = data
    return result
  }
  window.refresh = ()=>command('state')
  window.refresh().then(()=>{
    const app = createApp({render(){
      const chat = state.value.conversations.find(c=>c.id===state.value.activeId)
      return h(ChatWindow,{key:chat.id,chat,visible:true})
    }})
    window.notices = []
    // Keep refreshes explicit. Scroll-position autosaves must not recover a deliberately lost receipt.
    app.provide(key,{state,command,drafts:new Drafts(async()=>{}),detail:shallowRef(true),
      me:state.value.session.accountId,notify:text=>window.notices.push(text)})
    app.mount('#app')
  })
`
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

let script, style, browser
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,logLevel:'error',publicDir:false,
    plugins:[vue(),{name:'manager-test',resolveId(id){if(id==='spec')return id},load(id){if(id==='spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'spec',output:{inlineDynamicImports:true}}}
  })
  script = output.find(o=>o.type==='chunk').code
  style = output.find(o=>o.fileName.endsWith('.css')).source
  browser = await launch()
})
after(async()=>browser?.close())

async function panel(t,dispatch) {
  const errors = [], calls = []
  const page = await browser.newPage({viewport:{width:320,height:560},locale:'zh-CN'})
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(10_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',(action,input)=>{
    if (!['state','draft','read'].includes(action)) calls.push({action,input})
    return dispatch(action,input)
  })
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const title = '重建本群 AI 管理员'
  const dialog = page.getByRole('dialog',{name:title})
  const button = name=>page.getByRole('button',{name,exact:true})
  const refresh = ()=>page.evaluate(()=>window.refresh())
  return {page,calls,dialog,button,refresh,trigger:button(title),check:dialog.getByRole('checkbox'),save:button('确认重建')}
}

test('T64 · 权限收回、群信息变化或取消时撤销确认，未核实结果不报成功', {timeout:90_000},async t=>{
  const owner = {accountId:'owner',username:'组长'}
  const manager = {id:'manager',name:'AI 管理员',role:'管理员',ownerId:'owner',manager:true,shared:false}
  const chat = {id:'room',kind:'project',title:'年报'+'Summary'.repeat(15),revision:3,ownerId:'owner',
    memberIds:['owner'],members:[owner],agentIds:[manager.id],managerId:manager.id}
  const control = {canRun:true,holderId:'device',paused:false}
  const project = {conversationId:chat.id,control,status:'active',tasks:[{status:'running'}]}
  const data = {session:{...owner,deviceId:'device'},online:true,activeId:chat.id,agents:[manager],conversations:[chat],
    projects:[project],friends:[],collaborations:[],messages:[{id:'imitation',conversationId:chat.id,seq:1,
      agentId:'ordinary-agent',senderName:manager.name,role:manager.role,text:'普通智能体的消息',createdAt:Date.now()}]}
  const pending = Promise.withResolvers()
  const {page,calls,dialog,trigger,button,check,save,refresh} = await panel(t,async action=>{
    if (action==='control.rebuildManager') await pending.promise
    return {data}
  })
  await page.locator('.post .face .lucide-bot').waitFor()
  await button('小群').click()
  await trigger.click()
  assert.ok(await save.isDisabled())
  assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer')].every(e=>e.scrollWidth<=e.clientWidth)))
  await check.check()
  await refresh()
  assert.ok(await save.isEnabled())
  await button('取消').click()
  await trigger.click()
  assert.ok(!await check.isChecked())
  for (const [object,key,value] of [[chat,'revision',4],[chat,'managerGeneration',2],[chat,'title','修订年报'],
    [control,'holderId',undefined]]) {
    await check.check()
    object[key] = value
    await refresh()
    assert.ok(!await check.isChecked() && await save.isDisabled())
  }
  await dialog.getByText(/同时取得整个项目的调度权/).waitFor()
  await check.check()
  control.canRun = false
  await refresh()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await trigger.count(),0)
  control.canRun = true
  for (const [object,key,value] of [[data,'online',false],[data.session,'locked',true],[data.session,'accountId','other'],
    [chat,'kind','group'],[chat,'ownerId','other'],[chat,'asAgentId','bot'],[owner,'asAgentId','bot'],
    [chat,'memberIds',[]],[chat,'managerGeneration',0],[chat,'agentIds',[]],[manager,'shared',true],
    [manager,'manager',false],[manager,'ownerId','other'],[project,'status','closed'],[project,'status','paused'],
    [control,'holderId','remote'],[control,'paused',true],[control,'pending',true],[control,'transfer',true]]) {
    const before = object[key]
    object[key] = value
    await refresh()
    assert.equal(await trigger.count(),0,key)
    object[key] = before
  }
  assert.deepEqual(calls,[])
  await refresh()
  await trigger.click()
  assert.ok(!await check.isChecked())
  await check.check()
  await save.click()
  assert.ok(await button('正在重建…').isDisabled() && await button('取消').isDisabled())
  await page.keyboard.press('Escape')
  assert.ok(await dialog.isVisible())
  pending.resolve()
  await dialog.getByRole('alert').filter({hasText:'尚未核实重建结果'}).waitFor()
  assert.ok(await save.isDisabled())
  assert.deepEqual(await page.evaluate(()=>window.notices),[])
  assert.equal(calls.length,1)
})

test('T64 · 真实群主在小群和项目群分别重建，丢失回执重试仅生效一次', {timeout:120_000},async t=>{
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(temp.path,'objects')}})
  const owner = new Session(installation(join(temp.path,'owner'),'embedded'),cloud)
  temp.defer(async()=>{await owner.close();db.close()})
  const call = async(action,input={})=>(await owner.call(action,{requestId:randomUUID(),...input})).data
  await call('register',{username:'群主',password:randomUUID()})
  const worker = (await call('agent.create',{name:'小程',role:'校对'})).agents[0].id
  const parentId = (await call('create',{kind:'project',title:'年报',agentIds:[worker]})).activeId
  const initial = await call('create',{kind:'task',title:'数字核对',parentId,agentIds:[worker]})
  const room = (data,id)=>data.conversations.find(c=>c.id===id)
  const child = room(initial,initial.activeId)
  const parent = room(initial,parentId)
  let lose = true
  const {page,calls,trigger,dialog,button,check,save,refresh} = await panel(t,async(action,input)=>{
    const reply = await owner.call(action,input)
    if (action==='control.rebuildManager' && lose) {
      lose = false
      throw new Error('测试回执丢失')
    }
    return reply
  })
  async function verify(before) {
    await dialog.waitFor({state:'hidden'})
    const data = await call('state')
    const next = room(data,before.id)
    assert.deepEqual(calls.at(-1),{action:'control.rebuildManager',input:{
      conversationId:before.id,requestId:calls.at(-1).input.requestId,revision:before.revision,
      expectedManagerId:before.managerId,expectedManagerGeneration:before.managerGeneration,confirmed:true,
    }})
    assert.ok(calls.at(-1).input.requestId)
    assert.notEqual(next.managerId,before.managerId)
    assert.equal(next.managerRoleId,before.managerRoleId)
    assert.equal(next.managerGeneration,before.managerGeneration+1)
    assert.deepEqual(next.agentIds,[worker,next.managerId])
    assert.deepEqual(next.members,before.members)
    assert.ok(data.agents.some(a=>a.id===next.managerId && a.manager && !a.shared))
    assert.equal(data.projects.find(p=>p.conversationId===before.id).control.holderId,data.session.deviceId)
    return data
  }
  await button('小群').click()
  await trigger.click()
  await dialog.getByText('任务小群「数字核对」').waitFor()
  await dialog.getByText(/保留在途工作、历史派工和聊天记录/).waitFor()
  await dialog.getByText(/同时取得整个项目的调度权/).waitFor()
  await check.check()
  await save.click()
  assert.match(await dialog.getByRole('alert').textContent(),/测试回执丢失/)
  assert.ok(!await check.isChecked() && await save.isDisabled())
  await check.check()
  await save.click()
  const afterChild = await verify(child)
  assert.deepEqual(calls[0],calls[1])
  assert.equal(room(afterChild,parent.id).managerId,parent.managerId)
  const newChild = room(afterChild,child.id)
  await trigger.click()
  await dialog.getByText(/第 2 任/).waitFor()
  assert.equal(await dialog.getByText(/同时取得整个项目的调度权/).count(),0)
  await check.check()
  await call('open',{conversationId:parent.id})
  await refresh()
  await dialog.waitFor({state:'hidden'})
  const tasks = data=>data.projects.find(p=>p.conversationId===parent.id).tasks
  const assignment = data=>data.messages.find(m=>m.agentId===parent.managerId && m.text.includes('整理摘要'))
  let plan = await call('project.plan',{conversationId:parent.id,steps:[
    {id:'draft',title:'整理摘要',assigneeId:worker},
    {id:'check',title:'校对摘要',assigneeId:worker,dependsOn:['draft']},
  ]})
  const deadline = Date.now()+15_000
  while ((!assignment(plan) || tasks(plan)[0].status!=='submitted') && Date.now()<deadline) {
    await delay(60)
    plan = await call('state')
  }
  assert.ok(assignment(plan))
  const paused = await call('project.pause',{conversationId:parent.id,taskId:'check',waits:['material','approval']})
  assert.deepEqual(tasks(paused).map(row=>row.status),['submitted','paused'])
  await refresh()
  await page.setViewportSize({width:1280,height:800})
  const post = page.locator('article.post').filter({hasText:'工作计划'}).first()
  const checkPortrait = async () => {
    const picture = post.locator('.face img')
    await picture.waitFor()
    assert.equal(await picture.getAttribute('src'), portraitUrl('manager-01'))
    await picture.evaluate(img => img.decode())
  }
  await checkPortrait()
  await trigger.click()
  await dialog.getByText('项目群「年报」').waitFor()
  assert.ok(!await check.isChecked() && await save.isDisabled())
  await check.check()
  await save.click()
  const afterParent = await verify(parent)
  assert.equal(room(afterParent,child.id).managerId,newChild.managerId)
  assert.deepEqual(tasks(afterParent),tasks(paused))
  assert.deepEqual(assignment(afterParent),assignment(plan))
  assert.equal(assignment(afterParent).manager,true)
  await checkPortrait()
  assert.equal(await post.locator('.by .m-tag').textContent(),'管理员')
  assert.equal(calls.length,3)
  assert.notEqual(calls[1].input.requestId,calls[2].input.requestId)
  assert.deepEqual(await page.evaluate(()=>window.notices),['本群 AI 管理员已重建','本群 AI 管理员已重建'])
})

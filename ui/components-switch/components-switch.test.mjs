/** node --test ui/components-switch/components-switch.test.mjs · browser, actual Tasks panel, isolated local Session. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry = `
  import { createApp, h, shallowRef } from 'vue'
  import Tasks from '/ui/components/Tasks.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const state = shallowRef()
  async function command(action,input={}) {
    const {data,result} = await window.dispatch(action,input)
    state.value = data
    return result
  }
  window.refresh = () => command('state')
  window.refresh().then(()=>{
    const app = createApp({render:()=>h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),
      project:state.value.projects.find(p=>p.conversationId===state.value.activeId)
    })})
    window.notices = []
    app.provide(key,{state,command,me:state.value.session.accountId,notify:text=>window.notices.push(text)})
    app.mount('#app')
  })
`
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (e) { failures.push(e) }
  }
  throw new AggregateError(failures,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}
let script, style
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,logLevel:'error',publicDir:false,
    plugins:[vue(),{name:'components-test',resolveId(id){if(id==='spec')return id},load(id){if(id==='spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'spec',output:{inlineDynamicImports:true}}}
  })
  script = output.find(o=>o.type==='chunk').code
  style = output.find(o=>o.fileName.endsWith('.css')).source
})
async function panel(t,dispatch) {
  const browser = await launch()
  const errors = [], calls = []
  t.after(async()=>{await browser.close();assert.deepEqual(errors,[])})
  const page = await browser.newPage({viewport:{width:320,height:620},locale:'zh-CN'})
  page.setDefaultTimeout(9_000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',(action,input)=>{
    if (action!=='state') calls.push({action,input})
    return dispatch(action,input)
  })
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const dialog = page.getByRole('dialog',{name:'记忆与调度组件'})
  const button = name=>page.getByRole('button',{name,exact:true})
  const check = dialog.getByRole('checkbox')
  const save = button('确认更换')
  const refresh = ()=>page.evaluate(()=>window.refresh())
  return {page,calls,dialog,button,check,save,refresh}
}

const scan = {implementation:'scan',memory:'hybrid',generation:0}
const priority = {implementation:'priority',memory:'recent',generation:1}

test('P24 · 界面投影回归，权限与版本变化撤销确认，失败不提示成功', {timeout:90_000},async t=>{
  const chat = {id:'group',kind:'project',title:'年报'+'Summary'.repeat(12),ownerId:'owner'}
  const control = {canRun:true,paused:false,holderId:'device'}
  const project = {conversationId:chat.id,status:'active',control,components:scan,tasks:[],events:[]}
  const data = {session:{accountId:'owner',deviceId:'device'},online:true,activeId:chat.id,conversations:[chat],projects:[project]}
  const pending = Promise.withResolvers()
  let fail = true
  const {page,calls,dialog,button,check,save,refresh} = await panel(t,async action=>{
    if (action!=='state' && fail) {
      await pending.promise
      fail = false
      throw new Error('模拟试启动失败')
    }
    return {data}
  })
  await button('本群组件').click()
  assert.ok(await save.isDisabled())
  assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer')].every(e=>e.scrollWidth<=e.clientWidth)))
  await check.check()
  await refresh()
  assert.ok(await save.isEnabled())
  await button('取消').click()
  await button('本群组件').click()
  assert.equal(await check.isChecked(),false)
  for (const [obj,key,value] of [[data,'online',false],[control,'canRun',false],[control,'holderId','remote'],
    [control,'paused',true],[project,'components',{...scan,memory:'recent'}],
    [project,'tasks',[{id:'pending',assigneeId:'owner',status:'running',title:'在途任务'}]]]) {
    await check.check()
    const before = obj[key]
    obj[key] = value
    await refresh()
    await dialog.getByRole('alert').waitFor()
    assert.ok(await save.isDisabled())
    obj[key] = before
    await refresh()
    assert.equal(await check.isChecked(),false)
  }
  await check.check()
  project.components = {...scan,generation:2}
  await refresh()
  assert.ok(await save.isDisabled())
  assert.deepEqual(calls,[])
  await check.check()
  await save.click()
  assert.ok(await button('正在更换…').isDisabled())
  assert.ok(await button('取消').isDisabled())
  pending.resolve()
  await dialog.getByRole('alert').filter({hasText:'模拟试启动失败'}).waitFor()
  assert.ok(await save.isDisabled())
  assert.deepEqual(calls,[{action:'components.replace',input:{conversationId:chat.id,implementation:'priority',generation:2,confirmed:true}}])
  // A successful response without the corresponding projection cannot confirm a switch.
  await check.check()
  await save.click()
  await dialog.getByRole('alert').filter({hasText:'尚未核实更换结果'}).waitFor()
  assert.deepEqual(await page.evaluate(()=>window.notices),[])
  chat.asAgentId = 'agent'
  await refresh()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await button('本群组件').count(),0)
  delete chat.asAgentId
  chat.ownerId = 'other'
  await refresh()
  assert.equal(await button('本群组件').count(),0)
})

test('P24 · 小群切换、宿主重启、切回及大群隔离', {timeout:120_000},async t=>{
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(temp.path,'objects')}})
  const start = ()=>new Session(installation(join(temp.path,'owner'),'embedded'),cloud)
  let session = start()
  temp.defer(async()=>{await session.close();db.close()})
  const call = async (action,input={})=>(await session.call(action,{requestId:randomUUID(),...input})).data
  const owner = {username:'群主',password:randomUUID()}
  await call('register',owner)
  const assigneeId = (await call('agent.create',{name:'小周',role:'核对'})).agents[0].id
  const parentId = (await call('create',{kind:'project',title:'年报',agentIds:[assigneeId]})).activeId
  const conversationId = (await call('create',{kind:'task',title:'资料核对',parentId,agentIds:[assigneeId]})).activeId
  const project = async (id=conversationId)=>(await call('state')).projects.find(p=>p.conversationId===id)
  assert.deepEqual((await project()).components,scan)
  const {page,calls,dialog,button,save,refresh} = await panel(t,(action,input)=>session.call(action,input))
  async function switchTo(implementation,generation,label) {
    await button('本群组件').click()
    await dialog.getByText(/仅在此设备的任务小群「资料核对」生效。原有任务和授权保留/).waitFor()
    assert.ok(await save.isDisabled())
    await dialog.getByRole('checkbox',{name:label}).check()
    await save.click()
    await dialog.waitFor({state:'hidden'})
    assert.deepEqual(calls.at(-1),{action:'components.replace',input:{conversationId,implementation,generation,confirmed:true}})
    assert.deepEqual((await project(parentId)).components,scan)
  }
  await switchTo('priority',0,/近期修订与交期优先/)
  assert.deepEqual((await project()).components,priority)
  await button('整个项目的调度').click()
  const control = page.getByRole('dialog',{name:'项目调度'})
  await control.getByText('本机调度',{exact:true}).first().waitFor()
  await control.getByRole('button',{name:'关闭'}).click()
  await call('project.plan',{conversationId,steps:[{id:'source',title:'汇总资料',assigneeId},
    {id:'review',title:'复核摘要',assigneeId,dependsOn:['source']}]})
  const until = Date.now()+12_000
  while ((await project()).tasks[0].status!=='submitted' && Date.now()<until) await delay(60)
  assert.equal((await project()).tasks[0].status,'submitted')
  const target = {conversationId,taskId:'review'}
  await call('project.pause',{...target,waits:['material','approval']})
  const {pauseId} = (await project()).tasks[1]
  await call('project.satisfy',{...target,pauseId,kind:'approval',revision:1})
  const paused = (await project()).tasks[1]
  assert.equal(paused.status,'paused')
  assert.equal(paused.waits.filter(row=>row.satisfied).length,1)
  await session.close()
  session = start()
  await call('login',owner)
  await call('open',{conversationId})
  assert.deepEqual((await project()).components,priority)
  await refresh()
  await page.setViewportSize({width:1280,height:800})
  await switchTo('scan',1,/默认方案/)
  assert.deepEqual((await project()).components,{...scan,generation:2})
  assert.deepEqual((await project()).tasks[1],paused)
  await page.locator('button.task').filter({hasText:'复核摘要'}).click()
  await page.getByText('还需确认 2 项',{exact:true}).waitFor()
  assert.equal(calls.length,2)
})

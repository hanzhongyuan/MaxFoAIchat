/** node --test ui/directory-grant/directory-grant.test.mjs · real task panel with isolated local data. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

const root = resolve(import.meta.dirname,'../..')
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
  window.notices = []
  window.refresh().then(()=>{
    const app = createApp({render:()=>h(Tasks,{
      key:state.value.activeId,
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),
      project:state.value.projects.find(p=>p.conversationId===state.value.activeId)
    })})
    app.provide(key,{state,command,me:state.value.session.accountId,notify:text=>window.notices.push(text)})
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
let browser,script,styles
before(async()=>{
  const {output} = await build({
    root,configFile:false,logLevel:'error',publicDir:false,
    plugins:[vue(),{name:'directory-grant-test',resolveId(id){if(id==='spec')return id},load(id){if(id==='spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'spec',output:{inlineDynamicImports:true}}}
  })
  script = output.find(o=>o.type==='chunk').code
  styles = output.find(o=>o.fileName.endsWith('.css')).source
  browser = await launch()
})
after(()=>browser?.close())

async function panel(t,dispatch,chooseFolder) {
  const errors = [], calls = []
  const page = await browser.newPage({viewport:{width:320,height:620},locale:'zh-CN'})
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(10_000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  if (chooseFolder) {
    await page.exposeFunction('chooseFolder',chooseFolder)
    await page.evaluate(()=>{window.maxfoDesktop={chooseFolder:window.chooseFolder}})
  }
  await page.exposeFunction('dispatch',(action,input)=>{
    if (action!=='state') calls.push({action,input})
    return dispatch(action,input)
  })
  await page.addStyleTag({content:styles})
  await page.addScriptTag({type:'module',content:script})
  const dialog = page.locator('dialog[open]').last()
  const button = name=>page.getByRole('button',{name,exact:true}).last()
  const hit = name=>button(name).click()
  const refresh = ()=>page.evaluate(()=>window.refresh())
  const fits = async()=>assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer')]
    .every(el=>el.scrollWidth<=el.clientWidth)))
  return {page,calls,dialog,button,hit,refresh,fits}
}

test('目录授权 · 群主核对范围，变更或越界时撤下确认，失败不显示成功', {timeout:100_000},async t=>{
  const workspace = 'D:\\正式成果\\'+'Workspace'.repeat(10)
  const chat = {id:'room',kind:'project',ownerId:'owner',title:'项目'+'Summary'.repeat(10),agentIds:[],revision:1}
  const control = {holderId:'desktop',canRun:true,canCaptureWorkspace:true,paused:false}
  const project = {conversationId:chat.id,status:'active',control,tasks:[],events:[],components:{implementation:'scan',memory:'hybrid',generation:0}}
  const session = {accountId:'owner',deviceId:'desktop',locked:false}
  const data = {session,settings:{workspace},activeId:chat.id,online:true,conversations:[chat],projects:[project],agents:[],friends:[]}
  let picked = workspace+'-其他\\月报'
  const hold = Promise.withResolvers()
  let first = true
  const {page,calls,dialog,button,hit,refresh,fits} = await panel(t,async action=>{
    if (action!=='state' && first) {
      first = false
      await hold.promise
      throw new Error('模拟工作区已更换')
    }
    return {data}
  },()=>picked)
  const check = dialog.getByRole('checkbox')
  const save = button('确认授权')
  const path = dialog.getByLabel('工作区子目录')
  const type = dialog.getByRole('combobox',{name:'文件类型'})
  await hit('本群交付')
  assert.ok(await save.isDisabled())
  await fits()
  await check.check()
  await refresh()
  assert.ok(await save.isEnabled())
  await type.selectOption('txt')
  assert.equal(await check.isChecked(),false)
  await check.check()
  await hit('选择目录')
  await dialog.getByRole('alert').filter({hasText:/请选择本机/}).waitFor()
  assert.ok(await save.isDisabled())
  picked = workspace+'\\财务\\月报'
  await hit('选择目录')
  await dialog.getByText(picked,{exact:true}).waitFor()
  assert.equal(await path.inputValue(),'财务/月报')
  await check.check()
  for (const invalid of ['../越界','D:\\另一个目录','\\\\server\\外部','财务\\..\\旧稿','旧稿.lnk','a//b']) {
    await path.fill(invalid)
    assert.ok(await check.isDisabled() && await save.isDisabled())
  }
  await path.fill('财务/月报')
  await check.check()
  await hit('取消')
  await hit('本群交付')
  assert.equal(await check.isChecked(),false)
  assert.equal(await path.inputValue(),'')
  await check.check()
  data.settings.workspace = 'D:\\新的工作区'
  await refresh()
  await dialog.waitFor({state:'hidden'})
  data.settings.workspace = workspace
  await refresh()
  for (const [obj,key,value] of [[chat,'ownerId','member'],[chat,'asAgentId','agent'],[chat,'kind','group'],
    [session,'locked',true],[session,'accountId','member'],[data,'online',false],[control,'holderId','remote'],
    [control,'canRun',false],[control,'canCaptureWorkspace',false],[control,'transfer',true],
    [control,'pending',true],[project,'status','paused'],[project,'status','closed']]) {
    await hit('本群交付')
    await check.check()
    const previous = obj[key]
    obj[key] = value
    await refresh()
    await dialog.waitFor({state:'hidden'})
    assert.equal(await button('本群交付').count(),0)
    obj[key] = previous
    await refresh()
  }
  assert.deepEqual(calls,[])
  await hit('本群交付')
  await path.fill('财务\\月报')
  await type.selectOption('txt')
  await check.check()
  await save.click()
  assert.ok(await save.isDisabled() && await button('取消').isDisabled())
  hold.resolve()
  await dialog.getByRole('alert').filter({hasText:/工作区已更换/}).waitFor()
  assert.ok(await save.isDisabled())
  await check.check()
  await save.click()
  await dialog.getByRole('alert').filter({hasText:/尚未核实授权结果/}).waitFor()
  assert.equal(calls.length,2)
  assert.deepEqual(calls[1],calls[0])
  const requestId = calls[0].input.requestId
  assert.ok(requestId)
  assert.deepEqual(calls[0],{action:'project.preauthorize',input:{
    conversationId:chat.id,requestId,workspace,directory:'财务/月报',type:'txt',operation:'create',confirmed:true
  }})
  assert.deepEqual(await page.evaluate(()=>window.notices),[])
})

test('验收 · 无效授权不提交，冲突、缺失回执和待核对结果不提示交付成功', {timeout:60_000},async t=>{
  const chat = {id:'room',kind:'project',ownerId:'owner',title:'项目',agentIds:[],memberIds:['owner']}
  const control = {holderId:'desktop',canRun:true,canCaptureWorkspace:true,paused:false}
  const grant = {id:'grant',directory:'.',operation:'create',type:'md',available:false}
  const tasks = ['目录不可用','同名冲突','原操作待查','缺失回执'].map((title,i)=>({
    id:'task'+i,title,version:'v1',status:'submitted',dependsOn:[],assigneeId:'owner',text:'候选正文'
  }))
  const project = {conversationId:chat.id,status:'active',control,tasks,events:[],deliveryGrant:grant}
  const data = {session:{accountId:'owner',deviceId:'desktop',locked:false},settings:{workspace:'D:\\月报'},
    activeId:chat.id,online:true,conversations:[chat],projects:[project],agents:[],friends:[]}
  const {page,calls,dialog,button,hit,refresh} = await panel(t,async(action,{taskId})=>{
    if (action==='state') return {data}
    assert.equal(action,'project.accept')
    const task = tasks.find(item=>item.id===taskId)
    task.status = 'accepted'
    if (task===tasks[1]) task.reason = '自动交付未完成，请核对后手动交付'
    if (task===tasks[2]) task.reason = '原交付待核对'
    if (task===tasks[3]) Object.assign(task,{status:'delivered',path:'缺失回执.md'})
    return {data,result:{taskId,version:task.version}}
  })
  const select = index=>page.locator('button.task').filter({hasText:tasks[index].title}).click()
  const last = ()=>page.evaluate(()=>window.notices.at(-1))
  await hit('本群交付')
  await dialog.getByRole('alert').filter({hasText:/已暂停自动交付/}).waitFor()
  assert.ok(await button('撤销授权').isEnabled())
  await hit('取消')
  await select(0)
  await dialog.getByText(/本次仅验收/).waitFor()
  assert.equal(await button('验收并交付').count(),0)
  await hit('验收通过')
  await button('正式交付').waitFor()
  assert.equal(calls[0].input.deliveryGrantId,undefined)
  await hit('关闭')
  grant.available = true
  await refresh()
  await select(1)
  await button('验收并交付').waitFor()
  tasks[1].blockers = ['专业分歧待复核']
  await refresh()
  assert.equal(await button('验收并交付').count(),0)
  tasks[1].blockers = []
  await refresh()
  await hit('验收并交付')
  await button('正式交付').waitFor()
  assert.match(await last(),/手动交付/)
  await hit('关闭')
  await select(2)
  await hit('验收并交付')
  await button('核对原交付').waitFor()
  assert.equal(await button('正式交付').count(),0)
  assert.match(await last(),/待核对/)
  await hit('关闭')
  await select(3)
  await hit('验收并交付')
  await dialog.getByText('已交付',{exact:true}).waitFor()
  assert.match(await last(),/尚未核实自动交付结果/)
  assert.equal(calls.length,4)
  assert.ok(calls.slice(1).every(c=>c.action==='project.accept' && c.input.deliveryGrantId===grant.id))
})

async function setup(t) {
  const { Session } = await import('../../src/host/session.ts')
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  dir.defer(()=>db.close())
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const session = new Session(installation(join(dir.path,'desktop'),'embedded'),cloud)
  dir.defer(()=>session.close())
  const invoke = async(action,input={})=>(await session.call(action,{requestId:randomUUID(),...input})).data
  const {settings:{workspace}} = await invoke('register',{username:'项目负责人',password:randomUUID()})
  assert.ok(realpathSync.native(workspace).startsWith(dir.path+sep))
  const assigneeId = (await invoke('agent.create',{name:'小舟',role:'核对月报'})).agents[0].id
  const agentIds = [assigneeId]
  const parentId = (await invoke('create',{kind:'project',title:'年度汇总',agentIds})).activeId
  const conversationId = (await invoke('create',{kind:'task',title:'审核月报',parentId,agentIds})).activeId
  const project = async(id=conversationId)=>(await invoke('state')).projects.find(p=>p.conversationId===id)
  const steps = ['一月','二月'].map((month,i)=>({id:'month'+i,title:month+'汇总',assigneeId}))
  await invoke('project.plan',{conversationId,steps})
  const deadline = performance.now()+20_000
  while (!(await project()).tasks.every(task=>task.status==='submitted')) {
    assert.ok(performance.now()<deadline,'未取得全部候选稿')
    await delay(80)
  }
  const ui = await panel(t,(action,input)=>session.call(action,input))
  const select = index=>ui.page.locator('button.task').filter({hasText:steps[index].title}).click()
  return {...ui,invoke,workspace,parentId,conversationId,project,select}
}

test('交付 · 默认只验收，手动确认新文件名后才写入', {timeout:120_000},async t=>{
  const {calls,dialog,button,hit,workspace,project,select} = await setup(t)
  await select(0)
  await hit('验收通过')
  await button('正式交付').waitFor()
  assert.deepEqual(readdirSync(workspace),[])
  await hit('正式交付')
  assert.equal(await dialog.getByRole('checkbox',{name:/备份/}).isChecked(),false)
  await dialog.getByLabel('新文件名').fill('一月.md')
  assert.deepEqual(readdirSync(workspace),[])
  await hit('确认写入')
  await dialog.getByText('已交付',{exact:true}).waitFor()
  assert.equal(readFileSync(join(workspace,'一月.md'),'utf8'),(await project()).tasks[0].text)
  assert.deepEqual(calls.map(c=>c.action),['project.accept','project.deliver'])
  assert.equal(calls[1].input.backup,false)
})

test('目录授权 · 仅本小群验收后新建指定类型，撤销保留原件并恢复逐次确认', {timeout:120_000},async t=>{
  const {page,calls,dialog,button,hit,workspace,parentId,conversationId,project,select,fits} = await setup(t)
  const target = join(workspace,'月报')
  mkdirSync(target)
  await hit('本群交付')
  await dialog.getByText('审核月报',{exact:true}).waitFor()
  await dialog.getByLabel('工作区子目录').fill('月报')
  await dialog.getByRole('combobox',{name:'文件类型'}).selectOption('txt')
  await dialog.getByText(target,{exact:true}).waitFor()
  await dialog.getByText(/不覆盖、不外发、不备份/).waitFor()
  await dialog.getByRole('checkbox').check()
  await hit('确认授权')
  await dialog.waitFor({state:'hidden'})
  const grant = (await project()).deliveryGrant
  assert.ok(grant?.id)
  assert.equal(grant.directory,'月报')
  assert.equal(grant.type,'txt')
  assert.equal(grant.operation,'create')
  assert.equal(grant.available,true)
  assert.equal((await project(parentId)).deliveryGrant,undefined)
  assert.deepEqual(readdirSync(target),[])
  await page.getByText('自动新建 .txt',{exact:true}).waitFor()
  await hit('本群交付')
  await dialog.getByText(target,{exact:true}).waitFor()
  await fits()
  await hit('取消')
  await select(0)
  await dialog.getByText(/验收后自动新建 .txt/).filter({hasText:target}).waitFor()
  assert.deepEqual(readdirSync(target),[])
  await hit('验收并交付')
  await dialog.getByText('已交付',{exact:true}).waitFor()
  const task = (await project()).tasks[0]
  assert.equal(task.status,'delivered')
  assert.match(task.path,/^月报\/[^/]+\.txt$/)
  assert.deepEqual(readdirSync(workspace),['月报'])
  assert.deepEqual(readdirSync(target),[task.path.slice(3)])
  assert.equal(readFileSync(join(workspace,task.path),'utf8'),task.text)
  assert.equal(calls[1].action,'project.accept')
  assert.deepEqual(calls[1].input,{conversationId,taskId:task.id,version:task.version,deliveryGrantId:grant.id,
    requestId:calls[1].input.requestId})
  assert.equal((await page.evaluate(()=>window.notices)).at(-1),'已验收并写入本机正式目录')
  await hit('关闭')
  await page.setViewportSize({width:1280,height:800})
  await hit('本群交付')
  await hit('撤销授权')
  await dialog.waitFor({state:'hidden'})
  assert.equal((await project()).deliveryGrant,undefined)
  assert.deepEqual(calls[2].input,{conversationId,deliveryGrantId:grant.id,requestId:calls[2].input.requestId})
  await select(1)
  assert.equal(await button('验收并交付').count(),0)
  await hit('验收通过')
  await button('正式交付').waitFor()
  assert.equal(calls[3].input.deliveryGrantId,undefined)
  assert.deepEqual(calls.map(c=>c.action),['project.preauthorize','project.accept','project.revokeDelivery','project.accept'])
  assert.deepEqual(readdirSync(workspace),['月报'])
  assert.deepEqual(readdirSync(target),[task.path.slice(3)])
  assert.equal(readFileSync(join(workspace,task.path),'utf8'),task.text)
})

test('目录授权 · 打开待验收稿后同名目录被替换，保留验收并允许撤销失效授权', {timeout:120_000},async t=>{
  const {page,dialog,calls,button,hit,workspace,project,select} = await setup(t)
  const target = join(workspace,'月报')
  const original = join(workspace,'原月报')
  mkdirSync(target)
  writeFileSync(join(target,'原稿.md'),'原稿')
  await hit('本群交付')
  await dialog.getByLabel('工作区子目录').fill('月报')
  await dialog.getByRole('checkbox').check()
  await hit('确认授权')
  await dialog.waitFor({state:'hidden'})
  const grant = (await project()).deliveryGrant
  assert.equal(grant.type,'md')
  await select(0)
  await button('验收并交付').waitFor()
  // Preserve the previously reviewed projection until the host handles acceptance.
  assert.equal(realpathSync.native(target),target)
  renameSync(target,original)
  mkdirSync(target)
  await hit('验收并交付')
  await dialog.getByText('自动交付未完成，请核对后手动交付',{exact:true}).waitFor()
  await button('正式交付').waitFor()
  const after = await project()
  assert.equal(after.tasks[0].status,'accepted')
  assert.equal(after.deliveryGrant.available,false)
  assert.equal(calls[1].input.deliveryGrantId,grant.id)
  await hit('关闭')
  await page.getByText('授权待核对',{exact:true}).waitFor()
  await select(1)
  await dialog.getByText(/本次仅验收/).waitFor()
  await hit('验收通过')
  await button('正式交付').waitFor()
  assert.equal(calls[2].input.deliveryGrantId,undefined)
  await hit('关闭')
  await hit('本群交付')
  await dialog.getByRole('alert').filter({hasText:/原授权目录不可用/}).waitFor()
  await hit('撤销授权')
  await dialog.waitFor({state:'hidden'})
  assert.equal((await project()).deliveryGrant,undefined)
  assert.deepEqual(readdirSync(target),[])
  assert.deepEqual(readdirSync(original),['原稿.md'])
  assert.equal(readFileSync(join(original,'原稿.md'),'utf8'),'原稿')
  assert.deepEqual(readdirSync(workspace).sort(),['原月报','月报'].sort())
})

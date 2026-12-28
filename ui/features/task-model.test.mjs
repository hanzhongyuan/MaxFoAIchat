/** node --test ui/features/task-model.test.mjs · projected UI edge cases and two isolated devices. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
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
  const command = async (action,input) => { state.value = await window.dispatchTask(action,input) }
  window.refresh = () => command('state')
  window.refresh().then(() => {
    const app = createApp({render:() => h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),
      project:state.value.projects.find(p=>p.conversationId===state.value.activeId),
    })})
    app.provide(key,{state,command,me:state.value.session.accountId,notify:()=>{},
      settings:section=>{window.section=section}})
    app.mount('#app')
  })
`

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

let bundle
async function panel(t,dispatch) {
  bundle ??= build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'test-task-model',resolveId(id){if(id==='model-spec') return id},
      load(id){if(id==='model-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'model-spec',output:{inlineDynamicImports:true}}},
  })
  const {output} = await bundle
  const browser = await launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:360,height:680}})
  page.setDefaultTimeout(8_000)
  const calls = [], errors = []
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>{
    if (route.request().url()==='http://localhost/') return route.fulfill({
      contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>',
    })
    errors.push('unexpected browser request')
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatchTask',(action,input)=>{
    if (action!=='state') calls.push({action,input})
    return dispatch(action,input)
  })
  await page.addStyleTag({content:output.find(v=>v.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(v=>v.type==='chunk').code})
  const dialog = page.locator('dialog[open]').last()
  const button = name => dialog.getByRole('button',{name,exact:true})
  const hit = name => button(name).click()
  return {page,calls,errors,dialog,button,hit}
}

test('接管后原模型待核实 · 仅允许本人明确选择并绑定，配置变化须再次核对', {timeout:90_000}, async t => {
  const chat = {id:'room',ownerId:'owner',kind:'project',agentIds:['writer']}
  const task = {id:'draft',title:'汇总月报',assigneeId:'writer',dependsOn:[],status:'paused',pauseId:'pause',
    modelSelectionRequired:true,modelOverride:{model:'obsolete-model',effort:'high'}}
  const project = {conversationId:chat.id,status:'active',tasks:[task],events:[],control:{canRun:true}}
  const model = {provider:'demo',model:'device-default',effort:'high',roles:['chat'],
    endpoint:'http://127.0.0.1:11434/v1',overrides:{chat:{model:'chat-default',effort:'medium'}}}
  const data = {online:true,session:{accountId:'owner',deviceId:'new'},conversations:[chat],activeId:chat.id,
    agents:[{id:'writer',name:'小程',ownerId:'owner'}],projects:[project],settings:{model}}
  const {page,calls,errors,dialog,button,hit} = await panel(t,(action,input)=>{
    if (action==='task.model') {
      delete task.modelSelectionRequired
      task.modelOverride = {model:input.model,effort:input.effort}
    }
    return data
  })
  const refresh = () => page.evaluate(()=>window.refresh())
  const rendered = () => page.locator('#app').innerHTML()
  const open = () => hit('重新选择任务模型')
  const save = button('仅修改当前任务')
  const name = dialog.getByLabel('任务模型',{exact:true})
  const effort = dialog.getByLabel('任务推理强度',{exact:true})
  const consent = dialog.getByRole('checkbox',{name:/本人已核对服务/})
  const fit = async () => assert.ok(await dialog.locator('.sheet-body').evaluate(node=>node.scrollWidth<=node.clientWidth))

  await page.locator('button.task').filter({hasText:'待本人重新选择任务模型'}).click()
  await dialog.getByText(/无法核实原模型或服务.*本人.*不会自动使用岗位默认模型/).waitFor()
  assert.ok(await button('继续任务').isDisabled())
  assert.equal(await button('重新选择任务模型').count(),0)
  await hit('前往岗位设置')
  assert.equal(await page.evaluate(()=>window.section),'roles')
  model.provider = 'local'
  model.roles = []
  await refresh()
  await button('前往岗位设置').waitFor()
  model.roles = ['chat']
  project.control.canRun = false
  await refresh()
  assert.equal(await button('重新选择任务模型').count(),0)
  project.control.canRun = true
  task.waits = [{kind:'manual',revision:1,satisfied:false},{kind:'approval',revision:1,satisfied:false}]
  await refresh()
  await button('确认人工恢复').waitFor()
  task.waits[1].satisfied = true
  await refresh()
  assert.equal(await button('确认人工恢复').count(),0)
  delete task.waits
  task.status = 'failed'
  model.endpoint = 'http://127.0.0.1:11434/v1?token=private-example'
  await refresh()
  assert.ok(await button('重试').isDisabled())
  await open()
  await dialog.getByRole('alert').filter({hasText:'移除地址中的凭据'}).waitFor()
  assert.doesNotMatch(await rendered(),/private-example/)
  assert.ok(await save.isDisabled())
  await hit('取消')

  model.endpoint = 'http://127.0.0.1:11434/v1'
  await refresh()
  await open()
  await fit()
  assert.doesNotMatch(await rendered(),/obsolete-model|chat-default|device-default|恢复岗位默认模型/)
  assert.equal(await name.inputValue(),'')
  assert.equal(await effort.inputValue(),'')
  assert.ok(await consent.isDisabled() && await save.isDisabled())
  await name.fill('review')
  assert.ok(await consent.isDisabled())
  await effort.selectOption('medium')
  assert.ok(await save.isDisabled())
  await consent.check()
  assert.ok(await save.isEnabled())
  await effort.selectOption('default')
  assert.ok(!await consent.isChecked() && await save.isDisabled())
  await consent.check()
  model.endpoint = 'http://localhost:11300/v1'
  await refresh()
  await dialog.getByRole('alert').filter({hasText:'模型配置已更新'}).waitFor()
  assert.ok(await save.isDisabled())
  await hit('取消')
  assert.deepEqual(calls,[])

  await open()
  await dialog.getByText(/localhost:11300/).waitFor()
  assert.equal(await name.inputValue(),'')
  await name.fill('review')
  await effort.selectOption('default')
  await consent.check()
  await name.fill('  reviewed  ')
  assert.ok(!await consent.isChecked() && await save.isDisabled())
  await consent.check()
  await save.click()
  await dialog.getByText('任务模型 · reviewed · 推理默认',{exact:true}).waitFor()
  assert.ok(await button('重试').isEnabled())
  assert.doesNotMatch(await rendered(),/待本人重新选择任务模型|无法核实原模型或服务/)
  assert.deepEqual(calls,[{action:'task.model',input:{
    conversationId:chat.id,taskId:task.id,model:'reviewed',effort:'default',confirmed:true,
  }}])
  await hit('更换本任务模型')
  assert.equal(await name.inputValue(),'reviewed')
  await dialog.getByLabel('取消单独设置，恢复岗位默认模型').waitFor()
  // A handoff arriving while editing must invalidate a previously confirmed clear operation.
  await dialog.getByLabel('取消单独设置，恢复岗位默认模型').check()
  await dialog.getByLabel(/已核对模型与推理强度/).check()
  assert.ok(await save.isEnabled())
  task.modelSelectionRequired = true
  await refresh()
  await dialog.getByRole('alert').filter({hasText:'模型配置已更新'}).waitFor()
  assert.ok(await save.isDisabled())
  assert.equal(calls.length,1)
  assert.deepEqual(errors,[])
})

test('本任务选择已保存模型 · 切换连接、调整强度、清除和重新接手都要本人核对', {timeout:90_000}, async t => {
  const chat = {id:'room',ownerId:'owner',kind:'project',agentIds:['writer']}
  const task = {id:'draft',title:'核对月报',assigneeId:'writer',dependsOn:[],status:'paused',pauseId:'paused'}
  const project = {conversationId:chat.id,status:'active',tasks:[task],events:[],control:{canRun:true}}
  const model = {provider:'local',model:'current-local',effort:'low',roles:['chat'],endpoint:'http://localhost:1122/v1'}
  const saved = {id:'billing',provider:'api',model:'writer',name:'报告专用',effort:'high',endpoint:'https://secondary.invalid/v1',
    connectionId:'private-connection-version'}
  const cli = {id:'cli',provider:'codex',model:'codex-default',name:'命令行',effort:'medium',endpoint:'http://127.0.0.1:0/codex/v1'}
  const catalog = {revision:'v1',assignments:{chat:{profileId:'base'}},profiles:[
    {...model,id:'base',name:'常规模型'},saved,cli,{provider:'demo',name:'演示',id:'demo'}]}
  const data = {online:true,session:{accountId:'owner',deviceId:'desk'},conversations:[chat],activeId:chat.id,
    agents:[{id:'writer',name:'小程',ownerId:'owner'}],projects:[project],settings:{model},modelCatalog:catalog}
  const {page,calls,errors,dialog,button,hit} = await panel(t,(action,input)=>{
    if (action==='task.model') {
      if (input.clear) delete task.modelOverride
      else task.modelOverride = {model:input.model,effort:input.effort,profileId:input.profileId,
        provider:catalog.profiles.find(item=>item.id===input.profileId)?.provider}
    }
    return data
  })
  await page.locator('button.task').filter({hasText:'核对月报'}).click()
  const select=dialog.getByRole('combobox',{name:'已保存模型',exact:true})
  const name=dialog.getByLabel('任务模型',{exact:true})
  const effort=dialog.getByLabel('任务推理强度',{exact:true})
  const consent=dialog.getByRole('checkbox',{name:/已核对/})
  const save=button('仅修改当前任务')
  const pick=async id=>{
    await select.click()
    await select.selectOption(id)
    assert.ok(!await consent.isChecked() && await save.isDisabled())
  }
  await hit('更换本任务模型')
  assert.equal(await select.locator('option').count(),4)
  assert.equal(await select.inputValue(),'')
  await name.fill('same-service-draft')
  await consent.check()
  await pick('billing')
  assert.equal(await name.inputValue(),'writer')
  assert.equal(await name.isEditable(),false)
  assert.equal(await effort.inputValue(),'high')
  assert.match(await dialog.innerText(),/secondary\.invalid\/v1.*费用/)
  assert.doesNotMatch(await dialog.innerHTML(),/private-connection-version/)
  await consent.check()
  await effort.selectOption('default')
  assert.ok(!await consent.isChecked() && await save.isDisabled())
  await consent.check()
  await pick('cli')
  assert.match(await dialog.innerText(),/计入当前登录的 Codex 账号用量/)
  assert.doesNotMatch(await dialog.innerText(),/secondary\.invalid|127\.0\.0\.1/)
  assert.equal(await effort.inputValue(),'medium')
  await pick('')
  assert.equal(await name.inputValue(),'same-service-draft')
  assert.equal(await effort.inputValue(),'low')
  await pick('billing')
  await consent.check()
  catalog.revision='v2'
  await page.evaluate(()=>window.refresh())
  await dialog.getByText(/模型配置已更新/).waitFor()
  assert.ok(await save.isDisabled())
  await hit('取消')
  await hit('更换本任务模型')
  await pick('cli')
  await consent.check()
  await save.click()
  await dialog.getByText('任务模型 · 本机 Codex · 推理中',{exact:true}).waitFor()
  assert.deepEqual(calls,[{action:'task.model',input:{
    conversationId:chat.id,taskId:task.id,confirmed:true,catalogRevision:'v2',profileId:'cli',model:'codex-default',effort:'medium',
  }}])
  await hit('更换本任务模型')
  assert.equal(await select.inputValue(),'cli')
  await consent.check()
  await dialog.getByLabel('取消单独设置，恢复岗位默认模型').check()
  assert.ok(!await consent.isChecked() && await save.isDisabled())
  assert.match(await dialog.innerText(),/localhost:1122/)
  await consent.check()
  await save.click()
  await button('更换本任务模型').waitFor()
  assert.deepEqual(calls[1].input,{conversationId:chat.id,taskId:task.id,confirmed:true,catalogRevision:'v2',clear:true})
  task.modelSelectionRequired=true
  await page.evaluate(()=>window.refresh())
  await hit('重新选择任务模型')
  await pick('billing')
  assert.ok(await consent.isDisabled())
  await effort.selectOption('low')
  await consent.check()
  assert.ok(await save.isEnabled())
  assert.ok(await dialog.locator('.sheet-body').evaluate(node=>node.scrollWidth<=node.clientWidth))
  await hit('取消')
  assert.equal(calls.length,2)
  assert.deepEqual(errors,[])
})

test('两台设备接管 · 新机只在绑定并点击重试后才调用所选模型', {timeout:90_000}, async t => {
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const received = []
  function device(id) {
    const config = installation(join(dir.path,id),'embedded')
    config.modelPort = {fetch:async (_url,init)=>{
      if (id==='source') return Response.json({error:'unsupported effort'},{status:400})
      const {model,reasoning_effort} = JSON.parse(init.body)
      received.push({model,reasoning_effort})
      return Response.json({choices:[{message:{role:'assistant',content:'核对完毕'},finish_reason:'stop'}]})
    }}
    return new Session(config,cloud)
  }
  const source = device('source'), target = device('target')
  dir.defer(async()=>{
    await target.close()
    await source.close()
    db.close()
  })
  const call = (session,action,input={}) => session.call(action,{requestId:randomUUID(),...input})
  const setup = async (session,model) => {
    const {settings} = (await call(session,'state')).data
    await call(session,'settings.save',{settings:{...settings,
      model:{...settings.model,provider:'local',model,effort:'high',roles:['chat']}}})
  }
  const credentials = {username:'taskmodel',password:randomUUID()}
  const {recoveryKey} = (await call(source,'register',credentials)).result
  await setup(source,'source-default')
  const actor = (await call(source,'agent.create',{name:'小程',role:'核对'})).data.agents[0]
  const {activeId:conversationId} = (await call(source,'create',{
    kind:'project',title:'月报',agentIds:[actor.id],
  })).data
  const scope = {conversationId,taskId:'draft'}
  const taskOf = data => data.projects.find(p=>p.conversationId===conversationId)?.tasks.find(t=>t.id===scope.taskId)
  async function until(session,status) {
    const end = performance.now()+15_000
    do {
      const task = taskOf((await call(session,'state')).data)
      if (task?.status===status) return task
      await delay(60)
    } while (performance.now()<end)
    assert.fail('任务未进入 '+status)
  }
  await call(source,'project.plan',{conversationId,steps:[{id:scope.taskId,title:'核对汇总',assigneeId:actor.id}]})
  await until(source,'failed')
  await call(source,'task.model',{...scope,confirmed:true,model:'source-only',effort:'medium'})
  await call(source,'open',{conversationId})
  await call(target,'login',credentials)
  await call(target,'unlock',{recoveryKey})
  await setup(target,'target-default')
  const {expectedFence,headHash} = (await call(target,'control.preview',{conversationId})).result
  await call(target,'control.takeover',{conversationId,confirmed:true,expectedFence,headHash})
  await call(source,'open',{conversationId})
  const transferred = taskOf((await call(target,'open',{conversationId})).data)
  assert.equal(transferred.modelSelectionRequired,true)
  assert.equal(transferred.modelOverride,undefined)
  const {page,calls,errors,dialog,button,hit} = await panel(t,async(action,input)=>
    (await target.call(action,input ?? {})).data)
  await page.locator('button.task').filter({hasText:'待本人重新选择任务模型'}).click()
  assert.ok(await button('重试').isDisabled())
  await hit('重新选择任务模型')
  assert.equal(await dialog.getByLabel('任务模型',{exact:true}).inputValue(),'')
  assert.equal(await dialog.getByLabel('任务推理强度').inputValue(),'')
  await dialog.getByLabel('任务模型',{exact:true}).fill('review-local')
  await dialog.getByLabel('任务推理强度').selectOption('low')
  await dialog.getByRole('checkbox',{name:/本人已核对服务/}).check()
  await hit('仅修改当前任务')
  await dialog.getByText('任务模型 · review-local · 推理低',{exact:true}).waitFor()
  assert.equal(await page.getByText(/待本人重新选择任务模型|无法核实原模型或服务/).count(),0)
  assert.deepEqual(calls.map(row=>row.action),['task.model'])
  const {data} = await call(target,'state')
  assert.ok(!taskOf(data).modelSelectionRequired)
  assert.equal(taskOf(data).status,'failed')
  assert.equal(data.settings.model.model,'target-default')
  assert.deepEqual(received,[])
  await hit('重试')
  assert.equal((await until(target,'submitted')).text,'核对完毕')
  assert.deepEqual(received,[{model:'review-local',reasoning_effort:'low'}])
  assert.deepEqual(errors,[])
})

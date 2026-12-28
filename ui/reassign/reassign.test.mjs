/** node --test ui/reassign/reassign.test.mjs · real Tasks, local Session and scheduler. */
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
  async function command(action,input={}) {
    const reply = await window.sessionCall(action,input)
    state.value = reply.data
    return reply.result
  }
  window.refresh = () => command('state')
  window.refresh().then(() => {
    const app = createApp({render:() => h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),
      project:state.value.projects.find(p=>p.conversationId===state.value.activeId),
    })})
    app.provide(key,{state,command,me:state.value.session.accountId,notify:()=>{}})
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

async function panel(t,session) {
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'test-reassign',resolveId(id){if(id==='reassign-spec') return id},
      load(id){if(id==='reassign-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'reassign-spec',output:{inlineDynamicImports:true}}},
  })
  const browser = await launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:320,height:600}})
  const calls = [], errors = []
  page.setDefaultTimeout(9_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route => {
    if (route.request().url()==='http://localhost/') {
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    }
    errors.push('unexpected browser request')
    return route.abort()
  })
  await page.goto('http://localhost/')
  let drop = false
  await page.exposeFunction('sessionCall',async (action,input) => {
    if (action!=='state') calls.push({action,input})
    const response = await session.call(action,input)
    if (drop && action==='project.reassign') {
      drop = false
      throw new Error('改派响应中断')
    }
    return response
  })
  await page.addStyleTag({content:output.find(v=>v.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(v=>v.type==='chunk').code})
  return {page,calls,errors,dropReply:()=>{drop=true}}
}

// Deliberately inconsistent display data must never turn a stale candidate into a command.
test('P12 · 仅界面投影，排除管理员和群外成员，同名接手人区分，授权过期阻止提交', {timeout:90_000}, async t => {
  const ownerId = 'owner'
  const chat = {id:'room',kind:'project',ownerId,title:'仓库',agentIds:['writer','peer','guest','manager'],managerId:'manager'}
  const agents = ['writer','peer','guest','manager','outside'].map(id=>({
    id,name:'小周',ownerId:id==='guest'?'someone':ownerId,manager:id==='manager',role:'复核'.repeat(32),
  }))
  const task = {id:'draft',title:'汇总月报',assigneeId:'writer',status:'running',dependsOn:[],
    reassignment:{attempt:1,nudgedAt:Date.now(),candidates:agents.map(a=>a.id)}}
  const project = {conversationId:chat.id,status:'active',tasks:[task],events:[]}
  const data = {online:true,session:{accountId:ownerId,deviceId:'desktop'},activeId:chat.id,agents,conversations:[chat],projects:[project]}
  const {page,calls,errors} = await panel(t,{call:async action=>{assert.equal(action,'state');return {data}}})
  const refresh = () => page.evaluate(()=>window.refresh())
  const button = name => page.getByRole('button',{name,exact:true})
  await page.locator('button.task').click()
  await button('改派任务').click()
  const next = page.getByRole('combobox',{name:'接手人'})
  assert.deepEqual(await next.locator('option').evaluateAll(nodes=>nodes.map(o=>o.value)),['','peer'])
  await next.selectOption('peer')
  await page.getByRole('textbox',{name:'无法继续的原因'}).fill('已核实缺少工具')
  await page.getByRole('checkbox',{name:/已核实小周（writer）无法继续.*小周（peer）接手/}).check()
  assert.ok(await button('确认改派').isEnabled())
  assert.ok(await page.locator('dialog[open] .sheet-body').last().evaluate(el=>el.scrollWidth<=el.clientWidth))
  chat.agentIds = chat.agentIds.filter(id=>id!=='peer')
  await refresh()
  await page.getByRole('alert').filter({hasText:'授权已变化'}).waitFor()
  assert.ok(await button('确认改派').isDisabled())
  await button('取消').click()
  await page.getByText('本群暂无其他已授权的本人智能体可接手。').waitFor()
  chat.agentIds.push('peer')
  for (const patch of [{online:false},{online:true,asAgentId:'guest'},{online:true,paused:true},{online:true,holderId:'other'}]) {
    data.online = patch.online
    chat.asAgentId = patch.asAgentId
    project.control = {paused:!!patch.paused,canRun:!patch.paused,holderId:patch.holderId}
    await refresh()
    assert.equal(await button('改派任务').count(),0)
  }
  project.control = {paused:false,canRun:true,holderId:'desktop'}
  for (const change of [{status:'paused'},{blockers:['等待材料']},{pendingCreate:{operationId:'write',path:'月报.md'}}]) {
    project.tasks = [{...task,...change}]
    await refresh()
    assert.equal(await button('改派任务').count(),0)
  }
  project.tasks = [task]
  await refresh()
  await button('改派任务').waitFor()
  assert.deepEqual(calls,[])
  assert.deepEqual(errors,[])
})

test('P12 · 催问后确认无法继续，仅改派本项，拒绝旧确认与迟交', {timeout:120_000}, async t => {
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const config = installation(join(dir.path,'owner'),'embedded')
  const old = Promise.withResolvers()
  const stale = Promise.withResolvers()
  const exchanges = []
  const sourceText = '已核准的库存为 103 件。'
  const finalText = '复核无误，实际库存 103 件。'
  const lateText = '原执行者迟交的旧稿'
  const draftTitle = '编写月报 ' + 'report'.repeat(12)
  // Only the transport is scripted. Old model calls deliberately ignore cancellation.
  config.modelPort = {fetch:async (_url,init) => {
    const prompt = JSON.parse(init.body).messages.at(-1).content
    const call = {prompt,signal:init.signal}
    exchanges.push(call)
    let content
    if (prompt.includes(draftTitle)) {
      if (exchanges.filter(c=>c.prompt.includes(draftTitle)).length===1) {
        await old.promise
        content = lateText
      } else content = finalText
    } else if (prompt.includes('编写附录')) {
      await stale.promise
      content = '附录原稿'
    } else content = sourceText
    return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
  }}
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  let session = new Session(config,cloud)
  dir.defer(async () => {
    old.resolve()
    stale.resolve()
    await session.close()
    db.close()
  })
  const call = (action,input={}) => session.call(action,{requestId:randomUUID(),...input})
  const account = {username:'改派核对',password:randomUUID()}
  const {settings} = (await call('register',account)).data
  await call('settings.save',{settings:{...settings,model:{...settings.model,provider:'local',model:'fixture',roles:['chat']}}})
  const createAgent = async (name,role) => (await call('agent.create',{name,role})).data.agents.find(a=>a.name===name).id
  const writer = await createAgent('小周','撰稿')
  const peer = await createAgent('小林','复核月报并撰稿')
  const outside = await createAgent('小李','群外编辑')
  const conversationId = (await call('create',{kind:'project',title:'库房月报',goal:'整理库存',agentIds:[writer,peer]})).data.activeId
  const state = async () => (await call('state')).data
  const project = data => data.projects.find(p=>p.conversationId===conversationId)
  const task = (data,id) => project(data).tasks.find(item=>item.id===id)
  async function until(check) {
    const deadline = performance.now()+12_000
    let data
    do {
      data = await state()
      if (check(data)) return data
      await delay(50)
    } while (performance.now()<deadline)
    assert.fail(JSON.stringify({tasks:project(data).tasks,notice:data.notice,control:project(data).control}))
  }
  await call('project.plan',{conversationId,steps:[
    {id:'source',title:'核实库存',assigneeId:peer},
    {id:'draft',title:draftTitle,assigneeId:writer,dependsOn:['source']},
    {id:'appendix',title:'编写附录',assigneeId:writer},
    {id:'combined',title:'合稿',assigneeId:writer,dependsOn:['draft','appendix']},
  ]})
  const source = task(await until(data=>task(data,'source').status==='submitted'),'source')
  await call('project.accept',{conversationId,taskId:'source',version:source.version})
  await until(data=>task(data,'draft').status==='running' && task(data,'appendix').status==='running' && exchanges.length===3)
  const {page,calls,errors,dropReply} = await panel(t,session)
  const dialog = page.locator('dialog[open]').last()
  const button = name => dialog.getByRole('button',{name,exact:true})
  const hit = name => button(name).click()
  const open = title => page.locator('button.task').filter({hasText:title}).click()
  const refresh = () => page.evaluate(()=>window.refresh())
  const fit = async () => assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer')]
    .every(el=>el.scrollWidth<=el.clientWidth)))
  const close = () => button('关闭').last().click()
  const next = dialog.getByRole('combobox',{name:'接手人'})
  const reason = dialog.getByRole('textbox',{name:'无法继续的原因'})
  const verified = dialog.getByRole('checkbox',{name:/已核实小周无法继续/})
  const explanation = '经核实，原执行者缺少专用工具，代号 9027'
  async function prepare() {
    await hit('改派任务')
    await next.waitFor()
    await fit()
    assert.deepEqual(await next.locator('option').evaluateAll(nodes=>nodes.map(o=>o.value)),['',peer])
    assert.ok(await verified.isDisabled())
    assert.ok(await button('确认改派').isDisabled())
    await next.selectOption(peer)
    await verified.check()
    await reason.fill('  ')
    assert.ok(await button('确认改派').isDisabled())
    await reason.fill(explanation)
    assert.ok(await button('确认改派').isEnabled())
  }
  await open(draftTitle)
  await button('暂停').waitFor()
  assert.equal(await button('改派任务').count(),0)
  await fit()
  now += 180_001
  const nudged = await until(data=>task(data,'draft').reassignment && task(data,'appendix').reassignment &&
    data.messages.some(m=>m.text.includes('请说明当前进度') && m.text.includes(draftTitle)))
  const ticket = task(nudged,'draft').reassignment
  assert.deepEqual(ticket.candidates,[peer])
  const input = {conversationId,taskId:'draft',expectedAssigneeId:writer,attempt:ticket.attempt,nudgedAt:ticket.nudgedAt,
    assigneeId:peer,reason:explanation,confirmed:true}
  for (const change of [{assigneeId:outside},{confirmed:false},{attempt:ticket.attempt+1},{nudgedAt:ticket.nudgedAt-1}]) {
    await assert.rejects(call('project.reassign',{...input,...change}))
  }
  await refresh()
  await prepare()
  const proof = '核实库存 · '+source.version
  await hit(proof)
  await dialog.getByText(sourceText,{exact:true}).waitFor()
  await fit()
  await hit(proof)
  await hit('取消')
  await close()
  assert.equal(calls.length,0)

  // A new result wins over an open confirmation. No stale request may be sent.
  await open('编写附录')
  await prepare()
  stale.resolve()
  const before = await until(data=>task(data,'appendix').status==='submitted')
  await refresh()
  await dialog.getByRole('alert').filter({hasText:'请返回详情重新核对'}).waitFor()
  assert.ok(await button('确认改派').isDisabled())
  await hit('取消')
  await button('验收通过').waitFor()
  assert.equal(await button('改派任务').count(),0)
  await close()
  assert.equal(calls.length,0)
  await open('合稿')
  assert.equal(await button('改派任务').count(),0)
  await close()

  // Commit, lose the acknowledgement, and retry the identical request.
  await open(draftTitle)
  await prepare()
  dropReply()
  await hit('确认改派')
  await dialog.getByRole('alert').filter({hasText:'改派响应中断'}).waitFor()
  assert.ok(exchanges.find(c=>c.prompt.includes(draftTitle)).signal.aborted)
  await fit()
  await page.setViewportSize({width:1120,height:780})
  await hit('确认改派')
  await page.locator('dialog[open]').nth(1).waitFor({state:'hidden'})
  assert.equal(calls.length,2)
  assert.deepEqual(calls[0],calls[1])
  assert.ok(calls[0].input.requestId)
  assert.deepEqual(calls[0],{action:'project.reassign',input:{...input,requestId:calls[0].input.requestId}})
  await assert.rejects(call('project.reassign',input))
  const changed = await state()
  assert.equal(task(changed,'draft').assigneeId,peer)
  assert.deepEqual(task(changed,'draft').dependsOn,['source'])
  assert.equal(task(changed,'draft').reassignment,undefined)
  for (const id of ['source','appendix','combined']) assert.deepEqual(task(changed,id),task(before,id))
  assert.equal(project(changed).tasks.length,4)
  // The original transport is still blocked. Its result will arrive only after the new candidate.
  const result = await until(data=>task(data,'draft').status==='submitted' &&
    data.messages.some(m=>m.text.includes(draftTitle) && m.text.includes('已改派给')))
  assert.equal(task(result,'draft').text,finalText)
  assert.equal(task(result,'draft').assigneeId,peer)
  assert.equal(result.messages.filter(m=>m.text.includes(draftTitle) && m.text.includes('已改派给')).length,1)
  assert.equal(exchanges.length,4)
  assert.match(exchanges.at(-1).prompt,/接手本任务.*复核已验收材料及版本/)
  assert.ok(exchanges.at(-1).prompt.includes(sourceText))
  assert.ok(exchanges.at(-1).prompt.includes(source.version))
  assert.ok(!JSON.stringify([result.messages,project(result).events,exchanges]).includes(explanation))
  old.resolve()
  await refresh()
  await dialog.getByText(finalText,{exact:true}).waitFor()
  await button('验收通过').waitFor()
  assert.equal(await button('改派任务').count(),0)
  await fit()
  await session.close()
  session = new Session(config,cloud)
  await call('login',account)
  const restored = (await call('open',{conversationId})).data
  assert.deepEqual(task(restored,'draft'),task(result,'draft'))
  assert.ok(!JSON.stringify(restored).includes(lateText))
  assert.equal(exchanges.length,4)
  assert.deepEqual(errors,[])
})

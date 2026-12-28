/** node --test ui/features/task-prompts.test.mjs · Vue + embedded host, no listening port. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,executablePath,headless:true}) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

async function start(t,session) {
  const root = resolve(import.meta.dirname,'..')
  const {output} = await build({
    root,configFile:false,logLevel:'error',plugins:[vue()],
    build:{write:false,target:'es2023',cssCodeSplit:false,rollupOptions:{
      input:join(root,'main.ts'),output:{inlineDynamicImports:true},
    }},
  })
  const browser = await launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1320,height:840},locale:'zh-CN',serviceWorkers:'block'})
  page.setDefaultTimeout(10_000)
  const calls = [], errors = []
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',async route=>{
    const req = route.request()
    if (req.url()==='http://localhost/') return route.fulfill({
      contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>',
    })
    if (['mark-48.png','mark-256.png','favicon.ico'].some(name=>req.url()==='http://localhost/'+name)) return route.fulfill({status:204})
    if (req.url()==='http://localhost/api' && req.method()==='POST') {
      const {action,input} = req.postDataJSON()
      if (action.startsWith('task.prompt.')) calls.push({action,input})
      try { return route.fulfill({json:await session.call(action,input)}) }
      catch (e) { return route.fulfill({status:400,json:{error:e.message}}) }
    }
    errors.push(req.url())
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.addStyleTag({content:output.find(file=>file.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(file=>file.type==='chunk').code})
  return {page,calls,errors}
}

test('任务详情 · 取消和版本变化不切换，确认后仅本任务下一次生成使用新版', {timeout:90_000}, async t=>{
  const dir = mkdtempDisposableSync(join(import.meta.dirname,'.prompt-ui-'))
  assert.equal(realpathSync.native(dir.path),dir.path)
  const config = installation(dir.path,'embedded')
  const db = new SqliteStore()
  const packets = []
  config.modelPort = {fetch:async (_url,init)=>{
    const body = JSON.parse(init.body)
    packets.push(body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n'))
    if (packets.length===1) return Response.json({error:'unsupported effort'},{status:400})
    return Response.json({choices:[{message:{role:'assistant',content:'核对完成'},finish_reason:'stop'}]})
  }}
  const session = new Session(config,createCloud(db,{files:{objectRoot:join(dir.path,'objects')}}))
  t.after(async()=>{await session.close(); db.close(); config.master.fill(0); dir.remove()})
  const call = (action,input={}) => session.call(action,{requestId:randomUUID(),...input})
  const {settings} = (await call('register',{username:'任务提示词测试',password:randomUUID()})).data
  await call('settings.save',{settings:{...settings,retryCount:0,model:{
    ...settings.model,provider:'local',model:'writer',roles:['chat'],
  }}})
  const {data} = await call('agent.create',{name:'小程',role:'编辑'})
  const agentId = data.agents.find(a=>a.name==='小程').id
  const {activeId:conversationId} = (await call('create',{kind:'project',title:'报表',agentIds:[agentId]})).data
  const save = (version,text) => call('prompt.save',{id:'scene',version,text})
  async function until(title,status) {
    const limit = performance.now()+12_000
    do {
      const {data} = await call('state')
      const task = data.projects.find(p=>p.conversationId===conversationId).tasks.find(t=>t.title===title)
      if (task?.status===status) return task
      await delay(35)
    } while (performance.now()<limit)
    assert.fail(title+' 未进入 '+status)
  }
  async function assign(text,status='submitted') {
    await call('send',{conversationId,agentId,text})
    return until(text,status)
  }
  await save(1,'{{name}}按时间写作。')
  const month = await assign('整理月报','failed')
  const week = await assign('整理周报')
  await save(2,'{{name}}按风险写作。')
  const {page,calls,errors} = await start(t,session)
  const dialog = page.locator('dialog[open]').last()
  const button = name => dialog.getByRole('button',{name,exact:true})
  const hit = name => button(name).click()
  const fit = async () => assert.ok(await dialog.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await page.getByRole('button',{name:'任务',exact:true}).click()
  await page.locator('button.task').filter({hasText:month.title}).click()
  await button('本任务提示词').waitFor()
  assert.deepEqual(calls,[])
  await hit('本任务提示词')
  await hit('项目场景切换到第 3 版')
  await dialog.getByText('{{name}}按时间写作。',{exact:true}).waitFor()
  await dialog.getByText('{{name}}按风险写作。',{exact:true}).waitFor()
  assert.match(await dialog.innerText(),/整理月报.*仅更换本任务.*下次拼接.*其他任务不受影响/su)
  await fit()
  await hit('取消')
  assert.deepEqual(calls,[{action:'task.prompt.list',input:{conversationId,taskId:month.id}}])

  // A second window activates another revision while the user is reading.
  await hit('项目场景切换到第 3 版')
  await save(3,'{{name}}按部门写作。')
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await dialog.getByRole('alert').filter({hasText:'默认版本已变化'}).waitFor()
  assert.equal(await button('确认切换').count(),0)
  await hit('重新读取')
  await hit('项目场景切换到第 4 版')
  await dialog.getByText('{{name}}按部门写作。',{exact:true}).waitFor()
  await hit('确认切换')
  await dialog.getByRole('status').filter({hasText:'项目场景已切换到第 4 版'}).waitFor()
  const changes = calls.filter(c=>c.action==='task.prompt.switch')
  assert.equal(changes.length,1)
  const {requestId,...input} = changes[0].input
  assert.ok(requestId)
  assert.deepEqual(input,{conversationId,taskId:month.id,id:'scene',version:4,expectedVersion:2,
    expectedActiveVersion:4,expectedAssigneeId:agentId,confirmed:true})
  assert.equal(packets.length,2)
  assert.equal(await dialog.getByText('当前默认版',{exact:true}).count(),4)
  await hit('返回任务详情')
  await hit('重试')
  assert.equal((await until(month.title,'submitted')).text,'核对完成')
  const day = await assign('整理日报')
  async function scene(task) {
    const {result} = await call('task.prompt.list',{conversationId,taskId:task.id})
    return result.find(p=>p.id==='scene').version
  }
  assert.deepEqual(await Promise.all([month,week,day].map(scene)),[4,2,4])
  assert.deepEqual(packets.map(p=>p.match(/小程按[^。]+写作。/u)?.[0]),
    ['小程按时间写作。','小程按时间写作。','小程按部门写作。','小程按部门写作。'])

  // The account's default can stay unchanged while a second window edits this task.
  // A narrow window keeps any open task sheet mounted. Finish the first task
  // view before returning to the conversation list for the second one.
  await button('关闭').first().click()
  await dialog.waitFor({state:'hidden'})
  await page.setViewportSize({width:360,height:680})
  await page.locator('.list .item').filter({hasText:'报表'}).first().click()
  await page.getByRole('button',{name:'任务',exact:true}).click()
  await page.locator('button.task').filter({hasText:week.title}).click()
  await hit('本任务提示词')
  await button('项目场景切换到第 4 版').waitFor()
  await fit()
  await hit('项目场景切换到第 4 版')
  await fit()
  await call('task.prompt.switch',{conversationId,taskId:week.id,id:'scene',version:3,expectedVersion:2,confirmed:true})
  await hit('确认切换')
  await dialog.getByRole('alert').filter({hasText:'提示词版本已有变化'}).waitFor()
  assert.equal(await scene(week),3)
  await hit('重新读取')
  await hit('项目场景切换到第 4 版')
  await dialog.getByText('{{name}}按风险写作。',{exact:true}).waitFor()
  await call('project.accept',{conversationId,taskId:week.id,version:week.version})
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await dialog.getByText('已验收',{exact:true}).waitFor()
  assert.equal(await button('本任务提示词').count(),0)
  assert.equal(await page.getByText('{{name}}按风险写作。',{exact:true}).count(),0)
  assert.equal(calls.filter(c=>c.action==='task.prompt.switch').length,2)
  assert.equal(packets.length,4)
  assert.deepEqual(errors,[])
})

test('接管后同号异文和仅有内置版都可选择，逐项核对前不放行重试', {timeout:90_000}, async t=>{
  const dir = mkdtempDisposableSync(join(import.meta.dirname,'.prompt-handoff-'))
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const received = []
  function device(name) {
    const config = installation(join(dir.path,name),'embedded')
    config.modelPort = {fetch:async (_url,init)=>{
      if (name==='source') return Response.json({error:'unsupported effort'},{status:400})
      received.push(JSON.parse(init.body).messages.filter(m=>m.role==='system').map(m=>m.content).join('\n'))
      return Response.json({choices:[{message:{role:'assistant',content:'核对完成'},finish_reason:'stop'}]})
    }}
    return new Session(config,cloud)
  }
  const a=device('source'),b=device('target')
  t.after(async()=>{await b.close();await a.close();db.close();dir.remove()})
  const call=(s,action,input={})=>s.call(action,{requestId:randomUUID(),...input})
  async function setup(s) {
    const {settings}=(await call(s,'state')).data
    await call(s,'settings.save',{settings:{...settings,retryCount:0,model:{
      ...settings.model,provider:'local',model:'writer',roles:['chat'],
    }}})
  }
  const creds={username:'接管提示词测试',password:randomUUID()}
  const {recoveryKey}=(await call(a,'register',creds)).result
  await setup(a)
  const {data}=await call(a,'agent.create',{name:'小程',role:'编辑'})
  const assigneeId=data.agents.find(v=>v.name==='小程').id
  const {activeId:conversationId}=(await call(a,'create',{kind:'project',title:'报表',agentIds:[assigneeId]})).data
  for(const id of ['persona','scene'])await call(a,'prompt.save',{id,version:1,text:'原设备私有'+id})
  await call(a,'project.plan',{conversationId,steps:[{id:'month',title:'整理月报',assigneeId}]})
  async function wait(s,status) {
    const limit=performance.now()+15_000
    do{
      const task=(await call(s,'state')).data.projects.find(p=>p.conversationId===conversationId)?.tasks[0]
      if(task?.status===status)return task
      await delay(50)
    }while(performance.now()<limit)
    assert.fail('未到达 '+status)
  }
  await wait(a,'failed')
  await call(a,'open',{conversationId})
  await call(b,'login',creds)
  await call(b,'unlock',{recoveryKey})
  await setup(b)
  await call(b,'prompt.save',{id:'scene',version:1,text:'本机按地区排序。'})
  const {expectedFence,headHash}=(await call(b,'control.preview',{conversationId})).result
  await call(b,'control.takeover',{conversationId,expectedFence,headHash,confirmed:true})
  await call(a,'open',{conversationId})
  await call(b,'open',{conversationId})
  const {page,calls,errors}=await start(t,b)
  await page.setViewportSize({width:360,height:680})
  const dialog=page.locator('dialog[open]').last()
  const button=name=>dialog.getByRole('button',{name,exact:true})
  const hit=name=>button(name).click()
  await page.locator('.list .item').filter({hasText:'报表'}).first().click()
  await page.getByRole('button',{name:'任务',exact:true}).click()
  await page.locator('button.task').filter({hasText:'整理月报'}).click()
  assert.ok(await button('重试').isDisabled())
  await hit('本任务提示词')
  await hit('项目场景选择本机版本')
  await dialog.getByText('本机按地区排序。',{exact:true}).waitFor()
  assert.doesNotMatch(await dialog.innerText(),/原设备私有/)
  assert.ok(await dialog.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await hit('取消')
  assert.equal(calls.filter(c=>c.action==='task.prompt.switch').length,0)
  await hit('人格与语气选择本机版本')
  assert.equal(await dialog.locator('option').count(),1)
  await hit('确认切换')
  await dialog.getByRole('status').filter({hasText:'人格与语气已切换到第 1 版'}).waitFor()
  await hit('返回任务详情')
  assert.ok(await button('重试').isDisabled())
  await hit('本任务提示词')
  await hit('项目场景选择本机版本')
  await dialog.locator('select').selectOption('1')
  await dialog.getByText(/给出便于复核的候选稿/).waitFor()
  await dialog.locator('select').selectOption('2')
  await hit('确认切换')
  await dialog.getByRole('status').filter({hasText:'项目场景已切换到第 2 版'}).waitFor()
  await hit('返回任务详情')
  assert.ok(await button('重试').isEnabled())
  assert.equal(received.length,0)
  await hit('重试')
  await wait(b,'submitted')
  assert.equal(received.length,1)
  assert.match(received[0],/本机按地区排序/)
  assert.deepEqual(errors,[])
})
